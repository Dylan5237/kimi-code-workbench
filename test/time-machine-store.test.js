import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import test from 'node:test'

const require = createRequire(import.meta.url)
const { createStore } = require('../src/viewer/time-machine-store.cjs')
const {
  MAX_LATEST_ARTIFACTS,
  MAX_LATEST_ARTIFACTS_BYTES,
  deriveLatestArtifacts
} = require('../src/viewer/latest-artifacts.cjs')

// 清单"内容自由"守卫(#43 R1): 任何内容型字段名出现在检查点条目里都必须让用例失败。
// 名单故意宽于当前实现 —— 它锁的是边界, 不是现状; 将来有人加个 `preview` 之类的大字段,
// 只要名字或体积越界就会红。
const CONTENT_KEYS = new Set([
  'diff',
  'diffLines',
  'lines',
  'beforeContent',
  'afterContent',
  'before',
  'after',
  'content',
  'contents',
  'text',
  'body',
  'patch',
  'patchBody',
  'base64',
  'blob',
  'untracked',
  'artifacts'
])
const MAX_INLINE_STRING = 512

function assertContentFree(value, trail) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'string') {
      assert.ok(
        value.length <= MAX_INLINE_STRING,
        `${trail} 是 ${value.length} 字符的长字符串, 清单里不得出现内容级字符串`
      )
    }
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertContentFree(item, `${trail}[${index}]`))
    return
  }
  for (const [key, item] of Object.entries(value)) {
    assert.equal(CONTENT_KEYS.has(key), false, `${trail}.${key} 是内容型字段, 不得进入清单`)
    assertContentFree(item, `${trail}.${key}`)
  }
}

function makeArtifactEntry(id, file, timestamp, size = 4) {
  return {
    id: `artifact-${id}`,
    path: file,
    name: path.basename(file),
    ext: path.extname(file),
    type: 'modified',
    timestamp,
    size,
    stats: { added: 1, removed: 1 },
    diff: [{ type: 'add', text: `+ ${id}` }]
  }
}

function keyFor(id, root) {
  return crypto.createHash('sha1').update(`${id}\0${root}`).digest('hex').slice(0, 16)
}

function makeChange(id, timestamp) {
  return {
    id: `change-${id}`,
    path: `src/${id}.js`,
    name: `${id}.js`,
    ext: '.js',
    type: 'modified',
    timestamp,
    size: 256,
    diff: [{ type: 'add', text: `// ${id}` }],
    stats: { added: 2, removed: 1 },
    beforeContent: `before ${id}\n`,
    afterContent: `after ${id}\n`
  }
}

function makeCheckpoint(id, timestamp, changes = null) {
  const list = changes || [makeChange(id, timestamp)]
  return {
    id,
    timestamp,
    title: `更新 ${list.length} 个产物`,
    changes: list,
    git: {
      available: true,
      repoRoot: 'D:\\repo',
      branch: 'main',
      head: `head-${id}`,
      status: [` M src/${id}.js`],
      patch: Buffer.from(`patch:${id}`).toString('base64'),
      untracked: [{ path: `src/${id}-new.js`, content: Buffer.from(`new ${id}`).toString('base64') }],
      warnings: []
    }
  }
}

function makeSession(id, root, updatedAt) {
  return { id, label: `任务 ${id}`, root, startedAt: updatedAt - 60_000, updatedAt }
}

function expectedSummaryPlus(checkpoint) {
  return {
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
      available: true,
      branch: checkpoint.git.branch,
      head: checkpoint.git.head,
      statusCount: checkpoint.git.status.length,
      error: ''
    }
  }
}

function noSleepIo(extra = {}) {
  return { sleep: async () => {}, ...extra }
}

async function fileExists(target) {
  try {
    await fs.stat(target)
    return true
  } catch {
    return false
  }
}

test('commit 只写 payload+manifest+index, 写入量与历史大小无关', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-store-inc-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const writtenPaths = []
  const io = noSleepIo({
    writeFile: async (target, data) => {
      writtenPaths.push(target)
      return fs.writeFile(target, data)
    }
  })
  const store = createStore({ dir, io })
  const session = makeSession('s1', path.join(dir, 'ws'), 1000)

  const bytesByCommit = []
  for (let i = 1; i <= 6; i += 1) {
    const result = await store.commitCheckpoint({
      session: { ...session, updatedAt: 1000 + i },
      checkpoint: makeCheckpoint(`cp${i}`, 1000 + i)
    })
    bytesByCommit.push(result.bytesWritten)
  }

  // 第 2 次与第 6 次提交的写入量相差不到 2 倍(与历史无关)
  assert.ok(bytesByCommit[1] < bytesByCommit[5] * 2, `commit#2=${bytesByCommit[1]} commit#6=${bytesByCommit[5]}`)
  assert.ok(bytesByCommit[5] < bytesByCommit[1] * 2, `commit#2=${bytesByCommit[1]} commit#6=${bytesByCommit[5]}`)

  // 第 6 次提交的 bytesWritten 恰好等于本次三个落盘文件的大小
  const key = keyFor('s1', session.root)
  const payloadSize = (await fs.stat(path.join(dir, 'v2', 'sessions', key, 'checkpoints', 'cp6.json.gz'))).size
  const manifestSize = (await fs.stat(path.join(dir, 'v2', 'sessions', key, 'manifest.json'))).size
  const indexSize = (await fs.stat(path.join(dir, 'v2', 'index.json'))).size
  assert.equal(bytesByCommit[5], payloadSize + manifestSize + indexSize)

  // 第 6 次提交只写了新 payload + manifest + index, 没有重写任何既有文件
  const beforeWrites = writtenPaths.length
  const priorStats = new Map()
  for (let i = 1; i <= 5; i += 1) {
    const stat = await fs.stat(path.join(dir, 'v2', 'sessions', key, 'checkpoints', `cp${i}.json.gz`))
    priorStats.set(`cp${i}`, { mtimeMs: stat.mtimeMs, ino: stat.ino, size: stat.size })
  }
  await store.commitCheckpoint({
    session: { ...session, updatedAt: 2000 },
    checkpoint: makeCheckpoint('cp7', 2000)
  })
  const finals = writtenPaths
    .slice(beforeWrites)
    .map(target => target.replace(/\.tmp-\d+-\d+$/, ''))
  assert.deepEqual(
    [...new Set(finals)].sort(),
    [
      path.join(dir, 'v2', 'index.json'),
      path.join(dir, 'v2', 'sessions', key, 'checkpoints', 'cp7.json.gz'),
      path.join(dir, 'v2', 'sessions', key, 'manifest.json')
    ].sort()
  )
  for (let i = 1; i <= 5; i += 1) {
    const stat = await fs.stat(path.join(dir, 'v2', 'sessions', key, 'checkpoints', `cp${i}.json.gz`))
    assert.deepEqual(
      { mtimeMs: stat.mtimeMs, ino: stat.ino, size: stat.size },
      priorStats.get(`cp${i}`),
      `cp${i} 不应被重写`
    )
  }
})

test('重启后 boot 还原会话/摘要/顺序, readCheckpoint 还原完整负载', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-store-restart-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const store = createStore({ dir, io: noSleepIo() })
  const rootA = path.join(dir, 'ws-a')
  const rootB = path.join(dir, 'ws-b')
  const sessionA = makeSession('s-a', rootA, 5000)
  const sessionB = makeSession('s-b', rootB, 3000)
  const cpA1 = makeCheckpoint('a1', 4100)
  const cpA2 = makeCheckpoint('a2', 4200, [makeChange('a2a', 4200), makeChange('a2b', 4201)])
  const cpB1 = makeCheckpoint('b1', 3100)
  await store.commitCheckpoint({ session: { ...sessionA, updatedAt: 4100 }, checkpoint: cpA1 })
  await store.commitCheckpoint({ session: { ...sessionB, updatedAt: 3100 }, checkpoint: cpB1 })
  await store.commitCheckpoint({ session: { ...sessionA, updatedAt: 4200 }, checkpoint: cpA2 })

  const fresh = createStore({ dir, io: noSleepIo() })
  const boot = await fresh.boot()
  assert.equal(boot.active, true)
  assert.equal(boot.sessions.length, 2)
  assert.equal(boot.sessions[0].id, 's-a')
  assert.equal(boot.sessions[1].id, 's-b')
  assert.equal(boot.sessions[0].key, keyFor('s-a', rootA))
  assert.equal(boot.sessions[0].label, sessionA.label)
  assert.equal(boot.sessions[0].root, rootA)
  assert.equal(boot.sessions[0].startedAt, sessionA.startedAt)
  assert.equal(boot.sessions[0].updatedAt, 4200)
  assert.equal(boot.sessions[0].checkpointCount, 2)
  assert.deepEqual(boot.sessions[0].checkpoints, [expectedSummaryPlus(cpA2), expectedSummaryPlus(cpA1)])
  assert.deepEqual(boot.sessions[1].checkpoints, [expectedSummaryPlus(cpB1)])

  const keyA = keyFor('s-a', rootA)
  const fullA1 = await fresh.readCheckpoint({ key: keyA, id: 'a1' })
  assert.deepEqual(fullA1, cpA1)
  const fullA2 = await fresh.readCheckpoint({ key: keyA, id: 'a2' })
  assert.deepEqual(fullA2, cpA2)
  assert.equal(fullA2.changes[0].beforeContent, cpA2.changes[0].beforeContent)
  assert.equal(fullA2.changes[0].afterContent, cpA2.changes[0].afterContent)
  assert.equal(fullA2.git.patch, cpA2.git.patch)
  assert.deepEqual(fullA2.git.untracked, cpA2.git.untracked)
})

test('readCheckpoint 对缺失/损坏负载抛出带 code 的错误', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-store-read-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const store = createStore({ dir, io: noSleepIo() })
  const session = makeSession('s1', path.join(dir, 'ws'), 10)
  await store.commitCheckpoint({ session, checkpoint: makeCheckpoint('cp1', 11) })
  const key = keyFor('s1', session.root)

  await assert.rejects(
    store.readCheckpoint({ key, id: 'nope' }),
    error => error.code === 'TM_CHECKPOINT_NOT_FOUND'
  )

  await fs.writeFile(path.join(dir, 'v2', 'sessions', key, 'checkpoints', 'cp1.json.gz'), Buffer.from([1, 2, 3]))
  await assert.rejects(
    store.readCheckpoint({ key, id: 'cp1' }),
    error => error.code === 'TM_CHECKPOINT_CORRUPT'
  )
})

test('保留策略: maxCheckpoints 只删除被逐出的旧负载', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-store-ret-cp-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const store = createStore({ dir, io: noSleepIo() })
  const session = makeSession('s1', path.join(dir, 'ws'), 1)
  const key = keyFor('s1', session.root)
  const checkpointDir = path.join(dir, 'v2', 'sessions', key, 'checkpoints')
  const results = []
  for (let i = 1; i <= 5; i += 1) {
    results.push(await store.commitCheckpoint({
      session: { ...session, updatedAt: i },
      checkpoint: makeCheckpoint(`cp${i}`, i),
      retention: { maxSessions: 20, maxCheckpoints: 3 }
    }))
  }
  assert.deepEqual(results[3].evictedPayloads, ['cp1'])
  assert.deepEqual(results[4].evictedPayloads, ['cp2'])
  assert.equal(await fileExists(path.join(checkpointDir, 'cp1.json.gz')), false)
  assert.equal(await fileExists(path.join(checkpointDir, 'cp2.json.gz')), false)
  for (const id of ['cp3', 'cp4', 'cp5']) {
    assert.equal(await fileExists(path.join(checkpointDir, `${id}.json.gz`)), true)
  }
  const boot = await store.boot()
  assert.equal(boot.active, true)
  assert.deepEqual(boot.sessions[0].checkpoints.map(summary => summary.id), ['cp5', 'cp4', 'cp3'])
})

test('保留策略: maxSessions 逐出最久未更新的整个会话目录', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-store-ret-sess-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const store = createStore({ dir, io: noSleepIo() })
  const sessions = [
    makeSession('s1', path.join(dir, 'ws1'), 100),
    makeSession('s2', path.join(dir, 'ws2'), 200),
    makeSession('s3', path.join(dir, 'ws3'), 300)
  ]
  let last
  for (let i = 0; i < 3; i += 1) {
    last = await store.commitCheckpoint({
      session: sessions[i],
      checkpoint: makeCheckpoint(`cp${i + 1}`, sessions[i].updatedAt),
      retention: { maxSessions: 2, maxCheckpoints: 40 }
    })
  }
  const evictedKey = keyFor('s1', sessions[0].root)
  assert.deepEqual(last.evictedSessions, [evictedKey])
  assert.equal(await fileExists(path.join(dir, 'v2', 'sessions', evictedKey)), false)
  assert.equal(await fileExists(path.join(dir, 'v2', 'sessions', keyFor('s2', sessions[1].root))), true)
  assert.equal(await fileExists(path.join(dir, 'v2', 'sessions', keyFor('s3', sessions[2].root))), true)

  const boot = await store.boot()
  assert.equal(boot.active, true)
  assert.deepEqual(boot.sessions.map(entry => entry.id), ['s3', 's2'])
})

test('migrate 迁移全部 v1 数据, 幂等可断点续跑', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-store-migrate-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const store = createStore({ dir, io: noSleepIo() })

  // v1 不存在: migrate 返回 null 且不写任何东西
  assert.equal(await store.migrate({}), null)
  assert.equal(await fileExists(path.join(dir, 'v2')), false)

  const root1 = path.join(dir, 'ws1')
  const root2 = path.join(dir, 'ws2')
  const cp1 = makeCheckpoint('m1', 101)
  const cp2 = makeCheckpoint('m2', 102)
  const cp3 = makeCheckpoint('m3', 103)
  const v1 = {
    version: 1,
    sessions: [
      { id: 'v1-a', label: '旧任务 A', root: root1, startedAt: 1, updatedAt: 102, checkpoints: [cp2, cp1] },
      { id: 'v1-b', label: '旧任务 B', root: root2, startedAt: 2, updatedAt: 103, checkpoints: [cp3] }
    ]
  }
  const legacyText = JSON.stringify(v1, null, 2)
  await fs.writeFile(path.join(dir, 'sessions.json'), legacyText)

  const seen = []
  const result = await store.migrate({ onSession: session => seen.push(session.id) })
  assert.equal(result.sessionCount, 2)
  assert.equal(result.checkpointCount, 3)
  assert.equal(result.skippedExisting, 0)
  assert.equal(result.bytesRead, Buffer.byteLength(legacyText))
  assert.ok(result.bytesWritten > 0)
  assert.deepEqual(seen, ['v1-b', 'v1-a'])

  const boot1 = await store.boot()
  assert.equal(boot1.active, true)
  assert.deepEqual(boot1.sessions.map(entry => entry.id), ['v1-b', 'v1-a'])
  assert.deepEqual(boot1.sessions[1].checkpoints, [expectedSummaryPlus(cp2), expectedSummaryPlus(cp1)])
  assert.deepEqual(await store.readCheckpoint({ key: keyFor('v1-a', root1), id: 'm1' }), cp1)
  assert.deepEqual(await store.readCheckpoint({ key: keyFor('v1-b', root2), id: 'm3' }), cp3)

  // 再次 migrate: 负载全部跳过, 写入量只剩 manifest+index
  const again = await store.migrate({})
  assert.equal(again.sessionCount, 2)
  assert.equal(again.checkpointCount, 3)
  assert.equal(again.skippedExisting, 3)
  assert.ok(again.bytesWritten < result.bytesWritten)

  // 模拟崩溃: index 丢失 → boot inactive; 重新 migrate 续跑完成
  await fs.unlink(path.join(dir, 'v2', 'index.json'))
  const crashed = await store.boot()
  assert.equal(crashed.active, false)
  assert.ok(crashed.reason)
  const resume = await store.migrate({})
  assert.equal(resume.skippedExisting, 3)
  const boot2 = await store.boot()
  assert.equal(boot2.active, true)
  assert.deepEqual(boot2.sessions.map(entry => entry.id), ['v1-b', 'v1-a'])
  assert.deepEqual(await store.readCheckpoint({ key: keyFor('v1-b', root2), id: 'm3' }), cp3)
})

test('v2 损坏时 boot 安全降级 inactive, migrate 可修复', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-store-corrupt-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const store = createStore({ dir, io: noSleepIo() })
  const session = makeSession('s1', path.join(dir, 'ws'), 50)
  const cp1 = makeCheckpoint('c1', 60)
  const cp2 = makeCheckpoint('c2', 70)
  await store.commitCheckpoint({ session: { ...session, updatedAt: 60 }, checkpoint: cp1 })
  await store.commitCheckpoint({ session: { ...session, updatedAt: 70 }, checkpoint: cp2 })
  const key = keyFor('s1', session.root)
  const manifestPath = path.join(dir, 'v2', 'sessions', key, 'manifest.json')
  const indexPath = path.join(dir, 'v2', 'index.json')

  await fs.writeFile(manifestPath, Buffer.from([0xff, 0x00, 0xab]))
  let boot = await store.boot()
  assert.equal(boot.active, false)
  assert.match(boot.reason, /manifest/)

  await fs.writeFile(indexPath, 'not json at all')
  boot = await store.boot()
  assert.equal(boot.active, false)
  assert.match(boot.reason, /index/)

  // v1 提供同一会话(checkpoint id 相同 → 已有负载被跳过, manifest/index 被重建)
  const v1 = {
    version: 1,
    sessions: [{ id: 's1', label: session.label, root: session.root, startedAt: session.startedAt, updatedAt: 70, checkpoints: [cp2, cp1] }]
  }
  await fs.writeFile(path.join(dir, 'sessions.json'), JSON.stringify(v1))
  const repaired = await store.migrate({})
  assert.equal(repaired.skippedExisting, 2)
  boot = await store.boot()
  assert.equal(boot.active, true)
  assert.equal(boot.sessions.length, 1)
  assert.deepEqual(boot.sessions[0].checkpoints.map(summary => summary.id), ['c2', 'c1'])
})

test('rename 前两次 EPERM 时按上限重试并最终成功', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-store-ephemeral-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const retries = []
  let failures = 0
  const realRename = fs.rename
  const io = noSleepIo({
    onRetry: info => retries.push(info),
    rename: async (src, dest) => {
      if (dest.includes(`${path.sep}checkpoints${path.sep}`) && failures < 2) {
        failures += 1
        const error = new Error('EPERM: injected')
        error.code = 'EPERM'
        throw error
      }
      return realRename(src, dest)
    }
  })
  const store = createStore({ dir, io })
  const session = makeSession('s1', path.join(dir, 'ws'), 10)
  const checkpoint = makeCheckpoint('cp1', 11)
  const result = await store.commitCheckpoint({ session, checkpoint })
  assert.ok(result.bytesWritten > 0)

  assert.equal(retries.length, 2)
  assert.deepEqual(retries.map(info => info.attempt), [1, 2])
  assert.ok(retries.every(info => info.dest.includes('checkpoints')))

  const key = keyFor('s1', session.root)
  const files = await fs.readdir(path.join(dir, 'v2', 'sessions', key, 'checkpoints'))
  assert.deepEqual(files, ['cp1.json.gz'])

  const boot = await createStore({ dir, io: noSleepIo() }).boot()
  assert.equal(boot.active, true)
  assert.equal(boot.sessions[0].checkpoints[0].id, 'cp1')
  assert.deepEqual(await store.readCheckpoint({ key, id: 'cp1' }), checkpoint)
})

test('rename 持续 EPERM 时提交失败且不留悬空引用', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-store-persistent-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const seed = createStore({ dir, io: noSleepIo() })
  const session = makeSession('s1', path.join(dir, 'ws'), 10)
  await seed.commitCheckpoint({ session, checkpoint: makeCheckpoint('cp1', 11) })
  const key = keyFor('s1', session.root)
  const checkpointDir = path.join(dir, 'v2', 'sessions', key, 'checkpoints')

  const io = noSleepIo({
    rename: async () => {
      const error = new Error('EPERM: injected always')
      error.code = 'EPERM'
      throw error
    }
  })
  const store = createStore({ dir, io })
  let error = null
  await store
    .commitCheckpoint({ session: { ...session, updatedAt: 20 }, checkpoint: makeCheckpoint('cp2', 21) })
    .catch(err => {
      error = err
    })
  assert.ok(error)
  assert.equal(error.code, 'TM_PUBLISH_FAILED')
  assert.equal(error.attempts, 5)

  // 无遗留 tmp, 且 manifest/index 从未发布 cp2
  assert.deepEqual(await fs.readdir(checkpointDir), ['cp1.json.gz'])
  const boot = await createStore({ dir, io: noSleepIo() }).boot()
  assert.equal(boot.active, true)
  assert.deepEqual(boot.sessions[0].checkpoints.map(summary => summary.id), ['cp1'])
})

test('migrate/commit/boot 不回写 v1, 也不清理 v1 的临时文件', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-store-legacy-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const legacyPath = path.join(dir, 'sessions.json')
  const v1 = {
    version: 1,
    sessions: [{ id: 'old', label: '旧', root: path.join(dir, 'old'), startedAt: 1, updatedAt: 5, checkpoints: [] }]
  }
  const legacyText = JSON.stringify(v1)
  await fs.writeFile(legacyPath, legacyText)
  const strandedTmpPath = path.join(dir, 'sessions.json.tmp')
  await fs.writeFile(strandedTmpPath, 'stranded-tmp')
  const legacyStat = await fs.stat(legacyPath)
  const tmpStat = await fs.stat(strandedTmpPath)

  const store = createStore({ dir, io: noSleepIo() })
  await store.migrate({})
  await store.commitCheckpoint({
    session: makeSession('new', path.join(dir, 'new'), 100),
    checkpoint: makeCheckpoint('c1', 101)
  })
  await store.boot()

  const afterStat = await fs.stat(legacyPath)
  assert.equal(afterStat.mtimeMs, legacyStat.mtimeMs)
  assert.equal(afterStat.size, legacyStat.size)
  assert.equal(await fs.readFile(legacyPath, 'utf8'), legacyText)
  const tmpAfter = await fs.stat(strandedTmpPath)
  assert.equal(tmpAfter.mtimeMs, tmpStat.mtimeMs)
  assert.equal(await fs.readFile(strandedTmpPath, 'utf8'), 'stranded-tmp')
})

test('upsertSession 只写元数据并保留已有检查点摘要', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-store-upsert-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const store = createStore({ dir, io: noSleepIo() })
  const session = makeSession('s1', path.join(dir, 'ws'), 50)
  const cp1 = makeCheckpoint('cp1', 60)
  await store.commitCheckpoint({ session: { ...session, updatedAt: 60 }, checkpoint: cp1 })

  const result = await store.upsertSession({ session: { ...session, label: '改名后', updatedAt: 70 } })
  assert.ok(result.bytesWritten > 0)

  const boot = await store.boot()
  assert.equal(boot.active, true)
  assert.equal(boot.sessions.length, 1)
  assert.equal(boot.sessions[0].label, '改名后')
  assert.equal(boot.sessions[0].updatedAt, 70)
  assert.equal(boot.sessions[0].checkpointCount, 1)
  assert.deepEqual(boot.sessions[0].checkpoints, [expectedSummaryPlus(cp1)])

  const fresh = createStore({ dir, io: noSleepIo() })
  assert.deepEqual(await fresh.readCheckpoint({ key: keyFor('s1', session.root), id: 'cp1' }), cp1)
})

// ---- #43 R1/R2/R3 契约 ----

test('R1 契约: 清单检查点条目内容自由, 不含 diff / before-after / patch / base64', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-store-r1-slim-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const store = createStore({ dir, io: noSleepIo() })
  const session = makeSession('s1', path.join(dir, 'ws'), 1000)
  const big = 'x'.repeat(4096)
  // 内容直接写进变更条目: 过去正是它被 artifactEntry 带进清单
  const change = {
    ...makeChange('a1', 1001),
    diff: [{ type: 'add', text: big }],
    beforeContent: `BEFORE-${big}`,
    afterContent: `AFTER-${big}`
  }
  const checkpoint = makeCheckpoint('cp1', 1001, [change])
  const artifact = { ...makeArtifactEntry('a1', 'src/a1.js', 1001), diff: [{ type: 'add', text: big }] }
  const result = await store.commitCheckpoint({
    session,
    checkpoint,
    retention: { maxSessions: 20, maxCheckpoints: 40 },
    latestArtifacts: [artifact]
  })

  const key = keyFor('s1', session.root)
  const manifestPath = path.join(dir, 'v2', 'sessions', key, 'manifest.json')
  const indexPath = path.join(dir, 'v2', 'index.json')
  const manifestText = await fs.readFile(manifestPath, 'utf8')
  const manifest = JSON.parse(manifestText)
  const indexText = await fs.readFile(indexPath, 'utf8')

  // 1) 清单物理上不含任何内容片段
  for (const marker of ['BEFORE-', 'AFTER-', big, Buffer.from('patch:cp1').toString('base64'), 'src/cp1-new.js']) {
    assert.equal(manifestText.includes(marker), false, `清单里出现了内容片段: ${marker.slice(0, 24)}`)
  }
  assert.equal(indexText.includes(big), false, '索引里出现了内容片段')

  // 2) 字段级守卫: 任何内容型字段名或长字符串都视为越界
  assert.deepEqual(manifest.checkpoints.map(entry => entry.id), ['cp1'])
  assertContentFree(manifest.checkpoints, 'manifest.checkpoints')
  assertContentFree(JSON.parse(indexText), 'index')

  // 3) 清单条目恰好等于瘦身摘要(v1 形状, 无 artifacts/diff)
  assert.deepEqual(manifest.checkpoints, [expectedSummaryPlus(checkpoint)])
  assert.equal(Object.hasOwn(manifest.checkpoints[0], 'artifacts'), false)

  // 4) 内容没有丢: 完整负载在不可变 payload, 产物在独立侧车
  assert.deepEqual(await store.readCheckpoint({ key, id: 'cp1' }), checkpoint)
  const latest = await store.readLatest({ key })
  assert.equal(latest.state, 'loaded')
  assert.deepEqual(latest.artifacts, [artifact])
  assert.equal(latest.artifacts[0].diff[0].text, big)

  // 5) 清单只保存侧车的 reference + version + 计数/字节
  const meta = manifest.latestArtifacts
  assert.equal(meta.version, 1)
  assert.equal(meta.path, 'latest.json.gz')
  assert.equal(meta.count, 1)
  assert.equal(meta.bytes, Buffer.byteLength(JSON.stringify([artifact]), 'utf8'))
  assert.equal(result.latestArtifactsBytes, meta.bytes)
  const sidecar = await fs.readFile(path.join(dir, 'v2', 'sessions', key, 'latest.json.gz'))
  assert.ok(sidecar.length > 0)
  assert.equal(meta.bytes > sidecar.length, true, 'bytes 计量的是序列化字节, 不是 gzip 文件大小')
})

test('R2 契约: boot 只读 index + 瘦身清单, 不加载任何 latestArtifacts', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-store-r2-boot-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const root = path.join(dir, 'ws')
  const session = makeSession('s1', root, 1000)
  const store = createStore({ dir, io: noSleepIo() })
  await store.commitCheckpoint({
    session,
    checkpoint: makeCheckpoint('cp1', 1001),
    latestArtifacts: [makeArtifactEntry('a1', 'src/a1.js', 1001)]
  })
  const baseline = await createStore({ dir, io: noSleepIo() }).boot()
  const key = keyFor('s1', root)
  const sidecarSmall = (await fs.stat(path.join(dir, 'v2', 'sessions', key, 'latest.json.gz'))).size

  // 把侧车放大若干个数量级(60 条各 64 KiB 的 diff 文本)
  const huge = 'y'.repeat(64 * 1024)
  const fat = Array.from({ length: 60 }, (_, index) => ({
    ...makeArtifactEntry(`h${index}`, `src/h${index}.js`, 2000 + index),
    diff: [{ type: 'add', text: huge }]
  }))
  await store.commitCheckpoint({
    session: { ...session, updatedAt: 2100 },
    checkpoint: makeCheckpoint('cp2', 2100),
    latestArtifacts: fat
  })
  const sidecarBig = (await fs.stat(path.join(dir, 'v2', 'sessions', key, 'latest.json.gz'))).size
  const after = await createStore({ dir, io: noSleepIo() }).boot()

  assert.equal(baseline.active, true)
  assert.equal(after.active, true)
  assert.ok(sidecarBig > sidecarSmall * 20, `侧车应显著变大: ${sidecarSmall} → ${sidecarBig}`)
  // 关键断言: 全局 boot 的读盘量不随侧车体积增长(增长只来自清单多了一条瘦身摘要 + 元数据)
  assert.ok(
    after.bytesRead - baseline.bytesRead < 1024,
    `boot 读盘量不得随产物侧车增长: ${baseline.bytesRead} → ${after.bytesRead}`
  )
  assert.ok(after.bytesRead < sidecarBig / 10, `boot 读盘量(${after.bytesRead})应远小于侧车体积(${sidecarBig})`)

  // boot 只给出引用元数据(计数/字节), 不含条目本身
  const meta = after.sessions[0].latestArtifacts
  assert.equal(meta.count, 60)
  assert.equal(meta.version, 1)
  assert.equal(Object.hasOwn(meta, 'artifacts'), false)
  assert.equal(JSON.stringify(after.sessions).includes(huge), false, 'boot 结果里不得出现产物内容')

  // 只有显式读取才拿到内容
  const latest = await store.readLatest({ key })
  assert.equal(latest.artifacts.length, 60)
  assert.equal(latest.bytes, Buffer.byteLength(JSON.stringify(fat), 'utf8'))
  assert.ok(latest.duration >= 0)
})

test('R2 契约: readLatest 对缺失/损坏侧车安全降级为 missing', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-store-r2-missing-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const store = createStore({ dir, io: noSleepIo() })
  const session = makeSession('s1', path.join(dir, 'ws'), 1000)
  await store.commitCheckpoint({ session, checkpoint: makeCheckpoint('cp1', 1001) })
  const key = keyFor('s1', session.root)

  // 从未写过侧车
  const missing = await store.readLatest({ key })
  assert.equal(missing.state, 'missing')
  assert.deepEqual(missing.artifacts, [])
  assert.equal(missing.bytes, 0)

  // 损坏的侧车同样降级, 不抛
  await fs.writeFile(path.join(dir, 'v2', 'sessions', key, 'latest.json.gz'), Buffer.from([0xff, 0x00]))
  const corrupt = await store.readLatest({ key })
  assert.equal(corrupt.state, 'missing')
  assert.deepEqual(corrupt.artifacts, [])

  // boot 不受影响(仍 active), 只是引用元数据为空
  const boot = await store.boot()
  assert.equal(boot.active, true)
  assert.equal(boot.sessions[0].latestArtifacts, null)
})

test('R2 契约: 迁移生成瘦身清单 + 独立侧车, 派生语义与 v1 一致', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-store-r2-migrate-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const root1 = path.join(dir, 'ws1')
  const root2 = path.join(dir, 'ws2')
  const big = 'z'.repeat(2048)
  const cpOld = makeCheckpoint('m1', 101, [{ ...makeChange('m1', 101), diff: [{ type: 'add', text: big }] }])
  // m2 更旧地改了同一路径 + 改了一个新路径, 用来锁 latest-per-path 语义
  const cpSame = makeCheckpoint('m2', 102, [
    { ...makeChange('m1', 102), diff: [{ type: 'add', text: `${big}-newer` }] },
    makeChange('m2b', 103)
  ])
  const cpOther = makeCheckpoint('m3', 103)
  const v1 = {
    version: 1,
    sessions: [
      { id: 'v1-a', label: '旧任务 A', root: root1, startedAt: 1, updatedAt: 102, checkpoints: [cpSame, cpOld] },
      { id: 'v1-b', label: '旧任务 B', root: root2, startedAt: 2, updatedAt: 103, checkpoints: [cpOther] }
    ]
  }
  await fs.writeFile(path.join(dir, 'sessions.json'), JSON.stringify(v1))

  const store = createStore({ dir, io: noSleepIo() })
  const result = await store.migrate({})
  assert.equal(result.sessionCount, 2)
  const keyA = keyFor('v1-a', root1)

  // 清单瘦身 + 内容自由
  const manifest = JSON.parse(await fs.readFile(path.join(dir, 'v2', 'sessions', keyA, 'manifest.json'), 'utf8'))
  assert.deepEqual(manifest.checkpoints, [expectedSummaryPlus(cpSame), expectedSummaryPlus(cpOld)])
  assertContentFree(manifest.checkpoints, 'manifest.checkpoints')
  // 两条变更路径: src/m1.js(新旧各一次, 取新) + src/m2b.js
  assert.equal(manifest.latestArtifacts.count, 2)
  assert.equal(manifest.latestArtifacts.path, 'latest.json.gz')

  // 侧车 = 与 v1 getArtifactChanges 等价的 latest-per-path 集
  const latest = await store.readLatest({ key: keyA })
  const expected = deriveLatestArtifacts([
    { id: cpSame.id, artifacts: cpSame.changes },
    { id: cpOld.id, artifacts: cpOld.changes }
  ])
  assert.deepEqual(latest.artifacts, expected.artifacts)
  assert.equal(latest.artifacts.length, 2)
  const byPath = new Map(latest.artifacts.map(entry => [entry.path, entry]))
  assert.equal(byPath.get('src/m1.js').timestamp, 102, '同路径应取更新的那一条')
  assert.equal(byPath.get('src/m1.js').diff[0].text, `${big}-newer`)
  assert.equal(Object.hasOwn(byPath.get('src/m1.js'), 'beforeContent'), false)
  for (const entry of latest.artifacts) assert.equal(entry.checkpointId !== undefined, true)

  // 另一个会话也有自己的侧车(每会话独立)
  assert.equal((await store.readLatest({ key: keyFor('v1-b', root2) })).artifacts.length, 1)

  // 重启后 boot 只给引用
  const boot = await createStore({ dir, io: noSleepIo() }).boot()
  assert.equal(boot.active, true)
  assert.equal(boot.sessions[1].latestArtifacts.count, 2)
  assert.equal(JSON.stringify(boot.sessions).includes(big), false)

  // 断点续跑: 再迁移一次不改变派生结果, 且不再重写负载
  const again = await store.migrate({})
  assert.equal(again.skippedExisting, 3)
  assert.deepEqual((await store.readLatest({ key: keyA })).artifacts, expected.artifacts)
})

test('R2 契约: 会话被逐出时其派生产物侧车一并删除', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-store-r2-evict-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const store = createStore({ dir, io: noSleepIo() })
  const sessions = [
    makeSession('s1', path.join(dir, 'ws1'), 100),
    makeSession('s2', path.join(dir, 'ws2'), 200),
    makeSession('s3', path.join(dir, 'ws3'), 300)
  ]
  for (let i = 0; i < 3; i += 1) {
    await store.commitCheckpoint({
      session: sessions[i],
      checkpoint: makeCheckpoint(`cp${i}`, sessions[i].updatedAt),
      retention: { maxSessions: 2, maxCheckpoints: 40 },
      latestArtifacts: [makeArtifactEntry(`a${i}`, `src/a${i}.js`, sessions[i].updatedAt)]
    })
  }
  const evictedKey = keyFor('s1', sessions[0].root)
  for (const target of ['latest.json.gz', 'manifest.json']) {
    assert.equal(await fileExists(path.join(dir, 'v2', 'sessions', evictedKey, target)), false, `${target} 应随会话目录一起删除`)
  }
  // 存活会话的侧车不受影响
  const survivorKey = keyFor('s2', sessions[1].root)
  assert.equal(await fileExists(path.join(dir, 'v2', 'sessions', survivorKey, 'latest.json.gz')), true)
  assert.equal((await store.readLatest({ key: survivorKey })).artifacts.length, 1)
})

test('R2 契约: 增量提交只写当前会话的四个文件, 不触碰其它会话', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-store-r2-incremental-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const written = []
  const io = noSleepIo({
    writeFile: async (target, data) => {
      written.push(target)
      return fs.writeFile(target, data)
    }
  })
  const store = createStore({ dir, io })
  const sessionA = makeSession('s-a', path.join(dir, 'ws-a'), 1000)
  const sessionB = makeSession('s-b', path.join(dir, 'ws-b'), 900)
  await store.commitCheckpoint({
    session: sessionB,
    checkpoint: makeCheckpoint('b1', 901),
    latestArtifacts: [makeArtifactEntry('b1', 'src/b.js', 901)]
  })
  const keyA = keyFor('s-a', sessionA.root)
  const keyB = keyFor('s-b', sessionB.root)
  const bFiles = [
    path.join(dir, 'v2', 'sessions', keyB, 'manifest.json'),
    path.join(dir, 'v2', 'sessions', keyB, 'latest.json.gz'),
    path.join(dir, 'v2', 'sessions', keyB, 'checkpoints', 'b1.json.gz')
  ]
  const before = new Map()
  for (const file of bFiles) {
    const stat = await fs.stat(file)
    before.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino })
  }

  const writtenBefore = written.length
  const bytesByCommit = []
  for (let i = 1; i <= 6; i += 1) {
    const result = await store.commitCheckpoint({
      session: { ...sessionA, updatedAt: 1000 + i },
      checkpoint: makeCheckpoint(`a${i}`, 1000 + i),
      latestArtifacts: [
        makeArtifactEntry(`a${i}`, `src/a${i}.js`, 1000 + i),
        ...Array.from({ length: 40 }, (_, index) => makeArtifactEntry(`a${i}-${index}`, `src/shared${index}.js`, 1000 + i - index))
      ]
    })
    bytesByCommit.push(result.bytesWritten)
  }

  // 每次提交的写入集合 = 自己会话的 payload + 侧车 + 清单 + 全局索引
  const finals = [...new Set(written.slice(writtenBefore).map(target => target.replace(/\.tmp-\d+-\d+$/, '')))]
  for (const target of finals) {
    assert.ok(
      target.startsWith(path.join(dir, 'v2', 'sessions', keyA)) || target === path.join(dir, 'v2', 'index.json'),
      `提交不得写其它会话的文件: ${target}`
    )
  }
  // 侧车是每会话独立文件, 参与每次提交(成本 = 当前会话派生集)
  assert.ok(finals.includes(path.join(dir, 'v2', 'sessions', keyA, 'latest.json.gz')))

  // 后 5 次提交的写入量与第一次同一量级(不随历史/侧车重复膨胀)
  const worst = Math.max(...bytesByCommit.slice(1))
  assert.ok(worst < bytesByCommit[0] * 4, `增量提交写入量应稳定: ${bytesByCommit.join(',')}`)

  // 另一会话的既有文件一个都没被动过
  for (const file of bFiles) {
    const stat = await fs.stat(file)
    assert.deepEqual(
      { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino },
      before.get(file),
      `${file} 不应被其它会话的提交触碰`
    )
  }
})

test('R3 契约: latestArtifacts 有显式字节预算, 超预算时整条舍弃而非截断', async t => {
  t.after(() => {})
  // 预算本身是显式常量且有限(不是"100 条所以安全"的推断)
  assert.equal(MAX_LATEST_ARTIFACTS_BYTES, 4 * 1024 * 1024)
  assert.equal(MAX_LATEST_ARTIFACTS, 100)

  const entry = index => ({
    ...makeArtifactEntry(`e${index}`, `src/e${index}.js`, 1000 - index),
    diff: [{ type: 'add', text: 'd'.repeat(1024) }]
  })
  const candidates = Array.from({ length: 10 }, (_, index) => entry(index))
  // 派生后的条目形状(会补 checkpointId), 预算按它的真实序列化尺寸计算
  const full = deriveLatestArtifacts(
    [{ id: 'cp1', artifacts: candidates }],
    { maxBytes: Number.MAX_SAFE_INTEGER }
  ).artifacts
  assert.equal(full.length, 10)
  const oneSize = Buffer.byteLength(JSON.stringify(full[0]), 'utf8')

  // 预算恰好只装得下 3 条: 3*size + 2 个分隔符 + 2 个括号
  const budget = oneSize * 3 + 4
  const trimmed = deriveLatestArtifacts([{ id: 'cp1', artifacts: candidates }], { maxBytes: budget })
  assert.equal(trimmed.artifacts.length, 3)
  assert.equal(trimmed.dropped, 7)
  assert.equal(trimmed.droppedByBytes, 7)
  assert.equal(trimmed.droppedByCount, 0)
  assert.equal(trimmed.candidates, 10)
  assert.equal(trimmed.oversized, false)
  assert.ok(trimmed.bytes <= budget, `bytes=${trimmed.bytes} 应 ≤ 预算 ${budget}`)
  assert.equal(trimmed.bytes, Buffer.byteLength(JSON.stringify(trimmed.artifacts), 'utf8'))
  // 保留的条目逐条完整, 绝不截断 diff 内容
  assert.deepEqual(trimmed.artifacts, full.slice(0, 3))
  assert.equal(trimmed.artifacts[0].diff[0].text.length, 1024)

  // 条目数上限仍然生效(100), 且"哪一道上限舍弃了多少"必须可分辨
  const many = Array.from({ length: 130 }, (_, index) => entry(index))
  const byCount = deriveLatestArtifacts([{ id: 'cp1', artifacts: many }])
  assert.equal(byCount.artifacts.length, MAX_LATEST_ARTIFACTS)
  assert.equal(byCount.candidates, 130)
  assert.equal(byCount.droppedByCount, 30)
  assert.equal(byCount.droppedByBytes, 0)
  assert.equal(byCount.dropped, 30)

  // 单条就超预算: 至少保留最新一条并如实标记 oversized(而不是返回空产物)
  const oversized = deriveLatestArtifacts([{ id: 'cp1', artifacts: candidates }], { maxBytes: 16 })
  assert.equal(oversized.artifacts.length, 1)
  assert.equal(oversized.oversized, true)
  assert.deepEqual(oversized.artifacts[0], full[0])

  // 默认预算下 100 条大对象也收敛到预算内
  const defaulted = deriveLatestArtifacts([{ id: 'cp1', artifacts: many }])
  assert.ok(defaulted.bytes <= MAX_LATEST_ARTIFACTS_BYTES)

  // 排序/去重语义: 新检查点优先, 同路径取首次出现, 结果按时间倒序
  const merged = deriveLatestArtifacts([
    { id: 'new', artifacts: [{ ...makeArtifactEntry('x', 'src/same.js', 5000) }] },
    { id: 'old', artifacts: [{ ...makeArtifactEntry('y', 'src/same.js', 1000) }, makeArtifactEntry('z', 'src/other.js', 3000)] }
  ])
  assert.deepEqual(merged.artifacts.map(item => item.id), ['artifact-x', 'artifact-z'])
  assert.equal(merged.artifacts[0].checkpointId, 'new')
  assert.equal(merged.artifacts[1].checkpointId, 'old')
  // 临时/过程文件不进入产物集
  const filtered = deriveLatestArtifacts([
    { id: 'cp1', artifacts: [makeArtifactEntry('t', 'tmp/scratch.js', 1000), makeArtifactEntry('k', 'src/keep.js', 900)] }
  ])
  assert.deepEqual(filtered.artifacts.map(item => item.path), ['src/keep.js'])
})
