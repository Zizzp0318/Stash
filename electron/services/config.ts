import { app } from 'electron'
import { readFileSync, writeFileSync, existsSync } from 'fs'
import { join, resolve } from 'path'

/**
 * 全局偏好（与库无关、跨库共用一份）。
 *
 * 为什么放主进程的 config.json 而不是渲染层的 localStorage：
 * ① 设置面板要能统一读写，而 localStorage 只有渲染层看得见；
 * ② 清缓存 / 换 origin（dev 的 http:// 与打包后的 file:// 是**两个 origin**）都会丢，
 *    表现为「设置莫名其妙被重置」（历史遗留的三个键就踩过这个）。
 * 老的 localStorage 值由渲染层在启动时**一次性迁移**过来（见 stores/settings.ts）。
 */
export interface Settings {
  /** 打开素材库时的默认视图 */
  defaultView: 'masonry' | 'list'
  /** 瀑布卡片的目标列宽（px）。范围校验在渲染层（滑块与它同一处定义） */
  viewZoom: number
  /** 卡片下方显示哪些字段；typeBadge=右上角类型角标，aiBadge=左下角「AI 生成」角标 */
  cardFields: { name: boolean; dims: boolean; size: boolean; time: boolean; typeBadge: boolean; aiBadge: boolean }
  /** 右侧信息栏默认收起 */
  detailCollapsed: boolean
  /** 点关闭按钮（×）时隐藏到系统托盘而不是退出；false = 直接关闭。默认 true */
  closeToTray: boolean
  /**
   * 左侧栏宽度（px）。用户拖分隔条改的就是它。
   * 合法区间见 SIDEBAR_WIDTH_MIN/MAX 的注释（唯一定义在渲染层，这里只做落盘前的兜底）。
   */
  sidebarWidth: number
  /**
   * 上次「导入文件 / 导入文件夹」时所在的目录。
   *
   * 只用于给系统文件对话框当 `defaultPath` —— 不填的话 Windows 每次都回到
   * 「下载」（Electron 的默认行为），用户每次导入都要重新翻一遍。
   *
   * ⚠️ 这里**只做类型校验，不校验存在性**：存在性放到真正要用的那一刻判断
   * （`main.ts` 的 `importStartDir()`）。理由是 U 盘拔掉、网络盘断开、目录被改名
   * 都会让 `existsSync` 变假；若在读配置时就清空，用户插回 U 盘后还得重新选一次，
   * 而他要的恰恰是「记住上次那个位置」。
   */
  lastImportDir: string
  /**
   * 主题。`dark` = 深黑（默认，与改造前一致）；`light` = 暖灰白；`system` = 跟随系统。
   * 三态**解析成 dark/light 的逻辑在渲染层**（`stores/settings.ts` 的 effectiveTheme，
   * 它会读 `prefers-color-scheme`）—— 主进程不重复判断一遍，
   * 否则「主进程说 system、渲染层说 dark」这种分叉迟早出现。
   */
  theme: 'dark' | 'light' | 'system'
  /** 缩略图管线 */
  thumbs: {
    /** 并发生成数（队列同时跑几个 job）。机器弱就调小，SSD 快可以调大 */
    concurrency: number
    /** webp 质量。⚠️ 只影响**之后新生成**的缩略图，已缓存的不会重算（要生效得先清缓存） */
    quality: number
  }
  /** 预览与播放 */
  preview: {
    /** 播放条 / 图片提示的自动隐藏延迟（ms）。0 = 不自动隐藏 */
    idleHideMs: number
    /** 图片派生（TIFF/超大图）的长边上限 */
    maxImagePx: number
    /** 文本预览与保存的字节上限 */
    textMaxBytes: number
    /** 播放器初始音量 0~1（用户当场拖的音量不落盘） */
    volume: number
    /** 中栏浮层打开时是否自动播放（右侧信息栏不自动播 —— 那会一路点一路响） */
    autoPlay: boolean
  }
  /**
   * 导入。
   * 命名不用 `import`：它是保留字，`const { import } = x` 得改名才能解构，
   * 徒增一处将来会踩的坑（属性名其实合法，只是没必要）。
   */
  importing: {
    /** 默认导入方式。⚠️ `move` 会把原文件从原位置搬走（源目录里就没有了），不是复制一份 */
    mode: 'copy' | 'move'
    /** 按内容哈希跳过库里已存在的重复素材。关掉则照样导入（重名会自动改名，不覆盖） */
    dedupe: boolean
    /** 生成缩略图时顺带算主色板。关掉可省一点 CPU，代价是详情栏没有色板可看 */
    palette: boolean
    /**
     * 从图片里提取 AI 生成参数（提示词 / 模型 / 采样器 / 种子…）。
     * 只认「图片自己带着数据」的格式（ComfyUI、A1111/Forge、Fooocus、InvokeAI、NovelAI、Midjourney）。
     * ⚠️ GPT-image / DALL·E / Gemini 这类**图里根本没有提示词**，开了也提不出来。
     */
    extractMeta: boolean
    /** 识别 AI 来源（C2PA 内容凭据 / 国内 AIGC 隐式标识 / EXIF·XMP 痕迹），只标来源、不做验签 */
    detectAi: boolean
  }
  /** 按需压缩（把体积大的图转成 JPG/WebP，原地替换以省磁盘） */
  compress: {
    /** 目标格式 */
    format: 'jpeg' | 'webp'
    /** 质量。JPG 走 mozjpeg、WebP 走 libwebp */
    quality: number
    /** 长边上限；0 = 不限制（只换格式，不缩尺寸） */
    maxEdge: number
    /**
     * 是否也重新压缩已经是 JPG 的图。默认 false ——
     * 二次有损编码会把上一代的损失叠上来，而库里 JPG 本来就不大，不划算
     */
    alsoJpeg: boolean
  }
}

export const DEFAULT_SETTINGS: Settings = {
  defaultView: 'masonry',
  viewZoom: 170,
  cardFields: { name: true, dims: true, size: true, time: true, typeBadge: true, aiBadge: true },
  detailCollapsed: false,
  closeToTray: true,
  sidebarWidth: 198,
  /** 空串 = 还没记录过，交给系统默认位置 */
  lastImportDir: '',
  theme: 'light',
  thumbs: { concurrency: 8, quality: 92 },
  preview: { idleHideMs: 1500, maxImagePx: 4096, textMaxBytes: 8 * 1024 * 1024, volume: 1, autoPlay: false },
  importing: { mode: 'copy', dedupe: true, palette: true, extractMeta: true, detectAi: true },
  compress: { format: 'jpeg', quality: 100, maxEdge: 0, alsoJpeg: false }
}

/**
 * 左侧栏宽度的合法区间。
 *
 * ⚠️ 范围的**唯一定义在渲染层**（`src/stores/settings.ts` 的 `SIDEBAR_W_MIN/MAX/DEFAULT`，
 * 拖拽、键盘步进、读配置时的钳制都用那一份）。这里的三个数是**同值的镜像**，
 * 只用来挡「配置文件被手改成 `-5` / `99999` / `"abc"`」这种脏值落盘 ——
 * 与 `THUMB_CONCURRENCY_MIN/MAX` 是同一套做法（主进程自己也要守住写盘那一关）。
 * **改一边就得改另一边**，否则「存进去 420、渲染层读出来 420、重新校验变 160」这种漂移会在下次启动时凭空改宽度。
 */
export const SIDEBAR_WIDTH_MIN = 160
export const SIDEBAR_WIDTH_MAX = 420
export const SIDEBAR_WIDTH_DEFAULT = 198

/** 可选的 webp 质量档位（面板上给三档，别让用户随便填个 1） */
export const THUMB_QUALITY_CHOICES = [70, 82, 92] as const
export const THUMB_CONCURRENCY_MIN = 1
export const THUMB_CONCURRENCY_MAX = 8

/**
 * 压缩的可选档位。质量默认 100（画质优先）—— q100 给「要转格式又不想再损画质」的场合
 * （体积通常明显更大，压完没变小会被 compressOne 的「只有更小才替换」跳过，属正常）；
 * q90 是「肉眼几乎无损」，q75 省更多但细看有损。
 */
export const COMPRESS_QUALITY_CHOICES = [75, 82, 90, 100] as const
export const COMPRESS_MAX_EDGE_CHOICES = [0, 2560, 1920] as const

/** 预览各项的可选档位（面板直接用这套，别再各写一份） */
export const IDLE_HIDE_CHOICES = [0, 1500, 2600, 4000] as const
export const MAX_IMAGE_PX_CHOICES = [1920, 2560, 4096] as const
export const TEXT_MAX_MB_CHOICES = [1, 2, 8] as const

export interface Config {
  recentLibraries: string[]
  settings: Settings
}

/**
 * 形状校验：配置文件是用户能直接手改的，坏值一律回落默认。
 *
 * 只做类型/枚举白名单 —— 范围的唯一定义在渲染层（`VIEW_ZOOM_MIN/MAX`、`SIDEBAR_W_MIN/MAX`，
 * 滑块/拖拽与它们同源）。**例外**是 `sidebarWidth` 与 `thumbs.concurrency`：
 * 这两个的合法区间在本文件也有一份镜像常量，因为它们是「原样写进 config.json」的整数，
 * 一旦落进 -5 这种值，下次启动读到的就是脏数据（不是「读的时候顺手美化一下」能补救的）。
 * 别再让这里出现第三处范围判断。
 */
export function sanitizeSettings(raw: unknown): Settings {
  const d = DEFAULT_SETTINGS
  if (!raw || typeof raw !== 'object') {
    return { ...d, cardFields: { ...d.cardFields } }
  }
  const r = raw as Partial<Settings>
  const cf = { ...d.cardFields }
  if (r.cardFields && typeof r.cardFields === 'object') {
    for (const k of Object.keys(cf) as Array<keyof Settings['cardFields']>) {
      if (typeof r.cardFields[k] === 'boolean') cf[k] = r.cardFields[k] as boolean
    }
  }
  const th = (r.thumbs && typeof r.thumbs === 'object' ? r.thumbs : {}) as Partial<Settings['thumbs']>
  const pv = (r.preview && typeof r.preview === 'object' ? r.preview : {}) as Partial<Settings['preview']>
  const cp = (r.compress && typeof r.compress === 'object' ? r.compress : {}) as Partial<Settings['compress']>
  const im = (r.importing && typeof r.importing === 'object' ? r.importing : {}) as Partial<Settings['importing']>
  const pickOf = (list: readonly number[], v: unknown, def: number): number => {
    const n = Number(v)
    return list.includes(n) ? n : def
  }
  const volRaw = Number(pv.volume)
  const vol = Number.isFinite(volRaw) ? Math.min(1, Math.max(0, volRaw)) : d.preview.volume
  const conc = Number(th.concurrency)
  const qual = Number(th.quality)
  // 侧栏宽度：只认真正的 number（字符串 / null / 布尔一律回落默认），再钳进合法区间。
  // 钳制的意义在于「别把 -5 或 99999 写回 config.json」—— 落盘的值必须永远是能直接渲染的整数。
  const swRaw = typeof r.sidebarWidth === 'number' && Number.isFinite(r.sidebarWidth) ? r.sidebarWidth : null
  const sidebarWidth =
    swRaw == null
      ? d.sidebarWidth
      : Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(swRaw)))
  return {
    defaultView: r.defaultView === 'list' ? 'list' : 'masonry',
    viewZoom: typeof r.viewZoom === 'number' && Number.isFinite(r.viewZoom) ? Math.round(r.viewZoom) : d.viewZoom,
    cardFields: cf,
    detailCollapsed: r.detailCollapsed === true,
    // 默认「开」（隐藏到托盘），与 importing 组同一判据：只有明确 false 才关，
    // 否则老配置缺键会被判成关 → 升级后行为悄悄变了
    closeToTray: r.closeToTray !== false,
    sidebarWidth,
    // 只做类型校验（存在性在 `main.ts` 的 importStartDir 里判，理由见接口上的注释）
    lastImportDir: typeof r.lastImportDir === 'string' ? r.lastImportDir : d.lastImportDir,
    // 主题走**白名单**：只认这三个字面量，其余（'Light' / 'auto' / 123 / undefined）一律回落默认。
    // ⚠️ 'dark' 必须显式列出：默认值已改为 light，漏掉它会把老用户存着的深色配置洗成浅色。
    theme: r.theme === 'dark' || r.theme === 'light' || r.theme === 'system' ? r.theme : d.theme,
    thumbs: {
      concurrency: Number.isFinite(conc)
        ? Math.min(THUMB_CONCURRENCY_MAX, Math.max(THUMB_CONCURRENCY_MIN, Math.round(conc)))
        : d.thumbs.concurrency,
      // 质量走白名单：填 1 或 100 都会把缩略图搞成灾难
      quality: (THUMB_QUALITY_CHOICES as readonly number[]).includes(qual) ? qual : d.thumbs.quality
    },
    preview: {
      idleHideMs: pickOf(IDLE_HIDE_CHOICES, pv.idleHideMs, d.preview.idleHideMs),
      maxImagePx: pickOf(MAX_IMAGE_PX_CHOICES, pv.maxImagePx, d.preview.maxImagePx),
      // 档位对外是 MB，存的是字节（默认档跟着 d.preview.textMaxBytes 走，别再写死数字）
      textMaxBytes:
        pickOf(
          TEXT_MAX_MB_CHOICES,
          Math.round(Number(pv.textMaxBytes) / 1024 / 1024),
          d.preview.textMaxBytes / 1024 / 1024
        ) *
        1024 *
        1024,
      volume: vol,
      autoPlay: pv.autoPlay === true
    },
    importing: {
      mode: im.mode === 'move' ? 'move' : 'copy',
      // 这几个默认都是「开」，所以判据写成 `!== false`：只有明确写了 false 才关掉。
      // 写成 `=== true` 的话，老配置文件里没这些键会被判成关 → 升级后行为悄悄变了。
      dedupe: im.dedupe !== false,
      palette: im.palette !== false,
      extractMeta: im.extractMeta !== false,
      detectAi: im.detectAi !== false
    },
    compress: {
      format: cp.format === 'webp' ? 'webp' : 'jpeg',
      quality: (COMPRESS_QUALITY_CHOICES as readonly number[]).includes(Number(cp.quality))
        ? Number(cp.quality)
        : d.compress.quality,
      maxEdge: pickOf(COMPRESS_MAX_EDGE_CHOICES, cp.maxEdge, d.compress.maxEdge),
      // 默认「关」，所以反过来判
      alsoJpeg: cp.alsoJpeg === true
    }
  }
}

let cache: Config | null = null

function configPath(): string {
  return join(app.getPath('userData'), 'config.json')
}

/**
 * 路径规范化：resolve 统一斜杠风格与相对段。
 * Windows 下同一个库可能以 "E:\a" / "E:/a" / "e:\A" 等多种写法出现，
 * 不规范化会导致最近列表出现重复项。
 */
function norm(p: string): string {
  try {
    return resolve(p)
  } catch {
    return p
  }
}

function normKey(p: string): string {
  return norm(p).toLowerCase()
}

/** 清洗 + 去重（保留顺序，先出现的在前） */
function dedupe(paths: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const p of paths) {
    const k = normKey(p)
    if (!k || seen.has(k)) continue
    seen.add(k)
    out.push(norm(p))
  }
  return out
}

function load(): Config {
  if (cache) return cache
  let raw: unknown = null
  try {
    raw = JSON.parse(readFileSync(configPath(), 'utf-8'))
  } catch {
    raw = null // 首次运行 / 文件损坏：整体回落默认，不让一条脏数据把配置卡死
  }
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<Config>
  // 先落到局部常量再赋给 cache：闭包（下面的 .some）里用模块级可空变量会丢掉类型收窄
  const cfg: Config = {
    recentLibraries: Array.isArray(r.recentLibraries)
      ? r.recentLibraries.filter((p): p is string => typeof p === 'string')
      : [],
    settings: sanitizeSettings(r.settings)
  }
  cache = cfg
  // 读取时顺带清洗历史脏数据（多写法重复项）
  const cleaned = dedupe(cfg.recentLibraries)
  if (cleaned.length !== cfg.recentLibraries.length || cleaned.some((p, i) => p !== cfg.recentLibraries[i])) {
    cfg.recentLibraries = cleaned
    save()
  }
  return cfg
}

function save(): void {
  writeFileSync(configPath(), JSON.stringify(load(), null, 2), 'utf-8')
}

/**
 * 面板要用的「可选值」也由主进程给：质量档位/并发范围在这里定义一次，
 * 校验和 UI 同源 —— 渲染层再抄一份迟早会分叉。
 */
export function settingsChoices(): {
  quality: number[]
  concurrency: { min: number; max: number }
  idleHideMs: number[]
  maxImagePx: number[]
  textMaxMb: number[]
  compressQuality: number[]
  compressMaxEdge: number[]
} {
  return {
    quality: [...THUMB_QUALITY_CHOICES],
    concurrency: { min: THUMB_CONCURRENCY_MIN, max: THUMB_CONCURRENCY_MAX },
    idleHideMs: [...IDLE_HIDE_CHOICES],
    maxImagePx: [...MAX_IMAGE_PX_CHOICES],
    textMaxMb: [...TEXT_MAX_MB_CHOICES],
    compressQuality: [...COMPRESS_QUALITY_CHOICES],
    compressMaxEdge: [...COMPRESS_MAX_EDGE_CHOICES]
  }
}

/** 当前全局偏好（已补默认值 + 形状校验） */
export function getSettings(): Settings {
  return load().settings
}

/**
 * 深可选补丁：`Partial<Settings>` 只让**顶层**可选，嵌套对象仍是必填 ——
 * 而调用方（含冒烟）常常只想改一个开关。和渲染层 `StashSettingsPatch` 同一个形状。
 */
export type SettingsPatch = Partial<
  Omit<Settings, 'cardFields' | 'thumbs' | 'preview' | 'importing' | 'compress'>
> & {
  cardFields?: Partial<Settings['cardFields']>
  thumbs?: Partial<Settings['thumbs']>
  preview?: Partial<Settings['preview']>
  importing?: Partial<Settings['importing']>
  compress?: Partial<Settings['compress']>
}

/** 只覆盖传进来的字段（浅合并；**每个**嵌套对象单独深合并一层，否则会把没传的项抹成 undefined） */
export function patchSettings(patch: SettingsPatch): Settings {
  const c = load()
  c.settings = sanitizeSettings({
    ...c.settings,
    ...patch,
    // ⚠️ 每个嵌套对象都要**逐个深合并**：`...patch` 只是浅合并，
    // 传 `{thumbs:{quality:92}}` 会把整个 thumbs 替换掉 → concurrency 变 undefined →
    // sanitize 回落默认值 → 用户「只改了质量」却把并发数悄悄重置了（冒烟当场抓到过）。
    cardFields: { ...c.settings.cardFields, ...(patch.cardFields ?? {}) },
    thumbs: { ...c.settings.thumbs, ...(patch.thumbs ?? {}) },
    preview: { ...c.settings.preview, ...(patch.preview ?? {}) },
    importing: { ...c.settings.importing, ...(patch.importing ?? {}) },
    compress: { ...c.settings.compress, ...(patch.compress ?? {}) }
  })
  save()
  return c.settings
}

export function addRecentLibrary(p: string): void {
  const c = load()
  const np = norm(p)
  c.recentLibraries = [np, ...c.recentLibraries.map(norm).filter((x) => normKey(x) !== normKey(np))].slice(0, 10)
  save()
}

/**
 * 把一条记录从「最近库列表」里移除，返回**是否真的移除了**。
 *
 * 为什么要有返回值：它现在是「移除库」这个动作的**全部**效果（磁盘一个字节都不动），
 * 调用方必须能区分「移掉了一条」与「本来就不在列表里（或路径写法对不上）」——
 * 否则 UI 会对一个根本没发生的变化说「已移除」。
 *
 * ⚠️ **`save()` 失败必须回滚内存**（磁盘满 / 文件被占 / 权限不足）：
 * `load()` 返回的是模块级 `cache` 本体，先改内存再落盘一旦落盘失败，
 * 进程内的列表已经看不到它、磁盘上却还在 —— 用户看到「已移除」，重启后库又回来了。
 * 所以改动失败就把 `recentLibraries` 恢复成改动前的快照再把异常抛出去，
 * 让调用方拿到一个「和磁盘一致」的状态去报错。
 */
export function removeRecentLibrary(p: string): boolean {
  const c = load()
  const k = normKey(p)
  const before = c.recentLibraries.slice()
  c.recentLibraries = c.recentLibraries.filter((x) => normKey(x) !== k)
  // 本来就不在列表里：什么都没变，不写盘（也不该被当成失败）
  if (c.recentLibraries.length === before.length) return false
  try {
    save()
  } catch (e) {
    c.recentLibraries = before // 回滚：别让「内存里没了、磁盘上还在」
    throw e
  }
  return true
}

export function listRecentLibraries(): string[] {
  const all = dedupe(load().recentLibraries)
  const alive = all.filter((p) => existsSync(join(p, '.stash')))
  // 目录已不存在的库（被外部删除/移动）自动从记录中剔除，保持配置自清理
  if (alive.length !== all.length) {
    const c = load()
    c.recentLibraries = alive
    save()
  }
  return alive
}
