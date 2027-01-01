import { app, BrowserWindow, ipcMain, dialog, protocol, shell, Tray, Menu, nativeImage, nativeTheme } from 'electron'
import { spawn } from 'child_process'
import { join, dirname, resolve as resolvePath, relative, isAbsolute } from 'path'
import { pathToFileURL } from 'url'
import { existsSync, readFileSync, rmSync, mkdirSync, mkdtempSync, writeFileSync, unlinkSync, appendFileSync } from 'fs'
import { tmpdir } from 'os'
import * as librarySvc from './services/library'
import * as assetsSvc from './services/assets'
import * as importerSvc from './services/importer'
import * as clipboardSvc from './services/clipboard'
import * as previewSvc from './services/preview'
import {
  unwatchLibrary, watchLibrary, isWatching, suspendWatchingAsync, reconcileWhenReady, suppressSubtree
} from './services/watcher'
import * as configSvc from './services/config'
import * as cacheSvc from './services/cache'
import * as healthSvc from './services/health'
import { setThumbsBytesNotifier } from './services/usage'
import * as genmetaSvc from './services/genmeta'
import * as compressSvc from './services/compress'
import * as similarSvc from './services/similar'
import * as similarCnnSvc from './services/similar-cnn'
import * as updateSvc from './services/update'
/*
 * ⚠️ 17 套冒烟模块**一律走 `import()` 动态加载**，不许再写成顶层静态 import。
 *
 * 为什么（P2 加固，2026-11）：静态 import 会把 17 个测试模块**全部**打进
 * `out/main/main.js` —— 那个文件曾到 900KB+，而产品主进程代码只有约 1.1 万行，
 * 测试代码是产品的 1.7 倍。三层后果：
 *   ① 每次冷启动都要解析这 900KB（用户双击图标到出窗口的等待里，有一部分就花在这）；
 *   ② 打包版 `app.asar` 里能 grep 到全部断言与测试钩子（发行物里躺着测试代码）；
 *   ③ 只在 `--smoke-*` 下才用得到的模块，其顶层副作用在生产启动时也会执行。
 *
 * 改成动态 import 后 Rollup 会把它们切成独立 chunk：正常启动只加载 main chunk，
 * argv 命中对应参数时才按需加载那一个 chunk。
 * 注意**打包版仍会把这些 chunk 收进 asar**（刻意的：发行包要能跑冒烟），
 * 我们要的是「正常启动不解析它们」，不是「打包删掉它们」。
 */
import { ensureThumb, ensureBatch, retestLegacyDims, migratePlaceholderThumbs, pausePumpAsync, resumePump, invalidateGridPresence, clearThumbFailures, pumpState as thumbPumpState, SIZES, type ThumbSize } from './services/thumbs'
import { pauseMetaPumpAsync, resumeMetaPump } from './services/genmeta'
import { registerLibrarySwitchHook, registerMediaHandleGuard, registerRenameIsolationGuard } from './services/handles'
import { isThumbHash } from './services/paths'

/**
 * 把 `preview` 的「媒体句柄释放 / 抑制」实现接进 `handles.ts` 的注册表。
 *
 * 为什么需要这份注册表：`preview.ts` import 了 `library.ts`（取库路径），
 * 所以 `library.renameFolder` **不能**反向 import `preview.ts` —— 会成环（MEMORY.md I3）。
 * 由 `main.ts`（谁都 import、谁都不被 import 的顶层）在启动时把实现接上，
 * 依赖方向变成 `library → handles ← preview`，没有环。
 *
 * 为什么放在**模块顶层**而不是 `bootstrap()` 里：正常启动走 `bootstrap()`，
 * 12 套冒烟走别的分支，放顶层才能保证「任何入口都接上」——
 * 否则 `--smoke-folder` 那条端到端断言会因为「没人注册」而退化成空转（G11）。
 */
registerMediaHandleGuard(previewSvc.mediaHandleGuard)

/**
 * 把「库身份变了」接到 `thumbs` 的失败黑名单上（依赖方向仍是 `library → handles ← thumbs`）。
 *
 * 背景：`failedThumbs` 是**进程级** `Set`，键 `id:size:hash`，而 id 只在某个库里才有意义 ——
 * 切库之后旧库的失败记录会挡住新库里同 id 的素材。`thumbs.ts` 的注释一直写着
 * 「清缓存/换库后重新给一次机会」，但**换库这一半从未接过线**（此前只有冒烟在手工调）。
 *
 * 为什么放在模块顶层：12 个冒烟走各自的 argv 分支，放 `bootstrap()` 里就只有正常启动
 * 才接得上 —— `--smoke-usage` 的换库断言会退化成空转（G11）。
 */
registerLibrarySwitchHook(() => clearThumbFailures())

/**
 * 把「缓存占用账本算完了」的通知口接到窗口上。
 *
 * 背景：`library:usage` 现在只读 `meta.thumbs_bytes`（O(1) 的一行），账本缺失时先回
 * `{thumbsPending:true}` 并触发一次**分块异步**重算（2 万条库约 1 秒，不阻塞事件循环）。
 * 算完在这里推 `library:usage`，侧栏把 `…` 换成真实数字 —— 否则用户要等下一次 counts
 * 变动才看得到（而 `counts` 只在导入/删除后才变）。
 *
 * 与其它注册表同一纪律：**写在模块顶层**，各套冒烟走自己的 argv 分支也能接上（G11）。
 */
setThumbsBytesNotifier(() => {
  const win = BrowserWindow.getAllWindows()[0]
  if (!win || win.isDestroyed()) return
  try {
    win.webContents.send('library:usage', healthSvc.libraryUsage())
  } catch {
    /* 窗口正在销毁：这次推送丢了没关系，下次开库/刷新会重算 */
  }
})

/**
 * 把「改名隔离」的三个实现接进 `handles.ts` 的第二份注册表。
 *
 * 为什么在这里接（而不是让 library 直接 import 它们）：`library` 被 `watcher` / `thumbs` /
 * `genmeta` / `preview` **全都** import 着，反向 import 会立刻成环（MEMORY.md I3）。
 * `main.ts` 是唯一「谁都 import、谁都不被 import」的顶层，所以由它接线：
 *   `library → handles ← watcher / thumbs / genmeta`。
 *
 * 三件事各自为什么必须由 main 转一手：
 *   · 暂停泵：`thumbs` / `genmeta` 都 import 了 `library`（取库路径），library 不能反向调；
 *   · 停/重挂监听器：`watchLibrary(libPath, db)` 需要**当前库**的路径与连接，而
 *     `library.renameFolder` 手上现成有这两个值，顺着 handles 的参数传进来最稳
 *     （让实现方自己 `requireCurrent()` 会在「改名失败 + 事务回滚」的中间态读到不确定的值）。
 *
 * 同样放在模块顶层：12 套冒烟各有入口分支，放 `bootstrap()` 里会让冒烟退化成空转（G11）。
 */
registerRenameIsolationGuard({
  async pausePumps(maxWaitMs: number) {
    // 两个泵并行暂停：串行等待会让上限翻倍（各 3s），并行则总上限仍是 3s。
    const [thumbs, meta] = await Promise.all([pausePumpAsync(maxWaitMs), pauseMetaPumpAsync(maxWaitMs)])
    return [
      { pump: 'thumbs' as const, ...thumbs },
      { pump: 'genmeta' as const, ...meta }
    ]
  },
  resumePumps() {
    // 顺序无关：两个泵互不依赖，各自幂等。任一抛错不能挡住另一个。
    try {
      resumePump()
    } finally {
      resumeMetaPump()
    }
  },
  suspendWatcher() {
    // 必须是**可等待**的 `suspendWatchingAsync`：`unwatchLibrary()` 只是发起 close() 就返回，
    // 而 Windows 上目录句柄在 close 真正完成前仍会挡住祖先目录改名（实测：这是本轮的关键）。
    return suspendWatchingAsync()
  },
  restartWatcher(libPath, db) {
    // `watchLibrary` 开头自带 `unwatchLibrary()`，所以这里不会产生重复 watcher；
    // `ignoreInitial: true` 保证重挂时不会炸出一堆 add 事件（把存量素材重复索引）。
    watchLibrary(libPath, db)
    return isWatching()
  },
  watcherActive() {
    return isWatching()
  },
  suppressTree(rel: string, ms?: number) {
    // 搬迁前登记：旧路径的 unlink/unlinkDir（以及搬到新路径后 chokidar 补发的事件）
    // 都不该再改索引 —— 索引事务只改 rel_path、不碰 missing，漏进来就是一片灰卡。
    // 前缀 + 按时间过期（不消费）：一次目录搬迁会来 unlinkDir + N 个 unlink，消费式挡不住。
    suppressSubtree(rel, ms)
  },
  reconcileAfterWindow(libPath, db) {
    // 停监听 → 重挂到 ready 之间写进库的文件会被 ignoreInitial 吞掉（窗口随库规模线性增长），
    // 全库又没有第二个「磁盘 → 索引」入口，所以这条是收尾责任：等 ready 后补一次对账。
    // 内部 `setImmediate` + 不 await，绝不拖慢改名/删除的 IPC 返回。
    reconcileWhenReady(db, libPath)
  }
})

// ==================== 缩略图回填：分批 + 低优先级 + 到点续批 ====================
//
// 数值取舍：300 条/轮 —— 低优先级一次只跑一个 job、job 间空 24ms，单张几十毫秒，
// 一轮大约十几秒；续批间隔 1.2s。换成 1000 条/轮会让「回到上一屏」的等待变成十几秒，
// 300 条正好覆盖 1~2 屏的预生成，又不至于让用户觉得「一直有东西在跑」。
const BACKFILL_BATCH = 300
const BACKFILL_NEXT_DELAY_MS = 1200

let backfillTimer: ReturnType<typeof setTimeout> | null = null

function cancelPendingBackfill(): void {
  if (backfillTimer !== null) {
    clearTimeout(backfillTimer)
    backfillTimer = null
  }
}

function scheduleBackfillNext(size: ThumbSize, limit: number): void {
  if (backfillTimer !== null) return
  backfillTimer = setTimeout(() => {
    backfillTimer = null
    // 库没了（关库/切库）就别再跑；切库后新库自己的开库流程会重新调 backfill
    if (!librarySvc.getLibrary()) return
    runBackfill(size, limit)
  }, BACKFILL_NEXT_DELAY_MS)
}

/**
 * 跑一轮回填（同步入队，立刻返回）。
 *
 * @param limit 本轮最多入队多少条；省略用 `BACKFILL_BATCH`
 * @returns `{queued, capped}`：capped=true 表示「还有欠账没排进来」，本轮结束后会自动续批
 */
function runBackfill(size: ThumbSize, limit?: number): { queued: number; capped: boolean } {
  const n = Number(limit)
  const take = Number.isFinite(n) && n > 0 ? Math.floor(n) : BACKFILL_BATCH
  try {
    // 存量尺寸重测（幂等、一次性）：老库里写的是「EXIF 旋转前 / 忽略旋转」的尺寸，
    // 先清空让它们落回欠账条件，下面的 ensureBatch 才会把它们重新纳入并补写成**显示尺寸**。
    // 放这里而不是缩略图队列内部：所有「开库」路径都会调本 handler，挂这里最省事。
    retestLegacyDims()
    // 占位图设计换代：清掉旧版复制出来的缩略图，让本轮回填用新图重画（只动 audio/text/file）
    migratePlaceholderThumbs()
    const db = librarySvc.getDatabase()
    const rows = db
      .prepare('SELECT id, type, ext, content_hash, rel_path FROM assets WHERE missing=0 ORDER BY imported_at DESC')
      .all() as Array<never>
    // 顺带补扫「该扫还没扫」的生成参数。挂在 backfill 上而不是缩略图队列内部，
    // 是因为队列会按「缩略图是否已存在」过滤掉缓存命中的素材 —— 那些素材永远进不了队列，
    // 于是「先关着用、后来才打开提取」的用户永远补不上（见 genmeta.ts 的位标记设计）。
    genmetaSvc.backfillMeta()

    let res: { queued: number; capped: boolean } = { queued: 0, capped: false }
    res = ensureBatch(
      rows,
      size,
      () => {
        // 这一批跑完：还有欠账就隔一会儿续下一批（`res.capped` 由本轮的入队结果决定）
        if (res.capped) scheduleBackfillNext(size, take)
      },
      { lowPriority: true, limit: take }
    )
    return res
  } catch {
    // 没开库 / 库刚被关掉：静默，别把异常甩给 IPC 调用方
    return { queued: 0, capped: false }
  }
}

/**
 * 移除库的**唯一收口入口**：IPC 与 `--smoke-forget` 都走它，避免两处各写一遍。 *
 * 顺序刻意是「先删记录、后关库」：万一写配置失败，应用仍停在原来的库上，
 * 不会出现「库还开着、但列表里已经没了」这种半截状态。
 * 当前库要先 unwatch 再 close（同 library:close）：chokidar 持有句柄时直接 close 不干净。
 *
 * ⚠️ 全程不允许出现 rmSync / unlink —— 这个函数**只删 config.json 里的一行记录**。
 */
function forgetLibrary(target: string): { removed: boolean } {
  const res = librarySvc.forgetLibrary(target)
  const cur = librarySvc.getLibrary()
  const isCurrent = !!cur && cur.path.toLowerCase() === librarySvc.normalizeLibraryPath(target).toLowerCase()
  if (isCurrent) {
    unwatchLibrary()
    librarySvc.closeCurrent()
  }
  return res
}

// stash://thumb/{hash}/{size}.webp —— 缩略图自定义协议（需在 app ready 前注册）
// ⚠️ 刻意**不开** `bypassCSP`：CSP（index.html）里已显式列出 `img-src ... stash:` / `media-src ... stash:`，
// 够用；开了 bypassCSP 反而让 CSP 对 stash 资源整体失效（多一个无谓的豁免面）。
protocol.registerSchemesAsPrivileged([
  { scheme: 'stash', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }
])

// ==================== GPU 进程起不来时的自救 ====================
//
// 背景（实测，别凭印象改）：某些机器上（虚拟机 / 远程会话 / 显卡驱动异常），GPU 进程会以
// 0xC0000005 反复崩溃，而 Chromium 的策略是**连崩几次就 FATAL 退出整个应用**
// （`gpu_data_manager_impl_private.cc: GPU process isn't usable. Goodbye.`）。
// 用户看到的现象是「双击了没反应」，连个错误提示都没有 —— 对一个要分发的桌面应用来说这是硬伤。
//
// 实测数据（Electron 44 / 本机）：
//   · `--disable-gpu` **完全没用**：Chromium 照样起 GPU 进程，照样崩（6 次后 FATAL）
//   · `--disable-gpu-process-crash-limit` 只是把「放弃」改成「无限重试」：9 秒崩 264 次，更糟
//   · `--disable-gpu-sandbox` / `--in-process-gpu` 才真正有效（前者 0 崩溃，后者不起独立进程）
//   · 应用层**收得到** `child-process-gone`：第一次在 +110ms，而 FATAL 在 +500ms —— 来得及自救
const GPU_FALLBACK_FLAG = '--gpu-fallback'

/** 冒烟/自动化跑在受限环境里，而且本来就不需要渲染 —— 直接预先降级，省掉一次自救重启 */
const isSmokeRun = process.argv.some((a) => a.startsWith('--smoke-'))

/**
 * 冒烟注入：给 `sys:ping` 人为加延迟，用来验证「主进程忙时骨架不撤」。
 * 生产恒 0，且设置入口只在冒烟模式下注册。
 */
let smokePingDelayMs = 0
if (isSmokeRun) app.commandLine.appendSwitch('disable-gpu-sandbox')

// ==================== 启动时间线探针（`--startup-trace`） ====================
//
// 为什么要有它：用户报「重启电脑后第一次打开要等很久，然后先弹一个黑框，骨架才出来」。
// 这类问题光看代码只能猜，而候选原因彼此差别很大、修法完全不同：
//   · Chromium 对**隐藏窗口**的 rAF / 合成节流（`show:false` 下首帧可能一直不提交）
//   · `ready-to-show` 迟到（冷启动 GPU 未热）
//   · exe / asar 被 Windows Defender 首扫（几十秒级，且完全在应用之外）
//   · GPU 进程冷启动崩溃 → `--gpu-fallback` 自救重启（用户感知就是「等很久」）
// 把每个阶段的时间戳落成一行行文件，谁慢一眼就看出来；出问题时也能直接让用户跑一次发日志。
//
// 用法：`Stash.exe --startup-trace` → `%TEMP%\stash-startup-<pid>.log`
// 计时基准是**主进程模块求值时刻**，同时记下 `process.uptime()`（含 Electron 初始化那一段）。
const STARTUP_TRACE = process.argv.includes('--startup-trace')
const startupT0 = Date.now()
let startupTraceFile = ''
/**
 * 启动里程碑的内存副本（最多 80 行）。
 *
 * 为什么无条件收集：慢启动时要能自证「慢在哪」，而用户不会为了报 bug 先加参数重跑。
 * 收集成本是几条字符串；只有**真的慢**（> 2s）或显式开了 `--startup-trace` 才落盘。
 */
const startupLines: string[] = []
function trace(tag: string, extra = ''): void {
  const line = `${String(Date.now() - startupT0).padStart(6)}ms  ${tag}${extra ? '  ' + extra : ''}`
  if (startupLines.length < 80) startupLines.push(line)
  if (!STARTUP_TRACE) return
  try {
    if (!startupTraceFile) startupTraceFile = join(tmpdir(), `stash-startup-${process.pid}.log`)
    appendFileSync(startupTraceFile, line + '\n')
  } catch {
    /* 探针绝不能影响启动本身 */
  }
}
trace('module-eval', `uptime=${Math.round(process.uptime() * 1000)}ms argv=${process.argv.slice(1).join(' ') || '(none)'}`)

// ── 数据目录：默认 `%APPDATA%\Stash`，**便携模式**下改到「程序目录旁的 data\」 ──
//
// 两条触发通道（任一成立即可）：
//   · 程序目录里有标记文件 `portable.txt` —— 便携包 zip 里预置了它，**解压即便携**
//   · 启动参数带 `--portable`
//
// ⚠️ 必须在 app ready 之前 setPath：Chromium 一旦把 userData 用起来就改不动了。
// ⚠️ 开发模式下「程序目录」取 `process.cwd()`：dev 时 `process.execPath` 指向
//    `node_modules/electron/dist/electron.exe`，按它算会把数据丢进依赖目录里。
// ⚠️ 目标目录不可写时**退回默认目录并打印警告**，不静默假装成功 ——
//    否则用户以为数据在 U 盘上、其实写回了 C 盘（便携包常被放在只读介质或受保护目录）。
const PORTABLE_MARK = 'portable.txt'

/** 「程序目录」：打包后是 exe 所在目录，开发时是项目根 */
function appDir(): string {
  return app.isPackaged ? dirname(process.execPath) : process.cwd()
}

/** 便携数据目录；没启用便携、或目录不可写时返回 null */
function resolvePortableDir(): string | null {
  if (!process.argv.includes('--portable') && !existsSync(join(appDir(), PORTABLE_MARK))) return null
  const dir = join(appDir(), 'data')
  try {
    mkdirSync(dir, { recursive: true })
    const probe = join(dir, '.write-probe')
    writeFileSync(probe, 'ok')
    unlinkSync(probe)
    return dir
  } catch (e) {
    console.warn(
      `[Stash] 便携数据目录不可写，已退回默认目录：${dir} —— ${String((e as Error).message ?? e)}`
    )
    return null
  }
}

const portableDir = resolvePortableDir()
if (portableDir) app.setPath('userData', portableDir)

// **所有冒烟都跑在一次性 userData 里**（config.json 根本不落在用户目录）。两个理由：
//   ① 绝不碰用户真实配置 —— 用户 2026-09-29 明确提过：不想每次冒烟都拿他的设置跑。
//      顺带治好一个副作用：套件里的 createLibrary 会 addRecentLibrary，以前会把一堆
//      `smoke-*-lib` 临时库写进用户「最近打开的库」列表里。
//   ② 每次都是全新的默认设置 → 断言可复现，不会因为用户改了「高清预览上限 / 自动播放」
//      之类的偏好就让断言整片变红（那种红跟产品有没有坏毫无关系）。
// `--smoke-welcome` 原先就靠这招保证「落在欢迎页」（config 里没有历史库），这里推广到全部。
// 必须在 app ready 之前设置；目录固定、启动时先清空，所以不会留一堆残留。
// ⚠️ 这一层的**优先级高于便携模式**：冒烟永远用一次性目录，绝不动 portable\data。
if (isSmokeRun) {
  const ud = join(tmpdir(), 'stash-smoke-ud')
  try {
    rmSync(ud, { recursive: true, force: true })
  } catch {
    /* 清不掉就复用：里面也只会是上一次冒烟写的东西 */
  }
  app.setPath('userData', ud)
}

// 数据目录排错入口：`electron . --data-dir-probe` 一行看清「最终用的是哪个目录、为什么」
// （放在冒烟那段之后，这样报告的是**最终生效**的值）
if (process.argv.includes('--data-dir-probe')) {
  console.log(
    '[stash-data-dir] ' +
      JSON.stringify({
        packaged: app.isPackaged,
        appDir: appDir(),
        portable: portableDir,
        smoke: isSmokeRun,
        userData: app.getPath('userData')
      })
  )
  app.exit(0)
}

/**
 * 正常启动时的兜底：GPU 进程连续崩溃就自己拉起一个带降级开关的新实例。
 *
 * 三条实测出来的细节：
 * ① **只崩 1 次不动手**：单次崩溃多半是驱动重置，Chromium 自己重启 GPU 进程就好了；
 *    连续 2 次才说明是真起不来。
 * ② **用 detached spawn，不要用 `app.relaunch()`**：实测 `app.relaunch()` 拉起的子进程
 *    在父进程退出后约 90ms 就没了（连 `exit` 事件都不触发，是被硬杀的）；
 *    换成 `spawn(..., { detached: true, stdio: 'ignore' }).unref()` 后子进程能正常跑完。
 * ③ **必须一次性**：带上 `--gpu-fallback` 标记，新实例里不再自救，否则会无限重启。
 */
if (!isSmokeRun && !process.argv.includes(GPU_FALLBACK_FLAG)) {
  let gpuCrashes = 0
  app.on('child-process-gone', (_e, details) => {
    if (details?.type !== 'GPU') return
    gpuCrashes++
    if (gpuCrashes < 2) return
    console.warn('[gpu] GPU 进程连续崩溃，将以禁用 GPU 沙箱的方式重启一次')
    const args = process.argv.slice(1).concat([GPU_FALLBACK_FLAG, '--disable-gpu-sandbox'])
    try {
      spawn(process.execPath, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref()
    } catch (e) {
      console.error('[gpu] 自救重启失败：' + String((e as Error).message ?? e))
    }
    app.exit(0)
  })
}

// 单实例：托盘常驻后再双击图标，应唤起已有窗口而不是开出第二个进程。
// 必须在 userData 重定向**之后**请求 —— 锁按 userData 划分，冒烟各自的一次性目录互不相干。
const gotLock = app.requestSingleInstanceLock()

// M1 冒烟测试模式：electron . --smoke-m1
if (!gotLock) {
  app.quit()
} else if (process.argv.includes('--smoke-usage')) {
  // 每个分支只 import 自己那一个模块（见文件顶部那段注释：冒烟模块不进生产启动路径）
  app.whenReady().then(() => import('./services/smoke-usage').then((m) => m.runSmokeUsage()))
} else if (process.argv.includes('--smoke-m1')) {
  app.whenReady().then(() => import('./services/smoke').then((m) => m.runSmoke()))
} else if (process.argv.includes('--smoke-m2')) {
  app.whenReady().then(() => import('./services/smoke2').then((m) => m.runSmokeM2()))
} else if (process.argv.includes('--smoke-m3')) {
  app.whenReady().then(() => import('./services/smoke3').then((m) => m.runSmokeM3()))
} else if (process.argv.includes('--smoke-forget')) {
  // 移除库冒烟：electron . --smoke-forget（**不带参数**，自己造库自己收尾）
  // 核心承诺：记录被移除，但目录 / .stash / .thumbs 一个都不少。
  // 不用 argv 传库路径：手搓的目录不在 config.json 里，`wasListed` 会恒为 false，
  // 断言就成了空转（铁律 G9）。用应用自己的 createLibrary 造库，才是真实路径。
  app.whenReady().then(() => {
    const root = mkdtempSync(join(tmpdir(), 'stash-forget-'))
    try {
      const lib = librarySvc.createLibrary({ name: 'forget-smoke-lib', parentDir: root })
      const listed = (): boolean =>
        librarySvc.listLibraries().some((l) => l.path.toLowerCase() === lib.path.toLowerCase())

      const wasListed = listed() // 正对照：必须在列表里
      const res = forgetLibrary(lib.path) // 与 IPC 共用同一个收口函数
      const stillListed = listed()

      const dirExists = existsSync(lib.path)
      const stashExists = existsSync(join(lib.path, '.stash'))
      const thumbsExists = existsSync(join(lib.path, '.thumbs'))
      const currentCleared = librarySvc.getLibrary() === null

      console.log('[SMOKE-FORGET] ' + JSON.stringify({
        wasListed, removed: res.removed, stillListed,
        dirExists, stashExists, thumbsExists, currentCleared,
        ok: wasListed && res.removed && !stillListed && dirExists && stashExists && thumbsExists && currentCleared
      }))
    } catch (e) {
      console.log('[SMOKE-FORGET] FAIL:', String((e as Error).message ?? e))
    } finally {
      // 只清这个临时根目录（自己建的），不碰任何用户数据
      try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
    }
    app.exit(0)
  })
} else {
  bootstrap()
}

function bootstrap(): void {
  let win: BrowserWindow

  /**
   * 把偏好里的三档（dark / light / system）解析成**确定的**一种。
   *
   * 两个消费方必须用同一份结论：
   *   · 窗口底色（`windowBgColor`，OS 直接填的那块）；
   *   · 首屏骨架的主题（经 `loadFile(..., { query })` 传给渲染层，见下面的注释）。
   * 分两次各算一遍，迟早出现「窗口是浅色、骨架是深色」这种半黑半亮。
   */
  function resolvedTheme(): 'light' | 'dark' {
    // 配置还没就绪时的兜底与默认设置保持一致（默认浅色）
    let theme: 'dark' | 'light' | 'system' = 'light'
    try {
      theme = configSvc.getSettings().theme
    } catch {
      /* 配置还没就绪：回落默认浅色（与 DEFAULT_SETTINGS 一致） */
    }
    if (theme === 'light') return 'light'
    if (theme === 'system') return nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
    return 'dark'
  }

  /**
   * 窗口底色 = 主题的「外壳色」（与渲染层的 `--bg-app` 同值）。
   *
   * 它什么时候会被看见：
   *   ① 启动首帧（窗口 show:false + ready-to-show，正常路径看不到）；
   *   ② **拖拽改变窗口大小时新暴露出来的那块区域** —— 这块由 OS 直接填窗口背景色，
   *      CSS 还没重绘到那儿。写死 #0D0D0E 的话，浅色用户一拉窗口就闪出一道深色边。
   *
   * ⚠️ 必须用**外壳色**（`--bg-app`）而不是面板色（`--bg-panel`）：窗口最外圈就是外壳，
   * 面板是从外壳「长」出来的。用面板色会让拉伸时新暴露的那条边比紧邻的顶栏/侧栏亮一档，
   * 看起来像边缘漏光；首帧也应该是「先外壳、再长出面板」这个由外向内的顺序。
   *
   * 只在**创建时**取一次，刻意不做实时同步：主题变了重开窗口即可，为此在主进程与渲染层之间
   * 架一条实时同步通道属于过度设计（这条底色只影响上面那两个瞬间）。
   */
  function windowBgColor(): string {
    return resolvedTheme() === 'light' ? '#E8E4DC' : '#0D0D0E'
  }

  /**
   * 该导航目标是否就是「本应用自己的页面」。
   *
   * 以前只判 `url.startsWith('file://')` / `startsWith(devUrl)` —— 太宽：
   *   · 打包后任何 `file://` 都被放行 → 渲染层一旦被注入，`location = 'file:///C:/...'`
   *     就能把窗口导航到任意本地文件（而且此时页面仍带着 preload 的 `window.stash`）；
   *   · dev 下 `startsWith('http://localhost:5173')` 也能被 `http://localhost:5173.evil.com` 骗过。
   * 现在按解析后的 URL 精确比对：dev = 同 origin + 同路径；打包 = 同 file 路径（忽略 `?theme=` / hash，
   * Windows 路径大小写不敏感）。
   */
  function isAllowedInternalNavigation(rawUrl: string): boolean {
    let u: URL
    try {
      u = new URL(rawUrl)
    } catch {
      return false
    }
    const normPath = (p: string): string => {
      const s = p.replace(/\/+$/, '')
      return s === '' ? '/' : s
    }
    const devUrl = process.env['ELECTRON_RENDERER_URL']
    if (devUrl) {
      let d: URL
      try {
        d = new URL(devUrl)
      } catch {
        return false
      }
      return u.origin === d.origin && normPath(u.pathname) === normPath(d.pathname)
    }
    if (u.protocol !== 'file:') return false
    const entry = pathToFileURL(join(__dirname, '../renderer/index.html'))
    const normFile = (p: string): string => decodeURIComponent(p).replace(/\\/g, '/').toLowerCase()
    return u.host.toLowerCase() === entry.host.toLowerCase() && normFile(u.pathname) === normFile(entry.pathname)
  }

  function createWindow(): BrowserWindow {
    const w = new BrowserWindow({
      width: 1280,
      height: 820,
      minWidth: 960,
      minHeight: 600,
      frame: false,
      // 与 --bg-app / --bg-panel 同值（见 windowBgColor 的注释）：
      // 无边框窗口首帧/透明处/拉伸时新暴露的区域露出的就是它。
      // ⚠️ 之前这里写死 #0D0D0E，浅色主题下拉伸窗口会露出一道深色边。
      backgroundColor: windowBgColor(),
      show: false,
      /*
       * 起始透明：配合下面的「淡入」，窗口出现时是浮现而不是突然一块。
       * 冒烟必须不透明 —— 隐藏/透明窗口截图是黑的（capturePage 拿不到内容）。
       */
      opacity: isSmokeRun ? 1 : 0,
      webPreferences: {
        preload: join(__dirname, '../preload/preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        /*
         * 冒烟模式标记：渲染层据此把「固定 9 秒开场」压到 0，
         * 否则每跑一次套件都要真等 9 秒 × 每次开库（folder/ edit 会慢到没法用）。
         * 生产启动没有 --smoke-* 参数 → 不传，行为与用户手动启动一致。
         */
        additionalArguments: isSmokeRun ? ['--stash-smoke'] : []
      }
    })

    // ---- 探针：把加载/绘制/显示的关键事件按时间戳落盘（见 --startup-trace 的说明）----
    trace('window-created', `bg=${windowBgColor()} opacity=${isSmokeRun ? 1 : 0} show=false`)
    w.webContents.on('did-start-loading', () => trace('did-start-loading'))
    w.webContents.on('dom-ready', () => trace('dom-ready'))
    w.webContents.on('did-finish-load', () => trace('did-finish-load'))
    w.once('ready-to-show', () => trace('ready-to-show'))
    w.once('show', () => trace('window-show-event'))
    if (STARTUP_TRACE) {
      // 渲染层的 console 全量转发进时间线（index.html 的骨架里程碑就打在这里）
      w.webContents.on('console-message', (_e, _lvl, message) => trace('[renderer]', message))
      w.webContents.on('render-process-gone', (_e, d) => trace('render-process-gone', JSON.stringify(d)))
    }

    /*
     * 窗口显示时机（v0.1.23 按 `--startup-trace` 实测重写）。
     *
     * **原来的做法是错的**，实测证据（本机开发构建，`--startup-trace`）：
     *
     *     84ms   [renderer] [splash] parsed        ← 骨架进了 DOM（但没上屏）
     *    170ms   [renderer] [splash] title-set     ← 只有「DOM 解析完」这一个事实
     *    226ms   page-title stash-ready → show()   ← 窗口在这一刻出现
     *    325ms   [renderer] [splash] raf1          ← 隐藏窗口的 rAF 被节流，迟到 240ms
     *    364ms   ready-to-show                     ← **首帧到这里才真正提交**
     *
     * 也就是说：`title` 信号只证明「骨架已在 DOM 里」，**不证明它上屏了**；
     * 窗口比首帧早 ~140ms 出现 —— 那 140ms 里玩家看到的是窗口底色（深色主题就是一块黑）。
     * 冷启动（刚开机、Defender 在扫 exe/asar、GPU 未热）时这段会被拉长到**几秒**，
     * 用户看到的就是「点了图标，等很久，然后先弹一个黑框，过一会儿才有骨架」。
     *
     * 现在的规则（三条并列，取最早成立的那条）：
     *   ① 主路径：`ready-to-show` —— Electron 对它的定义就是「首帧已经渲染」，**纯隐藏窗口也会触发**
     *      （实测 364ms 就到，不需要先 show；旧代码在这里又多等 600ms，纯属浪费）；
     *   ② 兜底：`did-finish-load` 之后再等 1500ms —— 某些环境（远程桌面 / 合成器异常）压根不
     *      发 `ready-to-show`，不能让窗口永远不出现；
     *   ③ 硬超时 3s —— `loadFile` 本身失败（产物缺失/被杀软拦）时的最后逃生口。
     * `title` 从此只作为**诊断信号**（`--startup-trace` 里能看到），不再决定什么时候显示窗口。
     *
     * ⚠️ 冒烟必须走老路径（ready-to-show 立即 show）：隐藏窗口会让 Chromium 节流渲染，
     * 冒烟里的滚动/截图会等不到（实测 scrollPos 直接超时 8s、capturePage 报 UnknownVizError）。
     */
    if (isSmokeRun) {
      w.once('ready-to-show', () => w.show())
    } else {
      let winShown = false
      const showOnce = (reason: string): void => {
        if (winShown || w.isDestroyed()) return
        winShown = true
        trace('show-once', `reason=${reason}`)
        w.show()
        /*
         * 慢启动自留证据：从**进程启动**到窗口显示超过 2s 就落一份时间线到 `%TEMP%`。
         *
         * 为什么要有：用户报「重启后第一次打开等很久」时，我们看不到他那台机器上
         * Electron 初始化 / Defender 扫 exe / GPU 冷启各占多少 —— 那一段全在 `module-eval`
         * 之前，只有 `uptime` 量得到。留一份文件，下次他说「慢」就能直接看。
         * 正常启动（< 2s）零 IO、零文件。
         */
        const totalMs = Math.round(process.uptime() * 1000)
        // 只在**真的慢**时额外落一份汇总；--startup-trace 的增量文件本身已经完整，别重写两遍
        if (totalMs > 2000) {
          try {
            const f = join(tmpdir(), `stash-startup-${totalMs > 2000 ? 'slow-' : ''}${Date.now()}.log`)
            appendFileSync(
              f,
              `# 进程启动 → 窗口显示：${totalMs}ms（含 Electron 初始化）\n` +
                `# pid=${process.pid} electron=${process.versions.electron} packaged=${app.isPackaged} ` +
                `reason=${reason}\n` +
                startupLines.join('\n') +
                '\n'
            )
            console.log('[startup] 慢启动时间线已写入 ' + f)
          } catch {
            /* 写日志失败不能影响启动 */
          }
        }
        // 淡入：8 步 × 22ms ≈ 180ms。setOpacity 在个别环境（远程桌面/无合成器）无效，
        // 所以还有一条 300ms 的兜底直接置 1 —— 最坏情况是「直接出现」，不会永久透明。
        let step = 0
        const timer = setInterval(() => {
          if (w.isDestroyed()) {
            clearInterval(timer)
            return
          }
          step++
          try {
            w.setOpacity(Math.min(1, step / 8))
          } catch {
            /* 不支持透明度：靠下面的兜底 */
          }
          if (step >= 8) clearInterval(timer)
        }, 22)
        setTimeout(() => {
          clearInterval(timer)
          if (!w.isDestroyed()) {
            try {
              w.setOpacity(1)
            } catch {
              /* 同上 */
            }
          }
        }, 300)
      }
      // title 只进时间线：它证明的是「DOM 里有骨架」，不是「骨架上屏了」（见上面的实测）
      w.webContents.on('page-title-updated', (_e, title) => trace('page-title', title))
      // ① 主路径：首帧已提交
      w.once('ready-to-show', () => showOnce('ready-to-show'))
      // ② 兜底：不发 ready-to-show 的环境（远程桌面/合成器异常）
      w.webContents.once('did-finish-load', () => setTimeout(() => showOnce('did-finish-load+1500ms'), 1500))
      // ③ 硬超时：加载本身出问题
      setTimeout(() => showOnce('hard-timeout-3s'), 3000)
    }

    // 把文件拖进窗口时，Chromium 默认会「导航到该文件」——整个应用会被替换成一张图片。
    // 渲染层已经 preventDefault 了 drop，这里再兜一层：任何非本应用页面的跳转直接拦掉。
    w.webContents.on('will-navigate', (e, url) => {
      if (!isAllowedInternalNavigation(url)) e.preventDefault()
    })

    /*
     * 拒绝一切新窗口。
     *
     * 理由：markdown 正文里的外链、`target="_blank"`、`<a>` 上的修饰键点击，默认都会让
     * Chromium 开一个全新的 BrowserWindow —— 那个窗口没有 preload、没有 contextIsolation
     * 的约定、没有 will-navigate 拦截，等于在产品里凭空生出一个不受管的浏览器。
     * 现有功能里没有任何一处需要 `window.open`（外链统一走 `shell:open-external`
     * → 系统默认浏览器，白名单在主进程判），所以这里直接全拒。
     * 副作用为零：`will-navigate` 拦的是「本窗口跳走」，这条拦的是「另开一个窗口」，两者互补。
     */
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

    /*
     * 临时诊断模式：--debug-lib <路径> 自动开库 + 渲染层日志透传到 stdout（只执行一次，避免 reload 循环）
     *
     * ⚠️ 仅在**未打包**时生效。这个块会把渲染层 console 全量打到 stdout、dump 全页 DOM 与布局、
     * 并在 cwd 写 `debug-shot.png` —— 都是排障用的，对最终用户没有任何价值，反而是
     * 「发行版里可被 --debug-lib 打开的信息出口 + 往运行目录写文件」。
     * 冒烟跑的也是 `electron .`（`app.isPackaged === false`），所以现有调试用法不受影响。
     */
    const debugLibIdx = process.argv.indexOf('--debug-lib')
    let debugRan = false
    if (!app.isPackaged && debugLibIdx > 0) {
      const libPath = process.argv[debugLibIdx + 1]
      w.webContents.on('console-message', (_e, _lvl, message) => console.log('[renderer]', message))
      // 网络层真实错误码
      w.webContents.session.webRequest.onErrorOccurred({ urls: ['stash://*/*'] }, (details) => {
        console.log('[webRequest ERR]', details.error, details.url.slice(0, 80))
      })
      w.webContents.on('did-finish-load', () => {
        if (debugRan) return
        debugRan = true
        setTimeout(() => {
          w.webContents
            .executeJavaScript(
              `window.stash.library.open(${JSON.stringify(libPath)}).then(r => { console.log('OPEN_RESULT ' + JSON.stringify(r)); location.reload() })`
            )
            .catch((e) => console.log('[debug] execJS ERR', String(e)))
        }, 1200)
        // 8 秒后 dump 渲染层 <img> 真实状态
        setTimeout(() => {
          w.webContents
            .executeJavaScript(
              `(() => {
                 const imgs = [...document.querySelectorAll('.thumb-img')]
                 const out = { location: location.href, count: imgs.length, rows: [] }
                 for (const el of imgs.slice(0, 6)) {
                   const r = el.getBoundingClientRect()
                   const cs = getComputedStyle(el)
                   out.rows.push({ src: el.getAttribute('src'), currentSrc: el.currentSrc, complete: el.complete, nw: el.naturalWidth, nh: el.naturalHeight, op: cs.opacity, vis: cs.visibility, box: Math.round(r.width) + 'x' + Math.round(r.height) })
                 }
                 const cards = document.querySelectorAll('.card').length
                 const thumbDivs = [...document.querySelectorAll('.card .thumb')].slice(0,3).map(d => { const r = d.getBoundingClientRect(); return Math.round(r.width) + 'x' + Math.round(r.height) + ' disp=' + getComputedStyle(d).display })
                 // 瀑布布局自检：列宽一致性、越界、重叠
                 const mas = document.querySelector('.masonry')
                 const mc = [...document.querySelectorAll('.masonry-card')]
                 const mr = mas?.getBoundingClientRect()
                 let overflow = 0, overlap = 0, maxBot = 0
                 const boxes = mc.map(c => { const r = c.getBoundingClientRect(); return { l: Math.round(r.left - mr.left), t: Math.round(r.top - mr.top), w: Math.round(r.width), h: Math.round(r.height) } })
                 for (const b of boxes) { if (b.l + b.w > mr.width + 1) overflow++; maxBot = Math.max(maxBot, b.t + b.h) }
                 for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
                   const a = boxes[i], b = boxes[j]
                   if (a.l < b.l + b.w && b.l < a.l + a.w && a.t < b.t + b.h && b.t < a.t + a.h) overlap++
                 }
                 const widths = [...new Set(boxes.map(b => b.w))]
                 const masonry = mas ? { containerW: Math.round(mr.width), height: Math.round(mr.height), maxBottom: Math.round(maxBot), cards: mc.length, distinctWidths: widths, overflow, overlap, sample: boxes.slice(0, 4).map(b => b.l + ',' + b.t + ' ' + b.w + 'x' + b.h) } : null
                 return JSON.stringify({ ...out, cards, thumbDivs, masonry })
               })()`
            )
            .then((s) => console.log('[imgdump]', s))
            .catch((e) => console.log('[imgdump ERR]', String(e)))
        }, 8000)
        // 开库 10 秒后截图，用来看渲染结果
        setTimeout(() => {
          w.webContents
            .capturePage()
            .then((img) => {
              require('fs').writeFileSync(join(process.cwd(), 'debug-shot.png'), img.toPNG())
              console.log('[debug] screenshot saved')
            })
            .catch((e) => console.log('[debug] capture ERR', String(e)))
        }, 12000)
      })
    }

    /*
     * 把主题**从主进程单向下发**给首屏骨架（`?theme=light|dark`）。
     *
     * 为什么不能让 index.html 自己猜：它现在靠 `localStorage['stash.themeHint']` +
     * `matchMedia`，而真相在 `config.json`。两者分叉的场合是真实存在的 ——
     * 换机器后 localStorage 是空的、系统是深色而用户选的是浅色、`file://` 与 dev 的
     * `http://` 是两个 origin（各有一份 localStorage）。分叉的表现就是：
     * **窗口底色是浅米（config=light），骨架却是深黑（hint 缺失+系统深色）** ——
     * 用户看到的就是「一块黑」。下发了就没有第二种可能。
     */
    const theme = resolvedTheme()
    const devUrl = process.env['ELECTRON_RENDERER_URL']
    if (devUrl) {
      w.loadURL(`${devUrl}${devUrl.includes('?') ? '&' : '?'}theme=${theme}`)
    } else {
      w.loadFile(join(__dirname, '../renderer/index.html'), { query: { theme } })
    }

    return w
  }

  /**
   * IPC 统一回执包装：`{ ok, data | error }`（项目铁律之一）。
   * 入参允许返回 Promise —— 服务层现在有 async 函数了（如预览的策略判定要 spawn ffmpeg），
   * 所以成功分支必须写成 `Awaited<T>`，否则 `data` 会变成一个 Promise 对象穿到渲染层。
   */
  function wrap<T>(fn: () => T | Promise<T>): Promise<{ ok: true; data: Awaited<T> } | { ok: false; error: string }> {
    return Promise.resolve()
      .then(fn)
      .then((data): { ok: true; data: Awaited<T> } => ({ ok: true, data: data as Awaited<T> }))
      .catch((e) => ({ ok: false, error: String((e as Error).message ?? e) }))
  }

  /**
   * IPC 调用方校验（安全 F-02）：只有「本应用自己的页面」能调 `window.stash.*`。
   * 判据复用导航白名单 `isAllowedInternalNavigation`（dev = 同 origin + 同路径；打包 = 同 file 路径，
   * 忽略 query/hash），比 `senderFrame.url.startsWith(...)` 严 —— 后者能被 host 前缀欺骗。
   */
  function isTrustedIpcSender(e: { senderFrame?: Electron.WebFrameMain | null } | null | undefined): boolean {
    try {
      const f = e?.senderFrame
      return !!f && isAllowedInternalNavigation(f.url)
    } catch {
      return false
    }
  }

  /**
   * 危险 IPC 的「路径白名单」：只接受由**用户手势 / 主进程自身**产生的绝对路径。
   * 来源：
   *   · `dialog:pick-folder` / `dialog:pick-files` 选出来的路径；
   *   · 拖入文件经 preload `webUtils.getPathForFile` 后 `sendSync('path:register')` 注册的路径；
   *   · `clipboard:read-files` 读出来的路径（粘贴用的系统剪贴板内容）。
   * 用途：`import:files` / `import:folder` / `library:create` / `library:open` / `asset:paste` /
   *       `clipboard:write-files` —— 被注入的渲染层不能再随手传任意路径。
   * 这是纵深防御，不是权限边界（单机单用户）；上限 500 条按插入序淘汰，防长期运行时无限增长。
   */
  const allowedPathKeys = new Set<string>()
  const MAX_ALLOWED_PATHS = 500
  function pathKey(p: string): string {
    const abs = resolvePath(p).replace(/[\\/]+$/, '')
    return process.platform === 'win32' ? abs.toLowerCase() : abs
  }
  function allowPath(p: unknown): boolean {
    if (typeof p !== 'string' || !p || !isAbsolute(p)) return false
    if (allowedPathKeys.size >= MAX_ALLOWED_PATHS) {
      const oldest = allowedPathKeys.values().next().value
      if (typeof oldest === 'string') allowedPathKeys.delete(oldest)
    }
    allowedPathKeys.add(pathKey(p))
    return true
  }
  function isAllowedPath(p: unknown): boolean {
    return typeof p === 'string' && !!p && isAbsolute(p) && allowedPathKeys.has(pathKey(p))
  }
  /** 路径是否在当前库内（用于剪贴板复制/粘贴的库内文件） */
  function isInsideCurrentLibrary(p: unknown): boolean {
    if (typeof p !== 'string' || !p || !isAbsolute(p)) return false
    const lib = librarySvc.getLibrary()
    if (!lib) return false
    const rel = relative(lib.path, resolvePath(p))
    return !!rel && !rel.startsWith('..') && !isAbsolute(rel)
  }
  /**
   * 冒烟豁免：冒烟套件从渲染层直接传临时夹具路径（不是用户手势产出），
   * 只有 `--smoke-*` 运行才会命中；正常启动永远是 false。
   */
  const skipPathAllowlist = (): boolean => isSmokeRun
  function assertAllowedPaths(paths: unknown, allowLibraryFiles = false): string[] {
    if (skipPathAllowlist()) return Array.isArray(paths) ? (paths as string[]) : []
    if (!Array.isArray(paths) || !paths.length) throw new Error('ERR_FORBIDDEN')
    for (const p of paths) {
      if (!isAllowedPath(p) && !(allowLibraryFiles && isInsideCurrentLibrary(p))) throw new Error('ERR_FORBIDDEN')
    }
    return paths as string[]
  }

  /** 带调用方校验的 IPC 注册（替代裸 `ipcMain.handle/on`；`registerIpc` 内一律走这两个） */
  function handleIpc(channel: string, listener: Parameters<typeof ipcMain.handle>[1]): void {
    ipcMain.handle(channel, (e, ...args) => {
      if (!isTrustedIpcSender(e)) throw new Error('ERR_FORBIDDEN')
      return listener(e, ...args)
    })
  }
  function onIpc(channel: string, listener: Parameters<typeof ipcMain.on>[1]): void {
    ipcMain.on(channel, (e, ...args) => {
      if (!isTrustedIpcSender(e)) return
      listener(e, ...args)
    })
  }

  function registerIpc(): void {
    // webUtils.getPathForFile 产出的拖入路径：preload 用 sendSync 同步注册，
    // 保证紧随其后的 import:files 一定已在白名单内（不用 send 是怕消息乱序）
    ipcMain.on('path:register', (e, p) => {
      if (isTrustedIpcSender(e)) allowPath(p)
      e.returnValue = true
    })
    // 窗口控制
    onIpc('win:minimize', () => win.minimize())
    onIpc('win:toggle-maximize', () => (win.isMaximized() ? win.unmaximize() : win.maximize()))
    onIpc('win:close', () => win.close())
    handleIpc('win:is-maximized', () => win.isMaximized())

    // 库
    handleIpc('library:create', (_e, args) =>
      wrap(() => {
        const a = (args ?? {}) as { parentDir?: unknown }
        if (!skipPathAllowlist() && !isAllowedPath(a.parentDir)) throw new Error('ERR_FORBIDDEN')
        return librarySvc.createLibrary(args)
      })
    )
    // 移除库：只删软件里的记录，磁盘不动。收口入口见上面的 `forgetLibrary()`。
    handleIpc('library:forget', (_e, target: string) => wrap(() => forgetLibrary(target)))
    handleIpc('library:open', (_e, target) =>
      wrap(() => {
        if (!skipPathAllowlist()) {
          const t = typeof target === 'string' ? target : ''
          const inRecent = !!t && configSvc.listRecentLibraries().some((p) => pathKey(p) === pathKey(t))
          if (!isAllowedPath(t) && !inRecent) throw new Error('ERR_FORBIDDEN')
        }
        const info = librarySvc.openLibrary(target)
        watchLibrary(info.path, librarySvc.getDatabase())
        return info
      })
    )
    handleIpc('library:list', () => wrap(() => librarySvc.listLibraries()))
    // 库占用空间（素材 + 缩略图缓存）：侧栏「占用空间」那一行
    handleIpc('library:usage', () => wrap(() => healthSvc.libraryUsage()))
    handleIpc('library:info', () => wrap(() => librarySvc.getLibrary()))
    handleIpc('library:close', () =>
      wrap(() => {
        unwatchLibrary()
        librarySvc.closeCurrent()
        return null
      })
    )

    // 文件夹
    handleIpc('folder:mkdir', (_e, relPath) => wrap(() => librarySvc.mkdirRel(relPath)))
    handleIpc('folder:mkdir-child', (_e, { parentPath, name }) => wrap(() => librarySvc.mkdirChild(parentPath, name)))
    handleIpc('folder:rename', (_e, { id, name }) => wrap(() => librarySvc.renameFolder(id, name)))
    // 移动整个文件夹（含子树）：物理目录与索引一起搬，`targetParentId === null` = 库根
    handleIpc('folder:move', (_e, { id, targetParentId }) =>
      wrap(() => librarySvc.moveFolder(id, targetParentId)))
    handleIpc('folder:delete', (_e, id) => wrap(() => librarySvc.deleteFolder(id)))
    handleIpc('folder:list', () => wrap(() => librarySvc.listFolders()))
    // 图标 / 颜色：只改索引里的显示字段，磁盘目录一个字节都不动
    handleIpc('folder:set-meta', (_e, { id, patch }) => wrap(() => librarySvc.setFolderMeta(id, patch ?? {})))

    // 导入
    handleIpc('import:files', (_e, args) =>
      wrap(() => {
        const paths = assertAllowedPaths((args ?? {}).paths)
        return importerSvc.importFiles({ ...(args ?? {}), paths })
      })
    )
    // 导入整个文件夹：按磁盘目录层级在库里建对应子文件夹
    handleIpc('import:folder', (_e, args) =>
      wrap(() => {
        const rootPath = (args ?? {}).rootPath
        if (!skipPathAllowlist() && !isAllowedPath(rootPath)) throw new Error('ERR_FORBIDDEN')
        return importerSvc.importFolder(args)
      })
    )

    // 缩略图
    handleIpc('thumb:ensure', (_e, { assetId, size }) =>
      wrap(() => ensureThumb(assetId, size in SIZES ? size : 'grid'))
    )
    handleIpc('thumb:ensure-batch', (_e, { ids, size }) =>
      wrap(() => {
        const s: ThumbSize = size in SIZES ? size : 'grid'
        const rows = librarySvc.getDatabase()
          .prepare(`SELECT id, type, ext, content_hash, rel_path FROM assets WHERE id IN (${ids.map(() => '?').join(',')})`)
          .all(...ids) as Array<never>
        ensureBatch(rows, s)
        return { queued: rows.length }
      })
    )
    // 回填：为全库缺失的缩略图排队生成（导入后/开库后调用）
    //
    // ⚠️ 2026-11 改成「**分批 + 低优先级 + 到点续批**」（见 thumbs.ts 的 Job.lowPriority）：
    //   以前是一次性把「全库缺缩略图」全塞进 4 并发队列 —— 几万条库会连续跑几十分钟，
    //   期间 sharp 把 libuv 线程池占满，用户滚动掉帧、点开图片要排队。
    //   现在每轮最多 `BACKFILL_BATCH` 条、且一次只跑一个、job 之间空 24ms；
    //   这批跑完若还有欠账，隔 `BACKFILL_NEXT_DELAY_MS` 自动续下一批 —— 界面始终有其余并发位留给交互。
    //   终止条件：没有欠账（`queued === 0`）；生成失败过的素材会被 `failedThumbs` 拉黑，
    //   所以不会出现「一张坏图让续批永不停止」。
    handleIpc('thumb:backfill', (_e, { size, limit } = {}) =>
      wrap(() => {
        cancelPendingBackfill() // 用户主动触发的这一轮优先，别和续批排在一起
        return runBackfill(size in SIZES ? (size as ThumbSize) : 'grid', limit)
      })
    )

    /**
     * 主进程响应探针：骨架用它判断「现在点了有没有反应」。
     *
     * 刻意什么都不做（不碰 DB、不碰 FS）—— 它测的不是某个任务快不快，
     * 而是**事件循环有没有被排队**。回填、watcher 扫描、全表计数都跑在主进程，
     * 这些活一多，ping 的往返延迟就会从个位数飙到几百毫秒，正好等于用户点击的体感。
     */
    handleIpc('sys:ping', async () => {
      if (smokePingDelayMs > 0) await new Promise((r) => setTimeout(r, smokePingDelayMs))
      return Date.now()
    })
    // 冒烟专用：注入 ping 延迟（生产不注册，渲染层也没有对应入口）
    if (isSmokeRun) {
      handleIpc('sys:__test-ping-delay', (_e, ms: number) => {
        smokePingDelayMs = Math.max(0, Number(ms) || 0)
        return smokePingDelayMs
      })
    }
    /** 缩略图队列水位：骨架副标题用它说「还剩 N 张」，让等待有解释 */
    handleIpc('thumb:pump', () => wrap(() => thumbPumpState()))

    // 素材与标签
    handleIpc('asset:list', (_e, q) => wrap(() => assetsSvc.listAssets(q ?? {})))
    handleIpc('asset:counts', () => wrap(() => assetsSvc.counts()))
    handleIpc('asset:get', (_e, id) => wrap(() => assetsSvc.getAsset(id)))
    handleIpc('asset:update', (_e, { id, patch }) => wrap(() => assetsSvc.updateAsset(id, patch)))
    handleIpc('asset:bulk-update', (_e, { ids, patch }) => wrap(() => assetsSvc.bulkUpdate(ids, patch)))
    /**
     * 移动素材前**先停一下后台泵**。
     *
     * 起因（2026-11-07 用户反馈，现象很具体）：几十 MB 的视频拖动移动没事，**几百 MB 的**
     * 就会出现「文件被复制过去 + 报 EBUSY ... unlink」。
     *
     * 大小分界来自 `thumbs.openSource` 的 `READ_INTO_MEMORY_MAX_BYTES = 64MB`：
     * 不超过阈值的会 `readFileSync` 读进内存、源文件句柄立刻释放；超过的只能 `sharp(abs)`
     * 按路径打开，**整个解码过程一直握着源文件**。此刻 `rename` 被系统拒绝 →
     * `moveFileSync` 退化成「拷贝 + 删源」→ 删源也被那个句柄挡住 → 半截状态。
     *
     * 这个坑在「重命名文件夹」上早就踩过，`library.renameFolder` 甚至有一套分级隔离 + trail；
     * 但**移动文件这条路一直没接**。这里补上最小够用的一档：只停泵，不停 watcher
     * （移动单个文件不影响索引一致性，watcher 自己会跟着更新）。
     *
     * 预算 2.5s：`pausePumpAsync` 到点就返回 `timedOut`，绝不把移动卡死 ——
     * 用户主动操作优先于后台缩略图。没任务在跑时它立即返回，等于零开销。
     * `resumePumps` 必须在 finally：否则一次失败会把队列永久停掉（卡片一直灰）。
     */
    const withPumpsPaused = async <T>(fn: () => T): Promise<T> => {
      try {
        await Promise.all([pausePumpAsync(2500), pauseMetaPumpAsync(2500)])
        return fn()
      } finally {
        // 两个泵互不依赖、各自幂等；任一抛错不能挡住另一个
        try {
          resumePump()
        } finally {
          resumeMetaPump()
        }
      }
    }

    handleIpc('asset:move', (_e, { ids, folderId }) =>
      wrap(() => withPumpsPaused(() => assetsSvc.moveAssets(ids, folderId))))
    handleIpc('asset:delete', (_e, { ids }) => wrap(() => assetsSvc.deleteAssets(ids)))
    // 回收站：移入（软删除）/ 还原 / 清空
    handleIpc('asset:trash', (_e, { ids }) => wrap(() => assetsSvc.trashAssets(ids)))
    handleIpc('asset:restore', (_e, { ids }) => wrap(() => assetsSvc.restoreAssets(ids)))
    handleIpc('asset:empty-trash', () => wrap(() => assetsSvc.emptyTrash()))
    // 重复 / 相似图片检测：按当前范围（folderId=null 全库；数字=该文件夹整棵子树）
    // mode='hash' 走感知指纹；mode='cnn' 额外补算 imagededup CNN 特征（组件按需下载）
    // 进度经 similar:progress 推给发起窗口；结果只在渲染层会话内保存
    handleIpc('similar:scan', (e, { folderId, mode, colorVeto, structDiff } = {}) =>
      wrap(() => {
        const fid = typeof folderId === 'number' && Number.isInteger(folderId) ? folderId : null
        const m = mode === 'cnn' ? 'cnn' : mode === 'struct' ? 'struct' : 'hash'
        const veto = colorVeto !== false
        const sd = typeof structDiff === 'number' && Number.isFinite(structDiff) ? structDiff : undefined
        return similarSvc.detectAndScan(
          { folderId: fid },
          {
            mode: m,
            colorVeto: veto,
            structDiff: sd,
            onProgress: (p) => {
              if (!e.sender.isDestroyed()) e.sender.send('similar:progress', p)
            }
          }
        )
      })
    )
    // AI 特征组件状态 / 安装（按需下载 zip → 校验 → 解压到 userData/similar-worker）
    handleIpc('similar:worker-status', () => wrap(() => similarCnnSvc.workerStatus()))
    handleIpc('similar:worker-install', (e) =>
      wrap(() =>
        similarCnnSvc.installWorker((p) => {
          if (!e.sender.isDestroyed()) e.sender.send('similar:worker-progress', p)
        })
      )
    )
    handleIpc('similar:worker-install-file', (e) =>
      wrap(async () => {
        const r = await dialog.showOpenDialog(win, {
          title: '选择 AI 检测组件压缩包',
          buttonLabel: '安装',
          filters: [{ name: '组件压缩包', extensions: ['zip'] }],
          properties: ['openFile']
        })
        if (r.canceled || !r.filePaths[0]) return null
        return similarCnnSvc.installWorkerFromFile(r.filePaths[0], (p) => {
          if (!e.sender.isDestroyed()) e.sender.send('similar:worker-progress', p)
        })
      })
    )
    handleIpc('asset:rename', (_e, { id, name }) => wrap(() => assetsSvc.renameAsset(id, name)))
    /** 库内复制：在目标文件夹生成一份保留评分/喜欢/备注/标签的副本 */
    handleIpc('asset:copy', (_e, { ids, folderId }) => wrap(() => assetsSvc.copyAssets(ids ?? [], folderId ?? null)))
    /**
     * 导出素材到用户选的目录（右键「导出到…」，支持框选批量）。
     *
     * 目录选择必须在主进程做（渲染层拿不到系统对话框）。取消选择时 `data` 为 `null` ——
     * 渲染层据此**不弹提示**：用户主动取消，不该被通知一次“导出 0 个”。
     */
    handleIpc('asset:export', (_e, { ids }) =>
      wrap(async () => {
        const r = await dialog.showOpenDialog(win, {
          title: '导出到…',
          buttonLabel: '导出到此处',
          properties: ['openDirectory', 'createDirectory']
        })
        if (r.canceled || !r.filePaths[0]) return null
        return assetsSvc.exportAssets(ids ?? [], r.filePaths[0], (done, total) => {
          if (!win.isDestroyed()) win.webContents.send('export:progress', { done, total })
        })
      })
    )
    /** 粘贴剪贴板里的文件：库内的生成副本，库外的走导入管线（分流在服务层） */
    handleIpc('asset:paste', (_e, { paths, folderId }) =>
      wrap(() => {
        const list = assertAllowedPaths(paths ?? [], true)
        return assetsSvc.pastePaths(list, folderId ?? null)
      })
    )
    handleIpc('asset:setTags', (_e, { id, tagIds }) => wrap(() => assetsSvc.setTags(id, tagIds)))
    // 批量打标浮层的三态分布：一条 GROUP BY 算完，别让渲染层对每个选中项各发一次 asset:get
    handleIpc('asset:tag-counts', (_e, ids) =>
      wrap(() => assetsSvc.tagCountsFor((ids ?? []) as number[]))
    )
    // 批量打标：**增量**语义（attach = 追加，绝不覆盖素材已有的其他标签），
    // 与上面 setTags 的「单素材整体替换」刻意分开 —— 复用 setTags 会把每张素材原有的标签抹掉
    handleIpc('asset:bulk-tags', (_e, { ids, tagIds, mode }) =>
      wrap(() => assetsSvc.bulkUpdateTags((ids ?? []) as number[], (tagIds ?? []) as number[], mode))
    )

    // 放大预览：先问「这张该怎么给」（原文件直出 / 要派生 / 不支持），需要派生时再显式发起生成。
    // 生成是长任务，IPC 不等它 —— 进度与结果走 preview:progress / preview:done 事件。
    handleIpc('preview:info', (_e, { id }) => wrap(() => previewSvc.previewInfo(id)))
    handleIpc('preview:ensure', (_e, { id }) => wrap(() => previewSvc.ensureDerived(id)))

    // 文本素材的读写。走 IPC 而不是协议：需要编码兜底、大小上限、mtime 冲突检测，
    // 以及「能不能编辑」这类元信息 —— 这些都不是「给一段字节」能表达的。
    handleIpc('asset:text', (_e, { id }) => wrap(() => previewSvc.readText(id)))
    handleIpc('asset:writeText', (_e, { id, text, baseMtime }) =>
      wrap(() => previewSvc.writeText(id, text, baseMtime)))

    // 交给系统：浏览器真解不了的格式（avi 等）的兜底出口，以及「在文件夹中显示」
    handleIpc('shell:open', (_e, { id }) => wrap(() => assetsSvc.openAsset(id)))
    handleIpc('shell:reveal', (_e, { id }) => wrap(() => assetsSvc.revealAsset(id)))

    // 用**系统默认浏览器**打开外部链接（关于页的 GitHub 图标 / 「去下载」）。
    // ⚠️ `openExternal` 是危险能力：白名单必须判在**主进程**（`isAllowedExternalUrl`），
    // 渲染层的任何 URL 都不许直接透传 —— 渲染层被 XSS 时，透传等于任意协议拉起。
    handleIpc('shell:open-external', (_e, url) =>
      wrap(async () => {
        const target = String(url ?? '')
        if (!updateSvc.isAllowedExternalUrl(target)) throw new Error('ERR_URL_NOT_ALLOWED')
        await shell.openExternal(target)
        return { opened: true }
      })
    )

    // 检查更新：只查询最新 tag，**不下载、不安装、不自动更新**（纯提示）。
    // 当前版本号在 handler 层取 —— `update.ts` 是纯函数模块，冒烟要能直接 import（不许依赖 app 单例）。
    handleIpc('update:check', () =>
      wrap(async () => {
        const current = app.getVersion()
        const r = await updateSvc.checkLatest()
        if ('error' in r) throw new Error(r.error || 'ERR_UPDATE_CHECK')
        // `hasUpdate` 由主进程算：逐段数字比较的唯一一份实现在 `update.ts`，
        // 渲染层拿不到它（跨进程），让 UI 自己再比一遍迟早跟这里分叉
        return {
          latest: r.latest,
          url: r.url,
          current,
          hasUpdate: updateSvc.compareVersion(r.latest, current) > 0
        }
      })
    )

    handleIpc('tag:list', () => wrap(() => assetsSvc.listTags()))
    handleIpc('tag:create', (_e, args) => wrap(() => assetsSvc.createTag(args)))
    handleIpc('tag:rename', (_e, { id, name }) => wrap(() => assetsSvc.renameTag(id, name)))
    // 改标签颜色：只动配色（名字与素材关联都不动），换色后侧栏/详情页的色点一起跟着变
    handleIpc('tag:set-color', (_e, { id, color }) => wrap(() => assetsSvc.setTagColor(id, color)))
    handleIpc('tag:delete', (_e, { id }) => wrap(() => assetsSvc.deleteTag(id)))

    // 系统剪贴板：读/写「文件列表」（复制源文件 / 粘贴外部文件）与纯文本
    handleIpc('clipboard:write-files', (_e, paths) =>
      wrap(() => {
        const list = assertAllowedPaths(paths ?? [], true)
        // 库内文件才允许写进系统剪贴板（避免被注入后把任意本地文件塞进剪贴板）
        if (!skipPathAllowlist()) {
          for (const p of list) {
            if (!isInsideCurrentLibrary(p)) throw new Error('ERR_FORBIDDEN')
          }
        }
        return clipboardSvc.writeFiles(list)
      })
    )
    handleIpc('clipboard:read-files', () =>
      wrap(async () => {
        const paths = await clipboardSvc.readFiles()
        // 剪贴板里的路径登记进白名单，供紧随其后的 asset:paste 使用
        for (const p of paths) allowPath(p)
        return paths
      })
    )
    handleIpc('clipboard:write-text', (_e, text) => wrap(() => clipboardSvc.writeText(String(text ?? ''))))

    // 全局偏好（跨库一份，存在 userData/config.json）。
    // 改完向所有窗口广播：偏好是全局状态，别的窗口也得跟着变（现在只有一个窗口，
    // 但「谁改了谁广播」这条不能省 —— 否则以后加第二个窗口就是静默不一致）。
    handleIpc('settings:get', () => wrap(() => configSvc.getSettings()))
    handleIpc('settings:choices', () => wrap(() => configSvc.settingsChoices()))
    handleIpc('settings:patch', (_e, patch) =>
      wrap(() => {
        const next = configSvc.patchSettings((patch ?? {}) as Partial<configSvc.Settings>)
        for (const w of BrowserWindow.getAllWindows()) w.webContents.send('settings:changed', next)
        return next
      })
    )

    // 缓存占用与清理（缩略图 / 派生预览分开算、分开清）
    handleIpc('cache:stats', () => wrap(() => cacheSvc.cacheStatsAsync()))
    handleIpc('cache:clear', (_e, { kind }) =>
      wrap(() => {
        const k = kind === 'derived' || kind === 'thumbs' || kind === 'all' ? kind : 'thumbs'
        const r = cacheSvc.clearCache(k)
        /*
         * 清掉缩略图后必须让「目录集合」失效：
         * `thumbs.ensureBatch` 判断「已有 grid 缩略图」靠的是**一次 readdir 拿到的 hash 目录集合**
         * （比逐条 stat 快一个数量级，见 thumbs.ts 的 thumbHashDirs）。而清理只 unlink 文件、
         * hash 目录会留下来，目录集合会撒谎 —— 紧接着的 `thumb:backfill` 就会把整库当成
         * 「已有缩略图」，一张都不重建（用户看到：清了缓存，网格从此全 404）。
         * 标记之后，下一次全量 grid 批次退回逐条 existsSync，把该补的重新捞出来。
         */
        if (k === 'thumbs' || k === 'all') invalidateGridPresence()
        return r
      })
    )
    // 在资源管理器里打开 .thumbs（清理前想自己看一眼时用）
    handleIpc('cache:reveal', () =>
      wrap(async () => {
        const lib = librarySvc.getLibrary()
        if (!lib) throw new Error('ERR_NO_LIBRARY')
        const dir = join(lib.path, '.thumbs')
        if (!existsSync(dir)) throw new Error('ERR_NO_CACHE')
        const err = await shell.openPath(dir)
        return { opened: !err, error: err || null }
      })
    )

    // 按需压缩：把选中的图转成 JPG/WebP 并**原地替换**（不可逆，UI 侧已二次确认）。
    // 选项档位复用现成的 settings:choices（那边已经统一下发 compressQuality / compressMaxEdge）
    handleIpc('compress:run', (_e, { ids, opts }) =>
      wrap(() => compressSvc.compressAssets((ids ?? []) as number[], (opts ?? {}) as compressSvc.CompressOptions))
    )

    // 生成参数：手动补扫
    handleIpc('meta:backfill', () => wrap(() => genmetaSvc.backfillMeta()))
    // 重扫：清「已扫过」位后全库重来。状态位一旦置位 backfill 就不会再碰这张图，
    // 所以解析器升级后**必须**有这么一个显式入口，否则存量素材永远拿不到新解析结果
    handleIpc('meta:rescan', () => wrap(() => genmetaSvc.rescanAllMeta()))
    // 来源标识的中文名由主进程给：渲染层再抄一张表迟早和上面分叉
    handleIpc('meta:labels', () => wrap(() => genmetaSvc.AI_SOURCE_LABELS))

    // 库体检：找「索引还在、文件没了」的失效素材
    handleIpc('health:stats', () => wrap(() => healthSvc.libraryStats()))
    handleIpc('health:scan', () => wrap(() => healthSvc.scanMissing()))
    handleIpc('health:clean', () => wrap(() => healthSvc.cleanMissing()))

    // 在资源管理器里打开**库目录**（不是 .thumbs）
    handleIpc('library:reveal', () =>
      wrap(async () => {
        const lib = librarySvc.getLibrary()
        if (!lib) throw new Error('ERR_NO_LIBRARY')
        const err = await shell.openPath(lib.path)
        return { opened: !err, error: err || null }
      })
    )

    // 关于页要用的运行环境信息 + 打开配置目录
    handleIpc('app:info', () =>
      wrap(() => ({
        version: app.getVersion(),
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        node: process.versions.node,
        userData: app.getPath('userData'),
        /** 是否运行在便携模式（数据在程序目录旁的 data\ 里） */
        portable: portableDir !== null
      }))
    )
    handleIpc('app:open-user-data', () =>
      wrap(async () => {
        const err = await shell.openPath(app.getPath('userData'))
        return { opened: !err, error: err || null }
      })
    )

    // 系统对话框
    //
    // 「记住上次导入目录」：不传 `defaultPath` 时 Windows 每次都会把对话框开在「下载」，
    // 用户每导一次就要重新翻一遍目录 —— 这是导入体验里最常被抱怨的一点。
    /**
     * 上次导入目录，用作 `defaultPath`。
     * 没有记录、或该目录已经不在了（U 盘拔掉 / 被改名）→ 返回 undefined，交给系统默认位置。
     */
    function importStartDir(): string | undefined {
      try {
        const d = configSvc.getSettings().lastImportDir
        return d && existsSync(d) ? d : undefined
      } catch {
        return undefined
      }
    }
    /**
     * 记住本次选择的位置。
     *
     * ⚠️ 存的是**父目录**（`dirname`）而不是选中的那一项：导入文件时拿到的本来就是文件全路径，
     * 导入文件夹时拿到的是文件夹本身 —— 统一取父目录，下次打开就能看见刚选的那个以及它的同级，
     * 而不是一进去就已经站在上一次选中的文件夹**内部**。
     */
    function rememberImportDir(picked: string): void {
      try {
        configSvc.patchSettings({ lastImportDir: dirname(picked) })
      } catch {
        /* 记不住不影响这次导入本身 */
      }
    }

    /**
     * 选目录。`purpose` 区分调用来源：
     *  - `'import'`：导入文件夹 → 从上次导入位置开始，选完记住它
     *  - 其余（新建库 / 打开库）：**不**带默认路径 —— 选库和选导入目录是两件事，
     *    让「新建库」也从上次导入的地方开始会很怪。
     */
    handleIpc('dialog:pick-folder', async (_e, purpose?: 'import' | 'library') => {
      const start = purpose === 'import' ? importStartDir() : undefined
      const r = await dialog.showOpenDialog(win, {
        properties: ['openDirectory', 'createDirectory'],
        ...(start ? { defaultPath: start } : {})
      })
      const picked = r.canceled ? null : r.filePaths[0]
      if (picked) allowPath(picked)
      if (picked && purpose === 'import') rememberImportDir(picked)
      return picked
    })
    handleIpc('dialog:pick-files', async () => {
      const start = importStartDir()
      const r = await dialog.showOpenDialog(win, {
        properties: ['openFile', 'multiSelections'],
        ...(start ? { defaultPath: start } : {})
      })
      if (r.canceled || !r.filePaths.length) return []
      for (const p of r.filePaths) allowPath(p)
      rememberImportDir(r.filePaths[0])
      return r.filePaths
    })
  }

  app.whenReady().then(() => {
    // 缩略图协议：stash://thumb/{hash}/{grid|detail}.webp → 当前库 .thumbs 目录
    protocol.handle('stash', async (req) => {
      try {
        const url = new URL(req.url)
        const lib = librarySvc.getLibrary()
        if (process.argv.includes('--debug-lib')) {
          console.log('[stash-handler]', req.url, '| lib:', lib?.path ?? 'NULL')
        }
        // 原文件 / 派生预览：stash://media/{id}
        // 走自定义协议而不是 file:// —— dev 下页面起源是 http，Chromium 会拦 file 子资源。
        // 这里必须**流式 + 支持 Range**（见 preview.serveMedia 的说明），
        // 所以不能照搬下面缩略图那种 readFileSync 整读。
        if (url.host === 'media') {
          if (!lib) return new Response('no library', { status: 404 })
          return await previewSvc.serveMedia(req, url.pathname.replace(/^\//, ''))
        }
        if (url.host !== 'thumb' || !lib) return new Response('no library', { status: 404 })
        const segs = url.pathname.split('/').filter(Boolean)
        // hash 只做小写归一，**不再「剔掉非 hex 字符」再校验**：那一步等于放宽了校验
        // （`abc-xdef…` 剔完还能凑够 20 位 hex 就算合法）。这里直接用全仓唯一的那份
        // `isThumbHash`（paths.ts）—— 它同时是「hash 能安全拼进 .thumbs 路径」的唯一闸门。
        const hash = (segs[0] ?? '').toLowerCase()
        const size = (segs[1] ?? '').replace(/\.webp$/i, '')
        if (!isThumbHash(hash) || !['grid', 'detail'].includes(size)) {
          return new Response('bad request', { status: 400 })
        }
        const file = join(lib.path, '.thumbs', hash, `${size}.webp`)
        if (!existsSync(file)) return new Response('not found', { status: 404 })
        // 直接读文件构造响应（protocol.handle 内嵌 net.fetch(file://) 处理渲染层请求时会死锁）
        const buf = readFileSync(file)
        return new Response(buf, {
          headers: {
            'content-type': 'image/webp',
            'content-length': String(buf.byteLength),
            // 对比模式的 Canvas 差异热力图需要读取像素（跨源图片必须带 CORS 头）
            'access-control-allow-origin': '*',
            // 缩略图可能因换库/重新生成而变更，禁用缓存，靠 URL 上的 ?v= 控制版本
            'cache-control': 'no-store'
          }
        })
      } catch (e) {
        console.log('[stash-handler ERR]', String(e))
        return new Response('error', { status: 500 })
      }
    })

    win = createWindow()
    registerIpc()

    // ==================== 托盘 + 关闭拦截 ====================
    let forceQuit = false
    app.on('before-quit', () => {
      forceQuit = true
      // 退出时别把 AI 检测 worker 留在后台
      try {
        similarCnnSvc.killActiveWorker()
      } catch {
        /* ignore */
      }
    })

    const showMain = (): void => {
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
    }

    // 托盘图标：优先 .ico（多尺寸），退回 .png；两者都没有就不建托盘，
    // 并让「关闭 = 隐藏」自动失效 —— 没有托盘图标的隐藏等于把应用藏丢，找不回来。
    let tray: Tray | null = null
    const trayIco = join(__dirname, '../../build/icon.ico')
    const trayPng = join(__dirname, '../../build/icon.png')
    const trayIconPath = existsSync(trayIco) ? trayIco : existsSync(trayPng) ? trayPng : null
    if (trayIconPath) {
      try {
        tray = new Tray(nativeImage.createFromPath(trayIconPath))
        tray.setToolTip('Stash · 素材库')
        tray.setContextMenu(
          Menu.buildFromTemplate([
            { label: '打开 Stash', click: showMain },
            { type: 'separator' },
            {
              label: '退出',
              click: () => {
                forceQuit = true
                app.quit()
              }
            }
          ])
        )
        tray.on('double-click', showMain)
      } catch (e) {
        console.log('[tray ERR]', String(e))
        tray = null
      }
    }

    // 关闭拦截：偏好「最小化到托盘」开着 → 点 × 只是隐藏；托盘菜单「退出」或偏好关掉 → 真退。
    // forceQuit 由 before-quit 置位 —— app.quit() 自己也会触发窗口 close 事件，不置位会被拦住。
    // 托盘没建成（找不到图标）时也放行，绝不允许「应用在跑却无处可寻」。
    win.on('close', (e) => {
      if (!forceQuit && configSvc.getSettings().closeToTray && tray) {
        e.preventDefault()
        win.hide()
      }
    })

    // 第二实例：唤起已有窗口
    app.on('second-instance', showMain)

    /*
     * 窗口分支的 12 套冒烟：**`did-finish-load` 的注册时机不变**（必须早于加载完成，
     * 否则事件已经到了、监听器还没挂上），只是把「加载模块」从启动时推迟到事件触发时。
     * 正常启动（无 `--smoke-*`）时这些 `import()` 一次都不会执行 → 对应 chunk 不解析。
     */
    // M4 冒烟：建临时库 → 导入 → 驱动渲染层跑完多选与批量操作 → 核对磁盘/数据库
    if (process.argv.includes('--smoke-m4')) {
      win.webContents.once('did-finish-load', () => {
        void import('./services/smoke4').then((m) => m.runSmokeM4(win))
      })
    }

    // 图像压缩冒烟：真文件替换 / 保护规则 / 长边限制 / 界面 / watcher 一致性
    if (process.argv.includes('--smoke-compress')) {
      win.webContents.once('did-finish-load', () => {
        void import('./services/smoke-compress').then((m) => m.runSmokeCompress(win))
      })
    }

    // 生成参数冒烟：六家解析器（纯解析）+ 导入后台扫到落库 + 卡片角标与详情栏 + 设置开关
    if (process.argv.includes('--smoke-meta')) {
      win.webContents.once('did-finish-load', () => {
        void import('./services/smoke-meta').then((m) => m.runSmokeMeta(win))
      })
    }

    // 设置面板冒烟：入口 / 逐项生效（DOM + config 落盘）/ reload 持久化 / 旧偏好迁移 / 恢复默认
    if (process.argv.includes('--smoke-settings')) {
      win.webContents.once('did-finish-load', () => {
        void import('./services/smoke-settings').then((m) => m.runSmokeSettings(win))
      })
    }

    // 文件夹管理冒烟：多级新建 / 重命名（子树 rel_path 同步）/ 物理删除，含 UI 右键菜单
    if (process.argv.includes('--smoke-folder')) {
      win.webContents.once('did-finish-load', () => {
        void import('./services/smoke-folder').then((m) => m.runSmokeFolder(win))
      })
    }

    // 搜索与筛选冒烟：关键词 / 标签 / 评分 / 喜欢 / 类型 / 排序 / 分页 / 组合，含 UI 驱动
    if (process.argv.includes('--smoke-search')) {
      win.webContents.once('did-finish-load', () => {
        void import('./services/smoke-search').then((m) => m.runSmokeSearch(win))
      })
    }

    // 相似图冒烟：指纹回填 / 分组判定 / 弹窗交互 / 移入回收站与撤销
    if (process.argv.includes('--smoke-similar')) {
      win.webContents.once('did-finish-load', () => {
        void import('./services/smoke-similar').then((m) => m.runSmokeSimilar(win))
      })
    }

    // AI 相似检测冒烟（imagededup CNN 特征）：需要 STASH_SIMILAR_WORKER_DIR 指向组件目录，否则只测安装引导
    if (process.argv.includes('--smoke-similar-cnn')) {
      win.webContents.once('did-finish-load', () => {
        void import('./services/smoke-similar-cnn').then((m) => m.runSmokeSimilarCnn(win))
      })
    }

    // 结构比对模式冒烟（AntiDupl 风格）：32×32 灰度 MSE + SSIM / 阈值档位 / 弹窗切换
    if (process.argv.includes('--smoke-similar-struct')) {
      win.webContents.once('did-finish-load', () => {
        void import('./services/smoke-similar-struct').then((m) => m.runSmokeSimilarStruct(win))
      })
    }

    // 大图对比层冒烟：A/B 选择、四种对比模式（含 Canvas 差异热力图）、标记删除不误删
    if (process.argv.includes('--smoke-similar-compare')) {
      win.webContents.once('did-finish-load', () => {
        void import('./services/smoke-similar-compare').then((m) => m.runSmokeSimilarCompare(win))
      })
    }

    // 路径安全闸冒烟：resolveInLib 的库内别名（x/../.stash、x/../.thumbs）与 junction 拒绝；
    // 回收站 .trash/<单段> 仅 allowTrash 放行；deleteAssets / writeText / deleteFolder 服务层拒绝
    if (process.argv.includes('--smoke-path-guard')) {
      win.webContents.once('did-finish-load', () => {
        void import('./services/smoke-path-guard').then((m) => m.runSmokePathGuard(win))
      })
    }

    // 标签冒烟：详情页添加/摘掉标签 + 侧栏右键删除标签本体（含关联级联与筛选重置）
    if (process.argv.includes('--smoke-tag')) {
      win.webContents.once('did-finish-load', () => {
        void import('./services/smoke-tag').then((m) => m.runSmokeTag(win))
      })
    }

    // 编辑能力冒烟：重命名素材/标签 + 提示词 + 复制粘贴源文件
    if (process.argv.includes('--smoke-edit')) {
      win.webContents.once('did-finish-load', () => {
        void import('./services/smoke-edit').then((m) => m.runSmokeEdit(win))
      })
    }

    // 预览冒烟：主进程段（策略判定 / Range 流式 / 图片与视频派生）+ 渲染层段（浮层交互）
    if (process.argv.includes('--smoke-preview')) {
      win.webContents.once('did-finish-load', () => {
        void import('./services/smoke-preview').then((m) => m.runSmokePreview(win))
      })
    }

    // 欢迎页冒烟：未开库视图（无 TitleBar）也必须能最小化/最大化/关闭 —— 无边框窗口的唯一出口
    if (process.argv.includes('--smoke-welcome')) {
      win.webContents.once('did-finish-load', () => {
        void import('./services/smoke-welcome').then((m) => m.runSmokeWelcome(win))
      })
    }

    // 外部变更同步冒烟：把文件从「资源管理器」直接拷进库目录 → watcher 增量同步索引（I1 修复）
    if (process.argv.includes('--smoke-watch')) {
      win.webContents.once('did-finish-load', () => {
        void import('./services/smoke-watch').then((m) => m.runSmokeWatch(win))
      })
    }

    // 虚拟滚动冒烟：直插 1 万行 → M1–M8（渲染节点数 / 帧率 / 首屏 / 分页 / 内存 / 视图切换 / 高度单调 / 布局不变量）
    if (process.argv.includes('--smoke-vscroll')) {
      win.webContents.once('did-finish-load', () => {
        void import('./services/smoke-vscroll').then((m) => m.runSmokeVScroll(win))
      })
    }

    // 开库骨架屏：要真窗口（骨架是 DOM），等首帧加载完再驱动
    if (process.argv.includes('--smoke-boot')) {
      win.webContents.once('did-finish-load', () => {
        void import('./services/smoke-boot').then((m) => m.runSmokeBoot(win))
      })
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) win = createWindow()
    })
  })

  app.on('window-all-closed', () => {
    unwatchLibrary()
    if (process.platform !== 'darwin') app.quit()
  })
}
