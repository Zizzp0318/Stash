<script setup lang="ts">
/**
 * 重复与相似图片弹窗。
 *
 * 左侧：重复组列表（字节相同 / 近似重复，点选切换）；右侧：双图对比 + 逐张「保留 / 删除」+
 * 「都保留 / 都删除 / 移入回收站」。删除一律走回收站（`asset.trash`），撤销走 `asset.restore`。
 *
 * 样式全部 scoped + `sm-` 前缀，令牌沿用 main.css；弹窗层级 150（高于通用 modal-mask 的 130）。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useSimilarStore, type SimilarResult } from '../stores/similar'
import SimilarCompare from './SimilarCompare.vue'
import { useAssetStore } from '../stores/assets'
import { fmtSize } from '../utils/format'
import type { StashSimilarGroup, StashSimilarItem } from '../env'

type Filter = 'all' | 'exact' | 'near'
type Mark = 'keep' | 'del' | undefined
type DoneView =
  | { kind: 'error'; text: string }
  | { kind: 'empty' }
  | { kind: 'emptyFiltered' }
  | { kind: 'pick' }
  | { kind: 'allDone' }

const similar = useSimilarStore()
const assets = useAssetStore()

const filter = ref<Filter>('all')
const activeId = ref<string | null>(null)
/** 当前组里每张卡片的临时选择（key = member id，未提交） */
const acts = ref<Record<number, Mark>>({})
const confirmAll = ref(false)
const busyId = ref<string | null>(null)
const toast = ref<{ text: string; groupId: string | null } | null>(null)
const broken = ref<Record<number, boolean>>({})
const detailReady = ref<Record<number, boolean>>({})
const thumbTick = ref(0)
/** 补生成后拿到的真实 content_hash（旧库里可能为空/格式不合法，不能直接用 m.hash 拼 URL） */
const hashFix = ref<Record<number, string>>({})
/** 已经自动补生成过一次的素材（避免 404 → ensure → 404 死循环） */
const retried = new Set<number>()
/** 已经发起过 detail 缩略图生成的素材（避免重复 ensure） */
const ensured = new Set<number>()
let toastTimer: number | null = null

/* ==================== 大图对比层 ==================== */
const compareOpen = ref(false)
const compareA = ref(0)
const compareB = ref(0)

const ICON_TRASH =
  '<svg viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M2.4 3.8h9.2M5.4 3.8V2.6h3.2v1.2M3.6 3.8l.5 7.1h5.8l.5-7.1" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/><path d="M5.7 6v3.2M8.3 6v3.2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>'

/* ==================== 派生状态 ==================== */
const busy = computed(
  () =>
    similar.scanning ||
    (similar.open && !similar.scanned && !similar.workerBlocked && !similar.installing)
)
const showInstall = computed(
  () => similar.mode === 'cnn' && (similar.workerBlocked || similar.installing)
)
const installPercent = computed(() => {
  const p = similar.workerProgress
  if (!p) return 0
  if (p.phase === 'verify' || p.phase === 'extract') return 100
  return Math.max(0, Math.min(100, p.percent ?? 0))
})
const installText = computed(() => {
  const p = similar.workerProgress
  if (!p) return ''
  if (p.phase === 'download') {
    const rec = (p.received ?? 0) / 1048576
    const mb = p.total
      ? `（${rec > 0.1 ? rec.toFixed(1) + ' MB / ' : ''}${(p.total / 1048576).toFixed(0)} MB）`
      : ''
    return `正在下载 AI 检测组件${p.percent != null ? ' ' + p.percent + '%' : ''}${mb}`
  }
  if (p.phase === 'verify') return '正在校验组件完整性…'
  if (p.phase === 'extract') return '正在解压组件…'
  if (p.phase === 'done') return '安装完成'
  return p.error ?? '安装失败'
})
const allGroups = computed(() => similar.groups)
const visible = computed(() =>
  allGroups.value.filter((g) => filter.value === 'all' || g.kind === filter.value)
)
const counts = computed(() => {
  const all = allGroups.value
  const exact = all.filter((g) => g.kind === 'exact').length
  return { all: all.length, exact, near: all.length - exact }
})
const filters = computed(() => [
  { key: 'all' as Filter, label: '全部', count: counts.value.all },
  { key: 'exact' as Filter, label: '字节相同', count: counts.value.exact },
  { key: 'near' as Filter, label: similar.mode === 'cnn' ? 'AI 相似' : similar.mode === 'struct' ? '结构相似' : '近似重复', count: counts.value.near }
])
const stats = computed(() => {
  const all = allGroups.value
  let done = 0
  let ignored = 0
  let delCount = 0
  let freed = 0
  let potential = 0
  for (const g of all) {
    const r = similar.results[g.id]
    if (r) {
      done++
      delCount += r.del.length
      freed += r.freed
      continue
    }
    if (similar.isIgnored(g)) {
      ignored++
      continue
    }
    potential += g.reclaim
  }
  return {
    total: all.length,
    done,
    ignored,
    resolved: done + ignored,
    delCount,
    freed,
    potential
  }
})

const subText = computed(() => {
  if (busy.value) return `正在检测「${similar.scopeLabel}」…`
  const { total, done, ignored, resolved, freed, potential } = stats.value
  const parts: string[] = [`${similar.scopeLabel} · 共 ${total} 组`]
  if (resolved === 0) {
    parts.push(`可释放约 ${fmtSize(potential)}`)
  } else if (resolved === total) {
    parts.push('已全部处理')
    if (freed > 0) parts.push(`已释放 ${fmtSize(freed)}`)
    if (ignored > 0) parts.push(`已忽略 ${ignored} 组`)
    if (freed === 0 && ignored === 0) parts.push('全部保留')
  } else {
    parts.push(`已处理 ${done} / ${total}`)
    if (ignored > 0) parts.push(`已忽略 ${ignored} 组`)
    if (freed > 0) parts.push(`已释放 ${fmtSize(freed)}`)
  }
  const mt = similar.meta
  if (resolved < total && mt) {
    if (similar.mode === 'cnn') {
      parts.push(`阈值 余弦 ≥ ${(mt.thresholds.cosine ?? 0.9).toFixed(2)}${similar.colorVeto ? ' · 颜色否决 开' : ''}`)
    } else if (similar.mode === 'struct') {
      parts.push(`阈值 结构差异 ≤ ${(mt.thresholds.structDiff ?? similar.structDiff).toFixed(0)}%`)
    } else {
      parts.push(`阈值 标准（pHash ≤ ${mt.thresholds.p} · dHash ≤ ${mt.thresholds.d}）`)
    }
  }
  if (mt && mt.pending > 0) parts.push(`还有 ${mt.pending} 张未检测`)
  if (mt && mt.oversized > 0) parts.push(`已忽略 ${mt.oversized} 个超大相似组`)
  return parts.join(' · ')
})

const barWidth = computed(() => {
  if (busy.value || stats.value.total === 0) return '0%'
  return ((stats.value.resolved / stats.value.total) * 100).toFixed(1) + '%'
})

const activeIndex = computed(() => visible.value.findIndex((g) => g.id === activeId.value))
const activeGroup = computed<StashSimilarGroup | null>(() => {
  if (activeId.value == null) return null
  return visible.value.find((g) => g.id === activeId.value) ?? null
})
const resultOfActive = computed<SimilarResult | null>(() => {
  const g = activeGroup.value
  return g ? similar.results[g.id] ?? null : null
})
/** 当前组是否被用户标记为「误报 / 忽略」（只做标记，组不消失、文件不动） */
const activeIgnored = computed(() => {
  const g = activeGroup.value
  return g ? similar.isIgnored(g) : false
})

const pendingSel = computed(() => {
  const g = activeGroup.value
  const empty = {
    del: [] as StashSimilarItem[],
    keep: [] as StashSimilarItem[],
    allDel: false,
    allKeep: false,
    delBytes: 0
  }
  if (!g) return empty
  if (activeIgnored.value) return empty
  const act = acts.value
  const del = g.members.filter((m) => act[m.id] === 'del')
  const keep = g.members.filter((m) => act[m.id] === 'keep')
  return {
    del,
    keep,
    allDel: g.members.length > 0 && del.length === g.members.length,
    allKeep: g.members.length > 0 && keep.length === g.members.length,
    delBytes: del.reduce((s, m) => s + m.size, 0)
  }
})
const unresolvedCount = computed(() => {
  const g = activeGroup.value
  if (!g) return 0
  return g.members.length - pendingSel.value.del.length - pendingSel.value.keep.length
})
const activeDelNames = computed(() => {
  const g = activeGroup.value
  if (!g) return ''
  return pendingSel.value.del.map((m) => letter(g.members.indexOf(m))).join('、')
})

const applyDisabled = computed(() => {
  const s = pendingSel.value
  return !(s.allDel || s.del.length > 0 || s.allKeep)
})
const applyKind = computed<'primary' | 'danger'>(() => (pendingSel.value.allDel ? 'danger' : 'primary'))
const applyLabel = computed(() => {
  const g = activeGroup.value
  if (!g) return ''
  const s = pendingSel.value
  if (s.allDel) {
    return confirmAll.value
      ? `确认删除全部 ${g.members.length} 张`
      : `全部移入回收站 (${g.members.length})`
  }
  if (s.del.length > 0) return `移入回收站 (${s.del.length})`
  if (s.allKeep) return '都保留，看下一组'
  return '移入回收站'
})
const delBothLabel = computed(() => (pendingSel.value.allDel ? '取消都删除' : '都删除'))
const showAllDelWarn = computed(() => !!activeGroup.value && !resultOfActive.value && pendingSel.value.allDel)

const metricChips = computed<Array<{ label: string; value: string }>>(() => {
  const g = activeGroup.value
  if (!g) return []
  const mt = similar.meta
  if (g.kind === 'exact') {
    return [
      { label: 'SHA-256', value: '一致' },
      { label: '字节数', value: fmtInt(g.members[0].size) },
      { label: '感知哈希', value: '距离 0' }
    ]
  }
  const chips: Array<{ label: string; value: string }> = []
  if (similar.mode === 'cnn') {
    chips.push({ label: '余弦相似度', value: (g.cos ?? 0).toFixed(3) })
    chips.push({ label: '匹配方式', value: 'CNN 特征' })
  } else if (similar.mode === 'struct') {
    chips.push({ label: '结构差异', value: `${(g.structDiff ?? 0).toFixed(2)}%` })
    chips.push({ label: '匹配方式', value: '灰度 32×32' })
  } else {
    chips.push({ label: 'pHash 距离', value: String(g.pd) })
    chips.push({ label: 'dHash 距离', value: String(g.dd) })
  }
  if (g.members.length === 2) {
    const [a, b] = g.members
    if (a.w && a.h && b.w && b.h) {
      const ratio = Math.round(Math.min(a.w / b.w, b.w / a.w) * 100)
      chips.push({ label: '尺寸比例', value: `${ratio}%` })
    }
  } else {
    chips.push({ label: '组内', value: `${g.members.length} 张` })
  }
  if (mt) {
    if (similar.mode === 'cnn') {
      chips.push({ label: '阈值', value: `≥ ${(mt.thresholds.cosine ?? 0.9).toFixed(2)}` })
      if (!similar.colorVeto) chips.push({ label: '颜色否决', value: '关' })
    } else if (similar.mode === 'struct') {
      chips.push({ label: '阈值', value: `≤ ${(mt.thresholds.structDiff ?? similar.structDiff).toFixed(0)}%` })
      chips.push({ label: '校验', value: 'MSE + SSIM' })
    } else {
      chips.push({ label: '阈值', value: `≤ ${mt.thresholds.p} / ≤ ${mt.thresholds.d}` })
    }
  }
  return chips
})

/** 指纹补算进度百分比；null = 当前阶段不需要/没有确定进度（用不确定进度条） */
const scanPercent = computed<number | null>(() => {
  const p = similar.progress
  if (!p || (p.phase !== 'fingerprint' && p.phase !== 'cnn') || p.total <= 0) return null
  return Math.max(0, Math.min(100, Math.round((p.done / p.total) * 100)))
})

const doneView = computed<DoneView | null>(() => {
  if (busy.value || activeGroup.value) return null
  if (similar.error) return { kind: 'error', text: similar.error }
  if (!similar.groups.length) return { kind: 'empty' }
  if (!visible.value.length) return { kind: 'emptyFiltered' }
  const allDone = visible.value.every((g) => !!similar.results[g.id] || similar.isIgnored(g))
  return allDone ? { kind: 'allDone' } : { kind: 'pick' }
})

/* ==================== 小工具（模板用） ==================== */
function letter(idx: number): string {
  return idx >= 0 && idx < 26 ? String.fromCharCode(65 + idx) : String(idx + 1)
}
function countWord(n: number): string {
  // 2 张说「两张」更顺口；多于 2 张带前导空格（`已保留 3 张`，而不是 `已保留3 张`）
  return n === 2 ? '两张' : ` ${n} 张`
}
function fmtInt(bytes: number): string {
  return Math.round(Math.max(0, bytes)).toLocaleString('en-US')
}
function fmtDay(ts: number): string {
  const d = new Date(ts)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${mm}-${dd}`
}
function thumb(hash: string | null, size: 'grid' | 'detail'): string {
  return assets.thumbUrl(hash, size)
}
function srcHash(m: StashSimilarItem): string | null {
  return hashFix.value[m.id] ?? m.hash
}
function cardSrc(m: StashSimilarItem): string {
  if (broken.value[m.id]) return ''
  return thumb(srcHash(m), detailReady.value[m.id] ? 'detail' : 'grid')
}
/**
 * 缩略图加载失败：旧库常见「.thumbs 里没有这张图 / content_hash 为空或旧格式」，
 * 与画廊一致地现场补生成一次（thumb.ensure 会从源文件重算并返回真实 hash），拿到后换 URL 重试。
 * 只有补生成也失败时才标记为「无法预览」。
 */
function onImgError(m: StashSimilarItem): void {
  const id = m.id
  if (retried.has(id)) {
    broken.value = { ...broken.value, [id]: true }
    return
  }
  retried.add(id)
  void (async () => {
    try {
      const r = await window.stash.thumb.ensure(id, 'grid')
      if (r.ok && r.data?.hash) {
        hashFix.value = { ...hashFix.value, [id]: r.data.hash }
        const b = { ...broken.value }
        delete b[id]
        broken.value = b
        thumbTick.value++
        return
      }
    } catch {
      /* 落到底下标记失败 */
    }
    broken.value = { ...broken.value, [id]: true }
  })()
}
function resultOf(g: StashSimilarGroup): SimilarResult | null {
  return similar.results[g.id] ?? null
}
function markOf(g: StashSimilarGroup, m: StashSimilarItem): Mark {
  const r = resultOf(g)
  if (r) return r.del.includes(m.id) ? 'del' : 'keep'
  return acts.value[m.id]
}
function cardClass(g: StashSimilarGroup, m: StashSimilarItem): string {
  const mk = markOf(g, m)
  return mk === 'keep' ? 'is-keep' : mk === 'del' ? 'is-del' : ''
}
function listSub(g: StashSimilarGroup): string {
  if (g.kind === 'exact') {
    const total = g.members.reduce((s, m) => s + m.size, 0)
    return `字节相同 · ${fmtSize(total)}`
  }
  return `${similar.mode === 'cnn' ? 'AI ' : similar.mode === 'struct' ? '结构 ' : '近似 '}${g.sim}% · 可省 ${fmtSize(g.reclaim)}`
}
function pillText(g: StashSimilarGroup): string {
  const r = resultOf(g)
  if (!r) return ''
  return r.del.length > 0 ? `已删 ${r.del.length}` : '已保留'
}

/* ==================== 导航 ==================== */
function pickActive(advanceFrom?: string): void {
  const vis = visible.value
  if (!vis.length) {
    activeId.value = null
    return
  }
  if (advanceFrom !== undefined) {
    const idx = vis.findIndex((g) => g.id === advanceFrom)
    const ordered = idx >= 0 ? vis.slice(idx + 1).concat(vis.slice(0, idx + 1)) : vis
    const next = ordered.find((g) => !similar.results[g.id] && !similar.isIgnored(g))
    activeId.value = next ? next.id : null
    return
  }
  if (activeId.value && vis.some((g) => g.id === activeId.value)) return
  const pend = vis.filter((g) => !similar.results[g.id] && !similar.isIgnored(g))
  activeId.value = pend.length ? pend[0].id : null
}

function selectGroup(id: string): void {
  if (busy.value) return
  activeId.value = id
  hideToast()
}

function navGroup(dir: -1 | 1): void {
  const vis = visible.value
  const idx = vis.findIndex((g) => g.id === activeId.value)
  if (idx < 0) return
  const next = vis[idx + dir]
  if (!next) return
  activeId.value = next.id
  hideToast()
}

function setFilter(f: Filter): void {
  if (busy.value || filter.value === f) return
  filter.value = f
  activeId.value = null
  hideToast()
  pickActive()
}

/* ==================== 缩略图 ==================== */
async function ensureDetails(g: StashSimilarGroup): Promise<void> {
  let changed = false
  for (const m of g.members) {
    if (ensured.has(m.id)) continue
    ensured.add(m.id)
    try {
      const r = await window.stash.thumb.ensure(m.id, 'detail')
      if (r.ok && r.data?.hash) {
        // 即便 m.hash 为空/旧格式，这里也能拿到主进程按当前 content_hash 生成的路径
        hashFix.value = { ...hashFix.value, [m.id]: r.data.hash }
        if (r.data.url) detailReady.value = { ...detailReady.value, [m.id]: true }
        if (broken.value[m.id]) {
          const b = { ...broken.value }
          delete b[m.id]
          broken.value = b
        }
        changed = true
        continue
      }
    } catch {
      /* 缩略图失败就退回 grid 占位，不打断操作 */
    }
    // detail 失败且原本没有可用 hash：至少把现有的 grid 补出来，别停在「无法预览」
    if (!m.hash && !hashFix.value[m.id]) {
      try {
        const r2 = await window.stash.thumb.ensure(m.id, 'grid')
        if (r2.ok && r2.data?.hash) {
          hashFix.value = { ...hashFix.value, [m.id]: r2.data.hash }
          changed = true
        }
      } catch {
        /* ignore */
      }
    }
  }
  if (changed) thumbTick.value++
}

// 重新检测 / 切范围后结果整份替换：清掉上一轮的失败与补生成缓存
watch(
  () => similar.groups,
  () => {
    broken.value = {}
    detailReady.value = {}
    hashFix.value = {}
    retried.clear()
    ensured.clear()
    thumbTick.value++
  }
)

watch(
  activeGroup,
  (g) => {
    confirmAll.value = false
    acts.value = {}
    if (g) void ensureDetails(g)
  },
  { immediate: true }
)

/* ==================== 扫描状态联动 ==================== */
watch(busy, (now, was) => {
  if (was && !now) {
    activeId.value = null
    pickActive()
  }
})
watch(
  () => similar.open,
  (isOpen) => {
    if (isOpen) {
      hideToast()
      compareOpen.value = false
      if (similar.scanned && !busy.value) pickActive()
    } else {
      hideToast()
      acts.value = {}
      confirmAll.value = false
      // 外部关闭（切库/删库触发 similar.reset()）不一定走 close()：对比层状态必须一起复位，
      // 否则下次打开弹窗选第一组时对比层自动弹出，且 onKey 的 compareOpen 分支会让 ←/→ 失效
      compareOpen.value = false
    }
  }
)

/* ==================== 轻提示 ==================== */
function hideToast(): void {
  if (toastTimer != null) {
    window.clearTimeout(toastTimer)
    toastTimer = null
  }
  toast.value = null
}
function showToast(text: string, groupId: string | null, ms = 4200): void {
  if (toastTimer != null) window.clearTimeout(toastTimer)
  toast.value = { text, groupId }
  toastTimer = window.setTimeout(() => {
    toast.value = null
    toastTimer = null
  }, ms)
}

/* ==================== 选择 / 提交 ==================== */
function toggleMark(g: StashSimilarGroup, m: StashSimilarItem, act: 'keep' | 'del'): void {
  if (resultOf(g) || busyId.value || similar.isIgnored(g)) return
  const cur = acts.value[m.id]
  acts.value = { ...acts.value, [m.id]: cur === act ? undefined : act }
  confirmAll.value = false
}

function toggleAllDel(): void {
  const g = activeGroup.value
  if (!g || resultOf(g) || busyId.value || similar.isIgnored(g)) return
  const allDel = g.members.every((m) => acts.value[m.id] === 'del')
  const next: Record<number, Mark> = {}
  if (!allDel) for (const m of g.members) next[m.id] = 'del'
  acts.value = next
  confirmAll.value = false
}

async function keepAll(): Promise<void> {
  const g = activeGroup.value
  if (!g || resultOf(g) || busyId.value || similar.isIgnored(g)) return
  await submit(g, [], g.members.map((m) => m.id), `已保留${countWord(g.members.length)} · 跳过本组`)
}

async function apply(): Promise<void> {
  const g = activeGroup.value
  if (!g || resultOf(g) || applyDisabled.value || busyId.value || similar.isIgnored(g)) return
  const s = pendingSel.value
  if (s.allDel) {
    if (!confirmAll.value) {
      confirmAll.value = true
      return
    }
    const bytes = g.members.reduce((sum, m) => sum + m.size, 0)
    await submit(
      g,
      g.members.map((m) => m.id),
      [],
      `已移入回收站 ${g.members.length} 张 · 释放 ${fmtSize(bytes)}`
    )
    return
  }
  const delIds = s.del.map((m) => m.id)
  if (delIds.length) {
    const keepIds = g.members.filter((m) => !delIds.includes(m.id)).map((m) => m.id)
    await submit(
      g,
      delIds,
      keepIds,
      `已移入回收站 ${delIds.length} 张 · 释放 ${fmtSize(s.delBytes)}`
    )
    return
  }
  if (s.allKeep) {
    await submit(g, [], g.members.map((m) => m.id), `已保留${countWord(g.members.length)} · 跳过本组`)
  }
}

async function submit(
  g: StashSimilarGroup,
  delIds: number[],
  keepIds: number[],
  text: string
): Promise<void> {
  busyId.value = g.id
  try {
    const r = await similar.commit(g.id, delIds, keepIds)
    if (!r.ok) {
      showToast(`处理失败：${r.error ?? '未知错误'}`, null, 5200)
      return
    }
    pickActive(g.id)
    showToast(text, g.id)
  } catch (e) {
    showToast(`处理失败：${String((e as Error)?.message ?? e)}`, null, 5200)
  } finally {
    busyId.value = null
  }
}

async function undoGroup(id: string): Promise<void> {
  if (busyId.value) return
  busyId.value = id
  try {
    const r = await similar.undo(id)
    if (!r.ok) {
      showToast(`撤销失败：${r.error ?? '未知错误'}`, null, 5200)
      return
    }
    const grp = similar.groups.find((x) => x.id === id)
    if (grp && filter.value !== 'all' && grp.kind !== filter.value) filter.value = 'all'
    activeId.value = id
    showToast('已撤销，恢复为待处理', null, 2600)
  } catch (e) {
    showToast(`撤销失败：${String((e as Error)?.message ?? e)}`, null, 5200)
  } finally {
    busyId.value = null
  }
}

async function undoActive(): Promise<void> {
  const g = activeGroup.value
  if (!g || !resultOf(g)) return
  await undoGroup(g.id)
}

async function undoFromToast(): Promise<void> {
  const t = toast.value
  if (!t || !t.groupId) return
  const gid = t.groupId
  hideToast()
  await undoGroup(gid)
}

async function rescan(): Promise<void> {
  if (busy.value || busyId.value) return
  hideToast()
  activeId.value = null
  acts.value = {}
  confirmAll.value = false
  await similar.rescan()
}

/** 切换检测方式（用户手动）：换方式会清空当前组与选择并重新检测 */
async function switchMode(m: 'hash' | 'cnn' | 'struct'): Promise<void> {
  if (busy.value || similar.installing || similar.mode === m) return
  hideToast()
  activeId.value = null
  acts.value = {}
  confirmAll.value = false
  filter.value = 'all'
  await similar.setMode(m)
}

/** CNN 模式下切换「颜色签名否决」 */
async function toggleVeto(): Promise<void> {
  if (busy.value || similar.mode !== 'cnn') return
  hideToast()
  activeId.value = null
  acts.value = {}
  confirmAll.value = false
  await similar.setColorVeto(!similar.colorVeto)
}

/** 结构模式：循环切换差异阈值 1% → 3% → 6% */
const STRUCT_THRESHOLDS = [1, 3, 6]
async function cycleStructDiff(): Promise<void> {
  if (busy.value || similar.mode !== 'struct') return
  const i = STRUCT_THRESHOLDS.indexOf(similar.structDiff)
  const next = STRUCT_THRESHOLDS[(i + 1) % STRUCT_THRESHOLDS.length]
  hideToast()
  activeId.value = null
  acts.value = {}
  confirmAll.value = false
  await similar.setStructDiff(next)
}

/* ==================== 忽略（误报标记） ==================== */
/**
 * 忽略只做标记：不改文件、不写 `similar.results`、不隐藏组。
 * 本组留在列表原位（灰化 + 「已忽略」徽标），不再计入待处理；可随时「取消忽略」或点列表上的已忽略徽标恢复。
 * 忽略签名持久到 localStorage，重新检测到同一批图时自动带上标记。
 */
function ignoreActive(): void {
  const g = activeGroup.value
  if (!g || busy.value || resultOf(g) || activeIgnored.value || busyId.value) return
  similar.ignoreGroup(g)
  acts.value = {}
  confirmAll.value = false
  showToast('已忽略本组（误报）· 仍保留在列表中，可随时取消', null, 3600)
}

function unignoreActive(): void {
  const g = activeGroup.value
  if (!g || busy.value || !activeIgnored.value) return
  similar.unignoreGroup(g)
  acts.value = {}
  confirmAll.value = false
  showToast('已取消忽略，恢复为待处理', null, 2600)
}

function clearAllIgnored(): void {
  if (busy.value || busyId.value) return
  const n = stats.value.ignored
  if (n <= 0) return
  // 只恢复「当前结果集里这 N 组」的忽略标记：别把其它检测方式 / 其它库 / 其它范围的标记一起清掉
  const restored = similar.clearIgnored(similar.groups)
  acts.value = {}
  confirmAll.value = false
  showToast(`已恢复 ${restored || n} 组忽略标记，重新计入待处理`, null, 3000)
}

/* ==================== 大图对比 ==================== */
/** 打开大图对比：A = 传入的那张（没传用推荐保留）；B = 推荐保留或另一张 */
function openCompare(anchorId?: number): void {
  const g = activeGroup.value
  if (!g || g.members.length < 2) return
  const ids = g.members.map((m) => m.id)
  let a = anchorId != null && ids.includes(anchorId) ? anchorId : (ids.includes(g.recommended) ? g.recommended : ids[0])
  let b = ids.includes(g.recommended) && g.recommended !== a ? g.recommended : ids.find((id) => id !== a) ?? ids[0]
  if (a === b) {
    // 只有一张可选（理论上进不来），兜底
    b = ids.find((id) => id !== a) ?? a
  }
  compareA.value = a
  compareB.value = b
  compareOpen.value = true
  hideToast()
}
function closeCompare(): void {
  compareOpen.value = false
}
/** 对比层的选择只做标记（acts），真正删除仍走主弹窗的「移入回收站」确认 + 撤销 */
function onCompareDecide(p: { delId?: number; keepId?: number; allKeep?: boolean }): void {
  const g = activeGroup.value
  if (!g || resultOfActive.value || activeIgnored.value) {
    compareOpen.value = false
    return
  }
  const next = { ...acts.value }
  if (p.allKeep) {
    for (const m of g.members) next[m.id] = 'keep'
  } else {
    if (p.keepId != null) next[p.keepId] = 'keep'
    if (p.delId != null) next[p.delId] = 'del'
  }
  acts.value = next
  confirmAll.value = false
  compareOpen.value = false
}

/* ==================== 关闭 / 键盘 ==================== */
function close(): void {
  compareOpen.value = false
  similar.closeModal()
}
function onKey(e: KeyboardEvent): void {
  if (!similar.open) return
  if (compareOpen.value) return
  if (e.key === 'Escape') {
    e.preventDefault()
    close()
    return
  }
  if (busy.value) return
  if (e.key === 'ArrowLeft' && activeGroup.value) {
    e.preventDefault()
    navGroup(-1)
  } else if (e.key === 'ArrowRight' && activeGroup.value) {
    e.preventDefault()
    navGroup(1)
  }
}

onMounted(() => document.addEventListener('keydown', onKey))
onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKey)
  if (toastTimer != null) window.clearTimeout(toastTimer)
})
</script>

<template>
  <Teleport to="body">
    <Transition name="sm-fade">
      <div v-if="similar.open" class="sm-root" data-similar-modal>
        <div class="sm-scrim" @click="close"></div>

        <section
          class="sm-modal"
          :class="{ 'is-scanning': busy }"
          role="dialog"
          aria-modal="true"
          aria-labelledby="smTitle"
        >
          <!-- 头部 -->
          <header class="sm-head">
            <div class="sm-title">
              <span class="sm-icon">
                <svg viewBox="0 0 16 16" fill="none">
                  <rect x="1.8" y="4.4" width="8.6" height="8.6" rx="2.2" stroke="currentColor" stroke-width="1.3" />
                  <path d="M5.6 4.4V3.8A1.4 1.4 0 0 1 7 2.4h5.6a1.4 1.4 0 0 1 1.4 1.4V9.4a1.4 1.4 0 0 1-1.4 1.4h-.6" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
                </svg>
              </span>
              <div class="sm-title-text">
                <h2 id="smTitle">重复与相似图片</h2>
                <p data-sm-sub>{{ subText }}</p>
              </div>
            </div>

            <div class="sm-filters" role="tablist" aria-label="重复类型">
              <button
                v-for="f in filters"
                :key="f.key"
                type="button"
                class="sm-chip"
                :class="{ on: filter === f.key }"
                :data-sm-filter="f.key"
                @click="setFilter(f.key)"
              >
                {{ f.label }} <b>{{ f.count }}</b>
              </button>
            </div>

            <div class="sm-head-right">
              <button
                v-if="similar.mode === 'struct'"
                type="button"
                class="sm-veto on sm-structthr"
                data-sm-struct-threshold
                :disabled="busy || !!busyId"
                title="结构差异阈值（点击切换：1% 严格 / 3% 标准 / 6% 宽松）；组内任意两张差异都需 ≤ 阈值"
                @click="cycleStructDiff"
              >差异 ≤ {{ similar.structDiff }}%</button>
              <button
                v-if="similar.mode === 'cnn'"
                type="button"
                class="sm-veto"
                :class="{ on: similar.colorVeto }"
                data-sm-veto
                :disabled="busy || !!busyId"
                :title="similar.colorVeto ? '颜色签名否决：开（点击关闭，允许配色不同的候选）' : '颜色签名否决：关（点击开启，过滤配色差异过大的图）'"
                @click="toggleVeto"
              >色差否决</button>
              <button
                type="button"
                class="sm-iconbtn"
                data-sm-rescan
                title="重新检测当前范围"
                :disabled="busy || !!busyId"
                @click="rescan"
              >
                <svg viewBox="0 0 14 14" fill="none">
                  <path d="M11.5 7a4.5 4.5 0 1 1-1.3-3.2" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" />
                  <path d="M11.7 1.9v2.7H9" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
              </button>
              <button type="button" class="sm-iconbtn" data-sm-close title="关闭（Esc）" @click="close">
                <svg viewBox="0 0 14 14" fill="none">
                  <path d="M3.4 3.4l7.2 7.2M10.6 3.4l-7.2 7.2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
                </svg>
              </button>
            </div>
          </header>

          <!-- 主体 -->
          <div class="sm-body">
            <!-- 左：分组列表 -->
            <aside class="sm-listwrap">
              <div class="sm-modebar" role="tablist" aria-label="检测方式">
                <button
                  type="button"
                  class="sm-modebtn"
                  :class="{ on: similar.mode === 'hash' }"
                  data-sm-mode="hash"
                  :disabled="busy || !!busyId || similar.installing"
                  title="感知指纹：pHash / dHash + 颜色签名，速度快"
                  @click="switchMode('hash')"
                >指纹检测</button>
                <button
                  type="button"
                  class="sm-modebtn"
                  :class="{ on: similar.mode === 'struct' }"
                  data-sm-mode="struct"
                  :disabled="busy || !!busyId || similar.installing"
                  title="结构比对（AntiDupl 风格）：32×32 灰度 MSE + SSIM，适合线稿/结构图"
                  @click="switchMode('struct')"
                >结构比对</button>
                <button
                  type="button"
                  class="sm-modebtn"
                  :class="{ on: similar.mode === 'cnn' }"
                  data-sm-mode="cnn"
                  :disabled="busy || !!busyId || similar.installing"
                  title="AI 特征：imagededup MobileNetV3 + 余弦相似度"
                  @click="switchMode('cnn')"
                >AI 特征</button>
              </div>
              <div class="sm-progress">
                <span>待处理 <b>{{ stats.total - stats.resolved }}</b> 组</span>
                <span class="sm-done-txt">
                  <button
                    v-if="stats.ignored > 0"
                    type="button"
                    class="sm-ignorelink"
                    data-sm-clear-ignored
                    title="点击取消全部忽略标记，恢复为待处理"
                    @click="clearAllIgnored"
                  >已忽略 {{ stats.ignored }}</button>
                  <template v-if="stats.ignored > 0"> · </template>
                  {{ busy ? '扫描中…' : `已处理 ${stats.done}` }}
                </span>
              </div>
              <div class="sm-bar"><i :style="{ width: barWidth }"></i></div>
              <div class="sm-list" data-sm-list>
                <template v-if="busy">
                  <div v-for="i in 8" :key="'sk' + i" class="sm-sk">
                    <i class="s1"></i>
                    <div><i class="s2"></i><i class="s3"></i></div>
                  </div>
                </template>
                <div v-else-if="!visible.length" class="sm-empty">这一类下没有重复项</div>
                <template v-else>
                  <button
                    v-for="g in visible"
                    :key="g.id"
                    type="button"
                    class="sm-li"
                    :class="{
                      active: g.id === activeId,
                      done: !!resultOf(g),
                      ignored: similar.isIgnored(g) && !resultOf(g)
                    }"
                    :data-sm-group="g.id"
                    @click="selectGroup(g.id)"
                  >
                    <span class="sm-li-thumbs">
                      <img
                        v-for="m in g.members.slice(0, 2)"
                        :key="m.id"
                        :src="thumb(m.hash, 'grid')"
                        alt=""
                        draggable="false"
                      />
                      <em v-if="g.members.length > 2" class="sm-li-more">+{{ g.members.length - 2 }}</em>
                    </span>
                    <span class="sm-li-main">
                      <span class="sm-li-name">{{ g.members[0].name }}</span>
                      <span class="sm-li-sub">{{ listSub(g) }}</span>
                    </span>
                    <span
                      v-if="similar.isIgnored(g) && !resultOf(g)"
                      class="sm-pill ignored"
                      data-sm-li-ignored
                    >
                      <svg viewBox="0 0 14 14" fill="none"><path d="M1.6 7s2-3.8 5.4-3.8S12.4 7 12.4 7s-2 3.8-5.4 3.8S1.6 7 1.6 7z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><circle cx="7" cy="7" r="1.7" stroke="currentColor" stroke-width="1.2"/><path d="M2 12L12 2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>
                      已忽略
                    </span>
                    <span
                      v-else-if="resultOf(g)"
                      class="sm-pill"
                      :class="(resultOf(g)?.del.length ?? 0) > 0 ? 'del' : 'kept'"
                    >{{ pillText(g) }}</span>
                  </button>
                </template>
              </div>
            </aside>

            <!-- 右：对比 / 扫描 / 完成 -->
            <section class="sm-main">
              <!-- AI 检测组件安装引导 -->
              <div v-if="showInstall" class="sm-scan sm-install" data-sm-install>
                <div class="sm-install-ico">
                  <svg viewBox="0 0 24 24" fill="none">
                    <path d="M12 3v11m0 0l-4-4m4 4l4-4M4 17v2.2c0 .9.7 1.6 1.6 1.6h12.8c.9 0 1.6-.7 1.6-1.6V17" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
                  </svg>
                </div>
                <div class="sm-scan-title" data-sm-install-title>AI 特征检测需要安装组件</div>
                <div class="sm-scan-sub">
                  使用 imagededup 的 MobileNetV3 特征与余弦相似度，对缩放、重压缩、加水印等变体更敏感。<br />
                  组件只需安装一次（下载约 220 MB，解压后约 600 MB），装好后本机离线可用；也可从本地压缩包安装。
                </div>
                <div v-if="similar.installing" class="sm-install-prog">
                  <div class="sm-scan-bar det">
                    <i class="det" :style="{ width: installPercent + '%' }"></i>
                  </div>
                  <p class="sm-install-sub" data-sm-install-sub>{{ installText }}</p>
                </div>
                <div v-else class="sm-install-acts">
                  <button
                    type="button"
                    class="sm-btn primary"
                    data-sm-install-btn
                    @click="similar.installWorker(false)"
                  >下载并安装</button>
                  <button
                    type="button"
                    class="sm-btn ghost"
                    data-sm-install-file
                    @click="similar.installWorker(true)"
                  >从本地压缩包安装</button>
                </div>
                <p v-if="similar.workerError" class="sm-install-err" data-sm-install-err>{{ similar.workerError }}</p>
              </div>

              <!-- 扫描中 -->
              <div v-else-if="busy" class="sm-scan" data-sm-scan>
                <div class="sm-ring"></div>
                <div class="sm-scan-title">
                  {{ similar.progress?.phase === 'cnn' ? '正在分析 AI 特征' : '正在检测' }}「{{ similar.scopeLabel }}」
                </div>
                <div class="sm-scan-sub" data-sm-scan-sub>
                  <template v-if="scanPercent != null && similar.progress?.phase === 'cnn'">
                    计算 CNN 特征 {{ similar.progress?.done }} / {{ similar.progress?.total }} 张{{ scanPercent >= 100 ? ' · 正在比对分组…' : '' }}
                  </template>
                  <template v-else-if="scanPercent != null">
                    计算图片感知指纹 {{ similar.progress?.done }} / {{ similar.progress?.total }} 张{{ scanPercent >= 100 ? ' · 正在比对分组…' : '' }}
                  </template>
                  <template v-else>
                    {{ similar.mode === 'cnn' ? '按 imagededup CNN 特征计算余弦相似度' : similar.mode === 'struct' ? '按 32×32 灰度结构比对（MSE + SSIM）' : '按 pHash / dHash 指纹比对' }}
                  </template>
                </div>
                <div class="sm-scan-bar" :class="{ det: scanPercent != null }">
                  <i :class="{ det: scanPercent != null }" :style="scanPercent != null ? { width: scanPercent + '%' } : undefined"></i>
                </div>
              </div>

              <!-- 对比 -->
              <div v-else-if="activeGroup" class="sm-compare" data-sm-compare>
                <div class="sm-cmp-head">
                  <span class="sm-index" data-sm-index>第 {{ activeIndex + 1 }} / {{ visible.length }} 组</span>
                  <span class="sm-kind" :class="activeGroup.kind">
                    {{ activeGroup.kind === 'exact' ? '字节相同' : (similar.mode === 'cnn' ? 'AI 相似' : similar.mode === 'struct' ? '结构相似' : '近似重复') }}
                  </span>
                  <span v-if="activeIgnored" class="sm-igbadge" data-sm-ignored-badge>已忽略 · 误报</span>
                  <span class="sm-sim">
                    {{ activeGroup.kind === 'exact' ? '内容校验一致' : `相似度 ${activeGroup.sim}%` }}
                  </span>
                  <button
                    type="button"
                    class="sm-cmp-open"
                    data-sm-open-compare
                    title="打开大图对比（并排 / 滑动 / 叠加 / 差异热力图）"
                    @click="openCompare()"
                  >
                    <svg viewBox="0 0 16 16" fill="none"><rect x="1.8" y="3.2" width="5.2" height="9.6" rx="1.2" stroke="currentColor" stroke-width="1.25"/><rect x="9" y="3.2" width="5.2" height="9.6" rx="1.2" stroke="currentColor" stroke-width="1.25"/><path d="M7 8h2" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/></svg>
                    大图对比
                  </button>
                  <div class="sm-nav">
                    <button
                      type="button"
                      class="sm-iconbtn sm" title="上一组（←）"
                      :disabled="activeIndex <= 0"
                      @click="navGroup(-1)"
                    >
                      <svg viewBox="0 0 14 14" fill="none"><path d="M8.6 2.8L4.4 7l4.2 4.2" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" /></svg>
                    </button>
                    <button
                      type="button"
                      class="sm-iconbtn sm" title="下一组（→）"
                      :disabled="activeIndex >= visible.length - 1"
                      @click="navGroup(1)"
                    >
                      <svg viewBox="0 0 14 14" fill="none"><path d="M5.4 2.8L9.6 7l-4.2 4.2" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" /></svg>
                    </button>
                  </div>
                </div>

                <div class="sm-metrics" data-sm-metrics>
                  <span v-for="c in metricChips" :key="c.label" class="sm-metric">
                    {{ c.label }} <b>{{ c.value }}</b>
                  </span>
                </div>

                <div class="sm-scroll" data-sm-scroll>
                  <div
                    class="sm-cards"
                    :class="{ many: activeGroup.members.length > 2 }"
                    data-sm-cards
                  >
                    <article
                      v-for="(m, idx) in activeGroup.members"
                      :key="m.id"
                      class="sm-card"
                      :class="[cardClass(activeGroup, m), { 'is-ignored': activeIgnored }]"
                      :data-sm-card="m.id"
                    >
                      <div class="sm-media" @dblclick.stop="openCompare(m.id)">
                        <img
                          v-if="cardSrc(m)"
                          :key="m.id + ':' + (detailReady[m.id] ? 'd' : 'g') + ':' + thumbTick"
                          :src="cardSrc(m)"
                          :alt="m.name"
                          draggable="false"
                          @error="onImgError(m)"
                        />
                        <div v-else class="sm-media-fallback">无法预览</div>
                        <span class="sm-side">{{ letter(idx) }}</span>
                        <span
                          v-if="activeGroup.recommended === m.id && markOf(activeGroup, m) !== 'del' && !activeIgnored"
                          class="sm-reco"
                        >推荐保留</span>
                        <div v-if="activeIgnored" class="sm-ignored-veil">
                          <span class="sm-ignored-stamp">
                            <svg viewBox="0 0 14 14" fill="none"><path d="M1.6 7s2-3.8 5.4-3.8S12.4 7 12.4 7s-2 3.8-5.4 3.8S1.6 7 1.6 7z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><circle cx="7" cy="7" r="1.7" stroke="currentColor" stroke-width="1.2"/><path d="M2 12L12 2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>
                            已忽略 · 误报
                          </span>
                        </div>
                        <button
                          type="button"
                          class="sm-card-cmp"
                          :data-sm-card-compare="m.id"
                          title="用这张打开大图对比（也可双击图片）"
                          @click.stop="openCompare(m.id)"
                        >
                          <svg viewBox="0 0 14 14" fill="none"><circle cx="6" cy="6" r="4.2" stroke="currentColor" stroke-width="1.3"/><path d="M9.2 9.2L12.4 12.4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><path d="M4.3 6h3.4M6 4.3v3.4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>
                        </button>
                        <div class="sm-veil">
                          <span class="sm-veil-pill">
                            <svg viewBox="0 0 14 14" fill="none"><path d="M2.4 3.8h9.2M5.4 3.8V2.6h3.2v1.2M3.6 3.8l.5 7.1h5.8l.5-7.1" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" /><path d="M5.7 6v3.2M8.3 6v3.2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" /></svg>
                            {{ resultOf(activeGroup) ? '已移入回收站' : '将移入回收站' }}
                          </span>
                        </div>
                      </div>
                      <div class="sm-info">
                        <div class="sm-name" :title="m.name">{{ m.name }}</div>
                        <div class="sm-path" :title="m.folder">{{ m.folder }}</div>
                        <ul class="sm-meta">
                          <li>{{ m.w && m.h ? `${m.w} × ${m.h}` : '尺寸未知' }}</li>
                          <li>{{ fmtSize(m.size) }}</li>
                          <li>{{ m.fmt }}</li>
                          <li>{{ fmtDay(m.date) }}</li>
                        </ul>
                        <div class="sm-seg">
                          <button
                            type="button"
                            class="sm-segbtn keep"
                            :class="{ on: markOf(activeGroup, m) === 'keep' }"
                            :disabled="!!resultOf(activeGroup) || !!busyId || activeIgnored"
                            data-sm-act="keep"
                            @click="toggleMark(activeGroup, m, 'keep')"
                          >
                            <svg viewBox="0 0 14 14" fill="none"><path d="M2.8 7.3l2.7 2.7 5.7-5.9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" /></svg>
                            保留
                          </button>
                          <button
                            type="button"
                            class="sm-segbtn del"
                            :class="{ on: markOf(activeGroup, m) === 'del' }"
                            :disabled="!!resultOf(activeGroup) || !!busyId || activeIgnored"
                            data-sm-act="del"
                            @click="toggleMark(activeGroup, m, 'del')"
                          >
                            <svg viewBox="0 0 14 14" fill="none"><path d="M2.4 3.8h9.2M5.4 3.8V2.6h3.2v1.2M3.6 3.8l.5 7.1h5.8l.5-7.1" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" /><path d="M5.7 6v3.2M8.3 6v3.2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" /></svg>
                            删除
                          </button>
                        </div>
                      </div>
                    </article>
                  </div>

                  <div v-if="showAllDelWarn" class="sm-warn" data-sm-warn>
                    <svg viewBox="0 0 14 14" fill="none"><path d="M7 1.8l5.4 9.6H1.6L7 1.8z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" /><path d="M7 5.6v2.6M7 9.8v.2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" /></svg>
                    <span>
                      本组{{ countWord(activeGroup.members.length) }}都将移入回收站{{
                        confirmAll ? ' · 再点一次右侧按钮确认' : ' · 可在回收站还原'
                      }}
                    </span>
                  </div>
                </div>

                <footer class="sm-foot">
                  <div class="sm-sum" data-sm-sum>
                    <template v-if="resultOfActive">
                      本组已处理：
                      <template v-if="resultOfActive.del.length > 0">
                        保留 {{ resultOfActive.keep.length }} 张，<b class="danger-ink">移入回收站 {{ resultOfActive.del.length }} 张</b>（可撤销）
                      </template>
                      <template v-else>
                        <b>{{ countWord(activeGroup.members.length) }}都保留</b>，已跳过
                      </template>
                    </template>
                    <template v-else-if="activeIgnored">
                      <b>已忽略本组（误报）</b> · 仍保留在列表中，不参与待处理统计
                    </template>
                    <template v-else-if="pendingSel.allDel">
                      <template v-if="confirmAll">
                        <b class="danger-ink">{{ countWord(activeGroup.members.length) }}都将移入回收站</b> · 再点一次确认，或点「取消都删除」
                      </template>
                      <template v-else>
                        将删除本组全部 {{ activeGroup.members.length }} 张 · 可释放
                        <b>{{ fmtSize(activeGroup.members.reduce((sum, m) => sum + m.size, 0)) }}</b>
                      </template>
                    </template>
                    <template v-else-if="pendingSel.del.length > 0">
                      将删除 {{ activeDelNames }} · 可释放 <b>{{ fmtSize(pendingSel.delBytes) }}</b> ·
                      {{ activeGroup.members.length === 2 ? '另一张保留' : '其余保留' }}
                    </template>
                    <template v-else-if="pendingSel.allKeep">
                      {{ countWord(activeGroup.members.length) }}都保留，本组将被跳过
                    </template>
                    <template v-else-if="pendingSel.keep.length > 0">
                      还有 {{ unresolvedCount }} 张没选：决定保留还是删除
                    </template>
                    <template v-else>
                      在下方选择保留 / 删除，或直接用「都保留」「都删除」
                    </template>
                  </div>
                  <div class="sm-actions">
                    <template v-if="!resultOfActive && !activeIgnored">
                      <button
                        type="button"
                        class="sm-btn ghost sm-ignorebtn"
                        data-sm-ignore
                        :disabled="!!busyId"
                        title="检测不准？标记为误报：只做标记，不删除、不隐藏，可随时取消忽略"
                        @click="ignoreActive"
                      >忽略误报</button>
                      <button
                        type="button"
                        class="sm-btn ghost"
                        data-sm-keep-both
                        :disabled="!!busyId"
                        @click="keepAll"
                      >都保留</button>
                      <button
                        type="button"
                        class="sm-btn ghost danger-ghost"
                        data-sm-del-both
                        :disabled="!!busyId"
                        @click="toggleAllDel"
                      >{{ delBothLabel }}</button>
                      <button
                        type="button"
                        class="sm-btn"
                        :class="applyKind"
                        data-sm-apply
                        :disabled="applyDisabled || !!busyId"
                        @click="apply"
                      >{{ applyLabel }}</button>
                    </template>
                    <template v-else-if="activeIgnored">
                      <button
                        type="button"
                        class="sm-btn ghost"
                        data-sm-unignore
                        :disabled="!!busyId"
                        @click="unignoreActive"
                      >取消忽略</button>
                      <button
                        type="button"
                        class="sm-btn ghost"
                        data-sm-ignored-next
                        :disabled="!!busyId || activeIndex < 0 || activeIndex >= visible.length - 1"
                        @click="navGroup(1)"
                      >下一组</button>
                    </template>
                    <button
                      v-else
                      type="button"
                      class="sm-btn ghost"
                      data-sm-redo
                      :disabled="!!busyId"
                      @click="undoActive"
                    >撤销本次处理</button>
                  </div>
                </footer>
              </div>

              <!-- 完成 / 空 / 错误 -->
              <div v-else class="sm-done" data-sm-done>
                <template v-if="doneView">
                  <div
                    class="sm-done-badge"
                    :class="{ ok: doneView.kind === 'allDone', err: doneView.kind === 'error' }"
                  >
                    <svg v-if="doneView.kind === 'error'" viewBox="0 0 32 32" fill="none">
                      <path d="M16 4.5l11.4 20H4.6L16 4.5z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" />
                      <path d="M16 12.5v6M16 22.2v.6" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" />
                    </svg>
                    <svg v-else-if="doneView.kind === 'allDone'" viewBox="0 0 32 32" fill="none">
                      <circle cx="16" cy="16" r="13.6" stroke="currentColor" stroke-width="1.6" opacity="0.42" />
                      <path d="M10 16.5l4.1 4.1 8-9" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
                    </svg>
                    <svg v-else viewBox="0 0 16 16" fill="none">
                      <rect x="1.8" y="4.4" width="8.6" height="8.6" rx="2.2" stroke="currentColor" stroke-width="1.2" />
                      <path d="M5.6 4.4V3.8A1.4 1.4 0 0 1 7 2.4h5.6a1.4 1.4 0 0 1 1.4 1.4V9.4a1.4 1.4 0 0 1-1.4 1.4h-.6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
                    </svg>
                  </div>

                  <template v-if="doneView.kind === 'error'">
                    <h3>扫描失败</h3>
                    <p>{{ doneView.text }}</p>
                    <div class="sm-done-acts">
                      <button type="button" class="sm-btn ghost" @click="close">关闭</button>
                      <button type="button" class="sm-btn primary" data-sm-retry @click="rescan">重试</button>
                    </div>
                  </template>

                  <template v-else-if="doneView.kind === 'empty'">
                    <h3>没有发现重复或相似图片</h3>
                    <p v-if="(similar.meta?.pending ?? 0) > 0" data-sm-empty-pending>
                      在「{{ similar.scopeLabel }}」中已比对 {{ similar.meta?.scanned ?? 0 }} 张；另有
                      <b>{{ similar.meta?.pending }}</b> 张暂时无法检测（文件缺失或无法解码）
                    </p>
                    <p v-else>在「{{ similar.scopeLabel }}」中已比对 {{ similar.meta?.scanned ?? 0 }} 张图片，没有发现重复或相似项</p>
                    <div class="sm-done-acts">
                      <button type="button" class="sm-btn ghost" data-sm-done-rescan @click="rescan">重新检测</button>
                      <button type="button" class="sm-btn primary" data-sm-done-close @click="close">完成</button>
                    </div>
                  </template>

                  <template v-else-if="doneView.kind === 'emptyFiltered'">
                    <h3>这一类没有重复项</h3>
                    <p>换个分类看看，或重新检测当前范围</p>
                  </template>

                  <template v-else-if="doneView.kind === 'pick'">
                    <h3>从左侧选择一组开始对比</h3>
                    <p>逐组确认要删除的图片，或整组保留</p>
                  </template>

                  <template v-else>
                    <h3>{{ stats.done === 0 && stats.ignored > 0 ? '全部标记为忽略' : filter === 'all' ? '全部处理完成' : '这一类已处理完' }}</h3>
                    <p data-sm-done-text>
                      已处理 {{ stats.done }} 组<template v-if="stats.ignored > 0"> · 已忽略 {{ stats.ignored }} 组</template> · 移入回收站 {{ stats.delCount }} 张<template v-if="stats.freed > 0"> · 释放 {{ fmtSize(stats.freed) }}</template>
                    </p>
                    <div class="sm-done-note">
                      <svg viewBox="0 0 14 14" fill="none"><path d="M2.4 3.8h9.2M5.4 3.8V2.6h3.2v1.2M3.6 3.8l.5 7.1h5.8l.5-7.1" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" /></svg>
                      删掉的素材都在回收站里，确认无误后可在那里彻底删除
                    </div>
                    <div class="sm-done-acts">
                      <button type="button" class="sm-btn ghost" data-sm-done-rescan @click="rescan">重新检测</button>
                      <button type="button" class="sm-btn primary" data-sm-done-close @click="close">完成并关闭</button>
                    </div>
                  </template>
                </template>
              </div>

              <!-- 轻提示 -->
              <Transition name="sm-toast">
                <div v-if="toast" class="sm-toast" data-sm-toast>
                  <span>{{ toast.text }}</span>
                  <button
                    v-if="toast.groupId"
                    type="button"
                    class="sm-undo"
                    data-sm-toast-undo
                    @click="undoFromToast"
                  >撤销</button>
                </div>
              </Transition>
            </section>
          </div>

          <SimilarCompare
            v-if="compareOpen && activeGroup"
            :members="activeGroup.members"
            :initial-a="compareA"
            :initial-b="compareB"
            :recommended="activeGroup.recommended"
            :locked="!!resultOfActive || activeIgnored"
            @close="closeCompare"
            @decide="onCompareDecide"
          />
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
/*
 * 组件内按钮不吃浏览器默认外观。
 * 应用全局没有 button reset（各组件自己写 border:0 / background:none），漏写这一句时，
 * 未显式重置 border/background 的按钮（筛选芯片、图标按钮）会露出系统灰底 + 立体边框。
 * 用 :where 把优先级压成 0，任何 `.sm-xxx` 类规则都能覆盖它。
 */
:where(.sm-root) button {
  margin: 0;
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  cursor: pointer;
}

/* ---------- 根与遮罩 ---------- */
.sm-root {
  position: fixed; inset: 0; z-index: 150;
  display: flex; align-items: center; justify-content: center;
}
.sm-scrim {
  position: absolute; inset: 0;
  background: var(--scrim);
  -webkit-backdrop-filter: blur(2px); backdrop-filter: blur(2px);
}
.sm-modal {
  position: relative; z-index: 1;
  width: min(1108px, calc(100vw - 44px));
  height: min(704px, calc(100vh - 44px));
  display: flex; flex-direction: column;
  background: var(--bg-panel);
  border: 1px solid var(--border);
  border-radius: 14px;
  box-shadow: var(--shadow-modal);
  overflow: hidden;
  transition: transform 0.22s cubic-bezier(0.2, 0.8, 0.3, 1);
}
.sm-fade-enter-active, .sm-fade-leave-active { transition: opacity 0.18s ease; }
.sm-fade-enter-from, .sm-fade-leave-to { opacity: 0; }
.sm-fade-enter-from .sm-modal { transform: translateY(8px) scale(0.985); }
.sm-fade-leave-to .sm-modal { transform: translateY(4px) scale(0.99); }

/* ---------- 头部 ---------- */
.sm-head {
  flex-shrink: 0;
  display: flex; align-items: center; gap: 14px;
  padding: 15px 16px 14px 20px;
  border-bottom: 1px solid var(--border);
}
.sm-title { display: flex; align-items: center; gap: 11px; min-width: 0; }
.sm-icon {
  width: 36px; height: 36px; flex: none;
  display: grid; place-items: center;
  border-radius: 10px;
  background: var(--accent-soft);
  border: 1px solid var(--accent-border);
  color: var(--accent);
}
.sm-icon svg { width: 18px; height: 18px; }
.sm-title-text { min-width: 0; }
.sm-title-text h2 { font-size: 15px; font-weight: 600; letter-spacing: 0.2px; }
.sm-title-text p {
  margin-top: 3px; font-size: 11.5px; color: var(--text-3);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
/*
 * 分类筛选：沿用设置面板 `.sp-seg` 的分段控件样式（整体外框 + 选中项 accent-soft 底 +
 * 文字变 text-1，不分隔线、不堆阴影），不另起一套胶囊 chip。
 */
.sm-filters {
  margin-left: auto; flex: none;
  display: flex;
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
  background: transparent;
}
.sm-chip {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 6px 12px;
  background: transparent;
  color: var(--text-2);
  font-size: 12px; font-family: var(--font);
  transition: background 0.15s ease, color 0.15s ease;
}
.sm-chip b { font-size: 11px; font-weight: 600; color: var(--text-3); font-variant-numeric: tabular-nums; }
.sm-chip:hover:not(.on) { color: var(--text-1); }
.sm-chip.on { background: var(--accent-soft); color: var(--text-1); }
.sm-chip.on b { color: var(--text-2); }
.sm-modal.is-scanning .sm-chip { opacity: 0.45; pointer-events: none; }

.sm-head-right { display: flex; align-items: center; gap: 2px; flex: none; }
/* 图标按钮对齐应用里 `.viewtoggle button` 的口径：无底无边、text-3、hover 才出 bg-hover */
.sm-iconbtn {
  width: 28px; height: 28px; border-radius: 6px;
  display: grid; place-items: center;
  color: var(--text-3);
  transition: background 0.15s ease, color 0.15s ease;
}
.sm-iconbtn:hover:not(:disabled) { background: var(--bg-hover); color: var(--text-1); }
.sm-iconbtn:disabled { opacity: 0.3; pointer-events: none; }
.sm-iconbtn svg { width: 15px; height: 15px; }
.sm-iconbtn.sm { width: 24px; height: 24px; border-radius: 6px; }
.sm-iconbtn.sm svg { width: 14px; height: 14px; }

.sm-veto {
  flex: none;
  height: 24px; padding: 0 9px;
  border: 1px solid var(--border);
  border-radius: 6px;
  font-size: 11px; font-family: var(--font);
  color: var(--text-3);
  background: transparent;
  transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
}
.sm-veto:hover:not(:disabled) { color: var(--text-1); background: var(--bg-hover); }
.sm-veto.on { color: var(--accent); border-color: var(--accent-border); background: var(--accent-soft); }
.sm-veto:disabled { opacity: 0.4; pointer-events: none; }

/* 左栏顶部：检测方式切换（沿用设置面板分段控件口径） */
.sm-modebar {
  flex-shrink: 0;
  display: flex;
  margin: 11px 12px 0;
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
}
.sm-modebtn {
  flex: 1;
  padding: 6px 0;
  background: transparent;
  color: var(--text-2);
  font-size: 12px; font-family: var(--font);
  transition: background 0.15s ease, color 0.15s ease;
}
.sm-modebtn:hover:not(.on):not(:disabled) { color: var(--text-1); }
.sm-modebtn.on { background: var(--accent-soft); color: var(--text-1); }
.sm-modebtn:disabled { opacity: 0.45; pointer-events: none; }

/* ---------- 主体布局 ---------- */
.sm-body {
  flex: 1; min-height: 0;
  display: grid;
  grid-template-columns: 292px minmax(0, 1fr);
}

/* ---------- 左列表 ---------- */
.sm-listwrap {
  display: flex; flex-direction: column; min-height: 0;
  border-right: 1px solid var(--border);
  background: var(--bg-panel);
}
.sm-progress {
  flex-shrink: 0;
  display: flex; align-items: baseline; justify-content: space-between;
  padding: 13px 16px 8px;
  font-size: 12px; color: var(--text-2);
}
.sm-progress b { color: var(--text-1); font-weight: 600; }
.sm-done-txt { font-size: 11.5px; color: var(--text-3); }
.sm-ignorelink {
  padding: 0;
  font-size: 11.5px;
  color: var(--text-3);
  text-decoration: underline dotted;
  text-underline-offset: 2px;
  transition: color 0.15s ease;
}
.sm-ignorelink:hover { color: var(--text-1); }
.sm-bar {
  flex-shrink: 0;
  height: 3px; margin: 0 16px 8px;
  border-radius: 99px; background: var(--track); overflow: hidden;
}
.sm-bar i {
  display: block; height: 100%; width: 0;
  border-radius: 99px; background: var(--accent);
  transition: width 0.32s ease;
}
.sm-list {
  flex: 1; min-height: 0;
  overflow-y: auto;
  padding: 2px 8px 10px;
  scrollbar-width: thin;
  scrollbar-color: var(--border) transparent;
}
.sm-li {
  width: 100%;
  display: flex; align-items: center; gap: 10px;
  padding: 8px 8px 8px 10px;
  border-radius: 10px; border: 1px solid transparent;
  text-align: left; position: relative;
  transition: background 0.15s ease;
}
.sm-li:hover { background: var(--bg-hover); }
.sm-li.active { background: var(--accent-soft); }
.sm-li.active::before {
  content: ""; position: absolute; left: 0; top: 10px; bottom: 10px;
  width: 2.5px; border-radius: 2px; background: var(--accent);
}
.sm-li-thumbs { position: relative; width: 50px; height: 36px; flex: none; }
.sm-li-thumbs img {
  position: absolute; top: 0; left: 0;
  width: 34px; height: 36px;
  object-fit: cover; border-radius: 7px;
  border: 2px solid var(--bg-panel);
  background: var(--bg-media);
  transition: opacity 0.2s ease;
}
.sm-li-thumbs img:nth-child(2) { left: 16px; }
.sm-li.done .sm-li-thumbs img { opacity: 0.5; }
/* 已忽略（误报）：组留在原位，只做灰化 + 虚线徽标，不隐藏、不划红线 */
.sm-li.ignored .sm-li-thumbs img { filter: grayscale(1); opacity: 0.48; }
.sm-li.ignored .sm-li-name { color: var(--text-3); }
.sm-li.ignored .sm-li-sub { opacity: 0.72; }
.sm-li.ignored.active { background: var(--bg-hover); }
.sm-li.ignored.active::before { background: var(--text-3); }
.sm-li-more {
  position: absolute; right: -6px; top: -5px;
  padding: 0 4px; min-width: 16px; height: 16px;
  display: grid; place-items: center;
  border-radius: 999px;
  background: var(--bg-raised); border: 1px solid var(--border);
  color: var(--text-2); font-size: 9.5px; font-style: normal; font-weight: 600;
}
.sm-li-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.sm-li-name {
  font-size: 12.5px; color: var(--text-1);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.sm-li.done .sm-li-name { color: var(--text-2); }
.sm-li-sub {
  font-size: 11px; color: var(--text-3);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.sm-pill {
  flex: none;
  padding: 2px 7px; border-radius: 999px;
  font-size: 10.5px; font-weight: 600; white-space: nowrap;
}
.sm-pill.del {
  background: color-mix(in srgb, var(--danger) 14%, transparent);
  color: var(--danger-text);
  border: 1px solid color-mix(in srgb, var(--danger) 48%, transparent);
}
.sm-pill.kept {
  background: var(--accent-soft); color: var(--text-1);
  border: 1px solid var(--accent-border);
}
.sm-pill.ignored {
  display: inline-flex; align-items: center; gap: 3px;
  padding: 2px 6px;
  background: var(--bg-input);
  color: var(--text-3);
  border: 1px dashed var(--border-strong, var(--border));
  font-weight: 500;
}
.sm-pill.ignored svg { width: 11px; height: 11px; flex: none; }
.sm-empty { padding: 28px 12px; text-align: center; font-size: 12px; color: var(--text-3); }

/* 骨架 */
.sm-sk { display: flex; align-items: center; gap: 10px; padding: 8px 10px; }
.sm-sk i {
  display: block; border-radius: 6px;
  background: linear-gradient(90deg, var(--bg-hover) 25%, var(--bg-raised) 40%, var(--bg-hover) 60%);
  background-size: 400% 100%;
  animation: sm-shimmer 1.3s ease infinite;
}
.sm-sk .s1 { width: 50px; height: 36px; border-radius: 8px; flex: none; }
.sm-sk .s2 { height: 10px; width: 78%; }
.sm-sk .s3 { height: 8px; width: 46%; margin-top: 7px; }
.sm-sk > div { flex: 1; }
@keyframes sm-shimmer { 0% { background-position: 100% 0; } 100% { background-position: 0 0; } }

/* ---------- 右主区 ---------- */
.sm-main { position: relative; min-width: 0; min-height: 0; overflow: hidden; display: flex; flex-direction: column; }
.sm-compare { flex: 1; min-height: 0; display: flex; flex-direction: column; }

.sm-cmp-head {
  flex-shrink: 0;
  display: flex; align-items: center; gap: 9px;
  padding: 15px 20px 0;
}
.sm-index { font-size: 12px; color: var(--text-3); font-variant-numeric: tabular-nums; }
.sm-kind {
  padding: 2px 8px; border-radius: 999px;
  font-size: 11px; font-weight: 600; letter-spacing: 0.2px;
}
.sm-kind.near {
  background: var(--accent-soft); color: var(--text-1);
  border: 1px solid var(--accent-border);
}
.sm-kind.exact {
  background: color-mix(in srgb, var(--danger) 14%, transparent);
  color: var(--danger-text);
  border: 1px solid color-mix(in srgb, var(--danger) 48%, transparent);
}
.sm-igbadge {
  padding: 2px 8px; border-radius: 999px;
  background: var(--bg-input);
  border: 1px dashed var(--border-strong, var(--border));
  color: var(--text-3);
  font-size: 11px; font-weight: 600; letter-spacing: 0.2px;
  white-space: nowrap;
}
.sm-sim { font-size: 12px; color: var(--text-2); }
.sm-cmp-open {
  flex: none;
  display: inline-flex; align-items: center; gap: 5px;
  height: 26px; padding: 0 10px;
  margin-left: 4px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: transparent;
  color: var(--text-2);
  font-size: 11.5px; font-family: var(--font);
  transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
}
.sm-cmp-open:hover { background: var(--bg-hover); color: var(--text-1); border-color: var(--border-strong, var(--border)); }
.sm-cmp-open svg { width: 13px; height: 13px; }
/* 卡片上的「对比」小按钮：压在图片右下角，需盖过 is-del 的 .sm-veil */
.sm-card-cmp {
  position: absolute; right: 8px; bottom: 8px; z-index: 4;
  width: 24px; height: 24px;
  display: grid; place-items: center;
  border-radius: 7px;
  background: rgba(12, 12, 14, 0.62);
  color: #f2f3f5;
  -webkit-backdrop-filter: blur(4px); backdrop-filter: blur(4px);
  transition: background 0.15s ease, transform 0.15s ease;
}
.sm-card-cmp:hover { background: rgba(12, 12, 14, 0.86); transform: scale(1.06); }
.sm-card-cmp svg { width: 13px; height: 13px; }
.sm-nav { margin-left: auto; display: flex; gap: 2px; }

.sm-metrics {
  flex-shrink: 0;
  display: flex; flex-wrap: wrap; gap: 6px;
  padding: 10px 20px 0;
}
.sm-metric {
  padding: 3px 9px; border-radius: 999px;
  background: var(--bg-input);
  border: 1px solid var(--border-soft);
  font-size: 11.5px; color: var(--text-2);
  white-space: nowrap;
}
.sm-metric b { font-weight: 600; color: var(--text-1); font-variant-numeric: tabular-nums; }

.sm-scroll {
  flex: 1; min-height: 0;
  overflow-y: auto;
  padding: 14px 20px 10px;
  scrollbar-width: thin;
  scrollbar-color: var(--border) transparent;
}
.sm-cards {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
}
.sm-cards.many { grid-template-columns: repeat(auto-fill, minmax(206px, 1fr)); }

.sm-card {
  display: flex; flex-direction: column;
  border-radius: 12px;
  background: var(--bg-raised);
  border: 1px solid var(--border);
  overflow: hidden;
  transition: border-color 0.18s ease, box-shadow 0.18s ease;
}
.sm-card.is-keep {
  border-color: var(--accent-border);
  box-shadow: 0 0 0 1px var(--accent-border);
}
.sm-card.is-del {
  border-color: color-mix(in srgb, var(--danger) 60%, transparent);
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--danger) 60%, transparent);
}
/* 已忽略（误报）：虚线边框 + 去饱和 + 居中灰胶囊印章；不删除、不隐藏，不做红色处理 */
.sm-card.is-ignored {
  border-style: dashed;
  border-color: var(--border-strong, var(--border));
  background: var(--bg-panel);
}
.sm-card.is-ignored .sm-media img { filter: grayscale(0.95) brightness(0.86); }
.sm-ignored-veil {
  position: absolute; inset: 0; z-index: 2;
  display: flex; align-items: center; justify-content: center;
  background: color-mix(in srgb, var(--bg-panel) 18%, transparent);
  pointer-events: none;
}
.sm-ignored-stamp {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 6px 13px;
  border-radius: 999px;
  background: rgba(18, 18, 20, 0.66);
  border: 1px dashed rgba(255, 255, 255, 0.46);
  color: #eef0f3;
  font-size: 12px; font-weight: 600; letter-spacing: 0.3px;
  white-space: nowrap;
  -webkit-backdrop-filter: blur(4px); backdrop-filter: blur(4px);
}
.sm-ignored-stamp svg { width: 13px; height: 13px; flex: none; }
.sm-compare.is-ignored .sm-seg { opacity: 0.45; }

.sm-media {
  position: relative; flex: none;
  height: clamp(184px, 33vh, 282px);
  background: radial-gradient(
    120% 90% at 50% 0%,
    color-mix(in srgb, var(--bg-raised) 70%, var(--bg-media)),
    var(--bg-media)
  );
  overflow: hidden;
}
.sm-cards.many .sm-media { height: clamp(130px, 22vh, 200px); }
.sm-media img {
  display: block; width: 100%; height: 100%;
  object-fit: contain;
  transition: filter 0.25s ease, transform 0.4s ease;
}
.sm-card:not(.is-del):hover .sm-media img { transform: scale(1.015); }
.sm-card.is-del .sm-media img { filter: grayscale(0.82) brightness(0.56) contrast(0.95); }
.sm-card.is-ignored:hover .sm-media img { transform: none; }
.sm-media-fallback {
  position: absolute; inset: 0;
  display: grid; place-items: center;
  font-size: 12px; color: var(--text-3);
}

.sm-side {
  position: absolute; left: 10px; top: 10px;
  min-width: 24px; height: 22px; padding: 0 7px;
  display: grid; place-items: center;
  border-radius: 7px;
  background: rgba(12, 12, 14, 0.66);
  color: #f4f5f7;
  font-size: 11px; font-weight: 700; letter-spacing: 0.4px;
  -webkit-backdrop-filter: blur(4px); backdrop-filter: blur(4px);
}
.sm-reco {
  position: absolute; right: 10px; top: 10px;
  padding: 3px 9px; border-radius: 999px;
  background: var(--accent); color: var(--on-accent);
  font-size: 11px; font-weight: 700;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.28);
}
.sm-veil {
  position: absolute; inset: 0;
  display: flex; align-items: center; justify-content: center;
  background: color-mix(in srgb, var(--danger) 18%, transparent);
  opacity: 0; pointer-events: none;
  transition: opacity 0.2s ease;
}
.sm-card.is-del .sm-veil { opacity: 1; }
.sm-veil-pill {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 6px 12px; border-radius: 999px;
  background: rgba(12, 12, 14, 0.74);
  color: #f4f5f7;
  font-size: 12px; font-weight: 600;
  white-space: nowrap;
  -webkit-backdrop-filter: blur(4px); backdrop-filter: blur(4px);
}
.sm-veil-pill svg { width: 13px; height: 13px; }

.sm-info { flex: 1; display: flex; flex-direction: column; padding: 11px 13px 13px; min-width: 0; }
.sm-name {
  font-size: 13px; font-weight: 600; color: var(--text-1);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.sm-path {
  margin-top: 3px;
  font-size: 11.5px; color: var(--text-3);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.sm-meta { list-style: none; display: flex; flex-wrap: wrap; gap: 5px; margin-top: 9px; }
.sm-meta li {
  padding: 2px 7px; border-radius: 6px;
  background: var(--bg-input);
  border: 1px solid var(--border-soft);
  font-size: 11.5px; color: var(--text-2);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.sm-meta li:first-child { color: var(--text-1); font-weight: 500; }

.sm-seg { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin-top: auto; padding-top: 11px; }
.sm-segbtn {
  height: 32px; border-radius: 8px;
  display: inline-flex; align-items: center; justify-content: center; gap: 5px;
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-2);
  font-size: 12.5px;
  transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}
.sm-segbtn svg { width: 13px; height: 13px; }
.sm-segbtn:hover:not(:disabled) { background: var(--bg-hover); color: var(--text-1); }
.sm-segbtn.keep.on {
  background: var(--accent-soft); border-color: var(--accent-border);
  color: var(--text-1); font-weight: 600;
}
.sm-segbtn.del.on {
  background: color-mix(in srgb, var(--danger) 14%, transparent);
  border-color: color-mix(in srgb, var(--danger) 55%, transparent);
  color: var(--danger-text); font-weight: 600;
}
.sm-segbtn:disabled { pointer-events: none; }

.sm-warn {
  display: flex; align-items: center; gap: 8px;
  margin-top: 12px; padding: 9px 12px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--danger) 14%, transparent);
  border: 1px solid color-mix(in srgb, var(--danger) 48%, transparent);
  color: var(--danger-text);
  font-size: 12px;
}
.sm-warn svg { width: 14px; height: 14px; flex: none; }

.sm-foot {
  flex-shrink: 0;
  display: flex; align-items: center; gap: 12px;
  padding: 13px 20px;
  border-top: 1px solid var(--border-soft);
  background: var(--bg-panel);
}
.sm-sum { flex: 1; min-width: 0; font-size: 12.5px; color: var(--text-2); line-height: 1.5; }
.sm-sum b { color: var(--text-1); font-weight: 600; font-variant-numeric: tabular-nums; }
.sm-sum b.danger-ink { color: var(--danger-text); }
.sm-actions { display: flex; align-items: center; gap: 8px; flex: none; }

.sm-btn {
  height: 34px; padding: 0 14px;
  display: inline-flex; align-items: center; gap: 6px;
  border-radius: 8px; border: 1px solid transparent;
  font-size: 13px; white-space: nowrap;
  transition: background 0.15s ease, filter 0.15s ease, color 0.15s ease, border-color 0.15s ease;
}
.sm-btn.ghost { border-color: var(--border); color: var(--text-2); background: transparent; }
.sm-btn.ghost:hover:not(:disabled) { background: var(--bg-hover); color: var(--text-1); }
.sm-btn.ghost.sm-ignorebtn { color: var(--text-3); }
.sm-btn.ghost.sm-ignorebtn:hover:not(:disabled) { color: var(--text-1); }
.sm-btn.ghost.danger-ghost {
  color: var(--danger-text);
  border-color: color-mix(in srgb, var(--danger) 36%, transparent);
}
.sm-btn.ghost.danger-ghost:hover:not(:disabled) {
  background: color-mix(in srgb, var(--danger) 14%, transparent);
  color: var(--danger-text);
}
.sm-btn.primary { background: var(--accent); color: var(--on-accent); font-weight: 600; }
.sm-btn.primary:hover:not(:disabled) { background: var(--accent-hover); filter: var(--hover-lift); }
.sm-btn.danger { background: var(--danger); color: var(--on-danger); font-weight: 600; }
.sm-btn.danger:hover:not(:disabled) { background: var(--danger-hover); filter: var(--hover-lift-danger); }
.sm-btn:disabled { opacity: 0.38; pointer-events: none; }

/* ---------- 扫描覆盖层 ---------- */
.sm-scan {
  position: absolute; inset: 0; z-index: 3;
  background: var(--bg-panel);
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  padding: 24px; text-align: center;
}
.sm-ring {
  width: 46px; height: 46px; border-radius: 50%;
  border: 2px solid var(--track);
  border-top-color: var(--accent);
  animation: sm-spin 0.9s linear infinite;
}
@keyframes sm-spin { to { transform: rotate(360deg); } }
.sm-scan-title { margin-top: 16px; font-size: 14px; font-weight: 600; color: var(--text-1); }
.sm-scan-sub { margin-top: 6px; font-size: 12px; color: var(--text-3); }
.sm-scan-bar {
  width: min(300px, 72%); height: 3px; margin-top: 16px;
  border-radius: 99px; background: var(--track); overflow: hidden;
  position: relative;
}
.sm-scan-bar i {
  position: absolute; top: 0; left: 0; height: 100%; width: 38%;
  border-radius: 99px; background: var(--accent);
  animation: sm-indet 1.15s ease-in-out infinite;
}
/* 指纹补算阶段：确定进度（宽度按 done/total） */
.sm-scan-bar i.det {
  position: static; display: block; width: 0;
  animation: none;
  transition: width 0.18s ease;
}
@keyframes sm-indet {
  0% { left: -38%; }
  100% { left: 100%; }
}

/* ---------- AI 组件安装引导 ---------- */
.sm-install-ico {
  width: 52px; height: 52px; border-radius: 14px;
  display: grid; place-items: center;
  background: var(--accent-soft);
  border: 1px solid var(--accent-border);
  color: var(--accent);
}
.sm-install-ico svg { width: 24px; height: 24px; }
.sm-install .sm-scan-sub { max-width: 440px; line-height: 1.7; }
.sm-install-acts { display: flex; gap: 10px; margin-top: 20px; }
.sm-install-prog { width: min(320px, 78%); margin-top: 18px; }
.sm-install-prog .sm-scan-bar { width: 100%; margin-top: 0; }
.sm-install-sub { margin-top: 9px; font-size: 12px; color: var(--text-2); font-variant-numeric: tabular-nums; }
.sm-install-err {
  margin-top: 14px; max-width: 450px;
  font-size: 12px; color: #d64545;
  word-break: break-word;
}

/* ---------- 完成 / 空态 ---------- */
.sm-done {
  position: absolute; inset: 0; z-index: 2;
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  padding: 24px; text-align: center;
  background: var(--bg-panel);
}
.sm-done-badge {
  width: 64px; height: 64px; border-radius: 50%;
  display: grid; place-items: center;
  background: var(--bg-input);
  border: 1px solid var(--border);
  color: var(--text-3);
}
.sm-done-badge.ok {
  background: var(--accent-soft); border-color: var(--accent-border); color: var(--accent);
}
.sm-done-badge.err {
  background: color-mix(in srgb, var(--danger) 14%, transparent);
  border-color: color-mix(in srgb, var(--danger) 48%, transparent);
  color: var(--danger-text);
}
.sm-done-badge svg { width: 42px; height: 42px; }
.sm-done-badge svg[viewBox="0 0 16 16"] { width: 26px; height: 26px; }
.sm-done h3 { margin-top: 16px; font-size: 17px; font-weight: 600; }
.sm-done p { margin-top: 7px; font-size: 12.5px; color: var(--text-2); }
.sm-done-note {
  margin-top: 14px; padding: 7px 12px;
  display: inline-flex; align-items: center; gap: 7px;
  border-radius: 9px;
  background: var(--bg-input);
  border: 1px solid var(--border-soft);
  font-size: 11.5px; color: var(--text-3);
}
.sm-done-note svg { width: 13px; height: 13px; flex: none; }
.sm-done-acts { margin-top: 20px; display: flex; gap: 8px; }

/* ---------- 轻提示 ---------- */
.sm-toast {
  position: absolute; left: 50%; bottom: 80px; z-index: 6;
  transform: translateX(-50%);
  display: flex; align-items: center; gap: 12px;
  padding: 9px 10px 9px 14px;
  border-radius: 10px;
  background: var(--bg-raised);
  border: 1px solid var(--border);
  box-shadow: var(--shadow-pop);
  font-size: 12.5px; color: var(--text-1);
  white-space: nowrap;
}
.sm-toast-enter-active, .sm-toast-leave-active { transition: opacity 0.2s ease, transform 0.22s ease; }
.sm-toast-enter-from, .sm-toast-leave-to { opacity: 0; transform: translateX(-50%) translateY(8px); }
.sm-undo {
  padding: 3px 10px; border-radius: 7px;
  background: var(--accent-soft);
  border: 1px solid var(--accent-border);
  color: var(--text-1);
  font-size: 12px; font-weight: 600;
}
.sm-undo:hover { background: color-mix(in srgb, var(--accent) 26%, transparent); }
</style>
