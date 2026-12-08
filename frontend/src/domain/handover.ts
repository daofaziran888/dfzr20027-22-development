import type { EntryRow } from '@/data/types'

export const MODULE = 'handover'
export const ENTITY = '外勤接收回执'
export const NAME = '外勤接收回执'
export const OPERATION_TERM = '原件确认'

export const FIELDS = [
  '原设备编号',
  '原观察编号',
  '原采集时间',
  '点位名称',
  '实际点位',
  '观察笔记',
  '来源文件',
  '接收时间',
  '接收状态',
  '确认方式',
  '关联巡检',
  '最后核对',
]
export const REQUIRED_FIELDS = ['原设备编号', '原观察编号', '原采集时间', '来源文件']
export const STATUS_ORDER = ['待核', '已确认', '预览留存', '异常留存', '已撤回']
export const ACTION_RULES: Record<string, string> = {
  原件确认: '已确认',
  登记待核: '待核',
  撤回记录: '已撤回',
}

// 接收状态：待核（可确认可挂起）、已确认（已形成巡检）、预览留存、异常留存（均不可确认）。
export const RECEIPT_PENDING = '待核'
export const RECEIPT_CONFIRMED = '已确认'
export const RECEIPT_PREVIEW = '预览留存'
export const RECEIPT_ABNORMAL = '异常留存'

export const CONFIRM_ON_SITE = '现场原件确认'
export const CONFIRM_BY_ORIGIN = '原手机确认回执'
export const CONFIRM_PENDING = '仅登记原号待核'

export type HandoverPoint = { lat: number; lon: number; accuracy?: number }

export type ImportedObservation = {
  id: string
  site: string
  note: string
  created: string
  point: HandoverPoint | null
  deviceId?: string
  preview?: boolean
  confirmedAt?: string
}

export type ParsedHandoverFile = {
  ok: boolean
  filename: string
  format: string
  deviceId: string
  exportedAt: string
  preview: boolean
  /** 原手机失联恢复后补回的确认回执：原观察编号 -> 原确认时间 */
  confirmations: Record<string, string>
  observations: ImportedObservation[]
  problems: string[]
}

export type HandoverImportSummary = {
  ok: boolean
  message: string
  received: number
  pending: number
  previewOnly: number
  abnormal: number
  confirmed: number
  skipped: number
  problems: string[]
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/**
 * 辨认手机导入的外勤文件：
 * - 新版带设备编号、导出时间、观察清单的签认封套；
 * - 旧版直接导出观察数组的文件（没有原设备编号，不能凭原件确认）；
 * - 无法解析或缺观察清单的，整体拒收并说明原因，不强行登记。
 */
export function parseHandoverFile(text: string, filename: string): ParsedHandoverFile {
  const base: ParsedHandoverFile = {
    ok: false,
    filename,
    format: '',
    deviceId: '',
    exportedAt: '',
    preview: false,
    confirmations: {},
    observations: [],
    problems: [],
  }
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return { ...base, problems: [`${filename} 不是可辨认的 JSON 文件，已作为异常材料拒收`] }
  }
  if (Array.isArray(data)) {
    const problems: string[] = []
    const observations = data
      .map((item) => normalizeObservation(item, problems))
      .filter((item): item is ImportedObservation => item !== null)
    return { ...base, ok: true, format: 'legacy-array', observations, problems }
  }
  const envelope = asRecord(data)
  if (!envelope) {
    return { ...base, problems: [`${filename} 结构无法识别，不能登记外勤接收回执`] }
  }
  if (!Array.isArray(envelope.observations)) {
    return { ...base, problems: [`${filename} 缺少 observations 观察清单，不能登记`] }
  }
  const problems: string[] = []
  const observations = envelope.observations
    .map((item) => normalizeObservation(item, problems))
    .filter((item): item is ImportedObservation => item !== null)
  const confirmations: Record<string, string> = {}
  if (Array.isArray(envelope.confirmations)) {
    for (const item of envelope.confirmations) {
      const rec = asRecord(item)
      if (rec && typeof rec.id === 'string' && typeof rec.confirmedAt === 'string') {
        confirmations[rec.id] = rec.confirmedAt
      }
    }
  }
  return {
    ok: true,
    filename,
    format: typeof envelope.format === 'string' ? envelope.format : 'unknown-envelope',
    deviceId: typeof envelope.deviceId === 'string' ? envelope.deviceId : '',
    exportedAt: typeof envelope.exportedAt === 'string' ? envelope.exportedAt : '',
    preview: envelope.preview === true,
    confirmations,
    observations,
    problems,
  }
}

function normalizeObservation(raw: unknown, problems: string[]): ImportedObservation | null {
  const rec = asRecord(raw)
  if (!rec) {
    problems.push('存在不是对象的观察条目，已跳过')
    return null
  }
  const id = typeof rec.id === 'string' ? rec.id : ''
  if (!id) {
    problems.push('观察条目缺少原观察编号，已列为异常材料，不登记为巡检结果')
    return null
  }
  let point: HandoverPoint | null = null
  const rawPoint = asRecord(rec.point)
  if (rawPoint && isFiniteNumber(rawPoint.lat) && isFiniteNumber(rawPoint.lon)) {
    point = {
      lat: rawPoint.lat,
      lon: rawPoint.lon,
      accuracy: isFiniteNumber(rawPoint.accuracy) ? rawPoint.accuracy : undefined,
    }
  }
  return {
    id,
    site: typeof rec.site === 'string' ? rec.site : '',
    note: typeof rec.note === 'string' ? rec.note : '',
    created: typeof rec.created === 'string' ? rec.created : '',
    point,
    deviceId: typeof rec.deviceId === 'string' ? rec.deviceId : undefined,
    preview: rec.preview === true,
    confirmedAt: typeof rec.confirmedAt === 'string' ? rec.confirmedAt : undefined,
  }
}

export function effectiveDeviceId(obs: ImportedObservation, file: ParsedHandoverFile): string {
  return file.deviceId || obs.deviceId || ''
}

/**
 * 凭原件确认前必须能独立核实：原设备编号、原观察编号、原采集时间、实际点位齐备，
 * 且材料不是普通预览件。任一项不满足都只能留存，不能当作已确认事实。
 */
export function blockedReasons(obs: ImportedObservation, file: ParsedHandoverFile): string[] {
  const reasons: string[] = []
  if (!effectiveDeviceId(obs, file)) reasons.push('缺少原设备编号')
  if (!obs.id) reasons.push('缺少原观察编号')
  if (!obs.created || Number.isNaN(Date.parse(obs.created))) reasons.push('原采集时间缺失或无法辨认')
  if (!obs.point) reasons.push('未注明实际点位')
  if (file.preview || obs.preview) reasons.push('仅为预览材料，不能作为签认事实')
  return reasons
}

export function canConfirm(obs: ImportedObservation, file: ParsedHandoverFile): boolean {
  return blockedReasons(obs, file).length === 0
}

/** 导入时的初始接收状态：预览/无点位一律留存，结构性问题列异常，其余进待核。 */
export function classifyReceipt(obs: ImportedObservation, file: ParsedHandoverFile): string {
  if (file.preview || obs.preview || !obs.point) return RECEIPT_PREVIEW
  if (
    !effectiveDeviceId(obs, file) ||
    !obs.id ||
    !obs.created ||
    Number.isNaN(Date.parse(obs.created))
  ) {
    return RECEIPT_ABNORMAL
  }
  return RECEIPT_PENDING
}

export function receiptKey(deviceId: string, observationId: string): string {
  return `${deviceId}::${observationId}`
}

export function receiptKeyOf(row: Record<string, unknown>): string {
  return receiptKey(String(row['原设备编号'] ?? ''), String(row['原观察编号'] ?? ''))
}

export function formatPoint(point: HandoverPoint | null): string {
  if (!point) return ''
  const accuracy =
    point.accuracy === undefined ? '' : `（±${Math.round(point.accuracy)} 米）`
  return `${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}${accuracy}`
}

/** 把一条外勤观察构造成接收回执（id 与落盘由本地服务负责）。 */
export function buildReceipt(
  obs: ImportedObservation,
  file: ParsedHandoverFile,
  receivedAt: string,
): EntryRow {
  const status = classifyReceipt(obs, file)
  const row: EntryRow = {
    id: 0,
    status,
    pending: status === RECEIPT_PENDING,
    abnormal: false,
    原设备编号: effectiveDeviceId(obs, file),
    原观察编号: obs.id,
    原采集时间: obs.created,
    点位名称: obs.site,
    实际点位: formatPoint(obs.point),
    观察笔记: obs.note,
    来源文件: file.filename,
    接收时间: receivedAt,
    接收状态: status,
    确认方式: '',
    关联巡检: '',
    最后核对: receivedAt,
  }
  return row
}

/** 已落库回执上仍可核实的阻断原因（预览留存、异常留存不能再转确认）。 */
export function blockedReceiptReasons(receipt: EntryRow): string[] {
  const status = String(receipt['接收状态'] ?? receipt.status ?? '')
  if (status === RECEIPT_PREVIEW) return ['预览材料或未注明实际点位，不能确认']
  if (status === RECEIPT_ABNORMAL) return ['异常材料信息不完整，不能确认']
  const reasons: string[] = []
  if (!String(receipt['原设备编号'] ?? '').trim()) reasons.push('缺少原设备编号')
  if (!String(receipt['原观察编号'] ?? '').trim()) reasons.push('缺少原观察编号')
  const created = String(receipt['原采集时间'] ?? '')
  if (!created || Number.isNaN(Date.parse(created))) reasons.push('原采集时间缺失或无法辨认')
  if (!String(receipt['实际点位'] ?? '').trim()) reasons.push('未注明实际点位')
  return reasons
}

/**
 * 由接收回执生成巡检记录：保留原手机的原编号与采集时间，
 * 点位编号采用可回溯的外勤编号，确认方式写进检查员字段。
 */
export function buildPatrolFromReceipt(
  receipt: EntryRow,
  patrolId: number,
  way: string,
  now: string,
): EntryRow {
  const deviceId = String(receipt['原设备编号'] ?? '')
  const observationId = String(receipt['原观察编号'] ?? '')
  const collectedAt = String(receipt['原采集时间'] ?? '')
  const site = String(receipt['点位名称'] ?? '')
  const note = String(receipt['观察笔记'] ?? '')
  return {
    id: patrolId,
    status: '已确认',
    pending: false,
    abnormal: false,
    点位编号: `HB-${deviceId}-${observationId}`,
    检查日期: collectedAt.slice(0, 10),
    检查员: way === CONFIRM_BY_ORIGIN ? '外勤原件（原手机确认）' : '外勤接班确认',
    装备状态: '依据外勤原件确认',
    缺损登记: '',
    现场照片: '',
    备注: `${site}｜${note}`.slice(0, 200),
    原设备编号: deviceId,
    原观察编号: observationId,
    原采集时间: collectedAt,
    实际点位: String(receipt['实际点位'] ?? ''),
    外勤接收回执: `回执#${receipt.id}`,
    确认时间: now,
  }
}

export function validate(values: Record<string, string>): string[] {
  return REQUIRED_FIELDS.filter((field) => !values[field]?.trim())
}

export function actionTarget(action: string): string | undefined {
  return ACTION_RULES[action]
}

export function domainSnapshot(rows: EntryRow[]) {
  return {
    module: MODULE,
    entity: ENTITY,
    artifact: `${ENTITY}台账`,
    count: rows.length,
    abnormal: rows.filter((r) => r.abnormal).length,
    pending: rows.filter((r) => String(r['接收状态']) === RECEIPT_PENDING).length,
    confirmed: rows.filter((r) => String(r['接收状态']) === RECEIPT_CONFIRMED).length,
    byStatus: Object.fromEntries(
      STATUS_ORDER.map((s) => [s, rows.filter((r) => String(r['接收状态']) === s).length]),
    ),
  }
}
