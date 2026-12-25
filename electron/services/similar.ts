/**
 * 重复 / 相似图片扫描（相似图弹窗的后端）。
 *
 * 两条线合并成一套并查集分组：
 *  ① **字节相同**：先按 `content_hash` 分桶（只读前 64KB 的弱哈希）→ 桶内用**全文件 SHA-256** 复核，
 *     只有全文件一致才并成一组。不直接信 `content_hash`：同大小且前 64KB 相同的不同文件会撞桶。
 *  ② **近似重复**：`pHash`（DCT 低频）+ `dHash`（梯度），要求 **两个都过阈值**（汉明距离
 *     ≤ 6 且 ≤ 8）才连边。候选对不暴力 O(n²) —— 把 pHash 切成 8 段、每段 8 bit 建倒排桶：
 *     汉明距离 ≤ 6 时最多 6 段有差异 → 鸽巢保证至少有 2 段完全相同，候选对一定会落到同一个桶里。
 *
 * 分组上限 `MAX_GROUP_MEMBERS`：纯色图 / 连拍可能有上百张互相「相似」，这种超大簇不返回，
 * 避免界面上的「全部删除」变成一键灾难（`oversized` 计数回传给界面提示）。
 *
 * 指纹字段 `phash` / `dhash` 由缩略图回填链路写入（见 `derived.ts` 注册表），本文件只读。
 * 回收站素材（`deleted_at` 非空）与失效素材（`missing=1`）不参与。
 */
import { createHash } from 'crypto'
import { readFileSync } from 'fs'
import { requireCurrent } from './library'
import { isThumbHash, resolveInLib } from './paths'
import { hammingHex, isHash16 } from './fingerprint'

/** 近似重复阈值（64 位汉明距离）：标准档。数字与弹窗副标题里展示的保持一致 */
export const SIMILAR_PHASH_MAX = 6
export const SIMILAR_DHASH_MAX = 8
/** 超过这么多张的簇不返回（纯色图/连拍会聚成巨簇） */
const MAX_GROUP_MEMBERS = 50
/** pHash 切 8 段（每段 8 bit = 2 位 hex）；阈值 6 < 8 → 鸽巢保证候选不漏 */
const PHASH_BANDS = 8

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
  /** 组内两两 pHash / dHash 汉明距离的最大值（exact 恒 0） */
  pd: number
  dd: number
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
  /** 还没算指纹、本次未参与比对的图片数（回填完成后重新扫描可发现更多） */
  pending: number
  /** 因成员过多被忽略的簇数 */
  oversized: number
  tookMs: number
  thresholds: { p: number; d: number }
}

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
  imported_at: number
  folder: string | null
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

export function scan(): SimilarScanResult {
  const t0 = Date.now()
  const { db, path: libPath } = requireCurrent()

  const rawRows = db
    .prepare(
      `SELECT a.id, a.name, a.rel_path, a.size, a.width, a.height, a.ext, a.content_hash,
              a.phash, a.dhash, a.imported_at, f.path AS folder
       FROM assets a LEFT JOIN folders f ON f.id = a.folder_id
       WHERE a.type='image' AND a.missing=0 AND a.deleted_at IS NULL
         AND a.phash IS NOT NULL AND a.dhash IS NOT NULL`
    )
    .all() as unknown as RawRow[]

  // 指纹不合法（脏值 / 手改 DB）的行按「未算指纹」计，不参与比对也不拼进任何 SQL
  const rows: RawRow[] = []
  for (const r of rawRows) {
    if (isHash16(r.phash) && isHash16(r.dhash)) rows.push(r)
  }
  const invalidCount = rawRows.length - rows.length

  const pendingRow = db
    .prepare(
      `SELECT count(*) AS c FROM assets
       WHERE type='image' AND missing=0 AND deleted_at IS NULL
         AND (phash IS NULL OR dhash IS NULL)`
    )
    .get() as { c: number }
  const pending = pendingRow.c + invalidCount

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

  /* ---------------- 并查集 ---------------- */
  const parent = new Int32Array(n)
  for (let i = 0; i < n; i++) parent[i] = i
  const find = (x: number): number => {
    let r = x
    while (parent[r] !== r) r = parent[r]
    let c = x
    while (parent[c] !== r) {
      const next = parent[c]
      parent[c] = r
      c = next
    }
    return r
  }
  const union = (a: number, b: number): void => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent[rb] = ra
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
  /** 参与过全文件 SHA 校验的成员 → sha（用来判定一个簇是不是「全部字节相同」） */
  const shaOf = new Map<number, string>()
  for (const bucket of byContent.values()) {
    if (bucket.length < 2) continue
    const bySha = new Map<string, number[]>()
    for (const i of bucket) {
      const sha = fullSha256(libPath, rows[i].rel_path)
      if (!sha) continue
      shaOf.set(i, sha)
      const same = bySha.get(sha)
      if (same) same.push(i)
      else bySha.set(sha, [i])
    }
    for (const same of bySha.values()) {
      if (same.length < 2) continue
      for (let k = 1; k < same.length; k++) union(same[0], same[k])
    }
  }

  /* ---------------- ② 近似重复：pHash 8 段倒排桶 → 双阈值校验 ---------------- */
  const bands: Array<Map<string, number[]>> = []
  for (let b = 0; b < PHASH_BANDS; b++) bands.push(new Map())
  for (let i = 0; i < n; i++) {
    const ph = rows[i].phash as string
    for (let b = 0; b < PHASH_BANDS; b++) {
      const key = ph.slice(b * 2, b * 2 + 2)
      const m = bands[b]
      const arr = m.get(key)
      if (arr) arr.push(i)
      else m.set(key, [i])
    }
  }
  for (let b = 0; b < PHASH_BANDS; b++) {
    for (const bucket of bands[b].values()) {
      if (bucket.length < 2) continue
      for (let x = 0; x < bucket.length; x++) {
        const i = bucket[x]
        for (let y = x + 1; y < bucket.length; y++) {
          const j = bucket[y]
          if (find(i) === find(j)) continue
          const pd = hammingHex(rows[i].phash as string, rows[j].phash as string)
          if (pd > SIMILAR_PHASH_MAX) continue
          const dd = hammingHex(rows[i].dhash as string, rows[j].dhash as string)
          if (dd > SIMILAR_DHASH_MAX) continue
          union(i, j)
        }
      }
    }
  }

  /* ---------------- 汇总成分组 ---------------- */
  const clusters = new Map<number, number[]>()
  for (let i = 0; i < n; i++) {
    const r = find(i)
    const arr = clusters.get(r)
    if (arr) arr.push(i)
    else clusters.set(r, [i])
  }

  let oversized = 0
  const groups: SimilarGroup[] = []
  for (const slots of clusters.values()) {
    if (slots.length < 2) continue
    if (slots.length > MAX_GROUP_MEMBERS) {
      oversized++
      continue
    }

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

    let exact = true
    const firstSha = shaOf.get(sorted[0])
    if (!firstSha) exact = false
    else {
      for (const s of sorted) {
        if (shaOf.get(s) !== firstSha) {
          exact = false
          break
        }
      }
    }

    let pd = 0
    let dd = 0
    let sim = 100
    if (!exact) {
      let maxPd = 0
      let maxDd = 0
      let sumPd = 0
      let sumDd = 0
      let pairs = 0
      for (let a = 0; a < sorted.length; a++) {
        for (let b = a + 1; b < sorted.length; b++) {
          const dP = hammingHex(rows[sorted[a]].phash as string, rows[sorted[b]].phash as string)
          const dD = hammingHex(rows[sorted[a]].dhash as string, rows[sorted[b]].dhash as string)
          if (dP > maxPd) maxPd = dP
          if (dD > maxDd) maxDd = dD
          sumPd += dP
          sumDd += dD
          pairs++
        }
      }
      pd = maxPd
      dd = maxDd
      const avg = pairs > 0 ? (sumPd + sumDd) / pairs : 0
      sim = Math.max(0, Math.min(99, Math.round(100 - (avg / 128) * 100)))
    }

    const members = sorted.map((i) => items[i])
    const reclaim = members.slice(1).reduce((s, m) => s + m.size, 0)
    groups.push({
      id: '',
      kind: exact ? 'exact' : 'near',
      sim,
      pd,
      dd,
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
    thresholds: { p: SIMILAR_PHASH_MAX, d: SIMILAR_DHASH_MAX }
  }
}
