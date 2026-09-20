'use strict'

// "本轮产物"(latest-per-path artifact 集)的共享派生策略。
//
// 为什么单独成模块: 重启前的侧车由 worker 内的 store 在提交/迁移时派生, 重启后的
// 合并由主线程派生。若两边各写一份合并规则, 产物集会在"重启/迁移前后"漂移 ——
// 这正是 v1 getArtifactChanges 语义要求锁死的东西, 所以合并、排序、裁剪只有这一份实现。

const MAX_LATEST_ARTIFACTS = 100

// 显式字节预算。计量对象是序列化 JSON 的 UTF-8 字节数 —— 不是 gzip 后的文件大小:
// 后者只反映磁盘占用, 不能代表内存/跨线程传输成本。
//
// 为什么必须有独立字节上界: MAX_LATEST_ARTIFACTS=100 只是条目数上限。单条 artifact 的
// diff 文本上界由既有 MAX_ARTIFACT_CONTENT_BYTES(512 KiB) × 前后两份内容决定, 而 diff
// 是"每行一个对象"的数组, 行数多时 JSON 结构开销远大于文本本身(极端情况下单条可达
// MB 级), 因此 100 条的上界仍在百 MB 量级 —— 与历史长度无关, 但足够把 warm boot 打回
// 原形。取 4 MiB: 覆盖真实会话的常见规模(见 time-machine-store 测试的实测字节数),
// 同时把主线程接收 active session 回填的那一次 JSON.parse + 传输压在几十毫秒内。
const MAX_LATEST_ARTIFACTS_BYTES = 4 * 1024 * 1024

const TRANSIENT_DIR_PREFIXES = ['tmp-', 'temp-', 'tmp_', 'temp_']
const TRANSIENT_FILE_SUFFIXES = ['.tmp', '.draft.md', '.draft.json', '.draft.html']
const TRANSIENT_DIR_NAMES = new Set(['tmp'])

// v1 语义: 临时/过程文件不进入产物列表(Checkpoint 自身在记账时已过滤, 这里是对
// 迁移进来的 v1 旧数据的兜底过滤)。
function isTransientPath(value) {
  const segments = String(value || '').replace(/\\\\/g, '/').split('/')
  return segments.some(segment => {
    const lower = segment.toLowerCase()
    if (TRANSIENT_DIR_NAMES.has(lower)) return true
    if (TRANSIENT_DIR_PREFIXES.some(prefix => lower.startsWith(prefix))) return true
    if (TRANSIENT_FILE_SUFFIXES.some(suffix => lower.endsWith(suffix))) return true
    if (lower.endsWith('~')) return true
    return false
  })
}

function artifactBytes(artifact) {
  return Buffer.byteLength(JSON.stringify(artifact), 'utf8')
}

// 合并 + 裁剪。summaries 必须按"检查点由新到旧"排列(与 v1 getArtifactChanges 的扫描同序),
// 每项形如 { id, artifacts } —— artifacts 为带 diff 的完整变更条目(允许含 before/after,
// 输出前统一剥离)。
//
// 语义要点(必须与 v1 一致):
// - 每个路径取"首次出现"即最新的那一条; 更旧的同路径条目丢弃;
// - 时间倒序; 条目数 ≤ limit;
// - 只有真正带 artifacts 的摘要参与派生。瘦身后的清单条目只有 files[](无 diff、无 size),
//   若拿它兜底, 会以"更新"的身份抢占同一路径, 反而把侧车里带着 diff 的真实条目挤掉 ——
//   所以这里不做 files[] 兜底。
function deriveLatestArtifacts(summaries, {
  limit = MAX_LATEST_ARTIFACTS,
  maxBytes = MAX_LATEST_ARTIFACTS_BYTES
} = {}) {
  const byPath = new Map()
  for (const summary of Array.isArray(summaries) ? summaries : []) {
    if (!summary) continue
    const artifacts = Array.isArray(summary.artifacts) ? summary.artifacts : null
    if (!artifacts || !artifacts.length) continue
    for (const change of artifacts) {
      if (!change || isTransientPath(change.path)) continue
      if (byPath.has(change.path)) continue
      // checkpointId: 产物条目的来源检查点。保留策略逐出旧检查点后, 主线程据此把
      // 不再被任何存活检查点引用的产物一并剔除(与 v1 全量扫描的口径一致)。
      byPath.set(change.path, { ...change, checkpointId: change.checkpointId || summary.id })
    }
  }
  const sorted = [...byPath.values()]
    .sort((left, right) => right.timestamp - left.timestamp)
    .map(({ beforeContent, afterContent, ...artifact }) => artifact)
  return trimToBudget(sorted, maxBytes, limit)
}

// 双重上限: 先按条目数(limit), 再按字节预算 —— 两个上限各自舍弃了多少都必须可观测。
// 以"整条 artifact"为单位裁剪, 永不截断单条 diff 的内容。
// 至少保留最新一条: 单条自身尺寸有既有上界(见文件头), 且"有变更却显示空产物"是更差的
// 产品行为。预算不足被舍弃的条目数由调用方记入 tm-* 画像, 不静默。
function trimToBudget(sorted, maxBytes, limit) {
  const byCount = sorted.slice(0, limit)
  const kept = []
  let bytes = 0
  for (const artifact of byCount) {
    // JSON.stringify(数组) = '[' + 各条以 ',' 连接 + ']', 故可增量精确累加
    const size = artifactBytes(artifact)
    const nextBytes = kept.length === 0 ? size + 2 : bytes + size + 1
    if (kept.length > 0 && nextBytes > maxBytes) break
    kept.push(artifact)
    bytes = nextBytes
  }
  const serialized = Buffer.byteLength(JSON.stringify(kept), 'utf8')
  return {
    artifacts: kept,
    bytes: serialized,
    candidates: sorted.length,
    droppedByCount: sorted.length - byCount.length,
    droppedByBytes: byCount.length - kept.length,
    dropped: sorted.length - kept.length,
    // 单条就超预算: 在不截断 diff 的前提下无法再降, 如实标记以便验证方看到
    oversized: kept.length === 1 && serialized > maxBytes
  }
}

module.exports = {
  MAX_LATEST_ARTIFACTS,
  MAX_LATEST_ARTIFACTS_BYTES,
  isTransientPath,
  deriveLatestArtifacts
}
