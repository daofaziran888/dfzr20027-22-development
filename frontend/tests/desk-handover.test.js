/**
 * 移动端工作台 /desk 的外勤接收纯规则测试。
 * handover.js 不依赖 DOM / IndexedDB，直接在 Node 下验证，与业务工作台规则保持一致。
 */
import { describe, expect, it } from 'vitest'
import {
  blockedReasons,
  buildPatrolFromReceipt,
  buildReceipt,
  canConfirm,
  classifyReceipt,
  CONFIRM_BY_ORIGIN,
  parseHandoverFile,
  receiptKey,
  receiptKeyOf,
  RECEIPT_ABNORMAL,
  RECEIPT_CONFIRMED,
  RECEIPT_PENDING,
  RECEIPT_PREVIEW,
} from '../public/desk/handover.js'

const NOW = '2026-08-21T01:10:00.000Z'
const POINT = { lat: 23.12841, lon: 113.26477, accuracy: 12 }

function envelope(overrides = {}) {
  return {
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
        point: POINT,
      },
    ],
    ...overrides,
  }
}

describe('desk 外勤文件辨认', () => {
  it('4号桥签认文件可被辨认且可凭原件确认', () => {
    const parsed = parseHandoverFile(JSON.stringify(envelope()), 'FIELD-A17.json')
    expect(parsed.ok).toBe(true)
    expect(parsed.deviceId).toBe('FIELD-A17')
    expect(canConfirm(parsed.observations[0], parsed)).toBe(true)
    expect(blockedReasons(parsed.observations[0], parsed)).toEqual([])
  })

  it('预览封套与无点位观察只能留存，不能确认', () => {
    const preview = parseHandoverFile(JSON.stringify(envelope({ preview: true })), 'p.json')
    expect(canConfirm(preview.observations[0], preview)).toBe(false)
    expect(classifyReceipt(preview.observations[0], preview)).toBe(RECEIPT_PREVIEW)

    const noPoint = parseHandoverFile(
      JSON.stringify(
        envelope({
          observations: [
            { id: 'obs-np', site: '4号桥', note: 'x', created: NOW, point: null },
          ],
        }),
      ),
      'np.json',
    )
    expect(classifyReceipt(noPoint.observations[0], noPoint)).toBe(RECEIPT_PREVIEW)
    expect(blockedReasons(noPoint.observations[0], noPoint)).toContain('未注明实际点位')
  })

  it('缺原设备编号的旧数组文件列为异常留存', () => {
    const parsed = parseHandoverFile(
      JSON.stringify([
        { id: 'obs-legacy', site: '4号桥', note: 'x', created: NOW, point: POINT },
      ]),
      'legacy.json',
    )
    expect(classifyReceipt(parsed.observations[0], parsed)).toBe(RECEIPT_ABNORMAL)
    expect(blockedReasons(parsed.observations[0], parsed)).toContain('缺少原设备编号')
  })

  it('坏 JSON 与缺观察清单的文件整体拒收', () => {
    expect(parseHandoverFile('xxx', 'bad.json').ok).toBe(false)
    expect(
      parseHandoverFile(JSON.stringify({ deviceId: 'X' }), 'no-obs.json').ok,
    ).toBe(false)
  })

  it('能读出原手机恢复后补回的确认回执', () => {
    const parsed = parseHandoverFile(
      JSON.stringify(
        envelope({
          confirmations: [{ id: 'obs-bridge4-001', confirmedAt: NOW }],
        }),
      ),
      'f.json',
    )
    expect(parsed.confirmations['obs-bridge4-001']).toBe(NOW)
  })
})

describe('desk 回执与巡检构造', () => {
  it('待核回执保留原设备编号、原时间和实际点位', () => {
    const parsed = parseHandoverFile(JSON.stringify(envelope()), 'f.json')
    const receipt = buildReceipt(parsed.observations[0], parsed, '2026-08-21 09:10')
    expect(receipt.key).toBe('FIELD-A17::obs-bridge4-001')
    expect(receipt.接收状态).toBe(RECEIPT_PENDING)
    expect(receipt.原设备编号).toBe('FIELD-A17')
    expect(receipt.原采集时间).toBe('2026-08-20T23:42:00.000Z')
    expect(receipt.实际点位).toContain('113.26477')
  })

  it('由回执形成的巡检保留原编号与采集时间，且同一键稳定可去重', () => {
    const parsed = parseHandoverFile(JSON.stringify(envelope()), 'f.json')
    const receipt = buildReceipt(parsed.observations[0], parsed, '2026-08-21 09:10')
    const patrol = buildPatrolFromReceipt(receipt, 1, CONFIRM_BY_ORIGIN, NOW)
    expect(patrol.status).toBe('已确认')
    expect(patrol.原设备编号).toBe('FIELD-A17')
    expect(patrol.原观察编号).toBe('obs-bridge4-001')
    expect(patrol.检查日期).toBe('2026-08-20')
    expect(receiptKeyOf(patrol)).toBe(receiptKey('FIELD-A17', 'obs-bridge4-001'))
    expect(receiptKeyOf(receipt)).toBe(receiptKeyOf(patrol))
  })

  it('状态常量与业务工作台取值一致', () => {
    expect([RECEIPT_PENDING, RECEIPT_CONFIRMED, RECEIPT_PREVIEW, RECEIPT_ABNORMAL]).toEqual([
      '待核',
      '已确认',
      '预览留存',
      '异常留存',
    ])
  })
})
