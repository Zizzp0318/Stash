/**
 * 重复 / 相似图片检测（相似图弹窗的后端）。
 *
 * 检测范围（scope）跟着界面当前所在位置走：
 *   · `folderId` 为空 → 全库（「所有素材」视图）；
 *   · 传了 `folderId` → 该文件夹**整棵子树**（与文件夹视图里看到的列表同一口径）。
 *
 * 两个阶段，**独立于缩略图回填**（不再等后台回填顺带算指纹）：
 *  ① `detectAndScan()`：先给范围内还缺指纹的图片补算 pHash / dHash（并发 3、带进度回调），
 *     解不开的写哨兵空串（`phash=''`）——不再反复重试、也不计入 pending；
 *  ② `scan()`：按指纹聚类（精确组当节点，近似做锚点聚类，不再链式传递）：
 *     - **字节相同**：先按 `content_hash` 分桶（只读前 64KB 的弱哈希）→ 桶内用**全文件 SHA-256** 复核；
 *     - **近似重复**：pHash（DCT 低频）+ dHash（梯度）双阈值（≤ 6 且 ≤ 8）+ 颜色签名差（≤ 16）；
 *       候选把 pHash 切 8 段、每段 8 bit 建倒排桶；每个锚点只收与它**直接**满足全部阈值的节点。
 *  分组上限 `MAX_GROUP_MEMBERS`：纯色图 / 连拍可能聚成上百张的巨簇，不返回（`oversized` 计数提示）。
 *
 * 回收站素材（`deleted_at` 非空）与失效素材（`missing=1`）不参与。
 */
import { createHash } from 'crypto'
import { readFileSync } from 'fs'
import { getLibrary, requireCurrent } from './library'
import { isThumbHash, resolveInLib } from './paths'
import {
  aspectClose,
  colorDistance,
  hammingHex,
  isColorSig,
  isGray32,
  isHash16,
  structDiffPercent,
  structFastCells,
  structFastDiffPercent
} from './fingerprint'
import { computePerceptual } from './thumbs'
import {
  SIMILAR_CNN_COS, coarsePass, cosine, countMissingCnn, ensureCnnEmbeddings, loadCnnEmbeddings
} from './similar-cnn'

/** 近似重复阈值（64 位汉明距离）：标准档。数字与弹窗副标题里展示的保持一致 */
export const SIMILAR_PHASH_MAX = 6
export const SIMILAR_DHASH_MAX = 8
/** 颜色签名平均通道绝对差上限（0..255）：换配色/换衣服的候选在这里被否掉 */
export const SIMILAR_COLOR_MAX = 16
/** 结构比对默认阈值：32×32 灰度 RMSE / SSIM 差异百分比上限（AntiDupl 风格，线稿建议 1~3） */
export const SIMILAR_STRUCT_DEFAULT = 3
const STRUCT_RATIO_TOL = 0.05
/** 超过这么多张的簇不返回（纯色图/连拍会聚成巨簇） */
const MAX_GROUP_MEMBERS = 50
/** pHash 切 8 段（每段 8 bit = 2 位 hex）；阈值 6 < 8 → 鸽巢保证候选不漏 */
const PHASH_BANDS = 8
/** 指纹补算的并发（每张只解码到 32×32 灰度，2~3 并发既快又不把主进程的 CPU 打满） */
const FP_CONCURRENCY = 3

export interface SimilarScanScope {
  /** null/省略 = 全库；数字 = 该文件夹及其子文件夹 */
  folderId?: number | null
}

export type SimilarMode = 'hash' | 'cnn' | 'struct'

export interface SimilarProgress {
  done: number
  total: number
  /** fingerprint = 补感知指纹；cnn = 算 imagededup CNN 特征；group = 比对分组；done = 结束 */
  phase: 'fingerprint' | 'cnn' | 'group' | 'done'
}

export interface SimilarItem {
  id: number
  name: string
  /** 展示用文件夹路径（`修图 / 成片`） */
  folder: string
  w: number | null
  h: number | null
  /** 字节 */
  size: number
  /** 扩展名大写（PNG / JPG / WEBP …） */
  fmt: string
  /** 导入时间（ms） */
  date: number
  /** 缩略图 URL 用的 content_hash；不合法时为 null */
  hash: string | null
  phash: string
  dhash: string
}

export interface SimilarGroup {
  id: string
  kind: 'exact' | 'near'
  /** 相似度百分比（exact 恒 100） */
  sim: number
  /** 组内两两 pHash / dHash 汉明距离的最大值（exact 恒 0；CNN 模式恒 0） */
  pd: number
  dd: number
  /** CNN 模式：组内最远一对的余弦相似度（0.9~1；exact 恒 1） */
  cos?: number
  /** 结构模式：组内最差一对的结构差异百分比（RMSE 与 SSIM 差异取大） */
  structDiff?: number
  /** ≥2 张，按「推荐保留」在前排序：体积大 → 像素多 → 导入早 → id 小 */
  members: SimilarItem[]
  /** 推荐保留的 member id */
  recommended: number
  /** 删掉除推荐项之外所有成员可释放的字节数 */
  reclaim: number
}

export interface SimilarScanResult {
  groups: SimilarGroup[]
  /** 参与比对的图片数（已有指纹） */
  scanned: number
  /** 范围内还没查过指纹的图片数（正常应为 0；只有并发导入等极端时序才会非 0） */
  pending: number
  /** 因成员过多被忽略的簇数 */
  oversized: number
  tookMs: number
  /** 本次检测方式 */
  mode: SimilarMode
  thresholds: { p: number; d: number; cosine?: number; structDiff?: number }
}

type Conn = ReturnType<typeof requireCurrent>

interface RawRow {
  id: number
  name: string
  rel_path: string
  size: number
  width: number | null
  height: number | null
  ext: string
  content_hash: string | null
  phash: string | null
  dhash: string | null
  chash: string | null
  g32: Buffer | Uint8Array | null
  imported_at: number
  folder: string | null
}

interface MissRow {
  id: number
  rel_path: string
  ext: string
}

function normFolderId(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) ? v : null
}

/**
 * 范围过滤的 SQL 片段：CTE 递归收集文件夹子树。
 * 参数只有 folderId 一个（且位于 SQL 最前），其它查询的 params 拼在它后面即可。
 */
function scopeFilter(folderId: number | null): { withSql: string; whereSql: string; params: number[] } {
  if (folderId == null) return { withSql: '', whereSql: '', params: [] }
  return {
    withSql:
      'WITH RECURSIVE sub(id) AS (' +
      'SELECT id FROM folders WHERE id=? ' +
      'UNION SELECT f.id FROM folders f JOIN sub ON f.parent_id = sub.id' +
      ') ',
    whereSql: ' AND a.folder_id IN (SELECT id FROM sub)',
    params: [folderId]
  }
}

function displayFolder(p: string | null): string {
  if (!p) return '未分类'
  return p.split('/').filter(Boolean).join(' / ') || '未分类'
}

/** 全文件 SHA-256（只在 `content_hash` 撞桶的候选里才算，不会扫全库） */
function fullSha256(libPath: string, relPath: string): string | null {
  try {
    const abs = resolveInLib(libPath, relPath)
    return createHash('sha256').update(readFileSync(abs)).digest('hex')
  } catch {
    return null
  }
}

/**
 * 补算范围内缺失的感知指纹（独立任务，不依赖缩略图回填）。
 *
 * - 只处理 `phash IS NULL OR dhash IS NULL` 的图片：已算过的直接跳过，可反复调用（断点续跑）。
 * - 解码走 `thumbs.computePerceptual`（与缩略图共用 HEIC / EXIF 摆正 / 透明底铺白的口径）。
 * - 解不开的（损坏 / 不支持）写 `phash=''`、`dhash=''` 哨兵：既不进分组，也不会每次重扫都白试。
 * - 每个 await 之后复核库身份；中途切库/关库直接放弃（返回时抛 ERR_LIBRARY_CHANGED，由上层丢弃结果）。
 */
async function computeMissingFingerprints(
  conn: Conn,
  folderId: number | null,
  onProgress?: (p: SimilarProgress) => void
): Promise<void> {
  const { db, path: libPath } = conn
  const sc = scopeFilter(folderId)
  const missing = db
    .prepare(
      `${sc.withSql}SELECT a.id, a.rel_path, a.ext FROM assets a
       WHERE a.type='image' AND a.missing=0 AND a.deleted_at IS NULL
         AND (a.phash IS NULL OR a.dhash IS NULL OR (a.phash <> '' AND (a.chash IS NULL OR a.g32 IS NULL)))${sc.whereSql}
       ORDER BY a.id`
    )
    .all(...sc.params) as unknown as MissRow[]

  const total = missing.length
  const emit = (done: number, phase: SimilarProgress['phase']): void => {
    if (onProgress) onProgress({ done, total, phase })
  }
  emit(0, 'fingerprint')
  if (total === 0) {
    emit(0, 'group')
    return
  }

  const stale = (): boolean => getLibrary()?.path !== libPath
  const updateOk = db.prepare('UPDATE assets SET phash=?, dhash=?, chash=?, g32=? WHERE id=?')
  const updateFail = db.prepare(
    "UPDATE assets SET phash='', dhash='', chash='', g32=NULL WHERE id=? AND (phash IS NULL OR dhash IS NULL OR chash IS NULL OR g32 IS NULL)"
  )
  let next = 0
  let done = 0
  const worker = async (): Promise<void> => {
    while (true) {
      const i = next++
      if (i >= total) return
      if (stale()) return
      const row = missing[i]
      let fp: { phash: string; dhash: string; chash: string; g32: Buffer } | null = null
      try {
        fp = await computePerceptual(resolveInLib(libPath, row.rel_path), row.ext)
      } catch {
        fp = null
      }
      if (stale()) return
      try {
        if (fp) updateOk.run(fp.phash, fp.dhash, fp.chash, fp.g32, row.id)
        else updateFail.run(row.id)
      } catch {
        /* 库被关 / 行被并发删除：跳过该项，别让整轮检测炸掉 */
      }
      done++
      emit(done, 'fingerprint')
    }
  }
  await Promise.all(Array.from({ length: Math.min(FP_CONCURRENCY, total) }, () => worker()))
  if (stale()) throw new Error('ERR_LIBRARY_CHANGED')
  emit(total, 'group')
}

export interface SimilarDetectOptions {
  /** hash = 感知指纹（默认，快）；cnn = imagededup CNN 特征（需要 worker 组件） */
  mode?: SimilarMode
  /** CNN 模式下是否用颜色签名否决「配色差太大」的候选（默认开） */
  colorVeto?: boolean
  /** 结构模式的差异百分比阈值（默认 3） */
  structDiff?: number
  onProgress?: (p: SimilarProgress) => void
}

/**
 * 独立检测入口（`similar:scan` IPC）：先补齐范围内缺失的指纹（CNN 模式还要补特征向量），
 * 再对同一范围做分组。进度通过 `onProgress` 回调上报（主进程转成 `similar:progress` 事件）。
 */
export async function detectAndScan(
  scope: SimilarScanScope = {},
  options?: SimilarDetectOptions | ((p: SimilarProgress) => void)
): Promise<SimilarScanResult> {
  const opts: SimilarDetectOptions = typeof options === 'function' ? { onProgress: options } : options ?? {}
  const mode: SimilarMode = opts.mode === 'cnn' ? 'cnn' : opts.mode === 'struct' ? 'struct' : 'hash'
  const onProgress = opts.onProgress
  const conn = requireCurrent()
  const folderId = normFolderId(scope.folderId)
  await computeMissingFingerprints(conn, folderId, onProgress)
  if (mode === 'cnn') {
    await ensureCnnEmbeddings(conn, folderId, (p) => {
      onProgress?.({ done: p.done, total: p.total, phase: 'cnn' })
    })
  }
  const result = await scan({ folderId }, { mode, colorVeto: opts.colorVeto, structDiff: opts.structDiff })
  if (onProgress) onProgress({ done: 0, total: 0, phase: 'done' })
  return result
}

/**
 * 只读分组（不发 IPC，供 `detectAndScan` 与冒烟/诊断直接调用）。
 * `scope.folderId` = 文件夹 id 时只比对这棵子树里的图片；省略 = 全库。
 *
 * ⚠️ **异步**：聚类循环按 16ms 预算分批 `setImmediate` 让位（大库 1 万张时同步跑会把主进程
 * 事件循环占满数秒，期间所有 IPC 排队、界面卡死），每次让位后复核库身份，切库/关库抛
 * `ERR_LIBRARY_CHANGED` 由上层丢弃结果。调用方一律 `await`。
 */
export async function scan(
  scope: SimilarScanScope = {},
  opts: { mode?: SimilarMode; colorVeto?: boolean; structDiff?: number } = {}
): Promise<SimilarScanResult> {
  const mode: SimilarMode = opts.mode === 'cnn' ? 'cnn' : opts.mode === 'struct' ? 'struct' : 'hash'
  const colorVeto = opts.colorVeto !== false
  const structThr = Math.min(20, Math.max(0.2, Number.isFinite(opts.structDiff) ? Number(opts.structDiff) : SIMILAR_STRUCT_DEFAULT))
  const t0 = Date.now()
  const { db, path: libPath } = requireCurrent()
  // 让位后复核库身份（与 computeMissingFingerprints 同一写法）
  const stale = (): boolean => getLibrary()?.path !== libPath
  /** 每让位一次的 CPU 预算（ms）：到点就 await setImmediate，让主进程处理其它 IPC 后再续 */
  const YIELD_BUDGET_MS = 12
  const yieldToLoop = (): Promise<void> => new Promise((r) => setImmediate(r))
  let lastYieldAt = Date.now()
  const folderId = normFolderId(scope.folderId)
  const sc = scopeFilter(folderId)

  const rawRows = db
    .prepare(
      `${sc.withSql}SELECT a.id, a.name, a.rel_path, a.size, a.width, a.height, a.ext, a.content_hash,
              a.phash, a.dhash, a.chash, a.g32, a.imported_at, f.path AS folder
       FROM assets a LEFT JOIN folders f ON f.id = a.folder_id
       WHERE a.type='image' AND a.missing=0 AND a.deleted_at IS NULL
         AND a.phash IS NOT NULL AND a.dhash IS NOT NULL
         AND a.chash IS NOT NULL AND a.chash <> ''
         AND a.phash <> '' AND a.dhash <> ''${sc.whereSql}`
    )
    .all(...sc.params) as unknown as RawRow[]

  // 指纹不合法（脏值 / 手改 DB / 缺颜色签名的旧行）按「待检测」计，不参与比对也不拼进任何 SQL
  const rows: RawRow[] = []
  for (const r of rawRows) {
    const gOk = mode !== 'struct' || isGray32(r.g32)
    if (isHash16(r.phash) && isHash16(r.dhash) && isColorSig(r.chash) && gOk) rows.push(r)
  }
  const invalidCount = rawRows.length - rows.length

  const pendingRow = db
    .prepare(
      `${sc.withSql}SELECT count(*) AS c FROM assets a
       WHERE a.type='image' AND a.missing=0 AND a.deleted_at IS NULL
         AND (a.phash IS NULL OR a.dhash IS NULL OR (a.phash <> '' AND (a.chash IS NULL OR a.g32 IS NULL)))${sc.whereSql}`
    )
    .get(...sc.params) as { c: number }
  const cnnMissing = mode === 'cnn' ? countMissingCnn(db, folderId) : 0
  const pending = pendingRow.c + invalidCount + cnnMissing

  const n = rows.length
  const items: SimilarItem[] = rows.map((r) => ({
    id: r.id,
    name: r.name,
    folder: displayFolder(r.folder),
    w: r.width,
    h: r.height,
    size: r.size,
    fmt: (r.ext || '').toUpperCase(),
    date: r.imported_at,
    hash: isThumbHash(r.content_hash) ? r.content_hash : null,
    phash: r.phash as string,
    dhash: r.dhash as string
  }))

  const colorOf = rows.map((r) => r.chash as string)
  const grayOf: Array<Uint8Array | null> = rows.map((r) => (isGray32(r.g32) ? r.g32 : null))
  // 4×4 分块均值要扫 1024 字节 × 1 万行：分级算，每 12ms 让位一次（1 万行全量约百毫秒级）
  let fastOf: Array<Uint8Array | null> | null = null
  if (mode === 'struct') {
    fastOf = new Array(grayOf.length)
    for (let i = 0; i < grayOf.length; i++) {
      if ((i & 255) === 255 && Date.now() - lastYieldAt >= YIELD_BUDGET_MS) {
        await yieldToLoop()
        if (stale()) throw new Error('ERR_LIBRARY_CHANGED')
        lastYieldAt = Date.now()
      }
      const g = grayOf[i]
      fastOf[i] = g ? structFastCells(g) : null
    }
  }

  /* ---------------- ① 字节相同：content_hash 撞桶 + 全文件 SHA-256 复核 ---------------- */
  const byContent = new Map<string, number[]>()
  for (let i = 0; i < n; i++) {
    const h = rows[i].content_hash
    if (!h) continue
    const arr = byContent.get(h)
    if (arr) arr.push(i)
    else byContent.set(h, [i])
  }
  /** 全文件 SHA 相同的行先归成「精确组」：组内每张字节完全一致，后续只当一颗节点参与近似匹配 */
  const shaGroups = new Map<string, number[]>()
  for (const bucket of byContent.values()) {
    if (bucket.length < 2) continue
    for (const i of bucket) {
      const sha = fullSha256(libPath, rows[i].rel_path)
      if (!sha) continue
      const same = shaGroups.get(sha)
      if (same) same.push(i)
      else shaGroups.set(sha, [i])
    }
  }

  const comps: number[][] = []
  const compExact: boolean[] = []
  const compOf = new Int32Array(n).fill(-1)
  for (const same of shaGroups.values()) {
    if (same.length < 2) continue
    const ci = comps.length
    comps.push(same)
    compExact.push(true)
    for (const i of same) compOf[i] = ci
  }
  for (let i = 0; i < n; i++) {
    if (compOf[i] >= 0) continue
    compOf[i] = comps.length
    comps.push([i])
    compExact.push(false)
  }
  const rep = comps.map((members) => members[0])

  /* ---------------- ② 近似重复：锚点聚类（不做链式传递） ----------------
   * 每个未分配节点当锚点，只收**与锚点直接满足全部条件**的节点（星形聚类）。
   * - hash 模式：pHash ≤ 6 且 dHash ≤ 8 且颜色签名差 ≤ 16（候选从 pHash 8 段倒排桶取）；
   * - cnn 模式：余弦相似度 ≥ 0.9，颜色否决开启时再要求颜色差 ≤ 16（候选先用 64 位粗筛签名挡掉）。
   */
  const emb = mode === 'cnn' ? loadCnnEmbeddings(db, folderId) : null
  const vecOfSlot = (slot: number): { vec: Float32Array; sig: string | null } | null => {
    if (!emb) return null
    const h = rows[slot].content_hash
    if (!h) return null
    return emb.get(h) ?? null
  }
  let matchPair: (i: number, j: number) => boolean
  let candOf: (ci: number) => number[]
  /**
   * struct 模式的候选集就是全库所有组件：天然唯一、已升序（comps 下标），
   * 直接遍历即可 —— 不再像 hash 模式那样走「Set 去重 + filter + sort」。
   */
  const fullCandidates: number[] | null = mode === 'struct' ? comps.map((_, i) => i) : null

  if (mode === 'hash') {
    const bands: Array<Map<string, number[]>> = []
    for (let b = 0; b < PHASH_BANDS; b++) bands.push(new Map())
    for (let ci = 0; ci < comps.length; ci++) {
      const ph = rows[rep[ci]].phash as string
      for (let b = 0; b < PHASH_BANDS; b++) {
        const key = ph.slice(b * 2, b * 2 + 2)
        const m = bands[b]
        const arr = m.get(key)
        if (arr) arr.push(ci)
        else m.set(key, [ci])
      }
    }
    matchPair = (i: number, j: number): boolean => {
      if (hammingHex(rows[i].phash as string, rows[j].phash as string) > SIMILAR_PHASH_MAX) return false
      if (hammingHex(rows[i].dhash as string, rows[j].dhash as string) > SIMILAR_DHASH_MAX) return false
      return colorDistance(colorOf[i], colorOf[j]) <= SIMILAR_COLOR_MAX
    }
    candOf = (ci: number): number[] => {
      const ph = rows[rep[ci]].phash as string
      const out: number[] = []
      for (let b = 0; b < PHASH_BANDS; b++) {
        const bucket = bands[b].get(ph.slice(b * 2, b * 2 + 2))
        if (bucket) for (const cj of bucket) out.push(cj)
      }
      return out
    }
  } else if (mode === 'struct') {
    matchPair = (i: number, j: number): boolean => {
      if (i === j) return true
      const ga = grayOf[i]
      const gb = grayOf[j]
      const fa = fastOf?.[i]
      const fb = fastOf?.[j]
      if (!ga || !gb || !fa || !fb) return false
      const ra = rows[i]
      const rb = rows[j]
      if (ra.width && ra.height && rb.width && rb.height) {
        if (!aspectClose(ra.width, ra.height, rb.width, rb.height, STRUCT_RATIO_TOL)) return false
      }
      if (structFastDiffPercent(fa, fb) > structThr) return false
      const d = structDiffPercent(ga, gb)
      return d.rmse <= structThr && d.ssimDiff <= structThr
    }
    candOf = (): number[] => fullCandidates ?? []
  } else {
    const k = comps.length
    const repVec = rep.map((slot) => vecOfSlot(slot))
    const adj: number[][] = Array.from({ length: k }, () => [])
    matchPair = (i: number, j: number): boolean => {
      if (i === j) return true
      const a = vecOfSlot(i)
      const b = vecOfSlot(j)
      if (!a || !b) return false
      if (!coarsePass(a.sig, b.sig)) return false
      if (cosine(a.vec, b.vec) < SIMILAR_CNN_COS) return false
      return !colorVeto || colorDistance(colorOf[i], colorOf[j]) <= SIMILAR_COLOR_MAX
    }
    for (let i = 0; i < k; i++) {
      const vi = repVec[i]
      if (!vi) continue
      for (let j = i + 1; j < k; j++) {
        const vj = repVec[j]
        if (!vj) continue
        if (!coarsePass(vi.sig, vj.sig)) continue
        if (cosine(vi.vec, vj.vec) < SIMILAR_CNN_COS) continue
        if (colorVeto && colorDistance(colorOf[rep[i]], colorOf[rep[j]]) > SIMILAR_COLOR_MAX) continue
        adj[i].push(j)
        adj[j].push(i)
      }
    }
    candOf = (ci: number): number[] => adj[ci]
  }

  const assigned = new Uint8Array(comps.length)
  // hash / cnn 的候选去重标记：按锚点递增 stamp 复用，替代每个锚点 new Set() 的分配
  const candMark = new Int32Array(comps.length)
  let candStamp = 0
  const candScratch: number[] = []
  let oversized = 0
  interface Cluster {
    slots: number[]
    /** 全部成员是否字节相同（exact） */
    exact: boolean
  }
  const clusters: Cluster[] = []
  let candSteps = 0
  for (let ci = 0; ci < comps.length; ci++) {
    // 让位（每 4 个锚点检查一次 + 候选循环内每 8 个候选检查一次）：12ms 预算到了就放主进程处理其它 IPC
    if ((ci & 3) === 0 && Date.now() - lastYieldAt >= YIELD_BUDGET_MS) {
      await yieldToLoop()
      if (stale()) throw new Error('ERR_LIBRARY_CHANGED')
      lastYieldAt = Date.now()
    }
    if (assigned[ci]) continue
    if (comps[ci].length > MAX_GROUP_MEMBERS) {
      assigned[ci] = 1
      oversized++
      continue
    }
    const slots = comps[ci].slice()
    const included = [ci]
    let candidates: number[]
    if (fullCandidates) {
      // struct：全库组件即候选，天然唯一升序，直接遍历（零分配）
      candidates = fullCandidates
    } else {
      candStamp++
      candScratch.length = 0
      for (const cj of candOf(ci)) {
        if (candMark[cj] === candStamp) continue
        candMark[cj] = candStamp
        if (cj === ci || assigned[cj]) continue
        candScratch.push(cj)
      }
      candScratch.sort((a, b) => a - b)
      candidates = candScratch
    }
    for (const cj of candidates) {
      if (cj === ci || assigned[cj]) continue
      if (++candSteps >= 8) {
        candSteps = 0
        if (Date.now() - lastYieldAt >= YIELD_BUDGET_MS) {
          await yieldToLoop()
          if (stale()) throw new Error('ERR_LIBRARY_CHANGED')
          lastYieldAt = Date.now()
        }
      }
      if (slots.length + comps[cj].length > MAX_GROUP_MEMBERS) continue
      // 全连接校验：组内任意两张都要满足条件（避免锚点连上后组内互相只有 0.78 的情况）
      let allOk = true
      for (const ci0 of included) {
        if (!matchPair(rep[ci0], rep[cj])) {
          allOk = false
          break
        }
      }
      if (!allOk) continue
      slots.push(...comps[cj])
      included.push(cj)
    }
    for (const cj of included) assigned[cj] = 1
    if (slots.length < 2) continue
    clusters.push({ slots, exact: compExact[ci] && included.length === 1 })
  }

  /* ---------------- 汇总成分组 ---------------- */
  const groups: SimilarGroup[] = []
  for (let gi = 0; gi < clusters.length; gi++) {
    // 组内两两算「最差差异」（struct/cnn/hash）同样可能是 O(组员²)；大库有上千组时也要让位
    if ((gi & 7) === 0 && Date.now() - lastYieldAt >= YIELD_BUDGET_MS) {
      await yieldToLoop()
      if (stale()) throw new Error('ERR_LIBRARY_CHANGED')
      lastYieldAt = Date.now()
    }
    const { slots, exact } = clusters[gi]
    // 推荐保留排最前：体积大 → 像素多 → 导入早 → id 小
    const sorted = slots.slice().sort((a, b) => {
      const ia = items[a]
      const ib = items[b]
      return (
        ib.size - ia.size ||
        (ib.w ?? 0) * (ib.h ?? 0) - (ia.w ?? 0) * (ia.h ?? 0) ||
        ia.date - ib.date ||
        ia.id - ib.id
      )
    })

    let pd = 0
    let dd = 0
    let cos: number | undefined
    let structDiff: number | undefined
    let sim = 100
    if (!exact) {
      if (mode === 'cnn') {
        let minCos = 1
        for (let a = 0; a < sorted.length; a++) {
          const va = vecOfSlot(sorted[a])?.vec
          if (!va) continue
          for (let b = a + 1; b < sorted.length; b++) {
            const vb = vecOfSlot(sorted[b])?.vec
            if (!vb) continue
            const c = cosine(va, vb)
            if (c < minCos) minCos = c
          }
        }
        cos = minCos
        sim = Math.max(0, Math.min(99, Math.round(minCos * 100)))
      } else if (mode === 'struct') {
        let worst = 0
        for (let a = 0; a < sorted.length; a++) {
          const ga = grayOf[sorted[a]]
          if (!ga) continue
          for (let b = a + 1; b < sorted.length; b++) {
            const gb = grayOf[sorted[b]]
            if (!gb) continue
            const d = structDiffPercent(ga, gb)
            const diff = Math.max(d.rmse, d.ssimDiff)
            if (diff > worst) worst = diff
          }
        }
        structDiff = worst
        sim = Math.max(0, Math.min(99, Math.round(100 - worst)))
      } else {
        // 组内最远一对决定「相似度」，不再拿平均值把差距藏起来
        for (let a = 0; a < sorted.length; a++) {
          for (let b = a + 1; b < sorted.length; b++) {
            const dP = hammingHex(rows[sorted[a]].phash as string, rows[sorted[b]].phash as string)
            const dD = hammingHex(rows[sorted[a]].dhash as string, rows[sorted[b]].dhash as string)
            if (dP > pd) pd = dP
            if (dD > dd) dd = dD
          }
        }
        sim = Math.max(0, Math.min(99, Math.round(100 - ((pd + dd) / 128) * 100)))
      }
    } else if (mode === 'cnn') {
      cos = 1
    }

    const members = sorted.map((i) => items[i])
    const reclaim = members.slice(1).reduce((s, m) => s + m.size, 0)
    groups.push({
      id: '',
      kind: exact ? 'exact' : 'near',
      sim,
      pd,
      dd,
      ...(cos !== undefined ? { cos } : {}),
      ...(structDiff !== undefined ? { structDiff } : {}),
      members,
      recommended: members[0].id,
      reclaim
    })
  }

  // 可释放空间大的在前；同额精确组优先；再按名称稳定排序
  groups.sort(
    (a, b) =>
      b.reclaim - a.reclaim ||
      (a.kind === b.kind ? 0 : a.kind === 'exact' ? -1 : 1) ||
      a.members[0].name.localeCompare(b.members[0].name)
  )
  groups.forEach((g, i) => {
    g.id = `g${i}`
  })

  return {
    groups,
    scanned: n,
    pending,
    oversized,
    tookMs: Date.now() - t0,
    mode,
    thresholds: {
      p: SIMILAR_PHASH_MAX,
      d: SIMILAR_DHASH_MAX,
      ...(mode === 'cnn' ? { cosine: SIMILAR_CNN_COS } : {}),
      ...(mode === 'struct' ? { structDiff: structThr } : {})
    }
  }
}
