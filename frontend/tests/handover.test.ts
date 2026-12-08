/**
 * 外勤文件接收回执 — 领域规则与本地数据服务测试
 * 覆盖换机接收、原件确认/待核、预览与异常材料留存、重复导入去重、原手机恢复续办、重新导出溯源。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import {
  blockedReasons,
  buildPatrolFromReceipt,
  buildReceipt,
  canConfirm,
  classifyReceipt,
  CONFIRM_BY_ORIGIN,
  CONFIRM_ON_SITE,
  parseHandoverFile,
  receiptKey,
  receiptKeyOf,
  RECEIPT_ABNORMAL,
  RECEIPT_CONFIRMED,
  RECEIPT_PENDING,
  RECEIPT_PREVIEW,
} from '../src/domain/handover'
import {
  confirmHandoverReceipt,
  exportEntries,
  importHandoverFile,
  listEntries,
  resetModule,
  runAction,
  saveHandoverPending,
} from '../src/api/local-service'
import type { EntryRow } from '../src/data/types'

const NOW = '2026-08-21T01:10:00.000Z'

function envelope(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    format: 'field-notebook-handover/1',
    deviceId: 'FIELD-A17',
    exportedAt: '2026-08-21T01:05:00.000Z',
    preview: false,
    confirmations: [],
    observations: [
      {
        id: 'obs-bridge4-001',
        site: '4号桥',
        note: '桥身无新裂缝，水位距警戒线0.6米',
        created: '2026-08-20T23:42:00.000Z',
        point: { lat: 23.12841, lon: 113.26477, accuracy: 12 },
      },
    ],
    ...overrides,
  })
}

const bridge4Parsed = () => parseHandoverFile(envelope(), 'FIELD-A17-field-notebook.json')

describe('外勤文件辨认', () => {
  it('认得出带原设备编号与观察清单的签认封套', () => {
    const parsed = bridge4Parsed()
    expect(parsed.ok).toBe(true)
    expect(parsed.deviceId).toBe('FIELD-A17')
    expect(parsed.observations).toHaveLength(1)
    expect(parsed.observations[0].point).toEqual({ lat: 23.12841, lon: 113.26477, accuracy: 12 })
  })

  it('旧版观察数组没有原设备编号，不能凭原件确认', () => {
    const parsed = parseHandoverFile(
      JSON.stringify([
        { id: 'obs-1', site: '4号桥', note: 'x', created: NOW, point: { lat: 1, lon: 2 } },
      ]),
      'legacy.json',
    )
    expect(parsed.ok).toBe(true)
    expect(parsed.format).toBe('legacy-array')
    expect(canConfirm(parsed.observations[0], parsed)).toBe(false)
    expect(blockedReasons(parsed.observations[0], parsed)).toContain('缺少原设备编号')
  })

  it('无法解析或缺观察清单的文件整体拒收', () => {
    const garbled = parseHandoverFile('not-json', 'bad.json')
    expect(garbled.ok).toBe(false)
    expect(garbled.problems.join('')).toContain('JSON')
    const noList = parseHandoverFile(JSON.stringify({ deviceId: 'X' }), 'empty.json')
    expect(noList.ok).toBe(false)
    expect(noList.problems.join('')).toContain('observations')
  })

  it('预览件和未注明点位的观察都不能当作已确认事实', () => {
    const valid = bridge4Parsed()
    expect(canConfirm(valid.observations[0], valid)).toBe(true)

    const noPoint = parseHandoverFile(
      envelope({
        observations: [
          { id: 'obs-nopoint', site: '4号桥', note: 'x', created: NOW, point: null },
        ],
      }),
      'f.json',
    )
    expect(blockedReasons(noPoint.observations[0], noPoint)).toContain('未注明实际点位')
    expect(classifyReceipt(noPoint.observations[0], noPoint)).toBe(RECEIPT_PREVIEW)

    const preview = parseHandoverFile(envelope({ preview: true }), 'preview.json')
    expect(blockedReasons(preview.observations[0], preview).join('')).toContain('预览')
    expect(classifyReceipt(preview.observations[0], preview)).toBe(RECEIPT_PREVIEW)
  })

  it('缺编号或缺采集时间的结构性问题列为异常留存而非巡检', () => {
    const parsed = parseHandoverFile(
      JSON.stringify({
        deviceId: '',
        observations: [
          { id: 'obs-x', site: '5号桥', note: 'x', created: NOW, point: { lat: 1, lon: 2 } },
        ],
      }),
      'f.json',
    )
    expect(classifyReceipt(parsed.observations[0], parsed)).toBe(RECEIPT_ABNORMAL)
  })

  it('回执与巡检都保留原手机原编号和采集时间', () => {
    const parsed = bridge4Parsed()
    const receipt = buildReceipt(parsed.observations[0], parsed, '2026-08-21 09:10')
    expect(receipt['原设备编号']).toBe('FIELD-A17')
    expect(receipt['原观察编号']).toBe('obs-bridge4-001')
    expect(receipt['原采集时间']).toBe('2026-08-20T23:42:00.000Z')
    expect(receipt['实际点位']).toContain('23.12841')
    const patrol = buildPatrolFromReceipt(receipt, 9, CONFIRM_ON_SITE, NOW)
    expect(patrol['原设备编号']).toBe('FIELD-A17')
    expect(patrol['原观察编号']).toBe('obs-bridge4-001')
    expect(patrol['检查日期']).toBe('2026-08-20')
    expect(patrol.status).toBe('已确认')
  })
})

describe('外勤接收服务', () => {
  beforeEach(() => {
    resetModule('handover')
    resetModule('patrol')
  })

  function handoverRows(): EntryRow[] {
    return listEntries('handover').items
  }
  function patrolRows(): EntryRow[] {
    return listEntries('patrol').items
  }

  it('导入签认文件：可核实原件进待核，且不自动形成巡检', () => {
    const summary = importHandoverFile(envelope(), 'FIELD-A17-field-notebook.json', NOW)
    expect(summary.ok).toBe(true)
    expect(summary.pending).toBe(1)
    const receipt = handoverRows().find((r) => r['原观察编号'] === 'obs-bridge4-001')
    expect(receipt?.['接收状态']).toBe(RECEIPT_PENDING)
    expect(patrolRows().some((r) => r['原观察编号'] === 'obs-bridge4-001')).toBe(false)
  })

  it('现场凭原件确认后形成一笔巡检，并回写关联关系', () => {
    importHandoverFile(envelope(), 'FIELD-A17-field-notebook.json', NOW)
    const receipt = handoverRows().find((r) => r['原观察编号'] === 'obs-bridge4-001')!
    const result = confirmHandoverReceipt(Number(receipt.id), CONFIRM_ON_SITE, NOW)
    expect(result.ok).toBe(true)
    const patrol = patrolRows().find((r) => r['原观察编号'] === 'obs-bridge4-001')
    expect(patrol).toBeTruthy()
    expect(patrol?.status).toBe('已确认')
    expect(patrol?.['原设备编号']).toBe('FIELD-A17')
    const updated = handoverRows().find((r) => r.id === receipt.id)!
    expect(updated['接收状态']).toBe(RECEIPT_CONFIRMED)
    expect(updated['关联巡检']).toBe(`巡检#${patrol!.id}`)
  })

  it('通过工作台动作「原件确认」走同一条确认链路', () => {
    importHandoverFile(envelope(), 'FIELD-A17-field-notebook.json', NOW)
    const receipt = handoverRows().find((r) => r['原观察编号'] === 'obs-bridge4-001')!
    const result = runAction('handover', Number(receipt.id), '原件确认')
    expect(result.ok).toBe(true)
    expect(patrolRows().some((r) => r['原观察编号'] === 'obs-bridge4-001')).toBe(true)
  })

  it('同一文件同一观察只允许一次巡检确认', () => {
    importHandoverFile(envelope(), 'FIELD-A17-field-notebook.json', NOW)
    const receipt = handoverRows().find((r) => r['原观察编号'] === 'obs-bridge4-001')!
    expect(confirmHandoverReceipt(Number(receipt.id), CONFIRM_ON_SITE, NOW).ok).toBe(true)
    const again = confirmHandoverReceipt(Number(receipt.id), CONFIRM_ON_SITE, NOW)
    expect(again.ok).toBe(false)
    expect(again.message).toContain('只能确认一次')
    expect(patrolRows().filter((r) => r['原观察编号'] === 'obs-bridge4-001')).toHaveLength(1)
  })

  it('允许只保存接收原号待核，不产生巡检且预览/异常材料不能转待核', () => {
    importHandoverFile(
      envelope({
        observations: [
          {
            id: 'obs-nopoint',
            site: '4号桥',
            note: 'x',
            created: NOW,
            point: null,
          },
        ],
      }),
      'preview.json',
      NOW,
    )
    const preview = handoverRows().find((r) => r['原观察编号'] === 'obs-nopoint')!
    expect(preview['接收状态']).toBe(RECEIPT_PREVIEW)
    expect(saveHandoverPending(Number(preview.id), NOW).ok).toBe(false)

    importHandoverFile(envelope(), 'FIELD-A17-field-notebook.json', NOW)
    const receipt = handoverRows().find((r) => r['原观察编号'] === 'obs-bridge4-001')!
    const held = saveHandoverPending(Number(receipt.id), NOW)
    expect(held.ok).toBe(true)
    const reloaded = handoverRows().find((r) => r.id === receipt.id)!
    expect(reloaded['接收状态']).toBe(RECEIPT_PENDING)
    expect(reloaded['确认方式']).toBe('仅登记原号待核')
    expect(patrolRows().some((r) => r['原观察编号'] === 'obs-bridge4-001')).toBe(false)
    expect(confirmHandoverReceipt(Number(receipt.id), CONFIRM_ON_SITE, NOW).ok).toBe(true)
  })

  it('重复导入同一文件取回同一笔回执，不重复登记', () => {
    importHandoverFile(envelope(), 'FIELD-A17-field-notebook.json', NOW)
    importHandoverFile(envelope(), 'FIELD-A17-field-notebook.json', NOW)
    const matched = handoverRows().filter((r) => r['原观察编号'] === 'obs-bridge4-001')
    expect(matched).toHaveLength(1)
    expect(matched[0]['接收状态']).toBe(RECEIPT_PENDING)
    expect(patrolRows().filter((r) => r['原观察编号'] === 'obs-bridge4-001')).toHaveLength(0)
  })

  it('原手机恢复后带确认回执再导入，待核自动续办为已确认且仍只一笔巡检', () => {
    importHandoverFile(envelope(), 'FIELD-A17-field-notebook.json', NOW)
    const withOrigin = envelope({
      confirmations: [{ id: 'obs-bridge4-001', confirmedAt: '2026-08-21T02:00:00.000Z' }],
    })
    const summary = importHandoverFile(withOrigin, 'FIELD-A17-field-notebook.json', NOW)
    expect(summary.confirmed).toBe(1)
    const receipt = handoverRows().find((r) => r['原观察编号'] === 'obs-bridge4-001')!
    expect(receipt['接收状态']).toBe(RECEIPT_CONFIRMED)
    expect(receipt['确认方式']).toBe(CONFIRM_BY_ORIGIN)
    const patrol = patrolRows().filter((r) => r['原观察编号'] === 'obs-bridge4-001')
    expect(patrol).toHaveLength(1)
    // 再次导入不会再产生第二笔
    importHandoverFile(withOrigin, 'FIELD-A17-field-notebook.json', NOW)
    expect(patrolRows().filter((r) => r['原观察编号'] === 'obs-bridge4-001')).toHaveLength(1)
  })

  it('其他桥位材料与4号桥恢复互不卡住', () => {
    const multi = envelope({
      observations: [
        {
          id: 'obs-bridge4-001',
          site: '4号桥',
          note: '4号桥观察',
          created: '2026-08-20T23:42:00.000Z',
          point: { lat: 23.12841, lon: 113.26477, accuracy: 12 },
        },
        {
          id: 'obs-bridge5-002',
          site: '5号桥',
          note: '5号桥观察',
          created: '2026-08-20T23:55:00.000Z',
          point: { lat: 23.13011, lon: 113.27012, accuracy: 9 },
        },
      ],
    })
    const summary = importHandoverFile(multi, 'multi.json', NOW)
    expect(summary.pending).toBe(2)
    const bridge4 = handoverRows().find((r) => r['原观察编号'] === 'obs-bridge4-001')!
    expect(confirmHandoverReceipt(Number(bridge4.id), CONFIRM_ON_SITE, NOW).ok).toBe(true)
    const bridge5 = handoverRows().find((r) => r['原观察编号'] === 'obs-bridge5-002')!
    expect(bridge5['接收状态']).toBe(RECEIPT_PENDING)
    expect(confirmHandoverReceipt(Number(bridge5.id), CONFIRM_ON_SITE, NOW).ok).toBe(true)
  })

  it('坏文件被拒收且不写入任何回执', () => {
    const before = handoverRows().length
    const summary = importHandoverFile('{broken', 'broken.json', NOW)
    expect(summary.ok).toBe(false)
    expect(handoverRows()).toHaveLength(before)
  })

  it('巡检重新导出仍带原手机原编号、原采集时间与实际点位', () => {
    importHandoverFile(envelope(), 'FIELD-A17-field-notebook.json', NOW)
    const receipt = handoverRows().find((r) => r['原观察编号'] === 'obs-bridge4-001')!
    confirmHandoverReceipt(Number(receipt.id), CONFIRM_ON_SITE, NOW)
    const { content } = exportEntries('patrol')
    expect(content).toContain('原设备编号')
    expect(content).toContain('原观察编号')
    expect(content).toContain('原采集时间')
    expect(content).toContain('FIELD-A17')
    expect(content).toContain('obs-bridge4-001')
  })

  it('回执键由原设备编号与原观察编号组合，保证跨导入稳定', () => {
    expect(receiptKey('FIELD-A17', 'obs-1')).toBe('FIELD-A17::obs-1')
    expect(
      receiptKeyOf({ 原设备编号: 'FIELD-A17', 原观察编号: 'obs-1' } as unknown as EntryRow),
    ).toBe('FIELD-A17::obs-1')
  })
})
