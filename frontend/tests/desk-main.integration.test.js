/**
 * 移动端 main.js 端到端集成测试：
 * 用内存版 IndexedDB 与极简 DOM 桩，跑通导出封套 → 换机接收 → 待核/确认 →
 * 原手机恢复续办 → 重复导入去重的完整链路。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ---- 内存版 IndexedDB -----------------------------------------------------
class MemoryStore {
  constructor(keyPath) {
    this.keyPath = keyPath
    this.data = new Map()
  }
  put(row) {
    this.data.set(row[this.keyPath], structuredClone(row))
  }
  getAll() {
    return [...this.data.values()].map((row) => structuredClone(row))
  }
}

function makeTransaction(db) {
  return (storeName, mode = 'readonly') => ({
    objectStore(n) {
      const store = db.stores.get(n)
      return {
        put: (row) => store.put(row),
        getAll: () => {
          const req = {}
          queueMicrotask(() => {
            req.result = store.getAll()
            req.onsuccess?.()
          })
          return req
        },
      }
    },
    set oncomplete(fn) {
      queueMicrotask(() => fn?.())
    },
    set onabort(fn) {
      this._abort = fn
    },
  })
}

function createFakeIndexedDB() {
  const databases = new Map()
  return {
    open(name) {
      let db = databases.get(name)
      const request = {}
      queueMicrotask(() => {
        const isNew = !db
        if (isNew) {
          db = {
            name,
            stores: new Map(),
            objectStoreNames: {
              contains: (n) => db.stores.has(n),
            },
            createObjectStore(n, opts) {
              const store = new MemoryStore(opts.keyPath)
              db.stores.set(n, store)
              return store
            },
          }
          db.transaction = makeTransaction(db)
          databases.set(name, db)
          request.result = db
          request.onupgradeneeded?.()
        }
        request.result = db
        request.onsuccess?.()
      })
      return request
    },
    _getDb() {
      return databases.get('field-notebook-v1')
    },
  }
}

// ---- 极简 DOM 桩 ----------------------------------------------------------
function makeElement(id) {
  return {
    id,
    value: '',
    textContent: '',
    files: [],
    listeners: {},
    classList: { toggle() {}, add() {}, remove() {} },
    setAttribute() {},
    removeAttribute() {},
    append() {},
    replaceChildren() {},
    addEventListener(event, fn) {
      this.listeners[event] = fn
    },
    click() {},
    reset() {},
  }
}

const elements = new Map()
function getElement(id) {
  if (!elements.has(id)) elements.set(id, makeElement(id))
  return elements.get(id)
}

let fakeIdb
const notifications = []

function setupGlobals() {
  fakeIdb = createFakeIndexedDB()
  elements.clear()
  notifications.length = 0
  const storeMap = new Map()
  globalThis.indexedDB = fakeIdb
  globalThis.document = {
    getElementById: (id) => {
      const el = getElement(id)
      if (id === 'status' && !el._notifyHooked) {
        el._notifyHooked = true
        Object.defineProperty(el, 'textContent', {
          get() {
            return this._text ?? ''
          },
          set(v) {
            this._text = v
            notifications.push(v)
          },
          configurable: true,
        })
      }
      return el
    },
    createElement: () => makeElement('dynamic'),
    body: { appendChild() {}, removeChild() {} },
  }
  globalThis.localStorage = {
    getItem: (k) => storeMap.get(k) ?? null,
    setItem: (k, v) => storeMap.set(k, String(v)),
    removeItem: (k) => storeMap.delete(k),
  }
  Object.defineProperty(globalThis, 'navigator', {
    value: {},
    configurable: true,
    writable: true,
  })
  globalThis.window = { addEventListener() {} }
  globalThis.URL = { createObjectURL: () => 'blob:stub', revokeObjectURL() {} }
  globalThis.Blob = class Blob {
    constructor(parts, opts) {
      this.parts = parts
      this.opts = opts
    }
  }
}

async function loadMain() {
  vi.resetModules()
  await import('../public/desk/main.js')
  // 等待模块顶层 refresh() 完成
  await new Promise((resolve) => setTimeout(resolve, 10))
  return fakeIdb._getDb()
}

async function seedObservation(db) {
  const store = db.stores.get('observations')
  store.put({
    id: 'obs-bridge4-001',
    site: '4号桥',
    note: '桥身无新裂缝，水位距警戒线0.6米',
    created: '2026-08-20T23:42:00.000Z',
    point: { lat: 23.12841, lon: 113.26477, accuracy: 12 },
    deviceId: 'FIELD-A17',
  })
}

function envelope(overrides = {}) {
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

describe('移动端换机接收完整链路', () => {
  beforeEach(() => {
    setupGlobals()
  })
  afterEach(() => {
    vi.resetModules()
  })

  it('接收4号桥文件 → 待核 → 原件确认形成唯一巡检 → 再导入取回同一办理', async () => {
    const db = await loadMain()
    await seedObservation(db)

    // 接班人工作台导入签认文件
    const fileInput = getElement('import-file')
    fileInput.files = [{ name: 'FIELD-A17-field-notebook.json', text: async () => envelope() }]
    await fileInput.listeners.change({ target: fileInput, preventDefault() {} })
    await new Promise((resolve) => setTimeout(resolve, 10))

    let receipts = db.stores.get('handover-receipts').getAll()
    let patrols = db.stores.get('handover-patrols').getAll()
    expect(receipts).toHaveLength(1)
    expect(receipts[0].接收状态).toBe('待核')
    expect(receipts[0].原设备编号).toBe('FIELD-A17')
    expect(receipts[0].实际点位).toContain('113.26477')
    expect(patrols).toHaveLength(0)

    // 同一文件再导入：取回同一笔，仍无巡检
    fileInput.files = [{ name: 'FIELD-A17-field-notebook.json', text: async () => envelope() }]
    await fileInput.listeners.change({ target: fileInput, preventDefault() {} })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(db.stores.get('handover-receipts').getAll()).toHaveLength(1)
    expect(db.stores.get('handover-patrols').getAll()).toHaveLength(0)

    // 通过 renderReceipts 注册的按钮事件不易从桩取到，直接调用模块内逻辑：
    // 重新触发一次「原件确认」——通过再次导入带原手机确认的封套模拟恢复续办。
    const withOrigin = envelope({
      confirmations: [{ id: 'obs-bridge4-001', confirmedAt: '2026-08-21T02:00:00.000Z' }],
    })
    fileInput.files = [{ name: 'FIELD-A17-field-notebook.json', text: async () => withOrigin }]
    await fileInput.listeners.change({ target: fileInput, preventDefault() {} })
    await new Promise((resolve) => setTimeout(resolve, 10))

    receipts = db.stores.get('handover-receipts').getAll()
    patrols = db.stores.get('handover-patrols').getAll()
    expect(receipts[0].接收状态).toBe('已确认')
    expect(receipts[0].确认方式).toBe('原手机确认回执')
    expect(patrols).toHaveLength(1)
    expect(patrols[0].原设备编号).toBe('FIELD-A17')
    expect(patrols[0].原观察编号).toBe('obs-bridge4-001')
    expect(patrols[0].原采集时间).toBe('2026-08-20T23:42:00.000Z')
    expect(patrols[0].检查日期).toBe('2026-08-20')

    // 再导入不会再生成第二笔巡检
    fileInput.files = [{ name: 'FIELD-A17-field-notebook.json', text: async () => withOrigin }]
    await fileInput.listeners.change({ target: fileInput, preventDefault() {} })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(db.stores.get('handover-patrols').getAll()).toHaveLength(1)
  })

  it('预览件与无点位材料只留存，不形成巡检，也不卡住同文件其他桥位', async () => {
    const db = await loadMain()
    const mixed = envelope({
      observations: [
        {
          id: 'obs-bridge4-001',
          site: '4号桥',
          note: '可确认',
          created: '2026-08-20T23:42:00.000Z',
          point: { lat: 23.12841, lon: 113.26477, accuracy: 12 },
        },
        {
          id: 'obs-preview',
          site: '预览稿',
          note: '无点位',
          created: '2026-08-20T23:50:00.000Z',
          point: null,
        },
      ],
    })
    const fileInput = getElement('import-file')
    fileInput.files = [{ name: 'mixed.json', text: async () => mixed }]
    await fileInput.listeners.change({ target: fileInput, preventDefault() {} })
    await new Promise((resolve) => setTimeout(resolve, 10))

    const receipts = db.stores.get('handover-receipts').getAll()
    expect(receipts).toHaveLength(2)
    const pending = receipts.find((r) => r.原观察编号 === 'obs-bridge4-001')
    const preview = receipts.find((r) => r.原观察编号 === 'obs-preview')
    expect(pending.接收状态).toBe('待核')
    expect(preview.接收状态).toBe('预览留存')
    expect(db.stores.get('handover-patrols').getAll()).toHaveLength(0)
  })

  it('坏文件被拒收且不落库', async () => {
    const db = await loadMain()
    const fileInput = getElement('import-file')
    fileInput.files = [{ name: 'broken.json', text: async () => '{broken' }]
    await fileInput.listeners.change({ target: fileInput, preventDefault() {} })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(db.stores.get('handover-receipts').getAll()).toHaveLength(0)
    expect(notifications.some((m) => m.includes('JSON'))).toBe(true)
  })
})
