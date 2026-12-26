import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { IpcRendererEvent } from 'electron'

function subscribe(channel: string, cb: (data: unknown) => void): () => void {
  const handler = (_e: IpcRendererEvent, data: unknown) => cb(data)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

contextBridge.exposeInMainWorld('stash', {
  /** 冒烟环境（主进程用 --smoke-* 启动时注入）：渲染层据此关掉固定开场窗口的等待 */
  isSmoke: process.argv.includes('--stash-smoke'),
  win: {
    minimize: () => ipcRenderer.send('win:minimize'),
    toggleMaximize: () => ipcRenderer.send('win:toggle-maximize'),
    close: () => ipcRenderer.send('win:close'),
    isMaximized: () => ipcRenderer.invoke('win:is-maximized')
  },
  library: {
    create: (args: { name: string; parentDir: string }) => ipcRenderer.invoke('library:create', args),
    /** 从软件的最近库列表移除（只删记录，库目录与素材不动） */
    forget: (target: string) => ipcRenderer.invoke('library:forget', target),
    open: (target: string) => ipcRenderer.invoke('library:open', target),
    list: () => ipcRenderer.invoke('library:list'),
    close: () => ipcRenderer.invoke('library:close'),
    getInfo: () => ipcRenderer.invoke('library:info'),
    /** 库占用空间：素材 + 缩略图缓存（侧栏那一行用） */
    usage: () => ipcRenderer.invoke('library:usage'),
    /** 在资源管理器里打开库目录 */
    reveal: () => ipcRenderer.invoke('library:reveal'),
    /**
     * 外部（资源管理器）改动被 watcher 同步进索引后的广播（去抖合并）。
     * 渲染层据此自动刷新，不必再重开库。
     * `partial`：`true` = 长拷贝**进行中**的中途 flush（只做轻量刷新）；
     *           `false` = 流静默后的**收尾** flush（额外 bumpThumbs + 弹一次提示）。
     */
    onExternal: (cb: (d: { added: number; changed: number; removed: number; partial: boolean }) => void) =>
      subscribe('library:external', cb as (data: unknown) => void),
    /**
     * 缓存占用账本**算完之后**的推送（`meta.thumbs_bytes` 缺失时由主进程后台重算）。
     *
     * 为什么需要它：`library:usage` 现在是 O(1) 的（只读账本），账本没算出来时先回
     * `{thumbsPending:true}`，侧栏显示 `…`；重算完成（2 万条约 1 秒，分块跑、不卡界面）
     * 后主进程推这事件，侧栏把数字补上。没有这个事件，用户就得等下一次 counts 变动才看到数值。
     */
    onUsage: (cb: (d: { assetsBytes: number; thumbsBytes: number; totalBytes: number; thumbsPending?: boolean }) => void) =>
      subscribe('library:usage', cb as (data: unknown) => void)
  },
  folder: {
    mkdir: (relPath: string) => ipcRenderer.invoke('folder:mkdir', relPath),
    /** 在指定父文件夹下新建子文件夹（parentPath 为空 = 库根目录） */
    mkdirChild: (parentPath: string, name: string) => ipcRenderer.invoke('folder:mkdir-child', { parentPath, name }),
    /** 重命名：物理目录 + folders 子树 path + assets.rel_path 一并同步 */
    rename: (id: number, name: string) => ipcRenderer.invoke('folder:rename', { id, name }),
    /** 移动整个文件夹（含子树）到另一个文件夹下；`targetParentId === null` = 移到库根 */
    move: (id: number, targetParentId: number | null) =>
      ipcRenderer.invoke('folder:move', { id, targetParentId }),
    /** 删除整个文件夹：物理删除，不可恢复（无回收站） */
    remove: (id: number) => ipcRenderer.invoke('folder:delete', id),
    list: () => ipcRenderer.invoke('folder:list'),
    /** 设置外观（glyph + 颜色 ID）；只改软件内显示，不动磁盘目录；null = 恢复默认 */
    setMeta: (
      id: number,
      patch: { glyphKind?: string | null; glyphValue?: string | null; colorId?: string | null }
    ) => ipcRenderer.invoke('folder:set-meta', { id, patch })
  },
  import: {
    /**
     * ⚠️ **返回只表示「已受理」，不代表导入完成。**
     *
     * 两个 invoke（`files` / `folder`）都立刻返回 `{ importId }`（实测 1000 个文件约 60ms、
     * 20000 个约 99ms），真正的导入在主进程的串行队列里继续跑。改前它们是把整批同步跑完
     * 才返回的（1000 个文件 4041ms）——**那正是「点导入、软件卡死几十秒」的成因，别改回去**。
     *
     * 所以：
     * - 进度看 `onProgress`，**完成（含失败汇总）一律以 `onDone` / `import:done` 为准**；
     * - **不要** `await` 之后直接读库 / 读磁盘做判断（改前这么写是成立的，现在不成立）；
     * - 并发发起的多次导入会被主进程**串行排队**执行，互不交错（不是并行），
     *   后一次的 `import:progress` 一定在前一次的 `import:done` 之后才出现。
     */
    files: (args: { paths: string[]; folderId?: number | null; mode?: 'copy' | 'move' }) =>
      ipcRenderer.invoke('import:files', args),
    /**
     * 导入整个文件夹（保留目录层级）。
     * 不传 `mode` 时同样跟着「导入方式」设置走 —— 两条导入入口不能各读一处配置。
     */
    folder: (args: { rootPath: string; folderId: number | null; mode?: 'copy' | 'move' }) =>
      ipcRenderer.invoke('import:folder', args),
    onProgress: (cb: (d: unknown) => void) => subscribe('import:progress', cb),
    onDone: (cb: (d: unknown) => void) => subscribe('import:done', cb)
  },
  thumb: {
    ensure: (assetId: number, size: 'grid' | 'detail') => ipcRenderer.invoke('thumb:ensure', { assetId, size }),
    ensureBatch: (ids: number[], size: 'grid' | 'detail') => ipcRenderer.invoke('thumb:ensure-batch', { ids, size }),
    backfill: (size: 'grid' | 'detail') => ipcRenderer.invoke('thumb:backfill', { size }),
    onProgress: (cb: (d: unknown) => void) => subscribe('thumb:progress', cb),
    onDone: (cb: (d: unknown) => void) => subscribe('thumb:done', cb),
    /** 队列水位（骨架副标题用）：还剩多少张在排队 */
    pumpState: () => ipcRenderer.invoke('thumb:pump')
  },
  /**
   * 系统探针：`ping` 是空操作往返，骨架用它的延迟判断「主进程现在卡不卡」。
   * `testPingDelay` 只在冒烟模式有效（主进程仅在 --smoke-* 时注册该 channel）。
   */
  sys: {
    ping: () => ipcRenderer.invoke('sys:ping'),
    testPingDelay: (ms: number) => ipcRenderer.invoke('sys:__test-ping-delay', ms)
  },
  asset: {
    list: (q?: unknown) => ipcRenderer.invoke('asset:list', q),
    counts: () => ipcRenderer.invoke('asset:counts'),
    get: (id: number) => ipcRenderer.invoke('asset:get', id),
    update: (id: number, patch: unknown) => ipcRenderer.invoke('asset:update', { id, patch }),
    bulkUpdate: (ids: number[], patch: unknown) => ipcRenderer.invoke('asset:bulk-update', { ids, patch }),
    move: (ids: number[], folderId: number) => ipcRenderer.invoke('asset:move', { ids, folderId }),
    remove: (ids: number[]) => ipcRenderer.invoke('asset:delete', { ids }),
    /** 批量移入回收站（软删除，可还原；物理文件搬到库内 `.trash/`） */
    trash: (ids: number[]) => ipcRenderer.invoke('asset:trash', { ids }),
    /** 从回收站还原到原文件夹（原名被占自动加序号） */
    restore: (ids: number[]) => ipcRenderer.invoke('asset:restore', { ids }),
    /** 清空回收站（彻底删除回收站里的全部素材，不可恢复） */
    emptyTrash: () => ipcRenderer.invoke('asset:empty-trash'),
    /** 重命名文件名（物理文件 + name/rel_path 同步；扩展名不可改） */
    rename: (id: number, name: string) => ipcRenderer.invoke('asset:rename', { id, name }),
    /** 库内复制：在目标文件夹生成一份带评分/喜欢/备注/标签的副本 */
    copy: (ids: number[], folderId?: number | null) => ipcRenderer.invoke('asset:copy', { ids, folderId }),
    /** 导出副本到用户选的目录（右键「导出到…」）。取消目录选择时 data 为 null */
    exportTo: (ids: number[]) => ipcRenderer.invoke('asset:export', { ids }),
    onExportProgress: (cb: (d: unknown) => void) => subscribe('export:progress', cb),
    /** 粘贴剪贴板里的文件：库内的生成副本，库外的走导入管线 */
    paste: (paths: string[], folderId?: number | null) => ipcRenderer.invoke('asset:paste', { paths, folderId }),
    setTags: (id: number, tagIds: number[]) => ipcRenderer.invoke('asset:setTags', { id, tagIds }),
    /** 一批素材的标签分布（tagId → 命中数）：批量打标浮层的三态，一条 SQL 算完 */
    tagCounts: (ids: number[]) => ipcRenderer.invoke('asset:tag-counts', ids),
    /**
     * 批量挂 / 摘标签（多选批量条用）。
     * **追加语义**：attach 只往素材上加，不覆盖已有的其他标签；detach 只摘指定标签。
     * 与上面 setTags（单素材整体替换）是两套语义，别混。
     */
    bulkTags: (ids: number[], tagIds: number[], mode: 'attach' | 'detach') =>
      ipcRenderer.invoke('asset:bulk-tags', { ids, tagIds, mode }),
    /** 读文本素材内容（主进程负责编码兜底与大小上限，回传 encoding / readOnly） */
    text: (id: number) => ipcRenderer.invoke('asset:text', { id }),
    /**
     * 写文本素材（**写的是库里的真文件**）。
     * `baseMtime` 是读的时候拿到的 mtime：主进程会拿它比对磁盘现状，
     * 不一致说明文件在软件外被改过，会抛 ERR_MTIME_CONFLICT 让 UI 去问用户，而不是静默覆盖。
     */
    writeText: (id: number, text: string, baseMtime?: number) =>
      ipcRenderer.invoke('asset:writeText', { id, text, baseMtime })
  },
  /** 放大预览：策略查询 + 派生（转码 / 高清大图）生成，进度与结果走事件 */
  preview: {
    /** 先问「这张该怎么给」：original 直出 / derived 需派生 / unsupported */
    info: (id: number) => ipcRenderer.invoke('preview:info', { id }),
    /** 显式发起派生。长任务，立即返回 previewId，进度看下面两个订阅 */
    ensure: (id: number) => ipcRenderer.invoke('preview:ensure', { id }),
    onProgress: (cb: (d: unknown) => void) => subscribe('preview:progress', cb),
    onDone: (cb: (d: unknown) => void) => subscribe('preview:done', cb)
  },
  /** 交给系统处理（Chromium 真解不了的格式的兜底出口 / 在文件夹中显示） */
  shell: {
    open: (id: number) => ipcRenderer.invoke('shell:open', { id }),
    reveal: (id: number) => ipcRenderer.invoke('shell:reveal', { id }),
    /**
     * 用系统默认浏览器打开外部链接（关于页的 GitHub 图标 / 「去下载」）。
     * ⚠️ 主进程会做 URL 白名单，非本仓库的 GitHub 地址一律回 `ERR_URL_NOT_ALLOWED` ——
     * 这里不做校验是刻意的：校验只能有一个地方，写在渲染层等于没写。
     */
    openExternal: (url: string) => ipcRenderer.invoke('shell:open-external', url)
  },
  /** 检查更新：只查最新版本号，不下载、不安装、不自动更新 */
  update: {
    /** 失败不是异常，而是 `{ ok:false, error }`（断网 / 超时都是常态） */
    check: () => ipcRenderer.invoke('update:check')
  },
  /** 系统剪贴板里的「文件列表」（uri-list ↔ CF_HDROP，资源管理器可直接互粘） */
  clipboard: {
    writeFiles: (paths: string[]) => ipcRenderer.invoke('clipboard:write-files', paths),
    /** 剪贴板里不是文件时返回空数组 */
    readFiles: () => ipcRenderer.invoke('clipboard:read-files'),
    writeText: (text: string) => ipcRenderer.invoke('clipboard:write-text', text)
  },
  /**
   * 拖拽进来的 File 对象 → 磁盘绝对路径。
   * Electron 32 起已移除 `File.path`，必须走 `webUtils.getPathForFile`，
   * 且要在 drop 事件里**同步**调用（事件结束后 File 就失效了）。
   *
   * 同时用 `sendSync` 把路径登记进主进程白名单（安全 F-02 的 import:files 路径校验）：
   * 同步往返保证紧随其后的 `import.files(...)` 一定已经拿到白名单条目（异步 send 有乱序风险）。
   */
  pathForFile: (file: File) => {
    const p = webUtils.getPathForFile(file)
    if (p) {
      try {
        ipcRenderer.sendSync('path:register', p)
      } catch {
        /* 主进程未就绪/通道异常：退回返回路径本身，由后续 IPC 的 ERR_FORBIDDEN 兜底 */
      }
    }
    return p
  },
  tag: {
    list: () => ipcRenderer.invoke('tag:list'),
    create: (args: { name: string; color?: string }) => ipcRenderer.invoke('tag:create', args),
    rename: (id: number, name: string) => ipcRenderer.invoke('tag:rename', { id, name }),
    /** 改标签颜色（只动配色，不动名字与素材关联） */
    setColor: (id: number, color: string) => ipcRenderer.invoke('tag:set-color', { id, color }),
    remove: (id: number) => ipcRenderer.invoke('tag:delete', { id })
  },
  dialog: {
    /** 选目录。传 `'import'` = 导入文件夹（从上次导入位置开始，并记住本次选择）；其余（选库）不带默认路径 */
    pickFolder: (purpose?: 'import' | 'library') => ipcRenderer.invoke('dialog:pick-folder', purpose),
    pickFiles: () => ipcRenderer.invoke('dialog:pick-files')
  },
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    /** 可选值（质量档位、并发范围）—— 由主进程给，避免 UI 与校验各抄一份 */
    choices: () => ipcRenderer.invoke('settings:choices'),
    patch: (patch: unknown) => ipcRenderer.invoke('settings:patch', patch),
    /** 偏好被（别的窗口/主进程）改动时通知过来 */
    onChanged: (cb: (s: unknown) => void) => subscribe('settings:changed', cb)
  },
  cache: {
    stats: () => ipcRenderer.invoke('cache:stats'),
    clear: (kind: 'thumbs' | 'derived' | 'all') => ipcRenderer.invoke('cache:clear', { kind }),
    reveal: () => ipcRenderer.invoke('cache:reveal')
  },
  /** 按需压缩（把选中的图转成 JPG/WebP 并原地替换，不可逆） */
  compress: {
    run: (ids: number[], opts: unknown) => ipcRenderer.invoke('compress:run', { ids, opts }),
    onProgress: (cb: (d: unknown) => void) => subscribe('compress:progress', cb),
    onDone: (cb: (d: unknown) => void) => subscribe('compress:done', cb)
  },
  /** AI 生成参数的提取结果（提示词/模型/采样器等与 AI 来源标识） */
  meta: {
    backfill: () => ipcRenderer.invoke('meta:backfill'),
    /** 清掉「已扫过」状态位后全库重扫：解析器升级后让存量素材也能提出来 */
    rescan: () => ipcRenderer.invoke('meta:rescan'),
    /** 来源标识 id → 中文名（由主进程统一下发） */
    labels: () => ipcRenderer.invoke('meta:labels'),
    onDone: (cb: (d: unknown) => void) => subscribe('meta:done', cb)
  },
  /** 库体检：失效素材（索引还在、文件没了）的统计 / 核对 / 清理 */
  health: {
    stats: () => ipcRenderer.invoke('health:stats'),
    scan: () => ipcRenderer.invoke('health:scan'),
    clean: () => ipcRenderer.invoke('health:clean')
  },
  /**
   * 重复 / 相似图片检测（独立任务：按范围补算感知指纹后分组；删除复用 asset.trash，走回收站）。
   * `opts.folderId`：null/省略 = 全库；数字 = 该文件夹及其子文件夹。
   */
  similar: {
    scan: (opts?: {
      folderId?: number | null
      mode?: 'hash' | 'cnn' | 'struct'
      colorVeto?: boolean
      structDiff?: number
    }) => ipcRenderer.invoke('similar:scan', opts ?? {}),
    /** 检测进度（phase='fingerprint'|'cnn'|'group'|'done'，done/total 为对应阶段进度） */
    onProgress: (cb: (d: unknown) => void) => subscribe('similar:progress', cb),
    /** AI 检测组件（imagededup CNN worker）状态 */
    workerStatus: () => ipcRenderer.invoke('similar:worker-status'),
    /** 下载并安装组件（进度走 onWorkerProgress） */
    installWorker: () => ipcRenderer.invoke('similar:worker-install'),
    /** 从本地 zip 安装组件（弹出文件选择框） */
    installWorkerFromFile: () => ipcRenderer.invoke('similar:worker-install-file'),
    onWorkerProgress: (cb: (d: unknown) => void) => subscribe('similar:worker-progress', cb)
  },
  app: {
    info: () => ipcRenderer.invoke('app:info'),
    openUserData: () => ipcRenderer.invoke('app:open-user-data')
  }
})
