import { copyFileSync, existsSync, mkdirSync, readSync, closeSync, openSync, statSync, readdirSync } from 'fs'
import type { Dirent } from 'fs'
import { basename, dirname, extname, join } from 'path'
import { createHash } from 'crypto'
import { BrowserWindow } from 'electron'
import { requireCurrent, mkdirRel } from './library'
import { getSettings } from './config'
import { uniqueName } from './naming'
import { moveFileSync } from './fsutil'
import { resolveInLib, toRel } from './paths'
import type { DB } from './db'
import { relPathTaken } from './db'

/**
 * 素材类型。
 *
 * `'file'` = **能导入、但不能预览**的任意格式（psd / ai / zip / pdf / exe …）。
 * 它没有对应的预览器，界面上只给一个「用系统默认应用打开」的出口 —— 见 `preview.ts`
 * 与 `PreviewFile.vue`。为什么不干脆不导入：用户把整个文件夹拖进来时，被静默丢掉的那几个
 * 正是他最想留住的工程文件；而"看不见文件"比"打不开预览"糟糕得多。
 */
export type AssetType = 'image' | 'video' | 'audio' | 'text' | 'file'

/**
 * 扩展名 → 素材类型。**这是「能预览的格式」的唯一真相源**（`watcher.ts` 也 import 它）。
 *
 * ⚠️ 不在这张表里的扩展名**不再等于"不导入"**，而是 `typeOfExt` 判成 `'file'`。
 * 想在导入阶段真正拒掉某个格式，请加到 `BLOCKED_EXT` / `JUNK_NAMES`，别在这里"省略"。
 *
 * ⚠️ **HEIC / HEIF 现在支持了（2026-11 决策反转，别再往回改）**：预编译 sharp 的 libheif
 * 确实不带 HEVC 解码器（`heifsave: Unsupported compression`；DLL 里查不到 `libde265`/`dav1d`），
 * 所以这三个扩展名**不能**交给 sharp 解 —— 但它们走的是 `services/heif.ts` 的 heif2jpeg
 * （libheif + libde265，Rust N-API），解出 JPEG 中间件再交回 sharp 缩放/取色/派生。
 * 实测（本机 4 个真样本，含 iPhone 12MP 的 5 格 tile-grid）：单张 139–734 ms，
 * 4 张 12MP 并发 1828 ms。**加回这三个键的前提是 `heif.ts` 在位**，否则就是
 * 「导入成功、卡片永远空白、还不报错」——比不支持更糟。
 *
 * ⚠️ **别拿扩展名列表当证据**：`sharp.format.heif.input.fileSuffix` 只有 `['.avif']`，
 * 但 sharp 解码按**魔数嗅探**，不看扩展名 —— 把一份 AVIF 改名成 `.heic` 照样读得出来
 * （`metadata().format` 仍是 `heif`）。所以「改名 .heic 也能解」不能证明支持 HEIC，
 * 只能证明那份文件本来就不是 HEIC。
 */
export const EXT_TYPE: Record<string, AssetType> = {
  jpg: 'image', jpeg: 'image', png: 'image', webp: 'image', gif: 'image',
  bmp: 'image', tiff: 'image', tif: 'image', svg: 'image',
  // Apple / 索尼 / 哈苏的 HEIF 系（走 heif.ts 解码，见上面的说明）
  heic: 'image', heif: 'image', hif: 'image',
  mp4: 'video', mov: 'video', mkv: 'video', webm: 'video', avi: 'video',
  mp3: 'audio', wav: 'audio', flac: 'audio', aac: 'audio', ogg: 'audio', m4a: 'audio',
  txt: 'text', md: 'text'
}

/**
 * **永不导入 / 永不索引**的扩展名：内部临时产物。
 *
 * 以前它们靠在 `EXT_TYPE` 里"不存在"被挡掉（`compress.ts` 的 `.stash-compress-*.tmp`
 * 就吃了这层保护）。放开任意格式导入之后，这层隐含保护会失效 —— 压缩过程中写下的
 * 临时文件会被 watcher 当成新素材索引进来，所以必须显式列出来。
 */
const BLOCKED_EXT = new Set(['tmp'])

/**
 * **永不导入 / 永不索引**的文件名（小写比较）。系统垃圾不带 `.` 前缀，扩展名白名单挡不住。
 */
const JUNK_NAMES = new Set(['thumbs.db', 'desktop.ini'])

/** 是否是系统垃圾文件名（`.DS_Store` 这类点开头的一并由 `startsWith('.')` 挡住） */
export function isJunkName(name: string): boolean {
  const n = name.toLowerCase()
  return JUNK_NAMES.has(n) || n.startsWith('.')
}

/**
 * 扩展名 → 素材类型。**「能不能进库」与「是什么类型」的唯一判据**（`watcher.ts` 共用）。
 *
 * - 未知扩展名 → `'file'`（能导入、不能预览，界面上给系统打开按钮）
 * - 内部临时产物 → `null`，调用方必须把它当作"不要这个文件"
 *
 * 返回 `null` 而不是抛错，是因为扫目录的调用方本来就在 `continue` 分支上。
 */
export function typeOfExt(ext: string): AssetType | null {
  if (BLOCKED_EXT.has(ext)) return null
  return EXT_TYPE[ext] ?? 'file'
}

/**
 * 内容哈希：size + 前 64KB 的 sha1 前 20 位（仅用于缓存命名与查重）。
 * **导出供 preview.ts 复用** —— 改了内容必须同步哈希，两侧算法绝不能分裂，
 * 否则派生缓存与缩略图会各认一套 key。
 */
export function contentHash(file: string): string {
  const st = statSync(file)
  const fd = openSync(file, 'r')
  try {
    const buf = Buffer.alloc(Math.min(65536, st.size))
    readSync(fd, buf, 0, buf.length, 0)
    return createHash('sha1').update(`${st.size}:`).update(buf).digest('hex').slice(0, 20)
  } finally {
    closeSync(fd)
  }
}

export interface ImportArgs {
  paths: string[]
  folderId?: number | null
  mode?: 'copy' | 'move'
  onProgress?: (p: { importId: number; done: number; total: number }) => void
  onDone?: (r: ImportResult) => void
}

/**
 * 一条导入失败记录。
 *
 * `batch` / `count` 是**批次提交失败**（整批）的机器可读标记 —— 渲染层（`importFailedText`）
 * 据此换用「整批」措辞，避免把「整批 N 个都没进索引」误渲染成「某一个文件失败」。
 * 逐文件失败不设这两个字段。
 */
export interface ImportFailItem {
  path: string
  error: string
  /** 该条代表一次「整批提交失败」，不是单个文件 */
  batch?: boolean
  /** `batch === true` 时：本次失败涉及的文件条数（整批） */
  count?: number
}

export interface ImportResult {
  importId: number
  added: number
  /** 因内容重复 / 内部临时产物被跳过的数量（两个成因共用这一个计数器） */
  skipped: number
  /** 因目标目录已有同名文件、被自动改成 `名字 (1).ext` 的数量 */
  renamed: number
  failed: ImportFailItem[]
  /**
   * **仅文件夹导入**会带：本次因此在 `folders` 表里新增的目录行数。
   * 可选 —— `importFiles` 的结果对象里**不会出现这个键**（逐字节保持旧形状）。
   */
  dirsCreated?: number
}

let importSeq = 0

/**
 * 让位一次：把控制权还给事件循环，让 IPC / 定时器 / 渲染层消息能插进来跑一轮。
 *
 * 用 `setImmediate` 而不是 `setTimeout(0)`：前者在当前 poll 阶段结束后立即执行，
 * 不会被 1ms 的定时器粒度拖慢 —— 与 `watcher.ts`、`cache.ts`、`usage.ts` 里的让位同源。
 */
function yieldToLoop(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve))
}

/**
 * 让位粒度：**每处理完这么多个文件**，先提交当前批次、再让出一次事件循环。
 *
 * 为什么必须有这个让位（P0）：`runImport` 的主循环原本是**纯同步**的
 * （`statSync → contentHash → uniqueName → copyFileSync → insStmt.run`，循环体内零 `await`），
 * 它虽然包在 async IIFE 里，但那只做到「不阻塞 IPC 的**返回**」，没有把事件循环还回去。
 * 实测 1000 张 200KB 图片：导入 2643ms，期间主进程 `sys:ping` 探针 **0 次响应**
 * （基线 0.3ms）；而 `stash://` 协议的 handler 同样在主进程 → 缩略图、翻页、窗口按钮
 * 全部无响应，用户感知就是「点导入，软件卡死」。2 万张小图是 72 秒。
 *
 * 取值 20 的依据（实测 2.6ms/文件）：
 * - 太小（每 1~5 个）：commit 次数暴涨。WAL 下每次 COMMIT 仍有一次 write + 元数据更新，
 *   在 2 万文件的量级上会把「多出来的 commit」累到秒级；
 * - 太大（每 100+ 个）：单段冻结 260ms 起，已经越过人能明显感知的卡顿阈值；
 * - 20 个 ≈ **50ms/段**，既远低于 ~100ms 的感知阈值，又只把 commit 次数抬到原来的 1/25。
 * 与 `assets.ts` 的 `exportAssets()`（同样 20）保持同一个量级，减少"两处各有一套数字"的记忆负担。
 */
const YIELD_EVERY = 20

/**
 * 时间兜底：即便没攒够 `YIELD_EVERY` 个，累计同步耗时超过这个值也让位一次。
 *
 * 为什么计数粒度不够：`YIELD_EVERY` 是按**文件个数**算的，而单个文件的成本跟体积强相关 ——
 * 20 个 200KB 图片是 50ms，20 个 50MB 视频可能是一两秒。`copyFileSync` 是同步系统调用，
 * 文件越大单步越久。用 50ms 的时间闸兜住「少量大文件」这条路径（与 `watcher.ts` 的
 * `RECONCILE_YIELD_MS = 50` 同一个标定：远小于可感知阈值，又不会把事件循环往返次数抬太多）。
 */
const YIELD_MS = 50

/**
 * 导入**串行队列**：同一时刻只允许一个导入在跑，后来的挂到链尾排队。
 *
 * 为什么必须有（这是「循环里加 `await`」的必然配套，不是可选优化）：
 * 改前主循环是纯同步的，一次导入会把事件循环占满，第二个导入**根本插不进来**；
 * 加了让位之后，A 可能在让位点（此时 `inTx` 已为 false）停住、B 从队列外开始跑。
 * 两个导入交错会带来两类问题：
 *  1. **重复行**：A 已经把某文件物理拷入、但这一批还没 COMMIT，B 的 `dupStmt` 查不到那行
 *     （内容去重是按 `content_hash` 查库），于是 B 给同一份内容再建一行（`uniqueName` 只保证
 *     不覆盖、会改成 `名字 (1).ext`）—— 用户看到「同一张图两个卡片」。改前不可能发生。
 *  2. **事务泄漏会被放大**：如果某次导入的 `BEGIN…COMMIT` 之间意外逃出异常（例如 finally 里
 *     `webContents.send` 撞上已销毁的窗口时抛错），事务会**留在打开状态**；此后任何一次
 *     `db.exec('BEGIN')` 都会失败（`cannot start a transaction within a transaction`），
 *     而 `inTx` 各是各的局部变量、谁也看不见谁。串行化把「同一时刻只有一个导入在动事务」
 *     这条不变量重新钉死。
 *
 * 串行化对齐的是**改前的实际行为**（导入天生排队），所以这不是行为变更，而是把让位弄丢的
 * 那条隐含保证补回来。渲染层的导入浮层本来也只认一个 `import:done`，排队不影响它收尾。
 *
 * ⚠️ 约束：`runImport` 必须继续**同步**返回 `{ importId }`（`main.ts` 的 IPC 依赖它），
 * 所以 `importId` 的分配与 `requireCurrent()` 都留在同步段，只有「主体」挂到链尾。
 */
let importChain: Promise<void> = Promise.resolve()

/**
 * 一条待导入条目。
 *
 * `relDir` = 该文件在**目标文件夹内部**应有的子目录（`/` 分隔，`''` = 直接放进目标文件夹）。
 * 单个文件导入时它恒为 `''`；文件夹导入用它保留磁盘上的目录层级。
 */
export interface ImportEntry {
  src: string
  relDir: string
}

/** 一次扫描的产物 */
interface CollectResult {
  /** 真正会尝试导入的条目（任意格式；只排除内部临时产物与系统垃圾） */
  entries: ImportEntry[]
  /** 扫描阶段就已确定要计入 `skipped` 的条数（扩展名不受支持） */
  skipped: number
}

/** 解析后的目标目录（缓存值） */
interface TargetDir {
  /** `folders.id` */
  id: number
  /** 库内相对路径（`/` 分隔） */
  path: string
  /** 磁盘上的绝对目录 */
  dest: string
}

interface RunImportOptions {
  /**
   * 惰性取条目。
   *
   * 为什么不直接传 `entries`：文件夹扫描是**同步 fs IO**（`readdirSync` + 显式栈），上千个
   * 子目录在主进程里同步跑完会把窗口绘制一起卡住；放进异步主体里执行，至少能让 `runImport`
   * 先返回 `{ importId }`（IPC 不被堵在返回上）。
   *
   * ⚠️ **但扫描本身仍是同步的**：它跑在 `runBody` 的第一个语句，此时还没有任何让位点，
   * 所以「20k 文件的文件夹导入」在第一个文件被处理之前仍会冻几百 ms ~ 数秒。
   * 要根治得把 `scanFolder` 改成异步分块遍历（与本次主循环让位是两个工单，别混在一起改）。
   * 单文件导入这里只是一次 `map`，语义与原来完全一致。
   */
  collect: () => CollectResult
  folderId: number | null
  /**
   * `folderId === null` 时的落点覆盖：在**库根**下建这个名字的目录并当作 base。
   *
   * 只有 `importFolder` 会传（且仅当用户当时在「所有素材」/标签视图，没有「当前文件夹」）。
   * 为什么不复用「未分类」兜底：用户点「所有素材」后导入「风景」，期望的是 `风景/a.png`，
   * 而不是库里凭空多出一层他没建过的 `未分类/风景/a.png` —— 那层会一直堆在侧栏里。
   *
   * 留 `undefined` 就沿用「未分类」兜底（`importFiles` 走这条：单个文件没有"自身名字"可当落点，
   * 而 `assets.folder_id` 是 NOT NULL，必须有真实文件夹）。
   */
  rootBaseName?: string
  mode?: 'copy' | 'move'
  onProgress?: (p: { importId: number; done: number; total: number }) => void
  onDone?: (r: ImportResult) => void
}

/**
 * 导入管线的**唯一**实现：`importFiles`（选文件/拖文件）与 `importFolder`（选文件夹）
 * 都收敛到这里，区别只在 `collect()` 给出什么条目。
 *
 * ⚠️ **`importFiles` 的对外签名与可观测行为必须一字不变** —— 13 个冒烟文件直接 import 它。
 * 抽取时逐字保留了原来的顺序（stat → 扩展名 → 哈希/查重 → 命名 → 物理复制 → 入库 → 进度）、
 * 批提交区间（500 条）、以及「`skipped` 混装重复与不支持格式」的语义。
 *
 * ⚠️ **循环里现在有 `await`（每 `YIELD_EVERY` 个文件让位一次），所以事务边界是硬约束**：
 * 项目铁律是「事务内禁止出现 await」—— 一旦开着事务让位，其它同步 IPC 就会读到未提交的
 * 中间态，甚至撞上 `BEGIN` 嵌套报错。因此让位**必须**遵守「`commitBatch()` → `await`」这个
 * 顺序（`commitBatch` 在 `inTx === false` 时是空操作），绝不允许反过来。
 * 详见循环 `finally` 里那段注释与 `YIELD_EVERY` 的说明。
 */
function runImport(opts: RunImportOptions): { importId: number } {
  const { db, path: libPath } = requireCurrent()
  const importId = ++importSeq
  // 调用方没指定方式就按设置走（用时现读，不做模块级快照）
  const mode = opts.mode ?? getSettings().importing.mode
  // 按内容去重也归设置管：关掉之后重复文件照样导入，靠 uniqueName 改名避开覆盖
  const dedupe = getSettings().importing.dedupe

  /**
   * **库身份守卫**：本次导入只许往「入队时捕获的那个库」里写。
   *
   * 为什么必须有（P1，真机实测过污染）：`db` / `libPath` 在 `runImport` 的**同步段**捕获，
   * 而主体挂在 `importChain` 上排队、循环里每 20 个文件还会让位 —— 这中间用户完全来得及切库。
   * 一旦发生，`db` 指向的是**已 close 的旧库**，而代码里但凡走 `requireCurrent()` 的地方
   * （`mkdirRel` → 建 folders 行 + 物理 mkdir、`relPathTaken` …）写的却是**新库**：
   *
   *   · 落点 `folderId === null` 时第一件事就是 `mkdirRel('未分类')` → 新库凭空多出一个
   *     「未分类」文件夹（folders 行 + 磁盘空目录），用户没建过它；
   *   · 文件夹导入时每个非空 `relDir` 还会再往新库建一层同名目录（`resolveDir` → `mkdirRel`）；
   *   · 逐文件 INSERT 打在已关闭的旧连接上 → 报「statement has been finalized / database is not open」
   *     这类裸 SQL 错，用户只看到「导入失败」而不知道是切库造成的；
   *   · 若切库恰好落在 `copyFileSync` 与 `BEGIN` 之间（微秒级窗口），旧库目录会留下一份
   *     **没有索引行的孤儿文件**；`mode === 'move'` 时源文件已被搬走，伤害更实。
   *
   * 实测基线（`--smoke-m1` 第 8 段，2026-11-30，改前）：切库后 B 库 `folders` 从 0 变 1。
   *
   * ⚠️ **绝不允许**改成「在 runBody 里重新 `requireCurrent()` 然后接着跑」—— 那是把用户
   * 没授权的导入**静默改道**到新库，比中止更糟。中止是唯一诚实的处理：已经提交的前缀留在
   * 原库（一致、可继续使用），剩下的明确告诉用户「库被切了，请回原库重新导入」。
   *
   * 抛出的错误码由渲染层 `importFailedText` 翻成人话（`ERR_LIBRARY_CHANGED`），
   * 并走 `importChain` 的顶层 catch → `import:done`（`path: '*'` 哨兵），浮层能正常收尾。
   */
  const assertSameLibrary = (): void => {
    let same = false
    try {
      // 库被关掉时 requireCurrent() 抛 ERR_NO_LIBRARY —— 对本守卫而言与「换了库」等价
      same = requireCurrent().db === db
    } catch {
      same = false
    }
    if (!same) throw new Error('ERR_LIBRARY_CHANGED')
  }

  /**
   * **部分计数快照**：中止（跨库 / 任何顶层异常）时 `import:done` 必须报真实前缀。
   *
   * 为什么不能直接写 0：循环里每 `YIELD_EVERY` 个文件提交一次，中止时库里**确实**已经有
   * 前 N 个了（且它们与磁盘文件一一对应、可正常使用）。上报 `added: 0` 会让用户和冒烟都
   * 以为「一个都没进去」→ 他会整批重导（`uniqueName` 一路加 ` (1)` 生成重复素材），
   * 而验收时「结果里的 added」与「库里真实新增行数」对不上，等于结果字段不可信。
   *
   * 更新点放在循环 `finally` 的 `done++` 之后（与进度计数同处），跳过/重复/失败三种分支全覆盖。
   */
  const counts = { added: 0, skipped: 0, renamed: 0 }

  /**
   * 一次导入的**主体**。同步段只做 `importId` 分配与 `requireCurrent()`（见 `importChain`），
   * 主体本身挂到串行队列尾巴上起跑 —— 这样 `runImport` 仍然立刻返回 `{ importId }`。
   */
  const runBody = async (): Promise<void> => {
    /*
     * 入口守卫。**必须是第一句**，理由有二：
     *  1. `opts.collect()` 对文件夹导入是**同步递归扫描**（上千目录数百 ms ~ 数秒），
     *     为一个注定要中止的导入先把磁盘扫一遍纯属浪费；
     *  2. 紧跟着的落点解析（`mkdirRel('未分类')`）与 `base.dest` 计算是**污染发生地**
     *     —— 它们一个写新库、一个指向旧库路径，错位即产生幽灵目录。
     */
    assertSameLibrary()

    // 条目（文件夹导入时含递归扫描）在异步块里取得，不卡 IPC 返回
    const { entries, skipped: preSkipped } = opts.collect()
    const total = entries.length

    // 目标文件夹（基准目录）：relDir === '' 的条目落在它里面
    let base: TargetDir
    if (opts.folderId != null) {
      const f = db.prepare('SELECT path FROM folders WHERE id=?').get(opts.folderId) as { path: string } | undefined
      if (!f) throw new Error('ERR_FOLDER_NOT_FOUND')
      base = { id: opts.folderId, path: f.path, dest: resolveInLib(libPath, f.path) }
    } else {
      // 未指定文件夹（用户当时在「所有素材」/ 标签视图）：
      // - 文件夹导入带了 `rootBaseName` → 在**库根**建这个目录当落点（`风景/a.png`）；
      // - 其余（单文件导入）→ 兜底到「未分类」：那时没有"自身名字"可当文件夹名，
      //   而 `assets.folder_id` 是 NOT NULL，必须有个真实文件夹。
      const made = mkdirRel(opts.rootBaseName ?? '未分类')
      base = { id: made.id, path: made.path, dest: resolveInLib(libPath, made.path) }
    }

    /**
     * `relDir` → 目标目录。**同一 relDir 只解析一次**：
     * 每个文件都走一遍 `mkdirRel`（多级 mkdir + 逐级查 folders 表）会让进度条明显卡顿。
     *
     * 用 `mkdirRel` 而不是新写一套建文件夹 API：它已经是「物理目录 + `ensureFolderRows`」
     * 的合并入口，且**幂等**（`folders` 里已有同 path 的行就复用该 id），
     * 所以导入到已有子目录不会炸、也不会产生重复文件夹。
     */
    const dirCache = new Map<string, TargetDir>([['', base]])
    const resolveDir = (relDir: string): TargetDir => {
      if (!relDir) return base
      const cached = dirCache.get(relDir)
      if (cached) return cached
      const folder = mkdirRel(toRel(base.path, relDir))
      const target: TargetDir = {
        id: folder.id,
        path: folder.path,
        dest: resolveInLib(libPath, folder.path)
      }
      dirCache.set(relDir, target)
      return target
    }

    const insStmt = db.prepare(
      `INSERT INTO assets(folder_id,name,rel_path,source_path,type,ext,size,content_hash,file_mtime,imported_at)
       VALUES(?,?,?,?,?,?,?,?,?,?)`
    )
    /*
     * 内容查重。
     *
     * ⚠️ 必须把 `missing` 一起取出来：同一份内容可能"活行 + 失效行"并存（删过又导过）。
     * `ORDER BY missing ASC` 让活行优先 —— 不限序的话 `get()` 可能先拿到失效那条，
     * 把"库里明明还有"误判成"可以复活"，进而把文件写到一条幽灵行的路径上。
     */
    const dupStmt = db.prepare(
      'SELECT id, rel_path, missing FROM assets WHERE content_hash=? ORDER BY missing ASC LIMIT 1'
    )


    let done = 0, added = 0, skipped = preSkipped, renamed = 0
    // 扫描阶段已确定的跳过数先落进快照：即使第一轮就中止，`skipped` 也不该报 0
    counts.skipped = skipped
    const failed: ImportFailItem[] = []
    /**
     * 单个事务**最多**攒这么多条再提交。
     *
     * 注意：循环里让位前也会调 `commitBatch()`（见 `finally`），所以实际提交间隔通常远小于 500
     * —— `BATCH` 现在是「单事务条数上限」，防止让位被某种原因跳过时事务无限长、WAL 无限膨胀。
     */
    const BATCH = 500
    /**
     * 上一次让位的时间戳，供 `YIELD_MS` 时间闸判断（见 `YIELD_EVERY` / `YIELD_MS`）。
     * 初值取进入循环的时刻：让位是「防止单段太长」，第一段也照样要受 50ms 约束。
     */
    let lastYield = Date.now()
    let inTx = false
    // 当前事务里「已 INSERT、尚未 COMMIT」的条数。用它（而不是 `added % BATCH`）来判断是否该成批提交：
    // COMMIT 失败时会从 `added` 里扣回本批条数，`added` 会回退。`added % BATCH` 在本实现下其实仍成立
    // （回滚恰好扣回一整批，`added` 仍停在 BATCH 的整数倍上，同余关系不破），但直接数 `batchInserts`
    // 与「每 BATCH 条提交一次」的意图一一对应、也不受 `added` 任何增减运算牵连，更不易在后续改动里被写错。
    let batchInserts = 0

    /**
     * 提交当前批次。**自己永不抛出** —— 这是本函数存在的全部意义。
     *
     * 为什么要这样：三处 COMMIT（批中间 / **让位前** / 收尾）任一处把异常抛出去都会坏事 ——
     *   · 批中间那处若抛出，会被外层「逐文件」的 catch 捕获、误记成「某个文件失败」，
     *     而 `added` 在这之前已经自增过 → 计数虚报；
     *   · 让位前那处更糟：它就在 `finally` 里，抛出会让异常从循环里逃出去、整次导入半途中断，
     *     后面的文件一个都不处理，用户却只看到"导入结束"；
     *   · 收尾那处若抛出，原本被空 catch 静默吞掉 → 文件已物理拷入库、索引却没落盘，
     *     用户却照常看到 `import:done` 的「导入成功」。
     *
     * 成功：COMMIT；`inTx=false`；`batchInserts` 归零。
     * 失败：尽力 ROLLBACK（本批 INSERT 随之作废）；`inTx=false`；从 `added` 里**扣回本批条数**
     *       （否则 `added` 反映了库里根本不存在的行）；`batchInserts` 归零；
     *       往 `failed` 追加一条**措辞诚实**的记录（见下）。
     */
    const commitBatch = (): void => {
      if (!inTx) return
      const n = batchInserts
      try {
        db.exec('COMMIT')
        inTx = false
        batchInserts = 0
      } catch (e) {
        // 回滚是「尽力而为」：即使回滚也失败，也无法再做更多，下面的记录如实反映「索引未写入」这个现实。
        try {
          db.exec('ROLLBACK')
        } catch {
          /* 回滚失败只能放任事务处于不确定态，但至少把失败如实上报给用户 */
        }
        inTx = false
        batchInserts = 0
        // 本批 INSERT 已随 ROLLBACK 全部作废 → 把之前误记的成功数扣回来，让 `added` 与库中实际行数一致。
        added -= n
        failed.push({
          // path 刻意**不含任何真实文件名**：它是「万一渲染层没认出 batch 标记」时的兜底，
          // 确保这条记录不会被当成某个真实文件去展示/重导。
          path: '（本批文件·索引未写入）',
          // error 只放**底层原因**（SQLite 的原始报错）。面向用户的那整句话由渲染层的
          // `importFailedText` 依据 batch/count 组装 —— 两处各写一遍会重复、且容易说得不一致。
          error: String((e as Error).message ?? e),
          // 机器可读标记：这是一次「整批提交失败」，涉及 n 个文件（渲染层据此换措辞）。
          batch: true,
          count: n
        })
      }
    }

    /**
     * 「复活」一条 `missing=1` 的旧行：把文件补回它原来的库内路径，复用行本身。
     *
     * 为什么不是"当重复跳过"：`missing=1` 的来源是文件被外部删除 / 移动盘掉线，而记录还在
     * （评分、标签、备注、提示词都在里面）。用户重新导入同一个文件，诉求就是"把它找回来"。
     * 以前 `dedupe` 只按 hash 全库查，命中这条幽灵行就当"库里已有"**静默跳过** ——
     * 用户看到"跳过 1 个（重复）"却什么也没回来，而库体检那边又在催他清理这条失效记录，
     * 两个功能互相打架，且用户永远没法自己恢复。复活则一步到位、用户标注一条不丢。
     *
     * 只在**同一目录同名**（按 rel_path 比较）时才复活：拖进别的文件夹应该老老实实新建一行，
     * 把文件搬回旧位置反而莫名其妙。磁盘上若已经有那个文件了（用户手动放回去了）也不复活 ——
     * 那说明它已经是另一份内容，交给 watcher / 库体检那条线，别在这里覆盖。
     *
     * @returns true = 已复活（调用方 `continue`）；false = 不适用，按正常新增走
     */
    const tryRevive = (
      dup: { id: number; rel_path: string; missing: number },
      target: TargetDir,
      name: string,
      src: string,
      hash: string
    ): boolean => {
      const rel = toRel(target.path, name)
      if (dup.missing !== 1 || dup.rel_path.toLowerCase() !== rel.toLowerCase()) return false
      // 越界（或被构造的库）时 rel_path 由 resolveInLib 拒掉 → 走失败分支，绝不写库外文件
      let abs: string
      try {
        abs = resolveInLib(libPath, dup.rel_path)
      } catch {
        return false
      }
      if (existsSync(abs)) return false
      mkdirSync(dirname(abs), { recursive: true })
      if (mode === 'move') moveFileSync(src, abs)
      else copyFileSync(src, abs)
      const st2 = statSync(abs)
      if (!inTx) { db.exec('BEGIN'); inTx = true }
      db.prepare('UPDATE assets SET size=?, file_mtime=?, content_hash=?, missing=0 WHERE id=?').run(
        st2.size,
        Math.floor(st2.mtimeMs),
        hash,
        dup.id
      )
      // 用户视角就是"这个素材回来了" → 计入 added。
      // 刻意**不新增** `revived` 字段：`importFiles` 的返回形状必须逐字节保持原样
      // （13 套冒烟在结构上盯着它，见 `dirsCreated` 那段注释的做法）。
      added++
      batchInserts++
      if (batchInserts >= BATCH) commitBatch()
      return true
    }

    for (const entry of entries) {
      const src = entry.src
      try {
        const st = statSync(src)
        if (!st.isFile()) throw new Error('not a file')
        const ext = extname(src).slice(1).toLowerCase()
        // 未知扩展名 → 'file'（能导入、不能预览）；只有内部临时产物返回 null
        const type = typeOfExt(ext)
        if (!type) { skipped++; continue }

        const hash = contentHash(src)
        const dup = dedupe
          ? (dupStmt.get(hash) as { id: number; rel_path: string; missing: number } | undefined)
          : undefined
        // 活行命中 = 库里确实还有这份内容 → 跳过（原语义不变）
        if (dup && dup.missing === 0) { skipped++; continue }

        // 目标目录**放在去重判定之后**解析：全是重复文件的子目录不会在库里留下空文件夹
        const target = resolveDir(entry.relDir)
        const origName = basename(src)

        // 命中失效行、且是同一目录同名 → 复活它（保留用户标注），不新增行
        if (dup && tryRevive(dup, target, origName, src, hash)) continue

        // 目标目录已有同名文件 → 自动换一个不冲突的名字（`名字 (1).png`），
        // 绝不覆盖也不跳过。规则与移动/复制/重命名共用 `uniqueName`。
        //
        // ⚠️ `extraTaken` 不能省：`rel_path` 有 UNIQUE，而「文件已被外部删掉、记录还在」的
        // missing 行在磁盘上完全看不出来（existsSync 恒 false）。不把它算进来就会算出同一个
        // 名字，文件已经 copy 进库、INSERT 才抛 `UNIQUE constraint failed: assets.rel_path`
        // —— 用户看到裸英文 SQL 报错，而且那个文件**永远不会被索引**（watcher 的 add 也会因
        // rel_path 已存在而 skip），卡片永久是灰的。判据见 `db.relPathTaken`。
        const name = uniqueName(target.dest, origName, (n) => relPathTaken(db, toRel(target.path, n)))
        const dest = join(target.dest, name)

        // ⚠️ 用 `moveFileSync`，别裸调 `renameSync`：跨盘（库在 D:、源在 C:）时 rename 必失败
        // （EXDEV），「移动导入」会直接报错，而库里移动却好好的 —— 同一动作两个入口行为不一致。
        if (mode === 'move') moveFileSync(src, dest)
        else copyFileSync(src, dest)
        if (name !== origName) renamed++

        if (!inTx) { db.exec('BEGIN'); inTx = true }
        insStmt.run(
          target.id, name,
          toRel(target.path, name), src, type, ext,
          st.size, hash, Math.floor(st.mtimeMs), Date.now()
        )
        added++
        batchInserts++
        if (batchInserts >= BATCH) commitBatch()
      } catch (err) {
        failed.push({ path: src, error: String((err as Error).message ?? err) })
      } finally {
        /*
         * 进度计数必须放在 `finally`：上面有多处 `continue`（格式不支持 / 内容重复 /
         * 复活成功），`continue` 会跳过循环体尾部、但**一定会执行 finally**。
         *
         * 以前写成"循环体末尾 done++"，于是每个被跳过的文件都不计数 → done 永远小于 total：
         * 进度条停在半截（全是重复时一条进度事件都不发），`done === total` 的收尾广播
         * 永远不触发，只能靠 `import:done` 硬关浮层。
         */
        done++
        // 结果快照（见 `counts` 的注释）：中止时 `import:done` 报的就是这一份，必须每轮同步
        counts.added = added
        counts.skipped = skipped
        counts.renamed = renamed
        if (done % 50 === 0 || done === total) {
          opts.onProgress?.({ importId, done, total })
          BrowserWindow.getAllWindows()[0]?.webContents.send('import:progress', { importId, done, total })
        }
        /*
         * 让位（P0 修复）：每 `YIELD_EVERY` 个文件、或距上次让位已超 `YIELD_MS`，
         * **先提交当前批次、再**把事件循环还回去一轮。否则整段导入期间主进程被钉死，
         * `stash://` 与所有 IPC 都无响应（见 `YIELD_EVERY` 的实测数据）。
         *
         * ⚠️ 顺序绝不能反：`commitBatch()` → `await`。
         *   · 事务内出现 `await` 是项目铁律禁止的 —— 让位期间其它同步 IPC 会读到本批
         *     「已 INSERT 未 COMMIT」的中间态，甚至和自己的 `BEGIN` 撞成嵌套事务报错；
         *   · `commitBatch()` 自己**永不抛出**（失败会 ROLLBACK、扣回 `added` 并往 `failed`
         *     追加一条 batch 记录），所以放在 `finally` 里也不会污染逐文件失败语义；
         *   · 它返回时 `inTx` **一定**是 false（成功路径与失败路径都置 false，`!inTx` 时直接
         *     返回），因此 `await` 之后继续循环时事务一定是关的，下一处
         *     `if (!inTx) { db.exec('BEGIN') … }` 会正常开新事务。
         *
         * 为什么放在 `finally` 而不是循环体末尾：跳过 / 重复 / 失败三种分支都必须计数与让位，
         * 只有 `finally` 覆盖全部路径（与上面 `done++` 同一个理由）。
         * `await` 出现在 `finally` 里是合法的 —— 外层 `runBody` 是 async 函数，`continue` 会等它
         * 恢复后才继续下一轮，不会丢条目。
         *
         * `done < total` 的守门：最后一个文件处理完循环就结束了，再让位一次纯属浪费一次
         * 事件循环往返（收尾那次 `commitBatch()` 在循环外照常执行）。
         */
        if (done < total && (done % YIELD_EVERY === 0 || Date.now() - lastYield >= YIELD_MS)) {
          commitBatch()
          await yieldToLoop()
          lastYield = Date.now()
          /*
           * 让位窗口就是「用户能点开库菜单」的唯一机会 —— 回来了先核一次库还是不是同一个。
           *
           * 此刻事务**一定**是关的（`commitBatch()` 成功与失败两条路径都置 `inTx = false`），
           * 所以这里抛出只会留下一个「已提交的前缀」：索引行与磁盘文件一一对应，
           * 用户回到原库看到的就是已导入的那几十上百个，不会有半截事务或孤儿拷贝。
           *
           * 为什么必须抛而不能 `break`：`break` 会走出循环、`commitBatch()` 收尾、然后
           * 照常发一条 `added: N` 的 `import:done` —— 用户看到「导入成功」，实际只导了一半。
           * 抛出去才走得到顶层 catch，把「中止」这件事如实报到界面上。
           */
          assertSameLibrary()
        }
      }
    }
    // 收尾提交最后不足一批的剩余（`inTx === false` 时是空操作，不会再碰已提交的批次）。
    // 与批中间那次走同一个 helper：失败会被扣回 added 并如实上报，不再静默吞掉。
    commitBatch()

    const result: ImportResult = { importId, added, skipped, renamed, failed }
    opts.onDone?.(result)
    BrowserWindow.getAllWindows()[0]?.webContents.send('import:done', result)
  }
  /*
   * 排队执行（见 `importChain`）。两个细节必须保持：
   *  · `.catch` 挂在**这一轮**后面 —— 它把主体抛出的异常转成 `import:done`，处理完返回
   *    `undefined`，因此 `importChain` **永远不会**变成 rejected。若让链自身进入 rejected，
   *    后续每一个 `importChain.then(...)` 都会被连带拒绝，导入从此再也跑不起来；
   *  · 排队与让位是两件不同的事：**排队**管「导入与导入之间」，**让位**管「导入与其它 IPC
   *    之间」。两者叠加后，同一时刻只有一个导入在开事务，且它的事务一定关着的时候才让位。
   */
  importChain = importChain.then(runBody).catch((e) => {
    /*
     * 顶层异常也**必须**走完 done 通道。
     *
     * 这条不是"补个日志"，是修一个能把界面锁死的缺陷：渲染层的导入浮层只认
     * `import:done` 来清 `assets.importing`（App.vue），而 IPC 侧 `opts.onDone` 恒为
     * undefined（main.ts 只传 paths/folderId/mode）—— 以前这里只调了那个不存在的回调，
     * 于是「选好文件后目标文件夹刚好被删」「导入途中库被关掉导致 db 已关闭」这类
     * 异步块内的抛错，会让用户**一点反应都没有**；若抛错发生在首个 progress 之后，
     * `.import-overlay`（position:fixed; inset:0; z-index:100）就永久挡住整个窗口，只能重启。
     *
     * 形状与成功分支严格对齐：先回调（给冒烟/内部调用方），再广播（给渲染层）。
     * 回调自己抛错不能把广播一起带走，所以单独 try。
     *
     * ⚠️ 计数取 `counts` 快照，**不能写 0**：中止时库里已经有前 N 个（跨库中止就是这条路径），
     * 报 0 会让用户整批重导、生成一堆 `名字 (1).ext` 重复素材，也让「结果 added」失去可信度。
     * 失败清单仍只放一条 `path: '*'` 的整体哨兵 —— 前缀里的逐文件失败在这里已无意义。
     */
    const result: ImportResult = {
      importId,
      added: counts.added,
      skipped: counts.skipped,
      renamed: counts.renamed,
      failed: [{ path: '*', error: String((e as Error)?.message ?? e) }]
    }
    try {
      opts.onDone?.(result)
    } catch {
      /* 回调抛错不能挡住下面的 IPC 广播 */
    }
    try {
      BrowserWindow.getAllWindows()[0]?.webContents.send('import:done', result)
    } catch {
      /*
       * 这条 try 是给**串行队列**兜底的：本回调是 `importChain` 的最后一环，一旦它抛出，
       * `importChain` 就会变成 rejected —— 下一次导入的 `.then(runBody)` 会被连带跳过
       * （文件一个都不处理，却照样收到一条 done），再下一次才自愈。窗口正在销毁时
       * `webContents.send` 会抛 `Object has been destroyed`，正是这种情形。
       */
    }
  })

  return { importId }
}

/**
 * 导入一批**文件**到某个文件夹（选文件对话框 / 拖文件进窗口 / 剪贴板粘贴都走这里）。
 *
 * 行为与抽取前**完全一致**：`paths` 里不支持的扩展名、内容重复、非文件一律计入 `skipped`，
 * 目标文件夹为 `null` 时回退到「未分类」。
 */
export function importFiles(args: ImportArgs): { importId: number } {
  return runImport({
    collect: () => ({ entries: args.paths.map((p) => ({ src: p, relDir: '' })), skipped: 0 }),
    folderId: args.folderId ?? null,
    mode: args.mode,
    onProgress: args.onProgress,
    onDone: args.onDone
  })
}

export interface ImportFolderArgs {
  /** 磁盘上被选中的文件夹（绝对路径） */
  rootPath: string
  /**
   * 目标文件夹 id。
   * `null` = 用户当时没有选定文件夹（点的是「所有素材」或某个标签）→ 落点是**库根**，
   * 目录名取 `rootPath` 的 basename（见 `importFolder` 的注释）。
   */
  folderId: number | null
  mode?: 'copy' | 'move'
  onProgress?: (p: { importId: number; done: number; total: number }) => void
  /** 比 `ImportResult` 多一个 `dirsCreated`：本次在库里新增的目录数（保留层级的副产物） */
  onDone?: (r: ImportResult & { dirsCreated: number }) => void
}

/**
 * 递归扫描一个磁盘文件夹，产出「可导入条目」。
 *
 * 规则（与 `watcher.ts` 的索引判据同源，别各写一份）：
 * - 递归用**显式栈**而不是函数递归：用户选中的可能是几个层级的资料盘，递归有爆栈风险；
 * - **跳过** `.` 开头的目录与文件名，以及 `Thumbs.db` / `desktop.ini` 这类系统垃圾
 *   （判据收在 `isJunkName`，watcher 同步用同一份）；
 * - **跳过**符号链接 / 联接点：Windows 的 junction 能让同一目录无限嵌套，跟进去就是死循环；
 * - 只收 `isFile()`，其他类型（FIFO / socket）静默略过；
 * - **任意扩展名都收**：认识的按 `EXT_TYPE` 分类，不认识的记为 `'file'`（能导入、不能预览）。
 *   只有内部临时产物（`.tmp`）例外 —— 不进 entries、但计入 `skipped`，让提示条显示
 *   「跳过 N 个（重复或内部临时文件）」，用户才知道有文件没进来；
 * - 空目录不产生条目，因此**也不会在库里建出空文件夹**。
 */
function scanFolder(rootPath: string): CollectResult {
  const entries: ImportEntry[] = []
  let skipped = 0
  const stack: Array<{ abs: string; rel: string }> = [{ abs: rootPath, rel: '' }]
  while (stack.length) {
    const cur = stack.pop() as { abs: string; rel: string }
    let dirents: Dirent[]
    try {
      dirents = readdirSync(cur.abs, { withFileTypes: true })
    } catch {
      // 单个目录读不了（权限 / 扫描途中被删）：跳过它，其余照常导入。
      // 一个坏目录不该让整次文件夹导入失败 —— 用户看到的仍是「导入了 X 个」。
      continue
    }
    for (const d of dirents) {
      if (d.isSymbolicLink()) continue
      // `.` 开头（`.DS_Store` / `.thumbs` / `.stash*`）与系统垃圾名：连目录都不进栈
      if (isJunkName(d.name)) continue
      const abs = join(cur.abs, d.name)
      const rel = cur.rel ? `${cur.rel}/${d.name}` : d.name
      if (d.isDirectory()) {
        stack.push({ abs, rel })
        continue
      }
      if (!d.isFile()) continue
      // 未知扩展名**照样收**（`typeOfExt` → 'file'，能导入不能预览）；
      // 只有内部临时产物（`.tmp`）在这层就丢掉，不占条目也不进条目表。
      if (!typeOfExt(extname(d.name).slice(1).toLowerCase())) {
        skipped++
        continue
      }
      // relDir 用 `/` 分隔（库内路径的唯一形状），空串 = 直接放进目标文件夹
      entries.push({ src: abs, relDir: cur.rel })
    }
  }
  return { entries, skipped }
}

/** `folders` 表现有行数；没开库 / 读失败时返回 0（只用于算增量，读不到就当没增量） */
function countFolders(): number {
  try {
    const { db } = requireCurrent()
    const row = db.prepare('SELECT COUNT(*) AS c FROM folders').get() as { c: number } | undefined
    return row?.c ?? 0
  } catch {
    return 0
  }
}

/**
 * 把整个文件夹导入到当前文件夹，**连被选中那一层自己一起保留**
 * （选中「风景」里有 `a.png` + `子目录/b.png`，导入到「收藏」后
 *   → `收藏/风景/a.png` + `收藏/风景/子目录/b.png`）。
 *
 * 老行为是「内容倒进当前文件夹」（`收藏/a.png` + `收藏/子目录/b.png`），上层名字被吃掉；
 * 用户实际使用时期望外层也留着，否则一次导入多个同名结构的文件夹会互相搅在一起。
 * 目标文件夹里已有同名子目录时**合并进去** —— `mkdirRel` 本身幂等，不需要额外判断。
 *
 * **没有「当前文件夹」时（`folderId === null`，即用户点的是「所有素材」或某个标签）
 * 落点是库根**：`风景/a.png`，与上面「选中层自己保留」是同一条规则 —— 外层名字就是位置。
 * 早先这里会先造一个「未分类」再塞进去（`未分类/风景/a.png`），侧栏因此多出一个
 * 用户从没建过的目录，且每次在「所有素材」下导入都往它里面堆一层，很难看也不好找。
 * 单个文件导入没有这个问题（它没有"自身名字"），仍按 `importFiles` 的旧规则落「未分类」。
 *
 * 层级是靠在库内按 `relDir` 逐级 `mkdirRel` 还原的 —— 没有新写任何建文件夹逻辑，
 * 也就不会出现「导入建目录」与「手动新建目录」两套规则各偏一次。
 */
export function importFolder(args: ImportFolderArgs): { importId: number } {
  // 基线必须在同步返回前取：`onDone` 是在异步块收尾时回调的，那时才知道最终行数
  const before = countFolders()
  // `basename` 对尾斜杠是安全的：`D:\素材\` → `素材`（与 `D:\素材` 同结果）
  const rootName = basename(args.rootPath)
  // 边界①：盘符根 / 无名字的路径（`basename('D:\\') === ''`）。
  // 套层就会建出一个**空名**目录，库内路径退化成 `/a.png`（首段为空）→ 直接放弃套层，
  // 退化为旧行为。绝不能为了「统一」去建空名文件夹。
  // 边界②：根目录名以 `.` 开头的（如 `C:\x\.cache`）。项目的索引规则是
  // 「`.` 开头的目录一律不索引」（见 `watcher.ts` 里 `dirRel.split('/').some(p => p.startsWith('.'))`），
  // 套层会造出一个「folders 表里有、但里面文件全不被索引」的幽灵目录；
  // 而且它还会撞上 rename/delete 的 `path.startsWith('.')` → `ERR_PROTECTED_FOLDER`，
  // 用户既看不见也删不掉。同样退化为旧行为：内容直接倒进当前文件夹。
  const named = !!rootName && !rootName.startsWith('.')
  /**
   * 没有「当前文件夹」→ 建在库根，且**外层名不重复套**：
   * `rootBaseName` 让 base 直接变成 `rootName` 目录，条目的 `relDir` 因此只保留它内部的那几层。
   * 盘符根 / `.` 开头（`named === false`）时不下发这个参数，落回「未分类」旧行为。
   */
  const atRoot = args.folderId == null && named
  return runImport({
    // 扫描放进 runImport 的异步主体里跑：先让 IPC 拿到 importId 返回（扫描本身仍是同步的，
    // 见 `RunImportOptions.collect` 的 ⚠️ —— 那是另一条待办，不在这里改）
    collect: () => {
      const { entries, skipped } = scanFolder(args.rootPath)
      if (!named) return { entries, skipped }
      // 落点已经是 `rootName`，条目按原样保留内部层级
      if (atRoot) return { entries, skipped }
      return {
        // 把 rootName 拼到每条 relDir 前面；`relDir === ''`（根层文件）时不能再拼 `/`，
        // 否则库内路径会出现 `风景/` 这样的空尾段。
        entries: entries.map((e) => ({
          src: e.src,
          relDir: e.relDir ? `${rootName}/${e.relDir}` : rootName
        })),
        skipped
      }
    },
    folderId: args.folderId ?? null,
    rootBaseName: atRoot ? rootName : undefined,
    mode: args.mode,
    onProgress: args.onProgress,
    // `dirsCreated` 只在文件夹导入的结果上出现：`importFiles` 的返回对象逐字节保持旧形状
    onDone: (r) => args.onDone?.({ ...r, dirsCreated: Math.max(0, countFolders() - before) })
  })
}
