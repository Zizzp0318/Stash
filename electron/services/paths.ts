/**
 * 库内路径与「条目命名」的公共基元。
 *
 * 为什么单独一层：审计 §2.16 —— `toRel` / `relOf` / 条目名校验 / 子树过滤此前在多个
 * service 里**各写一份**（`toRel` 甚至两侧逐字节相同）。"两个入口各写一份"正是本项目
 * 历史上反复出现的「改一处漏一处 → 两个入口行为不一致」类 bug 的温床。
 *
 * ⚠️ 本文件**只依赖 `node:path` / `node:fs`，不得 import 任何其它 service** —— 否则
 * `library.ts ↔ watcher.ts` 那类 import 成环会立刻复发（见 MEMORY.md I3 的教训）。
 */

import { lstatSync } from 'fs'
import { isAbsolute, join, relative } from 'path'

/**
 * 规范化后的相对路径，**首段是否以 `.` 开头**（`.stash` / `.thumbs` / `.trash` / 任意点目录）。
 *
 * 为什么需要它（审计 F-03）：`rel_path` / `folders.path` 来自可被拷贝/构造的库内 SQLite，
 * 手工写出的 `x/../.stash` 经 `join` 归一化后会落回库根 `.stash`，但 `path.relative`
 * 看它仍在库内、`startsWith('.')` 看原文也不成立 —— 于是「隐藏目录保护」形同虚设。
 * 判据必须按**归一化后的路径段**来算，不看原始字符串前缀。
 */
export function hasHiddenTopSegment(p: string): boolean {
  const stack: string[] = []
  for (const seg of String(p ?? '').split(/[\\/]+/)) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      stack.pop()
      continue
    }
    stack.push(seg)
  }
  return (stack[0] ?? '').startsWith('.')
}

export interface ResolveLibOptions {
  /**
   * 是否放行回收站路径 `<库>/.trash/<单段文件名>`。
   * 只有回收站自身的操作（移入后的还原 / 彻底删除 / 删文件夹时清回收站）才显式打开；
   * 其余调用点一律不认 `.` 开头的首段。
   */
  allowTrash?: boolean
}

/**
 * 库内容器段禁跟符号链接 / junction：库内放一个指向库外的链接（或压缩包解出的 symlink），
 * 后续写/删会跟随到库外。只检查 libPath 以下的**已存在**组件（不存在的直接停，
 * 由创建方按普通路径处理）。任何 lstat 错误都不在这里拦（交由真正的读写操作报错）。
 */
function assertNoLinkInLib(libPath: string, rel: string): void {
  let cur = libPath
  for (const seg of rel.split(/[\\/]+/)) {
    if (!seg || seg === '.') continue
    cur = join(cur, seg)
    let st: ReturnType<typeof lstatSync>
    try {
      st = lstatSync(cur)
    } catch {
      return
    }
    if (st.isSymbolicLink()) throw new Error('ERR_OUTSIDE_LIBRARY')
  }
}

/**
 * 库内相对路径 → 绝对路径，并做**越界校验**（全仓唯一入口）。
 *
 * 为什么必须集中（安全闸）：`rel_path` 来自库里的 SQLite（库目录被设计成可拷贝/分享的），
 * 它不一定是本进程写进去的。直接 `join(libPath, ...rel_path.split('/'))` 时，`..` 段会被
 * `join` 归一化后**逃出库根** —— 一个被构造过的库可以让「用默认应用打开」启动任意 exe、
 * 让文本保存写穿到库外任意文件、让 `stash://media` 把库外文件读出来。
 *
 * 除了逃出库根，还必须挡住两种**库内**写穿（审计 F-03）：
 * - **库内别名**：`x/../.stash` 归一化后就是库根下的 `.stash`（索引文件本身），
 *   `x/../.thumbs` 同理 —— 首段以 `.` 开头一律拒绝（用户素材本来就不允许以 `.` 开头，
 *   `importer.isJunkName` 已确立这条不变量）；回收站 `.trash/<单段>` 仅 `allowTrash` 放行；
 * - **符号链接 / junction**：库内链接指向库外时，按字符看的路径完全「在库内」，
 *   但真正的读写发生在库外 —— 逐段 `lstat` 拒绝。
 *
 * 判据一律走 `path.relative`（与 `isSameOrUnder` / 铁律 A4 同源）：库路径可能带正斜杠 /
 * 尾分隔符 / Windows 大小写差异，手工前缀算术必漏。越界抛 `ERR_OUTSIDE_LIBRARY`。
 */
export function resolveInLib(libPath: string, relPath: string, opts?: ResolveLibOptions): string {
  if (typeof relPath !== 'string' || !relPath || relPath.includes('\0')) throw new Error('ERR_OUTSIDE_LIBRARY')
  const abs = join(libPath, ...relPath.split(/[\\/]+/).filter(Boolean))
  const rel = relative(libPath, abs)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('ERR_OUTSIDE_LIBRARY')
  const segs = rel.split(/[\\/]+/).filter(Boolean)
  const first = segs[0] ?? ''
  if (first.startsWith('.')) {
    const isTrashRow = !!opts?.allowTrash && first.toLowerCase() === '.trash' && segs.length === 2 && !segs[1].startsWith('.')
    if (!isTrashRow) throw new Error('ERR_OUTSIDE_LIBRARY')
  }
  assertNoLinkInLib(libPath, rel)
  return abs
}

/** 拼接库内相对路径（统一用 `/` 分隔；空段自动丢弃） */
export function toRel(...segs: string[]): string {
  return segs.filter(Boolean).join('/')
}

/**
 * 绝对路径 → 库内相对路径（统一 `/` 分隔）。
 *
 * 用 `path.relative` 而不是 `abs.slice(libPath.length + 1)`：后者依赖「abs 一定以
 * `libPath + 分隔符` 开头」，库路径带尾分隔符、大小写不一致（Windows）时就会切错位置。
 * 与铁律 A4 同源：路径比较一律走 `path.relative`，不做手工前缀算术。
 */
export function relFromLib(libPath: string, abs: string): string {
  return relative(libPath, abs).replace(/\\/g, '/')
}

/** 条目名（文件名 / 目录名）的非法字符；含路径分隔符，防重命名把条目「搬」到别的目录 */
export const BAD_ENTRY_CHARS = /[\\/:*?"<>|]/
/** Windows 保留设备名（`CON.png`、`NUL` 这类当文件名/目录名同样会翻车） */
export const RESERVED_ENTRY_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i

/**
 * 校验单个条目名 —— **素材与文件夹共用同一套规则**（审计 §2.16）。
 * 拒绝：空、`.` / `..`、非法字符、保留设备名、以点或空格结尾
 * （末者 Windows 会静默裁掉，导致磁盘上的名字与索引里的 path 不一致）。
 */
export function validateName(raw: string): string {
  const name = (raw ?? '').trim()
  if (!name) throw new Error('ERR_EMPTY_NAME')
  if (name === '.' || name === '..') throw new Error('ERR_INVALID_NAME')
  if (BAD_ENTRY_CHARS.test(name)) throw new Error('ERR_INVALID_NAME')
  if (RESERVED_ENTRY_NAMES.test(name)) throw new Error('ERR_INVALID_NAME')
  if (/[. ]$/.test(name)) throw new Error('ERR_INVALID_NAME')
  return name
}

/**
 * 从 folders 全表（或任何带 `path` 的行）筛出某 path 的整棵子树（含自身）。
 *
 * ⚠️ 一律用**内存 path 前缀**比较，**绝不用 SQL `LIKE`** —— 目录名含 `_` / `%` 时
 * LIKE 会误匹配（`报告_2024` 会连上 `报告X2024`）。这是刻意选型，别改（审计 §3.1 第 4 条）。
 */
export function subtreeOfPath<T extends { path: string }>(all: T[], rootPath: string): T[] {
  const prefix = rootPath + '/'
  return all.filter((f) => f.path === rootPath || f.path.startsWith(prefix))
}

/**
 * 内容哈希（`assets.content_hash`，同时也是 `<库>/.thumbs/{hash}/` 的目录名）的**唯一**形状定义：
 * 20 位小写十六进制（`importer.contentHash` 的产物）。
 *
 * 为什么必须集中成一份（审计 §2.16 同源问题）：这段校验原先在 6 个 service 里**各抄一遍**正则，
 * 改一处必漏一处 —— 实际上就已经漏了一处（`preview.ts` 删旧缓存时完全没有校验）。
 *
 * 为什么它是**安全闸**而不只是「格式检查」：`.thumbs` 下的目录名直接由 hash 拼成。
 * 一旦某个 `content_hash` 被写成 `..`（脏库 / 手改 DB / 将来某条写 hash 的路径出错），
 * `join(lib, '.thumbs', '..')` 会归一成**库根**，紧接着的 `rmSync(recursive)` 就把整个库删了。
 * ⇒ 凡是用 hash 拼路径或删缓存的代码，**必须先过 `isThumbHash`**。
 */
export const THUMB_HASH_RE = /^[0-9a-f]{20}$/

/**
 * hash 形状是否合法（见 `THUMB_HASH_RE`）。不合法的 hash **不**拿来拼路径、**不**删缓存。
 * 传 `null` / `undefined` / 空串一律为假 —— 三个调用点里有两个的源头是 DB 可空列。
 */
export function isThumbHash(h: string | null | undefined): h is string {
  return !!h && THUMB_HASH_RE.test(h)
}
