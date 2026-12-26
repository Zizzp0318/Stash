/// <reference types="vite/client" />

// `.vue` 的模块声明在 `shims-vue.d.ts`（必须放在**非模块**的 .d.ts 里才生效，本文件含 export 是模块）。

// 与 electron/preload.ts 保持同构
export interface StashWinApi {
  minimize: () => void
  toggleMaximize: () => void
  close: () => void
  isMaximized: () => Promise<boolean>
}

export interface Unsub {
  (): void
}

export interface StashLibraryApi {
  create: (args: { name: string; parentDir: string }) => Promise<{ ok: boolean; data?: { path: string; name: string }; error?: string }>
  /** 只从最近库列表移除记录，**不删磁盘**。当前库会被关闭（回到欢迎页） */
  forget: (target: string) => Promise<{ ok: boolean; data?: { removed: boolean }; error?: string }>
  open: (target: string) => Promise<{ ok: boolean; data?: { path: string; name: string }; error?: string }>
  list: () => Promise<{ ok: boolean; data?: Array<{ path: string; name: string }>; error?: string }>
  close: () => Promise<{ ok: boolean; data?: null; error?: string }>
  getInfo: () => Promise<{ ok: boolean; data?: { path: string; name: string } | null; error?: string }>
  /** 库占用空间：素材（索引 size 之和）+ `.thumbs` 缓存实际占用（来自账本，O(1)） */
  usage: () => Promise<{
    ok: boolean
    data?: StashLibraryUsage
    error?: string
  }>
  /** 在资源管理器里打开库目录 */
  reveal: () => Promise<{ ok: boolean; data?: { opened: boolean; error: string | null }; error?: string }>
  /**
   * 外部（资源管理器）改动被 watcher 同步进索引后的广播（去抖合并）。
   * `added/changed/removed` 是这次外部批次实际改动索引的行数，界面据此自动刷新。
   * `partial`：`true` = 长拷贝**进行中**的中途 flush（只做轻量刷新）；
   *           `false` = 流静默后的**收尾** flush（额外 bumpThumbs + 弹一次提示）。
   */
  onExternal: (cb: (d: { added: number; changed: number; removed: number; partial: boolean }) => void) => Unsub
  /**
   * 缓存占用账本**重算完成**后的推送（账本缺失时的后台补齐）。
   * `thumbsPending` 为 true 表示还没算完（侧栏显示 `…`），false 才是最终值。
   */
  onUsage: (cb: (d: StashLibraryUsage) => void) => Unsub
}

/** 侧栏「占用」那一行（与主进程 `health.LibraryUsage` 同构） */
export interface StashLibraryUsage {
  assetsBytes: number
  thumbsBytes: number
  totalBytes: number
  /** 账本还没算出来：后台正在分块重算，界面显示 `…` */
  thumbsPending?: boolean
}

export interface StashFolderApi {
  mkdir: (relPath: string) => Promise<{ ok: boolean; data?: { id: number; path: string }; error?: string }>
  /** 在指定父文件夹下新建子文件夹（parentPath 为空 = 库根目录） */
  mkdirChild: (parentPath: string, name: string) => Promise<{ ok: boolean; data?: { id: number; path: string }; error?: string }>
  /** 重命名文件夹：物理目录与索引（folders 子树 + assets.rel_path）一起同步 */
  rename: (id: number, name: string) => Promise<{ ok: boolean; data?: { id: number; path: string; folders: number; assets: number }; error?: string }>
  /**
   * 移动整个文件夹（含子树）到 `targetParentId` 下；`null` = 库根。
   *
   * `renamed` 为真表示目标位置已有同名文件夹，已自动改成 `名字 (1)` —— 调用方要提示用户。
   */
  move: (id: number, targetParentId: number | null) => Promise<{ ok: boolean; data?: { id: number; path: string; name: string; renamed: boolean; folders: number; assets: number }; error?: string }>
  /** 删除整个文件夹：直接从磁盘删除，不可恢复（无回收站）。`pruned` = 连带失去全部素材的标签 */
  remove: (id: number) => Promise<{ ok: boolean; data?: { folders: number; assets: number; thumbsRemoved: number; pruned: StashPrunedTag[] }; error?: string }>
  list: () => Promise<{
    ok: boolean
    data?: Array<{
      id: number
      parent_id: number | null
      path: string
      name: string
      icon: string | null
      glyph_kind: string | null
      color: string | null
    }>
    error?: string
  }>
  /**
   * 设置文件夹外观：`glyphKind` = emoji | icon，`glyphValue` = emoji 字符或图标 key，
   * `colorId` = 语义色 ID（blue/indigo/…）。传 null 恢复默认。
   * 只改软件内的显示，磁盘目录不动。
   */
  setMeta: (
    id: number,
    patch: { glyphKind?: string | null; glyphValue?: string | null; colorId?: string | null }
  ) => Promise<{
    ok: boolean
    data?: { id: number; glyphKind: string | null; glyphValue: string | null; colorId: string | null }
    error?: string
  }>
}

export interface StashImportApi {
  files: (args: { paths: string[]; folderId?: number | null; mode?: 'copy' | 'move' }) => Promise<{ ok: boolean; data?: { importId: number }; error?: string }>
  /**
   * 导入整个文件夹（**保留目录层级**：磁盘上的子目录会在库里变成对应的子文件夹）。
   * 不支持的扩展名不会导入，但会计入结果的 `skipped`。
   */
  folder: (args: { rootPath: string; folderId: number | null; mode?: 'copy' | 'move' }) => Promise<{ ok: boolean; data?: { importId: number }; error?: string }>
  onProgress: (cb: (d: { importId: number; done: number; total: number }) => void) => Unsub
  onDone: (cb: (d: { importId: number; added: number; skipped: number; renamed: number; failed: Array<{ path: string; error: string; batch?: boolean; count?: number }>; dirsCreated?: number }) => void) => Unsub
}

export interface StashThumbApi {
  /**
   * 确保单个缩略图存在。`hash` = 主进程**本次实际使用**的 content_hash
   * （现场从 DB 读出的当前值；渲染层拼 `stash://` URL 必须用它，而不是自己素材行里的 hash）。
   * 生成失败 / 不支持的类型 / 文件缺失时 `url` 与 `hash` 都为 null。
   */
  ensure: (assetId: number, size: 'grid' | 'detail') => Promise<{ ok: boolean; data?: { url: string | null; generated: boolean; hash: string | null }; error?: string }>
  ensureBatch: (ids: number[], size: 'grid' | 'detail') => Promise<{ ok: boolean; data?: { queued: number }; error?: string }>
  backfill: (size: 'grid' | 'detail') => Promise<{ ok: boolean; data?: { queued: number }; error?: string }>
  onProgress: (cb: (d: { done: number; total: number }) => void) => Unsub
  onDone: (cb: (d: { done: number; total: number }) => void) => Unsub
  /**
   * 队列水位：`queued` = 还在排队等生成的张数。
   * 骨架副标题用它说「还剩 N 张」，让等待有解释（不参与收尾判定 —— 全量回填可能几分钟）。
   */
  pumpState: () => Promise<{ ok: boolean; data?: ThumbPumpState; error?: string }>
}

export interface ThumbPumpState {
  paused: boolean
  running: number
  queued: number
}

/**
 * 系统级探针。
 *
 * `ping` 是**空操作**的往返：不碰 DB / 不碰 FS，测的是主进程事件循环排不排队。
 * 骨架用它的往返延迟判断「现在点一下有没有反应」——
 * 回填、watcher 扫描、全表计数都跑在主进程，这些活一多，
 * RTT 就从个位数飙到几百毫秒，正好等于用户点击的体感。
 */
export interface StashSysApi {
  ping: () => Promise<number>
  /** 冒烟专用：注入 ping 延迟。生产主进程不注册该 channel，调用会 reject */
  testPingDelay: (ms: number) => Promise<number>
}

export interface StashAssetRow {
  id: number
  folder_id: number
  name: string
  rel_path: string
  type: 'image' | 'video' | 'audio' | 'text' | 'file'
  ext: string
  size: number
  width: number | null
  height: number | null
  duration_ms: number | null
  content_hash: string | null
  rating: number
  is_fav: number
  palette: string | null
  /** 提示词 / 备注（详情栏色板下方那块，双击编辑） */
  note: string | null
  /** 从图片里提取到的生成参数（JSON 字符串；null = 没有或还没扫） */
  gen_meta: string | null
  /** 已扫过的类别位标记：1=生成参数 2=AI 来源。0 = 还没扫 */
  gen_state: number | null
  /** AI 来源标识（comfyui / c2aa:openai / aigc-cn …），卡片角标用 */
  ai_source: string | null
  file_mtime: number
  imported_at: number
  missing: number
  /** 回收站删除时间（ms）；null/undefined = 正常素材 */
  deleted_at?: number | null
}

export interface StashAssetDetail extends StashAssetRow {
  tags: Array<{ id: number; name: string; color: string }>
}

export interface StashBulkFail {
  id: number
  name: string
  error: string
}

/**
 * 因「一个素材都不挂」而被自动删除的标签。
 * 标签归零就失去意义，服务层各删除路径收尾会清掉它，并把清单回传给 UI 做提示。
 */
export interface StashPrunedTag {
  id: number
  name: string
}

export interface StashAssetApi {
  list: (q?: {
    folderId?: number | null
    /**
     * 点文件夹时是否把子文件夹的素材一起取出来（递归）。
     * 侧栏一律传 `true`：数字口径、列表内容、「N / 共 M」分母三处必须一致。
     */
    folderDeep?: boolean
    tagId?: number | null
    /** null = 不限类型（与 folderId / tagId 同样用 null 表示「不筛选」） */
    type?: string | null
    rating?: number
    fav?: boolean
    keyword?: string
    /** 回收站视图：true = 只看已删除（回收站）里的素材 */
    trash?: boolean
    sort?: string
    order?: string
    offset?: number
    limit?: number
  }) => Promise<{ ok: boolean; data?: { total: number; items: StashAssetRow[] }; error?: string }>
  counts: () => Promise<{
    ok: boolean
    data?: { total: number; byFolder: Record<string, number>; byTag: Record<string, number>; trashed: number }
    error?: string
  }>
  get: (id: number) => Promise<{ ok: boolean; data?: StashAssetDetail; error?: string }>
  /**
   * 一批素材的标签分布（`tagId → 命中素材数`）。
   * 批量打标浮层用它渲染三态；**不要**退化成"每个 id 各发一次 get"（框选上千张会卡死主进程）。
   */
  tagCounts: (ids: number[]) => Promise<{ ok: boolean; data?: Record<number, number>; error?: string }>
  update: (id: number, patch: { rating?: number; isFav?: boolean; note?: string }) => Promise<{ ok: boolean; data?: null; error?: string }>
  /** 批量评分 / 喜欢 */
  bulkUpdate: (ids: number[], patch: { rating?: number; isFav?: boolean }) => Promise<{ ok: boolean; data?: { updated: number }; error?: string }>
  /** 批量移动到库内文件夹（物理文件 + 索引同步）；`renamed` = 因目标目录重名被自动改名的数量 */
  move: (ids: number[], folderId: number) => Promise<{
    ok: boolean
    data?: { moved: number; renamed: number; failed: StashBulkFail[] }
    error?: string
  }>
  /** 批量彻底删除：直接从磁盘删除，不可恢复（回收站里的「彻底删除」与「清空回收站」走这里） */
  remove: (ids: number[]) => Promise<{
    ok: boolean
    data?: { deleted: number; failed: StashBulkFail[]; pruned: StashPrunedTag[] }
    error?: string
  }>
  /** 批量移入回收站（软删除：文件搬进 `.trash/`，索引保留，可还原）。`pruned` = 标签被摘空后自动清除的清单 */
  trash: (ids: number[]) => Promise<{
    ok: boolean
    data?: { trashed: number; failed: StashBulkFail[]; pruned: StashPrunedTag[] }
    error?: string
  }>
  /** 从回收站还原到原文件夹（原名被占用会自动加序号） */
  restore: (ids: number[]) => Promise<{
    ok: boolean
    data?: { restored: number; failed: StashBulkFail[] }
    error?: string
  }>
  /** 清空回收站（彻底删除回收站内全部素材，不可恢复） */
  emptyTrash: () => Promise<{
    ok: boolean
    data?: { deleted: number; failed: StashBulkFail[]; pruned: StashPrunedTag[] }
    error?: string
  }>
  /** 重写素材的标签集合；摘空的标签会被自动删除，清单见 `pruned` */
  setTags: (id: number, tagIds: number[]) => Promise<{ ok: boolean; data?: { pruned: StashPrunedTag[] }; error?: string }>
  /**
   * 批量挂 / 摘标签（多选批量条用）。**增量语义**，与 `setTags` 的整体替换不同：
   * `attach` = 追加（`INSERT OR IGNORE`，绝不覆盖素材已有的其他标签）；
   * `detach` = 只摘掉指定标签。摘空的标签会被自动删除，清单见 `pruned`。
   */
  bulkTags: (ids: number[], tagIds: number[], mode: 'attach' | 'detach') => Promise<{
    ok: boolean
    data?: { attached: number; detached: number; pruned: StashPrunedTag[] }
    error?: string
  }>
  /** 重命名素材文件名（物理文件 + 索引同步；扩展名不可修改）。
   *  `name` 是最终生效的名字；`renamedFrom` 非空表示原名被占用、已自动改名 */
  rename: (id: number, name: string) => Promise<{
    ok: boolean
    data?: { id: number; name: string; rel_path: string; renamedFrom: string | null }
    error?: string
  }>
  /** 库内复制：在目标文件夹生成一份带评分/喜欢/备注/标签的副本（重名自动加 (n)） */
  copy: (ids: number[], folderId?: number | null) => Promise<{
    ok: boolean
    data?: { copied: number; renamed: number; failed: StashBulkFail[] }
    error?: string
  }>
  /**
   * 导出**副本**到用户选的目录（右键「导出到…」，支持框选批量）。
   * `data` 为 `null` = 用户在目录对话框里取消了 —— 不要弹任何提示。
   * 重名自动改成 `名字 (1).ext`，不覆盖目标目录里的已有文件。
   */
  exportTo: (ids: number[]) => Promise<{
    ok: boolean
    data?: { exported: number; renamed: number; failed: Array<{ name: string; error: string }>; dir: string } | null
    error?: string
  }>
  /** 导出进度（每处理一个文件发一次） */
  onExportProgress: (cb: (d: unknown) => void) => () => void
  /** 粘贴剪贴板里的文件：库内的生成副本，库外的走导入管线（进度复用 import 事件） */
  paste: (paths: string[], folderId?: number | null) => Promise<{
    ok: boolean
    data?: { copied: number; renamed: number; failed: StashBulkFail[]; importing: number }
    error?: string
  }>
  /**
   * 读文本素材内容。主进程负责编码兜底（UTF-8 严格解码失败退 GB18030）与大小上限，
   * `readOnly` 为真时 UI 只给预览、不给编辑。
   */
  text: (id: number) => Promise<{
    ok: boolean
    data?: {
      text: string
      encoding: string
      bytes: number
      mtime: number
      readOnly: boolean
      readOnlyReason: string | null
    }
    error?: string
  }>
  /**
   * 写文本素材（**写的是库内真文件**）。
   * `baseMtime` 与磁盘现状不符时抛 `ERR_MTIME_CONFLICT`（文件在软件外被改过），由 UI 决定是否覆盖。
   */
  writeText: (id: number, text: string, baseMtime?: number) => Promise<{
    ok: boolean
    data?: { bytes: number; mtime: number; hash: string; name: string }
    error?: string
  }>
}

/** 放大预览：策略查询 + 派生生成（进度走事件，IPC 不等长任务） */
export interface StashPreviewApi {
  /** 先问「这张该怎么给」：original 直出 / derived 需派生 / unsupported */
  info: (id: number) => Promise<{ ok: boolean; data?: StashPreviewInfo; error?: string }>
  /** 显式发起派生（长任务，立即返回 previewId，进度看下面两个订阅） */
  ensure: (id: number) => Promise<{ ok: boolean; data?: { previewId: number }; error?: string }>
  onProgress: (cb: (d: { previewId: number; assetId: number; ratio: number }) => void) => Unsub
  onDone: (cb: (d: { previewId: number; assetId: number; ok: boolean; derive?: string | null; error?: string }) => void) => Unsub
}

/**
 * 「这张素材该怎么给渲染层」的答复。
 * - `original`：原文件直出（Chromium 自己解得开）
 * - `derived`：得先产出派生文件（转码 / 高清大图），`ready` 为假时渲染层要发起 `preview.ensure`
 * - `unsupported`：本项目打不开，UI 显示 `reason`
 */
export interface StashPreviewInfo {
  id: number
  kind: 'image' | 'video' | 'audio' | 'text' | 'file'
  strategy: 'original' | 'derived' | 'unsupported'
  ready: boolean
  derive: 'image' | 'remux' | 'transcode' | 'audio' | null
  mime: string | null
  reason: string | null
  bytes: number
  editable: boolean
  width: number | null
  height: number | null
  durationMs: number | null
}

/** 交给系统处理（Chromium 真解不了的格式的兜底出口 / 在文件夹中显示） */
export interface StashShellApi {
  /** 用系统默认程序打开素材。`opened` 为假时 `error` 说明原因 */
  open: (id: number) => Promise<{ ok: boolean; data?: { opened: boolean; error?: string }; error?: string }>
  reveal: (id: number) => Promise<{ ok: boolean; data?: { revealed: boolean }; error?: string }>
  /**
   * 用系统默认浏览器打开外部链接。
   * 主进程有 URL 白名单（只放行本仓库的 GitHub 页面），越界时 `error` 为 `ERR_URL_NOT_ALLOWED`。
   */
  openExternal: (url: string) => Promise<{ ok: boolean; data?: { opened: boolean }; error?: string }>
}

/** 检查更新结果（只查版本号，不下载不安装） */
export interface StashUpdateCheck {
  /** 最新版本号，已去掉 `v` 前缀（`0.1.9`） */
  latest: string
  /** 发布下载页（点「去下载」打开它） */
  url: string
  /** 当前运行版本（= `app.getVersion()`） */
  current: string
  /** 由主进程逐段数字比较得出，渲染层不要自己再比一遍 */
  hasUpdate: boolean
}

export interface StashUpdateApi {
  /** 检查更新。失败（断网 / 超时 / 解析失败）走 `{ ok:false, error }`，不弹异常 */
  check: () => Promise<{ ok: boolean; data?: StashUpdateCheck; error?: string }>
}

/** 系统剪贴板里的「文件列表」（uri-list ↔ CF_HDROP，资源管理器可直接互粘） */
export interface StashClipboardApi {
  /** 把库内文件的绝对路径写进系统剪贴板 */
  writeFiles: (paths: string[]) => Promise<{ ok: boolean; data?: { count: number }; error?: string }>
  /** 读系统剪贴板里的文件列表；不是文件时返回空数组 */
  readFiles: () => Promise<{ ok: boolean; data?: string[]; error?: string }>
  writeText: (text: string) => Promise<{ ok: boolean; data?: { ok: true }; error?: string }>
}

export interface StashTagApi {
  list: () => Promise<{ ok: boolean; data?: Array<{ id: number; name: string; color: string }>; error?: string }>
  create: (args: { name: string; color?: string }) => Promise<{ ok: boolean; data?: { id: number; color: string }; error?: string }>
  /** 重命名标签本体（素材关联不受影响） */
  rename: (id: number, name: string) => Promise<{ ok: boolean; data?: { id: number; name: string }; error?: string }>
  /** 改标签颜色（只动配色，不动名字与素材关联）；颜色必须是 `#RRGGBB` */
  setColor: (id: number, color: string) => Promise<{ ok: boolean; data?: { id: number; color: string }; error?: string }>
  /** 彻底删除标签（不是从素材上摘掉），返回被解绑的素材数 */
  remove: (id: number) => Promise<{ ok: boolean; data?: { unlinked: number }; error?: string }>
}

export interface StashDialogApi {
  /**
   * 选目录。
   * 传 `'import'` = 导入文件夹：对话框从**上次导入的位置**开始，选完把本次位置记下来；
   * 不传（或 `'library'`）= 新建库 / 打开库：**不带**默认路径（选库与选导入目录是两件事）。
   */
  pickFolder: (purpose?: 'import' | 'library') => Promise<string | null>
  pickFiles: () => Promise<string[]>
}

/** 卡片下方常驻显示的字段开关（typeBadge = 缩略图右上角的类型角标） */
export interface StashCardFields {
  name: boolean
  dims: boolean
  size: boolean
  time: boolean
  typeBadge: boolean
  /** 缩略图左下角的「AI 生成」角标 */
  aiBadge: boolean
}

/** 缩略图管线偏好 */
export interface StashThumbSettings {
  concurrency: number
  quality: number
}

/** 预览与播放偏好 */
export interface StashPreviewSettings {
  idleHideMs: number
  maxImagePx: number
  textMaxBytes: number
  volume: number
  autoPlay: boolean
}

/** 导入偏好 */
export interface StashImportSettings {
  /** move 会把原文件从原位置搬走（源目录里就没有了） */
  mode: 'copy' | 'move'
  dedupe: boolean
  palette: boolean
  /** 提取 AI 生成参数（提示词/模型/采样器/种子） */
  extractMeta: boolean
  /** 识别 AI 来源标识（C2PA / 国内 AIGC 标识 / EXIF·XMP） */
  detectAi: boolean
}

/** 生成参数（services/genmeta.ts 的解析结果，存在 assets.gen_meta） */
export interface StashGenMeta {
  generator: string
  prompt: string
  negativePrompt: string
  model: string
  sampler: string
  scheduler: string
  steps: number | null
  cfg: number | null
  seed: string | null
  width: number | null
  height: number | null
  loras: string[]
  hasWorkflow: boolean
  rawKeys: string[]
}

/** 按需压缩偏好 */
export interface StashCompressSettings {
  format: 'jpeg' | 'webp'
  quality: number
  /** 长边上限；0 = 不限制 */
  maxEdge: number
  /** 也重新压缩已经是 JPG 的图（二次有损编码） */
  alsoJpeg: boolean
}

/**
 * 主题模式。
 * `dark` = 深黑（默认，也是老用户的既有观感）；`light` = 暖灰白；
 * `system` = 跟随系统的 `prefers-color-scheme`（三态里只有它会随 Windows 设置变）。
 */
export type StashTheme = 'dark' | 'light' | 'system'

/** 全局偏好（存在 userData/config.json，跨库一份） */
export interface StashSettings {
  defaultView: 'masonry' | 'list'
  viewZoom: number
  cardFields: StashCardFields
  detailCollapsed: boolean
  /** 点关闭按钮（×）时隐藏到系统托盘而不是退出；false = 直接关闭。默认 true */
  closeToTray: boolean
  /**
   * 左侧栏宽度（px）—— 用户拖分隔条改的就是它。
   * 这是**用户意图宽度**：窗口太窄时实际渲染宽度会被 `maxForWindow()` 收窄，
   * 但存下来的仍是用户拖出来的那个值（窗口放大回来自动恢复）。
   * 合法区间见 `stores/settings.ts` 的 `SIDEBAR_W_MIN/MAX/DEFAULT`。
   */
  sidebarWidth: number
  /**
   * 主题。默认 `dark` —— 升级后的默认观感与改造前完全一致（不会有人被动「变白」）。
   * `system` 在渲染层由 `stores/settings.ts` 的 `effectiveTheme` 解析成 dark/light 再落到 `<html data-theme>`。
   */
  theme: StashTheme
  thumbs: StashThumbSettings
  preview: StashPreviewSettings
  importing: StashImportSettings
  compress: StashCompressSettings
}

/** 深可选补丁：Partial<StashSettings> 只让顶层可选，嵌套对象得单独放开 */
export type StashSettingsPatch = Partial<
  Omit<StashSettings, 'cardFields' | 'thumbs' | 'preview' | 'importing' | 'compress'>
> & {
  cardFields?: Partial<StashCardFields>
  thumbs?: Partial<StashThumbSettings>
  preview?: Partial<StashPreviewSettings>
  importing?: Partial<StashImportSettings>
  compress?: Partial<StashCompressSettings>
}

export interface StashSettingsChoices {
  quality: number[]
  concurrency: { min: number; max: number }
  idleHideMs: number[]
  maxImagePx: number[]
  textMaxMb: number[]
  compressQuality: number[]
  compressMaxEdge: number[]
}

export interface StashSettingsApi {
  get: () => Promise<{ ok: boolean; data?: StashSettings; error?: string }>
  choices: () => Promise<{ ok: boolean; data?: StashSettingsChoices; error?: string }>
  /** 只覆盖传进来的字段 */
  patch: (patch: StashSettingsPatch) => Promise<{ ok: boolean; data?: StashSettings; error?: string }>
  onChanged: (cb: (s: StashSettings) => void) => Unsub
}

export interface StashAppInfo {
  version: string
  electron: string
  chrome: string
  node: string
  userData: string
  /** 便携模式：数据目录在「程序目录旁的 data\」里（由 portable.txt 或 --portable 触发） */
  portable: boolean
}

export interface StashCacheBucket {
  files: number
  bytes: number
}

export interface StashCacheStats {
  dir: string
  total: StashCacheBucket
  thumbs: StashCacheBucket
  derived: StashCacheBucket
  other: StashCacheBucket
}

export interface StashLibraryStats {
  name: string
  path: string
  assets: number
  missingFlagged: number
  bytes: number
}

export interface StashScanResult {
  checked: number
  missing: number
  samples: string[]
  flagFixed: number
}

export interface StashCleanMissingResult {
  removed: number
  freed: number
  pruned: Array<{ id: number; name: string }>
}

export interface StashCompressItem {
  id: number
  name: string
  status: 'done' | 'skipped' | 'failed'
  reason: string
  before: number
  after: number
  newName?: string
}

export interface StashCompressSummary {
  total: number
  done: number
  skipped: number
  failed: number
  beforeBytes: number
  afterBytes: number
  savedBytes: number
  items: StashCompressItem[]
}

export interface StashCompressApi {
  /** 把选中的图转码并**原地替换**（原文件会被删除，不可恢复） */
  run: (
    ids: number[],
    opts: Partial<StashCompressSettings>
  ) => Promise<{ ok: boolean; data?: StashCompressSummary; error?: string }>
  onProgress: (cb: (d: { done: number; total: number; name: string; status: string; savedBytes: number }) => void) => Unsub
  onDone: (cb: (d: { summary: StashCompressSummary }) => void) => Unsub
}

export interface StashMetaApi {
  /** 把「该扫但还没扫」的图片入队（开库与导入后都会自动跑） */
  backfill: () => Promise<{ ok: boolean; data?: { queued: number }; error?: string }>
  /** 清掉「已扫过」状态位后全库重扫（解析器升级后用，用户显式触发） */
  rescan: () => Promise<{ ok: boolean; data?: { queued: number }; error?: string }>
  /** 来源标识 id → 中文名（卡片角标的悬停说明用） */
  labels: () => Promise<{ ok: boolean; data?: Record<string, string>; error?: string }>
  onDone: (cb: (d: unknown) => void) => Unsub
}

export interface StashHealthApi {
  stats: () => Promise<{ ok: boolean; data?: StashLibraryStats; error?: string }>
  /** 逐个核对磁盘（慢，用户显式点才跑） */
  scan: () => Promise<{ ok: boolean; data?: StashScanResult; error?: string }>
  /** 清理失效索引行（只动索引与缓存，不碰磁盘上的用户文件） */
  clean: () => Promise<{ ok: boolean; data?: StashCleanMissingResult; error?: string }>
}

export interface StashCacheApi {
  stats: () => Promise<{ ok: boolean; data?: StashCacheStats; error?: string }>
  /** kind=thumbs 只清缩略图（可秒级重建）；derived 清派生预览（下次打开要重新转码） */
  clear: (kind: 'thumbs' | 'derived' | 'all') => Promise<{ ok: boolean; data?: { removed: number; freed: number }; error?: string }>
  reveal: () => Promise<{ ok: boolean; data?: { opened: boolean; error: string | null }; error?: string }>
}

export interface StashAppApi {
  info: () => Promise<{ ok: boolean; data?: StashAppInfo; error?: string }>
  openUserData: () => Promise<{ ok: boolean; data?: { opened: boolean; error: string | null }; error?: string }>
}

export interface StashSimilarItem {
  id: number
  name: string
  /** 展示用文件夹路径（`修图 / 成片`） */
  folder: string
  w: number | null
  h: number | null
  /** 字节 */
  size: number
  /** 扩展名大写 */
  fmt: string
  /** 导入时间（ms） */
  date: number
  /** 缩略图 content_hash；不合法时为 null */
  hash: string | null
}

export interface StashSimilarGroup {
  id: string
  kind: 'exact' | 'near'
  /** 相似度百分比（字节相同恒 100；CNN 模式 = 组内最远一对的余弦相似度 ×100） */
  sim: number
  /** 组内两两 pHash / dHash 汉明距离的最大值（CNN 模式恒 0） */
  pd: number
  dd: number
  /** CNN 模式：组内最远一对的余弦相似度（0.9~1） */
  cos?: number
  /** 结构模式：组内最差一对的结构差异百分比 */
  structDiff?: number
  /** ≥2 张；推荐保留的排最前 */
  members: StashSimilarItem[]
  /** 推荐保留的 member id */
  recommended: number
  /** 删掉其余成员可释放的字节数 */
  reclaim: number
}

export type StashSimilarMode = 'hash' | 'cnn' | 'struct'

export interface StashSimilarScanResult {
  groups: StashSimilarGroup[]
  /** 参与比对的图片数 */
  scanned: number
  /** 还没算指纹/特征、本次未参与比对的图片数 */
  pending: number
  /** 成员过多被忽略的簇数 */
  oversized: number
  tookMs: number
  /** 本次检测方式 */
  mode: StashSimilarMode
  thresholds: { p: number; d: number; cosine?: number; structDiff?: number }
}

export interface StashSimilarProgress {
  /** 当前阶段已处理数 */
  done: number
  /** 当前阶段总数（0 = 不需要算） */
  total: number
  phase: 'fingerprint' | 'cnn' | 'group' | 'done'
}

export interface StashSimilarWorkerStatus {
  installed: boolean
  version: string | null
  model: string
  customDir: boolean
}

export interface StashSimilarWorkerProgress {
  phase: 'download' | 'verify' | 'extract' | 'done' | 'error'
  received?: number
  total?: number
  percent?: number
  error?: string
}

export interface StashSimilarApi {
  /**
   * 独立检测重复 / 相似图片：先补算范围内缺失的感知指纹（CNN 模式再补 AI 特征），再分组。
   * `opts.folderId`：null/省略 = 全库（所有素材）；数字 = 该文件夹及子文件夹。
   * `opts.mode`：hash（默认，感知指纹）| struct（AntiDupl 风格灰度 MSE/SSIM）| cnn（需组件）。
   * `opts.colorVeto`：CNN 模式下是否用颜色签名否决配色差过大的候选（默认 true）。
   * `opts.structDiff`：结构模式的差异百分比阈值（默认 3）。
   */
  scan: (opts?: {
    folderId?: number | null
    mode?: StashSimilarMode
    colorVeto?: boolean
    structDiff?: number
  }) => Promise<{ ok: boolean; data?: StashSimilarScanResult; error?: string }>
  /** 检测进度（补指纹 / 算特征阶段 done/total） */
  onProgress: (cb: (d: StashSimilarProgress) => void) => () => void
  /** AI 检测组件状态 */
  workerStatus: () => Promise<{ ok: boolean; data?: StashSimilarWorkerStatus; error?: string }>
  /** 下载并安装 AI 检测组件 */
  installWorker: () => Promise<{ ok: boolean; data?: StashSimilarWorkerStatus | null; error?: string }>
  /** 从本地 zip 安装 AI 检测组件 */
  installWorkerFromFile: () => Promise<{ ok: boolean; data?: StashSimilarWorkerStatus | null; error?: string }>
  onWorkerProgress: (cb: (d: StashSimilarWorkerProgress) => void) => () => void
}

export interface StashApi {
  /** 冒烟环境标记（--smoke-* 启动时为 true）。生产恒 false */
  isSmoke: boolean
  win: StashWinApi
  library: StashLibraryApi
  folder: StashFolderApi
  import: StashImportApi
  thumb: StashThumbApi
  sys: StashSysApi
  asset: StashAssetApi
  similar: StashSimilarApi
  preview: StashPreviewApi
  shell: StashShellApi
  /** 检查更新（关于页的旋转小按钮） */
  update: StashUpdateApi
  clipboard: StashClipboardApi
  /** 拖拽进来的 File → 磁盘绝对路径（Electron 32+ 必须用 webUtils） */
  pathForFile: (file: File) => string
  tag: StashTagApi
  dialog: StashDialogApi
  settings: StashSettingsApi
  cache: StashCacheApi
  health: StashHealthApi
  meta: StashMetaApi
  compress: StashCompressApi
  app: StashAppApi
}

/**
 * 虚拟滚动的只读快照（`GalleryGrid` 挂到 `window.__vsDebug` 上，供 `--smoke-vscroll` 读）。
 *
 * 为什么要有它：窗口化之后「DOM 节点数 ≠ 数据条数」，靠 `querySelectorAll('.masonry-card').length`
 * 既慢又会随滚动变化。这套快照让 M1/M6/M8 直接读布局真相，不依赖 DOM 细节。
 * 生产构建保留（纯函数、无副作用）。
 */
export interface StashVsDebug {
  /** 已加载条目数（= `assets.items.length`） */
  n: number
  /** 查询命中的**总条数**（= `assets.total`，数据基数；DOM 不是它） */
  dataTotal: number
  /** 内容总高（布局算出的精确值） */
  total: number
  /** 窗口区间 `[start, end)` 与渲染节点数 */
  start: number
  end: number
  rendered: number
  /** 视口在内容坐标系里的上下沿与滚动量 */
  vpTop: number
  vpBottom: number
  scrollTop: number
  clientHeight: number
  /** 布局参数（列数变化必然导致重排，M6 要断言它真的变了） */
  cols: number
  cardW: number
  /** 当前锚点（视口内第一条的素材 id）与其视口内偏移 */
  anchorId: number | null
  anchorOffset: number
  /** 自检：`tops` / `maxBottoms` 是否非递减 */
  monotonic: boolean
  /** 自检：`|total - max(y_i + h_i)|`（瀑布视图，误差必须为 0） */
  maxDiff: number
  /** 自检：与视口相交却落在窗口区间之外的条目数（必须为 0） */
  coverMiss: number
  /** 当前视图 */
  view: 'masonry' | 'list'
  /** 选中素材 id（数据态：已提交选中 ∪ 当前框选实时命中 bandHits；不读 DOM 的 `.selected` 节点） */
  selIds: number[]
}

/** M2 帧率采样的缓冲区（页面内 rAF 写入，主进程读取后算 p95 / mean / max） */
export interface StashVsProbe {
  d: number[]
  done: boolean
}

declare global {
  interface Window {
    stash: StashApi
    /** 虚拟滚动快照（组件挂载时设置、卸载时删除；不在网格页时是 `undefined`） */
    __vsDebug?: () => StashVsDebug | null
    /** 帧率采样探针（仅 `--smoke-vscroll` 用） */
    __vsProbe?: StashVsProbe
    /**
     * **仅供冒烟**：把下一次列表查询延后 ms 毫秒再发出（`stores/assets.ts` 设置）。
     *
     * 用途是确定性复现「旧请求后到、覆盖新筛选结果」这个交错 —— 现实里两个请求的先后
     * 由 IPC 与磁盘速度决定，从外部无法稳定构造。生产路径从不调用；未调用时行为不变。
     */
    __delayNextList?: (ms: number) => void
  }
}
