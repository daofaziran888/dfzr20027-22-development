// 外勤文件接收回执：换机后辨认原设备的签认文件，规则与业务工作台 src/domain/handover.ts 对齐。
// 纯函数、不依赖 DOM，便于在 Node 下直接测试。

export const RECEIPT_PENDING = "待核";
export const RECEIPT_CONFIRMED = "已确认";
export const RECEIPT_PREVIEW = "预览留存";
export const RECEIPT_ABNORMAL = "异常留存";

export const CONFIRM_ON_SITE = "现场原件确认";
export const CONFIRM_BY_ORIGIN = "原手机确认回执";

export function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function asRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value
    : null;
}

/**
 * 辨认手机导入的外勤文件：
 * - 新版带设备编号、导出时间、观察清单与可选确认回执的签认封套；
 * - 旧版直接是观察数组的文件（没有原设备编号，无法凭原件确认）；
 * - 无法解析或缺观察清单的整体拒收，不强行登记为巡检。
 */
export function parseHandoverFile(text, filename) {
  const base = {
    ok: false,
    filename,
    format: "",
    deviceId: "",
    exportedAt: "",
    preview: false,
    confirmations: {},
    observations: [],
    problems: [],
  };
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return {
      ...base,
      problems: [`${filename} 不是可辨认的 JSON 文件，已作为异常材料拒收`],
    };
  }
  if (Array.isArray(data)) {
    const problems = [];
    const observations = data
      .map((item) => normalizeObservation(item, problems))
      .filter(Boolean);
    return { ...base, ok: true, format: "legacy-array", observations, problems };
  }
  const envelope = asRecord(data);
  if (!envelope) {
    return { ...base, problems: [`${filename} 结构无法识别，不能登记外勤接收回执`] };
  }
  if (!Array.isArray(envelope.observations)) {
    return { ...base, problems: [`${filename} 缺少 observations 观察清单，不能登记`] };
  }
  const problems = [];
  const observations = envelope.observations
    .map((item) => normalizeObservation(item, problems))
    .filter(Boolean);
  const confirmations = {};
  if (Array.isArray(envelope.confirmations)) {
    for (const item of envelope.confirmations) {
      const rec = asRecord(item);
      if (rec && typeof rec.id === "string" && typeof rec.confirmedAt === "string") {
        confirmations[rec.id] = rec.confirmedAt;
      }
    }
  }
  return {
    ok: true,
    filename,
    format: typeof envelope.format === "string" ? envelope.format : "unknown-envelope",
    deviceId: typeof envelope.deviceId === "string" ? envelope.deviceId : "",
    exportedAt: typeof envelope.exportedAt === "string" ? envelope.exportedAt : "",
    preview: envelope.preview === true,
    confirmations,
    observations,
    problems,
  };
}

function normalizeObservation(raw, problems) {
  const rec = asRecord(raw);
  if (!rec) {
    problems.push("存在不是对象的观察条目，已跳过");
    return null;
  }
  const id = typeof rec.id === "string" ? rec.id : "";
  if (!id) {
    problems.push("观察条目缺少原观察编号，已列为异常材料，不登记为巡检结果");
    return null;
  }
  let point = null;
  const rawPoint = asRecord(rec.point);
  if (rawPoint && isFiniteNumber(rawPoint.lat) && isFiniteNumber(rawPoint.lon)) {
    point = {
      lat: rawPoint.lat,
      lon: rawPoint.lon,
      accuracy: isFiniteNumber(rawPoint.accuracy) ? rawPoint.accuracy : undefined,
    };
  }
  return {
    id,
    site: typeof rec.site === "string" ? rec.site : "",
    note: typeof rec.note === "string" ? rec.note : "",
    created: typeof rec.created === "string" ? rec.created : "",
    point,
    deviceId: typeof rec.deviceId === "string" ? rec.deviceId : undefined,
    preview: rec.preview === true,
    confirmedAt: typeof rec.confirmedAt === "string" ? rec.confirmedAt : undefined,
  };
}

export function effectiveDeviceId(obs, file) {
  return file.deviceId || obs.deviceId || "";
}

/**
 * 凭原件确认前必须能独立核实：原设备编号、原观察编号、原采集时间、实际点位齐备，
 * 且材料不是普通预览件。
 */
export function blockedReasons(obs, file) {
  const reasons = [];
  if (!effectiveDeviceId(obs, file)) reasons.push("缺少原设备编号");
  if (!obs.id) reasons.push("缺少原观察编号");
  if (!obs.created || Number.isNaN(Date.parse(obs.created)))
    reasons.push("原采集时间缺失或无法辨认");
  if (!obs.point) reasons.push("未注明实际点位");
  if (file.preview || obs.preview) reasons.push("仅为预览材料，不能作为签认事实");
  return reasons;
}

export function canConfirm(obs, file) {
  return blockedReasons(obs, file).length === 0;
}

/** 导入初始接收状态：预览/无点位只留存，结构性问题列异常，其余进待核。 */
export function classifyReceipt(obs, file) {
  if (file.preview || obs.preview || !obs.point) return RECEIPT_PREVIEW;
  if (
    !effectiveDeviceId(obs, file) ||
    !obs.id ||
    !obs.created ||
    Number.isNaN(Date.parse(obs.created))
  ) {
    return RECEIPT_ABNORMAL;
  }
  return RECEIPT_PENDING;
}

export function receiptKey(deviceId, observationId) {
  return `${deviceId}::${observationId}`;
}

export function receiptKeyOf(row) {
  return receiptKey(row.原设备编号 ?? "", row.原观察编号 ?? "");
}

export function formatPoint(point) {
  if (!point) return "";
  const accuracy = point.accuracy === undefined ? "" : `（±${Math.round(point.accuracy)} 米）`;
  return `${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}${accuracy}`;
}

/** 把一条外勤观察构造成接收回执（存储键由调用方补齐）。 */
export function buildReceipt(obs, file, receivedAt) {
  const status = classifyReceipt(obs, file);
  return {
    key: receiptKey(effectiveDeviceId(obs, file), obs.id),
    status,
    原设备编号: effectiveDeviceId(obs, file),
    原观察编号: obs.id,
    原采集时间: obs.created,
    点位名称: obs.site,
    实际点位: formatPoint(obs.point),
    观察笔记: obs.note,
    来源文件: file.filename,
    接收时间: receivedAt,
    接收状态: status,
    确认方式: "",
    关联巡检: "",
    最后核对: receivedAt,
  };
}

/** 由接收回执生成巡检：保留原手机原编号与采集时间。 */
export function buildPatrolFromReceipt(receipt, patrolId, way, now) {
  const deviceId = receipt.原设备编号 ?? "";
  const observationId = receipt.原观察编号 ?? "";
  const collectedAt = receipt.原采集时间 ?? "";
  return {
    key: `patrol:${deviceId}::${observationId}`,
    id: patrolId,
    status: "已确认",
    点位编号: `HB-${deviceId}-${observationId}`,
    检查日期: String(collectedAt).slice(0, 10),
    检查员: way === CONFIRM_BY_ORIGIN ? "外勤原件（原手机确认）" : "外勤接班确认",
    装备状态: "依据外勤原件确认",
    缺损登记: "",
    现场照片: "",
    备注: `${receipt.点位名称 ?? ""}｜${receipt.观察笔记 ?? ""}`.slice(0, 200),
    原设备编号: deviceId,
    原观察编号: observationId,
    原采集时间: collectedAt,
    实际点位: receipt.实际点位 ?? "",
    外勤接收回执: `回执#${receipt.原观察编号}`,
    确认时间: now,
  };
}
