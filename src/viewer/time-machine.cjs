const fs = require('node:fs')
const path = require('node:path')
const { execFile } = require('node:child_process')
const { Worker } = require('node:worker_threads')
const { createLineDiff } = require('./diff.cjs')
const { createStore, sessionKey, summarizePlus } = require('./time-machine-store.cjs')
const {
  deriveLatestArtifacts,
  isTransientPath,
  MAX_LATEST_ARTIFACTS,
  MAX_LATEST_ARTIFACTS_BYTES
} = require('./latest-artifacts.cjs')

const MAX_SESSIONS = 20
const MAX_CHECKPOINTS = 40
const MAX_PATCH_BYTES = 8 * 1024 * 1024
const MAX_UNTRACKED_BYTES = 10 * 1024 * 1024
const MAX_UNTRACKED_FILE_BYTES = 2 * 1024 * 1024
const MAX_CRASH_RESTARTS = 2
const OPERATIONAL_CODES = new Set(['TM_PUBLISH_FAILED', 'TM_CHECKPOINT_NOT_FOUND', 'TM_CHECKPOINT_CORRUPT'])

// 关闭期错误: 与 workspace-observer 的 closedError 同形(.closed 标记),
// 供调用方区分"机器已关闭"与"持久化失败", 不触发崩溃重启策略。
function closedError() {
  const error = new Error('time-machine 已关闭')
  error.closed = true
  return error
}

function createTimeMachine({
  configDir,
  onChange = () => {},
  checkpointDelay = 3700,
  adapterFactory = defaultTimeMachineAdapterFactory,
  onProfile = () => {}
}) {
  const storageDir = path.join(configDir, 'time-machine')
  // 主线程内存 = 会话元数据 + 瘦身摘要(summaryPlus: 只含元数据与 files[]) +
  // "当前活动会话"的产物派生视图。清单不再承载 diff, 因此重启后会话摘要恒为常量级;
  // 产物视图只对 active session 存在, 且只在它被激活时由 worker 懒加载(#43 R1/R2)。
  // 完整负载只在 flush 构建瞬间与未落库缓冲(unpersisted)中存在于主线程。
  let sessions = []
  let activeSession = null
  let checkpointTimer = null
  let pendingChanges = []
  let operationQueue = Promise.resolve()
  let mode = 'empty'
  let migrationState = 'idle' // idle | running | done | failed
  let migrationPromise = null
  let legacyBytes = 0
  const unpersisted = new Map() // checkpointId → { session, checkpoint }
  const dirtySessions = new Set() // v2 激活后需要补写元数据的会话 key
  const persistPromises = new Set() // 在途元数据写, close 时统一排空
  let adapter = null
  let adapterPromise = null
  let adapterEpoch = 0
  let restartCount = 0
  let degraded = false
  let closed = false
  // 适配器已回收标记: close 的 finally 处置完适配器后置位。此后任何路径都不得
  // 再创建适配器 —— 迟到的操作若复活出一个新 worker, 该 worker 将没有属主
  // (close 已跑完唯一的 disposeAdapter), 会以孤儿线程永久拖住进程退出。
  let teardownDone = false
  let closePromise = null

  function sessionMeta(session) {
    return {
      id: session.id,
      label: session.label,
      root: session.root,
      startedAt: session.startedAt,
      updatedAt: session.updatedAt
    }
  }

  function normalizeSessions(list) {
    return (Array.isArray(list) ? list : []).map(session => ({
      ...session,
      checkpoints: Array.isArray(session.checkpoints) ? session.checkpoints : [],
      // "本轮产物"派生视图。重启后为空 —— 需要时由 loadLatestArtifacts 懒加载
      // (只对 active session, 见 setContext)。
      latestArtifacts: [],
      latestLoaded: false
    }))
  }

  // 只读当前活动会话的产物侧车。全局 boot 绝不走这里: 否则 20 个会话的 diff 又会在
  // 启动时涌回主线程 —— 那正是 R1/R2 要消除的 warm boot 峰值。
  async function loadLatestArtifacts(session) {
    if (closed || !session || session.latestLoaded) return
    session.latestLoaded = true // 先置位: 并发 setContext 只应触发一次加载
    const startedAt = Date.now()
    let result
    try {
      result = await withAdapter(instance => instance.readLatestArtifacts({ key: session.key }))
    } catch (error) {
      onProfile('tm-latest-artifacts-load', `id=${session.id} state=error code=${(error && error.code) || 'unknown'} duration=${Date.now() - startedAt}ms`)
      return
    }
    const artifacts = Array.isArray(result && result.artifacts) ? result.artifacts : []
    session.latestArtifacts = artifacts
    // 不记文件名列表、不记内容 —— 只记规模与耗时
    onProfile(
      'tm-latest-artifacts-load',
      `id=${session.id} state=${(result && result.state) || 'loaded'} items=${artifacts.length} bytes=${(result && result.bytes) || 0} duration=${Date.now() - startedAt}ms`
    )
  }

  // ---- 适配器生命周期与崩溃策略: 非操作性错误 → 销毁重造(≤2 次), 之后进程内降级 ----

  function ensureAdapter() {
    // 单一咽喉点: 所有持久化操作都经此获取适配器。回收完成后一律拒绝,
    // 使"关闭后不再产生新属主资源"成为结构性保证, 而非依赖各调用方自觉。
    if (teardownDone) return Promise.reject(closedError())
    if (adapter) return Promise.resolve(adapter)
    if (!adapterPromise) {
      const epoch = adapterEpoch
      adapterPromise = Promise.resolve()
        .then(() => adapterFactory({ dir: storageDir, onProfile }))
        .then(instance => {
          if (epoch !== adapterEpoch || teardownDone) {
            // 机器已在工厂在途期间关闭: 立即回收迟到实例, 避免孤儿 worker
            void instance.dispose().catch(() => {})
            throw closedError()
          }
          adapter = instance
          return instance
        })
        .catch(err => { adapterPromise = null; throw err })
    }
    return adapterPromise
  }

  async function disposeAdapter() {
    adapterEpoch += 1
    const current = adapter
    adapter = null
    adapterPromise = null
    if (current) await current.dispose().catch(() => {})
  }

  async function handleAdapterCrash(err) {
    if (closed) {
      // 关闭中不再重建: 仅回收当前适配器, 由 close() 的 finally 收尾。
      await disposeAdapter()
      return
    }
    restartCount += 1
    const reason = String((err && err.message) || err).slice(0, 120)
    onProfile('tm-worker-restart', `attempt=${restartCount} reason=${reason}`)
    await disposeAdapter()
    if (restartCount > MAX_CRASH_RESTARTS) {
      degraded = true
      adapter = createTmInProcessAdapter({ dir: storageDir, onProfile })
      adapterPromise = Promise.resolve(adapter)
    }
  }

  function isOperationalError(err) {
    return Boolean(err && OPERATIONAL_CODES.has(err.code))
  }

  async function withAdapter(fn) {
    if (teardownDone) throw closedError()
    for (;;) {
      let instance
      try {
        instance = await ensureAdapter()
        if (!bootedInstances.has(instance)) {
          bootedInstances.add(instance)
          await bootAdapter(instance)
        }
      } catch (err) {
        if (err.closed || degraded) throw err
        await handleAdapterCrash(err)
        if (closed) throw err
        continue
      }
      try {
        return await fn(instance)
      } catch (err) {
        if (err.closed || isOperationalError(err) || degraded) throw err
        await handleAdapterCrash(err)
        if (closed) throw err
      }
    }
  }

  // ---- 引导: 适配器 boot(可能含 worker 内 v1 全量解析); legacy 模式后台迁移 ----
  // 每个新适配器实例首次使用时先 boot(崩溃重换的实例也一样); 只有第一次
  // boot 结果塑造机器状态, 之后的 boot 只为初始化适配器自身(worker store/legacy 内存)。

  let bootApplied = false
  const bootedInstances = new WeakSet()

  async function bootAdapter(instance) {
    const startedAt = Date.now()
    const booted = await instance.boot({ dir: storageDir })
    if (bootApplied) return booted
    bootApplied = true
    const bootMode = booted.mode
    mode = bootMode === 'empty' ? 'v2' : bootMode
    sessions = normalizeSessions(booted.sessions)
    legacyBytes = booted.bytesRead || 0
    onProfile('tm-boot', `mode=${bootMode} sessions=${sessions.length} bytes=${legacyBytes} duration=${Date.now() - startedAt}ms`)
    if (bootMode === 'legacy') startMigration()
    return booted
  }

  const ready = withAdapter(() => {})
  // 只读调用方(recordChange/getState)不 await ready; 保证引导失败不被记为未处理拒绝。
  ready.catch(() => {})

  function startMigration() {
    if (migrationState === 'running') return migrationPromise
    migrationState = 'running'
    const startedAt = Date.now()
    onProfile('tm-migration-start', `sessions=${sessions.length} bytes=${legacyBytes}`)
    migrationPromise = (async () => {
      try {
        const result = await withAdapter(instance => instance.migrate({}))
        mode = 'v2'
        // 迁移期新建/改动过的会话只存在于内存: 合回会话列表, 避免被迁移结果覆盖丢失
        const liveKeys = new Set([...unpersisted.values()].map(entry => entry.session.key))
        for (const key of dirtySessions) liveKeys.add(key)
        const previous = sessions
        const merged = normalizeSessions(result.sessions).map(session => (
          liveKeys.has(session.key)
            ? (previous.find(item => item.key === session.key) || session)
            : session
        ))
        for (const session of previous) {
          if (!merged.some(item => item.key === session.key)) merged.unshift(session)
        }
        merged.sort((left, right) => (right.updatedAt || 0) - (left.updatedAt || 0))
        sessions = merged
        if (activeSession) {
          activeSession = sessions.find(item => item.id === activeSession.id && item.root === activeSession.root) || null
        }
        migrationState = 'done'
        await enqueue(drainBuffered)
        const stats = result.stats || {}
        onProfile('tm-migration-complete', `duration=${Date.now() - startedAt}ms checkpoints=${stats.checkpointCount || 0} bytes=${stats.bytesWritten || 0}`)
      } catch (error) {
        migrationState = 'failed'
        console.error('Time machine migration failed:', error)
        onProfile('tm-migration-error', `reason=${String((error && error.message) || error).slice(0, 120)}`)
      }
    })()
    return migrationPromise
  }

  async function setContext(context = {}) {
    if (closed) return null
    await ready
    await flush()
    const root = validDirectory(context.root)
    if (!root) {
      activeSession = null
      return null
    }
    const id = String(context.id || `workspace:${root.toLowerCase()}`)
    activeSession = sessions.find(session => session.id === id && session.root === root)
    if (!activeSession) {
      activeSession = {
        key: sessionKey(id, root),
        id,
        label: String(context.label || '当前工作区'),
        root,
        startedAt: Date.now(),
        updatedAt: Date.now(),
        checkpoints: [],
        latestArtifacts: [],
        // 新会话尚无侧车, 无需加载(重启后它会从 boot 恢复, 那时才懒加载)
        latestLoaded: true
      }
      sessions.unshift(activeSession)
      trimSessions()
      persistSessionMeta(activeSession)
    } else if (context.label) {
      activeSession.label = String(context.label)
      activeSession.updatedAt = Date.now()
      trimSessions()
      persistSessionMeta(activeSession)
    }
    // 唯一的懒加载点: 当前活动会话的产物侧车。setContext 在 closed 时已提前返回,
    // 因此这里的加载不可能在关停之后复活适配器。
    await loadLatestArtifacts(activeSession)
    onChange({ type: 'time-machine-session', state: getState() })
    return getState()
  }

  function recordChange({ artifact, beforeContent = '', afterContent = '' }) {
    // 关闭后到达的变更(如产物防抖回调在读取在途时跨过 close)直接丢弃:
    // 不再记账、不再武装 checkpoint 定时器, 避免把关停后的写入重新排进队列。
    if (closed || !activeSession || !artifact) return
    if (isTransientPath(artifact.path)) return
    pendingChanges.push({
      ...artifact,
      beforeContent,
      afterContent
    })
    clearTimeout(checkpointTimer)
      checkpointTimer = setTimeout(() => {
        flush().catch(error => console.error('Time machine checkpoint failed:', error))
      }, checkpointDelay)
  }

  // 对外 flush: 关闭后不再接受新的冲刷请求(仅 close() 自身的收尾走 flushPending)。
  function flush() {
    if (closed) return Promise.resolve(null)
    return flushPending()
  }

  function flushPending() {
    clearTimeout(checkpointTimer)
    checkpointTimer = null
    if (!activeSession || !pendingChanges.length) return Promise.resolve(null)
    const session = activeSession
    const changes = coalesceChanges(pendingChanges)
    pendingChanges = []
    return enqueue(async () => {
      const git = await captureGitState(session.root)
      const checkpoint = {
        id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
        timestamp: Date.now(),
        title: checkpointTitle(changes),
        changes,
        git
      }
      session.checkpoints.unshift(summarizePlus(checkpoint))
      session.checkpoints = session.checkpoints.slice(0, MAX_CHECKPOINTS)
      session.updatedAt = checkpoint.timestamp
      // 本轮产物 = 新检查点(最新) + 既有派生集(可能含重启前从侧车载入的部分), 复用与
      // v1 getArtifactChanges 同序的 latest-per-path 合并。已被保留策略挤出的检查点所属
      // 条目一并剔除 —— 否则侧车会"复活"重启后本不该再出现的旧产物。
      const survivors = new Set(session.checkpoints.map(summary => summary.id))
      const merged = mergeLatestArtifacts(
        session.latestArtifacts.filter(artifact => !artifact.checkpointId || survivors.has(artifact.checkpointId)),
        checkpoint
      )
      session.latestArtifacts = merged.artifacts
      // 两个上限(条目数 / 字节预算)的舍弃都绝不静默: 有取舍就记入画像
      if (merged.dropped > 0) {
        onProfile(
          'tm-latest-artifacts-trimmed',
          `id=${session.id} dropped=${merged.dropped} byCount=${merged.droppedByCount} byBytes=${merged.droppedByBytes} candidates=${merged.candidates} bytes=${merged.bytes} budget=${MAX_LATEST_ARTIFACTS_BYTES} oversized=${merged.oversized ? 1 : 0}`
        )
      }
      unpersisted.set(checkpoint.id, { session, checkpoint })
      onChange({
        type: 'time-machine-checkpoint',
        checkpoint: toV1Summary(session.checkpoints[0]),
        state: getState()
      })
      if (mode !== 'v2') {
        // legacy/迁移中: 内存缓冲, v2 激活后由 drainBuffered 补写; v1 文件不再写入
        if (migrationState === 'failed' && !closed) void startMigration()
        return checkpoint
      }
      try {
        await drainBuffered(checkpoint.id)
        await commitCheckpoint(session, checkpoint)
      } catch (error) {
        console.error('Time machine checkpoint persist failed:', error)
        onProfile('tm-commit-failed', `id=${checkpoint.id} code=${(error && error.code) || 'unknown'}`)
        throw error
      }
      return checkpoint
    })
  }

  // 把仍待落库的检查点(重试)与待写元数据的会话按序补写; 单项失败保留待下次。
  // excludeCheckpointId 用于 flush: 当前检查点随即由调用方显式提交, 避免双写。
  async function drainBuffered(excludeCheckpointId = null) {
    if (mode !== 'v2') return
    for (const session of sessions) {
      if (!dirtySessions.has(session.key)) continue
      try {
        await withAdapter(instance => instance.upsertSession({
          session: sessionMeta(session),
          retention: { maxSessions: MAX_SESSIONS }
        }))
        dirtySessions.delete(session.key)
      } catch (error) {
        console.error('Time machine session persist failed:', error)
      }
    }
    for (const [id, entry] of [...unpersisted.entries()]) {
      if (id === excludeCheckpointId) continue
      try {
        await commitCheckpoint(entry.session, entry.checkpoint)
      } catch (error) {
        console.error('Time machine checkpoint persist failed:', error)
        onProfile('tm-commit-failed', `id=${id} code=${(error && error.code) || 'unknown'}`)
      }
    }
  }

  async function commitCheckpoint(session, checkpoint) {
    const startedAt = Date.now()
    const result = await withAdapter(instance => instance.commit({
      session: sessionMeta(session),
      checkpoint,
      retention: { maxSessions: MAX_SESSIONS, maxCheckpoints: MAX_CHECKPOINTS },
      // 产物侧车随提交落盘(worker 侧写 sessions/<key>/latest.json.gz), 清单只留引用。
      // 成本 = 当前会话的派生集(≤ MAX_LATEST_ARTIFACTS 条 / ≤ 显式字节预算), 与会话数、
      // 历史长度无关 —— 不扫描、不重写其它会话。
      latestArtifacts: session.latestArtifacts
    }))
    unpersisted.delete(checkpoint.id)
    applyEviction(session, result)
    onProfile('tm-commit', `duration=${Date.now() - startedAt}ms bytes=${result.bytesWritten} latest=${result.latestArtifactsBytes || 0}`)
    return result
  }

  function applyEviction(session, result) {
    if (Array.isArray(result.evictedPayloads) && result.evictedPayloads.length) {
      session.checkpoints = session.checkpoints.filter(
        summary => !result.evictedPayloads.includes(summary.id)
      )
      // 派生视图同样逐出: 被淘汰检查点的产物不再属于"本轮产物"(与 v1 全量扫描口径一致)
      session.latestArtifacts = session.latestArtifacts.filter(
        artifact => !artifact.checkpointId || !result.evictedPayloads.includes(artifact.checkpointId)
      )
    }
    if (Array.isArray(result.evictedSessions) && result.evictedSessions.length) {
      // 会话目录(含其 latest.json.gz)已由 store 整体删除, 内存侧只需摘除
      sessions = sessions.filter(item => !result.evictedSessions.includes(item.key))
    }
  }

  // 会话元数据写与 flush 提交共用 operationQueue 串行化(v1 trimAndSave 的时序语义:
  // setContext 的落库先于后续检查点提交, 不会被旧元数据覆盖 updatedAt)。
  function persistSessionMeta(session) {
    if (mode !== 'v2') {
      dirtySessions.add(session.key)
      return
    }
    const pending = enqueue(async () => {
      try {
        await withAdapter(instance => instance.upsertSession({
          session: sessionMeta(session),
          retention: { maxSessions: MAX_SESSIONS }
        }))
      } catch (error) {
        console.error('Time machine session persist failed:', error)
      }
    })
    persistPromises.add(pending)
    pending.finally(() => persistPromises.delete(pending))
  }

  function trimSessions() {
    sessions = sessions
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .slice(0, MAX_SESSIONS)
  }

  function getState() {
    if (!activeSession) {
      return { session: null, checkpoints: [], canFork: false }
    }
    return {
      session: {
        id: activeSession.id,
        label: activeSession.label,
        root: activeSession.root,
        startedAt: activeSession.startedAt,
        updatedAt: activeSession.updatedAt
      },
      checkpoints: activeSession.checkpoints.map(toV1Summary),
      canFork: activeSession.checkpoints.some(checkpoint => checkpoint.git && checkpoint.git.available)
    }
  }

  // "本轮产物"(v1 语义: 每个路径取最新一次变更, 时间倒序, 去 before/after 内容副本,
  // 上限 MAX_LATEST_ARTIFACTS 条且受显式字节预算约束)。
  //
  // 与 v1 的差别只在*实现*: 过去每次调用都全量重扫会话内检查点的 fat 摘要, 现在读的是
  // 已合并好的 activeSession.latestArtifacts —— 它在 flush 时增量维护, 重启后由 worker
  // 从该会话的侧车懒加载。合并规则仍是同一份实现(latest-artifacts.cjs), 契约不变。
  function getArtifactChanges(limit = MAX_LATEST_ARTIFACTS) {
    if (!activeSession) return []
    return activeSession.latestArtifacts.slice(0, limit)
  }

  async function getCheckpoint(checkpointId) {
    // 关闭后不读盘: 负载读取必须经适配器, 而适配器已不可(再)创建。
    if (closed) return null
    await ready
    if (!activeSession) return null
    const summary = activeSession.checkpoints.find(item => item.id === checkpointId)
    if (!summary) return null
    const cached = unpersisted.get(checkpointId)
    let checkpoint
    try {
      checkpoint = cached
        ? cached.checkpoint
        : await withAdapter(instance => instance.readCheckpoint({ key: activeSession.key, id: checkpointId }))
    } catch (error) {
      if (error && error.code === 'TM_CHECKPOINT_NOT_FOUND') return null
      throw error
    }
    return stripGitPayload(checkpoint)
  }

  function stripGitPayload(checkpoint) {
    return {
      ...checkpoint,
      git: checkpoint.git
        ? {
            available: checkpoint.git.available,
            repoRoot: checkpoint.git.repoRoot,
            branch: checkpoint.git.branch,
            head: checkpoint.git.head,
            status: checkpoint.git.status,
            error: checkpoint.git.error
          }
        : { available: false }
    }
  }

  function forkCheckpoint({ checkpointId, branchName, targetPath = '' }) {
    if (closed) throw closedError()
    const summary = activeSession?.checkpoints.find(item => item.id === checkpointId)
    if (!summary) throw new Error('时间点不存在或不属于当前任务')
    if (!summary.git?.available || !summary.git?.head) {
      throw new Error('当前项目不是 Git 仓库，无法创建隔离分支')
    }
    const branch = validateBranchName(branchName)
    return enqueue(async () => {
      const cached = unpersisted.get(checkpointId)
      const checkpoint = cached
        ? cached.checkpoint
        : await withAdapter(instance => instance.readCheckpoint({ key: activeSession.key, id: checkpointId }))
      const repoRoot = checkpoint.git.repoRoot
      const target = resolveForkTarget(repoRoot, branch, targetPath)
      if (fs.existsSync(target)) throw new Error(`目标目录已存在：${target}`)
      await execGit(repoRoot, ['worktree', 'add', '-b', branch, target, checkpoint.git.head])
      try {
        if (checkpoint.git.patch) {
          await execGit(target, ['apply', '--binary', '-'], {
            input: Buffer.from(checkpoint.git.patch, 'base64')
          })
        }
        restoreUntrackedFiles(target, checkpoint.git.untracked || [])
      } catch (error) {
        throw new Error(`隔离工作区已创建于 ${target}，但恢复改动失败：${error.message}`)
      }
      return { branch, target, checkpointId }
    })
  }

  // 幂等且可重复 await: 并发/重复调用共享同一个收尾 promise, 使第二个调用方
  // 也能等到适配器真正回收完成(而不是立即返回一个仍在终止中的假完成)。
  function close() {
    if (closePromise) return closePromise
    closed = true
    clearTimeout(checkpointTimer)
    checkpointTimer = null
    closePromise = (async () => {
      try {
        // 引导在途(工厂/spawn/boot 未落定)时先等其落定, 否则工厂稍后挂上的
        // 适配器与 worker 不会被回收(孤儿 worker 拖住进程退出)
        await ready.catch(() => {})
        if (migrationState === 'running' && migrationPromise) {
          await migrationPromise
        }
        await flushPending()
        await enqueue(drainBuffered)
        await operationQueue
        await Promise.all([...persistPromises])
      } finally {
        try {
          await disposeAdapter()
        } finally {
          // 最后一步置位: 从此刻起 ensureAdapter/withAdapter 一律拒绝,
          // 保证关闭后不再出现任何无属主的 worker。
          teardownDone = true
        }
      }
    })()
    return closePromise
  }

  function enqueue(operation) {
    const result = operationQueue.then(operation, operation)
    operationQueue = result.catch(() => {})
    return result
  }

  return {
    setContext,
    recordChange,
    flush,
    getState,
    getArtifactChanges,
    getCheckpoint,
    forkCheckpoint,
    close
  }
}

// 增量合并: 新检查点(最新)在前, 既有派生集作为"更旧的检查点"接在其后 —— 与 v1
// getArtifactChanges 全量扫描的扫描序等价, 因此两者结果一致。
function mergeLatestArtifacts(existing, checkpoint) {
  return deriveLatestArtifacts([
    { id: checkpoint.id, artifacts: checkpoint.changes },
    { artifacts: existing }
  ])
}

function toV1Summary(summary) {
  return {
    id: summary.id,
    timestamp: summary.timestamp,
    title: summary.title,
    changeCount: summary.changeCount,
    files: (summary.files || []).map(file => ({
      path: file.path,
      name: file.name,
      type: file.type,
      ext: file.ext,
      stats: file.stats
    })),
    git: {
      available: Boolean(summary.git && summary.git.available),
      branch: (summary.git && summary.git.branch) || '',
      head: (summary.git && summary.git.head) || '',
      statusCount: (summary.git && summary.git.statusCount) || 0,
      error: (summary.git && summary.git.error) || ''
    }
  }
}

// ---- 持久化适配器: 专用 worker(默认) / 进程内降级; 协议见 time-machine-worker.cjs ----

function crashError(err) {
  const error = err instanceof Error ? err : new Error(String(err))
  error.machineCrash = true
  return error
}

function createTmWorkerAdapter({ onProfile = () => {} } = {}) {
  const worker = new Worker(path.join(__dirname, 'time-machine-worker.cjs'))
  let nextId = 1
  const pending = new Map()
  let disposed = false

  function failPending(err) {
    const entries = [...pending.values()]
    pending.clear()
    for (const entry of entries) entry.reject(err)
  }

  worker.on('message', message => {
    if (message && message.event === 'migrate-progress') {
      onProfile('tm-migration-session', `id=${message.session.id} checkpoints=${message.checkpoints}`)
      return
    }
    if (message && message.event === 'commit-retry') {
      onProfile('tm-commit-retry', `attempt=${message.attempt}`)
      return
    }
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    if (message.ok) {
      entry.resolve(message.result)
      return
    }
    const err = new Error(message.error || 'time-machine worker error')
    if (message.code) err.code = message.code
    entry.reject(err)
  })
  worker.on('error', err => {
    if (!disposed) failPending(crashError(err))
  })
  worker.on('exit', code => {
    if (disposed || code === 0) return
    failPending(crashError(new Error(`time-machine worker exited with code ${code}`)))
  })

  function request(op, payload) {
    const id = nextId++
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      try {
        worker.postMessage({ id, op, payload })
      } catch (err) {
        pending.delete(id)
        reject(err)
      }
    })
  }

  async function dispose() {
    disposed = true
    const err = new Error('time-machine worker disposed')
    err.disposed = true
    failPending(err)
    await worker.terminate()
  }

  return {
    ping: () => request('ping', {}),
    boot: payload => request('boot', payload),
    readV1Legacy: payload => request('readV1Legacy', payload),
    commit: payload => request('commit', payload),
    readCheckpoint: payload => request('readCheckpoint', payload),
    readLatestArtifacts: payload => request('readLatestArtifacts', payload),
    upsertSession: payload => request('upsertSession', payload),
    migrate: payload => request('migrate', payload),
    dispose
  }
}

function createTmInProcessAdapter({ dir, onProfile = () => {} } = {}) {
  let store = null
  let legacy = null
  let mode = null
  let queue = Promise.resolve()
  let disposed = false

  function enqueue(task) {
    const result = queue.then(task)
    queue = result.catch(() => {})
    return result
  }

  function disposedError() {
    const err = new Error('time-machine in-process adapter disposed')
    err.disposed = true
    return err
  }

  function ensureStore(directory) {
    if (!store) {
      store = createStore({
        dir: directory,
        io: { onRetry: info => onProfile('tm-commit-retry', `attempt=${info.attempt}`) }
      })
    }
    return store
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

  function readLatestArtifacts(payload) {
    if (mode === 'legacy') {
      if (!legacy) return { state: 'missing', artifacts: [], bytes: 0, fileBytes: 0, duration: 0 }
      const session = legacy.sessions.find(item => sessionKey(item.id, item.root) === payload.key)
      if (!session) return { state: 'missing', artifacts: [], bytes: 0, fileBytes: 0, duration: 0 }
      const derived = deriveLatestArtifacts(
        (session.checkpoints || []).map(checkpoint => ({ id: checkpoint.id, artifacts: checkpoint.changes }))
      )
      return { state: 'derived-legacy', artifacts: derived.artifacts, bytes: derived.bytes, fileBytes: 0, duration: 0 }
    }
    return store.readLatest({ key: payload.key })
  }

  function readLegacyCheckpoint(payload) {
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

  async function runMigrate() {
    const source = legacy
    const result = await store.migrate({
      onSession: session => onProfile(
        'tm-migration-session',
        `id=${session.id} checkpoints=${Array.isArray(session.checkpoints) ? session.checkpoints.length : 0}`
      ),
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

  return {
    ping: async () => {
      if (disposed) throw disposedError()
      return { pong: true }
    },
    boot: payload => enqueue(async () => {
      if (disposed) throw disposedError()
      const instance = ensureStore(payload.dir)
      const booted = await instance.boot()
      if (booted.active) {
        mode = 'v2'
        legacy = null
        return { mode: 'v2', sessions: booted.sessions, bytesRead: booted.bytesRead || 0 }
      }
      const parsed = await instance.readV1Legacy()
      if (parsed && parsed.sessions.length) {
        mode = 'legacy'
        legacy = { sessions: parsed.sessions, bytesRead: parsed.bytesRead || 0 }
        return { mode: 'legacy', sessions: legacySummaries(), bytesRead: legacy.bytesRead }
      }
      mode = 'empty'
      legacy = null
      return { mode: 'empty', sessions: [], bytesRead: 0 }
    }),
    readV1Legacy: () => enqueue(async () => {
      if (disposed) throw disposedError()
      if (!legacy) return { sessions: [], bytesRead: 0 }
      return { sessions: legacySummaries(), bytesRead: legacy.bytesRead }
    }),
    commit: payload => enqueue(async () => {
      if (disposed) throw disposedError()
      return store.commitCheckpoint({
        session: payload.session,
        checkpoint: payload.checkpoint,
        retention: payload.retention,
        latestArtifacts: Array.isArray(payload.latestArtifacts) ? payload.latestArtifacts : null
      })
    }),
    readCheckpoint: payload => enqueue(async () => {
      if (disposed) throw disposedError()
      if (mode === 'legacy') return readLegacyCheckpoint(payload)
      return store.readCheckpoint({ key: payload.key, id: payload.id })
    }),
    readLatestArtifacts: payload => enqueue(async () => {
      if (disposed) throw disposedError()
      return readLatestArtifacts(payload)
    }),
    upsertSession: payload => enqueue(async () => {
      if (disposed) throw disposedError()
      return store.upsertSession({ session: payload.session, retention: payload.retention })
    }),
    migrate: () => enqueue(async () => {
      if (disposed) throw disposedError()
      return runMigrate()
    }),
    dispose: async () => {
      disposed = true
    }
  }
}

async function defaultTimeMachineAdapterFactory({ dir, onProfile = () => {} } = {}) {
  let adapter = null
  try {
    adapter = createTmWorkerAdapter({ onProfile })
    await adapter.ping()
    return adapter
  } catch (err) {
    if (adapter) await adapter.dispose().catch(() => {})
    const reason = String((err && err.message) || err).slice(0, 120)
    onProfile('tm-worker-fallback', `reason=${reason}`)
    return createTmInProcessAdapter({ dir, onProfile })
  }
}

function coalesceChanges(changes) {
  const byPath = new Map()
  for (const change of changes) {
    const existing = byPath.get(change.path)
    if (!existing) {
      byPath.set(change.path, { ...change })
      continue
    }
    const beforeContent = existing.beforeContent
    const afterContent = change.afterContent
    const diff = createLineDiff(beforeContent, afterContent)
    byPath.set(change.path, {
      ...change,
      beforeContent,
      afterContent,
      diff: diff.lines,
      stats: diff.stats,
      type: deriveChangeType(beforeContent, afterContent)
    })
  }
  return [...byPath.values()].filter(change => change.beforeContent !== change.afterContent)
}

function deriveChangeType(beforeContent, afterContent) {
  if (!beforeContent && afterContent) return 'created'
  if (beforeContent && !afterContent) return 'deleted'
  return 'modified'
}

function checkpointTitle(changes) {
  if (changes.length === 1) {
    const change = changes[0]
    const action = change.type === 'created' ? '新增' : (change.type === 'deleted' ? '删除' : '修改')
    return `${action} ${change.name}`
  }
  return `更新 ${changes.length} 个产物`
}

async function captureGitState(root) {
  let stage = '发现 Git 仓库'
  try {
    const canonicalRoot = canonicalDirectory(root)
    const repoRoot = canonicalDirectory((await execGit(root, ['rev-parse', '--show-toplevel'])).trim())
    const relativeScope = path.relative(repoRoot, canonicalRoot)
    if (relativeScope === '..' || relativeScope.startsWith(`..${path.sep}`) || path.isAbsolute(relativeScope)) {
      throw new Error(`项目目录不在 Git 仓库内：${canonicalRoot}`)
    }
    const scope = normalizeGitPath(relativeScope) || '.'
    stage = '读取 Git HEAD'
    const head = (await execGit(repoRoot, ['rev-parse', 'HEAD'])).trim()
    stage = '读取 Git 分支'
    const branch = (await execGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
    const warnings = []
    let status = []
    try {
      const statusText = await execGit(repoRoot, ['status', '--porcelain=v1', '--', scope])
      status = statusText.split(/\r?\n/).filter(Boolean)
    } catch (error) {
      warnings.push(`读取工作区状态失败：${cleanGitError(error)}`)
    }
    stage = '生成 Git patch'
    const patch = await execGitBuffer(repoRoot, ['diff', '--binary', '--no-ext-diff', 'HEAD', '--', scope])
    if (patch.length > MAX_PATCH_BYTES) throw new Error('Git 差异超过 8 MB，未保存可分叉快照')
    let untracked = []
    try {
      untracked = await captureUntrackedFiles(repoRoot, scope)
    } catch (error) {
      warnings.push(`读取未跟踪文件失败：${cleanGitError(error)}`)
    }
    return {
      available: true,
      repoRoot,
      branch,
      head,
      status,
      patch: patch.toString('base64'),
      untracked,
      warnings
    }
  } catch (error) {
    return {
      available: false,
      error: `${stage}失败：${cleanGitError(error)}`
    }
  }
}

async function captureUntrackedFiles(repoRoot, scope) {
  const output = await execGitBuffer(
    repoRoot,
    ['ls-files', '--others', '--exclude-standard', '-z', '--', scope]
  )
  const files = []
  let totalBytes = 0
  for (const relativePath of output.toString('utf8').split('\0').filter(Boolean)) {
    const absolutePath = path.resolve(repoRoot, relativePath)
    if (!isInside(repoRoot, absolutePath)) continue
    const stat = await fs.promises.stat(absolutePath)
    if (!stat.isFile() || stat.size > MAX_UNTRACKED_FILE_BYTES) continue
    totalBytes += stat.size
    if (totalBytes > MAX_UNTRACKED_BYTES) break
    const content = await fs.promises.readFile(absolutePath)
    files.push({
      path: normalizeGitPath(relativePath),
      content: content.toString('base64')
    })
  }
  return files
}

function restoreUntrackedFiles(target, files) {
  for (const file of files) {
    const absolutePath = path.resolve(target, file.path)
    if (!isInside(target, absolutePath)) throw new Error(`非法快照路径：${file.path}`)
    ensureSafeWritePath(target, absolutePath)
    fs.writeFileSync(absolutePath, Buffer.from(file.content, 'base64'))
  }
}

function ensureSafeWritePath(root, target) {
  const canonicalRoot = fs.realpathSync(root)
  const relativeDirectory = path.relative(canonicalRoot, path.dirname(target))
  if (relativeDirectory === '..' || relativeDirectory.startsWith(`..${path.sep}`)) {
    throw new Error(`非法快照路径：${target}`)
  }
  let current = canonicalRoot
  for (const segment of relativeDirectory.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment)
    if (fs.existsSync(current)) {
      const stat = fs.lstatSync(current)
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`快照路径经过链接或非目录：${current}`)
      }
      if (!isInside(canonicalRoot, fs.realpathSync(current))) {
        throw new Error(`快照路径逃逸目标目录：${current}`)
      }
    } else {
      fs.mkdirSync(current)
    }
  }
  if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) {
    throw new Error(`拒绝覆盖符号链接：${target}`)
  }
}

function resolveForkTarget(repoRoot, branchName, requestedTarget) {
  if (requestedTarget) return path.resolve(requestedTarget)
  const leaf = branchName.split('/').filter(Boolean).pop()
  return path.join(path.dirname(repoRoot), `${path.basename(repoRoot)}-${leaf}`)
}

function validateBranchName(value) {
  const branch = String(value || '').trim()
  if (
    !branch
    || branch.length > 120
    || branch.startsWith('-')
    || branch.startsWith('/')
    || branch.endsWith('/')
    || branch.includes('..')
    || !/^[A-Za-z0-9._/-]+$/.test(branch)
  ) {
    throw new Error('分支名仅支持字母、数字、点、横线、下划线和斜杠')
  }
  return branch
}

function execGit(cwd, args, options = {}) {
  return runGit(cwd, args, { ...options, encoding: options.input ? 'buffer' : 'utf8' })
}

function execGitBuffer(cwd, args) {
  return runGit(cwd, args, { encoding: 'buffer' })
}

function runGit(cwd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', ['-C', cwd, ...args], {
      encoding: options.encoding || 'utf8',
      maxBuffer: MAX_PATCH_BYTES + MAX_UNTRACKED_BYTES + 1024 * 1024,
      windowsHide: true
    }, (error, stdout) => {
      if (error) reject(error)
      else resolve(stdout)
    })
    child.stdin.end(options.input)
  })
}

function cleanGitError(error) {
  const stderr = Buffer.isBuffer(error?.stderr)
    ? error.stderr.toString('utf8')
    : String(error?.stderr || '')
  return (stderr || error?.message || 'Git 状态不可用').trim().split(/\r?\n/).pop()
}

function normalizeGitPath(value) {
  return String(value || '').replace(/\\/g, '/')
}

function isInside(root, target) {
  const normalizedRoot = path.resolve(root)
  const normalizedTarget = path.resolve(target)
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(`${normalizedRoot}${path.sep}`)
}

function validDirectory(value) {
  try {
    const resolved = path.resolve(String(value || ''))
    return fs.statSync(resolved).isDirectory() ? resolved : ''
  } catch {
    return ''
  }
}

function canonicalDirectory(value) {
  const resolved = path.resolve(String(value || ''))
  return fs.realpathSync.native(resolved)
}

module.exports = {
  createTimeMachine,
  captureGitState,
  ensureSafeWritePath,
  validateBranchName,
  createTmWorkerAdapter,
  createTmInProcessAdapter,
  defaultTimeMachineAdapterFactory
}
