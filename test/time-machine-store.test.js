import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import test from 'node:test'

const require = createRequire(import.meta.url)
const { createStore } = require('../src/viewer/time-machine-store.cjs')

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
