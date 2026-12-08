import { $, list, action, notify } from "./client.js";
import {
  RECEIPT_ABNORMAL,
  RECEIPT_CONFIRMED,
  RECEIPT_PENDING,
  RECEIPT_PREVIEW,
  CONFIRM_BY_ORIGIN,
  CONFIRM_ON_SITE,
  buildPatrolFromReceipt,
  buildReceipt,
  canConfirm,
  parseHandoverFile,
  receiptKey,
  receiptKeyOf,
} from "./handover.js";

const DB_VERSION = 2;
const database = new Promise((resolve, reject) => {
  const request = indexedDB.open("field-notebook-v1", DB_VERSION);
  request.onupgradeneeded = () => {
    const db = request.result;
    if (!db.objectStoreNames.contains("observations")) {
      db.createObjectStore("observations", { keyPath: "id" });
    }
    // 换机接收的外勤回执与由回执形成的巡检，独立于本机观察。
    if (!db.objectStoreNames.contains("handover-receipts")) {
      db.createObjectStore("handover-receipts", { keyPath: "key" });
    }
    if (!db.objectStoreNames.contains("handover-patrols")) {
      db.createObjectStore("handover-patrols", { keyPath: "key" });
    }
  };
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

async function getAll(storeName) {
  const db = await database;
  return new Promise((resolve, reject) => {
    const request = db.transaction(storeName).objectStore(storeName).getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function putAll(storeName, rows) {
  const db = await database;
  await new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    const store = tx.objectStore(storeName);
    for (const row of rows) store.put(row);
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error("本机存储不可用"));
  });
}

async function records() {
  return (await getAll("observations")).sort((a, b) =>
    b.created.localeCompare(a.created),
  );
}
async function receipts() {
  return (await getAll("handover-receipts")).sort((a, b) =>
    String(b.接收时间).localeCompare(String(a.接收时间)),
  );
}
async function patrols() {
  return (await getAll("handover-patrols")).sort((a, b) =>
    String(b.确认时间).localeCompare(String(a.确认时间)),
  );
}
async function store(row) {
  await putAll("observations", [row]);
}

// 每台外勤设备的稳定编号：导出封套与回执都靠它辨认原设备。
const deviceKey = "field-notebook-device-id";
let deviceId = localStorage.getItem(deviceKey);
if (!deviceId) {
  deviceId = `FIELD-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  localStorage.setItem(deviceKey, deviceId);
}

const draftKey = "field-notebook-draft";
let draft = { id: crypto.randomUUID(), point: null };
try {
  Object.assign(draft, JSON.parse(localStorage.getItem(draftKey) || "{}"));
} catch {
  notify("未能恢复上次草稿", true);
}
$("device").textContent = deviceId;
$("site").value = draft.site || "";
$("note").value = draft.note || "";
function coordinates(point) {
  return point
    ? `${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}（±${Math.round(point.accuracy)} 米）`
    : "尚未定位";
}
$("location").textContent = coordinates(draft.point);
function saveDraft() {
  draft.site = $("site").value;
  draft.note = $("note").value;
  try {
    localStorage.setItem(draftKey, JSON.stringify(draft));
  } catch {
    notify("草稿写入失败，请检查本机可用空间", true);
  }
}
$("form").addEventListener("input", saveDraft);
window.addEventListener("pagehide", saveDraft);
action($("locate"), "click", async () => {
  if (!navigator.geolocation)
    throw new Error("此设备无法定位，可以手工填写点位");
  const activeDraft = draft;
  const pos = await new Promise((resolve, reject) =>
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      timeout: 10000,
      enableHighAccuracy: true,
    }),
  );
  if (activeDraft !== draft) return;
  draft.point = {
    lat: pos.coords.latitude,
    lon: pos.coords.longitude,
    accuracy: pos.coords.accuracy,
  };
  $("location").textContent = coordinates(draft.point);
  saveDraft();
  notify("定位已加入草稿");
});

function article(el, rows, render) {
  el.replaceChildren();
  for (const row of rows) {
    const node = document.createElement("article");
    render(node, row);
    el.append(node);
  }
}

async function refresh() {
  const [rows, receiptRows, patrolRows] = await Promise.all([
    records(),
    receipts(),
    patrols(),
  ]);
  list(
    rows,
    (el, row) => {
      const title = document.createElement("strong"),
        text = document.createElement("p"),
        meta = document.createElement("small");
      title.textContent = row.site;
      text.textContent = row.note;
      meta.textContent = `${new Date(row.created).toLocaleString()} · ${coordinates(row.point)}`;
      el.append(title, text, meta);
    },
    "本机尚无观察记录。",
  );
  renderReceipts(receiptRows, patrolRows);
  renderPatrols(patrolRows);
}

function statusBadge(status) {
  const badge = document.createElement("em");
  badge.className = `badge badge-${status}`;
  badge.textContent = status;
  return badge;
}

function renderReceipts(receiptRows, patrolRows) {
  const box = $("receipts");
  box.replaceChildren();
  if (!receiptRows.length) {
    box.append("尚未接收外勤文件。");
    return;
  }
  for (const row of receiptRows) {
    const node = document.createElement("article");
    const head = document.createElement("div");
    head.className = "controls";
    const title = document.createElement("strong");
    title.textContent = `${row.点位名称 || "未命名点位"}（${row.原观察编号}）`;
    head.append(title, statusBadge(row.接收状态 || row.status));

    const meta = document.createElement("small");
    const linked = patrolRows.find((p) => receiptKeyOf(p) === receiptKeyOf(row));
    meta.textContent =
      `原设备 ${row.原设备编号 || "缺失"} · 原采集 ${row.原采集时间 || "缺失"} · ` +
      `实际点位 ${row.实际点位 || "未注明"} · 来源 ${row.来源文件}` +
      (linked ? ` · 已转巡检 #${linked.id}` : " · 未形成巡检");

    node.append(head, meta);
    const note = document.createElement("p");
    note.textContent = row.观察笔记;
    node.append(note);

    const status = row.接收状态 || row.status;
    if (status === RECEIPT_PENDING) {
      const buttons = document.createElement("div");
      buttons.className = "controls";
      const confirm = document.createElement("button");
      confirm.type = "button";
      confirm.textContent = "凭原件确认并登记巡检";
      action(confirm, "click", () => confirmReceipt(row.key, CONFIRM_ON_SITE));
      const hold = document.createElement("button");
      hold.type = "button";
      hold.className = "secondary";
      hold.textContent = "只保存原号待核";
      action(hold, "click", () => holdReceipt(row.key));
      buttons.append(confirm, hold);
      node.append(buttons);
    }
    box.append(node);
  }
}

function renderPatrols(patrolRows) {
  const box = $("patrols");
  box.replaceChildren();
  if (!patrolRows.length) {
    box.append("还没有由外勤接收回执形成的巡检确认。");
    return;
  }
  article(box, patrolRows, (el, row) => {
    const head = document.createElement("div");
    head.className = "controls";
    const title = document.createElement("strong");
    title.textContent = `巡检 #${row.id} · ${row.点位编号}`;
    head.append(title, statusBadge("已确认"));
    const meta = document.createElement("small");
    meta.textContent =
      `原设备 ${row.原设备编号} · 原观察 ${row.原观察编号} · ` +
      `原采集时间 ${row.原采集时间} · ${row.检查员}`;
    const note = document.createElement("p");
    note.textContent = row.备注;
    el.append(head, meta, note);
  });
}

action($("form"), "submit", async () => {
  saveDraft();
  if (!draft.site.trim() || !draft.note.trim())
    throw new Error("请填写点位和笔记");
  await store({
    ...draft,
    deviceId,
    created: new Date().toISOString(),
  });
  draft = { id: crypto.randomUUID(), point: null };
  $("form").reset();
  $("location").textContent = coordinates(null);
  saveDraft();
  await refresh();
  notify("已保存在这台设备");
});

// 导出带原设备编号、原时间与实际点位的签认封套；可选 preview 标记普通预览件。
async function buildEnvelope(preview = false) {
  const rows = await records();
  return {
    format: "field-notebook-handover/1",
    deviceId,
    exportedAt: new Date().toISOString(),
    preview,
    confirmations: [],
    observations: rows,
  };
}

async function downloadJson(payload, filename) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(payload, null, 2)], {
      type: "application/json",
    }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

action($("export"), "click", async () => {
  await downloadJson(await buildEnvelope(false), `${deviceId}-field-notebook.json`);
});
action($("export-preview"), "click", async () => {
  await downloadJson(await buildEnvelope(true), `${deviceId}-preview.json`);
});

function stampTime(date) {
  return date.toISOString().replace("T", " ").slice(0, 16);
}

// 接收手机导入的外勤签认文件：逐条辨认，冲突时按原件独立核实结果分流。
async function importHandover(text, filename) {
  const parsed = parseHandoverFile(text, filename);
  if (!parsed.ok || !parsed.observations.length) {
    throw new Error(parsed.problems.join("；") || `${filename} 没有可辨认的观察记录`);
  }
  const [receiptRows, patrolRows] = await Promise.all([receipts(), patrols()]);
  const receiptByKey = new Map(receiptRows.map((row) => [row.key, row]));
  const patrolByKey = new Map(patrolRows.map((row) => [receiptKeyOf(row), row]));
  const now = new Date();
  const receivedAt = stampTime(now);
  let pending = 0;
  let confirmed = 0;
  let retained = 0;
  let skipped = 0;
  const problems = [...parsed.problems];
  let patrolSeq = patrolRows.reduce((max, row) => Math.max(max, Number(row.id) || 0), 0);

  for (const obs of parsed.observations) {
    const key = receiptKey(parsed.deviceId || obs.deviceId || "", obs.id);
    const originConfirmedAt = parsed.confirmations[obs.id] || obs.confirmedAt || "";
    const existing = receiptByKey.get(key);

    if (existing) {
      existing.最后核对 = receivedAt;
      existing.来源文件 = filename;
      const status = existing.接收状态 || existing.status;
      if (status === RECEIPT_CONFIRMED || patrolByKey.has(key)) {
        skipped += 1;
        continue;
      }
      if (originConfirmedAt && canConfirm(obs, parsed)) {
        // 原手机恢复后确认回执可查：同一笔待核取回并补成巡检。
        patrolSeq += 1;
        const patrol = buildPatrolFromReceipt(
          existing,
          patrolSeq,
          CONFIRM_BY_ORIGIN,
          now.toISOString(),
        );
        patrolRows.push(patrol);
        patrolByKey.set(key, patrol);
        Object.assign(existing, {
          status: RECEIPT_CONFIRMED,
          接收状态: RECEIPT_CONFIRMED,
          确认方式: CONFIRM_BY_ORIGIN,
          关联巡检: `巡检#${patrol.id}`,
        });
        confirmed += 1;
      } else if (status === RECEIPT_PENDING) {
        pending += 1;
      } else {
        retained += 1;
      }
      continue;
    }

    const receipt = buildReceipt(obs, parsed, receivedAt);
    const status = receipt.接收状态;
    if (status === RECEIPT_PREVIEW || status === RECEIPT_ABNORMAL) {
      receiptRows.push(receipt);
      receiptByKey.set(key, receipt);
      retained += 1;
      problems.push(
        status === RECEIPT_PREVIEW
          ? `观察 ${obs.id} 为预览或未注明实际点位，仅留存不确认`
          : `观察 ${obs.id} 缺少可核实原件信息，列为异常留存`,
      );
      continue;
    }
    if (originConfirmedAt && canConfirm(obs, parsed)) {
      patrolSeq += 1;
      const patrol = buildPatrolFromReceipt(
        receipt,
        patrolSeq,
        CONFIRM_BY_ORIGIN,
        now.toISOString(),
      );
      patrolRows.push(patrol);
      patrolByKey.set(key, patrol);
      Object.assign(receipt, {
        status: RECEIPT_CONFIRMED,
        接收状态: RECEIPT_CONFIRMED,
        确认方式: CONFIRM_BY_ORIGIN,
        关联巡检: `巡检#${patrol.id}`,
      });
      confirmed += 1;
    } else {
      pending += 1;
    }
    receiptRows.push(receipt);
    receiptByKey.set(key, receipt);
  }

  await putAll("handover-receipts", receiptRows);
  await putAll("handover-patrols", patrolRows);
  return { pending, confirmed, retained, skipped, problems, total: parsed.observations.length };
}

async function withReceipt(key, fn) {
  const rows = await receipts();
  const target = rows.find((row) => row.key === key);
  if (!target) throw new Error("没有找到该外勤接收回执");
  const status = target.接收状态 || target.status;
  if (status !== RECEIPT_PENDING) {
    throw new Error(`回执当前为「${status}」，${status === RECEIPT_CONFIRMED ? "同一观察只能确认一次" : "不能登记为巡检事实"}`);
  }
  await fn(target, rows);
}

async function confirmReceipt(key, way) {
  const patrolRows = await patrols();
  await withReceipt(key, async (target, receiptRows) => {
    if (!target.原设备编号 || !target.原观察编号 || !target.原采集时间 || !target.实际点位) {
      throw new Error("原件缺少可独立核实信息，不能确认");
    }
    if (patrolRows.some((row) => receiptKeyOf(row) === receiptKeyOf(target))) {
      throw new Error("该外勤观察已形成巡检确认，不能重复登记");
    }
    const now = new Date();
    const nextId = patrolRows.reduce((max, row) => Math.max(max, Number(row.id) || 0), 0) + 1;
    const patrol = buildPatrolFromReceipt(target, nextId, way, now.toISOString());
    patrolRows.push(patrol);
    Object.assign(target, {
      status: RECEIPT_CONFIRMED,
      接收状态: RECEIPT_CONFIRMED,
      确认方式: way,
      关联巡检: `巡检#${patrol.id}`,
      最后核对: stampTime(now),
    });
    await putAll("handover-patrols", patrolRows);
    await putAll("handover-receipts", receiptRows);
  });
  await refresh();
  notify("已凭可独立核实的原件确认，并登记为巡检记录");
}

async function holdReceipt(key) {
  await withReceipt(key, async (target, rows) => {
    const now = new Date();
    Object.assign(target, {
      status: RECEIPT_PENDING,
      接收状态: RECEIPT_PENDING,
      确认方式: "仅登记原号待核",
      最后核对: stampTime(now),
    });
    await putAll("handover-receipts", rows);
  });
  await refresh();
  notify("已保存接收原号，待原手机确认可查后续办");
}

action($("import"), "click", async () => $("import-file").click());
action($("import-file"), "change", async (event) => {
  const file = event?.target?.files?.[0];
  if (!file) return;
  try {
    const summary = await importHandover(await file.text(), file.name);
    await refresh();
    const tail = summary.problems.length ? `；提示：${summary.problems.join("；")}` : "";
    notify(
      `已接收 ${summary.total} 条：待核 ${summary.pending}、已确认 ${summary.confirmed}、留存 ${summary.retained}、跳过 ${summary.skipped}${tail}`,
    );
  } catch (err) {
    notify(err.message, true);
  } finally {
    event.target.value = "";
  }
});

action($("export-receipts"), "click", async () => {
  const [receiptRows, patrolRows] = await Promise.all([receipts(), patrols()]);
  await downloadJson(
    {
      format: "field-handover-receipts/1",
      deviceId,
      exportedAt: new Date().toISOString(),
      receipts: receiptRows,
      patrols: patrolRows,
    },
    `${deviceId}-handover-receipts.json`,
  );
});

refresh().catch((e) => notify(e.message, true));
if ("serviceWorker" in navigator)
  navigator.serviceWorker
    .register("./sw.js")
    .catch(() => notify("离线启动未就绪，请联网重开一次", true));
