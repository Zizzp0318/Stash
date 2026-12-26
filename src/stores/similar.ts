/**
 * 重复 / 相似图片（相似图弹窗）的渲染层状态。
 *
 * 检测是**独立任务**（不再等缩略图回填顺带算指纹）：点「查找重复」时按「当前所在位置」确定范围——
 * 在文件夹里 = 该文件夹整棵子树；在「所有素材」= 全库。打开弹窗即触发：
 *   ① 主进程补算范围内缺失的 pHash/dHash（进度走 `similar:progress`）；
 *   ② 按同一范围分组返回。
 * 同一范围在一次会话里检测过就复用结果（处理记录也在）；切范围 / 重新检测 / 换库才清空重跑。
 *
 * 删除走既有回收站（`asset.trash`），撤销走 `asset.restore` —— 不另造删除链路。
 */
import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import { useAssetStore } from './assets'
import { useLibraryStore } from './library'
import type {
  StashSimilarGroup,
  StashSimilarMode,
  StashSimilarProgress,
  StashSimilarScanResult,
  StashSimilarWorkerProgress,
  StashSimilarWorkerStatus
} from '../env'

export interface SimilarResult {
  /** 已移入回收站的 member id */
  del: number[]
  /** 保留（或推荐保留）的 member id */
  keep: number[]
  /** 本组释放的字节数（只算 del 的成员） */
  freed: number
  at: number
}

export interface SimilarMeta {
  scanned: number
  pending: number
  oversized: number
  tookMs: number
  thresholds: { p: number; d: number; cosine?: number }
}

export const useSimilarStore = defineStore('similar', () => {
  /** 弹窗开关 */
  const open = ref(false)
  /** 检测中（补指纹 + 分组；只在弹窗内有意义） */
  const scanning = ref(false)
  /** 当前范围是否已完成过一次检测 */
  const scanned = ref(false)
  const error = ref<string | null>(null)
  const groups = ref<StashSimilarGroup[]>([])
  const results = ref<Record<string, SimilarResult>>({})
  /**
   * 被标记为「误报 / 忽略」的组签名集合。只做标记：组仍在列表原位显示（灰化 + 徽标），
   * 不删除文件、不隐藏、不计入待处理；签名按成员内容 hash + 检测方式生成并持久到 localStorage，
   * 重新检测到同一批图时自动恢复忽略标记。
   */
  const IGNORE_KEY = 'stash.similar.ignored.v1'
  function loadIgnored(): Set<string> {
    try {
      const raw = localStorage.getItem(IGNORE_KEY)
      const arr = raw ? JSON.parse(raw) : []
      return new Set(Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : [])
    } catch {
      return new Set()
    }
  }
  const ignoredKeys = ref<Set<string>>(loadIgnored())
  const meta = ref<SimilarMeta | null>(null)
  /** 当前检测范围：null = 全库（所有素材）；数字 = 该文件夹及其子文件夹 */
  const scopeFolderId = ref<number | null>(null)
  const scopeLabel = ref('所有素材')
  /** 指纹补算 / AI 特征提取进度（扫描遮罩的进度条用） */
  const progress = ref<StashSimilarProgress | null>(null)
  /** 检测方式：hash = 感知指纹（默认）；cnn = imagededup MobileNetV3 特征 */
  const mode = ref<StashSimilarMode>('hash')
  /** CNN 模式下是否用颜色签名否决配色差太大的候选（默认开） */
  const colorVeto = ref(true)
  /** 结构模式（AntiDupl 风格）的差异百分比阈值（1 / 3 / 6 三档） */
  const structDiff = ref(3)
  /** AI 检测组件状态（未查到时为 null） */
  const workerStatus = ref<StashSimilarWorkerStatus | null>(null)
  /** 组件安装进度 */
  const workerProgress = ref<StashSimilarWorkerProgress | null>(null)
  const installing = ref(false)
  const workerError = ref<string | null>(null)

  /** 同一时刻只允许一轮检测 */
  let inflight: Promise<void> | null = null
  /** 检测途中范围/方式被切换：等在途的一轮收尾后按新配置自动重跑 */
  let wantRestart = false

  if (typeof window !== 'undefined' && window.stash?.similar?.onProgress) {
    window.stash.similar.onProgress((d) => {
      progress.value = d
    })
    window.stash.similar.onWorkerProgress((d) => {
      const p = d as StashSimilarWorkerProgress
      workerProgress.value = p
      if (p.phase === 'error') workerError.value = p.error ?? '组件安装失败'
    })
  }

  /** CNN 模式但组件没装：弹窗显示安装引导而不是扫描遮罩 */
  const workerBlocked = computed(
    () => mode.value === 'cnn' && workerStatus.value !== null && !workerStatus.value.installed
  )

  async function refreshWorkerStatus(): Promise<void> {
    try {
      const r = await window.stash.similar.workerStatus()
      if (r.ok && r.data) workerStatus.value = r.data
    } catch (e) {
      workerError.value = String((e as Error)?.message ?? e)
    }
  }

  function persistIgnored(): void {
    try {
      localStorage.setItem(IGNORE_KEY, JSON.stringify([...ignoredKeys.value]))
    } catch {
      /* 存不下（配额/隐私模式）就只在本次会话生效 */
    }
  }
  /** 组签名：检测方式 + 成员内容 hash（无 hash 退化为 id）。同一批图重新扫到仍能匹配上 */
  function groupKey(g: StashSimilarGroup): string {
    const parts = g.members
      .map((m) => m.hash || `#${m.id}`)
      .slice()
      .sort()
    return `${mode.value}|${parts.join(',')}`
  }
  function isIgnored(g: StashSimilarGroup): boolean {
    return ignoredKeys.value.has(groupKey(g))
  }
  function ignoreGroup(g: StashSimilarGroup): void {
    const next = new Set(ignoredKeys.value)
    next.add(groupKey(g))
    ignoredKeys.value = next
    persistIgnored()
  }
  function unignoreGroup(g: StashSimilarGroup): void {
    const next = new Set(ignoredKeys.value)
    next.delete(groupKey(g))
    ignoredKeys.value = next
    persistIgnored()
  }
  /**
   * 清除忽略标记。`targets` = 只清这批分组对应的签名（「已忽略 N」按钮的 N 只数当前结果集，
   * 点击范围必须与计数一致 —— 不能把其它检测方式 / 其它库 / 其它范围的忽略标记一起抹掉）；
   * 不传 = 清空全部（留给「恢复全部」类入口/测试）。返回实际清除的签名数。
   */
  function clearIgnored(targets?: StashSimilarGroup[]): number {
    if (!targets) {
      const n = ignoredKeys.value.size
      ignoredKeys.value = new Set()
      try {
        localStorage.removeItem(IGNORE_KEY)
      } catch {
        /* ignore */
      }
      return n
    }
    const keys = new Set(targets.map((g) => groupKey(g)).filter((k) => ignoredKeys.value.has(k)))
    if (!keys.size) return 0
    const next = new Set(ignoredKeys.value)
    for (const k of keys) next.delete(k)
    ignoredKeys.value = next
    if (next.size) persistIgnored()
    else {
      try {
        localStorage.removeItem(IGNORE_KEY)
      } catch {
        /* ignore */
      }
    }
    return keys.size
  }
  /** 当前结果里被忽略的组数 */
  const ignoredCount = computed(() => groups.value.filter((g) => isIgnored(g)).length)

  /** 工具栏按钮角标：当前范围内、本次会话尚未处理的组数（忽略的误报组不算待处理） */
  const pendingGroups = computed(
    () => groups.value.filter((g) => !results.value[g.id] && !isIgnored(g)).length
  )

  async function fetchScan(): Promise<void> {
    const r = await window.stash.similar.scan({
      folderId: scopeFolderId.value,
      mode: mode.value,
      colorVeto: colorVeto.value,
      structDiff: structDiff.value
    })
    if (!r.ok || !r.data) {
      error.value = r.error ?? '检测失败'
      scanned.value = true
      return
    }
    applyScan(r.data)
  }

  function applyScan(d: StashSimilarScanResult): void {
    groups.value = d.groups
    results.value = {}
    meta.value = {
      scanned: d.scanned,
      pending: d.pending,
      oversized: d.oversized,
      tookMs: d.tookMs,
      thresholds: d.thresholds
    }
    // 服务端会回报本次实际模式（防御：若组件缺失 etc. 由上层错误处理）
    scanned.value = true
    error.value = null
  }

  function clearResults(): void {
    groups.value = []
    results.value = {}
    meta.value = null
    error.value = null
    scanned.value = false
  }

  /**
   * 检测当前范围（补指纹 + 分组）。`spinner` 只在弹窗打开时拉遮罩；
   * 已有在途检测时直接复用（不会并发跑两轮）。
   */
  function scan(spinner = true): Promise<void> {
    if (inflight) return inflight
    const p = (async () => {
      wantRestart = false
      if (mode.value === 'cnn') {
        if (!workerStatus.value) await refreshWorkerStatus()
        if (!workerStatus.value?.installed) {
          // 组件缺失：不进入扫描态，弹窗里显示安装引导
          // ⚠️ 这里提前 return；inflight 的复位**不**写在这个 async 体内的 finally —— 见下方 finally 链
          scanned.value = false
          return
        }
      }
      if (spinner && open.value) scanning.value = true
      progress.value = { done: 0, total: 0, phase: 'fingerprint' }
      try {
        await fetchScan()
      } catch (e) {
        error.value = String((e as Error)?.message ?? e)
        scanned.value = true
      } finally {
        scanning.value = false
      }
    })()
    inflight = p
    /*
     * 收尾挂在**赋值 inflight 之后**的 finally 链上（不能写在上面 async 体的 finally 里）：
     * 旧实现在「CNN 模式组件未安装」的提前 return 处跳过了 `inflight = null` ——
     * 切库 reset() 后重开弹窗会再走一次这条提前 return，inflight 从此永远非空；
     * 之后点「指纹检测 / 结构比对」全被 setMode 开头的 `if (inflight) return` 吞掉（按钮没反应）。
     * 挂在外层保证任何出口（提前 return / 抛错 / 正常完成）都会复位，再处理「检测中切了范围」的续跑。
     */
    void p
      .catch(() => {
        /* 错误已写进 error；这里只防未处理拒绝 */
      })
      .finally(() => {
        if (inflight === p) inflight = null
        if (wantRestart && open.value) {
          wantRestart = false
          clearResults()
          void scan(true)
        }
      })
    return p
  }

  /** 切换检测方式（手动）。换方式清空本轮结果，组件已装则立即重扫 */
  async function setMode(m: StashSimilarMode): Promise<void> {
    if (m === mode.value || inflight) return
    mode.value = m
    error.value = null
    workerError.value = null
    clearResults()
    progress.value = null
    await refreshWorkerStatus()
    if (m === 'cnn' && !workerStatus.value?.installed) return
    await scan(true)
  }

  /** 开关 CNN 模式下的颜色签名否决（已检测过则立刻按新设置重扫，向量已缓存很快） */
  async function setColorVeto(v: boolean): Promise<void> {
    if (v === colorVeto.value || inflight) return
    colorVeto.value = v
    if (mode.value === 'cnn' && scanned.value) {
      clearResults()
      await scan(true)
    }
  }

  /** 切换结构比对的差异阈值（1% / 3% / 6%）；已检测过则立刻重扫（g32 已缓存，很快） */
  async function setStructDiff(v: number): Promise<void> {
    if (v === structDiff.value || inflight) return
    structDiff.value = v
    if (mode.value === 'struct' && scanned.value) {
      clearResults()
      await scan(true)
    }
  }

  /** 安装 AI 检测组件（默认从 GitHub Release 下载；`fromFile` 走本地 zip 选择框） */
  async function installWorker(fromFile = false): Promise<void> {
    if (installing.value) return
    installing.value = true
    workerError.value = null
    workerProgress.value = { phase: fromFile ? 'extract' : 'download', percent: 0 }
    try {
      const r = fromFile
        ? await window.stash.similar.installWorkerFromFile()
        : await window.stash.similar.installWorker()
      if (!r.ok) {
        workerError.value = r.error ?? '组件安装失败'
        return
      }
      if (r.data) workerStatus.value = r.data
      if (r.data?.installed && open.value && mode.value === 'cnn') {
        clearResults()
        // 不在这里 await：让 installing 立刻复位，扫描态由 scanning 接管
        void scan(true)
      }
    } catch (e) {
      workerError.value = String((e as Error)?.message ?? e)
    } finally {
      installing.value = false
      workerProgress.value = null
    }
  }

  /** 换库 / 关库：整份状态清空（由 GalleryGrid 监听库变化调用） */
  function reset(): void {
    inflight = null
    wantRestart = false
    open.value = false
    scanning.value = false
    scanned.value = false
    error.value = null
    groups.value = []
    results.value = {}
    meta.value = null
    scopeFolderId.value = null
    scopeLabel.value = '所有素材'
    progress.value = null
    error.value = null
    workerError.value = null
    workerProgress.value = null
    installing.value = false
  }

  /**
   * 打开弹窗：范围跟着当前所在位置（文件夹 → 该文件夹整棵子树；所有素材 → 全库）。
   * 同一范围已检测过就复用本次会话的结果（处理记录也在）；切了范围就清空重新检测。
   */
  function openModal(folderId: number | null = null, label = '所有素材'): void {
    open.value = true
    const fid = typeof folderId === 'number' && Number.isInteger(folderId) ? folderId : null
    const changed = scopeFolderId.value !== fid
    scopeFolderId.value = fid
    scopeLabel.value = label || '所有素材'
    void refreshWorkerStatus()
    if (changed) {
      clearResults()
      if (inflight) {
        wantRestart = true
        return
      }
      void scan(true)
      return
    }
    if (!scanned.value && !inflight) void scan(true)
  }

  function closeModal(): void {
    open.value = false
  }

  /** 重新检测当前范围（清空本次会话的处理记录） */
  function rescan(): Promise<void> {
    if (inflight) return inflight
    clearResults()
    return scan(true)
  }

  /** 删除 / 还原后同步侧栏计数与背后的画廊（弹窗开着时底下的界面也不能停在旧数据） */
  async function refreshAfterChange(): Promise<void> {
    const lib = useLibraryStore()
    const assets = useAssetStore()
    await Promise.all([lib.loadMeta(), assets.refresh({ keepDepth: true })])
  }

  /**
   * 提交一组：`delIds` 移入回收站（可还原），然后把结果记进会话。
   * 有失败项就整组不记账并返回错误（组保持待处理，重测会拿到磁盘真实状态）。
   */
  async function commit(
    groupId: string,
    delIds: number[],
    keepIds: number[]
  ): Promise<{ ok: boolean; error?: string }> {
    const g = groups.value.find((x) => x.id === groupId)
    if (!g) return { ok: false, error: '该组已失效，请重新检测' }
    if (delIds.length) {
      const r = await window.stash.asset.trash(delIds)
      if (!r.ok) return { ok: false, error: r.error ?? '移入回收站失败' }
      const failed = r.data?.failed ?? []
      if (failed.length) {
        await refreshAfterChange()
        return { ok: false, error: `${failed.length} 项失败（${failed[0].name}：${failed[0].error}）` }
      }
    }
    const delSet = new Set(delIds)
    const freed = g.members.reduce((s, m) => s + (delSet.has(m.id) ? m.size : 0), 0)
    results.value = {
      ...results.value,
      [groupId]: { del: delIds.slice(), keep: keepIds.slice(), freed, at: Date.now() }
    }
    if (delIds.length) await refreshAfterChange()
    return { ok: true }
  }

  /** 撤销一组：已删的从回收站还原，只保留的仅抹掉记账 */
  async function undo(groupId: string): Promise<{ ok: boolean; error?: string }> {
    const res = results.value[groupId]
    if (!res) return { ok: true }
    if (res.del.length) {
      // ⚠️ `.slice()` 必须：`res` 是 Pinia 响应式代理，代理数组过不了 IPC 的结构化克隆
      // （直接传会抛 "An object could not be cloned."）
      const r = await window.stash.asset.restore(res.del.slice())
      if (!r.ok) return { ok: false, error: r.error ?? '还原失败' }
      const failed = r.data?.failed ?? []
      if (failed.length) {
        await refreshAfterChange()
        return { ok: false, error: `${failed.length} 项还原失败（${failed[0].name}：${failed[0].error}）` }
      }
      await refreshAfterChange()
    }
    const next = { ...results.value }
    delete next[groupId]
    results.value = next
    return { ok: true }
  }

  return {
    open,
    scanning,
    scanned,
    error,
    groups,
    results,
    meta,
    scopeFolderId,
    scopeLabel,
    progress,
    pendingGroups,
    ignoredKeys,
    ignoredCount,
    groupKey,
    isIgnored,
    ignoreGroup,
    unignoreGroup,
    clearIgnored,
    mode,
    colorVeto,
    structDiff,
    workerStatus,
    workerProgress,
    installing,
    workerError,
    workerBlocked,
    scan,
    rescan,
    reset,
    openModal,
    closeModal,
    setMode,
    setColorVeto,
    setStructDiff,
    installWorker,
    refreshWorkerStatus,
    commit,
    undo
  }
})
