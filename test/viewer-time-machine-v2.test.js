import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import test from 'node:test'

const require = createRequire(import.meta.url)
const {
  createTimeMachine,
  createTmInProcessAdapter,
  defaultTimeMachineAdapterFactory
} = require('../src/viewer/time-machine.cjs')
const { MAX_LATEST_ARTIFACTS_BYTES } = require('../src/viewer/latest-artifacts.cjs')

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true
  })
}

function makeArtifact(id, file, timestamp, type = 'modified') {
  return {
    id,
    path: file,
    name: path.basename(file),
    ext: path.extname(file),
    type,
    timestamp,
    size: 4,
    stats: { added: 1, removed: 1 },
    diff: [{ type: 'add', text: 'x' }]
  }
}

function record(machine, artifact, before, after) {
  machine.recordChange({ artifact, beforeContent: before, afterContent: after })
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function fileExists(target) {
  try {
    await fs.stat(target)
    return true
  } catch {
    return false
  }
}

test('v2 布局与增量提交: 两次 flush 只落 payload+manifest+index, 不再写 v1 全量文件', async t => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kimi-tmv2-layout-'))
  const configDir = path.join(tempRoot, 'config')
  await fs.mkdir(configDir, { recursive: true })

  const profiles = []
  const machine = createTimeMachine({
    configDir,
    checkpointDelay: 10,
    onProfile: (label, detail) => profiles.push(`${label} ${detail}`)
  })
  // t.after 按注册顺序执行: 先 close 排空写盘, 再 rm 清理, 否则 close 的
  // 元数据补写会与 rm 并发把目录重建出来 (ENOTEMPTY)
  t.after(async () => { await machine.close() })
  t.after(() => fs.rm(tempRoot, { recursive: true, force: true }))
  await machine.setContext({ id: 'kimi:layout', label: '布局', root: tempRoot })

  const big = 'line\n'.repeat(4000)
  record(machine, makeArtifact('a1', 'one.md', 1000), '', big)
  await machine.flush()
  record(machine, makeArtifact('a2', 'two.md', 2000, 'created'), '', big + 'tail\n')
  await machine.flush()

  const v2Dir = path.join(configDir, 'time-machine', 'v2')
  const indexPath = path.join(v2Dir, 'index.json')
  const index = JSON.parse(await fs.readFile(indexPath, 'utf8'))
  assert.equal(index.version, 2)
  assert.equal(index.sessions.length, 1)
  const key = index.sessions[0].key
  const manifestPath = path.join(v2Dir, 'sessions', key, 'manifest.json')
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'))
  assert.equal(manifest.checkpoints.length, 2)
  const payloadDir = path.join(v2Dir, 'sessions', key, 'checkpoints')
  const payloads = (await fs.readdir(payloadDir)).filter(name => name.endsWith('.json.gz'))
  assert.equal(payloads.length, 2)

  // 增量: 第二次提交的写入量只与该检查点自身相关, 远小于"全量重写"的体积
  const commitMarks = profiles.filter(entry => entry.startsWith('tm-commit '))
  assert.equal(commitMarks.length, 2)
  const bytesSecond = Number(commitMarks[1].match(/bytes=(\d+)/)[1])
  const fullRewriteBytes = (big.length + big.length) * 2
  assert.ok(bytesSecond < fullRewriteBytes / 10, `commit#2 bytes=${bytesSecond} 应远小于全量重写 ${fullRewriteBytes}`)

  // v1 全量文件从未创建
  assert.equal(await fileExists(path.join(configDir, 'time-machine', 'sessions.json')), false)
  // onChange 广播的检查点摘要保持 v1 形状(无 artifact 负载条目)
  assert.equal(machine.getState().checkpoints.length, 2)
})

test('重启重建: 新机器经公共 API 还原会话与检查点顺序/字段', async t => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kimi-tmv2-restart-'))
  const configDir = path.join(tempRoot, 'config')
  await fs.mkdir(configDir, { recursive: true })

  const machine = createTimeMachine({ configDir, checkpointDelay: 10 })
  await machine.setContext({ id: 'kimi:restart', label: '重启', root: tempRoot })
  record(machine, makeArtifact('r1', 'a.md', 1000), '', 'a')
  const first = await machine.flush()
  record(machine, makeArtifact('r2', 'b.md', 2000), '', 'b')
  const second = await machine.flush()
  const before = machine.getState()
  await machine.close()

  const reloaded = createTimeMachine({ configDir, checkpointDelay: 10 })
  t.after(async () => { await reloaded.close() })
  t.after(() => fs.rm(tempRoot, { recursive: true, force: true }))
  await reloaded.setContext({ id: 'kimi:restart', label: '重启', root: tempRoot })
  const after = reloaded.getState()

  assert.deepEqual(
    after.checkpoints.map(summary => summary.id),
    [second.id, first.id]
  )
  assert.equal(after.session.id, before.session.id)
  assert.equal(after.session.label, before.session.label)
  assert.equal(after.session.root, before.session.root)
  assert.equal(after.session.startedAt, before.session.startedAt)
  // v1 语义: setContext 携带 label 命中既有会话会刷新 updatedAt, 只保证不倒退
  assert.ok(after.session.updatedAt >= before.session.updatedAt)
  assert.equal(after.canFork, before.canFork)
  assert.deepEqual(after.checkpoints[0].files, before.checkpoints[0].files)
  // 重启后 getArtifactChanges 仍给出完整条目(id/diff 保留, 内容字段剥离)
  const changes = reloaded.getArtifactChanges()
  assert.equal(changes.length, 2)
  assert.equal(changes[0].id, 'r2')
  assert.equal(changes[0].timestamp, 2000)
  assert.equal(Object.hasOwn(changes[0], 'afterContent'), false)
  assert.ok(Array.isArray(changes[0].diff))
})

test('getCheckpoint 异步读取负载(剥离 git patch/untracked)且 forkCheckpoint 仍恢复内容', async t => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kimi-tmv2-detail-'))
  const repo = path.join(tempRoot, 'project')
  const configDir = path.join(tempRoot, 'config')
  await fs.mkdir(repo, { recursive: true })
  git(repo, ['init'])
  git(repo, ['config', 'user.name', 'Test User'])
  git(repo, ['config', 'user.email', 'test@example.com'])
  await fs.writeFile(path.join(repo, 'README.md'), '# Before\n')
  git(repo, ['add', 'README.md'])
  git(repo, ['commit', '-m', 'initial'])

  const machine = createTimeMachine({ configDir, checkpointDelay: 10 })
  t.after(async () => {
    await machine.close()
    await fs.rm(tempRoot, { recursive: true, force: true })
  })
  await machine.setContext({ id: 'kimi:detail', label: '详情', root: repo })
  await fs.writeFile(path.join(repo, 'README.md'), '# After\n')
  record(machine, makeArtifact('d1', 'README.md', 1000), '# Before\n', '# After\n')
  const checkpoint = await machine.flush()
  assert.equal(checkpoint.git.available, true, checkpoint.git.error)

  // 异步详情: 变更内容完整, git 负载已按 v1 语义剥离 patch/untracked
  const detail = await machine.getCheckpoint(checkpoint.id)
  assert.equal(detail.id, checkpoint.id)
  assert.equal(detail.changes[0].afterContent, '# After\n')
  assert.equal(detail.git.available, true)
  assert.ok(Array.isArray(detail.git.status))
  assert.equal(Object.hasOwn(detail.git, 'patch'), false)
  assert.equal(Object.hasOwn(detail.git, 'untracked'), false)
  assert.equal(detail.git.repoRoot, checkpoint.git.repoRoot)

  // 重启后经适配器读负载, fork 仍能恢复文件内容
  await machine.close()
  const reloaded = createTimeMachine({ configDir, checkpointDelay: 10 })
  await reloaded.setContext({ id: 'kimi:detail', label: '详情', root: repo })
  const target = path.join(tempRoot, 'fork')
  const result = await reloaded.forkCheckpoint({
    checkpointId: checkpoint.id,
    branchName: 'time-machine/v2-detail',
    targetPath: target
  })
  assert.equal(result.target, target)
  assert.equal(
    (await fs.readFile(path.join(target, 'README.md'), 'utf8')).replace(/\r\n/g, '\n'),
    '# After\n'
  )
  await reloaded.close()
})

test('迁移期间的新检查点内存缓冲, v2 激活后补写, v1 文件字节不变', async t => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kimi-tmv2-migrate-'))
  const configDir = path.join(tempRoot, 'config')
  const tmDir = path.join(configDir, 'time-machine')
  await fs.mkdir(tmDir, { recursive: true })

  const v1Sessions = {
    version: 1,
    sessions: [
      {
        id: 'kimi:old-a',
        label: '旧任务 A',
        root: path.join(tempRoot, 'old-a'),
        startedAt: 100,
        updatedAt: 300,
        checkpoints: [
          {
            id: 'old-cp-1',
            timestamp: 200,
            title: '修改 a.md',
            changes: [makeArtifact('oa1', 'a.md', 200)],
            git: { available: false, error: '' }
          }
        ]
      },
      {
        id: 'kimi:old-b',
        label: '旧任务 B',
        root: path.join(tempRoot, 'old-b'),
        startedAt: 400,
        updatedAt: 600,
        checkpoints: [
          {
            id: 'old-cp-2',
            timestamp: 500,
            title: '修改 b.md',
            changes: [makeArtifact('ob1', 'b.md', 500)],
            git: { available: false, error: '' }
          }
        ]
      }
    ]
  }
  const legacyPath = path.join(tmDir, 'sessions.json')
  await fs.mkdir(path.join(tempRoot, 'old-a'), { recursive: true })
  await fs.mkdir(path.join(tempRoot, 'old-b'), { recursive: true })
  await fs.writeFile(legacyPath, JSON.stringify(v1Sessions))
  const legacyText = await fs.readFile(legacyPath, 'utf8')

  // 注入慢迁移: 包装进程内适配器, migrate 完成由测试闸门控制
  let factoryCalls = 0
  let releaseMigrate
  let migrateEntered
  const migrateEnteredPromise = new Promise(resolve => { migrateEntered = resolve })
  const gate = new Promise(resolve => { releaseMigrate = resolve })
  let base = null
  const profiles = []
  const machine = createTimeMachine({
    configDir,
    checkpointDelay: 10,
    adapterFactory: ({ dir, onProfile }) => {
      factoryCalls += 1
      if (factoryCalls === 1) {
        base = createTmInProcessAdapter({ dir, onProfile })
        return Promise.resolve({
          ...base,
          migrate: () => {
            migrateEntered()
            return gate.then(() => base.migrate())
          }
        })
      }
      return Promise.resolve(base)
    },
    onProfile: (label, detail) => profiles.push(`${label} ${detail}`)
  })
  t.after(async () => { await machine.close() })
  t.after(() => fs.rm(tempRoot, { recursive: true, force: true }))

  await machine.setContext({ id: 'kimi:live', label: '现役', root: tempRoot })
  await migrateEnteredPromise // 迁移已启动但未完成
  record(machine, makeArtifact('n1', 'live.md', 900, 'created'), '', 'live')
  const buffered = await machine.flush() // 迁移中 flush 必须解析(缓冲不落库)
  assert.equal(machine.getState().checkpoints.length, 1)
  assert.equal(buffered.id, machine.getState().checkpoints[0].id)

  releaseMigrate()
  await machine.close() // close 排空迁移与缓冲提交

  // v1 文件未被改写
  assert.equal(await fs.readFile(legacyPath, 'utf8'), legacyText)

  // 新机器同时看到迁移来的检查点与迁移期的新检查点
  const fresh = createTimeMachine({ configDir, checkpointDelay: 10 })
  await fresh.setContext({ id: 'kimi:old-b', label: '旧任务 B', root: path.join(tempRoot, 'old-b') })
  assert.deepEqual(fresh.getState().checkpoints.map(summary => summary.id), ['old-cp-2'])
  await fresh.setContext({ id: 'kimi:live', label: '现役', root: tempRoot })
  const liveState = fresh.getState()
  assert.deepEqual(liveState.checkpoints.map(summary => summary.id), [buffered.id])
  const liveDetail = await fresh.getCheckpoint(buffered.id)
  assert.equal(liveDetail.changes[0].afterContent, 'live')
  await fresh.close()

  assert.ok(profiles.some(entry => entry.startsWith('tm-migration-start ')))
  assert.ok(profiles.some(entry => entry.startsWith('tm-migration-complete ')))
  assert.ok(profiles.some(entry => entry.startsWith('tm-migration-session ')))
})

test('适配器失败降级: commit 一次非发布错误触发限次重启, 读写路径不抛, 最终落库', async t => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kimi-tmv2-degrade-'))
  const configDir = path.join(tempRoot, 'config')
  await fs.mkdir(configDir, { recursive: true })

  let calls = 0
  let failedOnce = false
  const profiles = []
  const flakyAdapter = {
    ping: async () => ({ pong: true }),
    boot: async () => ({ mode: 'empty', sessions: [], bytesRead: 0 }),
    readV1Legacy: async () => ({ sessions: [], bytesRead: 0 }),
    readCheckpoint: async () => { const error = new Error('not found'); error.code = 'TM_CHECKPOINT_NOT_FOUND'; throw error },
    upsertSession: async () => ({ bytesWritten: 0, evictedSessions: [] }),
    migrate: async () => { throw new Error('unexpected migrate') },
    commit: () => {
      if (!failedOnce) {
        failedOnce = true
        return Promise.reject(new Error('injected commit failure'))
      }
      return Promise.resolve({ bytesWritten: 10, evictedPayloads: [], evictedSessions: [] })
    },
    dispose: async () => {}
  }
  const machine = createTimeMachine({
    configDir,
    checkpointDelay: 10,
    adapterFactory: ({ dir }) => {
      calls += 1
      if (calls === 1) return Promise.resolve(flakyAdapter)
      return Promise.resolve(createTmInProcessAdapter({ dir }))
    },
    onProfile: (label, detail) => profiles.push(`${label} ${detail}`)
  })
  t.after(async () => { await machine.close() })

  await machine.setContext({ id: 'kimi:degrade', label: '降级', root: tempRoot })
  assert.doesNotThrow(() => {
    record(machine, makeArtifact('g1', 'x.md', 1000), '', 'x')
    machine.getState()
  })
  const checkpoint = await machine.flush() // 重启策略内重试, flush 最终解析
  assert.equal(checkpoint.id, machine.getState().checkpoints[0].id)
  assert.equal(calls, 2)
  assert.ok(profiles.some(entry => entry.startsWith('tm-worker-restart ')))
  assert.equal(profiles.filter(entry => entry.startsWith('tm-commit ')).length, 1)

  // 重启后落库真实发生: 新机器看得到
  await machine.close()
  const fresh = createTimeMachine({ configDir, checkpointDelay: 10 })
  t.after(async () => { await fresh.close() })
  t.after(() => fs.rm(tempRoot, { recursive: true, force: true }))
  await fresh.setContext({ id: 'kimi:degrade', label: '降级', root: tempRoot })
  assert.deepEqual(fresh.getState().checkpoints.map(summary => summary.id), [checkpoint.id])
})

test('close 排空: flush 后 close, 新引导可见检查点; 测试进程退出证明无孤儿 worker', async t => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kimi-tmv2-close-'))
  const configDir = path.join(tempRoot, 'config')
  await fs.mkdir(configDir, { recursive: true })
  t.after(() => fs.rm(tempRoot, { recursive: true, force: true }))

  const machine = createTimeMachine({ configDir, checkpointDelay: 10 })
  await machine.setContext({ id: 'kimi:close', label: '关闭', root: tempRoot })
  record(machine, makeArtifact('c1', 'z.md', 1000), '', 'z')
  await machine.flush()
  await machine.close()

  const fresh = createTimeMachine({ configDir, checkpointDelay: 10 })
  await fresh.setContext({ id: 'kimi:close', label: '关闭', root: tempRoot })
  const state = fresh.getState()
  assert.equal(state.checkpoints.length, 1)
  assert.equal(state.checkpoints[0].files[0].path, 'z.md')
  await fresh.close()
  // 到达此处即说明没有未终止的 worker 拖住测试运行器
})

test('close 后迟到操作不得复活适配器: 无属主 worker 会永久拖住进程退出', async t => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kimi-tmv2-postclose-'))
  const configDir = path.join(tempRoot, 'config')
  await fs.mkdir(configDir, { recursive: true })

  // 用真实 worker 适配器并统计创建/回收, 复现的是退出挂死的真实机理:
  // close() 只会跑一次 disposeAdapter, 此后任何路径再创建适配器, 该实例就没有
  // 属主 —— 未终止的 worker 线程不在 activeHandles/activeResources 里, 进程既不
  // 抛出也不退出, 只会被 test runner 在超时后 SIGTERM(exitCode 143)。
  const created = []
  const disposed = new Set()
  const machine = createTimeMachine({
    configDir,
    checkpointDelay: 10,
    adapterFactory: options => defaultTimeMachineAdapterFactory(options).then(instance => {
      created.push(instance)
      const dispose = instance.dispose.bind(instance)
      return {
        ...instance,
        dispose: async () => {
          disposed.add(instance)
          await dispose()
        }
      }
    })
  })
  t.after(async () => {
    // 断言失败时也不能留下孤儿 worker, 否则测试进程同样会卡在退出阶段
    for (const instance of created) {
      if (!disposed.has(instance)) await instance.dispose().catch(() => {})
    }
    await fs.rm(tempRoot, { recursive: true, force: true })
  })

  await machine.setContext({ id: 'kimi:post-close', label: '关闭后', root: tempRoot })
  record(machine, makeArtifact('pc1', 'a.md', 1000), '', 'a')
  await machine.flush()
  await machine.close()

  const createdAtClose = created.length
  assert.ok(createdAtClose >= 1)
  assert.equal(disposed.size, createdAtClose, 'close 必须回收已创建的适配器')

  // 关停后到达的写入/冲刷/读取。真实来源是 server 的产物防抖回调跨越了 close():
  // 读盘在途时关停, 回调恢复后仍会调用 recordChange, 旧实现即在此时复活适配器。
  record(machine, makeArtifact('pc2', 'b.md', 2000), '', 'b')
  await machine.flush()
  await machine.getCheckpoint('does-not-exist')
  // 给"已武装的 checkpoint 定时器"留出触发窗口(checkpointDelay=10ms, 取 80ms
  // 留足三个数量级余量): 这是让旧实现的缺陷显形的复现窗口, 不是掩盖竞态。
  await sleep(80)

  // 主断言: 关停后不得再出现无属主的适配器实例(即孤儿 worker)
  assert.equal(created.length, createdAtClose, `关闭后不得再创建适配器 (created=${created.length})`)
  assert.equal(disposed.size, created.length, '每个被创建过的适配器都必须被回收')
  // 语义断言: 关停后 flush/读取都是 no-op 而非"复活后照样写"
  assert.equal(await machine.flush(), null)
  assert.equal(await machine.getCheckpoint('does-not-exist'), null)
})

// ---- #43 R1/R2/R3 契约(真实 worker 适配器, 端到端) ----

test('R1/R2 契约: 落盘清单内容自由, 产物走每会话侧车且只对 active session 懒加载', async t => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kimi-tmv2-r12-'))
  const configDir = path.join(tempRoot, 'config')
  await fs.mkdir(configDir, { recursive: true })
  const rootA = path.join(tempRoot, 'ws-a')
  const rootB = path.join(tempRoot, 'ws-b')
  await fs.mkdir(rootA, { recursive: true })
  await fs.mkdir(rootB, { recursive: true })

  const secretA = 'AAA-CONTENT-'.repeat(200)
  const secretB = 'BBB-CONTENT-'.repeat(200)
  const machine = createTimeMachine({ configDir, checkpointDelay: 10 })
  await machine.setContext({ id: 'kimi:r12-a', label: '任务 A', root: rootA })
  record(machine, makeArtifact('a1', 'a.md', 1000), '', secretA)
  await machine.flush()
  await machine.setContext({ id: 'kimi:r12-b', label: '任务 B', root: rootB })
  record(machine, makeArtifact('b1', 'b.md', 2000), '', secretB)
  await machine.flush()
  // 回到 A: 比对"重启前"的产物集
  await machine.setContext({ id: 'kimi:r12-a', label: '任务 A', root: rootA })
  const beforeA = machine.getArtifactChanges()
  assert.equal(beforeA.length, 1)
  await machine.close()

  const v2Dir = path.join(configDir, 'time-machine', 'v2')
  const indexText = await fs.readFile(path.join(v2Dir, 'index.json'), 'utf8')
  const index = JSON.parse(indexText)
  const keyA = index.sessions.find(entry => entry.id === 'kimi:r12-a').key
  const keyB = index.sessions.find(entry => entry.id === 'kimi:r12-b').key
  const manifestAText = await fs.readFile(path.join(v2Dir, 'sessions', keyA, 'manifest.json'), 'utf8')

  // 1) 清单/索引里不含任何内容片段
  assert.equal(manifestAText.includes('AAA-CONTENT-'), false)
  assert.equal(indexText.includes('AAA-CONTENT-'), false)
  assert.equal(indexText.includes(secretB), false)
  // 2) 清单条目形状 = v1 摘要(无 artifacts / diff)
  const manifestA = JSON.parse(manifestAText)
  assert.equal(manifestA.checkpoints.length, 1)
  assert.equal(Object.hasOwn(manifestA.checkpoints[0], 'artifacts'), false)
  assert.equal(Object.hasOwn(manifestA.checkpoints[0], 'diff'), false)
  assert.deepEqual(
    Object.keys(manifestA.checkpoints[0]).sort(),
    ['changeCount', 'files', 'git', 'id', 'timestamp', 'title']
  )
  // 3) 清单只引用侧车
  assert.equal(manifestA.latestArtifacts.count, 1)
  assert.equal(manifestA.latestArtifacts.path, 'latest.json.gz')
  assert.equal(await fileExists(path.join(v2Dir, 'sessions', keyA, 'latest.json.gz')), true)
  assert.equal(await fileExists(path.join(v2Dir, 'sessions', keyB, 'latest.json.gz')), true)

  // 4) 重启: 只有 active session 的侧车被加载
  const profiles = []
  const reloaded = createTimeMachine({
    configDir,
    checkpointDelay: 10,
    onProfile: (label, detail) => profiles.push(`${label} ${detail}`)
  })
  t.after(async () => { await reloaded.close() })
  t.after(() => fs.rm(tempRoot, { recursive: true, force: true }))
  await reloaded.setContext({ id: 'kimi:r12-a', label: '任务 A', root: rootA })

  const loads = profiles.filter(entry => entry.startsWith('tm-latest-artifacts-load '))
  assert.equal(loads.length, 1, `只应加载当前活动会话的侧车: ${loads.join(' | ')}`)
  assert.ok(loads[0].includes('id=kimi:r12-a'), loads[0])
  assert.match(loads[0], /state=loaded/)
  assert.match(loads[0], /items=1/)
  assert.match(loads[0], /bytes=\d+/)
  assert.match(loads[0], /duration=\d+ms/)
  // 画像只记规模与耗时, 不含内容
  assert.equal(profiles.join('\n').includes('AAA-CONTENT-'), false)
  assert.equal(profiles.join('\n').includes('a.md'), false)

  // 5) 重启前后产物集完全一致(id/diff/顺序/字段)
  const afterA = reloaded.getArtifactChanges()
  assert.deepEqual(afterA, beforeA)
  assert.equal(afterA[0].diff.length > 0, true)

  // 6) 切到另一个会话时才加载它自己的侧车(每会话独立, 不互相搬运)
  await reloaded.setContext({ id: 'kimi:r12-b', label: '任务 B', root: rootB })
  const loadsAfterSwitch = profiles.filter(entry => entry.startsWith('tm-latest-artifacts-load '))
  assert.equal(loadsAfterSwitch.length, 2)
  assert.ok(loadsAfterSwitch[1].includes('id=kimi:r12-b'), loadsAfterSwitch[1])
  const changesB = reloaded.getArtifactChanges()
  assert.equal(changesB.length, 1)
  assert.equal(changesB[0].path, 'b.md')
})

test('R3 契约: 端到端字节预算生效且可观测, 单条 diff 不被截断', async t => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kimi-tmv2-r3-'))
  const configDir = path.join(tempRoot, 'config')
  await fs.mkdir(configDir, { recursive: true })

  const profiles = []
  const machine = createTimeMachine({
    configDir,
    checkpointDelay: 10,
    onProfile: (label, detail) => profiles.push(`${label} ${detail}`)
  })
  t.after(async () => { await machine.close() })
  t.after(() => fs.rm(tempRoot, { recursive: true, force: true }))
  await machine.setContext({ id: 'kimi:r3', label: '预算', root: tempRoot })

  // 40 条各约 200 KiB 的 diff 文本 ≈ 8 MiB 序列化体积 > 4 MiB 预算
  const chunk = 'l'.repeat(200 * 1024)
  for (let i = 0; i < 40; i += 1) {
    const artifact = makeArtifact(`big${i}`, `src/big${i}.md`, 1000 + i)
    machine.recordChange({
      artifact: { ...artifact, diff: [{ type: 'add', text: chunk }] },
      beforeContent: '',
      afterContent: chunk
    })
  }
  await machine.flush()

  const changes = machine.getArtifactChanges()
  const bytes = Buffer.byteLength(JSON.stringify(changes), 'utf8')
  assert.ok(bytes <= MAX_LATEST_ARTIFACTS_BYTES, `产物集 ${bytes} 字节应 ≤ 预算 ${MAX_LATEST_ARTIFACTS_BYTES}`)
  assert.ok(changes.length < 40, `应按预算裁剪: ${changes.length} 条`)
  assert.ok(changes.length > 1, '预算应能容纳不止一条')
  // 保留的条目逐条完整 —— 绝不截断 diff 内容
  for (const change of changes) {
    assert.equal(change.diff[0].text.length, chunk.length, `${change.path} 的 diff 被截断了`)
  }
  // 舍弃有画像, 且区分"条目数上限"与"字节预算"
  const trimmed = profiles.filter(entry => entry.startsWith('tm-latest-artifacts-trimmed '))
  assert.equal(trimmed.length, 1, trimmed.join(' | '))
  assert.match(trimmed[0], /byBytes=\d+/)
  assert.match(trimmed[0], /byCount=0/)
  assert.match(trimmed[0], new RegExp(`budget=${MAX_LATEST_ARTIFACTS_BYTES}`))
  assert.equal(profiles.join('\n').includes(chunk.slice(0, 64)), false, '画像不得包含文件内容')
  // 提交/加载画像也带规模
  assert.ok(profiles.some(entry => /^tm-commit .*latest=\d+/.test(entry)), '提交画像应记录侧车字节')
})

test('R2/retention 契约: 检查点被保留策略淘汰后, 其派生产物同时从内存与侧车消失', async t => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kimi-tmv2-retain-'))
  const configDir = path.join(tempRoot, 'config')
  await fs.mkdir(configDir, { recursive: true })

  const machine = createTimeMachine({ configDir, checkpointDelay: 10 })
  await machine.setContext({ id: 'kimi:retain', label: '保留', root: tempRoot })
  // MAX_CHECKPOINTS = 40, 多写一条触发最旧检查点逐出
  for (let i = 0; i < 41; i += 1) {
    record(machine, makeArtifact(`rt${i}`, `src/f${i}.md`, 1000 + i), '', `body-${i}`)
    await machine.flush()
  }
  const live = machine.getArtifactChanges()
  assert.equal(live.some(change => change.path === 'src/f0.md'), false, '被逐出检查点的产物不得留在本轮产物里')
  assert.equal(live.some(change => change.path === 'src/f40.md'), true)
  assert.equal(live.length, 40)
  await machine.close()

  // 重启后同样看不到: 侧车是重写过的, 不是只在内存里过滤
  const reloaded = createTimeMachine({ configDir, checkpointDelay: 10 })
  t.after(async () => { await reloaded.close() })
  t.after(() => fs.rm(tempRoot, { recursive: true, force: true }))
  await reloaded.setContext({ id: 'kimi:retain', label: '保留', root: tempRoot })
  const after = reloaded.getArtifactChanges()
  assert.deepEqual(after.map(change => change.path), live.map(change => change.path))
  assert.equal(after.some(change => change.path === 'src/f0.md'), false)
  // 被逐出检查点的负载文件本身也已删除 —— 侧车不引用幽灵检查点
  const key = (await fs.readdir(path.join(configDir, 'time-machine', 'v2', 'sessions')))[0]
  const payloads = await fs.readdir(path.join(configDir, 'time-machine', 'v2', 'sessions', key, 'checkpoints'))
  assert.equal(payloads.length, 40)
})
