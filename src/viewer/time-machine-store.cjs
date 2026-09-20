'use strict'

const crypto = require('node:crypto')
const path = require('node:path')
const fsp = require('node:fs/promises')
const zlib = require('node:zlib')
const util = require('node:util')

const { deriveLatestArtifacts } = require('./latest-artifacts.cjs')

const STORE_VERSION = 2
const DEFAULT_MAX_SESSIONS = 20
const DEFAULT_MAX_CHECKPOINTS = 40
const MAX_PUBLISH_ATTEMPTS = 5
const RETRYABLE_CODES = new Set(['EPERM', 'EBUSY'])
const TMP_MARKER = '.tmp-'
const LATEST_ARTIFACTS_VERSION = 1

const gzipAsync = util.promisify(zlib.gzip)
const gunzipAsync = util.promisify(zlib.gunzip)

function sessionKey(id, root) {
  return crypto.createHash('sha1').update(`${String(id)}\0${String(root)}`).digest('hex').slice(0, 16)
}

// v1 summarizeCheckpoint 形状 + 每个文件条目的 timestamp(getArtifactChanges 排序依赖)。
//
// 内容边界(#43 R1): 清单条目只允许承载"列表/导航/保留"元数据。它出现过 diff 就说明
// 边界被破了 —— 真实数据的 20 会话 / 146 检查点因此把 manifest 撑到 30 MB 级、整体
// 93.7 MB, 让 warm boot 读 ~98 MB。产物内容一律走 sessions/<key>/checkpoints/<id>.json.gz
// (不可变负载)与 sessions/<key>/latest.json.gz("本轮产物"派生侧车), 清单只留 reference。
function summarizePlus(checkpoint) {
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
  return summary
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
  // "本轮产物"侧车: 每会话一份, 与不可变检查点负载同级。清单只记它的 reference+version+
  // 计数/字节元数据, 内容永不进清单, 也永不在全局 boot 时读取(只有 active session 懒加载)。
  const latestPathFor = key => path.join(sessionsDir, key, 'latest.json.gz')

  async function publish(dest, data, counters) {
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8')
    for (let attempt = 1; attempt <= MAX_PUBLISH_ATTEMPTS; attempt += 1) {
      const tmp = `${dest}${TMP_MARKER}${process.pid}-${tmpCounter}`
      tmpCounter += 1
      try {
        await fsIo.writeFile(tmp, payload)
        await fsIo.rename(tmp, dest)
        // 只计"已发布"(rename 成功)的字节, 不计重试尝试:
        // - bytesWritten 的语义是"本次提交真正落盘的文件字节", 因此它恒等于本次产物文件大小之和,
        //   与历史长度无关 —— 这正是增量提交契约要断言的东西;
        // - 重试的额外 IO 成本不在这里观测, 而由 onRetry / tm-commit-retry 单独上报(次数+目标),
        //   两者合起来信息不减, 但 bytesWritten 不再受 Windows 瞬时 EPERM 干扰而漂移。
        counters.bytesWritten += payload.length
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

  // latestMeta 只是"指向侧车"的引用+版本+计数/字节, 不是内容。刻意不与侧车写入耦合:
  // 侧车未变(例如本次检查点无产物变化)时可原样沿用旧引用, 提交的写入集合因此保持确定
  // (payload → manifest → index), 不因派生视图而漂移。
  function buildManifest(session, checkpoints, latestMeta = null) {
    const manifest = {
      id: session.id,
      label: session.label,
      root: session.root,
      startedAt: session.startedAt === undefined ? Date.now() : session.startedAt,
      updatedAt: session.updatedAt === undefined ? Date.now() : session.updatedAt,
      checkpoints
    }
    if (latestMeta) manifest.latestArtifacts = latestMeta
    return manifest
  }

  function latestMetaFor(artifacts, serializedBytes, previousMeta) {
    if (artifacts === null) return previousMeta || null
    return {
      version: LATEST_ARTIFACTS_VERSION,
      path: 'latest.json.gz',
      count: artifacts.length,
      bytes: serializedBytes,
      updatedAt: Date.now()
    }
  }

  // 序列化 + 压缩 + 发布侧车。返回 {count, bytes(序列化 UTF-8 字节数), fileBytes(磁盘)}
  // —— bytes 才是内存/跨线程成本的口径, fileBytes 仅作观测, 不作为预算依据。
  async function publishLatest(key, artifacts, counters) {
    const serialized = Buffer.from(JSON.stringify(artifacts), 'utf8')
    const payload = { version: LATEST_ARTIFACTS_VERSION, updatedAt: Date.now(), artifacts }
    const compressed = await compress(Buffer.from(JSON.stringify(payload), 'utf8'))
    await publish(latestPathFor(key), compressed, counters)
    return { count: artifacts.length, bytes: serialized.length, fileBytes: compressed.length }
  }

  async function readLatest({ key }) {
    const startedAt = Date.now()
    let fileBytes = 0
    let parsed = null
    try {
      const raw = await fsIo.readFile(latestPathFor(key))
      fileBytes = raw.length
      parsed = JSON.parse((await decompress(raw)).toString('utf8'))
    } catch {
      parsed = null
    }
    const artifacts = parsed && Array.isArray(parsed.artifacts) ? parsed.artifacts : []
    const state = parsed ? 'loaded' : 'missing'
    return {
      state,
      version: parsed ? parsed.version : null,
      artifacts,
      bytes: parsed ? Buffer.byteLength(JSON.stringify(artifacts), 'utf8') : 0,
      fileBytes,
      duration: Date.now() - startedAt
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
        checkpoints: manifest.checkpoints,
        // 仅引用/版本/计数/字节 —— 侧车内容不在此读, 由 active session 懒加载(#43 R2)
        latestArtifacts: manifest.latestArtifacts || null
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

  async function commitCheckpoint({ session, checkpoint, retention = {}, latestArtifacts = null }) {
    const maxSessions = retention.maxSessions === undefined ? DEFAULT_MAX_SESSIONS : retention.maxSessions
    const maxCheckpoints = retention.maxCheckpoints === undefined ? DEFAULT_MAX_CHECKPOINTS : retention.maxCheckpoints
    const counters = { bytesWritten: 0 }
    const key = sessionKey(session.id, session.root)
    await fsIo.mkdir(checkpointDirFor(key), { recursive: true })

    // 1) 不可变负载(临时文件 → rename 发布)
    const payload = await compress(Buffer.from(JSON.stringify(checkpoint), 'utf8'))
    await publish(checkpointPathFor(key, checkpoint.id), payload, counters)

    // 2) 本轮产物侧车 —— 必须早于引用它的清单发布, 否则清单会短暂指向不存在的文件
    const existing = await readManifest(key)
    const previousMeta = existing ? existing.latestArtifacts || null : null
    let latestInfo = null
    if (Array.isArray(latestArtifacts)) {
      latestInfo = await publishLatest(key, latestArtifacts, counters)
    }

    // 3) 清单: 新摘要置顶, 截断到上限; 产物只留引用
    const combined = [summarizePlus(checkpoint), ...(existing ? existing.checkpoints : [])]
    const manifest = buildManifest(
      session,
      combined.slice(0, maxCheckpoints),
      latestInfo
        ? latestMetaFor(latestArtifacts, latestInfo.bytes, previousMeta)
        : previousMeta
    )
    await publish(manifestPathFor(key), JSON.stringify(manifest), counters)
    const evictedPayloads = combined.slice(maxCheckpoints).map(summary => summary.id)

    // 4) 索引最后发布(激活标记), 杜绝悬空引用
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

    // 5) 只删除"不再被已发布清单/索引引用"的负载与会话目录
    for (const id of evictedPayloads) {
      await fsIo.unlink(checkpointPathFor(key, id)).catch(() => {})
    }
    for (const evictedKey of evictedSessions) {
      await fsIo.rm(path.join(sessionsDir, evictedKey), { recursive: true, force: true }).catch(() => {})
    }
    return {
      bytesWritten: counters.bytesWritten,
      evictedPayloads,
      evictedSessions,
      latestArtifactsBytes: latestInfo ? latestInfo.bytes : 0,
      latestArtifactsCount: latestInfo ? latestInfo.count : null
    }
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
    const manifest = buildManifest(session, existing ? existing.checkpoints : [], existing ? existing.latestArtifacts || null : null)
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

  async function migrate({ onSession = () => {}, sourceSessions = null, bytesRead = null } = {}) {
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
        summaries.push(summarizePlus(checkpoint))
        checkpointCount += 1
      }
      // 迁移产物必须与既有 v2 契约等价: 清单只保留最新 DEFAULT_MAX_CHECKPOINTS 条摘要,
      // 因此"本轮产物"也只在保留集内派生(v1 在重启后看到的同样只是保留集, 口径一致),
      // 但以独立侧车承载 —— 不把最多 100 条完整 diff 塞回清单。
      const retained = summaries.slice(0, DEFAULT_MAX_CHECKPOINTS)
      const latest = deriveLatestArtifacts(
        (session.checkpoints || [])
          .slice(0, DEFAULT_MAX_CHECKPOINTS)
          .map(checkpoint => ({ id: checkpoint.id, artifacts: checkpoint.changes }))
      )
      const latestInfo = await publishLatest(key, latest.artifacts, counters)
      const manifest = buildManifest(
        session,
        retained,
        latestMetaFor(latest.artifacts, latestInfo.bytes, null)
      )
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

  return { boot, readV1Legacy, commitCheckpoint, readCheckpoint, readLatest, upsertSession, migrate }
}

module.exports = { createStore, sessionKey, summarizePlus }
