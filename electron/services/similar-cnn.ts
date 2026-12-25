/**
 * AI 相似检测（imagededup CNN 特征）的 Electron 侧支撑：
 *   · 组件（可选的 Python worker 压缩包）下载 / 校验 / 解压 / 状态查询；
 *   · 把当前检测范围里**缺特征的图片**用 sharp 规范化成 256×256 白底 JPEG，调用 worker 批量算向量；
 *   · 向量按 `content_hash` 存进 `asset_embeddings`（改名/复制共用，内容变自动失效）；
 *   · 查询范围内已有向量，供 `similar.ts` 做余弦相似度 + 锚点聚类。
 *
 * worker 协议（tools/similar-worker/worker.py）：
 *   参数：`--input <目录> --out <前缀>`
 *   stdout：`@@PROGRESS {"done":32,"total":100}`（其它输出一律忽略，仅留错误日志）
 *   产物：`<前缀>.json` = { dim, order: ["0.jpg", ...], failed: [...] }
 *         `<前缀>.bin` = 按 order 顺序紧密排列的 float32 little-endian 向量
 */
import { spawn, type ChildProcess } from 'child_process'
import { app } from 'electron'
import { createHash } from 'crypto'
import {
  createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync
} from 'fs'
import http from 'http'
import https from 'https'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import type { DB } from './db'
import { getLibrary } from './library'
import { isThumbHash, resolveInLib } from './paths'
import { makeCnnInput } from './thumbs'

/** 特征模型标识（写进 asset_embeddings.model；换模型只需改这里 + 组件） */
export const CNN_MODEL = 'imagededup-mobilenet_v3_small'
/** 余弦相似度阈值（imagededup 推荐默认 0.9） */
export const SIMILAR_CNN_COS = 0.9
/** 粗筛签名汉明距离上限：64 位随机超平面符号签名，0.9 相似度的期望约 9，放到 24 只挡明显无关对 */
const COARSE_SIG_MAX = 24

/** 组件下载地址（可用环境变量覆盖，便于内网/自建镜像） */
const WORKER_URL =
  process.env['STASH_SIMILAR_WORKER_URL'] ||
  'https://github.com/Zizzp0318/Stash/releases/download/sim-worker-v1/stash-similar-worker-v1.zip'
/** 组件 zip 的 SHA-256（十六进制；空串 = 不校验，仅供本地开发） */
const WORKER_SHA256 =
  process.env['STASH_SIMILAR_WORKER_SHA256'] || 'df7f761df089e70f2c55583d4cca2d2a8a9df60fe48a172842b7e7c685b6286f'
/** 解压后的可执行文件名 */
const WORKER_EXE = 'stash-similar-worker.exe'

export interface CnnWorkerStatus {
  installed: boolean
  /** 组件版本（worker.json 里的 version） */
  version: string | null
  /** 模型标识 */
  model: string
  /** 是否由环境变量指定了非默认位置（开发/测试） */
  customDir: boolean
}

export interface CnnWorkerInstallProgress {
  phase: 'download' | 'verify' | 'extract' | 'done' | 'error'
  received?: number
  total?: number
  percent?: number
  error?: string
}

export interface CnnEmbedding {
  vec: Float32Array
  sig: string | null
}

type Conn = { db: DB; path: string }

function userWorkerDir(): string {
  return join(app.getPath('userData'), 'similar-worker')
}

/** 组件安装目录：环境变量可指向开发/测试用的目录 */
export function workerDir(): string {
  return process.env['STASH_SIMILAR_WORKER_DIR'] || userWorkerDir()
}

/** worker 启动方式：优先 STASH_SIMILAR_WORKER_PY（开发/冒烟），其次安装目录里的 exe */
function workerLaunch(): { cmd: string; args: string[] } | null {
  const py = process.env['STASH_SIMILAR_WORKER_PY']
  if (py && existsSync(py)) {
    return { cmd: process.env['STASH_SIMILAR_PYTHON'] || 'python', args: [py] }
  }
  const exe = join(workerDir(), WORKER_EXE)
  if (existsSync(exe)) return { cmd: exe, args: [] }
  return null
}

export function workerStatus(): CnnWorkerStatus {
  const launch = workerLaunch()
  let version: string | null = null
  try {
    const meta = JSON.parse(readFileSync(join(workerDir(), 'worker.json'), 'utf8')) as { version?: string }
    if (meta.version) version = String(meta.version)
  } catch {
    /* 没有 worker.json 也允许运行（按已安装处理） */
  }
  return {
    installed: !!launch,
    version,
    model: CNN_MODEL,
    customDir: !!process.env['STASH_SIMILAR_WORKER_DIR'] || !!process.env['STASH_SIMILAR_WORKER_PY']
  }
}

/* ==================== 组件下载 / 安装 ==================== */

function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256')
    const rs = createReadStream(file)
    rs.on('data', (d) => h.update(d))
    rs.on('error', reject)
    rs.on('end', () => resolve(h.digest('hex')))
  })
}

function downloadToFile(
  url: string,
  dest: string,
  onProgress: (received: number, total: number) => void,
  depth = 0
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (depth > 6) {
      reject(new Error('ERR_WORKER_DOWNLOAD_REDIRECT'))
      return
    }
    const mod = url.startsWith('https:') ? https : http
    const req = mod.get(url, { headers: { 'User-Agent': 'Stash' } }, (res) => {
      const code = res.statusCode ?? 0
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume()
        const next = new URL(res.headers.location, url).toString()
        downloadToFile(next, dest, onProgress, depth + 1).then(resolve, reject)
        return
      }
      if (code !== 200) {
        res.resume()
        reject(new Error(`ERR_WORKER_DOWNLOAD_HTTP_${code}`))
        return
      }
      const total = Number(res.headers['content-length'] || 0)
      let received = 0
      const ws = createWriteStream(dest)
      let done = false
      const fail = (e: unknown): void => {
        if (done) return
        done = true
        ws.destroy()
        reject(e)
      }
      res.on('data', (chunk: Buffer) => {
        received += chunk.length
        onProgress(received, total)
      })
      res.on('error', fail)
      ws.on('error', fail)
      ws.on('finish', () => {
        if (done) return
        done = true
        onProgress(received, total)
        resolve()
      })
      res.pipe(ws)
    })
    req.setTimeout(120000, () => req.destroy(new Error('ERR_WORKER_DOWNLOAD_TIMEOUT')))
    req.on('error', reject)
  })
}

function runCommand(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true })
    let err = ''
    child.stderr.on('data', (d: Buffer) => {
      err += d.toString()
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`ERR_WORKER_EXTRACT: ${err.slice(-300)}`))
    })
  })
}

async function extractZip(zip: string, destDir: string): Promise<void> {
  mkdirSync(destDir, { recursive: true })
  // 必须点名 Windows 自带的 bsdtar：PATH 里若混入 Git 的 GNU tar，它不认 zip；
  // 找不到系统 tar 才退回 PATH 与系统自带的 Expand-Archive。
  const sysTar = join(process.env['SystemRoot'] || 'C:\\Windows', 'System32', 'tar.exe')
  const tarCmd = existsSync(sysTar) ? sysTar : 'tar'
  try {
    await runCommand(tarCmd, ['-xf', zip, '-C', destDir])
  } catch (e1) {
    // Win10 1803+ 自带 bsdtar；极老环境退回系统自带的 Expand-Archive
    const q = (p: string): string => p.replace(/'/g, "''")
    try {
      await runCommand('powershell', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Expand-Archive -LiteralPath '${q(zip)}' -DestinationPath '${q(destDir)}' -Force`
      ])
    } catch (e2) {
      throw new Error(`ERR_WORKER_EXTRACT: ${String((e1 as Error).message)} / ${String((e2 as Error).message)}`)
    }
  }
}

let installBusy = false

async function installFromZip(
  zip: string,
  emit: (p: CnnWorkerInstallProgress) => void
): Promise<CnnWorkerStatus> {
  if (installBusy) throw new Error('ERR_WORKER_INSTALLING')
  installBusy = true
  const finalDir = userWorkerDir()
  const tmpDest = `${finalDir}.tmp-${Date.now()}`
  try {
    emit({ phase: 'verify' })
    const expected = WORKER_SHA256
    if (expected) {
      const got = await sha256File(zip)
      if (got.toLowerCase() !== expected.toLowerCase()) throw new Error('ERR_WORKER_CHECKSUM')
    }
    emit({ phase: 'extract' })
    rmSync(tmpDest, { recursive: true, force: true })
    await extractZip(zip, tmpDest)
    // 压缩包内应直接是 worker 根目录；兼容多套一层目录的情况
    let root = tmpDest
    if (!existsSync(join(root, WORKER_EXE))) {
      const alt = join(tmpDest, 'stash-similar-worker')
      if (existsSync(join(alt, WORKER_EXE))) root = alt
    }
    if (!existsSync(join(root, WORKER_EXE))) throw new Error('ERR_WORKER_BAD_PACKAGE')
    killActiveWorker()
    mkdirSync(dirname(finalDir), { recursive: true })
    rmSync(finalDir, { recursive: true, force: true })
    renameSync(root, finalDir)
    emit({ phase: 'done', percent: 100 })
    return workerStatus()
  } catch (e) {
    emit({ phase: 'error', error: String((e as Error).message ?? e) })
    throw e
  } finally {
    installBusy = false
    try {
      rmSync(tmpDest, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
}

export async function installWorker(
  emit: (p: CnnWorkerInstallProgress) => void
): Promise<CnnWorkerStatus> {
  const zip = join(tmpdir(), `stash-similar-worker-${Date.now()}.zip`)
  try {
    await downloadToFile(WORKER_URL, zip, (received, total) => {
      emit({
        phase: 'download',
        received,
        total,
        percent: total > 0 ? Math.min(100, Math.round((received / total) * 100)) : undefined
      })
    })
    return await installFromZip(zip, emit)
  } catch (e) {
    emit({ phase: 'error', error: String((e as Error).message ?? e) })
    throw e
  } finally {
    try {
      rmSync(zip, { force: true })
    } catch {
      /* ignore */
    }
  }
}

export async function installWorkerFromFile(
  zip: string,
  emit: (p: CnnWorkerInstallProgress) => void
): Promise<CnnWorkerStatus> {
  try {
    return await installFromZip(zip, emit)
  } catch (e) {
    emit({ phase: 'error', error: String((e as Error).message ?? e) })
    throw e
  }
}

/* ==================== 向量粗筛签名（64 位随机超平面） ==================== */

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const projCache = new Map<number, Float32Array[]>()
function projections(dim: number): Float32Array[] {
  let p = projCache.get(dim)
  if (p) return p
  const rng = mulberry32(0x51a7c0de)
  const scale = 1 / Math.sqrt(dim)
  p = []
  for (let k = 0; k < 64; k++) {
    const w = new Float32Array(dim)
    for (let i = 0; i < dim; i++) w[i] = rng() < 0.5 ? -scale : scale
    p.push(w)
  }
  projCache.set(dim, p)
  return p
}

/** 把向量压成 64 位符号签名（16 位 hex）；仅用于候选粗筛，最终仍以余弦为准 */
export function coarseSig(vec: Float32Array): string {
  const proj = projections(vec.length)
  let hi = 0
  let lo = 0
  for (let k = 0; k < 64; k++) {
    const w = proj[k]
    let s = 0
    for (let i = 0; i < vec.length; i++) s += vec[i] * w[i]
    if (s > 0) {
      if (k < 32) hi |= 1 << k
      else lo |= 1 << (k - 32)
    }
  }
  return (hi >>> 0).toString(16).padStart(8, '0') + (lo >>> 0).toString(16).padStart(8, '0')
}

const SIG_RE = /^[0-9a-f]{16}$/
export function isCoarseSig(v: unknown): v is string {
  return typeof v === 'string' && SIG_RE.test(v)
}

function popcount32(x: number): number {
  x = x - ((x >>> 1) & 0x55555555)
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333)
  return ((((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24) >>> 0
}

/** 两个粗筛签名的汉明距离；非法/缺失返回 99（保守：不挡候选） */
export function sigHamming(a: string | null | undefined, b: string | null | undefined): number {
  if (!isCoarseSig(a) || !isCoarseSig(b)) return 99
  const ah = parseInt(a.slice(0, 8), 16) >>> 0
  const al = parseInt(a.slice(8, 16), 16) >>> 0
  const bh = parseInt(b.slice(0, 8), 16) >>> 0
  const bl = parseInt(b.slice(8, 16), 16) >>> 0
  return popcount32((ah ^ bh) >>> 0) + popcount32((al ^ bl) >>> 0)
}

/** 粗筛：签名汉明距离不超过阈值才值得算完整余弦 */
export function coarsePass(a: string | null | undefined, b: string | null | undefined): boolean {
  return sigHamming(a, b) <= COARSE_SIG_MAX
}

function normalizeVec(v: Float32Array): boolean {
  let s = 0
  for (let i = 0; i < v.length; i++) s += v[i] * v[i]
  const n = Math.sqrt(s)
  if (!n || !Number.isFinite(n)) return false
  for (let i = 0; i < v.length; i++) v[i] /= n
  return true
}

/* ==================== 范围 SQL ==================== */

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

/** 范围内还缺 AI 特征（既没有成功向量、也没有失败哨兵行）的图片数 */
export function countMissingCnn(db: DB, folderId: number | null): number {
  const sc = scopeFilter(folderId)
  const row = db
    .prepare(
      `${sc.withSql}SELECT count(*) AS c FROM assets a
       WHERE a.type='image' AND a.missing=0 AND a.deleted_at IS NULL
         AND a.content_hash IS NOT NULL AND a.content_hash <> ''
         AND (a.phash IS NULL OR a.phash <> '')
         AND NOT EXISTS (
           SELECT 1 FROM asset_embeddings e WHERE e.content_hash = a.content_hash AND e.model = ?
         )${sc.whereSql}`
    )
    .get(...sc.params, CNN_MODEL) as { c: number }
  return row.c
}

/* ==================== 算特征（worker 调用） ==================== */

let activeWorker: ChildProcess | null = null
export function killActiveWorker(): void {
  if (activeWorker && !activeWorker.killed) {
    try {
      activeWorker.kill()
    } catch {
      /* ignore */
    }
  }
  activeWorker = null
}

interface MissingRow {
  id: number
  content_hash: string
  rel_path: string
  ext: string
}

/**
 * 给范围内缺 AI 特征的图片补算向量并写库（失败写哨兵行 `vec IS NULL`，不再反复重试）。
 * `onProgress`：done/total 为需要计算的图片数进度（phase 由上层包装成 cnn）。
 */
export async function ensureCnnEmbeddings(
  conn: Conn,
  folderId: number | null,
  onProgress: (p: { done: number; total: number }) => void
): Promise<void> {
  const { db, path: libPath } = conn
  const launch = workerLaunch()
  if (!launch) throw new Error('ERR_WORKER_NOT_INSTALLED')

  const sc = scopeFilter(folderId)
  const raw = db
    .prepare(
      `${sc.withSql}SELECT a.id, a.content_hash, a.rel_path, a.ext FROM assets a
       WHERE a.type='image' AND a.missing=0 AND a.deleted_at IS NULL
         AND a.content_hash IS NOT NULL AND a.content_hash <> ''
         AND (a.phash IS NULL OR a.phash <> '')
         AND NOT EXISTS (
           SELECT 1 FROM asset_embeddings e WHERE e.content_hash = a.content_hash AND e.model = ?
         )${sc.whereSql}
       ORDER BY a.id`
    )
    .all(...sc.params, CNN_MODEL) as unknown as MissingRow[]

  // 同一 content_hash 的多份副本只算一次
  const entries: MissingRow[] = []
  const seen = new Set<string>()
  for (const r of raw) {
    if (!isThumbHash(r.content_hash) || seen.has(r.content_hash)) continue
    seen.add(r.content_hash)
    entries.push(r)
  }
  const total = entries.length
  onProgress({ done: 0, total })
  if (total === 0) return

  const workDir = mkdtempSync(join(tmpdir(), 'stash-cnn-'))
  const inputDir = join(workDir, 'in')
  mkdirSync(inputDir, { recursive: true })
  const outPrefix = join(workDir, 'out')
  try {
    // 1) 规范化输入图（并发 4）；单张解码失败不拖垮整批（它不会出现在 worker 结果里，后面写哨兵）
    let next = 0
    const prepWorker = async (): Promise<void> => {
      while (true) {
        const i = next++
        if (i >= total) return
        if (getLibrary()?.path !== libPath) throw new Error('ERR_LIBRARY_CHANGED')
        const e = entries[i]
        try {
          const abs = resolveInLib(libPath, e.rel_path)
          await makeCnnInput(abs, e.ext, join(inputDir, `${i}.jpg`))
        } catch {
          /* 单张失败留空，worker 只处理已生成的 jpg */
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, total) }, () => prepWorker()))

    // 2) 调 worker：把它的进度行转给上层
    const result = await runWorker(launch, inputDir, outPrefix, libPath, (done) => {
      onProgress({ done: Math.min(done, total), total })
    })

    // 3) 写库（事务）：成功写向量 + 粗筛签名，没回来的写失败哨兵
    const dim = result.dim
    const bin = readFileSync(`${outPrefix}.bin`)
    if (result.order.length * dim * 4 > bin.length) throw new Error('ERR_WORKER_BAD_OUTPUT')
    const ins = db.prepare(
      `INSERT OR REPLACE INTO asset_embeddings(content_hash, model, dim, vec, sig, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    const now = Date.now()
    const doneHashes = new Set<string>()
    db.exec('BEGIN')
    try {
      for (let k = 0; k < result.order.length; k++) {
        const idx = Number.parseInt(result.order[k].replace(/\.jpg$/i, ''), 10)
        const e = entries[idx]
        if (!e) continue
        const off = k * dim * 4
        const vec = new Float32Array(dim)
        for (let j = 0; j < dim; j++) vec[j] = bin.readFloatLE(off + j * 4)
        if (!normalizeVec(vec)) {
          ins.run(e.content_hash, CNN_MODEL, 0, null, null, now)
        } else {
          const buf = Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength)
          ins.run(e.content_hash, CNN_MODEL, dim, buf, coarseSig(vec), now)
        }
        doneHashes.add(e.content_hash)
      }
      for (const e of entries) {
        if (!doneHashes.has(e.content_hash)) ins.run(e.content_hash, CNN_MODEL, 0, null, null, now)
      }
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
    onProgress({ done: total, total })
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
}

interface WorkerRunResult {
  dim: number
  order: string[]
  failed: string[]
}

function runWorker(
  launch: { cmd: string; args: string[] },
  inputDir: string,
  outPrefix: string,
  libPath: string,
  onDone: (done: number) => void
): Promise<WorkerRunResult> {
  const env = {
    ...process.env,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUNBUFFERED: '1',
    // torchvision 权重缓存固定在组件目录里（组件包内已带，离线可用）
    TORCH_HOME: join(workerDir(), 'torch-cache')
  }
  return new Promise((resolve, reject) => {
    let child: ChildProcess
    try {
      child = spawn(launch.cmd, [...launch.args, '--input', inputDir, '--out', outPrefix], {
        windowsHide: true,
        env
      })
    } catch (e) {
      reject(e)
      return
    }
    activeWorker = child
    let stdoutBuf = ''
    let stderrBuf = ''
    let logs = ''
    let settled = false
    const timer = setInterval(() => {
      if (getLibrary()?.path !== libPath) {
        try {
          child.kill()
        } catch {
          /* ignore */
        }
      }
    }, 800)
    const finish = (err: Error | null, value?: WorkerRunResult): void => {
      if (settled) return
      settled = true
      clearInterval(timer)
      if (activeWorker === child) activeWorker = null
      if (err) {
        const tail = (stderrBuf + '\n' + logs).trim().slice(-800)
        reject(new Error(`${err.message}${tail ? ` :: ${tail}` : ''}`))
      } else if (value) resolve(value)
    }
    const handleLine = (line: string): void => {
      if (line.startsWith('@@PROGRESS ')) {
        try {
          const p = JSON.parse(line.slice(11)) as { done?: number }
          if (typeof p.done === 'number') onDone(p.done)
        } catch {
          /* ignore malformed line */
        }
        return
      }
      if (line.trim()) logs = (logs + '\n' + line).slice(-1600)
    }
    child.stdout?.on('data', (d: Buffer) => {
      stdoutBuf += d.toString()
      let i: number
      while ((i = stdoutBuf.indexOf('\n')) >= 0) {
        handleLine(stdoutBuf.slice(0, i).replace(/\r$/, ''))
        stdoutBuf = stdoutBuf.slice(i + 1)
      }
    })
    child.stderr?.on('data', (d: Buffer) => {
      stderrBuf += d.toString()
      stderrBuf = stderrBuf.slice(-2000)
    })
    child.on('error', (e) => finish(e as Error))
    child.on('close', (code) => {
      if (stdoutBuf.trim()) handleLine(stdoutBuf.trim())
      if (getLibrary()?.path !== libPath) {
        finish(new Error('ERR_LIBRARY_CHANGED'))
        return
      }
      if (code !== 0) {
        finish(new Error(`ERR_WORKER_EXIT_${code}`))
        return
      }
      try {
        const meta = JSON.parse(readFileSync(`${outPrefix}.json`, 'utf8')) as {
          dim?: number
          order?: string[]
          failed?: string[]
        }
        if (!meta.dim || !Array.isArray(meta.order)) throw new Error('ERR_WORKER_BAD_JSON')
        finish(null, { dim: meta.dim, order: meta.order, failed: meta.failed ?? [] })
      } catch (e) {
        finish(new Error(`ERR_WORKER_OUTPUT: ${String((e as Error).message ?? e)}`))
      }
    })
  })
}

/* ==================== 读取已缓存向量 ==================== */

export function loadCnnEmbeddings(db: DB, folderId: number | null): Map<string, CnnEmbedding> {
  const sc = scopeFilter(folderId)
  const rows = db
    .prepare(
      `${sc.withSql}SELECT e.content_hash AS h, e.dim AS dim, e.vec AS vec, e.sig AS sig
       FROM assets a JOIN asset_embeddings e ON e.content_hash = a.content_hash AND e.model = ?
       WHERE a.type='image' AND a.missing=0 AND a.deleted_at IS NULL
         AND a.content_hash IS NOT NULL AND a.content_hash <> ''
         AND e.vec IS NOT NULL AND e.dim > 0${sc.whereSql}
       GROUP BY e.content_hash`
    )
    .all(...sc.params, CNN_MODEL) as unknown as Array<{
      h: string
      dim: number
      vec: Buffer
      sig: string | null
    }>
  const map = new Map<string, CnnEmbedding>()
  for (const r of rows) {
    if (!r.vec || r.vec.byteLength !== r.dim * 4) continue
    const copy = new Uint8Array(r.vec)
    const vec = new Float32Array(copy.buffer, copy.byteOffset, r.dim)
    map.set(r.h, { vec, sig: r.sig })
  }
  return map
}

/** 两个单位向量的余弦相似度（入参已在存库前归一化） */
export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0
  let s = 0
  for (let i = 0; i < a.length; i++) s += a[i] * b[i]
  return s
}
