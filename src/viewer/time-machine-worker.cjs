'use strict'

// 时间机专用持久化 worker(issue #43: 独立属主, 不复用 workspace-observer worker)。
// 托管 time-machine-store.cjs: v1 大文件解析、gzip 压缩、迁移全部发生在主线程之外。
// 协议: main→worker {id, op, payload}; worker→main {id, ok, result} / {id, ok:false, error, code};
// 非应答事件: {event:'migrate-progress', session:{id}, checkpoints} 与 {event:'commit-retry', attempt}。
// 所有 op 经单写者 promise 队列串行执行;  legacy 模式下解析出的 v1 会话保留在
// worker 内存中, 供 legacy 读与迁移复用(不再重复读盘/解析)。

const { parentPort } = require('node:worker_threads')
const { createStore, sessionKey, summarizePlus } = require('./time-machine-store.cjs')
const { deriveLatestArtifacts } = require('./latest-artifacts.cjs')

const OPS = new Set([
  'ping',
  'boot',
  'readV1Legacy',
  'commit',
  'readCheckpoint',
  'readLatestArtifacts',
  'upsertSession',
  'migrate'
])

let store = null
let legacy = null // { sessions, bytesRead } —— boot 解析出的 v1 全量, 迁移后释放
let mode = null

let queue = Promise.resolve()

function enqueue(task) {
  const result = queue.then(task)
  queue = result.catch(() => {})
  return result
}

function post(id, ok, result, error, code) {
  if (ok) {
    parentPort.postMessage({ id, ok: true, result })
    return
  }
  parentPort.postMessage({ id, ok: false, error: String((error && error.message) || error), code })
}

function legacySummaries() {
  return legacy.sessions.map(session => ({
    key: sessionKey(session.id, session.root),
    id: session.id,
    label: session.label,
    root: session.root,
    startedAt: session.startedAt,
    updatedAt: session.updatedAt,
    checkpoints: (session.checkpoints || []).map(checkpoint => summarizePlus(checkpoint))
  }))
}

async function opBoot(payload = {}) {
  store = createStore({
    dir: payload.dir,
    io: {
      onRetry: info => parentPort.postMessage({ event: 'commit-retry', attempt: info.attempt })
    }
  })
  const booted = await store.boot()
  if (booted.active) {
    mode = 'v2'
    legacy = null
    return { mode: 'v2', sessions: booted.sessions, bytesRead: booted.bytesRead || 0 }
  }
  const parsed = await store.readV1Legacy()
  if (parsed && parsed.sessions.length) {
    mode = 'legacy'
    legacy = { sessions: parsed.sessions, bytesRead: parsed.bytesRead || 0 }
    return { mode: 'legacy', sessions: legacySummaries(), bytesRead: legacy.bytesRead }
  }
  mode = 'empty'
  legacy = null
  return { mode: 'empty', sessions: [], bytesRead: 0 }
}

async function opReadV1Legacy() {
  if (!legacy) return { sessions: [], bytesRead: 0 }
  return { sessions: legacySummaries(), bytesRead: legacy.bytesRead }
}

async function opCommit(payload = {}) {
  return store.commitCheckpoint({
    session: payload.session,
    checkpoint: payload.checkpoint,
    retention: payload.retention,
    // 本轮产物由主线程派生后随提交下发, 落成每会话独立侧车(#43 R2)
    latestArtifacts: Array.isArray(payload.latestArtifacts) ? payload.latestArtifacts : null
  })
}

// 只有"成为当前活动会话"的那一个会话会调用本 op —— 全局 boot 绝不读侧车。
async function opReadLatestArtifacts(payload = {}) {
  if (mode === 'legacy') {
    // v1 尚未迁移: 直接在 worker 内从已解析的 v1 会话派生(与迁移期共用同一份派生实现),
    // 不落盘、不额外读盘。
    if (!legacy) return { state: 'missing', artifacts: [], bytes: 0, fileBytes: 0, duration: 0 }
    const session = legacy.sessions.find(item => sessionKey(item.id, item.root) === payload.key)
    if (!session) return { state: 'missing', artifacts: [], bytes: 0, fileBytes: 0, duration: 0 }
    const derived = deriveLatestArtifacts(
      (session.checkpoints || []).map(checkpoint => ({ id: checkpoint.id, artifacts: checkpoint.changes }))
    )
    return {
      state: 'derived-legacy',
      artifacts: derived.artifacts,
      bytes: derived.bytes,
      fileBytes: 0,
      duration: 0
    }
  }
  return store.readLatest({ key: payload.key })
}

async function opReadCheckpoint(payload = {}) {
  if (mode === 'legacy') {
    const session = legacy
      ? legacy.sessions.find(item => sessionKey(item.id, item.root) === payload.key)
      : null
    const checkpoint = session
      ? (session.checkpoints || []).find(item => item.id === payload.id)
      : null
    if (!checkpoint) {
      const error = new Error(`time-machine checkpoint 不存在: ${payload.key}/${payload.id}`)
      error.code = 'TM_CHECKPOINT_NOT_FOUND'
      throw error
    }
    return checkpoint
  }
  return store.readCheckpoint({ key: payload.key, id: payload.id })
}

async function opUpsertSession(payload = {}) {
  return store.upsertSession({ session: payload.session, retention: payload.retention })
}

async function opMigrate() {
  const source = legacy
  const result = await store.migrate({
    onSession: session => parentPort.postMessage({
      event: 'migrate-progress',
      session: { id: session.id },
      checkpoints: Array.isArray(session.checkpoints) ? session.checkpoints.length : 0
    }),
    sourceSessions: source ? source.sessions : null,
    bytesRead: source ? source.bytesRead : null
  })
  if (!result) {
    const error = new Error('time-machine 迁移失败: v1 数据不可用')
    error.code = 'TM_MIGRATE_UNAVAILABLE'
    throw error
  }
  legacy = null
  mode = 'v2'
  const booted = await store.boot()
  return { mode: 'v2', sessions: booted.sessions, stats: result }
}

const HANDLERS = {
  ping: async () => ({ pong: true }),
  boot: opBoot,
  readV1Legacy: opReadV1Legacy,
  commit: opCommit,
  readCheckpoint: opReadCheckpoint,
  readLatestArtifacts: opReadLatestArtifacts,
  upsertSession: opUpsertSession,
  migrate: opMigrate
}

parentPort.on('message', message => {
  if (!message || message.event) return
  const { id, op, payload } = message
  if (!OPS.has(op)) {
    post(id, false, null, new Error(`unknown time-machine op: ${op}`))
    return
  }
  enqueue(async () => {
    try {
      post(id, true, await HANDLERS[op](payload))
    } catch (error) {
      post(id, false, null, error, error && error.code)
    }
  })
})
