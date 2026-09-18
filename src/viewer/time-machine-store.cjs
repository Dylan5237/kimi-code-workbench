'use strict'

const crypto = require('node:crypto')
const path = require('node:path')
const fsp = require('node:fs/promises')
const zlib = require('node:zlib')
const util = require('node:util')

const STORE_VERSION = 2
const DEFAULT_MAX_SESSIONS = 20
const DEFAULT_MAX_CHECKPOINTS = 40
const MAX_PUBLISH_ATTEMPTS = 5
const RETRYABLE_CODES = new Set(['EPERM', 'EBUSY'])
const TMP_MARKER = '.tmp-'

const gzipAsync = util.promisify(zlib.gzip)
const gunzipAsync = util.promisify(zlib.gunzip)

function sessionKey(id, root) {
  return crypto.createHash('sha1').update(`${String(id)}\0${String(root)}`).digest('hex').slice(0, 16)
}

// v1 summarizeCheckpoint 形状 + 每个文件条目的 timestamp(getArtifactChanges 排序依赖)。
// withArtifacts 时额外携带每个变更条目的"去掉内容副本"全量条目(id/diff/size 等),
// 让主线程重启重建 getArtifactChanges 时无需回读负载; 旧清单无此字段时按 files 兜底。
function summarizePlus(checkpoint, { withArtifacts = false } = {}) {
  const summary = {
    id: checkpoint.id,
    timestamp: checkpoint.timestamp,
    title: checkpoint.title,
    changeCount: checkpoint.changes.length,
    files: checkpoint.changes.map(change => ({
      path: change.path,
      name: change.name,
      type: change.type,
      ext: change.ext,
      stats: change.stats,
      timestamp: change.timestamp
    })),
    git: {
      available: Boolean(checkpoint.git && checkpoint.git.available),
      branch: (checkpoint.git && checkpoint.git.branch) || '',
      head: (checkpoint.git && checkpoint.git.head) || '',
      statusCount: (checkpoint.git && checkpoint.git.status && checkpoint.git.status.length) || 0,
      error: (checkpoint.git && checkpoint.git.error) || ''
    }
  }
  if (withArtifacts) {
    summary.artifacts = checkpoint.changes.map(change => artifactEntry(change))
  }
  return summary
}

function artifactEntry(change) {
  const { beforeContent, afterContent, ...artifact } = change
  return artifact
}

function createStore({ dir, io = {} }) {
  const fsIo = {
    mkdir: io.mkdir || fsp.mkdir,
    readFile: io.readFile || fsp.readFile,
    writeFile: io.writeFile || fsp.writeFile,
    rename: io.rename || fsp.rename,
    unlink: io.unlink || fsp.unlink,
    rm: io.rm || fsp.rm,
    readdir: io.readdir || fsp.readdir,
    stat: io.stat || fsp.stat
  }
  const sleep = io.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)))
  const compress = io.gzip || gzipAsync
  const decompress = io.gunzip || gunzipAsync
  const onRetry = typeof io.onRetry === 'function' ? io.onRetry : null

  const v2Dir = path.join(dir, 'v2')
  const sessionsDir = path.join(v2Dir, 'sessions')
  const indexPath = path.join(v2Dir, 'index.json')
  const legacyPath = path.join(dir, 'sessions.json')

  let tmpCounter = 0

  const manifestPathFor = key => path.join(sessionsDir, key, 'manifest.json')
  const checkpointDirFor = key => path.join(sessionsDir, key, 'checkpoints')
  const checkpointPathFor = (key, id) => path.join(checkpointDirFor(key), `${id}.json.gz`)

  async function publish(dest, data, counters) {
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8')
    for (let attempt = 1; attempt <= MAX_PUBLISH_ATTEMPTS; attempt += 1) {
      const tmp = `${dest}${TMP_MARKER}${process.pid}-${tmpCounter}`
      tmpCounter += 1
      try {
        await fsIo.writeFile(tmp, payload)
        counters.bytesWritten += payload.length
        await fsIo.rename(tmp, dest)
        return
      } catch (error) {
        await fsIo.unlink(tmp).catch(() => {})
        if (!error || !RETRYABLE_CODES.has(error.code)) throw error
        if (onRetry) onRetry({ dest, attempt, error })
        if (attempt >= MAX_PUBLISH_ATTEMPTS) {
          const failure = new Error(
            `time-machine store 发布失败: ${dest} 在 ${MAX_PUBLISH_ATTEMPTS} 次尝试后仍被 ${error.code} 拒绝`
          )
          failure.code = 'TM_PUBLISH_FAILED'
          failure.attempts = attempt
          throw failure
        }
        await sleep(100 * 2 ** (attempt - 1))
      }
    }
  }

  async function readManifest(key, counters = null) {
    try {
      const raw = await fsIo.readFile(manifestPathFor(key), 'utf8')
      if (counters) counters.bytesRead += Buffer.byteLength(raw, 'utf8')
      const parsed = JSON.parse(raw)
      if (!parsed || parsed.id === undefined || parsed.id === null) return null
      return { ...parsed, checkpoints: Array.isArray(parsed.checkpoints) ? parsed.checkpoints : [] }
    } catch {
      return null
    }
  }

  async function readIndex(counters = null) {
    try {
      const raw = await fsIo.readFile(indexPath, 'utf8')
      if (counters) counters.bytesRead += Buffer.byteLength(raw, 'utf8')
      const parsed = JSON.parse(raw)
      if (!parsed || parsed.version !== STORE_VERSION || !Array.isArray(parsed.sessions)) return null
      return parsed
    } catch {
      return null
    }
  }

  function buildManifest(session, checkpoints) {
    return {
      id: session.id,
      label: session.label,
      root: session.root,
      startedAt: session.startedAt === undefined ? Date.now() : session.startedAt,
      updatedAt: session.updatedAt === undefined ? Date.now() : session.updatedAt,
      checkpoints
    }
  }

  function indexEntry(key, manifest) {
    return {
      key,
      id: manifest.id,
      label: manifest.label,
      root: manifest.root,
      startedAt: manifest.startedAt,
      updatedAt: manifest.updatedAt,
      checkpointCount: manifest.checkpoints.length
    }
  }

  function sortByUpdatedAt(entries) {
    return entries.slice().sort((left, right) => (right.updatedAt || 0) - (left.updatedAt || 0))
  }

  async function removeStrayTemps(current) {
    let entries
    try {
      entries = await fsIo.readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        await removeStrayTemps(full)
      } else if (entry.name.includes(TMP_MARKER)) {
        await fsIo.unlink(full).catch(() => {})
      }
    }
  }

  async function boot() {
    await removeStrayTemps(v2Dir)
    const counters = { bytesRead: 0 }
    const index = await readIndex(counters)
    if (!index) return { active: false, reason: 'index-missing-or-invalid', bytesRead: counters.bytesRead }
    const sessions = []
    for (const entry of index.sessions) {
      const manifest = await readManifest(entry.key, counters)
      if (!manifest || manifest.id !== entry.id) {
        return { active: false, reason: `manifest-missing-or-invalid:${entry.key}`, bytesRead: counters.bytesRead }
      }
      sessions.push({
        key: entry.key,
        id: manifest.id,
        label: manifest.label,
        root: manifest.root,
        startedAt: manifest.startedAt,
        updatedAt: manifest.updatedAt,
        checkpointCount: manifest.checkpoints.length,
        checkpoints: manifest.checkpoints
      })
    }
    return { active: true, sessions, bytesRead: counters.bytesRead }
  }

  async function readV1Legacy() {
    try {
      const raw = await fsIo.readFile(legacyPath, 'utf8')
      const parsed = JSON.parse(raw)
      if (!parsed || !Array.isArray(parsed.sessions)) return null
      return { sessions: parsed.sessions, bytesRead: Buffer.byteLength(raw, 'utf8') }
    } catch {
      return null
    }
  }

  async function commitCheckpoint({ session, checkpoint, retention = {}, withArtifacts = false }) {
    const maxSessions = retention.maxSessions === undefined ? DEFAULT_MAX_SESSIONS : retention.maxSessions
    const maxCheckpoints = retention.maxCheckpoints === undefined ? DEFAULT_MAX_CHECKPOINTS : retention.maxCheckpoints
    const counters = { bytesWritten: 0 }
    const key = sessionKey(session.id, session.root)
    await fsIo.mkdir(checkpointDirFor(key), { recursive: true })

    // 1) 不可变负载(临时文件 → rename 发布)
    const payload = await compress(Buffer.from(JSON.stringify(checkpoint), 'utf8'))
    await publish(checkpointPathFor(key, checkpoint.id), payload, counters)

    // 2) 清单: 新摘要置顶, 截断到上限
    const existing = await readManifest(key)
    const combined = [summarizePlus(checkpoint, { withArtifacts }), ...(existing ? existing.checkpoints : [])]
    const manifest = buildManifest(session, combined.slice(0, maxCheckpoints))
    await publish(manifestPathFor(key), JSON.stringify(manifest), counters)
    const evictedPayloads = combined.slice(maxCheckpoints).map(summary => summary.id)

    // 3) 索引最后发布(激活标记), 杜绝悬空引用
    const index = await readIndex()
    const entries = (index ? index.sessions : []).filter(entry => entry.key !== key)
    entries.push(indexEntry(key, manifest))
    const sorted = sortByUpdatedAt(entries)
    const evictedSessions = sorted.slice(maxSessions).map(entry => entry.key)
    await publish(
      indexPath,
      JSON.stringify({ version: STORE_VERSION, sessions: sorted.slice(0, maxSessions) }),
      counters
    )

    // 4) 只删除"不再被已发布清单/索引引用"的负载与会话目录
    for (const id of evictedPayloads) {
      await fsIo.unlink(checkpointPathFor(key, id)).catch(() => {})
    }
    for (const evictedKey of evictedSessions) {
      await fsIo.rm(path.join(sessionsDir, evictedKey), { recursive: true, force: true }).catch(() => {})
    }
    return { bytesWritten: counters.bytesWritten, evictedPayloads, evictedSessions }
  }

  async function readCheckpoint({ key, id }) {
    let raw
    try {
      raw = await fsIo.readFile(checkpointPathFor(key, id))
    } catch {
      const error = new Error(`time-machine checkpoint 不存在: ${key}/${id}`)
      error.code = 'TM_CHECKPOINT_NOT_FOUND'
      throw error
    }
    try {
      return JSON.parse((await decompress(raw)).toString('utf8'))
    } catch {
      const error = new Error(`time-machine checkpoint 已损坏: ${key}/${id}`)
      error.code = 'TM_CHECKPOINT_CORRUPT'
      throw error
    }
  }

  async function upsertSession({ session, retention = {} }) {
    const maxSessions = retention.maxSessions === undefined ? null : retention.maxSessions
    const counters = { bytesWritten: 0 }
    const key = sessionKey(session.id, session.root)
    await fsIo.mkdir(checkpointDirFor(key), { recursive: true })
    const existing = await readManifest(key)
    const manifest = buildManifest(session, existing ? existing.checkpoints : [])
    await publish(manifestPathFor(key), JSON.stringify(manifest), counters)
    const index = await readIndex()
    const entries = (index ? index.sessions : []).filter(entry => entry.key !== key)
    entries.push(indexEntry(key, manifest))
    const sorted = sortByUpdatedAt(entries)
    const evictedSessions = maxSessions === null ? [] : sorted.slice(maxSessions).map(entry => entry.key)
    await publish(
      indexPath,
      JSON.stringify({ version: STORE_VERSION, sessions: maxSessions === null ? sorted : sorted.slice(0, maxSessions) }),
      counters
    )
    for (const evictedKey of evictedSessions) {
      await fsIo.rm(path.join(sessionsDir, evictedKey), { recursive: true, force: true }).catch(() => {})
    }
    return { bytesWritten: counters.bytesWritten, evictedSessions }
  }

  async function migrate({ onSession = () => {}, sourceSessions = null, bytesRead = null, withArtifacts = false } = {}) {
    let parsed = null
    let measuredBytes = bytesRead
    if (Array.isArray(sourceSessions)) {
      parsed = { sessions: sourceSessions }
    } else {
      let raw
      try {
        raw = await fsIo.readFile(legacyPath, 'utf8')
      } catch {
        return null
      }
      try {
        parsed = JSON.parse(raw)
      } catch {
        return null
      }
      measuredBytes = Buffer.byteLength(raw, 'utf8')
    }
    if (!parsed || !Array.isArray(parsed.sessions)) return null
    const counters = { bytesWritten: 0 }
    let checkpointCount = 0
    let skippedExisting = 0
    const indexEntries = []
    const sessions = parsed.sessions.slice().sort((left, right) => (right.updatedAt || 0) - (left.updatedAt || 0))
    for (const session of sessions) {
      const key = sessionKey(session.id, session.root)
      await fsIo.mkdir(checkpointDirFor(key), { recursive: true })
      const summaries = []
      for (const checkpoint of session.checkpoints || []) {
        const target = checkpointPathFor(key, checkpoint.id)
        let exists = false
        try {
          await fsIo.stat(target)
          exists = true
        } catch {
          exists = false
        }
        if (exists) {
          skippedExisting += 1
        } else {
          const payload = await compress(Buffer.from(JSON.stringify(checkpoint), 'utf8'))
          await publish(target, payload, counters)
        }
        summaries.push(summarizePlus(checkpoint, { withArtifacts }))
        checkpointCount += 1
      }
      const manifest = buildManifest(session, summaries.slice(0, DEFAULT_MAX_CHECKPOINTS))
      await publish(manifestPathFor(key), JSON.stringify(manifest), counters)
      indexEntries.push(indexEntry(key, manifest))
      await onSession(session)
    }
    const sorted = sortByUpdatedAt(indexEntries).slice(0, DEFAULT_MAX_SESSIONS)
    await publish(indexPath, JSON.stringify({ version: STORE_VERSION, sessions: sorted }), counters)
    return {
      sessionCount: sessions.length,
      checkpointCount,
      bytesRead: measuredBytes === null ? 0 : measuredBytes,
      bytesWritten: counters.bytesWritten,
      skippedExisting
    }
  }

  return { boot, readV1Legacy, commitCheckpoint, readCheckpoint, upsertSession, migrate }
}

module.exports = { createStore, sessionKey, summarizePlus }
