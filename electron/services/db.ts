// 数据库连接管理 + schema 初始化
// 驱动：node:sqlite（Electron ≥36 内置，无需 native 编译）
import type { DatabaseSync } from 'node:sqlite'
import { derivedAdditiveColumns } from './derived'

export type DB = DatabaseSync

/**
 * 转义 SQL `LIKE` 的通配符（`\` `%` `_`），配合 `ESCAPE '\'` 使用。
 *
 * 为什么必须有：路径/名字里含 `_` 或 `%` 时（`报告_2024`、`100%.png`），`_` 匹配任意单字符、
 * `%` 匹配任意串 → 前缀查询会**误匹配别的路径**。真实后果：删掉 `报告_2024/` 会把
 * `报告X2024/` 下的素材也标成 missing。搜索（`assets.ts`）与目录删除（`watcher.ts`）都用它。
 */
export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`)
}

/**
 * 索引里是否已经有人占着这条 `rel_path`（`exceptId` 用来排除"自己"）。
 *
 * 为什么需要它（本项目的复发型缺陷，"磁盘判据 ≠ 索引判据"）：
 * `assets.rel_path` 是 `UNIQUE NOT NULL`，而**文件已被外部删掉的行仍然占着它**（`missing=1`）——
 * 这种行在磁盘上完全看不出来，`existsSync` 一律返回 false。于是「只查磁盘」的命名逻辑
 * （`naming.uniqueName` 唯一的默认判据）会算出同一个名字，写库时才撞 UNIQUE：
 *   · 导入：文件已经 copy 进库，INSERT 抛 `UNIQUE constraint failed` → 那张卡永远进不了索引；
 *   · 移动：文件已经搬走，UPDATE 失败被内层 catch 吞成 failed → 索引还指旧路径，素材当场变失效；
 *   · 复制：副本落在磁盘上、没有对应行（watcher 也会因 rel_path 已存在而 skip）。
 * `naming.ts` 早就为此留了 `extraTaken` 扩展点（注释里点名了这条约束），`renameAsset` 也早就在用；
 * 导入 / 移动 / 复制三处漏了 —— 那正是"改一处漏三处"。判据收在这里，四处共用一份。
 *
 * 比较用 `LOWER()`：Windows 文件系统大小写不敏感，`A.png` 与 `a.png` 是同一个文件，
 * 但 SQLite 的 UNIQUE 是二进制比较、会放它们过去 —— 与 `renameAsset` 的既有口径一致。
 */
export function relPathTaken(db: DB, relPath: string, exceptId?: number): boolean {
  const row =
    exceptId == null
      ? db.prepare('SELECT 1 AS x FROM assets WHERE LOWER(rel_path)=LOWER(?) LIMIT 1').get(relPath)
      : db.prepare('SELECT 1 AS x FROM assets WHERE LOWER(rel_path)=LOWER(?) AND id<>? LIMIT 1').get(relPath, exceptId)
  return !!row
}

/**
 * 当前库 schema 版本号（**单一真相源**）。
 *
 * 库是一个可被任意版本软件打开的普通目录，索引 `.stash` 里必须能回答两个问题：
 *   ① 这个库是哪一版建的？（决定要不要做迁移）
 *   ② 这个库是不是比我更新的版本建的？（决定要不要拒绝打开）
 * 本常量就是这两个问题的答案基准，写在 `meta.schema_version`（TEXT）里。
 *
 * ⚠️ 每次做**破坏性**结构变更（重建表 / 改列类型或语义 / 加 NOT NULL 无默认值列 / 删列）
 * 或新增任何迁移步骤时，**必须 +1**，并在 `migrate()` 阶梯末尾追加一条 `if (from < N)` 步骤。
 */
export const SCHEMA_VERSION = 1

/** `meta.schema_version` 的键名（只有这一份，别再各写一份字面量） */
const SCHEMA_VERSION_KEY = 'schema_version'

/**
 * ⚠️ 本常量是**模板字符串**：里面的 SQL 注释中**不许出现反引号**。
 *
 * 这不是洁癖：反引号会把模板提前截断，而 esbuild 的报错行号指向的是「截断点下方几十行」
 * （实测报的是第 110 行，真正的问题在第 79 行的注释里），排查时完全没有指向性。
 * 想在 SQL 注释里引用标识符就写裸名字或用「」。
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS folders (
  id INTEGER PRIMARY KEY,
  parent_id INTEGER,
  path TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  -- 文件夹外观：glyph_kind='emoji'|'icon'，icon 列存具体值（emoji 字符或图标 key）；
  -- color 列存语义色 ID（blue/indigo/...），不是 hex —— 深浅主题各自映射一套色值
  icon TEXT,
  glyph_kind TEXT,
  color TEXT
);

CREATE TABLE IF NOT EXISTS assets (
  id INTEGER PRIMARY KEY,
  folder_id INTEGER NOT NULL REFERENCES folders(id),
  name TEXT NOT NULL,
  rel_path TEXT UNIQUE NOT NULL,
  source_path TEXT,
  type TEXT NOT NULL,
  ext TEXT NOT NULL,
  size INTEGER NOT NULL,
  width INTEGER, height INTEGER,
  duration_ms INTEGER,
  content_hash TEXT,
  rating INTEGER DEFAULT 0,
  is_fav INTEGER DEFAULT 0,
  palette TEXT,
  exif TEXT,
  note TEXT,
  file_mtime INTEGER NOT NULL,
  imported_at INTEGER NOT NULL,
  missing INTEGER DEFAULT 0,
  -- 回收站：NULL = 正常；非 NULL = 删除时间（ms）。
  -- 回收站里的行 rel_path 指向 库/.trash/...；folder_id 仍保留所属文件夹
  -- （还原时回原文件夹；文件夹被删时该行会被 library.deleteFolder 一并彻底删除）
  deleted_at INTEGER,
  -- 移入回收站时摘下的标签 id 列表（JSON 数组）：标签关联先摘掉（归零标签照常自删），
  -- 还原时按这份清单把仍然存在的标签重新挂回去
  trash_tags TEXT,
  -- 生成参数（AI 出图的提示词/模型/采样器等，JSON）。见 services/genmeta.ts
  gen_meta TEXT,
  -- 已扫过的类别位标记：1=生成参数 2=AI 来源。用位而不是「有没有值」，
  -- 否则「本来就没元数据」的图会被无限重扫
  gen_state INTEGER DEFAULT 0,
  -- AI 来源标识（comfyui / a1111 / c2pa:openai / aigc-cn …），卡片角标与详情栏用
  ai_source TEXT
);
CREATE INDEX IF NOT EXISTS idx_assets_type   ON assets(type);
CREATE INDEX IF NOT EXISTS idx_assets_rating ON assets(rating);
CREATE INDEX IF NOT EXISTS idx_assets_folder ON assets(folder_id);
CREATE INDEX IF NOT EXISTS idx_assets_name   ON assets(name);
CREATE INDEX IF NOT EXISTS idx_assets_hash   ON assets(content_hash);
-- 默认排序键：listAssets 的 sortCol 兜底就是 a.imported_at（见 assets.ts），
-- 没有它时计划是「SCAN a + USE TEMP B-TREE FOR ORDER BY」—— 每翻一页都重排整表。
-- 10 万条实测：64ms/次 → 0.29ms（220×；OFFSET 5000 也从 72ms → 0.32ms）。
--
-- ⚠️ 刻意不 +1 SCHEMA_VERSION（这条曾被写成「必须 +1」，读代码后推翻）：
--   · openDatabase() 对**任何**库都无条件 db.exec(SCHEMA)，且 DDL 全是 IF NOT EXISTS
--     → 老库下次打开自动长出这个索引，不需要迁移步骤；
--   · 版本号的含义是「这份库有没有我读不懂的**语义**」（§4.3），而索引既不改变语义、
--     老代码也完全能读能写 —— 为它 +1 会让 v0.1.21 及更早的版本对这份库直接抛
--     ERR_LIBRARY_TOO_NEW（用户换机器/回滚就等于打不开自己的库），代价全在用户身上、收益为零；
--   · 反过来说：只有「老代码会读错 / 写坏」的结构变更才配 +1 并进 migrate() 阶梯。
-- 建索引本身的成本：10 万条 25ms（一次性，发生在老库首次打开时；新库随建表一起建）。
CREATE INDEX IF NOT EXISTS idx_assets_imported_at ON assets(imported_at);
CREATE TABLE IF NOT EXISTS tags (
  id INTEGER PRIMARY KEY,
  name TEXT UNIQUE NOT NULL,
  color TEXT NOT NULL DEFAULT '#7FA8D9'
);

CREATE TABLE IF NOT EXISTS asset_tags (
  asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  tag_id   INTEGER NOT NULL REFERENCES tags(id)   ON DELETE CASCADE,
  PRIMARY KEY (asset_id, tag_id)
);
CREATE INDEX IF NOT EXISTS idx_asset_tags_tag ON asset_tags(tag_id);

-- AI 相似检测（imagededup CNN）特征缓存：按 content_hash 存，改名/复制共用、内容变即失效
CREATE TABLE IF NOT EXISTS asset_embeddings (
  content_hash TEXT NOT NULL,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vec BLOB,
  sig TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (content_hash, model)
);
`

export function openDatabase(stashFile: string): DB {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(stashFile) as DB
  /**
   * ⚠️ **全仓铁律：`BEGIN` 与对应的 `COMMIT` / `ROLLBACK` 之间禁止出现 `await`。**
   *
   * 为什么：`DatabaseSync` 是**同步** API 且只有一个连接、跑在主进程 —— 事务开着的时候把
   * 事件循环让出去，别的 IPC handler 就会在这中间跑：轻则读到「已 INSERT、未 COMMIT」的
   * 中间态（列表少几个条目、计数对不上），重则它自己也 `BEGIN`，撞成
   * `cannot start a transaction within a transaction`，一批数据静默作废。
   *
   * 这条以前只是 `importer.ts` 的内部约定，现在是**跨模块**的：批量导入每 20 个文件就会
   * 「先 `commitBatch()` 再 `await setImmediate()`」让位一次（见 `importer.ts` 主循环
   * `finally` 里的说明），所以**任何** handler 只要在事务内 `await`，就能和导入撞上。
   *
   * ⚠️ **别把 `importer.ts` 的 `importChain` 当成这条规矩的解药**：那个串行队列只管
   * 「导入 vs 导入」，对「导入 vs 别的 handler」完全管不到 —— 别的 handler 一样能在导入让位
   * 的间隙里跑起来。所以这条约定是**跨模块**的，不是某个模块的内部实现细节。
   *
   * 正确写法：要么整段事务同步跑完（`assets.ts` 的几处 BEGIN 都是这样），要么像导入那样
   * 「**先提交、再让位**」——顺序绝不能反。
   */
  db.exec('PRAGMA journal_mode = WAL')
  /**
   * 这里的外键声明其实**不是必需**的：`node:sqlite` 的 `DatabaseSync` 默认
   * `enableForeignKeyConstraints: true`（实测注释掉本行后 CASCADE 依然生效）。
   * 但显式写出来更保险 —— 一旦换回 `better-sqlite3` 或改了构造参数，
   * 外键会被静默关掉，删标签就会留下指向已删 tag_id 的孤儿关联
   * （侧栏计数为 0、素材详情却还挂着空标签）。`--smoke-tag` 里有孤儿断言盯着这件事。
   */
  db.exec('PRAGMA foreign_keys = ON')
  db.exec(SCHEMA)
  // 建表（IF NOT EXISTS）之后才读版本：无论新库老库，`meta` 表此刻一定已存在
  const stored = readSchemaVersion(db)
  // 太新的库：**拒绝打开**。用户装回旧版本打开一个被新版本升级过的库时，
  // 旧版代码不认识新 schema，继续读写只会以「莫名报错 / 静默读出错误语义」收场，
  // 远不如明确告诉用户「请升级软件」。（错误码经 main.ts 的 wrap() 转成 {ok:false,error}）
  // ⚠️ 必须在任何「自愈/迁移」之前判断：绝不擅自改动一个自己看不懂的库。
  if (stored > SCHEMA_VERSION) {
    // 抛之前先关掉这个连接，别把一个拒绝打开的库留成句柄泄漏（Windows 上还会锁文件）
    try {
      db.close()
    } catch {
      /* ignore */
    }
    throw new Error('ERR_LIBRARY_TOO_NEW')
  }
  // ① 增量列自愈（**无条件、每次打开都跑**）：`SCHEMA` 全是 CREATE TABLE IF NOT EXISTS，
  //    表已存在时新增列不会自动补上，所以每列都显式检测 + ADD COLUMN。
  //    刻意做成无条件而非「只在版本号偏小时跑」—— 它是幂等的、只有 4 次 PRAGMA、极便宜，
  //    却能兜住「列被外部工具损坏 / 老版本残留」这类版本号看不出来的状态
  //    （`--smoke-edit` 的 S7 就是「删掉 note 列再开库，必须自动补回」这条契约）。
  ensureAdditiveColumns(db)
  // 文件夹的图标/颜色：用户数据而非派生字段，单独补列（老库打开时幂等 ADD COLUMN）
  ensureFolderColumns(db)
  // 回收站时间列（用户数据，不属于派生字段注册表）
  ensureColumn(db, 'assets', 'deleted_at', 'INTEGER')
  ensureColumn(db, 'assets', 'trash_tags', 'TEXT')
  // 回收站索引：必须在 deleted_at 列补齐**之后**再建 —— 老库建表时没有这列，
  // 写进 SCHEMA 会让老库一打开就报 `no such column: deleted_at`。
  // 用**部分索引**（只收已删除行）：普通的 ON assets(deleted_at) 会让
  // `WHERE deleted_at IS NULL ORDER BY imported_at DESC` 被规划成
  // 「走 deleted_at 索引 + USE TEMP B-TREE FOR ORDER BY」，60k 行实测 0.38ms → 51ms，
  // 默认列表翻页的索引优化被整个吃掉。旧版建过的普通索引顺手 DROP（索引可随时重建）。
  db.exec('DROP INDEX IF EXISTS idx_assets_deleted_at')
  db.exec('CREATE INDEX IF NOT EXISTS idx_assets_trash ON assets(deleted_at) WHERE deleted_at IS NOT NULL')
  // ② 版本阶梯迁移（**只在版本号偏小时跑**）：留给 ADD COLUMN 表达不了的破坏性变更。
  //    成功后把版本号回写到当前值；stored === 当前 → 什么都不写（正常路径）。
  if (stored < SCHEMA_VERSION) {
    migrate(db, stored)
    writeSchemaVersion(db)
  }
  return db
}

/**
 * 读库里的 schema 版本号。
 *
 * ⚠️ **读不到 / 不是合法整数 → 一律当 `0`（最老的库）**，绝不能当「太新」：
 * 存量库都是 v0.1.x 建的，若哪天版本键缺失或被手改坏，把老库误判成「太新」会让
 * 用户彻底打不开自己的库 —— 那是灾难。宁可当最老、多跑一次幂等迁移。
 */
function readSchemaVersion(db: DB): number {
  const row = db.prepare(`SELECT value FROM meta WHERE key='${SCHEMA_VERSION_KEY}'`).get() as
    | { value: string }
    | undefined
  const raw = row?.value
  // 只认纯十进制整数；`parseInt('1abc')` 会得到 1，太宽松，直接正则挡掉
  if (raw != null && /^\d+$/.test(String(raw))) return Number(raw)
  return 0
}

/** 把当前版本号回写进 `meta`（TEXT 列，所以 `String()`）。 */
function writeSchemaVersion(db: DB): void {
  db.prepare(`INSERT OR REPLACE INTO meta(key,value) VALUES('${SCHEMA_VERSION_KEY}',?)`).run(
    String(SCHEMA_VERSION)
  )
}

/**
 * 增量列自愈：把「历史版本新增过的可空列」补齐（幂等、每次打开都跑）。
 * 与版本号无关 —— 见 openDatabase 里的说明：它兜的是版本号看不出来的列级损坏。
 */
function ensureAdditiveColumns(db: DB): void {
  // 列清单由**派生字段注册表**派生（审计 §2.17）：新增派生字段只需改 `derived.ts`，
  // 别再手写这一串（漏一处就是「缓存命中的素材永远补不上字段」那类 B2 复发型 bug）。
  for (const { col, decl } of derivedAdditiveColumns()) ensureColumn(db, 'assets', col, decl)
}

/**
 * `folders` 的图标/颜色列（可空，老版本软件读到也不认识、但无害）。
 *
 * 为什么不用 `ensureAdditiveColumns`：那个只覆盖 `assets` 的派生字段注册表，
 * 这两列是**用户自己设的**数据，不属于任何派生规则，漏在注册表外面才对。
 */
function ensureFolderColumns(db: DB): void {
  ensureColumn(db, 'folders', 'icon', 'TEXT')
  ensureColumn(db, 'folders', 'glyph_kind', 'TEXT')
  ensureColumn(db, 'folders', 'color', 'TEXT')
}

/**
 * 老库版本阶梯迁移。
 *
 * 形状约定（**未来加 v2 时一眼知道往哪写**）：
 *   每条迁移 = 一个版本号的增量步骤，条件一律写成 `if (from < N)`，
 *   从上到下按 N 递增排列，**新步骤追加在阶梯末尾**。
 *   `from` 是打开时读到的版本号（缺失/非法时按 0）。老库会依次跑过所有 `from < N` 的步骤，
 *   升到 `SCHEMA_VERSION`。
 *
 * ⚠️ **绝不修改已有步骤**：老库是按「从 from 逐级升上来」解释的，改动历史步骤会让
 * 已经升过级的库与刚开始升级的库产生分叉。要改行为就 +1 版本、加新步骤。
 *
 * v1 没有阶梯步骤：它相对 v0 的唯一变更就是「加 4 个可空列」，已由上面的
 * `ensureAdditiveColumns()`（无条件自愈）覆盖，这里不再重复。
 * **破坏性迁移（重建表 / 改列类型或语义 / 加 NOT NULL 无默认值列 / 删列）从 v2 起在这里追加**，
 * 同时把 SCHEMA_VERSION 改成对应的 N。
 */
function migrate(_db: DB, _from: number): void {
  // —— 未来加 v2：在**这里往下**追加，并同步把 SCHEMA_VERSION 改成 2 ——
  // if (_from < 2) { ... 例如重建表 / 加 NOT NULL 列 ... }
}

function tableColumns(db: DB, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((r) => r.name)
}

function ensureColumn(db: DB, table: string, column: string, decl: string): void {
  if (tableColumns(db, table).includes(column)) return
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`)
}
