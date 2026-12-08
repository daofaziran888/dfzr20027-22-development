import { MODULE_BY_KEY } from '@/data/modules'
import { allRows, listRows, resetRows, saveRows } from '@/data/local-store'
import type { ActionResult, EntryRow, ModuleMeta, OverviewResult, PageResult } from '@/data/types'
import { domainFor } from '@/domain'
import {
  blockedReceiptReasons,
  buildPatrolFromReceipt,
  buildReceipt,
  canConfirm,
  CONFIRM_BY_ORIGIN,
  CONFIRM_ON_SITE,
  effectiveDeviceId,
  parseHandoverFile,
  receiptKey,
  receiptKeyOf,
  RECEIPT_ABNORMAL,
  RECEIPT_CONFIRMED,
  RECEIPT_PENDING,
  RECEIPT_PREVIEW,
} from '@/domain/handover'
import type { HandoverImportSummary } from '@/domain/handover'

// 会写进数据的「往回走」动作：命中就把这条记录标成异常态，看板上能一眼看出来。
const NEGATIVE_ACTIONS = ['撤回', '撤销', '作废', '拒绝', '驳回', '停用', '忽略', '下线', '回滚']

export function moduleMeta(key: string): ModuleMeta {
  const meta = MODULE_BY_KEY.get(key)
  if (!meta) {
    throw new Error(`没有登记名为 ${key} 的业务模块`)
  }
  return meta
}

export function filterRows(rows: EntryRow[], filters: Record<string, string>): EntryRow[] {
  const pairs = Object.entries(filters).filter(([, value]) => value.trim() !== '')
  if (pairs.length === 0) {
    return rows
  }
  return rows.filter((row) =>
    pairs.every(([field, value]) => String(row[field] ?? '').includes(value.trim())),
  )
}

export function listEntries(key: string, filters: Record<string, string> = {}): PageResult {
  const matched = filterRows(listRows(key), filters)
  return { items: matched, total: matched.length, page: 1, size: matched.length }
}

export function createEntry(key: string, values: Record<string, string>): ActionResult {
  const meta = moduleMeta(key)
  const missing = domainFor(key).validate(values)
  if (missing.length) {
    return { ok: false, message: `缺少必填字段：${missing.join('、')}` }
  }
  const rows = listRows(key)
  const id = Math.max(0, ...rows.map((row) => Number(row.id) || 0)) + 1
  const entry: EntryRow = {
    id,
    ...Object.fromEntries(meta.fields.map((field) => [field, values[field]?.trim() ?? ''])),
    status: meta.statuses[0],
    pending: true,
    abnormal: false,
  }
  saveRows(key, [...rows, entry])
  return { ok: true, message: `${meta.entity}已登记` }
}

export function runAction(key: string, id: number, action: string): ActionResult {
  const meta = moduleMeta(key)
  const target = domainFor(key).actionTarget(action)
  if (!target) {
    return { ok: false, message: `${meta.entity}没有登记「${action}」这个动作` }
  }
  if (key === 'handover') {
    if (action === '原件确认') {
      return confirmHandoverReceipt(id, CONFIRM_ON_SITE)
    }
    if (action === '登记待核') {
      return saveHandoverPending(id)
    }
  }
  const rows = listRows(key)
  const index = rows.findIndex((row) => Number(row.id) === id)
  if (index < 0) {
    return { ok: false, message: `没有找到编号为 ${id} 的${meta.entity}` }
  }
  const hold = meta.hold
  if (hold && action === hold.action) {
    const link = rows[index][hold.match_field]
    if (!link || listRows(hold.source).some(row => row[hold.match_field] === link && row.status === hold.source_status)) {
      return { ok: false, message: hold.message }
    }
  }
  const lastStatus = meta.statuses[meta.statuses.length - 1]
  const updated: EntryRow = {
    ...rows[index],
    status: target,
    pending: target !== lastStatus && target !== '已确认',
    abnormal: NEGATIVE_ACTIONS.some((verb) => action.startsWith(verb)),
  }
  const next = [...rows]
  next[index] = updated
  saveRows(key, next)
  return { ok: true, message: `${meta.entity}已${action}，当前状态「${target}」` }
}

export function resetModule(key: string): PageResult {
  resetRows(key)
  return listEntries(key)
}

function nextId(rows: EntryRow[]): number {
  return Math.max(0, ...rows.map((row) => Number(row.id) || 0)) + 1
}

function stampTime(now: string): string {
  return now.replace('T', ' ').slice(0, 16)
}

/**
 * 接收手机导入的外勤签认文件：逐条辨认原设备的观察并形成回执。
 * - 可独立核实的原件进「待核」，等待现场确认或原手机回执；
 * - 预览件、无点位的记录只作留存，不能确认；
 * - 同一文件同一观察重复导入只取回原回执，不会重复形成巡检；
 * - 原手机恢复后带确认回执再次导入，待核回执自动取回同一笔并转为已确认。
 */
export function importHandoverFile(
  text: string,
  filename: string,
  nowIso: string = new Date().toISOString(),
): HandoverImportSummary {
  const parsed = parseHandoverFile(text, filename)
  if (!parsed.ok || !parsed.observations.length) {
    return {
      ok: false,
      message: parsed.problems.join('；') || `${filename} 没有可辨认的观察记录`,
      received: 0,
      pending: 0,
      previewOnly: 0,
      abnormal: 0,
      confirmed: 0,
      skipped: 0,
      problems: parsed.problems,
    }
  }
  const rows = [...listRows('handover')]
  const patrolRows = [...listRows('patrol')]
  const byKey = new Map(rows.map((row) => [receiptKeyOf(row), row]))
  const receivedAt = stampTime(nowIso)
  const problems = [...parsed.problems]
  let pending = 0
  let previewOnly = 0
  let abnormal = 0
  let confirmed = 0
  let skipped = 0

  for (const obs of parsed.observations) {
    const deviceId = effectiveDeviceId(obs, parsed)
    const key = receiptKey(deviceId, obs.id)
    const originConfirmedAt = parsed.confirmations[obs.id] || obs.confirmedAt || ''
    const existing = byKey.get(key)
    if (existing) {
      const status = String(existing['接收状态'] ?? existing.status)
      existing['最后核对'] = receivedAt
      existing['来源文件'] = filename
      if (status === RECEIPT_CONFIRMED) {
        skipped += 1
      } else if (originConfirmedAt && canConfirm(obs, parsed)) {
        // 原手机确认回执可查后，把同一笔待核自动取回并确认（巡检去重）。
        const linked = String(existing['关联巡检'] ?? '')
        if (linked || patrolRows.some((row) => receiptKeyOf(row) === key)) {
          skipped += 1
        } else {
          const patrol = buildPatrolFromReceipt(
            existing,
            nextId(patrolRows),
            CONFIRM_BY_ORIGIN,
            nowIso,
          )
          patrolRows.push(patrol)
          Object.assign(existing, {
            status: RECEIPT_CONFIRMED,
            pending: false,
            接收状态: RECEIPT_CONFIRMED,
            确认方式: CONFIRM_BY_ORIGIN,
            关联巡检: `巡检#${patrol.id}`,
          })
          confirmed += 1
        }
      } else if (status !== RECEIPT_PENDING && status !== RECEIPT_PREVIEW && status !== RECEIPT_ABNORMAL) {
        skipped += 1
      } else {
        pending += status === RECEIPT_PENDING ? 1 : 0
        previewOnly += status === RECEIPT_PREVIEW ? 1 : 0
        abnormal += status === RECEIPT_ABNORMAL ? 1 : 0
      }
      continue
    }
    const receipt: EntryRow = { ...buildReceipt(obs, parsed, receivedAt), id: nextId(rows) }
    const status = String(receipt['接收状态'])
    if (status === RECEIPT_PREVIEW || status === RECEIPT_ABNORMAL) {
      rows.push(receipt)
      byKey.set(key, receipt)
      previewOnly += status === RECEIPT_PREVIEW ? 1 : 0
      abnormal += status === RECEIPT_ABNORMAL ? 1 : 0
      if (status === RECEIPT_PREVIEW) {
        problems.push(`观察 ${obs.id} 为预览或未注明实际点位，仅留存不确认`)
      } else {
        problems.push(`观察 ${obs.id} 缺少可核实原件信息，列为异常留存`)
      }
      continue
    }
    if (originConfirmedAt && canConfirm(obs, parsed)) {
      const patrol = buildPatrolFromReceipt(receipt, nextId(patrolRows), CONFIRM_BY_ORIGIN, nowIso)
      patrolRows.push(patrol)
      Object.assign(receipt, {
        status: RECEIPT_CONFIRMED,
        pending: false,
        接收状态: RECEIPT_CONFIRMED,
        确认方式: CONFIRM_BY_ORIGIN,
        关联巡检: `巡检#${patrol.id}`,
      })
      confirmed += 1
    } else {
      pending += 1
    }
    rows.push(receipt)
    byKey.set(key, receipt)
  }

  saveRows('patrol', patrolRows)
  saveRows('handover', rows)
  const received = rows.length
  return {
    ok: true,
    message: `已接收 ${parsed.observations.length} 条外勤观察：待核 ${pending} 条、已确认 ${confirmed} 条、预览/异常留存 ${previewOnly + abnormal} 条`,
    received,
    pending,
    previewOnly,
    abnormal,
    confirmed,
    skipped,
    problems,
  }
}

type HandoverTarget =
  | { ok: true; rows: EntryRow[]; index: number; receipt: EntryRow }
  | { ok: false; message: string }

function findHandover(id: number): HandoverTarget {
  const rows = [...listRows('handover')]
  const index = rows.findIndex((row) => Number(row.id) === id)
  if (index < 0) {
    return { ok: false, message: `没有找到编号为 ${id} 的外勤接收回执` }
  }
  return { ok: true, rows, index, receipt: rows[index] }
}

/** 凭可独立核实的原件替该次巡检发出确认，并形成唯一一笔巡检记录。 */
export function confirmHandoverReceipt(
  id: number,
  way: string = CONFIRM_ON_SITE,
  nowIso: string = new Date().toISOString(),
): ActionResult {
  const found = findHandover(id)
  if (!found.ok) return found
  const { rows, index, receipt } = found
  const status = String(receipt['接收状态'] ?? receipt.status)
  if (status === RECEIPT_CONFIRMED) {
    return { ok: false, message: `回执 #${id} 已确认（${receipt['确认方式'] || '已登记'}），同一观察只能确认一次` }
  }
  const block = blockedReceiptReasons(receipt)
  if (block.length) {
    return { ok: false, message: `回执 #${id} 不能确认：${block.join('、')}` }
  }
  const key = receiptKeyOf(receipt)
  const patrolRows = [...listRows('patrol')]
  if (patrolRows.some((row) => receiptKeyOf(row) === key)) {
    return { ok: false, message: '该外勤观察已形成巡检确认，不能重复登记' }
  }
  const patrol = buildPatrolFromReceipt(receipt, nextId(patrolRows), way, nowIso)
  patrolRows.push(patrol)
  saveRows('patrol', patrolRows)
  rows[index] = {
    ...receipt,
    status: RECEIPT_CONFIRMED,
    pending: false,
    abnormal: false,
    接收状态: RECEIPT_CONFIRMED,
    确认方式: way,
    关联巡检: `巡检#${patrol.id}`,
    最后核对: stampTime(nowIso),
  }
  saveRows('handover', rows)
  return { ok: true, message: `回执 #${id} 已凭${way}确认，形成巡检 #${patrol.id}（保留原编号与采集时间）` }
}

/** 只保存接收原号，等原手机确认可查后再办，不形成巡检。 */
export function saveHandoverPending(
  id: number,
  nowIso: string = new Date().toISOString(),
): ActionResult {
  const found = findHandover(id)
  if (!found.ok) return found
  const { rows, index, receipt } = found
  const status = String(receipt['接收状态'] ?? receipt.status)
  if (status === RECEIPT_CONFIRMED) {
    return { ok: false, message: `回执 #${id} 已确认，无需再登记待核` }
  }
  if (status === RECEIPT_PREVIEW || status === RECEIPT_ABNORMAL) {
    return { ok: false, message: `回执 #${id} 属于${status}材料，不能登记为待核事实` }
  }
  rows[index] = {
    ...receipt,
    status: RECEIPT_PENDING,
    pending: true,
    接收状态: RECEIPT_PENDING,
    确认方式: '仅登记原号待核',
    最后核对: stampTime(nowIso),
  }
  saveRows('handover', rows)
  return { ok: true, message: `回执 #${id} 已登记原号待核，待原手机确认可查后续办` }
}

function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value)
  if (/^[=+@-]/.test(text)) text = `'${text}`
  return `"${text.replace(/"/g, '""')}"`
}

export function exportEntries(
  key: string,
  filters: Record<string, string> = {},
): { filename: string; content: string } {
  const meta = moduleMeta(key)
  // \u5DE1\u68C0\u91CD\u65B0\u5BFC\u51FA\u65F6\uFF0C\u5916\u52E4\u6062\u590D\u7684\u8BB0\u5F55\u5FC5\u987B\u4ECD\u80FD\u770B\u5230\u539F\u624B\u673A\u539F\u7F16\u53F7\u548C\u91C7\u96C6\u65F6\u95F4\u3002
  const extraColumns =
    key === 'patrol'
      ? ['\u539F\u8BBE\u5907\u7F16\u53F7', '\u539F\u89C2\u5BDF\u7F16\u53F7', '\u539F\u91C7\u96C6\u65F6\u95F4', '\u5B9E\u9645\u70B9\u4F4D', '\u5916\u52E4\u63A5\u6536\u56DE\u6267']
      : []
  const header = ['id', ...meta.fields, ...extraColumns, 'status']
  const lines = [header.map(csvCell).join(',')]
  for (const row of filterRows(listRows(key), filters)) {
    lines.push(
      [
        row.id,
        ...meta.fields.map((field) => row[field] ?? ''),
        ...extraColumns.map((field) => row[field] ?? ''),
        row.status,
      ].map(csvCell).join(','),
    )
  }
  return { filename: `${meta.key}.csv`, content: `\uFEFF${lines.join('\n')}` }
}

export function downloadEntries(key: string, filters: Record<string, string> = {}): void {
  const { filename, content } = exportEntries(key, filters)
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  URL.revokeObjectURL(url)
}

export function loadOverview(): OverviewResult {
  const rows = allRows()
  const modules = [...MODULE_BY_KEY.values()].map((meta) => {
    const entries = rows[meta.key] ?? []
    return {
      name: meta.name,
      created: entries.length,
      pending: entries.filter((row) => row.pending).length,
      abnormal: entries.filter((row) => row.abnormal).length,
    }
  })
  const cards = [
    { label: '业务模块', value: modules.length },
    { label: '登记总量', value: modules.reduce((sum, item) => sum + item.created, 0) },
    { label: '待处理', value: modules.reduce((sum, item) => sum + item.pending, 0) },
    { label: '异常量', value: modules.reduce((sum, item) => sum + item.abnormal, 0) },
  ]
  return { cards, modules }
}
