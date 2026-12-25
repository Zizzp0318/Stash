/**
 * 感知哈希（pHash / dHash）的**纯计算**部分：只吃 32×32 灰度，不依赖 sharp / Electron / DB。
 *
 * 指纹在 `thumbs.ts` 里算（复用 `openImageSource` 的 HEIC 解码与 EXIF 摆正），
 * 相似图匹配在 `similar.ts` 里做 —— 两边共用这里的位运算，保证「算」与「比」口径一致。
 * 两个哈希都是 64 bit，编码成 16 位小写十六进制（与 `content_hash` 的 20 位区分开，不会混用）。
 */

const N = 32
/** 取 DCT 左上角 8×8 低频系数 */
const LOW = 8

/** cos((2x+1)·u·π / 2N)，u = 0..7。构造一次复用；表很小（8×32 个 double） */
const COS: Float64Array[] = (() => {
  const t: Float64Array[] = []
  for (let u = 0; u < LOW; u++) {
    const row = new Float64Array(N)
    for (let x = 0; x < N; x++) row[x] = Math.cos(((2 * x + 1) * u * Math.PI) / (2 * N))
    t.push(row)
  }
  return t
})()

const HEX16 = /^[0-9a-f]{16}$/

/** 是不是一个合法的 64 位指纹（16 位小写 hex）。拼 SQL / 比较前先过它 */
export function isHash16(v: unknown): v is string {
  return typeof v === 'string' && HEX16.test(v)
}

/**
 * 32×32 灰度（行优先，单通道 8 bit）→ pHash + dHash。
 *
 * - pHash：二维 DCT-II 取左上 8×8 低频，以**去掉 DC 后的 63 个系数的中位数**为阈值二值化
 *   （DC 远大于其余，混进去会把阈值整体抬高，退化成「除了角落全是 0」）。
 *   对缩放 / 重压缩 / 轻微调色不敏感。
 * - dHash：把 32×32 按面积平均缩成 9×8，比较每行相邻两格的灰度大小（64 位梯度）。
 *   从同一张 32×32 灰度推出来，省掉一次独立解码；对亮度整体变化不敏感。
 */
export function perceptualHashes(gray: Uint8Array | Uint8ClampedArray): { phash: string; dhash: string } {
  if (gray.length < N * N) throw new Error('ERR_GRAY_SIZE')

  // 列方向：A[u][y] = Σ_x gray[y][x] · cos[u][x]
  const cols = new Float64Array(LOW * N)
  for (let y = 0; y < N; y++) {
    const base = y * N
    for (let u = 0; u < LOW; u++) {
      const c = COS[u]
      let s = 0
      for (let x = 0; x < N; x++) s += gray[base + x] * c[x]
      cols[u * N + y] = s
    }
  }
  // 行方向：F[u][v] = Σ_y A[u][y] · cos[v][y]
  const coef = new Float64Array(LOW * LOW)
  for (let u = 0; u < LOW; u++) {
    const off = u * N
    for (let v = 0; v < LOW; v++) {
      const c = COS[v]
      let s = 0
      for (let y = 0; y < N; y++) s += cols[off + y] * c[y]
      coef[u * LOW + v] = s
    }
  }
  const sorted = Array.prototype.slice.call(coef, 1).sort((a: number, b: number) => a - b)
  const median = sorted[sorted.length >> 1]
  let ph = 0n
  for (let i = 0; i < LOW * LOW; i++) {
    if (coef[i] > median) ph |= 1n << BigInt(LOW * LOW - 1 - i)
  }

  // dHash：9×8 面积平均。32 不能被 9 整除，所以按 [floor(c·32/9), floor((c+1)·32/9)) 取列区间
  const cell = new Float64Array(8 * 9)
  for (let r = 0; r < 8; r++) {
    const y0 = r * 4
    for (let c = 0; c < 9; c++) {
      const x0 = Math.floor((c * N) / 9)
      const x1 = Math.floor(((c + 1) * N) / 9)
      let s = 0
      let cnt = 0
      for (let y = y0; y < y0 + 4; y++) {
        for (let x = x0; x < x1; x++) {
          s += gray[y * N + x]
          cnt++
        }
      }
      cell[r * 9 + c] = s / cnt
    }
  }
  let dh = 0n
  let k = 0
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      if (cell[r * 9 + c + 1] > cell[r * 9 + c]) dh |= 1n << BigInt(63 - k)
      k++
    }
  }

  return {
    phash: ph.toString(16).padStart(16, '0'),
    dhash: dh.toString(16).padStart(16, '0')
  }
}

/** 两个 64 位指纹的汉明距离（0..64）。入参必须已过 `isHash16`（调用方负责校验 DB 里的脏值） */
export function hammingHex(a: string, b: string): number {
  let d = 0
  for (let i = 0; i < 16; i += 8) {
    let x = (parseInt(a.slice(i, i + 8), 16) ^ parseInt(b.slice(i, i + 8), 16)) >>> 0
    x = x - ((x >>> 1) & 0x55555555)
    x = (x & 0x33333333) + ((x >>> 2) & 0x33333333)
    const v = (x + (x >>> 4)) & 0x0f0f0f0f
    d += (v & 0x0f) + ((v >>> 8) & 0x0f) + ((v >>> 16) & 0x0f) + ((v >>> 24) & 0x0f)
  }
  return d
}

/* ==================== 颜色签名（给「同构图、不同衣服/配色」兜底） ==================== */

/** 颜色签名网格边长（4×4 = 16 个色块） */
const COLOR_GRID = 4
/** 每块 RGB 三字节 → 16×3×2 = 96 位小写 hex */
const COLOR_SIG_LEN = 96
const COLOR_SIG_RE = /^[0-9a-f]{96}$/

/** 是不是一个合法的颜色签名（96 位小写 hex）。拼 SQL / 比较前先过它 */
export function isColorSig(v: unknown): v is string {
  return typeof v === 'string' && COLOR_SIG_RE.test(v)
}

/**
 * 32×32（或任意方图）RGB 原始像素 → 4×4 色块平均 RGB 签名（十六进制）。
 *
 * 为什么加它：pHash / dHash 都是灰度全局指纹，对「同一影棚背景 + 同一构图、
 * 但换了完全不同颜色的衣服」几乎没有区分力（低频和轮廓一模一样）。颜色签名把
 * 16 个位置上的平均色保留下来，换色/换衣服时中心色块会明显偏离，直接否掉候选。
 */
export function colorSignature(rgb: Uint8Array | Uint8ClampedArray, width = 32, height = 32): string {
  if (width <= 0 || height <= 0 || rgb.length < width * height * 3) throw new Error('ERR_RGB_SIZE')
  const out = new Uint8Array(COLOR_GRID * COLOR_GRID * 3)
  const bw = width / COLOR_GRID
  const bh = height / COLOR_GRID
  let o = 0
  for (let gy = 0; gy < COLOR_GRID; gy++) {
    const y0 = Math.floor(gy * bh)
    const y1 = Math.max(y0 + 1, Math.floor((gy + 1) * bh))
    for (let gx = 0; gx < COLOR_GRID; gx++) {
      const x0 = Math.floor(gx * bw)
      const x1 = Math.max(x0 + 1, Math.floor((gx + 1) * bw))
      let r = 0
      let g = 0
      let b = 0
      let cnt = 0
      for (let y = y0; y < y1 && y < height; y++) {
        for (let x = x0; x < x1 && x < width; x++) {
          const i = (y * width + x) * 3
          r += rgb[i]
          g += rgb[i + 1]
          b += rgb[i + 2]
          cnt++
        }
      }
      out[o++] = cnt ? Math.round(r / cnt) : 0
      out[o++] = cnt ? Math.round(g / cnt) : 0
      out[o++] = cnt ? Math.round(b / cnt) : 0
    }
  }
  let hex = ''
  for (let i = 0; i < out.length; i++) hex += out[i].toString(16).padStart(2, '0')
  return hex
}

/**
 * 两个颜色签名的平均通道绝对差（0..255）。入参必须已过 `isColorSig`。
 * 同一张图缩放 / 重压缩通常 < 6；换一套配色/衣服通常在 20 以上。
 */
export function colorDistance(a: string, b: string): number {
  let sum = 0
  const len = (COLOR_SIG_LEN / 2) | 0
  for (let i = 0; i < len; i++) {
    const va = parseInt(a.slice(i * 2, i * 2 + 2), 16)
    const vb = parseInt(b.slice(i * 2, i * 2 + 2), 16)
    sum += Math.abs(va - vb)
  }
  return sum / len
}

/* ==================== 结构比对（AntiDupl 风格：32×32 灰度 + 16 格粗筛 + MSE/SSIM） ==================== */

/** 结构比对使用的灰度缩略图边长（与感知指纹同一次解码得到） */
export const STRUCT_GRAY_N = 32
export const STRUCT_GRAY_LEN = STRUCT_GRAY_N * STRUCT_GRAY_N
const STRUCT_FAST_N = 4
const STRUCT_FAST_LEN = STRUCT_FAST_N * STRUCT_FAST_N

/** 合法性：32×32 灰度（1024 字节） */
export function isGray32(v: unknown): v is Uint8Array {
  return v instanceof Uint8Array && v.length === STRUCT_GRAY_LEN
}

/** 32×32 灰度 → 4×4 共 16 个分块均值（AntiDupl 的 fast 快速筛） */
export function structFastCells(gray: Uint8Array): Uint8Array {
  if (gray.length < STRUCT_GRAY_LEN) throw new Error('ERR_GRAY_SIZE')
  const out = new Uint8Array(STRUCT_FAST_LEN)
  let o = 0
  for (let by = 0; by < STRUCT_FAST_N; by++) {
    const y0 = by * 8
    for (let bx = 0; bx < STRUCT_FAST_N; bx++) {
      const x0 = bx * 8
      let sum = 0
      for (let y = y0; y < y0 + 8; y++) {
        const base = y * STRUCT_GRAY_N + x0
        for (let x = 0; x < 8; x++) sum += gray[base + x]
      }
      out[o++] = Math.round(sum / 64)
    }
  }
  return out
}

/** 16 格均值的 RMSE 百分比（0..100）：粗筛用，先挡掉明显不同的候选 */
export function structFastDiffPercent(a: Uint8Array, b: Uint8Array): number {
  if (a.length !== STRUCT_FAST_LEN || b.length !== STRUCT_FAST_LEN) return 100
  let sum = 0
  for (let i = 0; i < STRUCT_FAST_LEN; i++) {
    const d = a[i] - b[i]
    sum += d * d
  }
  return Math.sqrt(sum / (STRUCT_FAST_LEN * 255 * 255)) * 100
}

export interface StructDiff {
  /** 32×32 灰度 RMSE 百分比（AntiDupl 的平方差百分比） */
  rmse: number
  /** 全局 SSIM 转成百分比差异：100 × (1 - SSIM) */
  ssimDiff: number
}

/**
 * 两张 32×32 灰度的结构差异：
 * - rmse：AntiDupl 的平方差指标（sqrt(Σ(a-b)² / (N×255²)) × 100）
 * - ssimDiff：全局 SSIM（无滑窗，C1=(0.01·255)²、C2=(0.03·255)²）→ 100×(1-SSIM)
 */
export function structDiffPercent(a: Uint8Array, b: Uint8Array): StructDiff {
  if (a.length !== STRUCT_GRAY_LEN || b.length !== STRUCT_GRAY_LEN) return { rmse: 100, ssimDiff: 100 }
  const n = STRUCT_GRAY_LEN
  let sumA = 0
  let sumB = 0
  let sumAA = 0
  let sumBB = 0
  let sumAB = 0
  let sumSq = 0
  for (let i = 0; i < n; i++) {
    const x = a[i]
    const y = b[i]
    sumA += x
    sumB += y
    sumAA += x * x
    sumBB += y * y
    sumAB += x * y
    const d = x - y
    sumSq += d * d
  }
  const rmse = Math.sqrt(sumSq / (n * 255 * 255)) * 100
  const mA = sumA / n
  const mB = sumB / n
  const vA = Math.max(0, sumAA / n - mA * mA)
  const vB = Math.max(0, sumBB / n - mB * mB)
  const cov = sumAB / n - mA * mB
  const C1 = (0.01 * 255) ** 2
  const C2 = (0.03 * 255) ** 2
  const ssim =
    ((2 * mA * mB + C1) * (2 * cov + C2)) /
    ((mA * mA + mB * mB + C1) * (vA + vB + C2))
  const ssimDiff = Math.max(0, 100 * (1 - ssim))
  return { rmse, ssimDiff }
}

/** 宽高比是否在允许偏差内（AntiDupl 的 ratio 控制项；偏差比例 0..1） */
export function aspectClose(w1: number, h1: number, w2: number, h2: number, tol = 0.05): boolean {
  if (!(w1 > 0 && h1 > 0 && w2 > 0 && h2 > 0)) return false
  const r1 = w1 / h1
  const r2 = w2 / h2
  const mx = Math.max(r1, r2)
  return mx > 0 && Math.abs(r1 - r2) / mx <= tol
}
