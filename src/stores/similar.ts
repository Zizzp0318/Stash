/**
 * 重复 / 相似图片（相似图弹窗）的渲染层状态。
 *
 * 数据流：
 *   开库后 `hydrate()` 静默扫一次 → 只为了让工具栏「查找重复」按钮上的角标尽早显示；
 *   点开弹窗若还没扫过则带扫描遮罩扫一次；「重新扫描」随时可重来。
 *
 * 扫描结果只保存在**本次会话内存**里（不落库）：命中判定依赖指纹，重扫只要几十毫秒；
 * 一组处理后记在 `results`（del / keep / freed），其余组仍是待处理。
 * 删除走既有回收站（`asset.trash`），撤销走 `asset.restore` —— 不另造删除链路。
 */
import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import { useAssetStore } from './assets'
import { useLibraryStore } from './library'
import type { StashSimilarGroup, StashSimilarScanResult } from '../env'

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
  thresholds: { p: number; d: number }
}

export const useSimilarStore = defineStore('similar', () => {
  /** 弹窗开关 */
  const open = ref(false)
  /** 扫描中（只在弹窗内有意义） */
  const scanning = ref(false)
  /** 是否至少完成过一次扫描 */
  const scanned = ref(false)
  const error = ref<string | null>(null)
  const groups = ref<StashSimilarGroup[]>([])
  const results = ref<Record<string, SimilarResult>>({})
  const meta = ref<SimilarMeta | null>(null)
  /**
   * 指纹还没生成完时弹窗停在「等待指纹」态（后台缩略图回填会顺带算指纹）。
   * `busy = scanning || waiting || 首次未扫完`，见 SimilarModal。
   */
  const waiting = ref(false)

  /** 同一时刻只允许一轮扫描（静默预热与弹窗打开可能撞上） */
  let inflight: Promise<void> | null = null

  /* ---------- 等待指纹：自动重查（只读索引，很轻） ---------- */
  const WAIT_RETRY_MS = 1600
  /** 最多自动查 ~9.6s；还没齐（比如个别图解码失败、或回填很慢）就落回空态让用户稍后手动重扫 */
  const MAX_WAIT_TRIES = 6
  let waitTimer: ReturnType<typeof setTimeout> | null = null
  let waitResolve: (() => void) | null = null
  let waitTries = 0

  /** 清掉正在等的那一拍（弹窗关闭时调用；顺手 resolve 让扫描循环立刻退出） */
  function clearWait(): void {
    if (waitTimer) {
      clearTimeout(waitTimer)
      waitTimer = null
    }
    if (waitResolve) {
      const r = waitResolve
      waitResolve = null
      r()
    }
  }
  function shouldKeepWaiting(): boolean {
    return (
      open.value &&
      !error.value &&
      groups.value.length === 0 &&
      Object.keys(results.value).length === 0 &&
      (meta.value?.pending ?? 0) > 0 &&
      waitTries < MAX_WAIT_TRIES
    )
  }

  /** 工具栏按钮角标：尚未处理（没有结果记录）的组数 */
  const pendingGroups = computed(() => groups.value.filter((g) => !results.value[g.id]).length)

  async function fetchScan(): Promise<void> {
    const r = await window.stash.similar.scan()
    if (!r.ok || !r.data) {
      error.value = r.error ?? '扫描失败'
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
    scanned.value = true
    error.value = null
  }

  /**
   * 扫描。`spinner` 只在弹窗打开时把遮罩拉起来；
   * 已有在途扫描时直接复用（静默预热被弹窗撞上不会重复扫）。
   *
   * 若扫完发现「还有 pending 张没指纹」且弹窗开着、一条结果都没有：
   * 保持等待态，每 1.6s 自动重查一次（最多 6 次）。刚开库时缩略图回填正在后台跑，
   * 指纹是随缩略图顺带写的 —— 不这样等的话，弹窗会停在「已比对 0 张」的旧快照上。
   */
  function scan(spinner = true): Promise<void> {
    if (inflight) return inflight
    const p = (async () => {
      clearWait()
      waitTries = 0
      try {
        if (spinner && open.value) scanning.value = true
        await fetchScan()
        while (shouldKeepWaiting()) {
          waitTries++
          waiting.value = true
          await new Promise<void>((resolve) => {
            waitResolve = resolve
            waitTimer = setTimeout(() => {
              waitTimer = null
              waitResolve = null
              resolve()
            }, WAIT_RETRY_MS)
          })
          if (!open.value) break
          await fetchScan()
        }
      } catch (e) {
        error.value = String((e as Error)?.message ?? e)
        scanned.value = true
      } finally {
        scanning.value = false
        waiting.value = false
        inflight = null
      }
    })()
    inflight = p
    return p
  }

  /** 开库完成后静默预热一次（只更新角标，不弹任何遮罩） */
  function hydrate(): void {
    if (scanned.value || inflight || scanning.value) return
    if (typeof window !== 'undefined' && !window.stash?.similar) return
    void scan(false)
  }

  /** 换库 / 关库：整份状态清空（由 GalleryGrid 监听库变化调用） */
  function reset(): void {
    clearWait()
    inflight = null
    open.value = false
    scanning.value = false
    waiting.value = false
    scanned.value = false
    error.value = null
    groups.value = []
    results.value = {}
    meta.value = null
  }

  function openModal(): void {
    open.value = true
    // 在途扫描（静默预热 / 等待指纹循环）会自己读 open 状态，不重复起一轮
    if (inflight) return
    if (!scanned.value) {
      void scan(true)
      return
    }
    // 上次扫描时指纹还没算完（刚开库那会儿）→ 打开时主动重扫一次，别停在旧快照
    if (meta.value && meta.value.pending > 0 && Object.keys(results.value).length === 0) {
      void scan(true)
    }
  }

  function closeModal(): void {
    open.value = false
    clearWait()
  }

  /** 删除 / 还原后同步侧栏计数与背后的画廊（弹窗开着时底下的界面也不能停在旧数据） */
  async function refreshAfterChange(): Promise<void> {
    const lib = useLibraryStore()
    const assets = useAssetStore()
    await Promise.all([lib.loadMeta(), assets.refresh({ keepDepth: true })])
  }

  /**
   * 提交一组：`delIds` 移入回收站（可还原），然后把结果记进会话。
   * 有失败项就整组不记账并返回错误（组保持待处理，重扫会拿到磁盘真实状态）。
   */
  async function commit(
    groupId: string,
    delIds: number[],
    keepIds: number[]
  ): Promise<{ ok: boolean; error?: string }> {
    const g = groups.value.find((x) => x.id === groupId)
    if (!g) return { ok: false, error: '该组已失效，请重新扫描' }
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
    waiting,
    scanned,
    error,
    groups,
    results,
    meta,
    pendingGroups,
    scan,
    hydrate,
    reset,
    openModal,
    closeModal,
    commit,
    undo
  }
})
