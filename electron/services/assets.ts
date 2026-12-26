import { copyFileSync, existsSync, mkdirSync, rmSync, statSync, unlinkSync } from 'fs'
import { dirname, extname, isAbsolute, join } from 'path'
import { shell } from 'electron'
import { requireCurrent, mkdirRel, pruneUnlinkedTags } from './library'
import { importFiles } from './importer'
import { uniqueName } from './naming'
import { derivedCopyCols } from './derived'
import { moveFileSync, renameWithShortRetrySync } from './fsutil'
import { isThumbHash, relFromLib, resolveInLib, subtreeOfPath, toRel, validateName } from './paths'
import { escapeLike, relPathTaken, type DB } from './db'

export interface AssetQuery {
  folderId?: number | null
  /**
   * 连同整棵子树一起匹配（只在 `folderId` 非空时有意义）。
   *
   * 默认 `false` = 只匹配该文件夹的**直属**素材，保留给需要精确口径的调用方；
   * 侧栏点文件夹走 `true` —— 素材管理场景里「点进一个分类要看全部内容」才是直觉，
   * 子文件夹是分组手段而不是隔离手段。
   */
  folderDeep?: boolean
  tagId?: number | null
  type?: string
  rating?: number
  fav?: boolean
  keyword?: string
  missing?: boolean
  /**
   * 回收站视图：`true` = 只看已删除（回收站）里的素材。
   * 回收站里的素材不再受 folderId / tagId 导航约束（原文件夹可能已变动），
   * 但关键词/类型/评分/喜欢筛选仍生效。默认（`false`/未传）只看正常素材。
   */
  trash?: boolean
  sort?: 'imported_at' | 'name' | 'size' | 'rating' | 'deleted_at'
  order?: 'asc' | 'desc'
  offset?: number
  limit?: number
}

const SORTABLE = new Set(['imported_at', 'name', 'size', 'rating', 'deleted_at'])

/**
 * 单次查询返回的**硬上限**。
 *
 * ⚠️ 渲染层 `stores/assets.ts` 的 `SERVER_LIST_LIMIT_MAX` 必须与它相等：那边传更大的 `limit`
 * 会被这里静默截断，而 store 却以为拿全了（历史 bug：滚到 3000 条时外部一改，列表被砍到 1000 条）。
 * 跨进程没有共享模块，靠这两处注释钉住 + `--smoke-vscroll` 的 R6 段回归。
 */
export const LIST_LIMIT_MAX = 1000


/**
 * 转义 LIKE 的通配符 —— 实现在 `db.ts`（`escapeLike`），与 `watcher.ts` 的目录删除共用同一份
 * （不转义时：搜 `100%` 变成「以 100 开头」、搜 `a_b` 会匹配到 `axb`；删 `报告_2024/` 会把
 * `报告X2024/` 下的素材也标成 missing）。配套 SQL 必须写 `ESCAPE '\'`。
 */

/**
 * 某文件夹及其整棵子树的文件夹 id（含自身）。
 *
 * 用内存里的 path 前缀比较，不用 SQL `LIKE` —— 文件夹名里含 `_` / `%` 时 LIKE 会误匹配
 * （`报告_2024` 会连上 `报告X2024`）。与 `library.subtreeRows` 同一套判断，别各写一份。
 * 找得到根就用子树；根不在 folders 表里（理论不该发生）退化成「只看自身」，
 * 至少不会因为一个悬空 id 把整张表的素材都捞出来。
 */
function subtreeIds(db: DB, rootId: number): number[] {
  const all = db.prepare('SELECT id, path FROM folders').all() as Array<{ id: number; path: string }>
  const root = all.find((f) => f.id === rootId)
  if (!root) return [rootId]
  // 过滤规则与 `library.subtreeRows` 共用同一份（审计 §2.16）
  return subtreeOfPath(all, root.path).map((f) => f.id)
}

export function listAssets(q: AssetQuery): { total: number; items: unknown[] } {
  const { db } = requireCurrent()
  const inTrash = q.trash === true

  const where: string[] = []
  const params: Array<string | number> = []

  // 回收站是独立的两个世界：正常视图永远排除已删除行；回收站视图只看已删除行，
  // 且不再叠加文件夹/标签定位（删掉后原文件夹可能已经改名/不存在）。
  if (inTrash) {
    where.push('a.deleted_at IS NOT NULL')
  } else {
    where.push('a.deleted_at IS NULL')
    if (q.folderId != null) {
      if (q.folderDeep) {
        const ids = subtreeIds(db, q.folderId)
        where.push(`a.folder_id IN (${ids.map(() => '?').join(',')})`)
        params.push(...ids)
      } else {
        where.push('a.folder_id = ?')
        params.push(q.folderId)
      }
    }
    if (q.tagId != null) { where.push('a.id IN (SELECT asset_id FROM asset_tags WHERE tag_id = ?)'); params.push(q.tagId) }
  }
  if (q.type) { where.push('a.type = ?'); params.push(q.type) }
  if (q.rating != null && q.rating > 0) { where.push('a.rating >= ?'); params.push(q.rating) }
  if (q.fav) where.push('a.is_fav = 1')
  if (q.missing != null) { where.push('a.missing = ?'); params.push(q.missing ? 1 : 0) }
  if (q.keyword) {
    // 文件名或标签名命中即可；两侧 LIKE 都走 escapeLike + ESCAPE '\'
    where.push(
      "(a.name LIKE ? ESCAPE '\\' OR a.id IN (" +
        "SELECT at.asset_id FROM asset_tags at JOIN tags t ON t.id = at.tag_id WHERE t.name LIKE ? ESCAPE '\\'))"
    )
    const kw = `%${escapeLike(q.keyword)}%`
    params.push(kw, kw)
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''

  const sortCol = SORTABLE.has(q.sort ?? '')
    ? `a.${q.sort}`
    : inTrash
      ? 'a.deleted_at'
      : 'a.imported_at'
  const order = q.order === 'asc' ? 'ASC' : 'DESC'
  const limit = Math.max(0, Math.min(q.limit ?? 200, LIST_LIMIT_MAX))
  const offset = q.offset ?? 0

  const total = (db.prepare(`SELECT count(*) AS c FROM assets a ${whereSql}`).get(...params) as { c: number }).c
  const items = db
    .prepare(`SELECT a.* FROM assets a ${whereSql} ORDER BY ${sortCol} ${order} LIMIT ? OFFSET ?`)
    .all(...params, limit, offset)

  return { total, items }
}

export function getAsset(id: number): unknown {
  const { db } = requireCurrent()
  const asset = db.prepare('SELECT * FROM assets WHERE id=?').get(id)
  if (!asset) throw new Error('ERR_ASSET_NOT_FOUND')
  const tags = db
    .prepare('SELECT t.id, t.name, t.color FROM tags t JOIN asset_tags at ON at.tag_id = t.id WHERE at.asset_id=?')
    .all(id)
  return { ...asset, tags }
}

export function updateAsset(id: number, patch: { rating?: number; isFav?: boolean; note?: string }): void {
  const { db } = requireCurrent()
  if (patch.rating != null) {
    const r = Math.max(0, Math.min(5, Math.round(patch.rating)))
    db.prepare('UPDATE assets SET rating=? WHERE id=?').run(r, id)
  }
  if (patch.isFav != null) {
    db.prepare('UPDATE assets SET is_fav=? WHERE id=?').run(patch.isFav ? 1 : 0, id)
  }
  if (patch.note != null) {
    // 提示词/备注：空串统一存 NULL，避免「有内容但全是空白」和「真的没有」两种状态混在一起
    const v = patch.note.trim()
    db.prepare('UPDATE assets SET note=? WHERE id=?').run(v ? patch.note : null, id)
  }
}

/** 批量改评分 / 喜欢（单事务，避免 N 次 IPC 往返） */
export function bulkUpdate(ids: number[], patch: { rating?: number; isFav?: boolean }): { updated: number } {
  const { db } = requireCurrent()
  if (!ids.length) return { updated: 0 }
  const ph = ids.map(() => '?').join(',')
  let updated = 0
  db.exec('BEGIN')
  try {
    if (patch.rating != null) {
      const r = Math.max(0, Math.min(5, Math.round(patch.rating)))
      updated = Number(db.prepare(`UPDATE assets SET rating=? WHERE id IN (${ph})`).run(r, ...ids).changes)
    }
    if (patch.isFav != null) {
      // 取 max 而不是「后写的覆盖前写的」：两条 UPDATE 命中**同一批 id**，行数本该相同；
      // 取 max 后，即便将来某条语句的 `changes` 语义变了，返回值也不会莫名其妙变小。
      updated = Math.max(
        updated,
        Number(db.prepare(`UPDATE assets SET is_fav=? WHERE id IN (${ph})`).run(patch.isFav ? 1 : 0, ...ids).changes)
      )
    }
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
  return { updated }
}

/** 目标目录内重名时追加 (n)。实现见 `naming.ts`（四条路径共用，别在这里另写一份） */
export { uniqueName } from './naming'

/**
 * 搬动单个文件 —— 实现在 `fsutil.ts`（`moveFileSync`），与导入的「移动」模式共用同一份。
 * 分头各写一份正是「同一个动作两个入口行为不一致」的温床（审计 §2.16 / §2.18）。
 */

function errMsg(e: unknown): string {
  return String((e as Error).message ?? e)
}

export interface BulkFail {
  id: number
  name: string
  error: string
}

// 素材文件名的校验规则见 `paths.ts` 的 `validateName`（⚠️ 与文件夹名**本同一套规则**：
// 空 / `.` / `..` / 非法字符与保留设备名 / 以点或空格结尾。旧注释写的「比文件夹名宽松一点」
// 与实现不符 —— 两侧代码逐行相同。审计 §2.16 已收敛）。

/** `renameAsset` 的结果；`renamedFrom` 非空表示「想要的名字被占了，自动换了一个」 */
export interface RenameResult {
  id: number
  name: string
  rel_path: string
  /** 被占用而放弃的原始目标名（供 UI 说明），没发生冲突时为 null */
  renamedFrom: string | null
}

/**
 * 重命名素材文件名：物理文件先改名，成功后再改索引（name / rel_path）；
 * 索引写失败就把物理文件名改回去，避免磁盘与索引不一致（与 `library.renameFolder` 同一套顺序）。
 *
 * **扩展名不允许修改**：文件内容没变，改扩展名只会让 type / 缩略图管线 / 预览全部对不上，
 * 所以在服务层直接拒绝（`ERR_EXT_CHANGED`），由 UI 提示用户。
 *
 * **目标名被占用了不报错，自动换一个不冲突的名字**（`uniqueName` 追加 ` (n)`）。
 * 用户的诉求是「重名了就给素材改个名」，而不是「重名了就不许改」——
 * 报错拒绝对用户来说等于白打一遍字。被换掉的原名通过 `renamedFrom` 回传，让 UI 能说明清楚。
 * 与导入 / 移动 / 复制走同一个 `uniqueName`，所以命名规则（`名字 (1).png`）处处一致。
 */
export function renameAsset(id: number, rawName: string): RenameResult {
  const { db, path: libPath } = requireCurrent()
  const row = db.prepare('SELECT id, name, rel_path FROM assets WHERE id=?').get(id) as
    | { id: number; name: string; rel_path: string }
    | undefined
  if (!row) throw new Error('ERR_ASSET_NOT_FOUND')

  const wanted = validateName(rawName)
  // 名字完全没变 → 什么都不做（连一次多余的磁盘操作都不做）
  if (wanted === row.name) return { id, name: row.name, rel_path: row.rel_path, renamedFrom: null }

  const oldExt = extname(row.name).slice(1).toLowerCase()
  const newExt = extname(wanted).slice(1).toLowerCase()
  if (newExt !== oldExt) throw new Error('ERR_EXT_CHANGED')

  const dirRel = row.rel_path.includes('/') ? row.rel_path.slice(0, row.rel_path.lastIndexOf('/')) : ''
  // 走 resolveInLib：rel_path 来自库内 SQLite，脏值 `..` 不能逃出库根（见 paths.ts 安全闸说明）
  const oldAbs = resolveInLib(libPath, row.rel_path)
  const dirAbs = dirname(oldAbs)
  if (!existsSync(oldAbs)) throw new Error('ERR_ASSET_MISSING')

  // 目标名被占用 → 自动换名。仅大小写变化（a.png → A.png）在 Windows 上是同一个文件，
  // existsSync(新名) 恒真，属于合法改名，必须放行。
  let name = wanted
  let renamedFrom: string | null = null
  const wantedAbs = join(dirAbs, wanted)
  if (wantedAbs.toLowerCase() !== oldAbs.toLowerCase()) {
    // 除了磁盘，还要把索引算进来：`rel_path` 有 UNIQUE 约束，
    // 「记录还在、文件已被外部删掉」的 missing 行在磁盘上完全看不出来（见 naming.ts）
    // 除了磁盘，还要把索引算进来：`rel_path` 有 UNIQUE 约束，
    // 「记录还在、文件已被外部删掉」的 missing 行在磁盘上完全看不出来（见 naming.ts / db.relPathTaken）
    const relTaken = (n: string): boolean => relPathTaken(db, toRel(dirRel, n), id)
    const final = uniqueName(dirAbs, wanted, relTaken)
    if (final !== wanted) {
      name = final
      renamedFrom = wanted
    }
  }

  const newAbs = join(dirAbs, name)
  // ⚠️ 这里**刻意不释放**该素材的预览读流（曾经加过，是回归，别再加回来）：
  //   ① 「文件」改名本来就不被句柄挡住 —— 探针 [a2] 实测 `renameSync(被打开的文件) = OK`
  //      （Windows 的 EPERM 只针对**目录**，那才是 `library.renameFolder` 要处理的问题）；
  //   ② 释放会把正在播的视频打断：`<video>` 的 `stash://media/{id}` 不变、旧 fd 依然可读，
  //      干净版行为就是**继续播**（QA 对照实测：干净版 ct=4.16s 连续播，释放版 ct=0 跳回开头）；
  //   ③ 「孤儿流」不是问题：流有自己的 close 时机，且改名后按 id 解析到的是新路径。
  // 物理改名：短重试（同 `library.renameFolder` 的因，见 `fsutil.isTransientRenameError`）。
  // 这里**不改成 async**：冒烟 `smoke-edit` 是同步调用 `renameAsset` 的（改 async 要把整片调用点
  // 都改成 await，改动面远超本工单），故用同步版短重试 `renameWithShortRetrySync`（约 170ms 上限）。
  renameWithShortRetrySync(oldAbs, newAbs)
  const newRel = toRel(dirRel, name)
  try {
    db.prepare('UPDATE assets SET name=?, rel_path=? WHERE id=?').run(name, newRel, id)
  } catch (e) {
    try {
      renameWithShortRetrySync(newAbs, oldAbs, { attempts: 2, delays: [0] })
    } catch {
      /* 回滚物理也失败，只能把错误抛出去 */
    }
    throw e
  }
  return { id, name, rel_path: newRel, renamedFrom }
}

/** 批量移动到库内目标文件夹：物理文件 + 索引同步（rel_path / folder_id / name 一起改）  *
 * ⚠️ **本函数不在 `library.withFolderWriteLock` 的串行闸门里，前提是它全程同步**：
 * 从读行到 `BEGIN…COMMIT` 中间一个 await 都没有，因此不会被事件循环切成两半、
 * 也不可能与并发的改名/删除交错。**将来谁给它加 await（比如改成异步哈希），这个前提立刻失效** ——
 * 那时必须一起纳入那把锁，否则就会出现「移动到一半，目标文件夹被改名/删除」的错位。
 */
export function moveAssets(ids: number[], folderId: number): { moved: number; renamed: number; failed: BulkFail[] } {
  const { db, path: libPath } = requireCurrent()
  const failed: BulkFail[] = []
  if (!ids.length) return { moved: 0, renamed: 0, failed }

  const folder = db.prepare('SELECT id, path FROM folders WHERE id=?').get(folderId) as
    | { id: number; path: string }
    | undefined
  if (!folder) throw new Error('ERR_FOLDER_NOT_FOUND')
  const destDir = resolveInLib(libPath, folder.path)
  mkdirSync(destDir, { recursive: true })

  const ph = ids.map(() => '?').join(',')
  const rows = db
    .prepare(`SELECT id, name, rel_path FROM assets WHERE id IN (${ph})`)
    .all(...ids) as Array<{ id: number; name: string; rel_path: string }>
  const upd = db.prepare('UPDATE assets SET folder_id=?, rel_path=?, name=? WHERE id=?')

  let moved = 0
  let renamed = 0
  db.exec('BEGIN')
  try {
    for (const row of rows) {
      try {
        const src = resolveInLib(libPath, row.rel_path)
        const targetRel = toRel(folder.path, row.name)
        if (row.rel_path === targetRel && existsSync(src)) {
          // 已在目标文件夹，无需搬动
          moved++
          continue
        }
        if (!existsSync(src)) {
          failed.push({ id: row.id, name: row.name, error: '源文件不存在' })
          continue
        }
        // ⚠️ 必须把索引里被占用的 rel_path 也算进来（`exceptId = row.id`）：
        // 目标文件夹里若有一条 `missing=1` 的同名行（文件被外部删了、记录还在），
        // 磁盘上完全看不出冲突，只查 existsSync 会算出同一个名字，
        // 于是文件被搬过去之后 UPDATE 才撞 UNIQUE —— 索引仍指旧路径、素材当场变失效，
        // 而文件已经躺在目标目录里没人认领。见 db.relPathTaken。
        const name = uniqueName(destDir, row.name, (n) => relPathTaken(db, toRel(folder.path, n), row.id))
        if (name !== row.name) renamed++
        const dest = join(destDir, name)
        // 搬动同样**不释放**预览读流（理由见 `renameAsset` 那段）：
        // 同盘 rename / 跨盘「拷贝+删源」都不受影响（探针 `probe-media-delete.mjs`：打开中 unlink 也 OK），
        // 释放只会把正在播的素材打断。
        moveFileSync(src, dest)
        upd.run(folder.id, toRel(folder.path, name), name, row.id)
        moved++
      } catch (e) {
        failed.push({ id: row.id, name: row.name, error: String((e as Error).message ?? e) })
      }
    }
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
  return { moved, renamed, failed }
}

/**
 * 库内复制时一起带过去的**非派生**列（素材自身的内容属性 + 用户标注）。
 *
 * 派生字段（`width` / `palette` / `duration_ms` / `note` / `gen_meta` …）由
 * `derivedCopyCols()` 追加 —— 注册表在 `derived.ts`，**新增派生字段不必改这里**
 * （审计 §2.17；漏一个就会出现「副本没有备注 / 没有提示词」那类事故）。
 */
const INTRINSIC_COPY_COLS = ['type', 'ext', 'size', 'content_hash', 'rating', 'is_fav', 'exif']

/** 复制要带的全部列 = 非派生列 + 全部派生列（SELECT 与 INSERT 共用同一顺序，故顺序无关紧要） */
const COPY_COLS = [...INTRINSIC_COPY_COLS, ...derivedCopyCols()]

/**
 * 库内复制：在目标文件夹生成一份**独立副本**（文件真拷一份，索引行新建）。
 *
 * 与 `moveAssets` 的区别只在「源留不留」，所以重名处理、目标兜底、事务粒度都对齐：
 * - 目标文件夹没指定时落到「未分类」（与导入的兜底一致，避免用户在没有文件夹的库里粘贴失败）；
 * - 重名自动加 ` (n)`（复用 `uniqueName`）；
 * - **评分 / 喜欢 / 备注 / 标签一并带过去** —— 副本是「同一个素材的另一个拷贝」，
 *   只拷文件不拷标注会让人以为标注丢了。缩略图按 `content_hash` 命名，天然共享缓存。
 */
export function copyAssets(
  ids: number[],
  folderId?: number | null
): { copied: number; renamed: number; failed: BulkFail[] } {
  const { db, path: libPath } = requireCurrent()
  const failed: BulkFail[] = []
  if (!ids.length) return { copied: 0, renamed: 0, failed }

  let target: { id: number; path: string }
  if (folderId != null) {
    const f = db.prepare('SELECT id, path FROM folders WHERE id=?').get(folderId) as
      | { id: number; path: string }
      | undefined
    if (!f) throw new Error('ERR_FOLDER_NOT_FOUND')
    target = f
  } else {
    target = mkdirRel('未分类')
  }
  const destDir = resolveInLib(libPath, target.path)
  mkdirSync(destDir, { recursive: true })

  const ph = ids.map(() => '?').join(',')
  const rows = db
    .prepare(`SELECT id, name, rel_path, ${COPY_COLS.join(', ')} FROM assets WHERE id IN (${ph})`)
    .all(...ids) as Array<Record<string, unknown> & { id: number; name: string; rel_path: string }>

  const ins = db.prepare(
    `INSERT INTO assets(folder_id,name,rel_path,source_path,${COPY_COLS.join(',')},file_mtime,imported_at,missing)
     VALUES(?,?,?,?,${COPY_COLS.map(() => '?').join(',')},?,?,0)`
  )
  const tagOf = db.prepare('SELECT tag_id FROM asset_tags WHERE asset_id=?')
  const insTag = db.prepare('INSERT OR IGNORE INTO asset_tags(asset_id,tag_id) VALUES(?,?)')

  let copied = 0
  let renamed = 0
  db.exec('BEGIN')
  try {
    for (const row of rows) {
      try {
        const src = resolveInLib(libPath, row.rel_path)
        if (!existsSync(src)) {
          failed.push({ id: row.id, name: row.name, error: '源文件不存在' })
          continue
        }
        // 同 moveAssets：目标 rel_path 被一条 missing 行占着时，只查磁盘会算出同名，
        // 副本落地后 INSERT 才撞 UNIQUE → 磁盘上多一份没有索引的垃圾文件。
        // 复制不排除任何 id：即便占用者就是源行本身（复制到同一文件夹），也该让位成 ` (1)`。
        const name = uniqueName(destDir, row.name, (n) => relPathTaken(db, toRel(target.path, n)))
        if (name !== row.name) renamed++
        const dest = join(destDir, name)
        copyFileSync(src, dest)
        const r = ins.run(
          target.id,
          name,
          toRel(target.path, name),
          src,
          ...COPY_COLS.map((c) => row[c] as never),
          Math.floor(statSync(dest).mtimeMs),
          Date.now()
        )
        const newId = Number(r.lastInsertRowid)
        for (const t of tagOf.all(row.id) as Array<{ tag_id: number }>) insTag.run(newId, t.tag_id)
        copied++
      } catch (e) {
        failed.push({ id: row.id, name: row.name, error: errMsg(e) })
      }
    }
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
  return { copied, renamed, failed }
}

/**
 * 粘贴一批路径到目标文件夹，**按来源分流**：
 *  - 路径落在**库内**（且能在 `assets` 里对上号）→ `copyAssets` 生成保留标注的副本；
 *  - 库**外**的路径 → 走 `importFiles` 导入管线（内容查重、进度事件全都复用）。
 *
 * 这个分流是「Ctrl+C 一张图 → 切到 Stash → Ctrl+V」体验的关键：
 * 用户在库内复制粘贴，期望得到的是**带评分/标签/备注的副本**，
 * 而不是一条「内容重复被跳过」的提示。
 */
export function pastePaths(
  paths: string[],
  folderId?: number | null
): { copied: number; renamed: number; failed: BulkFail[]; importing: number } {
  const { db, path: libPath } = requireCurrent()
  const ids: number[] = []
  const outside: string[] = []
  const findRel = db.prepare('SELECT id FROM assets WHERE LOWER(rel_path)=LOWER(?)')

  for (const p of paths) {
    const rel = relFromLib(libPath, p)
    // 库外路径：relative 返回 `..\xxx`（同盘）或直接回绝对路径（跨盘），两种都要挡住
    const inLib = !!rel && !rel.startsWith('..') && !isAbsolute(rel)
    const row = inLib ? (findRel.get(rel) as { id: number } | undefined) : undefined
    if (row) ids.push(row.id)
    else outside.push(p)
  }

  const res = ids.length ? copyAssets(ids, folderId) : { copied: 0, renamed: 0, failed: [] as BulkFail[] }
  if (outside.length) importFiles({ paths: outside, folderId, mode: 'copy' })
  return { copied: res.copied, renamed: res.renamed, failed: res.failed, importing: outside.length }
}

/**
 * 批量删除素材：**直接真删除**，不经过任何回收站。
 *
 * 设计取舍：库里不设 `.trash`。理由（历史记录）——Windows 上 shell.trashItem
 * 在本机表现为首次调用必然失败（"Operation was aborted"），且失败的同时文件已经
 * 被真正删掉了，既不可靠也说不清文件到底去了哪。与其维护一个「半可靠」的中间态，
 * 不如把语义做干净：删除 = 从磁盘抹掉，不可恢复。
 * 因此 UI 侧必须保留二次确认（右键菜单与底部悬浮条共用同一个确认弹窗）。
 *
 * 索引行与缩略图缓存一并清理（同 hash 仍被其他素材引用时保留缓存）。
 * 文件删失败则不动索引，避免出现「有记录没文件」的幽灵条目。
 *
 * 素材行删掉后 asset_tags 靠外键 CASCADE 一起消失，挂在它们上的标签可能归零，
 * 所以最后要 `pruneUnlinkedTags`（返回值里的 `pruned` 供 UI 提示）。
 */
export function deleteAssets(ids: number[]): {
  deleted: number
  failed: BulkFail[]
  pruned: Array<{ id: number; name: string }>
} {
  const { db, path: libPath } = requireCurrent()
  const failed: BulkFail[] = []
  if (!ids.length) return { deleted: 0, failed, pruned: [] }

  const ph = ids.map(() => '?').join(',')
  const rows = db
    .prepare(`SELECT id, name, rel_path, content_hash, deleted_at FROM assets WHERE id IN (${ph})`)
    .all(...ids) as Array<{ id: number; name: string; rel_path: string; content_hash: string | null; deleted_at: number | null }>
  const del = db.prepare('DELETE FROM assets WHERE id=?')
  const stillUsed = db.prepare('SELECT count(*) AS c FROM assets WHERE content_hash=?')

  // 空标签清理的候选集：待删素材当前挂着的标签。**必须在 DELETE 之前取**，
  // 删完 asset_tags 靠 CASCADE 一起消失，事后无从知道该检查哪些标签
  const affectedTagIds = (
    db.prepare(`SELECT DISTINCT tag_id FROM asset_tags WHERE asset_id IN (${ph})`).all(...ids) as Array<{
      tag_id: number
    }>
  ).map((r) => r.tag_id)

  let deleted = 0
  for (const row of rows) {
    let file: string
    try {
      // 回收站里的行（deleted_at 非空）rel_path 指向 `<库>/.trash/<name>`，只对它放行这一种形态
      file = resolveInLib(libPath, row.rel_path, { allowTrash: row.deleted_at != null })
    } catch (e) {
      // rel_path 越界（被构造过的库）：不碰库外文件，也不删索引，报失败让用户知道
      failed.push({ id: row.id, name: row.name, error: errMsg(e) })
      continue
    }

    if (existsSync(file)) {
      try {
        unlinkSync(file)
      } catch (e) {
        // 文件没删掉就不动索引，避免出现「有记录没文件」的幽灵条目
        failed.push({ id: row.id, name: row.name, error: `删除文件失败：${errMsg(e)}` })
        continue
      }
    }

    try {
      del.run(row.id)
    } catch (e) {
      failed.push({ id: row.id, name: row.name, error: `索引删除失败：${errMsg(e)}` })
      continue
    }

    // 缩略图缓存：hash 校验通过（同时防目录穿越）且无其他素材引用时才删
    const hash = row.content_hash
    if (isThumbHash(hash)) {
      const used = (stillUsed.get(hash) as { c: number }).c
      if (!used) {
        try {
          rmSync(join(libPath, '.thumbs', hash), { recursive: true, force: true })
        } catch {
          /* 缓存清理失败不影响删除结果 */
        }
      }
    }
    deleted++
  }
  return { deleted, failed, pruned: pruneUnlinkedTags(db, affectedTagIds) }
}

/**
 * 回收站：批量移入回收站（软删除）。
 *
 * 语义：
 *  - 物理文件从原位置搬进 `<库>/.trash/`（库内同盘 rename；跨盘/占用由 `moveFileSync` 兜底）；
 *  - 索引行保留，只写 `deleted_at`（删除时间）并把 `rel_path` 指向 `.trash/...`：
 *    这样原路径立刻空出来（`rel_path` 的 UNIQUE 不再挡新文件），`folder_id` 仍指向原文件夹
 *    （还原时回原文件夹；文件夹被删时该行会被 `library.deleteFolder` 一并彻底删除）；
 *  - 标签关联保留、缩略图缓存保留 —— 还原后一切照旧；
 *  - `.trash` 以点开头，watcher / 对账天然忽略（`importer.isJunkName`），不会把回收站里的文件
 *    再次索引成素材。
 *
 * 事务内**全程同步**（`moveFileSync` 是同步的），与 `moveAssets` 同一条纪律：中间不出现 await。
 */
export function trashAssets(ids: number[]): {
  trashed: number
  failed: BulkFail[]
  pruned: Array<{ id: number; name: string }>
} {
  const { db, path: libPath } = requireCurrent()
  const failed: BulkFail[] = []
  const list = Array.from(new Set((ids ?? []).filter((x) => Number.isInteger(x))))
  if (!list.length) return { trashed: 0, failed, pruned: [] }

  const ph = list.map(() => '?').join(',')
  const rows = db
    .prepare(`SELECT id, name, rel_path FROM assets WHERE id IN (${ph}) AND deleted_at IS NULL`)
    .all(...list) as Array<{ id: number; name: string; rel_path: string }>
  if (!rows.length) return { trashed: 0, failed, pruned: [] }

  const trashDir = join(libPath, '.trash')
  let dirReady = false
  const now = Date.now()
  const upd = db.prepare('UPDATE assets SET deleted_at=?, rel_path=?, missing=?, trash_tags=? WHERE id=?')
  const tagOf = db.prepare('SELECT tag_id FROM asset_tags WHERE asset_id=?')
  const delTags = db.prepare('DELETE FROM asset_tags WHERE asset_id=?')
  const affectedTagIds: number[] = []
  let trashed = 0
  db.exec('BEGIN')
  try {
    for (const row of rows) {
      let movedFrom: string | null = null
      let movedTo: string | null = null
      try {
        // 单项原子性：文件移动成功但后续 DB 写失败时，回滚这一项的索引改动（SAVEPOINT），
        // 再把已搬进回收站的文件搬回原位 —— 否则磁盘在 .trash、索引还指旧路径（幽灵文件）
        db.exec('SAVEPOINT trash_item')
        const src = resolveInLib(libPath, row.rel_path)
        // 回收站内也用 uniqueName + relPathTaken：磁盘上看不到但索引里占着名的旧行同样会让位成 (1)
        const trashName = uniqueName(trashDir, row.name, (n) => relPathTaken(db, toRel('.trash', n), row.id))
        if (!dirReady) {
          mkdirSync(trashDir, { recursive: true })
          dirReady = true
        }
        const missing = existsSync(src) ? 0 : 1
        if (!missing) {
          const dst = join(trashDir, trashName)
          moveFileSync(src, dst)
          movedFrom = src
          movedTo = dst
        }
        // 标签先摘下、id 清单存进 trash_tags：与既有约定一致（摘空的标签自动删除，侧栏不留 0 计数行），
        // 还原时再按清单把仍存在的标签挂回去
        const tagIds = (tagOf.all(row.id) as Array<{ tag_id: number }>).map((r) => r.tag_id)
        if (tagIds.length) delTags.run(row.id)
        upd.run(now, toRel('.trash', trashName), missing, tagIds.length ? JSON.stringify(tagIds) : null, row.id)
        db.exec('RELEASE trash_item')
        if (tagIds.length) affectedTagIds.push(...tagIds)
        trashed++
      } catch (e) {
        try {
          db.exec('ROLLBACK TO trash_item')
          db.exec('RELEASE trash_item')
        } catch {
          /* 回滚标记失败：外层事务仍会在最后统一收口 */
        }
        let note = ''
        if (movedFrom && movedTo && existsSync(movedTo)) {
          try {
            moveFileSync(movedTo, movedFrom)
          } catch (re) {
            note = `；文件已移入回收站但未能移回原位置：${errMsg(re)}`
          }
        }
        failed.push({ id: row.id, name: row.name, error: errMsg(e) + note })
      }
    }
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
  const pruned = affectedTagIds.length ? pruneUnlinkedTags(db, Array.from(new Set(affectedTagIds))) : []
  return { trashed, failed, pruned }
}

/**
 * 从回收站还原：把文件搬回**原文件夹**（`folder_id` 指向的文件夹，跟着它改名/移动走），
 * 文件名被占用时自动加 ` (n)`（与导入/移动/复制共用 `uniqueName`），清掉 `deleted_at`。
 *
 * 原文件夹行不在（被删）时回落「未分类」；回收站里的文件不在了 → 该项失败、不动索引。
 */
export function restoreAssets(ids: number[]): { restored: number; failed: BulkFail[] } {
  const { db, path: libPath } = requireCurrent()
  const failed: BulkFail[] = []
  const list = Array.from(new Set((ids ?? []).filter((x) => Number.isInteger(x))))
  if (!list.length) return { restored: 0, failed }

  const ph = list.map(() => '?').join(',')
  const rows = db
    .prepare(`SELECT id, name, rel_path, folder_id, trash_tags FROM assets WHERE id IN (${ph}) AND deleted_at IS NOT NULL`)
    .all(...list) as Array<{ id: number; name: string; rel_path: string; folder_id: number; trash_tags: string | null }>
  if (!rows.length) return { restored: 0, failed }

  const upd = db.prepare(
    'UPDATE assets SET name=?, rel_path=?, folder_id=?, deleted_at=NULL, missing=0, trash_tags=NULL WHERE id=?'
  )
  const findFolder = db.prepare('SELECT id, path FROM folders WHERE id=?')
  const tagExists = db.prepare('SELECT 1 AS x FROM tags WHERE id=?')
  const insTag = db.prepare('INSERT OR IGNORE INTO asset_tags(asset_id, tag_id) VALUES(?,?)')
  let restored = 0
  db.exec('BEGIN')
  try {
    for (const row of rows) {
      let movedFrom: string | null = null
      let movedTo: string | null = null
      try {
        // 单项原子性（同 trashAssets）：文件搬出成功但 DB 写/标签恢复失败 → 回滚索引并把文件搬回 .trash
        db.exec('SAVEPOINT restore_item')
        // 回收站行：rel_path 是 `.trash/<name>`，只有这里显式放行
        const src = resolveInLib(libPath, row.rel_path, { allowTrash: true })
        if (!existsSync(src)) throw new Error('ERR_TRASH_FILE_MISSING')
        const folder = findFolder.get(row.folder_id) as { id: number; path: string } | undefined
        const target = folder ?? mkdirRel('未分类')
        const dirAbs = resolveInLib(libPath, target.path)
        mkdirSync(dirAbs, { recursive: true })
        const name = uniqueName(dirAbs, row.name, (n) => relPathTaken(db, toRel(target.path, n), row.id))
        const dst = join(dirAbs, name)
        moveFileSync(src, dst)
        movedFrom = src
        movedTo = dst
        upd.run(name, toRel(target.path, name), target.id, row.id)
        // 还原标签：只恢复「此刻仍然存在」的标签（移入回收站时归零被自动删掉的标签无法复活）
        if (row.trash_tags) {
          let ids: unknown
          try {
            ids = JSON.parse(row.trash_tags)
          } catch {
            ids = null
          }
          if (Array.isArray(ids)) {
            for (const tid of ids) {
              if (typeof tid === 'number' && Number.isInteger(tid) && tagExists.get(tid)) insTag.run(row.id, tid)
            }
          }
        }
        db.exec('RELEASE restore_item')
        restored++
      } catch (e) {
        try {
          db.exec('ROLLBACK TO restore_item')
          db.exec('RELEASE restore_item')
        } catch {
          /* 回滚标记失败：外层事务仍会在最后统一收口 */
        }
        let note = ''
        if (movedFrom && movedTo && existsSync(movedTo)) {
          try {
            moveFileSync(movedTo, movedFrom)
          } catch (re) {
            note = `；文件已移出回收站但未能移回 .trash：${errMsg(re)}`
          }
        }
        failed.push({ id: row.id, name: row.name, error: errMsg(e) + note })
      }
    }
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
  return { restored, failed }
}

/**
 * 清空回收站：把回收站里的素材**彻底删除**（磁盘文件 + 索引 + 缓存 + 归零标签）。
 * 复用 `deleteAssets`（那条路径本来就支持回收站里的行：它们的 rel_path 指向 `.trash/...`），
 * 按批分块避免超大批量撞 SQLite 变量上限。
 */
export function emptyTrash(): { deleted: number; failed: BulkFail[]; pruned: Array<{ id: number; name: string }> } {
  const { db } = requireCurrent()
  const ids = (db.prepare('SELECT id FROM assets WHERE deleted_at IS NOT NULL ORDER BY deleted_at').all() as Array<{
    id: number
  }>).map((r) => r.id)
  let deleted = 0
  const failed: BulkFail[] = []
  const pruned: Array<{ id: number; name: string }> = []
  for (let i = 0; i < ids.length; i += 500) {
    const r = deleteAssets(ids.slice(i, i + 500))
    deleted += r.deleted
    failed.push(...r.failed)
    pruned.push(...r.pruned)
  }
  return { deleted, failed, pruned }
}

/**
 * 重写某素材的标签集合（「从这张素材上摘标签」也走这里）。
 *
 * 摘掉的标签若变成「全网零素材」，会在事务提交后被自动删除 ——
 * 见 `pruneUnlinkedTags` 的注释（侧栏留着一个计数 0 的标签会被当成 bug）。
 * 返回 `pruned` 供 UI 提示；调用方若正按被删标签筛选，需要自己把筛选清掉。
 */
export function setTags(assetId: number, tagIds: number[]): { pruned: Array<{ id: number; name: string }> } {
  const { db } = requireCurrent()
  // 清理候选 = 这张素材原本挂着的标签里、本次没被保留的那些。
  // 刻意**只检查这些**：新建但还没挂上任何素材的标签也是「空」的，
  // 若无脑全表扫空标签，会把用户刚建好、紧接着就要挂上去的标签当场删掉
  // （然后 INSERT 关联就会 `FOREIGN KEY constraint failed`）。
  const before = (
    db.prepare('SELECT tag_id FROM asset_tags WHERE asset_id=?').all(assetId) as Array<{ tag_id: number }>
  ).map((r) => r.tag_id)
  const unlinked = before.filter((id) => !tagIds.includes(id))

  db.exec('BEGIN')
  try {
    db.prepare('DELETE FROM asset_tags WHERE asset_id=?').run(assetId)
    const ins = db.prepare('INSERT OR IGNORE INTO asset_tags(asset_id, tag_id) VALUES(?,?)')
    for (const tid of tagIds) ins.run(assetId, tid)
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
  // 放在 COMMIT 之后：清理读的是已提交状态，语义清楚，也不会让清理失败倒灌回关联写入
  return { pruned: pruneUnlinkedTags(db, unlinked) }
}

/**
 * 批量挂 / 摘标签（多条素材共用同一次标签操作）。
 *
 * ⚠️ 与 `setTags` 的语义边界，别复用错：
 *  - `setTags` 是**单张素材的整体替换**（先 DELETE 全部关联再按新集合插回），
 *    用在批量上会把每张素材原有的其他标签一并抹掉；
 *  - 这里是**增量**：`attach` = `INSERT OR IGNORE` 追加（素材已有的标签一概不动，
 *    重复挂同一标签只是 0 行变更，不是错误）；`detach` = 只摘掉指定的那几个标签，
 *    同样不碰其他标签。
 *
 * 归零清理与既有约定一致（见 `pruneUnlinkedTags` 的注释）：
 *  - `detach` 可能让某个标签一个素材都不剩 → 拿**本次真正摘掉了关联**的标签作候选集清理
 *    （候选在 DELETE 之前取，绝不把「刚建好、还没挂上任何素材」的标签误删），
 *    与 `setTags` / `deleteAssets` 走同一条路径，返回 `pruned` 供 UI 提示并清掉失效筛选；
 *  - `attach` 只会让标签更"满"，不产生归零，不清理。
 *
 * 素材与标签都先验存在性：`attach` 走外键，不存在的 `tag_id` 会撞裸的
 * `FOREIGN KEY constraint failed`，提前报业务错误码比裸约束错好读（同 `renameTag` 的取舍）。
 */
export function bulkUpdateTags(
  ids: number[],
  tagIds: number[],
  mode: 'attach' | 'detach'
): { attached: number; detached: number; pruned: Array<{ id: number; name: string }> } {
  const { db } = requireCurrent()
  if (mode !== 'attach' && mode !== 'detach') throw new Error('ERR_INVALID_MODE')
  // 去重：选中集合理论上不含重复 id，但入参来自渲染层，别把重复项当成「找不到素材」
  const assetIds = Array.from(new Set(ids.filter((x) => Number.isInteger(x))))
  const tagIdList = Array.from(new Set(tagIds.filter((x) => Number.isInteger(x))))
  if (!assetIds.length || !tagIdList.length) return { attached: 0, detached: 0, pruned: [] }

  const aPh = assetIds.map(() => '?').join(',')
  const tPh = tagIdList.map(() => '?').join(',')
  const assetFound = (db.prepare(`SELECT count(*) AS c FROM assets WHERE id IN (${aPh})`).get(...assetIds) as { c: number }).c
  if (assetFound !== assetIds.length) throw new Error('ERR_ASSET_NOT_FOUND')
  const tagFound = (db.prepare(`SELECT count(*) AS c FROM tags WHERE id IN (${tPh})`).get(...tagIdList) as { c: number }).c
  if (tagFound !== tagIdList.length) throw new Error('ERR_TAG_NOT_FOUND')

  let attached = 0
  let detached = 0
  /**
   * 归零清理的候选集 = **原本真挂着、这次被摘掉**的标签。
   *
   * 必须在 DELETE **之前**取（同 `deleteAssets` 的「先取受影响候选集再删」约定）：
   * 若直接拿请求里的 `tagIds` 当候选，摘一个刚建好、还没挂上任何素材的标签会把它
   * 当场删掉（`library.selectEmptyTags` 的注释里记着这个坑：创建与挂载之间有窗口期，
   * 「此刻是空的」不等于「该被清理」）。
   */
  const affectedTagIds =
    mode === 'detach'
      ? (
          db
            .prepare(`SELECT DISTINCT tag_id FROM asset_tags WHERE asset_id IN (${aPh}) AND tag_id IN (${tPh})`)
            .all(...assetIds, ...tagIdList) as Array<{ tag_id: number }>
        ).map((r) => r.tag_id)
      : []

  db.exec('BEGIN')
  try {
    if (mode === 'attach') {
      // OR IGNORE：已经挂着这张标签的素材只是 0 行变更，不影响其他标签
      const ins = db.prepare('INSERT OR IGNORE INTO asset_tags(asset_id, tag_id) VALUES(?,?)')
      for (const aid of assetIds) for (const tid of tagIdList) attached += Number(ins.run(aid, tid).changes)
    } else {
      detached = Number(
        db.prepare(`DELETE FROM asset_tags WHERE asset_id IN (${aPh}) AND tag_id IN (${tPh})`).run(...assetIds, ...tagIdList)
          .changes
      )
    }
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
  // 清理放在 COMMIT 之后（同 setTags）：读的是已提交状态，清理失败也不会倒灌回关联写入。
  // 候选集为空时 pruneUnlinkedTags 直接返回 []，不必额外判空
  const pruned = affectedTagIds.length ? pruneUnlinkedTags(db, affectedTagIds) : []
  return { attached, detached, pruned }
}

/**
 * 一批素材的标签分布：`tagId → 命中素材数`（批量打标浮层的三态靠它）。
 *
 * 为什么要有这条：以前渲染层是「每个选中项各发一次 `asset:get`」再在前端累加
 * （`stores/assets.ts` 的 `selectedTagCounts`）。框选上千张 = 上千次 IPC，
 * 主进程每次都要同步查库 + 查该素材的 tags —— 实测界面会卡死几秒。
 * 这里一条 GROUP BY 就算完，往返固定为 1 次。
 *
 * 不校验 id 是否存在：不入库的 id 天然不进结果集，前端拿到的计数只会偏小不会错——
 * 而调用方（批量条）的选中集本来就来自当前列表。
 */
export function tagCountsFor(ids: number[]): Record<number, number> {
  const { db } = requireCurrent()
  const out: Record<number, number> = {}
  // 去重 + 只留整数：入参来自渲染层，别把重复 id 变成重复的占位符
  const list = Array.from(new Set((ids ?? []).filter((x) => Number.isInteger(x))))
  if (!list.length) return out
  const ph = list.map(() => '?').join(',')
  const rows = db
    .prepare(`SELECT tag_id AS t, count(*) AS c FROM asset_tags WHERE asset_id IN (${ph}) GROUP BY tag_id`)
    .all(...list) as Array<{ t: number; c: number }>
  for (const r of rows) out[r.t] = r.c
  return out
}

export function listTags(): unknown[] {
  const { db } = requireCurrent()
  return db.prepare('SELECT id, name, color FROM tags ORDER BY name').all()
}

/**
 * 标签调色板（10 色，深色主题下都能看清、彼此可区分）。
 *
 * ⚠️ 这份列表与渲染层的 `src/utils/tagColors.ts` **必须保持一致**（跨进程无共享模块，
 * 主进程不能 import 渲染层代码）；改色板时两边一起改。渲染层那份负责画色块供用户挑，
 * 这份负责「新建标签时自动配色」。
 */
export const TAG_PALETTE = [
  '#E06C6C', // 红
  '#E0925F', // 橙
  '#D9B45B', // 琥珀
  '#8FBF6A', // 绿
  '#5FBFA8', // 青绿
  '#5AA9D6', // 蓝
  '#7C8FD9', // indigo
  '#A97CD9', // 紫
  '#D07CB0', // 粉
  '#8C8F96' // 灰
] as const

/**
 * 给新标签挑一个颜色：**用得最少的那个**，并列时取色板里靠前的。
 *
 * 为什么不是「按 id 轮转」：轮转在「用户手动改过颜色 / 删过标签」之后会撞色，
 * 而「最小使用计数」天然把颜色摊平——现有库里全是默认蓝时，第一个新标签会拿到红，
 * 第二个拿橙……不需要用户做任何事就有颜色差异。
 */
function nextTagColor(db: DB): string {
  const rows = db.prepare('SELECT color, count(*) AS c FROM tags GROUP BY color').all() as Array<{
    color: string
    c: number
  }>
  const used = new Map(rows.map((r) => [String(r.color).toUpperCase(), r.c]))
  let best = TAG_PALETTE[0] as string
  let bestCount = Number.POSITIVE_INFINITY
  for (const c of TAG_PALETTE) {
    const n = used.get(c.toUpperCase()) ?? 0
    if (n < bestCount) {
      best = c
      bestCount = n
    }
  }
  return best
}

/**
 * 新建标签本体。
 *
 * `tags.name` 有 UNIQUE 约束：这里与 `renameTag` 走**同一条约定** ——
 * 空名报 `ERR_EMPTY_NAME`、重名报 `ERR_TAG_EXISTS`，比让 SQLite 抛
 * `UNIQUE constraint failed: tags.name` 好读，渲染层也能直接据此出中文提示。
 * 名字统一 trim：标签输入框失焦/回车两条路径都会带进用户随手敲的空格。
 *
 * 颜色：调用方没指定就自动配色（见 `nextTagColor`）—— 不再一律写死蓝色，
 * 否则侧栏一排标签长得一模一样，只能靠读字区分。
 */
export function createTag({ name: rawName, color }: { name: string; color?: string }): { id: number; color: string } {
  const { db } = requireCurrent()
  const name = (rawName ?? '').trim()
  if (!name) throw new Error('ERR_EMPTY_NAME')
  if (db.prepare('SELECT id FROM tags WHERE name=?').get(name)) throw new Error('ERR_TAG_EXISTS')
  const picked = color && /^#[0-9a-fA-F]{6}$/.test(color) ? color : nextTagColor(db)
  const r = db.prepare('INSERT INTO tags(name,color) VALUES(?,?)').run(name, picked)
  return { id: Number(r.lastInsertRowid), color: picked }
}

/**
 * 改标签颜色（只动配色，不动名字、不动素材关联）。
 *
 * 只接受 `#RRGGBB`：颜色最终写进行内样式 `background`，随便放开等于把用户输入
 * 直接拼进 CSS（`red;background:url(...)` 这类）。校验失败报 `ERR_INVALID_COLOR`。
 */
export function setTagColor(id: number, color: string): { id: number; color: string } {
  const { db } = requireCurrent()
  if (!/^#[0-9a-fA-F]{6}$/.test(color ?? '')) throw new Error('ERR_INVALID_COLOR')
  const cur = db.prepare('SELECT id FROM tags WHERE id=?').get(id) as { id: number } | undefined
  if (!cur) throw new Error('ERR_TAG_NOT_FOUND')
  db.prepare('UPDATE tags SET color=? WHERE id=?').run(color, id)
  return { id, color }
}

/**
 * 重命名标签本体（不是「从某个素材上摘掉」——那个走 `setTags`）。
 * 纯改文本，素材关联不受影响（关联挂在 id 上，与名字无关）。
 * `tags.name` 有 UNIQUE 约束，重名提前报 `ERR_TAG_EXISTS` 比让 SQLite 抛约束错好读。
 */
export function renameTag(id: number, rawName: string): { id: number; name: string } {
  const { db } = requireCurrent()
  const name = (rawName ?? '').trim()
  if (!name) throw new Error('ERR_EMPTY_NAME')
  const cur = db.prepare('SELECT id, name FROM tags WHERE id=?').get(id) as { id: number; name: string } | undefined
  if (!cur) throw new Error('ERR_TAG_NOT_FOUND')
  if (cur.name === name) return { id, name }
  if (db.prepare('SELECT id FROM tags WHERE name=?').get(name)) throw new Error('ERR_TAG_EXISTS')
  db.prepare('UPDATE tags SET name=? WHERE id=?').run(name, id)
  return { id, name }
}

/**
 * 彻底删除标签本身（不是「从某个素材上摘掉」——那个走 `setTags`）。
 * `asset_tags` 的关联靠外键 `ON DELETE CASCADE` 自动清空，前提是 `db.ts` 里的
 * `PRAGMA foreign_keys = ON` 生效：SQLite 的外键约束**默认是关的**，被关掉时
 * 这里会留下一堆指向已删除 tag_id 的孤儿关联（表现为侧栏计数为 0 但素材详情里还挂着空标签）。
 * 返回被解绑的素材数，供 UI 提示。
 */
export function deleteTag(id: number): { unlinked: number } {
  const { db } = requireCurrent()
  const unlinked = (db.prepare('SELECT count(*) AS c FROM asset_tags WHERE tag_id=?').get(id) as { c: number }).c
  const r = db.prepare('DELETE FROM tags WHERE id=?').run(id)
  if (r.changes === 0) throw new Error('ERR_TAG_NOT_FOUND')
  return { unlinked }
}

/**
 * 取素材在库内的绝对路径，并确认它确实存在（两个 shell 动作共用）。
 * 注意：这里**不查 missing 列**，直接看磁盘 —— 索引可能滞后于现实。
 */
function assetAbsPath(id: number): string {
  const { db, path: libPath } = requireCurrent()
  const row = db.prepare('SELECT rel_path FROM assets WHERE id=?').get(id) as { rel_path: string } | undefined
  if (!row) throw new Error('ERR_ASSET_NOT_FOUND')
  const abs = resolveInLib(libPath, row.rel_path)
  if (!existsSync(abs)) throw new Error('ERR_ASSET_MISSING')
  return abs
}

/**
 * 用系统默认程序打开素材。
 * 这是「Chromium 真解不了」时的兜底出口（例如 avi 里塞了 mpeg4 之外的怪编码），
 * 也可能是用户单纯想用外部工具看。
 *
 * ⚠️ Electron 44 的 `shell.openPath` 返回的是 **Promise<string>**（空串 = 成功，
 * 非空 = 错误描述），不是旧版本的同步字符串 —— 所以这里必须是 async。
 */
export async function openAsset(id: number): Promise<{ opened: boolean; error?: string }> {
  const err = await shell.openPath(assetAbsPath(id))
  return err ? { opened: false, error: err } : { opened: true }
}

/** 在资源管理器里定位该素材（`explorer /select` 语义，由 Electron 的 showItemInFolder 提供） */
export function revealAsset(id: number): { revealed: boolean } {
  shell.showItemInFolder(assetAbsPath(id))
  return { revealed: true }
}

/**
 * 侧栏计数：总数 + 按文件夹直挂数 + 按标签数（子树聚合由渲染层按路径前缀计算）。
 *
 * ⚠️ **口径不变量：这里的三个数字必须与 `listAssets()` 的行数同一口径，即「不过滤 `missing`」。**
 *
 * 为什么：网格是**刻意**把 `missing=1` 的行也渲染出来的（`.card.missing { opacity: .4 }`，
 * 库体检的注释也依赖"界面上表现为一张点不开的灰卡"这个表现）。而列表查询没有任何 `missing`
 * 条件（`AssetQuery.missing` 只在调用方显式传入时才生效，渲染层从不传）→ 列表含失效行。
 * 以前 `counts` 却在 total/byFolder 上写了 `WHERE missing=0`（byTag 又没写，三个数字各说各话），
 * 于是用户会看到两种自相矛盾的界面：
 *   · 侧栏「所有素材 12」，网格里却有 14 张卡（含 2 张灰卡）；
 *   · 带筛选时工具栏显示「14 / 共 12 个匹配」—— 分子比分母还大。
 *
 * 「有效素材 / 占用空间」是**另一套口径**，只属于库体检与占用统计（`health.libraryStats` /
 * `health.libraryUsage`，那里同样排除 missing，因为死文件不占磁盘）。两套口径各自有名字，
 * 不要互相借。
 */
export function counts(): {
  total: number
  byFolder: Record<string, number>
  byTag: Record<string, number>
  trashed: number
} {
  const { db } = requireCurrent()
  const total = (db.prepare('SELECT count(*) AS c FROM assets WHERE deleted_at IS NULL').get() as { c: number }).c
  const trashed = (db.prepare('SELECT count(*) AS c FROM assets WHERE deleted_at IS NOT NULL').get() as { c: number }).c
  const byFolder: Record<string, number> = {}
  for (const r of db
    .prepare('SELECT folder_id AS f, count(*) AS c FROM assets WHERE deleted_at IS NULL GROUP BY folder_id')
    .all() as Array<{ f: number; c: number }>) {
    byFolder[String(r.f)] = r.c
  }
  const byTag: Record<string, number> = {}
  // 标签计数只算正常素材（回收站里的行仍挂着标签，但对侧栏不可见，不能把计数撑大）
  for (const r of db
    .prepare(
      'SELECT at.tag_id AS t, count(*) AS c FROM asset_tags at JOIN assets a ON a.id = at.asset_id WHERE a.deleted_at IS NULL GROUP BY at.tag_id'
    )
    .all() as Array<{ t: number; c: number }>) {
    byTag[String(r.t)] = r.c
  }
  return { total, byFolder, byTag, trashed }
}

/**
 * 把素材**导出副本**到用户选的目录（右键「导出到…」，支持框选批量）。
 *
 * 与 `copyAssets` 的区别：那个是在**库内**复制并带上评分/标签等元数据；
 * 这个是把文件本身拿出去给别的软件用 —— 不写索引、不动库内文件。
 *
 * 重名：目标目录已有同名文件 → 自动改成 `名字 (1).ext`，**绝不覆盖**。
 * 同一批里两个不同文件夹的同名文件也要错开 —— `uniqueName` 只查磁盘，
 * 而此刻前一个还没写完，所以额外用 `taken` 记住本批已分配的名字。
 *
 * 进度：每处理一个回调一次；每 20 个让出一次事件循环 —— 几百张图连续复制
 * 会把主进程钉住（拖窗口、点菜单都卡），让出后界面保持可响应。
 */
export async function exportAssets(
  ids: number[],
  targetDir: string,
  onProgress?: (done: number, total: number) => void
): Promise<{ exported: number; renamed: number; failed: Array<{ name: string; error: string }>; dir: string }> {
  const { db, path: libPath } = requireCurrent()
  const failed: Array<{ name: string; error: string }> = []
  if (!ids.length) return { exported: 0, renamed: 0, failed, dir: targetDir }

  const ph = ids.map(() => '?').join(',')
  const rows = db.prepare(`SELECT name, rel_path FROM assets WHERE id IN (${ph})`).all(...ids) as Array<{
    name: string
    rel_path: string
  }>

  const taken = new Set<string>()
  let exported = 0
  let renamed = 0

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    let src: string
    try {
      src = resolveInLib(libPath, r.rel_path)
    } catch (e) {
      failed.push({ name: r.name, error: String((e as Error).message ?? e) })
      onProgress?.(i + 1, rows.length)
      continue
    }
    try {
      if (!existsSync(src)) {
        failed.push({ name: r.name, error: 'ERR_FILE_MISSING' })
      } else {
        const name = uniqueName(targetDir, r.name, (n) => taken.has(n.toLowerCase()))
        if (name !== r.name) renamed++
        copyFileSync(src, join(targetDir, name))
        taken.add(name.toLowerCase())
        exported++
      }
    } catch (e) {
      failed.push({ name: r.name, error: String((e as Error).message ?? e) })
    }
    onProgress?.(i + 1, rows.length)
    if ((i + 1) % 20 === 0) await new Promise<void>((res) => setImmediate(res))
  }
  return { exported, renamed, failed, dir: targetDir }
}
