<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'
import { heart, folderIcon } from '@/data/mock'
import { useLibraryStore } from '../stores/library'
import { useAssetStore, CARD_FIELDS, VIEW_ZOOM_MIN, VIEW_ZOOM_MAX } from '../stores/assets'
import { useSettingsStore } from '../stores/settings'
import { useSimilarStore } from '../stores/similar'
import { fmtSize, fmtDate, fmtCount, fmtDuration } from '../utils/format'
import {
  anchorRestore,
  buildIndex,
  findRange,
  firstGreater,
  overscanPx,
  EMPTY_INDEX,
  type LayoutIndex
} from '../utils/virtual'
import type { StashAssetRow, StashVsDebug } from '../env'
import BatchBar from './BatchBar.vue'
import CompressDialog from './CompressDialog.vue'
import PreviewStage from './preview/PreviewStage.vue'
import SimilarModal from './SimilarModal.vue'

const lib = useLibraryStore()
const assets = useAssetStore()
const settings = useSettingsStore()
const similar = useSimilarStore()

// 相似图：换库 / 关库时清空会话状态；**不自动检测** —— 点「查找重复」时按当前所在位置检测
watch(
  () => lib.info?.path ?? null,
  (p, old) => {
    if (old !== undefined && old !== p) similar.reset()
  }
)

/** 当前视图对应的检测范围键（文件夹 id / null=所有素材），角标只在同一范围下显示 */
const similarScopeKey = computed(() => assets.query.folderId ?? null)

/**
 * 查找重复：范围跟着当前所在位置走 ——
 * 在文件夹里只检测该文件夹（含子文件夹）；在「所有素材」检测全库。
 */
function openSimilar(): void {
  const fid = assets.query.folderId ?? null
  const label = fid != null ? (lib.folderById.get(fid)?.name ?? '当前文件夹') : '所有素材'
  similar.openModal(fid, label)
}

/**
 * 当前视图（瀑布 / 列表）。
 * 可写 computed 直接架在全局偏好上：视图模式**以前根本没持久化**，
 * 每次启动都回到瀑布；现在写进设置，并且设置面板里也能改（同一个真相）。
 */
const view = computed({
  get: () => settings.settings.defaultView,
  set: (v: 'masonry' | 'list') => void settings.patch({ defaultView: v })
})

// 上下文标题
const inTrash = computed(() => assets.query.trash === true)
const title = computed(() => {
  if (inTrash.value) return '回收站'
  if (assets.query.tagId != null) {
    return lib.tags.find((t) => t.id === assets.query.tagId)?.name ?? '标签'
  }
  if (assets.query.folderId != null) {
    // Pinia setup store 的 computed 在实例上已解包，直接 .get()
    return lib.folderById.get(assets.query.folderId)?.name ?? '文件夹'
  }
  return '所有素材'
})

/**
 * 当前范围（文件夹/标签）内的素材总数，**不含**工具栏筛选 —— 用作「N / 共 M」的分母。
 *
 * 必须与列表查询同一语义：点文件夹时后端走 `folderDeep`（整棵子树的 `folder_id`），
 * 所以这里用 `subtreeCount` 而不是 `byFolder`。用直属数会让分母比列表里实际
 * 能看到的还小（出现「12 / 共 3」这种读不通的比值）。
 * 侧栏文件夹计数走同一个函数，删除确认弹窗也是。
 */
const scopeTotal = computed(() => {
  if (inTrash.value) return lib.counts.trashed
  if (assets.query.folderId != null) {
    const f = lib.folderById.get(assets.query.folderId)
    return f ? lib.subtreeCount(f) : 0
  }
  if (assets.query.tagId != null) return lib.counts.byTag[String(assets.query.tagId)] ?? 0
  return lib.counts.total
})

/** 有没有生效的工具栏筛选（决定空态文案与计数写法） */
const filtering = computed(() => assets.activeFilterCount > 0)

// —— 筛选芯片 ——
async function toggleFav(): Promise<void> {
  assets.query.fav = !assets.query.fav
  await assets.refresh()
}

/** 排序方向：名称按「A→Z」直觉用升序，其余维度默认降序更符合「最新/最大优先」 */
async function toggleOrder(): Promise<void> {
  assets.query.order = assets.query.order === 'asc' ? 'desc' : 'asc'
  await assets.refresh()
}

// ==================== 工具栏下拉菜单 ====================
// 类型 / 评分 / 排序共用同一个弹层骨架，只有 `key` 与内容不同。
// 三者都做成「点开选」而不是「点一下循环」：循环式芯片用户看不到有哪些可选项，
// 想从「≥3 星」退回「不限」要点三下，也没法一步跳到目标值。
type MenuKey = 'type' | 'rating' | 'sort'
type SortKey = 'imported_at' | 'name' | 'size' | 'rating'
const chipMenu = ref<{ key: MenuKey; x: number; y: number } | null>(null)

const TYPE_OPTS: Array<{ value: string | null; label: string }> = [
  { value: null, label: '全部类型' },
  { value: 'image', label: '图片' },
  { value: 'video', label: '视频' },
  { value: 'audio', label: '音频' },
  { value: 'text', label: '文本' },
  // 未知格式（psd / zip / pdf …）：能导入不能预览，界面上总要能单独把它们挑出来
  { value: 'file', label: '其他文件' }
]

/** 评分只支持「≥N 星」语义（0 = 不限），与后端 `rating >= ?` 一一对应，没有「恰好 N 星」 */
const RATING_OPTS: Array<{ value: number; label: string }> = [
  { value: 0, label: '不限评分' },
  { value: 1, label: '1 星及以上' },
  { value: 2, label: '2 星及以上' },
  { value: 3, label: '3 星及以上' },
  { value: 4, label: '4 星及以上' },
  { value: 5, label: '5 星' }
]

const SORT_OPTS: Array<{ value: SortKey; label: string }> = [
  { value: 'imported_at', label: '导入时间' },
  { value: 'name', label: '名称' },
  { value: 'size', label: '大小' },
  { value: 'rating', label: '评分' }
]

const typeLabel = computed(() => TYPE_OPTS.find((o) => o.value === assets.query.type)?.label ?? '全部类型')
const sortLabel = computed(() => SORT_OPTS.find((o) => o.value === assets.query.sort)?.label ?? '排序')

/**
 * 芯片只显示图标，状态信息全部搬到 title：
 * 图标形状编码「哪一类」（类型/排序维度），颜色与填充编码「是否生效」，
 * 具体档位（≥N 星、哪种类型、哪个排序维度）由悬停提示与菜单内高亮承担。
 */
const ratingTitle = computed(() =>
  assets.query.rating > 0 ? `评分筛选：≥${assets.query.rating} 星（点击更换）` : '评分筛选：不限（点击更换）'
)
const favTitle = computed(() =>
  assets.query.fav ? '喜欢筛选：已开启（点击关闭）' : '喜欢筛选：未开启（点击只看喜欢）'
)
const typeTitle = computed(() => `类型筛选：${typeLabel.value}（点击更换）`)
const sortTitle = computed(
  () => `排序方式：${sortLabel.value} · ${assets.query.order === 'asc' ? '升序' : '降序'}（点击更换）`
)

/** 各菜单的估算宽度，仅用于把弹层挡在窗口右缘之内 */
const MENU_W: Record<MenuKey, number> = { type: 124, rating: 172, sort: 136 }

/**
 * 打开某个芯片的菜单。
 * 对着同一个芯片再点一次则收起 —— 否则会「先关后开」，看起来像没反应。
 */
function openChipMenu(key: MenuKey, e: MouseEvent): void {
  if (chipMenu.value?.key === key) {
    chipMenu.value = null
    return
  }
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
  chipMenu.value = {
    key,
    x: Math.max(8, Math.min(r.left, window.innerWidth - MENU_W[key] - 8)),
    y: r.bottom + 4
  }
}

async function setType(v: string | null): Promise<void> {
  chipMenu.value = null
  assets.query.type = v
  await assets.refresh()
}

async function setRating(v: number): Promise<void> {
  chipMenu.value = null
  assets.query.rating = v
  await assets.refresh()
}

/**
 * 选排序维度。点「当前维度」本身 = 翻转升降序（菜单项右侧已有 ↑/↓ 提示），
 * 这样在菜单里也能改方向，不用再去够旁边那个小箭头。
 */
async function setSort(v: SortKey): Promise<void> {
  const same = assets.query.sort === v
  chipMenu.value = null
  if (same) {
    assets.query.order = assets.query.order === 'asc' ? 'desc' : 'asc'
  } else {
    assets.query.sort = v
    assets.query.order = v === 'name' ? 'asc' : 'desc'
  }
  await assets.refresh()
}

/** 清空全部工具栏筛选（关键词会通过 store 反向同步把顶栏搜索框也清掉） */
async function clearAllFilters(): Promise<void> {
  assets.clearFilters()
  await assets.refresh()
}

// —— 搜索高亮 ——

/** HTML 转义：文件名可以含 `&`、`<`、引号等任意合法字符，绝不能直接拼进 v-html */
const HTML_ESC: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
}
function escHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => HTML_ESC[c] as string)
}

/**
 * 把文件名里命中搜索词的部分包成 `<mark>`。
 *
 * 顺序很讲究：**先对文件名与关键词都做 HTML 转义，再匹配**。
 * - 先转义：否则 `a<b.txt` 会被当成标签、甚至注入脚本
 * - 两边都转义：`&` → `&amp;` 在两者里一致，匹配位置才不会错位
 * - 关键词再做一次正则转义：用户搜 `a(1)` 时 `(` 是正则元字符，不转义会直接抛 RegExp 错误
 * - 加 `i` 标志：SQLite 的 LIKE 对 ASCII 大小写不敏感，前端高亮要跟它对齐，
 *   否则搜 `IMG` 能搜到但不高亮
 */
function hlName(name: string): string {
  const kw = assets.query.keyword.trim()
  const safe = escHtml(name)
  if (!kw) return safe
  const needle = escHtml(kw).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  try {
    return safe.replace(new RegExp(needle, 'gi'), (m) => `<mark>${m}</mark>`)
  } catch {
    // 兜底：正则构造失败就退化成不高亮，至少不白屏
    return safe
  }
}

// —— 导入 ——
// 方式（复制 / 移动）与「按内容去重」都不在这里传，交给主进程按设置决定 ——
// 两条导入路径（对话框选文件、拖文件进窗口）才不会各写一份、也就不会各偏一次。
async function importFiles(): Promise<void> {
  const paths = await window.stash.dialog.pickFiles()
  if (!paths.length) return
  await window.stash.import.files({ paths, folderId: assets.query.folderId })
}

/**
 * 「导入」按钮的下拉菜单开合。
 *
 * 为什么做成下拉而不是两个并排按钮：导入是标题行里唯一的主操作（强调色实底），
 * 再塞一个同样重的按钮会把视觉重心掰成两半；下拉里只放「导入文件 / 导入文件夹」两项，
 * 既看得见全部能力，又不多占一个按钮位。
 */
const importMenuOpen = ref(false)

function toggleImportMenu(): void {
  importMenuOpen.value = !importMenuOpen.value
}

function closeImportMenu(): void {
  importMenuOpen.value = false
}

/** 菜单项「导入文件」：先收起菜单再弹对话框，避免对话框盖着而菜单状态残留 */
async function pickImportFiles(): Promise<void> {
  importMenuOpen.value = false
  await importFiles()
}

/**
 * 菜单项「导入文件夹」：整个文件夹（含各级子目录）导进**当前文件夹**，
 * 库内按磁盘上的目录层级建对应子文件夹。
 *
 * 不传 `mode`：与选文件那条路径同一份「导入方式」设置（见 `importFiles` 的注释）。
 */
async function pickImportFolder(): Promise<void> {
  importMenuOpen.value = false
  const dir = await window.stash.dialog.pickFolder('import')
  if (!dir) return
  await window.stash.import.folder({ rootPath: dir, folderId: assets.query.folderId })
}

// —— 卡片 ——
const TYPE_ICON: Record<string, string> = { image: '🖼', video: '🎬', audio: '🎵', text: '📄', file: '📦' }

/**
 * 缩略图右上角的类型角标（图标 + 文字）。
 *
 * 为什么必须有：视频缩略图就是「某一帧的画面」，和照片长得一模一样。
 * 之前唯一的区分线索是右下的**时长**角标，而时长是异步探测回写的 ——
 * 刚导入、还没探完的那批视频**连时长都没有**，于是一整屏图片和视频完全没法分。
 * 所以类型标识不能依赖任何异步字段，必须由 `type` 直接渲染。
 *
 * 图标用内联 SVG（不用 TYPE_ICON 那套 emoji）：emoji 各平台字形/配色不一致，
 * 而且角标里 10px 的 emoji 会糊成一团色点。
 */
const TYPE_BADGE: Record<string, { label: string; icon: string }> = {
  image: {
    label: '图片',
    icon: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><rect x="2.2" y="3.2" width="11.6" height="9.6" rx="1.8"/><circle cx="5.9" cy="6.6" r="1.05"/><path d="M2.6 11.4l3.1-2.8 2.6 2.3 2.2-1.9 3.3 2.9"/></svg>'
  },
  video: {
    label: '视频',
    icon: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><rect x="2.2" y="3.6" width="11.6" height="8.8" rx="1.8"/><path d="M6.7 6.2l3.4 1.8-3.4 1.8z" fill="currentColor" stroke="none"/></svg>'
  },
  audio: {
    label: '音频',
    icon: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="6.6" cy="11.2" r="2.3"/><path d="M8.9 11.2V3.8l3.4 1.4"/></svg>'
  },
  text: {
    label: '文本',
    icon: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M3.4 4.6h9.2"/><path d="M3.4 8h9.2"/><path d="M3.4 11.4h5.6"/></svg>'
  },
  // 未知格式（能导入、不能预览）：折角文档，与文本的三横线明确区分开 ——
  // 用户要能一眼看出「这个打不开预览，但可以双击用系统应用打开」
  file: {
    label: '文件',
    icon: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><path d="M4.2 2.4h5l3.4 3.4v7.8H4.2z"/><path d="M9.2 2.4v3.4h3.4"/></svg>'
  }
}

/** 尺寸：仅宽×高 / 时长，取不到时留空（不再回落到文件大小，避免与「大小」重复） */
function dimsOnly(it: StashAssetRow): string {
  if (it.width && it.height) return `${it.width} × ${it.height}`
  if (it.duration_ms) return fmtDuration(it.duration_ms)
  return ''
}

/** 卡片下方常驻信息区的元数据行（按开关拼接，空项自动省略） */
function metaText(it: StashAssetRow): string {
  const parts: string[] = []
  if (assets.cardFields.dims) {
    const d = dimsOnly(it)
    if (d) parts.push(d)
  }
  if (assets.cardFields.size) parts.push(fmtSize(it.size))
  // 回收站里「时间」显示删除时间（比导入时间更符合此时的信息需求）
  if (assets.cardFields.time) parts.push(fmtDate(inTrash.value && it.deleted_at ? it.deleted_at : it.imported_at))
  return parts.join(' · ')
}

// ==================== 瀑布视图布局 ====================
const MASONRY_GAP = 12
// .card 的内边距（缩略图内缩量），必须与 main.css .card 的 padding 一致
const CARD_PAD = 4
// .card 的 1px 描边：box-sizing 是 border-box，所以它从内容宽里再吃掉 1px（两侧共 2px）。
// 必须与 main.css .card 的 border 宽度一致，否则缩略图比例与卡片高度会各差 1~2px。
const CARD_BORDER = 1
// 信息区高度常量，必须与 main.css 中 .card-info / .ci-name / .ci-meta 的行高一一对应，
// 卡片高度靠这里算出（而不是等 DOM 测量），布局才不会有抖动
const INFO_PAD_Y = 13 // padding 6 + 7
const INFO_NAME_H = 17 // .ci-name line-height
const INFO_META_H = 16 // .ci-meta line-height 15 + margin-top 1
const INFO_BORDER = 1 // .card-info border-top

// ==================== 虚拟滚动常量 ====================
// 设计见 docs/virtual-scroll-design.md。总原则：**布局对「已加载的全部条目」算（纯算术），
// 只把 DOM 渲染切成窗口**。卡片高度是算出来的、不读 DOM，所以总高精确、滚动条不抖。

/**
 * 列表视图的行高与 `.list` 自己的上下内边距。
 * ⚠️ 必须与 main.css 的 `.list-row { height }` / `.list { padding }` 一一对应 ——
 * 对不上就会「窗口算错 → 行错位 → 上下占位块补齐后总高不对」。这与 `INFO_NAME_H` 那套
 * 「常量必须与 CSS 一致」是同一条纪律。
 */
const LIST_ROW_H = 34 // main.css: .list-row { height: 34px; }
const LIST_PAD_TOP = 8 // main.css: .list { padding: 8px 10px; } 的上内边距
const LIST_PAD_BOTTOM = 8 // 同上，下内边距

/** 缓冲像素下限 / 上限（见 `overscanPx`：按视口高度取一屏，夹在 240~1200px） */
const OVERSCAN_MIN = 240
const OVERSCAN_MAX = 1200
/** 单帧最多渲染多少个节点（硬上限；4K / 超宽窗口下也不会爆） */
const MAX_RENDER_NODES = 400
/**
 * 距「已加载内容的底边」小于这个距离就追加下一页（像素）。
 * 判定读的是**布局算出的 total**，不是 DOM 的 scrollHeight —— 后者在窗口化之后
 * 只反映已渲染的那一小段，完全不能用。
 */
const LOAD_MORE_AHEAD = 800
/** 加载占位条高度（main.css 的 `.load-strip { height }`）；它绝对定位，不计入任何 total */
const LOAD_STRIP_H = 26

const gridWrap = ref<HTMLElement | null>(null)
const containerW = ref(0)
/** 当前的滚动量（`onScroll` 里同步写；窗口区间由它派生，不用 rAF 延后 —— 见设计 §4.3） */
const scrollTopPx = ref(0)
/** 内容容器顶边相对「滚动内容原点」的偏移（= `.grid-wrap` 的上内边距），在 ResizeObserver 里测一次 */
const padTop = ref(16)
/** 滚动容器的可视高度（缓冲与窗口都靠它算） */
const viewportH = ref(0)
/** 比例回写的版本号：`measuredRatio` 是普通 Map（不参与响应式），靠它显式让布局失效 */
const ratioRev = ref(0)
let ro: ResizeObserver | null = null

onMounted(() => {
  const el = gridWrap.value
  if (el && typeof ResizeObserver !== 'undefined') {
    containerW.value = el.clientWidth
    // 首帧就要有可视高度：否则窗口区间按 viewportH = 0 算，会先渲染 0~几个节点再跳一下
    viewportH.value = el.clientHeight
    ro = new ResizeObserver((entries) => {
      const entry = entries[0]
      containerW.value = entry.contentRect.width
      // ⚠️ 只在**真的变了**的时候才写 ref：RO 回调里改状态会再次触发布局，
      // 无脑赋值会喂出 "ResizeObserver loop completed with undelivered notifications"
      // （--smoke-settings 的「无运行期错误」会红）。
      const h = Math.round(entry.contentRect.height)
      if (h !== viewportH.value) viewportH.value = h
      // 窗口变化会连带重排滚动内容（可能把 scrollTop 夹小）—— 先重测 padTop 与浮标
      measurePadTop()
      syncTopBtn()
      // 首屏没填满视口时不会有 scroll 事件 ⇒ 必须在这里复查一次「要不要续页」
      maybeLoadMore()
    })
    ro.observe(el)
  }
  syncTopBtn()
  measurePadTop()
  updateAnchor()
  installVsDebug()
  window.addEventListener('keydown', onKeyDown)
  window.addEventListener('mousedown', onWindowMouseDown)
  // 窗口失焦（alt+tab / 点别的窗口）后收不到 mouseup，框选的自动滚动会一直转下去 —— 必须停
  window.addEventListener('blur', stopBandAutoScroll)
  // 拖文件进窗口：全局拦掉，否则 Chromium 会直接「导航到那个文件」，整个应用被替换成一张图
  window.addEventListener('dragenter', onDragEnter)
  window.addEventListener('dragover', onDragOver)
  window.addEventListener('dragleave', onDragLeave)
  window.addEventListener('drop', onDrop)
})

onBeforeUnmount(() => {
  ro?.disconnect()
  ro = null
  uninstallVsDebug()
  stopDragTrack()
  document.body.classList.remove('drag-moving')
  window.removeEventListener('keydown', onKeyDown)
  window.removeEventListener('mousedown', onWindowMouseDown)
  window.removeEventListener('blur', stopBandAutoScroll)
  window.removeEventListener('dragenter', onDragEnter)
  window.removeEventListener('dragover', onDragOver)
  window.removeEventListener('dragleave', onDragLeave)
  window.removeEventListener('drop', onDrop)
})

/** 列数：由滑块目标宽度决定，至少 1 列 */
const cols = computed(() => {
  const w = containerW.value
  if (w <= 0) return 1
  return Math.max(1, Math.floor((w + MASONRY_GAP) / (assets.viewZoom + MASONRY_GAP)))
})

/** 实际卡片宽度：容器宽度均分给各列（撑满，右侧不留白） */
const cardW = computed(() => {
  const w = containerW.value
  const c = cols.value
  if (w <= 0) return 0
  return (w - MASONRY_GAP * (c - 1)) / c
})

// 图片宽高比（h / w）：**优先用索引里的尺寸**，索引缺失时才用图片实际加载尺寸兜底。
//
// ⚠️ 这里踩过一个「切库串号」的坑（用户报「多个库切换后，别的比例的图都变成 1:1」）：
//   · 键原本是**素材 id**，而每个库的 id 都从 1 开始 → 切库必然撞号，且本 Map 是组件内状态，
//     切库时 store 的 reset() 清不到它；
//   · 判断顺序还写反了（先查实测值、再退回索引尺寸），于是**索引里明明有正确尺寸**的图
//     也会被上一个库的实测值盖掉；
//   · 污染源很具体：音频/文本的占位图是 320×320 → 实测比例记成 **1**，
//     切到图片库之后，相同 id 的图片就全被渲染成正方形。
// 三处一起改：① 判断顺序改回「索引优先」；② 键改用 content_hash（跨库唯一）；③ 切库时清空。
//
// ⚠️ 现在是**普通 Map**（不参与响应式），改动由 `ratioRev` 显式通知：
// 一屏 60 张图几乎同帧加载完，逐个触发响应式更新就是 60 次 × 全量重排 = 几百毫秒卡顿；
// 合并后是「一帧一次」。见下面的 `queueRatio()`。
const measuredRatio = new Map<string, number>()
/** 本帧待写入的比例（`onImgLoad` 收集，rAF 里一次性 flush） */
const pendingRatio = new Map<string, number>()
/** 本帧是否已经排了 flush（避免 60 张图排 60 个 rAF） */
let ratioFlushQueued = false


/**
 * 「按素材内容」定位的键 —— 全项目**只有这一份**（单一真相源，见铁律 A5/A6 的精神）。
 *
 * 为什么不能用素材 id：id 是**库内自增**（每个库都从 1 开始），切库必然撞号（铁律 A9）；
 * 更隐蔽的是 —— 内容被**就地改写**时 id 与 rel_path 都**不变**、只有 content_hash 变，
 * 于是「按 id 索引的缓存」根本察觉不到「这已经是另一份内容了」。
 * content_hash 跨库唯一、且随内容而变，正好是下面两个 Map/Set 需要的那把钥匙。
 * 无 hash 的素材（极罕见）退回「库路径 + id」，至少保证跨库不串号。
 */
function assetKey(it: StashAssetRow): string {
  return it.content_hash ?? `${lib.info?.path ?? ''}#${it.id}`
}

/**
 * 已经补生成过一次的素材：别在 error ↔ 重试之间打转。
 *
 * ⚠️ 键必须与 measuredRatio **共用同一个 assetKey（content_hash）**，绝不能用素材 id：
 * 内容被就地改写时 id 不变、只有 hash 变。若按 id 存，同一素材的**第二次**外部改写会让
 * 「新 hash 的缩略图还不存在 → <img> 404 → onImgErr」永远被 `has(id)` 挡住，卡片自此**永久**
 * 停在破图，直到用户重开库（这正是铁律 A9「按素材 id 索引的缓存必串号/失效」的形态）。
 * 按 hash 存则「内容一变 = 新键」→ 自动重新武装，每次改写都能各自愈一次。
 */
const thumbRetried = new Set<string>()

function ratioOf(it: StashAssetRow): number {
  if (it.width && it.height) return it.height / it.width
  const m = measuredRatio.get(assetKey(it))
  if (m) return m
  return 0.75 // 未知尺寸的默认比例（4:3）
}

// 切库时清掉这两份**按内容/库索引的组件内状态**（store 的 reset() 清不到它们）：
//   · measuredRatio：键虽然已经跨库安全，但**没算 hash 的素材**是拿「库路径 + id」当键的，
//     留着就会在新库积下上一个库的旧键（脏数据不该跨库存活）。
//   · thumbRetried：同理，键一旦跨库残留，新库里同 key 的素材会被误判「已补生成过」而不再自愈。
watch(() => lib.info?.path, () => {
  measuredRatio.clear()
  // 本帧还没 flush 的比例属于上一个库，必须一起丢掉（否则新库首帧会按旧比例排一次）
  pendingRatio.clear()
  ratioRev.value++
  thumbRetried.clear()
})

/**
 * 第二条「重新武装」的条件：**应用主动要求全网格重新取图**时把 latch 一并清掉。
 *
 * `bumpThumbs()` 会让 `thumbV++`，于是所有 `<img>` 的 URL 都带上新的 `?v=` 重新请求 ——
 * 也就意味着**磁盘上已经不存在的那张缩略图会再 404 一次**。
 * 此时若 latch 还占着位（这个 hash 在本会话里早先因一次真实 404 补生成过），
 * `onImgErr` 里的 `if (thumbRetried.has(key)) return` 会把这次 404 直接挡下 →
 * **不补生成、不换 URL → 卡片永久停在破图，直到用户重开库**。
 *
 * ⚠️ 真实触发路径（**不是**「设置里清理缩略图缓存」——那个动作是「清理**并重建**」，
 * 紧接的 `backfill` 会把缩略图补回来，刻意避开了 404 窗口）：
 * `.thumbs/{H}` 被**外部**删掉（用户手动删 / 杀软 / 磁盘清理工具），
 * 之后再遇到任意一次 `bumpThumbs`（导入完成、外部变更收尾、批量生成完成）。
 *
 * 为什么不会成环：`bumpThumbs` 只由**离散的用户动作**触发，`onImgErr` 从不调用它；
 * 每次 bump 后每个 key 仍然最多补一次。这条与「切库清 latch」是同一个思路 ——
 * latch 的生命周期应当对齐「应用承诺过的那次全量重新取图」。
 */
watch(() => assets.thumbV, () => thumbRetried.clear())

/** 缩略图可视宽度 = 卡片宽度 - 两侧内边距 - 两侧描边 */
const thumbW = computed(() => Math.max(0, cardW.value - CARD_PAD * 2 - CARD_BORDER * 2))

function thumbH(it: StashAssetRow): number {
  return Math.round(thumbW.value * ratioOf(it))
}

function infoH(it: StashAssetRow): number {
  let h = INFO_PAD_Y
  if (assets.cardFields.name) h += INFO_NAME_H
  if (metaText(it)) h += INFO_META_H
  return h
}

interface Placed {
  it: StashAssetRow
  x: number
  y: number
  w: number
  h: number
  thumb: number
}

/**
 * 当前视图的**布局索引**（唯一的几何真相）。
 *
 * 这是虚拟滚动的核心：**布局仍然对「已加载的全部条目」算**（纯算术，1 万条 1–3ms，
 * 且只在数据 / 尺寸 / 比例变化时算），只是把 DOM 渲染切成窗口。
 * 为什么不「跳过」不可见条目：变高瀑布里第 i 条的 y 依赖前 i 条占过的列高，
 * 想省掉布局就得增量维护列高 + 支持任意位置校正，复杂度暴涨而收益只有几毫秒（设计 D1）。
 *
 * 瀑布视图在**同一个装箱循环**里顺手填 `tops` / `maxBottoms`，不新增遍历；
 * 列表视图的 `tops` 是等差序列（`LIST_PAD_TOP + i * LIST_ROW_H`），直接线性生成。
 */
const layout = computed<LayoutIndex<Placed>>(() => {
  // 显式依赖 ratioRev：measuredRatio 是普通 Map，不读它就跟不上比例回写。
  void ratioRev.value
  const w = cardW.value
  const c = cols.value
  const items = assets.items
  const n = items.length
  // 空库 / 容器宽度还没量出来：都按空索引处理，等 RO 触发重算
  if (n === 0 || w <= 0) return EMPTY_INDEX as LayoutIndex<Placed>

  const ids = new Array<number>(n)
  const tops = new Int32Array(n)
  const heights = new Int32Array(n)

  if (view.value === 'list') {
    for (let i = 0; i < n; i++) {
      ids[i] = items[i].id
      tops[i] = LIST_PAD_TOP + i * LIST_ROW_H
      heights[i] = LIST_ROW_H
    }
    return buildIndex<Placed>({
      tops,
      heights,
      ids,
      total: LIST_PAD_TOP + n * LIST_ROW_H + LIST_PAD_BOTTOM,
      cols: c,
      cardW: w,
      rowH: LIST_ROW_H
    })
  }

  // —— 瀑布：最短列优先装箱，每张卡片放进当前最矮的一列 ——
  const colH = new Array<number>(c).fill(0)
  const placedOut = new Array<Placed>(n)
  for (let i = 0; i < n; i++) {
    const it = items[i]
    let k = 0
    for (let j = 1; j < c; j++) if (colH[j] < colH[k]) k = j
    const th = thumbH(it)
    // 卡片总高 = 上下内边距 + 上下描边 + 缩略图 + 信息区（含分隔线）
    const h = th + infoH(it) + INFO_BORDER + CARD_PAD * 2 + CARD_BORDER * 2
    const y = Math.round(colH[k])
    placedOut[i] = { it, x: Math.round(k * (w + MASONRY_GAP)), y, w: Math.round(w), h, thumb: th }
    ids[i] = it.id
    tops[i] = y
    heights[i] = h
    colH[k] += h + MASONRY_GAP
  }
  return buildIndex<Placed>({ tops, heights, ids, placed: placedOut, cols: c, cardW: w })
})

/**
 * 瀑布容器总高度 = 布局算出的精确总高（最长列的底部）。
 * 与旧的 `placed.reduce(max(y+h))` 数值完全等价，但不再二次遍历，也**绝不估算** ——
 * 估算要维护「估算 → 渲染 → 实测 → 修正 scrollTop」的闭环，那正是滚动条抖动的经典来源（设计 D2）。
 */
const masonryHeight = computed(() => layout.value.total)

// ==================== 窗口区间 ====================
/** 视口在内容坐标系里的上沿（`padTop` 与滚动无关，缓存即可，不在 scroll 里读 rect） */
const vpTop = computed(() => scrollTopPx.value - padTop.value)
/** 缓冲像素：上下各一屏 */
const overscan = computed(() => overscanPx(viewportH.value, OVERSCAN_MIN, OVERSCAN_MAX))
/**
 * 需要渲染的条目区间 `[start, end)`。
 * 两个二分（`tops` 单调 → 上界；`maxBottoms` 前缀最大值单调 → 下界），O(log N) 且**精确**。
 */
const winRange = computed<[number, number]>(() =>
  findRange(layout.value, vpTop.value, vpTop.value + viewportH.value, overscan.value, MAX_RENDER_NODES)
)
const winStart = computed(() => winRange.value[0])
const winEnd = computed(() => winRange.value[1])
/** 瀑布视图实际渲染的卡片（`:key="p.it.id"` 不变 —— DOM 复用是窗口化的关键） */
const placedWindow = computed(() => layout.value.placed.slice(winStart.value, winEnd.value))
/** 列表视图渲染的行；与瀑布**共用同一个区间**，只是布局提供者不同（设计 D4） */
const listWindow = computed(() => assets.items.slice(winStart.value, winEnd.value))

/**
 * 列表视图的上下占位块高度。
 *
 * `.list` 自己已有 `padding: 8px`，而 `tops[0]` 也等于 `LIST_PAD_TOP`，
 * 所以上占位块只需要补「第一行之前的行数 × 行高」，把 8px 的内边距减掉，否则会双计 8px。
 */
const listSpacerTop = computed(() => winStart.value * LIST_ROW_H)
const listSpacerBottom = computed(() => Math.max(0, (layout.value.n - winEnd.value) * LIST_ROW_H))
/** 列表视图里加载占位的落点：最后一行正下方（不含下内边距） */
const listStripTop = computed(() => LIST_PAD_TOP + layout.value.n * LIST_ROW_H)

function onImgErr(it: StashAssetRow, ev: Event): void {
  const img = ev.target as HTMLImageElement
  img.style.opacity = '0'
  // 守卫键用 assetKey（= content_hash），与 measuredRatio 同一把钥匙。
  // ⚠️ 刻意**不再打印闭包里的 it.content_hash**：onImgErr 可能在 `it` 还是旧行时被触发，
  // 那个 hash 会误导排查（看起来像「新 hash 的图 404」，其实打印的是旧 hash）。打印 key 才准。
  const key = assetKey(it)
  console.warn('IMG_ERR', it.name, `key=${key}`)
  // 缩略图 404 只有两种可能：生成时失败、或还没生成（协议就是直接读文件，没有别的失败面）。
  // 不补的话这张卡会一直灰到下次开库 backfill —— 用户看到的就是「有时候导入进来预览图是灰的」。
  // 所以这里补一次生成 + 换 URL 重试；同一份内容（同一个 key）每个会话只补一次，避免死循环。
  // 内容一变 key 就变 → 自动重新武装，这正是「外部反复改写也能反复自愈」的关键。
  if (thumbRetried.has(key)) return
  thumbRetried.add(key)
  void (async () => {
    try {
      const r = await window.stash.thumb.ensure(it.id, 'grid')
      // ⚠️ 拼 URL 必须用 ensure **实际使用**的那个 hash（r.data.hash），绝不能回落到闭包里的 it.content_hash：
      //   · 主进程 ensureThumb 是**现场从 DB 读当前 content_hash** 的，返回的就是「当前内容」的产物路径；
      //   · 而 bumpThumbs 与 refresh 是两条独立链路 —— App.vue 收到 library:external 后先 await assets.refresh()、
      //     之后才 bumpThumbs()，所以 onImgErr 完全可能在 `it` 仍是旧行时触发。若此时用闭包里的旧 hash 拼 URL，
      //     拼出的又是一个 404 的 URL，而这次 key 已在集合里 → 被直接挡掉 → 卡片卡死。
      //   用主进程回传的 hash，则无论渲染层这一帧的行有多旧，拿到的都是磁盘上真实存在的那份缩略图。
      if (!r.ok || !r.data?.hash || !img.isConnected) return
      // 只给这一张换 URL：不用 bumpThumbs，那会把整片网格的 <img> 全部重发一次请求、白闪一下
      img.src = assets.thumbUrl(r.data.hash) + '&retry=' + Date.now()
      img.style.opacity = '1' // 真失败的话 onImgErr 会再把它压回 0
    } catch { /* 补生成失败就维持现状，不吵用户 */ }
  })()
}

/**
 * 加载完成：恢复透明度；索引缺尺寸时用图片真实宽高补算比例，保证排布不歪。
 *
 * ⚠️ 比例**不在这里直接写进** `measuredRatio`（那会让布局立刻全量重排）：
 * 一屏 60 张图几乎同帧加载完，逐个触发就是 60 次 × 1 万条重排 = 几百毫秒卡顿。
 * `queueRatio` 把它们合并成「本帧一次」。
 */
function onImgLoad(it: StashAssetRow, ev: Event): void {
  const el = ev.target as HTMLImageElement
  el.style.opacity = '1'
  if (!(it.width && it.height) && el.naturalWidth > 0 && el.naturalHeight > 0) {
    queueRatio(assetKey(it), el.naturalHeight / el.naturalWidth)
  }
}

/**
 * 把一次实测比例丢进「本帧待刷新」集合，只排**一个** rAF：flush 时统一写 Map + `ratioRev++`。
 *
 * 为什么用 rAF 而不是微任务：图片 `load` 事件是逐个派发的，微任务会在同一轮里被清空多次；
 * 而 rAF 天然按帧对齐 —— 「这一帧内的所有回写只算一次重排」，正是我们要的粒度。
 * 比例没变就完全跳过：窗口化后卡片会反复挂载/卸载，同一张图的 `load` 可能来好几次。
 */
function queueRatio(key: string, ratio: number): void {
  if (measuredRatio.get(key) === ratio) return
  pendingRatio.set(key, ratio)
  if (ratioFlushQueued) return
  ratioFlushQueued = true
  const flush = (): void => {
    ratioFlushQueued = false
    if (!pendingRatio.size) return
    for (const [k, v] of pendingRatio) measuredRatio.set(k, v)
    pendingRatio.clear()
    // 显式失效：measuredRatio 是普通 Map，布局只认这个版本号
    ratioRev.value++
  }
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(flush)
  else setTimeout(flush, 16)
}

// ==================== 回到顶部浮标 ====================
/**
 * 滚过这个距离才显示浮标。
 * 定 240px 而不是 1px：素材只有一两屏时按钮会一直杵在右下角挡视线，
 * 而且它自己也占着最后一行卡片的位置，出现得太频繁反而碍事。
 */
const TOP_BTN_AFTER = 240
const scrolledDown = ref(false)

/**
 * 浮标显隐**只看滚动位置**（不派生自 items 数量）。
 *
 * 读的是 `.grid-wrap` 的 scrollTop —— 瀑布视图与列表视图共用这一个滚动容器，
 * 所以一个浮标天然覆盖两种视图，切视图不需要各写一套。
 */
function syncTopBtn(el?: HTMLElement | null): void {
  const node = el ?? gridWrap.value
  scrolledDown.value = !!node && node.scrollTop > TOP_BTN_AFTER
}

/**
 * 重测「内容容器顶边相对滚动内容原点的偏移」（瀑布与列表都走这里）。
 *
 * 只在 ResizeObserver 里调用，**不在 scroll 里**：`getBoundingClientRect` 是布局读取，
 * 每帧读一次会让滚动期间多出一次强制布局（设计 R14）。
 * `.grid-wrap` 的 `has-totop` / `has-batchbar` 只改 `padding-bottom`，不影响这个值。
 */
function measurePadTop(): void {
  const wrap = gridWrap.value
  const content = view.value === 'masonry' ? masonryEl.value : listEl.value
  if (!wrap || !content) return
  const wr = wrap.getBoundingClientRect()
  const cr = content.getBoundingClientRect()
  const next = Math.round(cr.top - wr.top + wrap.scrollTop)
  if (next !== padTop.value) padTop.value = next
}

/**
 * 维护锚点：视口内**第一条**条目的 id，以及它顶边在视口内的 y。
 * 布局重排后靠这两个值把画面「钉」回原位（设计 §4.4）。
 * 成本是一次 O(log N) 二分，滚动里每帧一次可以忽略。
 */
function updateAnchor(): void {
  const idx = layout.value
  const el = gridWrap.value
  if (!el) return
  if (idx.n === 0) {
    anchorId = null
    anchorOffset = 0
    return
  }
  const top = el.scrollTop - padTop.value
  let i = firstGreater(idx.maxBottoms, top)
  if (i >= idx.n) i = idx.n - 1
  const it = assets.items[i]
  if (!it) {
    anchorId = null
    anchorOffset = 0
    return
  }
  anchorId = it.id
  anchorOffset = idx.tops[i] - top
}

/**
 * 距「已加载内容的底边」不足 `LOAD_MORE_AHEAD` 时追加下一页。
 *
 * 判定读的是**布局算出的 total**（精确），不是 DOM 的 `scrollHeight` ——
 * 窗口化之后 `scrollHeight` 只反映已渲染的那一小段，用它判断会几乎立刻「到底」。
 * 调用点有三个：`onScroll` 末尾、每次布局变化后、ResizeObserver 里。
 * 后两个是新增的**关键**修复：如果第一页就没填满视口（窗口特别高 / 筛选后只剩几条），
 * 永远不会有 scroll 事件，`loadMore` 就永远不触发 —— 列表卡在第一条，用户以为后面没内容了。
 */
function maybeLoadMore(): void {
  if (assets.loading) return
  const idx = layout.value
  if (idx.n === 0) return
  if (assets.items.length >= assets.total) return
  const remaining = idx.total - (vpTop.value + viewportH.value)
  if (remaining < LOAD_MORE_AHEAD) void assets.loadMore()
}

/**
 * 布局变了之后按锚点恢复 `scrollTop`。
 *
 * ⚠️ 必须由 `flush: 'post'` 的 watcher 调用：此时 DOM 已经是新高度，
 * 写 `scrollTop` 才不会被**旧的** `scrollHeight` 夹小。
 * ⚠️ `.grid-wrap` 上有 `overflow-anchor: none` —— Chromium 自带的滚动锚定会和这里叠加，
 * 变成「校正过头」的双倍位移（设计 §4.4 的粗体警告）。
 * ⚠️ 收尾不调 `updateAnchor()`：它用**新布局**重算「视口内第一条」，同排多列时
 * `firstGreater(maxBottoms, vpTop)` 只取索引最小的那条，会把 (9908, -75) 换成同排的 (9906, -7)。
 * 恢复之后位置**已经确定**，锚点就该显式写成「本次恢复所用的那一对」。
 *
 * 📌 分清责任（QA Round 2 的单点注入结论，别再记错）：
 *   · **修掉 68px 漂移的是 `onScroll` 那条护栏**（`scrollTop` 没变就不重算锚点）：
 *     只删护栏 → QA-11 立刻变红、68px 逐字复现；
 *     只删本函数的归一化 → 66/66 全绿、零漂移。
 *   · 所以下面这段归一化是**防御性**的。它唯一的可观测作用在「scrollTop 被夹取 / 取整」的瞬态：
 *     有它 → 滚到底后切视图再切回，落在距底 174px（锚点素材在视口 y=157）；
 *     无它 → 精确回到最底（y=-17）。两者都在界内、都合法，**当前没有任何断言能证伪**。
 *     保留它是因为它更贴 D6「钉住同一条素材」的语义（落点由锚点素材决定，而不是由
 *     「内容底」这个与素材无关的量决定）。**别以为删了它会漂。**
 */
function restoreScrollByAnchor(idx: LayoutIndex<Placed>, allowTopFallback: boolean): void {
  const el = gridWrap.value
  if (!el) return
  const r = anchorRestore(idx, anchorId, anchorOffset, padTop.value)
  if (!r.ok) {
    // 锚点已不在新结果里（refresh 被服务端上限截断 / 筛选把这屏整个换掉）→ 退回顶部。
    // 不这么做就会停在一个「按旧坐标算出来的、随机的位置」上，比回顶部更令人困惑。
    if (allowTopFallback && r.reason === 'gone' && el.scrollTop > 0) {
      el.scrollTop = 0
      scrollTopPx.value = 0
      // 这个分支**可以**重算：锚点已经失效，回顶后「视口内第一条」才是对的新锚点
      updateAnchor()
    }
    return
  }
  // 已经对上了就别写（免得白触发一次 scroll）——但锚点仍要归一化，见下面的注释
  if (Math.abs(el.scrollTop - r.scrollTop) >= 0.5) {
    el.scrollTop = r.scrollTop
    // 读回真实值：浏览器可能把它夹到 [0, scrollHeight - clientHeight]
    scrollTopPx.value = el.scrollTop
  } else {
    scrollTopPx.value = el.scrollTop
  }
  /**
   * 把锚点归一化成「同一条素材 + 它此刻在视口内的真实偏移」。
   * 用**读回后的** `scrollTop` 反算而不是直接用 `anchorOffset`：万一浏览器把 scrollTop 夹了，
   * 真实偏移就不是原值，写回去仍能让下一次恢复与当前画面自洽。
   * ⚠️ 这是**防御性**代码，不是修 68px 漂移的那一处（那靠 `onScroll` 的护栏，见函数头注释）。
   */
  const i = anchorId == null ? null : idx.indexById.get(anchorId)
  if (i != null) anchorOffset = idx.tops[i] - (el.scrollTop - padTop.value)
}

/**
 * 滚动：同步窗口 + 维护锚点 + 续页。
 *
 * **刻意不用 rAF 延后**（设计 §4.3）：Vue 的更新走微任务、在绘制前 flush，
 * 所以同步写 `scrollTopPx` 不会出现「先画空白再补」；插一个 rAF 反而稳定地慢一帧。
 * 读 `el.scrollTop` 不是布局读取（不触发 reflow），成本可忽略 —— 这里**故意**不读
 * `scrollHeight` / `clientHeight` / `getBoundingClientRect`，那三个才会强制布局。
 *
 * ⚠️ 「位置没变就不重算锚点」**就是** 68px 锚点漂移的修法（QA Round 1 实测 / Round 2 单点注入复核）：
 * 程序性写 `el.scrollTop`（锚点恢复）本身会异步派发一次 scroll 事件，此时 `scrollTop`
 * 与我们刚记下的值**完全相等**；若在这里照常 `updateAnchor()`，它会在**新布局**里重新挑
 * 「视口内第一条」—— 而列表与瀑布的行归属不同（列表 34px 一行、瀑布同排多列），
 * 挑中的可能是同排/相邻的另一条，于是 (id, offset) 被换成另一对**自洽但与旧布局不等价**的值，
 * 下一次按它恢复就漂（9908@-75 被换成 9906@-7 → 往返后 68px）。
 * 既然位置没动，锚点就该原封不动。**删掉这条 return，漂移立刻复现**（QA-11 变红）。
 */
function onScroll(e: Event): void {
  const el = e.target as HTMLElement
  syncTopBtn(el)
  const next = el.scrollTop
  if (next === scrollTopPx.value) return
  scrollTopPx.value = next
  updateAnchor()
  maybeLoadMore()
}

/**
 * 锚点：视口内第一条的素材 id 与它顶边在视口内的 y。
 *
 * 刻意做成**普通变量**而不是 ref：它不参与渲染，只在重排恢复时读一次；
 * 做成响应式只会把「滚动」变成一次组件更新。
 */
let anchorId: number | null = null
let anchorOffset = 0
/** 上一次布局的条目数与总高（判断这次重算是「重排」还是「增删」） */
let lastLayoutN = -1
let lastLayoutTotal = -1

/**
 * 布局变化的统一收口（`flush: 'post'`：此时 DOM 已是新高度）。
 *
 * 三件事，顺序有讲究：
 *  ① 重排（条目数不变、总高变了）→ 按锚点恢复 `scrollTop`。
 *     覆盖：比例回写、列数变化（窗口 resize）、`cardFields` 开关、**视图切换**（因为锚是 id）。
 *     追加/删除（条目数变了）**不做**校正 —— 追加发生在下方，不该动 scrollTop；
 *     删除/筛选由下面的 `query` watcher 负责回顶。
 *  ② `maybeLoadMore()`：首屏没填满视口时不会有 scroll 事件，必须在这里复查一次。
 *  ③ `syncTopBtn()`：内容变短后 scrollTop 会被夹小，浮标得跟着收。
 */
watch(
  layout,
  (idx) => {
    const reorder = idx.n === lastLayoutN && idx.total !== lastLayoutTotal
    const listChanged = idx.n !== lastLayoutN
    lastLayoutN = idx.n
    lastLayoutTotal = idx.total

    measurePadTop()
    if (reorder && idx.n > 0) restoreScrollByAnchor(idx, false)
    // 列表内容被整体换掉（refresh / keepDepth 被服务端上限截断）→ 锚点还在就守住位置，
    // 锚点没了就退回顶部。这条是 R6 那个既有 bug 的兜底。
    else if (listChanged && idx.n > 0) restoreScrollByAnchor(idx, true)

    maybeLoadMore()
    syncTopBtn()
  },
  { flush: 'post' }
)

/**
 * 换了「看的是哪一份列表」（文件夹 / 标签 / 筛选 / 排序 / 关键词）→ 必须回到顶部。
 *
 * 为什么要显式处理，而不是交给上面的锚点恢复：锚点恢复的语义是「同一批数据重排后
 * 把眼前的东西钉住」，而换查询是**另一批数据**，钉住旧位置毫无意义（用户要看的是新结果的第一屏）。
 * 顺手把锚点清空：否则「新结果里恰好有同一个 id」时会被恢复到中间，看起来像没反应。
 */
watch(
  () => [
    assets.query.trash,
    assets.query.folderId,
    assets.query.tagId,
    assets.query.type,
    assets.query.rating,
    assets.query.fav,
    assets.query.keyword,
    assets.query.sort,
    assets.query.order
  ],
  () => {
    anchorId = null
    anchorOffset = 0
    const el = gridWrap.value
    if (el) el.scrollTop = 0
    scrollTopPx.value = 0
  }
)

/**
 * 一键回到顶部。
 *
 * 用 `behavior: 'smooth'` 而不是直接 `scrollTop = 0`：素材多的时候瞬移会让人分不清
 * 自己到了哪一屏。滚动过程本身会持续发 scroll 事件，浮标会自己收起来（不需要手动置位）。
 */
function scrollToTop(): void {
  const el = gridWrap.value
  if (el) el.scrollTo({ top: 0, behavior: 'smooth' })
}

// 切视图 / 列表内容变化后，滚动位置会被浏览器重新夹一次（列表比瀑布短得多），
// 所以必须重算，否则会出现「明明已经在顶部，按钮却还挂着」。
watch([view, () => assets.items.length], () => nextTick(() => syncTopBtn()))

// ==================== 多选：Ctrl 点选 / 拖拽框选 / 点击空白取消 ====================
// 框选命中判定**继续对已加载的全部 `layout.placed` 做几何判定**（设计 D5 / R4）：
// 用户框选时框比一屏大是常态，必须能选中「尚未渲染但已加载」的卡片；
// 而几何判定天生不受图片加载 / 节点复用影响。只是先用 `findRange` 做一次垂直剪枝，
// 把 O(N) 的遍历压成 O(log N + 命中数) —— 否则每次 mousemove 都要扫 1 万条。
const masonryEl = ref<HTMLElement | null>(null)
/** 列表视图的容器（测 padTop、给加载条定位） */
const listEl = ref<HTMLElement | null>(null)

/** 拖拽框（坐标与卡片同一坐标系：.masonry 内容区原点） */
const band = ref<{ x1: number; y1: number; x2: number; y2: number } | null>(null)
/** 拖拽过程中落在框内的卡片 id（实时高亮预览） */
const bandHits = ref<number[]>([])
const bandHitSet = computed(() => new Set(bandHits.value))

/** 拖拽判定阈值：小于它算点击而不是拖拽 */
const DRAG_THRESHOLD = 4
/** 拖拽模式：band = 框选，move = 把素材拖进侧栏文件夹 */
type DragMode = 'band' | 'move'
/**
 * `x` / `y` 是**视口**坐标（只用于判拖拽阈值、给拖素材用）；
 * `ax` / `ay` 是**按下那一瞬间锚死的内容坐标**，框选矩形的起点只认它们。
 *
 * 起点必须锚在内容坐标系里，不能每帧拿视口坐标重算：滚动改变的是 `rect.top`，
 * 同一组视口坐标在滚动之后对应的已经是另一片内容 —— 起点会跟着内容一路漂，
 * 框的顶边追着内容往上跑，**上面已经框住的素材就掉出框**（用户实测反馈）。
 * 锚死之后滚动时框只会往下「长」，已框住的一个都不丢。
 */
let dragStart: {
  x: number
  y: number
  ax: number | null
  ay: number | null
  additive: boolean
  onCard: boolean
  cardId: number | null
} | null = null
let dragMode: DragMode | null = null
let dragging = false
/** 框选/拖拽结束后短暂屏蔽随后的 click —— 否则浏览器补发的 click 会把选区改成单选 */
let suppressClickUntil = 0

/** 视口坐标 → .masonry 内容坐标（getBoundingClientRect 已含滚动偏移，两者相减即可） */
function toLocal(x: number, y: number): { x: number; y: number } | null {
  const r = masonryEl.value?.getBoundingClientRect()
  if (!r) return null
  return { x: x - r.left, y: y - r.top }
}

/**
 * 框选矩形：起点用锚死的内容坐标，终点用当前指针的视口坐标现算。
 *
 * 两次 `min/max` 是有意的 —— 用户把指针拖回起点上方（或左侧）时框要能正常反转。
 */
function bandRect(ax: number, ay: number, px: number, py: number) {
  const b = toLocal(px, py)
  if (!b) return null
  return {
    x1: Math.min(ax, b.x),
    y1: Math.min(ay, b.y),
    x2: Math.max(ax, b.x),
    y2: Math.max(ay, b.y)
  }
}

// ==================== 框选：贴边自动滚动 ====================
/**
 * 自动滚动热区（px）：指针进入 `.grid-wrap` 上下边缘这么宽的一条带子就开始滚。
 *
 * 48 是「贴到边就触发、又不会把可视区吃掉太多」的折中值；**容器外面的部分也算热区** ——
 * 用户一使劲就把鼠标拖出容器是常态，只认容器内部那一条会显得很迟钝（要精确地停在边上）。
 */
const BAND_AUTOSCROLL_ZONE = 48
/** 每帧最小 / 最大滚动量（px）：起步太小会「纹丝不动」，太大就成了「一碰边就飞出去」 */
const BAND_AUTOSCROLL_MIN = 4
const BAND_AUTOSCROLL_MAX = 20

/** 当前自动滚动的 rAF 句柄（0 = 没在滚）。全局唯一，所有出口都必须经 `stopBandAutoScroll()` 清掉 */
let autoScrollRaf = 0
/** 最近一次的指针视口坐标（rAF 里靠它算热区与速度；mousemove 只负责刷新它） */
let pointerX = 0
let pointerY = 0

/**
 * 指针压进上 / 下热区有多深（px）。正 = 向下滚，负 = 向上滚，0 = 不在热区。
 *
 * 横向出了容器直接返回 0：把鼠标拖到左侧栏 / 右侧详情栏上时画面还在跑，会让人以为滚错了地方。
 */
function autoScrollDepth(): number {
  const el = gridWrap.value
  if (!el) return 0
  const r = el.getBoundingClientRect()
  if (r.height <= 0) return 0
  if (pointerX < r.left || pointerX > r.right) return 0
  // 先判下边：容器比两倍热区还矮时上下会重叠，向下优先更符合直觉
  const down = pointerY - (r.bottom - BAND_AUTOSCROLL_ZONE)
  if (down > 0) return down
  const up = r.top + BAND_AUTOSCROLL_ZONE - pointerY
  if (up > 0) return -up
  return 0
}

/** 深度 → 本帧滚动量：随「压进热区多深」线性加速，封顶 `BAND_AUTOSCROLL_MAX` */
function autoScrollStep(depth: number): number {
  const t = Math.min(1, Math.abs(depth) / BAND_AUTOSCROLL_ZONE)
  const px = BAND_AUTOSCROLL_MIN + (BAND_AUTOSCROLL_MAX - BAND_AUTOSCROLL_MIN) * t
  return depth < 0 ? -px : px
}

/**
 * 停掉自动滚动。**所有出口都走这里**：松手、指针离开热区、窗口失焦、切到拖素材、组件卸载。
 * 漏掉一处就是泄漏一个全局 rAF 循环，会一直滚到用户重开窗口。
 */
function stopBandAutoScroll(): void {
  if (autoScrollRaf) cancelAnimationFrame(autoScrollRaf)
  autoScrollRaf = 0
}

/** 排一帧自动滚动；不在热区就压根不排 —— 普通框选（指针在中间）零额外开销 */
function startBandAutoScroll(): void {
  if (autoScrollRaf) return
  if (typeof requestAnimationFrame !== 'function') return
  if (autoScrollDepth() === 0) return
  autoScrollRaf = requestAnimationFrame(autoScrollFrame)
}

/**
 * 自动滚动一帧。
 *
 * 为什么用 rAF 而不是 `setInterval`：滚动会派发 scroll 事件，`onScroll` 里的窗口重算与「续页」
 * 都要跟着跑。定时器和 scroll 事件是两个不同频率的时钟，叠在一起就会出现「滚一帧、停两帧」
 * 的节奏，选框看起来是抖的。rAF 与浏览器刷新同频，天然对齐。
 *
 * 为什么**每帧都要重算 band**：`band` / `bandHits` 用的是 `.masonry` 的**内容坐标**，
 * 而滚动改变的是内容相对视口的偏移 —— 同一组视口坐标（起点 `dragStart`、当前指针 `pointer*`）
 * 在滚动之后对应的已经是**另一片内容**。`toLocal()` 每次现读 `getBoundingClientRect()`，
 * 重算一次就自动跟上了；不重算的话选框会停在滚动前的旧位置（越滚错得越远），
 * 新滚进来的卡片也不会高亮，松手时那一批还会漏选。
 *
 * 已到顶 / 到底时 `scrollTop` 会被夹住、画面不动，但仍要按原节奏续帧：
 * 下边贴住时 `maybeLoadMore()` 会追加下一页，追加完就该继续滚 —— 停掉 rAF 的话
 * 用户得再抖一下鼠标才能恢复。
 */
function autoScrollFrame(): void {
  autoScrollRaf = 0
  const st = dragStart
  const el = gridWrap.value
  // 所有「不该再滚」的状态在这里统一收口一次：松手、切到拖素材、组件已卸载
  if (!st || !dragging || dragMode !== 'band' || !el) return stopBandAutoScroll()
  const depth = autoScrollDepth()
  if (depth === 0) return stopBandAutoScroll()

  el.scrollTop += autoScrollStep(depth)

  // 滚动后立刻重算选框与命中集（`getBoundingClientRect` 会强制布局，读到的已是新偏移）。
  // 起点取**锚死的内容坐标** `st.ax/st.ay`，不是 `toLocal(st.x, st.y)` —— 后者每次都把起点
  // 重新钉到视口里同一个像素上，滚动时等于让它在内容里往下漂，上面框住的素材会一个个掉出去。
  const anchor = st.ax != null && st.ay != null ? { x: st.ax, y: st.ay } : toLocal(st.x, st.y)
  const rect = anchor ? bandRect(anchor.x, anchor.y, pointerX, pointerY) : null
  if (rect) {
    band.value = rect
    bandHits.value = hitsInRect(rect)
  }
  autoScrollRaf = requestAnimationFrame(autoScrollFrame)
}

function onGridPointerDown(e: MouseEvent): void {
  if (e.button !== 0) return
  // 右键菜单 / 弹窗内部的按下不算框选起点
  if ((e.target as HTMLElement).closest('.ctx-menu, .modal-mask')) return
  const cardEl = (e.target as HTMLElement).closest<HTMLElement>('.card, .list-row')
  // 指针坐标归一：自动滚动读的是 pointerX/pointerY，不能让上一次拖拽的残留值参与这一轮
  pointerX = e.clientX
  pointerY = e.clientY
  // 按下瞬间把起点锚死成内容坐标（此刻还没滚动，算出来的就是它在内容里的真实位置）
  const anchor = toLocal(e.clientX, e.clientY)
  dragStart = {
    x: e.clientX,
    y: e.clientY,
    ax: anchor?.x ?? null,
    ay: anchor?.y ?? null,
    additive: e.ctrlKey || e.metaKey,
    onCard: !!cardEl,
    cardId: cardEl?.dataset.id ? Number(cardEl.dataset.id) : null
  }
  window.addEventListener('mousemove', onGridPointerMove)
  window.addEventListener('mouseup', onGridPointerUp)
}

function stopDragTrack(): void {
  window.removeEventListener('mousemove', onGridPointerMove)
  window.removeEventListener('mouseup', onGridPointerUp)
  // 拖拽链路的唯一收尾口：松手、切视图放弃框选、组件卸载都会走到这里，
  // 自动滚动必须一起停，否则会留下一个没人管的全局 rAF 循环。
  stopBandAutoScroll()
}

function onGridPointerMove(e: MouseEvent): void {
  const st = dragStart
  if (!st) return
  // 鼠标移出窗口后松手收不到 mouseup：用 buttons 兜底，否则拖拽状态会卡住
  // （自动滚动由 rAF 驱动、不会派发 mousemove，所以这条兜底不会被它误判成「松手」）
  if (dragging && e.buttons === 0) return onGridPointerUp()

  // 指针坐标只在这里刷新：rAF 循环读它算热区/速度，两者不会互相打架
  pointerX = e.clientX
  pointerY = e.clientY

  if (!dragging) {
    if (Math.abs(e.clientX - st.x) < DRAG_THRESHOLD && Math.abs(e.clientY - st.y) < DRAG_THRESHOLD) return
    // 起点在卡片上、且没按 Ctrl → 拖素材去文件夹；
    // 其余情况（空白处拖动、Ctrl+拖动）仍是框选，与既有交互保持一致
    // 回收站里的卡片不允许拖去文件夹（那会把 `.trash` 里的文件搬回正常目录，绕过还原逻辑）
    if (st.onCard && !st.additive && st.cardId != null && !inTrash.value) {
      dragMode = 'move'
      startMoveDrag(st.cardId)
    } else {
      // 框选只在瀑布视图做（列表视图行高固定，用 Ctrl 点选即可）
      if (view.value !== 'masonry') {
        dragStart = null
        stopDragTrack()
        return
      }
      dragMode = 'band'
    }
    dragging = true
  }

  if (dragMode === 'move') {
    // 拖素材进文件夹不需要自动滚动（ghost 跟着指针走），顺手把可能还在跑的框选滚动停掉
    stopBandAutoScroll()
    ghostPos.value = { x: e.clientX, y: e.clientY }
    assets.setDragOver(folderIdAt(e.clientX, e.clientY))
    return
  }

  // 起点同样用锚死的内容坐标，理由见 `dragStart.ax/ay` 的注释
  const anchor = st.ax != null && st.ay != null ? { x: st.ax, y: st.ay } : toLocal(st.x, st.y)
  if (!anchor) return
  const rect = bandRect(anchor.x, anchor.y, e.clientX, e.clientY)
  if (!rect) return
  band.value = rect
  bandHits.value = hitsInRect(rect)
  // 拖到上下边缘热区就开滚；指针一离开热区，下一帧 autoScrollFrame 会自己停掉
  startBandAutoScroll()
}

/**
 * 落在这个框里的卡片 id（语义与改造前的「对全量 placed 做矩形相交」**完全一致**）。
 *
 * 两步：① `findRange(layout, y1, y2, 0, ∞)` 取出「垂直方向可能相交」的连续区间；
 * ② 在区间内做完整的四边相交判定（x 与 y 都要比 —— `maxBottoms` 是前缀最大值，
 * 一张超长卡片会让区间比真实交集宽，所以不能省掉逐条的 y 判定）。
 */
function hitsInRect(rect: { x1: number; y1: number; x2: number; y2: number }): number[] {
  const idx = layout.value
  if (idx.n === 0) return []
  const [s, e] = findRange(idx, rect.y1, rect.y2, 0, Number.MAX_SAFE_INTEGER)
  const out: number[] = []
  for (let i = s; i < e; i++) {
    const p = idx.placed[i]
    if (!p) continue
    if (p.x < rect.x2 && rect.x1 < p.x + p.w && p.y < rect.y2 && rect.y1 < p.y + p.h) out.push(p.it.id)
  }
  return out
}


function onGridPointerUp(): void {
  stopDragTrack()
  const st = dragStart
  const mode = dragMode
  dragStart = null
  dragMode = null
  if (!st) return

  if (dragging) {
    dragging = false
    suppressClickUntil = Date.now() + 200
    if (mode === 'move') {
      const target = assets.dragOverFolderId
      const ids = assets.dragIds.slice()
      endMoveDrag()
      if (target != null) void assets.bulkMove(target, ids)
      return
    }
    const ids = bandHits.value.slice()
    band.value = null
    bandHits.value = []
    // Ctrl 拖拽 = 追加选择；普通拖拽 = 替换选择
    void assets.selectMany(ids, st.additive)
    return
  }
  // 没有位移就是一次点击：起点在卡片上交给卡片处理，起点在空白处则取消选择
  if (!st.onCard && !st.additive) assets.clearSelection()
}

/**
 * 布局变了 → 框选中的命中集补算一次。
 *
 * `band` 存的是内容坐标，布局一变（图片实测比例回写、续页追加、列数变化），
 * 同一个矩形覆盖到的卡片就可能不是原来那批了。自动滚动时每帧都会重算（见 `autoScrollFrame`），
 * 但「鼠标停着不动、只是布局自己变了」没有别的触发点，所以在这里补上。
 * 只认 band 模式：拖素材（move）与不在拖拽时都不该碰 `bandHits`。
 */
watch(layout, () => {
  const rect = band.value
  if (!dragging || dragMode !== 'band' || !rect) return
  bandHits.value = hitsInRect(rect)
})

// ==================== 拖动素材到文件夹 ====================
/** ghost 跟随鼠标的位置（视口坐标） */
const ghostPos = ref<{ x: number; y: number } | null>(null)

/** ghost 上的缩略图取被拖的第一项 */
const ghostThumb = computed(() => {
  const first = assets.items.find((i) => i.id === assets.dragIds[0])
  return first?.content_hash ? assets.thumbUrl(first.content_hash) : ''
})

/**
 * 进入拖动状态。素材的「选中集合」与「本次要拖走的集合」不一定相同：
 * 拖的是已选中的一张 → 整批一起走；拖的是没选中的一张 → 只拖它自己（并让它成为唯一选中项，
 * 否则底部悬浮条显示的操作对象与眼前被拖走的图片对不上）。
 */
function startMoveDrag(cardId: number): void {
  const multi = assets.isSelected(cardId) && assets.selectedCount > 1
  const ids = multi ? assets.selectedIds.slice() : [cardId]
  if (!multi) void assets.select(cardId)
  // 全部来自同一个文件夹才算「原地」；跨目录多选时源不唯一，任何文件夹都是有效落点
  const folders = new Set(ids.map((id) => assets.items.find((i) => i.id === id)?.folder_id ?? -1))
  assets.beginDragMove(ids, folders.size === 1 ? [...folders][0] : null)
  ghostPos.value = { x: 0, y: 0 }
  document.body.classList.add('drag-moving')
}

function endMoveDrag(): void {
  ghostPos.value = null
  assets.endDragMove()
  document.body.classList.remove('drag-moving')
}

/** 视口坐标落在哪个侧栏文件夹上（ghost 已设 pointer-events: none，不会挡住命中） */
function folderIdAt(x: number, y: number): number | null {
  const el = document.elementFromPoint(x, y) as HTMLElement | null
  const raw = el?.closest<HTMLElement>('.side-item[data-folder-id]')?.dataset.folderId
  return raw ? Number(raw) : null
}

/** 卡片点击：Ctrl 切换单项，普通点击单选；框选/拖拽刚结束时忽略这一次 click */
function onCardClick(it: StashAssetRow, e: MouseEvent): void {
  if (Date.now() < suppressClickUntil) return
  if (e.ctrlKey || e.metaKey) void assets.toggleSelect(it.id)
  else void assets.select(it.id)
}

/**
 * 双击 = 中栏浮层放大预览（用户拍板：单击保持「选中 + 右侧详情」不变）。
 * 双击之前的那两次单击会先把素材选中，所以浮层打开时右侧信息栏显示的就是它 —— 刻意的。
 * 拖拽刚结束的一小段时间内不响应（suppressClickUntil），避免拖完松手被当成双击。
 */
function onCardDblClick(it: StashAssetRow): void {
  if (Date.now() < suppressClickUntil) return
  assets.openPreview(it.id)
}

// ==================== 右键菜单 ====================
const menu = ref<{ x: number; y: number } | null>(null)
const menuConfirm = ref(false)
const menuHoverStar = ref(0)

/**
 * 右键菜单星标是否点亮：悬停预览优先，未悬停时用选中项的公共评分（0 = 全部未评分）。
 * 关态必须同时给出 stroke，否则 `fill: none` + 无描边 = 整颗星不可见（与详情页不一致）。
 */
const menuStarOn = (n: number): boolean => n <= (menuHoverStar.value || assets.selectedRating)

/**
 * 把菜单夹进视口：**先按鼠标坐标画，再量一次真实尺寸往回夹**。
 *
 * ⚠️ 为什么不再用「预留一个最大高度常数」算（448 → 532 那个方案已被实测否决）：
 * 菜单有 4 种高度 —— 多选 263 / 单选常态 380 / 单选+删除确认 455（单位 px，1282×822 实测）。
 * 常数法必然二选一地出错：
 *   - 按最高态预留（532）→ 矮态被顶到屏幕上半部，多选态离鼠标 273px，看着像「菜单凭空出现在别处」；
 *   - 按常态预留（448）→ 最高态下半截被裁掉。
 * 实测尺寸后再夹，任何状态都**既不裁也不飘**，将来再加菜单项也不必回来改常数。
 *
 * `nextTick` 里量：此时 DOM 已 patch、浏览器尚未绘制（微任务早于 paint），
 * 所以用户看不到「先出现在鼠标处再跳上去」的闪动。不用 `visibility` 之类先藏后显的抖动方案。
 */

/** 量不到菜单尺寸时的兜底：最高态 455.4 + 6 留白 —— 刚好装下「展开删除确认」，**别改回 532** */
const MENU_FALLBACK_H = 462
/** 菜单宽度是 CSS 里写死的 212px（`main.css` 的 `.ctx-menu`），兜底时用它 */
const MENU_FALLBACK_W = 212

function clampMenu(): void {
  const m = menu.value
  if (!m) return
  const el = document.querySelector<HTMLElement>('.ctx-menu')
  const pad = 6
  // 元素还没挂上时按兜底常数夹：宁可保守一点，也不能让菜单跑出视口
  const w = el ? el.offsetWidth : MENU_FALLBACK_W
  const h = el ? el.offsetHeight : MENU_FALLBACK_H
  const x = Math.min(Math.max(pad, m.x), Math.max(pad, window.innerWidth - w - pad))
  const y = Math.min(Math.max(pad, m.y), Math.max(pad, window.innerHeight - h - pad))
  if (x !== m.x || y !== m.y) menu.value = { x, y }
}

function onCardContext(e: MouseEvent, it: StashAssetRow): void {
  e.preventDefault()
  e.stopPropagation()
  menuConfirm.value = false
  menuHoverStar.value = 0
  // 右键的卡片若不在选中集合里 → 先把它单独选中；已在集合里 → 保持整批
  if (!assets.isSelected(it.id)) void assets.select(it.id)
  // 先落在鼠标处（只挡住负坐标，避免第一帧跑到窗口外），下一帧按实测尺寸夹（见 clampMenu）
  menu.value = { x: Math.max(6, e.clientX), y: Math.max(6, e.clientY) }
  void nextTick(clampMenu)
}

/**
 * 展开「删除确认」块。确认块比「删除」那一行高约 76px，菜单会从 380 长到 455 ——
 * 所以这里必须**再夹一次**，否则贴着窗口底边展开时最后两个按钮会被裁掉。
 */
function openMenuConfirm(): void {
  menuConfirm.value = true
  void nextTick(clampMenu)
}

function closeMenu(): void {
  menu.value = null
  menuConfirm.value = false
  menuHoverStar.value = 0
}

async function menuRate(n: number): Promise<void> {
  await assets.bulkRate(assets.selectedRating === n ? 0 : n)
  closeMenu()
}

async function menuFav(): Promise<void> {
  await assets.bulkFav(!assets.selectedAllFav)
  closeMenu()
}

// ==================== 复制 / 粘贴源文件 ====================
async function menuCopy(): Promise<void> {
  const ids = assets.selectedIds.slice()
  closeMenu()
  await assets.copySelection(ids)
}

/**
 * 导出选中的素材**副本**到用户选的目录。框选 / Ctrl 多选后右键即可批量导出。
 *
 * 目录对话框由主进程弹（渲染层拿不到系统对话框）；用户取消时 `data === null`，
 * 这里**不提示** —— 主动取消不该被通知一次“导出 0 个”。
 *
 * 进度走 `export:progress` 事件（App 的浮层读 `assets.exporting`）。
 * 无论成败都要在 finally 里把它清掉，否则浮层会一直挂在那儿。
 */
async function menuExport(): Promise<void> {
  const ids = assets.selectedIds.slice()
  closeMenu()
  if (!ids.length) return

  assets.exporting = { done: 0, total: ids.length }
  try {
    const r = await window.stash.asset.exportTo(ids)
    if (!r.ok) {
      assets.notify('error', `导出失败：${r.error ?? '未知错误'}`)
      return
    }
    const d = r.data
    if (!d) return // 用户取消了目录选择

    const renamed = d.renamed ? `，${d.renamed} 个因重名已改名` : ''
    const failed = d.failed.length ? `，${d.failed.length} 个失败` : ''
    if (d.exported === 0 && d.failed.length > 0) {
      assets.notify('error', `导出失败：${d.failed.length} 个文件都没能复制`)
      return
    }
    assets.notify('info', `已导出 ${d.exported} 个文件${renamed}${failed}`)
  } finally {
    assets.exporting = null
  }
}

async function menuPaste(): Promise<void> {
  const target = assets.query.folderId
  closeMenu()
  await assets.pasteInto(target)
}

// ==================== 用默认应用打开 / 系统文件夹定位 / 跳到库内文件夹 ====================
/**
 * 取「当前单选的那一张」。
 *
 * 为什么现查而不是在 `onCardContext` 时缓存：菜单是右键那一刻的快照，而用户真正点下去时
 * 列表可能已经被后台刷新 / 外部文件变动整体替换过一批（`items` 是替换式赋值）。
 * 先查一次，查不到就明确提示，而不是拿一个可能已失效的 id 去问主进程。
 */
function ctxSingleRow(): StashAssetRow | null {
  const id = assets.selectedId ?? assets.selectedIds[0]
  if (id == null) return null
  return assets.items.find((x) => x.id === id) ?? null
}

/**
 * ① 用系统默认应用打开（等价于在资源管理器里双击该文件）。
 *
 * 后端 `shell:open` 走 `shell.openPath`，两种失败形态都要翻成中文，否则用户点完毫无反馈：
 *   - 文件已被外部删除 → 抛 `ERR_ASSET_MISSING` → `ok:false`；
 *   - 系统没有该类型的默认程序 → **不抛错**，把 Windows 的原文案放进 `data.error`、
 *     `data.opened=false`（原因只有系统知道，原样透出比我们瞎猜准确）。
 */
async function menuOpenWithShell(): Promise<void> {
  const it = ctxSingleRow()
  closeMenu()
  if (!it) {
    assets.notify('error', '找不到该素材（列表可能刚刚刷新过），请重新选中后再试')
    return
  }
  const r = await window.stash.shell.open(it.id)
  if (!r.ok) {
    assets.notify('error', `打开失败：${assetErrText(r.error)}`)
    return
  }
  if (r.data && r.data.opened === false) {
    assets.notify('error', `打开失败：${r.data.error || '系统没有为该文件类型关联默认程序'}`)
  }
}

/**
 * ② 在 Windows 资源管理器里定位该文件（`explorer /select` 语义）。
 * 与 ③ 的区别：这条去的是**系统文件夹**，③ 去的是软件自己的库内文件夹。
 *
 * 只判 `ok`：主进程的 `revealAsset` 恒返回 `{ revealed: true }`（`shell.showItemInFolder`
 * 没有返回值、失败也不抛异常），所以「系统拒绝了请求」那种分支根本到不了 ——
 * 以前这里留了一句 `data.revealed === false` 的提示，是**永远不执行的死代码**，已删。
 * 真正的失败形态只有一种：文件已不在磁盘上 → `assetAbsPath` 抛 `ERR_ASSET_MISSING` → `ok:false`。
 */
async function menuRevealInShell(): Promise<void> {
  const it = ctxSingleRow()
  closeMenu()
  if (!it) {
    assets.notify('error', '找不到该素材（列表可能刚刚刷新过），请重新选中后再试')
    return
  }
  const r = await window.stash.shell.reveal(it.id)
  if (!r.ok) {
    assets.notify('error', `定位文件失败：${assetErrText(r.error)}`)
  }
}

/**
 * ③ 跳到**库内**该素材所在的文件夹（软件自己的文件夹树，不是资源管理器）。
 *
 * 必须保证跳过去**真的能看见这张素材**，否则用户只会得出「点了没反应」的结论：
 *   ① `lib.expandTo(folder.path)` 展开全部祖先层 —— 折叠着的话侧栏里连目标那一行都渲染不出来；
 *   ② 清掉会把它挡在外面的筛选（关键词 / 标签 / 类型 / 评分 / 喜欢）——
 *      **排序不动**：排序只影响先后，不影响「能不能看见」，动它等于擅自改用户偏好；
 *   ③ 定位 + 走 store 现有的 `refresh()` 重新拉列表（不另开一条查询路径）；
 *   ④ 显式重新选中，让右侧详情栏跟着回来。
 * `folder_id` 在 `lib.folderById` 里查不到 = 索引与列表不同步（脏数据），
 * 这种情况必须明说，不能静默失败。
 */
async function menuGotoFolder(): Promise<void> {
  const it = ctxSingleRow()
  closeMenu()
  if (!it) {
    assets.notify('error', '找不到该素材（列表可能刚刚刷新过），请重新选中后再试')
    return
  }
  const folder = lib.folderById.get(it.folder_id)
  if (!folder) {
    assets.notify('error', `找不到「${it.name}」所在的文件夹（索引可能已过期），请重新打开库后再试`)
    return
  }
  // 清筛选前先记一笔：真清掉了要跟用户说一声，否则「搜索框自己空了」会让人莫名其妙
  const hadFilter = assets.activeFilterCount > 0 || assets.query.tagId != null
  // ① 展开祖先层级
  lib.expandTo(folder.path)
  // ② 清掉会遮挡它的筛选（文件夹定位 + 排序保留）
  assets.query.tagId = null
  assets.clearFilters()
  // ③ 定位到该文件夹：侧栏 active、工具栏标题、列表查询读的都是这一个字段
  assets.query.folderId = folder.id
  await assets.refresh()
  // ④ 重新选中它（refresh 只在「原选中项已不在列表里」时才清选中，这里显式重选更稳）
  if (!assets.items.some((x) => x.id === it.id)) {
    assets.notify('error', `已跳到「${folder.name}」，但列表里找不到「${it.name}」（可能已被移动或删除）`)
    return
  }
  await assets.select(it.id)
  // ⑤ 侧栏那一行滚进视口：文件夹多到要滚动时，跳过去可能出现「列表对了、侧栏里却看不到它高亮」
  //    （点文件夹的常规路径不会有这问题——那行本来就是用户自己点出来的）。
  //    用 `block: 'nearest'`：已经在视口内就一动不动，不会平白把侧栏滚一下。
  await nextTick()
  document
    .querySelector<HTMLElement>(`.side-item[data-folder-id="${folder.id}"]`)
    ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  if (hadFilter) {
    assets.notify('info', `已跳到「${folder.name}」，并清除了会挡住这张素材的搜索/筛选条件`)
  }
}

// ==================== 重命名素材 ====================
const renameOpen = ref(false)
const renameTarget = ref<{ id: number; name: string } | null>(null)
const renameValue = ref('')
const renameInput = ref<HTMLInputElement | null>(null)

/** 后端错误码 → 人话 */
const ASSET_ERR: Record<string, string> = {
  ERR_EMPTY_NAME: '文件名不能为空',
  ERR_INVALID_NAME: '含非法字符（\\ / : * ? " < > |）或为系统保留名，也不能以点或空格结尾',
  ERR_EXT_CHANGED: '不能修改文件扩展名',
  // 重名不再报错（会自动加 ` (n)`），这条是兜底：万一哪天后端又改成拒绝，提示也得能读懂
  ERR_ASSET_EXISTS: '该文件夹下已存在同名文件',
  ERR_ASSET_MISSING: '磁盘上找不到该文件，请重新打开库以同步',
  // 该文件正被占用（缩略图生成中 / 预览播放 / 其它程序读取）→ rename 被系统拒绝
  ERR_FOLDER_BUSY: '该文件正被占用（可能正在预览/播放，或被其它程序读取），请稍后重试',
  ERR_ASSET_NOT_FOUND: '素材不存在（可能已被外部删除）'
}
function assetErrText(code?: string): string {
  return ASSET_ERR[code ?? ''] ?? String(code ?? '未知错误')
}

/** 扩展名在弹窗里单独显示（不可编辑），让「改不了后缀」这件事一眼可见 */
const renameExt = computed(() => {
  const n = renameTarget.value?.name ?? ''
  const i = n.lastIndexOf('.')
  return i > 0 ? n.slice(i) : ''
})
/** 输入框里只编辑主名，避免用户把后缀删掉后才被拒 */
const renameBase = ref('')

function openRenameDialog(): void {
  const id = assets.selectedId ?? assets.selectedIds[0]
  const it = assets.items.find((x) => x.id === id)
  closeMenu()
  // 重命名一次只针对一个文件，多选时不给入口
  if (!it || assets.selectedCount > 1) return
  renameTarget.value = { id: it.id, name: it.name }
  renameBase.value = renameExt.value ? it.name.slice(0, it.name.length - renameExt.value.length) : it.name
  renameOpen.value = true
  nextTick(() => {
    renameInput.value?.focus()
    renameInput.value?.select()
  })
}

async function confirmRename(): Promise<void> {
  const t = renameTarget.value
  if (!t) return
  const base = renameBase.value.trim()
  if (!base) {
    assets.notify('error', '文件名不能为空')
    return
  }
  const name = base + renameExt.value
  if (name === t.name) {
    renameOpen.value = false
    return
  }
  const r = await window.stash.asset.rename(t.id, name)
  if (!r.ok) {
    assets.notify('error', `重命名失败：${assetErrText(r.error)}`)
    return
  }
  const finalName = r.data?.name ?? name
  const from = r.data?.renamedFrom
  renameOpen.value = false
  renameTarget.value = null
  // keepDepth：改名只动这一行，用户可能正在第 N 屏改一串文件，回顶等于打断工作流
  await assets.refresh({ keepDepth: true })
  // name / rel_path 都变了，详情栏要重拉（用 loadDetail，别动用户的多选状态）
  await assets.loadDetail(t.id)
  // 目标名被占用时后端会自动加 ` (n)`，必须把最终名字说出来，
  // 否则用户看到卡片上的名字跟自己输入的不一样，会以为改错了。
  assets.notify(
    'info',
    from ? `「${from}」已存在，已重命名为「${finalName}」` : `已重命名为「${finalName}」`
  )
}

function closeRename(): void {
  renameOpen.value = false
  renameTarget.value = null
}

// ==================== 移动 / 删除弹窗（右键菜单与底部悬浮条共用） ====================
const moveOpen = ref(false)
const moveTarget = ref<number | null>(null)
const deleteOpen = ref(false)
/** 回收站：彻底删除选中项 / 清空回收站 的确认弹窗 */
const purgeOpen = ref(false)
const emptyTrashOpen = ref(false)

const moveRows = computed(() =>
  lib.folders
    .slice()
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((f) => ({ ...f, indent: f.path.split('/').length - 1 }))
)

function openMoveDialog(): void {
  closeMenu()
  moveTarget.value = null
  moveOpen.value = true
}

function openDeleteDialog(): void {
  closeMenu()
  deleteOpen.value = true
}

// —— 压缩（原地替换原文件，不可逆）——
// 对话框自己从 store 读选中集，这里只需要管开关
const compressOpen = ref(false)
function openCompressDialog(): void {
  closeMenu() // 右键菜单进来的：菜单必须先收掉，否则会压在对话框上
  compressOpen.value = true
}

async function confirmMove(): Promise<void> {
  const t = moveTarget.value
  if (t == null) return
  moveOpen.value = false
  await assets.bulkMove(t)
}

/**
 * 删除确认 —— 右键菜单的「删除」与底部批量条的确认共用这一个入口。
 *
 * ⚠️ `closeMenu()` 不能省：素材删掉之后行已经不存在了，菜单却会**留在原地**，
 * 上面还写着「删除选中的 N 项？」（此时 N 已经归零），只能点空白处才消失 ——
 * 这就是用户截图报的那个 bug。菜单里其它动作（评分/喜欢/复制/粘贴/重命名/压缩/移动）
 * 都在各自入口收过菜单，唯独这条漏了。
 */
async function confirmDelete(): Promise<void> {
  deleteOpen.value = false
  closeMenu()
  // 右键菜单的确认块复用同一个入口：普通视图 = 移入回收站；回收站视图 = 彻底删除
  if (inTrash.value) await assets.bulkPurge()
  else await assets.bulkDelete()
}

// —— 回收站操作 ——
function menuRestore(): void {
  closeMenu()
  void assets.bulkRestore()
}

function openPurgeDialog(): void {
  closeMenu()
  purgeOpen.value = true
}

async function confirmPurge(): Promise<void> {
  purgeOpen.value = false
  closeMenu()
  await assets.bulkPurge()
}

function openEmptyTrash(): void {
  emptyTrashOpen.value = true
}

async function confirmEmptyTrash(): Promise<void> {
  emptyTrashOpen.value = false
  await assets.emptyTrash()
}

// ==================== 全局按键 / 点击 ====================
/** 焦点在输入框里时不抢快捷键（否则 Ctrl+V 会被我们截胡，用户没法往输入框粘贴文字） */
function isTextInput(el: EventTarget | null): boolean {
  const t = el as HTMLElement | null
  if (!t || !t.tagName) return false
  return t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable
}

function onKeyDown(e: KeyboardEvent): void {
  // Ctrl/⌘ + C / V：复制 / 粘贴素材源文件
  if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    if (isTextInput(e.target)) return
    const k = e.key.toLowerCase()
    if (k === 'c' && assets.selectedCount > 0) {
      e.preventDefault()
      void assets.copySelection()
      return
    }
    if (k === 'v') {
      e.preventDefault()
      if (inTrash.value) return // 回收站里不粘贴导入（落点会是隐藏的「未分类」）
      void assets.pasteInto(assets.query.folderId)
      return
    }
    return
  }

  if (e.key !== 'Escape') return
  /**
   * 焦点在输入框 / 可编辑区里时，Esc 归那个控件自己处理，绝不能再往下走。
   *
   * 为什么（用户可见的坑）：详情栏的提示词 textarea（`@keydown.esc="cancelNote"`）和
   * 标签输入（`@keyup.esc="closeTagInput"`）都会自己吃掉 Esc，但**没有** stopPropagation；
   * 事件继续冒泡到这个挂在 window 上的处理器，于是照旧落到末尾的 `clearSelection()` ——
   * 选中项与右侧详情一起被清空，正在编辑的草稿随组件销毁而丢失。
   *
   * 为什么不像 SettingsPanel / PreviewStage / BatchBar 那样在捕获阶段 stopPropagation：
   * 那三处是**自己**挡住自己面板里的 Esc；而详情栏是独立组件，本组件不该依赖它去补一行
   * 「记得阻止冒泡」。判据放在消费方（这里），以后新加任何输入框都自动受保护。
   *
   * 副作用（明确接受）：搜索框里按 Esc 不再"顺手清空多选"—— 那本来也不是它该干的事，
   * 搜索框右侧有自己的 ✕。
   */
  if (isTextInput(e.target)) return
  if (renameOpen.value) return closeRename()
  if (chipMenu.value) return void (chipMenu.value = null)
  if (importMenuOpen.value) return closeImportMenu()
  if (menu.value) return closeMenu()
  if (moveOpen.value) return void (moveOpen.value = false)
  if (deleteOpen.value) return void (deleteOpen.value = false)
  assets.clearSelection()
}

// ==================== 拖文件进窗口 → 导入到当前文件夹 ====================
// 监听挂在 window 上：一方面「拖到瀑布界面任意位置」都能命中，
// 另一方面必须全局 preventDefault，否则 Chromium 会把窗口导航到被拖进来的文件。
const dropActive = ref(false)
let dropDepth = 0

function hasFiles(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes('Files')
}

function onDragEnter(e: DragEvent): void {
  if (!hasFiles(e)) return
  e.preventDefault()
  dropDepth++
  dropActive.value = true
}

function onDragOver(e: DragEvent): void {
  if (!hasFiles(e)) return
  // 不 preventDefault 的话浏览器不会派发 drop
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
}

function onDragLeave(e: DragEvent): void {
  if (!hasFiles(e)) return
  dropDepth = Math.max(0, dropDepth - 1)
  if (dropDepth === 0) dropActive.value = false
}

async function onDrop(e: DragEvent): Promise<void> {
  dropDepth = 0
  dropActive.value = false
  if (!hasFiles(e)) return
  e.preventDefault()
  if (inTrash.value) return // 回收站视图不接受拖入导入
  const files = Array.from(e.dataTransfer?.files ?? [])
  // Electron 32 起 File.path 已移除，路径只能从 webUtils 拿
  const paths = files.map((f) => window.stash.pathForFile(f)).filter(Boolean)
  if (!paths.length) return
  // 同样不传 mode：跟着设置走（见 importFiles 的注释）
  await window.stash.import.files({ paths, folderId: assets.query.folderId })
  void lib.loadMeta()
}

/** 点击菜单以外的任何地方都关闭右键菜单 / 芯片下拉 */
function onWindowMouseDown(e: MouseEvent): void {
  const t = e.target as HTMLElement
  // 排除触发芯片本身：它有自己「再点一次收起」的 toggle 逻辑，
  // 若在 mousedown 就关掉，紧接着的 click 又会把它打开，看着像点了没反应。
  if (chipMenu.value && !t.closest('.chip-menu') && !t.closest('.chip-menu-trigger')) chipMenu.value = null
  if (menu.value && !t.closest('.ctx-menu')) closeMenu()
  // 导入下拉：触发按钮自己带 toggle 逻辑，所以排除整个 `.import-wrap`
  // （含按钮与弹层）—— 否则 mousedown 先关、紧接着的 click 又开，看着像点了没反应。
  if (importMenuOpen.value && !t.closest('.import-wrap')) closeImportMenu()
}

// ==================== 调试出口（冒烟读，生产无害）====================
/**
 * 一份只读快照，供 `--smoke-vscroll` 读（设计 §4.8）。
 *
 * 为什么必须有它：窗口化之后「DOM 节点数 ≠ 数据条数」。靠 `querySelectorAll('.masonry-card')`
 * 既慢又会随滚动变化，而 M1/M6/M8 要断的是**布局真相**（窗口区间、总高、单调性、锚点），
 * 这些只能从组件内部拿。纯函数、无副作用，所以生产构建保留。
 */
function vsSnapshot(): StashVsDebug | null {
  const el = gridWrap.value
  const idx = layout.value
  if (!el) return null
  const [start, end] = winRange.value
  const top = vpTop.value
  const bottom = top + viewportH.value

  let monotonic = true
  let maxBottom = 0
  let coverMiss = 0
  for (let i = 0; i < idx.n; i++) {
    const t = idx.tops[i]
    if (i > 0 && (t < idx.tops[i - 1] || idx.maxBottoms[i] < idx.maxBottoms[i - 1])) monotonic = false
    const h = idx.placed.length ? idx.placed[i].h : idx.rowH || LIST_ROW_H
    const b = t + h
    if (b > maxBottom) maxBottom = b
    // 覆盖自检：与视口相交却落在窗口区间之外 = findRange 少渲染了（M8 的核心断言）
    if (t < bottom && b > top && (i < start || i >= end)) coverMiss++
  }
  // 列表视图的 total 含上下内边距，不能直接和「最长底边」比 —— 按视图各自的口径算期望值
  const expected = idx.rowH > 0 ? LIST_PAD_TOP + idx.n * idx.rowH + LIST_PAD_BOTTOM : maxBottom

  return {
    n: idx.n,
    dataTotal: assets.total,
    total: idx.total,
    start,
    end,
    rendered: end - start,
    vpTop: Math.round(top),
    vpBottom: Math.round(bottom),
    scrollTop: Math.round(el.scrollTop),
    clientHeight: el.clientHeight,
    cols: cols.value,
    cardW: Math.round(cardW.value),
    anchorId,
    anchorOffset: Math.round(anchorOffset),
    monotonic,
    maxDiff: Math.abs(idx.total - expected),
    coverMiss,
    view: view.value,
    // 选中态走数据态：已提交选中 ∪ 当前框选实时命中（bandHits）；按**内容/列表顺序**（顶部在前）输出，
    // 与视觉上的自上而下一致。不读 DOM 的 `.selected` 节点（虚拟窗口外节点已卸载）。
    selIds: (() => {
      const set = new Set<number>([...assets.selectedIds, ...bandHits.value])
      const ordered = assets.items.filter((it) => set.has(it.id)).map((it) => it.id)
      for (const id of set) if (!ordered.includes(id)) ordered.push(id)
      return ordered
    })()
  }
}

function installVsDebug(): void {
  window.__vsDebug = vsSnapshot
}

function uninstallVsDebug(): void {
  delete window.__vsDebug
}
</script>

<template>
  <main class="gallery">
    <div class="toolbar">
      <div class="toolbar-head">
        <h1>{{ title }}</h1>
        <span class="total">
          <template v-if="filtering">{{ fmtCount(assets.total) }} / {{ fmtCount(scopeTotal) }} 个匹配</template>
          <template v-else>{{ fmtCount(assets.total) }} 个文件</template>
        </span>
        <div class="toolbar-actions">
          <!--
            查找重复：打开「重复与相似图片」弹窗（见 SimilarModal.vue）。
            角标 = 本次会话里还没处理的重复组数；没扫过 / 没有重复时不显示。
          -->
          <button
            v-if="!inTrash"
            type="button"
            class="dup-entry"
            data-dup-entry
            :title="similarScopeKey == null ? '检测全库的重复与相似图片' : '检测当前文件夹（含子文件夹）的重复与相似图片'"
            @click="openSimilar"
          >
            <svg viewBox="0 0 16 16" fill="none"><rect x="1.8" y="4.4" width="8.6" height="8.6" rx="2.2" stroke="currentColor" stroke-width="1.3" /><path d="M5.6 4.4V3.8A1.4 1.4 0 0 1 7 2.4h5.6a1.4 1.4 0 0 1 1.4 1.4V9.4a1.4 1.4 0 0 1-1.4 1.4h-.6" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" /></svg>
            查找重复
            <span v-if="similar.pendingGroups > 0 && similar.scopeFolderId === similarScopeKey" class="dup-badge" data-dup-badge>{{ similar.pendingGroups }}</span>
          </button>
          <!--
            「导入」= 下拉触发器。点开有「导入文件 / 导入文件夹」两项。
            `.import-wrap` 自己带 `-webkit-app-region: no-drag`（外壳是无边框窗口，
            祖先一旦是拖拽区，弹层里的点击会被当成拖窗口而点不动）。
          -->
          <div v-if="!inTrash" class="import-wrap" :class="{ open: importMenuOpen }">
            <button
              class="import-btn"
              title="导入文件或文件夹到当前文件夹"
              :aria-expanded="importMenuOpen"
              aria-haspopup="menu"
              @click="toggleImportMenu"
            >
              <svg viewBox="0 0 12 12" fill="none"><path d="M6 1.8v6M3.4 5.4L6 8l2.6-2.6M2 10.4h8" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" /></svg>
              导入
              <svg class="caret" viewBox="0 0 12 12" fill="none"><path d="M3.4 4.9L6 7.5l2.6-2.6" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" /></svg>
            </button>
            <div v-if="importMenuOpen" class="import-menu" role="menu">
              <button class="import-menu-item" role="menuitem" title="选择文件导入到当前文件夹" @click="pickImportFiles">
                <svg viewBox="0 0 12 12" fill="none"><path d="M7.4 1.8H3.8a1 1 0 0 0-1 1v6.4a1 1 0 0 0 1 1h4.4a1 1 0 0 0 1-1V3.6z" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round" /><path d="M7.3 1.9v1.8h1.9" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round" /></svg>
                导入文件
              </button>
              <button class="import-menu-item" role="menuitem" title="选择文件夹导入到当前文件夹（保留子目录结构）" @click="pickImportFolder">
                <svg viewBox="0 0 12 12" fill="none"><path d="M1.6 4.2V3.1a1 1 0 0 1 1-1h2l1 1.1h3.8a1 1 0 0 1 1 1v.1" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round" /><path d="M1.6 4.5h8.8a.6.6 0 0 1 .6.7l-.7 3.9a1 1 0 0 1-1 .8H2.7a1 1 0 0 1-1-.8l-.7-3.9a.6.6 0 0 1 .6-.7z" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round" /></svg>
                导入文件夹
              </button>
            </div>
          </div>
          <!-- 回收站视图：清空回收站（彻底删除，二次确认） -->
          <button
            v-if="inTrash && lib.counts.trashed > 0"
            class="w-btn small danger"
            data-empty-trash
            title="彻底删除回收站中的全部素材"
            @click="openEmptyTrash"
          >
            清空回收站
          </button>
          <div class="viewtoggle">
            <button :class="{ on: view === 'masonry' }" title="瀑布视图" @click="view = 'masonry'">
              <svg viewBox="0 0 14 14" fill="currentColor"><rect x="1.6" y="1.6" width="4.6" height="6.6" rx="1.2" /><rect x="7.8" y="1.6" width="4.6" height="4.2" rx="1.2" /><rect x="1.6" y="9.8" width="4.6" height="2.6" rx="1.2" /><rect x="7.8" y="7.4" width="4.6" height="5" rx="1.2" /></svg>
            </button>
            <button :class="{ on: view === 'list' }" title="列表视图" @click="view = 'list'">
              <svg viewBox="0 0 14 14" fill="none"><path d="M2 3.5h10M2 7h10M2 10.5h10" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" /></svg>
            </button>
          </div>
        </div>

        <!--
          轻提示条（导入结果、批量操作回执）：浮在「标题 … 导入」这一行的中段。
          从前它是 `position: fixed` 吊在窗口底部居中的，正好压在底部悬浮批量条上（用户截图里的重叠）。
          这里绝对定位 + 不参与布局，所以既不挡批量条，也不会把下方的筛选芯片行推下去。
        -->
        <div
          v-if="assets.importNotice"
          class="notice-toast"
          :class="assets.importNotice.kind"
          title="点击关闭"
          data-notice
          @click="assets.importNotice = null"
        >
          {{ assets.importNotice.text }}
        </div>
      </div>
      <div class="chips">
        <button
          class="chip chip-ico chip-menu-trigger"
          data-chip="rating"
          :class="{ on: assets.query.rating > 0 || chipMenu?.key === 'rating' }"
          :title="ratingTitle"
          @click="openChipMenu('rating', $event)"
        >
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round">
            <path
              d="M8 1.7l1.93 3.91 4.32.63-3.13 3.05.74 4.3L8 11.56l-3.86 2.03.74-4.3L1.75 6.24l4.32-.63L8 1.7z"
              :fill="assets.query.rating > 0 ? 'currentColor' : 'none'"
            />
          </svg>
        </button>
        <button class="chip chip-ico" data-chip="fav" :class="{ on: assets.query.fav }" :title="favTitle" @click="toggleFav">
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round">
            <path
              d="M8 13.3S2.2 9.8 2.2 5.9c0-1.9 1.5-3.4 3.3-3.4 1.2 0 2.1.7 2.5 1.5.4-.8 1.3-1.5 2.5-1.5 1.8 0 3.3 1.5 3.3 3.4 0 3.9-5.8 7.4-5.8 7.4z"
              :fill="assets.query.fav ? 'currentColor' : 'none'"
            />
          </svg>
        </button>
        <button
          class="chip chip-ico chip-menu-trigger"
          data-chip="type"
          :class="{ on: assets.query.type != null || chipMenu?.key === 'type' }"
          :title="typeTitle"
          @click="openChipMenu('type', $event)"
        >
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">
            <g v-if="assets.query.type === 'image'" data-icon="image">
              <rect x="2.3" y="3" width="11.4" height="10" rx="1.9" />
              <circle cx="5.9" cy="6.4" r="1.1" fill="currentColor" stroke="none" />
              <path d="M4.3 11.8l2.3-2.8 1.9 2.2 1.5-1.6 2 2.2" />
            </g>
            <g v-else-if="assets.query.type === 'video'" data-icon="video">
              <rect x="2.3" y="3" width="11.4" height="10" rx="1.9" />
              <path d="M6.7 6.2l3.5 2.1-3.5 2.1z" fill="currentColor" stroke="none" />
            </g>
            <g v-else-if="assets.query.type === 'audio'" data-icon="audio">
              <path d="M2.7 6.9v2.2M5.3 4.5v7M8 2.7v10.6M10.7 5.1v5.8M13.3 6.9v2.2" />
            </g>
            <g v-else-if="assets.query.type === 'text'" data-icon="text">
              <path d="M4 2.7h5.1l3.2 3.2v7.4H4z" />
              <path d="M9.1 2.7v3.2h3.2M6.1 8.7h4M6.1 11h2.7" />
            </g>
            <g v-else-if="assets.query.type === 'file'" data-icon="file">
              <path d="M4.4 2.4h5l3.1 3.1v8.1H4.4z" />
              <path d="M9.4 2.4v3.1h3.1" />
            </g>
            <g v-else data-icon="all" fill="currentColor" stroke="none">
              <rect x="2.3" y="2.3" width="4.9" height="4.9" rx="1.4" />
              <rect x="8.8" y="2.3" width="4.9" height="4.9" rx="1.4" />
              <rect x="2.3" y="8.8" width="4.9" height="4.9" rx="1.4" />
              <rect x="8.8" y="8.8" width="4.9" height="4.9" rx="1.4" />
            </g>
          </svg>
        </button>
        <button
          class="chip chip-ico chip-menu-trigger"
          data-chip="sort"
          :class="{ on: chipMenu?.key === 'sort' }"
          :title="sortTitle"
          @click="openChipMenu('sort', $event)"
        >
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">
            <g v-if="assets.query.sort === 'imported_at'" data-icon="imported_at">
              <circle cx="8" cy="8" r="5.9" />
              <path d="M8 4.7V8l2.4 1.5" />
            </g>
            <g v-else-if="assets.query.sort === 'name'" data-icon="name">
              <path d="M3.2 11.9L6.2 4.3l3 7.6M4.4 9.6h3.6" />
            </g>
            <g v-else-if="assets.query.sort === 'size'" data-icon="size" fill="currentColor" stroke="none">
              <rect x="2.3" y="9.4" width="3.4" height="4.3" rx="1" />
              <rect x="6.3" y="6.6" width="3.4" height="7.1" rx="1" />
              <rect x="10.3" y="3.4" width="3.4" height="10.3" rx="1" />
            </g>
            <g v-else data-icon="rating">
              <path d="M8 2.6l1.6 3.25 3.59.52-2.6 2.53.62 3.57L8 10.75l-3.21 1.72.62-3.57-2.6-2.53 3.59-.52L8 2.6z" />
            </g>
          </svg>
        </button>
        <button
          class="chip chip-order"
          :title="assets.query.order === 'asc' ? '升序（点击切换）' : '降序（点击切换）'"
          :data-order="assets.query.order"
          @click="toggleOrder"
        >
          <svg viewBox="0 0 16 16" fill="none">
            <path
              :d="assets.query.order === 'asc' ? 'M8 13V3M4 7l4-4 4 4' : 'M8 3v10M4 9l4 4 4-4'"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </button>
        <button
          v-if="assets.activeFilterCount > 0"
          class="chip chip-clear"
          :data-count="assets.activeFilterCount"
          title="清除全部筛选条件"
          @click="clearAllFilters"
        >
          清除筛选 {{ assets.activeFilterCount }}
        </button>

        <div class="field-toggles">
          <div class="zoom-ctrl" :title="`卡片宽度 ${assets.viewZoom}px`">
            <svg class="zoom-icon" viewBox="0 0 12 12" fill="currentColor"><rect x="1.4" y="1.6" width="2.5" height="3.6" rx="0.8" /><rect x="4.75" y="1.6" width="2.5" height="3.6" rx="0.8" /><rect x="8.1" y="1.6" width="2.5" height="3.6" rx="0.8" /><rect x="1.4" y="6.8" width="2.5" height="3.6" rx="0.8" /><rect x="4.75" y="6.8" width="2.5" height="3.6" rx="0.8" /><rect x="8.1" y="6.8" width="2.5" height="3.6" rx="0.8" /></svg>
            <input v-model.number="assets.viewZoom" type="range" :min="VIEW_ZOOM_MIN" :max="VIEW_ZOOM_MAX" step="5" aria-label="瀑布视图缩放" />
            <svg class="zoom-icon" viewBox="0 0 12 12" fill="currentColor"><rect x="1.4" y="2.2" width="3.9" height="7.6" rx="1" /><rect x="6.7" y="2.2" width="3.9" height="7.6" rx="1" /></svg>
          </div>
          <span class="ft-label">显示</span>
          <button
            v-for="f in CARD_FIELDS"
            :key="f.key"
            class="chip chip-ft"
            :class="{ on: assets.cardFields[f.key] }"
            :title="`${assets.cardFields[f.key] ? '隐藏' : '显示'}${f.label}`"
            @click="assets.toggleCardField(f.key)"
          >
            {{ f.label }}
          </button>
        </div>
      </div>
    </div>

    <div
      ref="gridWrap"
      class="grid-wrap"
      :class="{ 'has-batchbar': assets.selectedCount > 0, 'has-totop': scrolledDown }"
      @scroll="onScroll"
      @mousedown="onGridPointerDown"
      @contextmenu.prevent
    >
      <!-- 瀑布视图 -->
      <!-- `height` 用布局算出的**精确**总高（不是估算），卡片绝对定位在窗口区间内 -->
      <div v-if="view === 'masonry'" ref="masonryEl" class="masonry" :style="{ height: masonryHeight + 'px' }">
        <div
          v-for="p in placedWindow"
          :key="p.it.id"
          class="card masonry-card"
          :data-id="p.it.id"
          :class="{
            selected: assets.isSelected(p.it.id) || bandHitSet.has(p.it.id),
            missing: p.it.missing,
            dragging: assets.dragIds.includes(p.it.id)
          }"
          :style="{ transform: `translate(${p.x}px, ${p.y}px)`, width: `${p.w}px`, height: `${p.h}px` }"
          @click="onCardClick(p.it, $event)"
          @dblclick="onCardDblClick(p.it)"
          @contextmenu="onCardContext($event, p.it)"
        >
          <div class="thumb" :style="{ height: `${p.thumb}px` }">
            <img
              v-if="p.it.content_hash"
              class="thumb-img"
              :src="assets.thumbUrl(p.it.content_hash)"
              loading="lazy"
              draggable="false"
              @error="onImgErr(p.it, $event)"
              @load="onImgLoad(p.it, $event)"
            />
            <span v-if="!p.it.content_hash" class="thumb-fallback">{{ TYPE_ICON[p.it.type] }}</span>
            <span v-if="p.it.is_fav" class="fav" v-html="heart"></span>
            <!-- 类型角标：绝对定位，不参与瀑布流的高度计算（卡片高 = padding + 缩略图 + 信息区）。
                 开关在设置面板的「外观与浏览」里 -->
            <span v-if="assets.cardFields.typeBadge" class="thumb-type" :data-thumb-type="p.it.type">
              <span class="tt-ico" v-html="(TYPE_BADGE[p.it.type] ?? TYPE_BADGE.text).icon"></span>
              <span class="tt-label">{{ (TYPE_BADGE[p.it.type] ?? TYPE_BADGE.text).label }}</span>
            </span>
            <span v-if="p.it.type === 'video' && p.it.duration_ms" class="video-len">{{ fmtDuration(p.it.duration_ms) }}</span>
            <!-- AI 来源角标：左下角（左上星标 / 右上类型 / 右下时长都已被占）。
                 同样必须 absolute + pointer-events:none，且配色与主题无关（压在用户图片上）。 -->
            <span
              v-if="assets.cardFields.aiBadge && p.it.ai_source"
              class="thumb-ai"
              :data-thumb-ai="p.it.ai_source"
              :title="`AI 生成 · ${assets.aiSourceLabel(p.it.ai_source)}`"
              >AI</span
            >
          </div>
          <div v-if="assets.cardFields.name || metaText(p.it)" class="card-info">
            <div v-if="assets.cardFields.name" class="ci-name" :title="p.it.name" v-html="hlName(p.it.name)"></div>
            <div v-if="metaText(p.it)" class="ci-meta">{{ metaText(p.it) }}</div>
          </div>
        </div>

        <!-- 框选选框 -->
        <div
          v-if="band"
          class="marquee"
          :style="{
            left: band.x1 + 'px',
            top: band.y1 + 'px',
            width: band.x2 - band.x1 + 'px',
            height: band.y2 - band.y1 + 'px'
          }"
        ></div>

        <!--
          加载占位：**绝对定位在内容底，不计入 masonryHeight**。
          一旦进入布局，scrollHeight 就会随「正在加载 / 加载完」来回变、滚动条跟着抖；
          而总高现在是布局算出的精确值，更不能被这个占位污染（设计 R8）。
        -->
        <div v-if="assets.loading" class="load-strip" :style="{ top: masonryHeight + 'px' }" data-load-strip>
          加载中…
        </div>
      </div>

      <!-- 列表视图：**与瀑布共用同一套窗口区间**，只换布局提供者；上下用两个定高空块把行顶到位 -->
      <div v-else ref="listEl" class="list">
        <div
          v-if="listSpacerTop > 0"
          class="list-spacer"
          :style="{ height: listSpacerTop + 'px' }"
          data-list-spacer="top"
        ></div>
        <div
          v-for="it in listWindow"
          :key="it.id"
          class="list-row"
          :data-id="it.id"
          :class="{ selected: assets.isSelected(it.id), dragging: assets.dragIds.includes(it.id) }"
          @click="onCardClick(it, $event)"
          @dblclick="onCardDblClick(it)"
          @contextmenu="onCardContext($event, it)"
        >
          <span class="list-icon">{{ TYPE_ICON[it.type] }}</span>
          <span class="list-name" :title="it.name" v-html="hlName(it.name)"></span>
          <span v-if="assets.cardFields.dims" class="list-dim">{{ dimsOnly(it) || '—' }}</span>
          <span v-if="assets.cardFields.size" class="list-size">{{ fmtSize(it.size) }}</span>
          <span v-if="assets.cardFields.aiBadge && it.ai_source" class="list-ai" :data-list-ai="it.ai_source">AI</span>
          <span v-if="assets.cardFields.time" class="list-date">{{ fmtDate(it.imported_at) }}</span>
        </div>
        <div
          v-if="listSpacerBottom > 0"
          class="list-spacer"
          :style="{ height: listSpacerBottom + 'px' }"
          data-list-spacer="bottom"
        ></div>
        <div v-if="assets.loading" class="load-strip" :style="{ top: listStripTop + 'px' }" data-load-strip>
          加载中…
        </div>
      </div>

      <!-- ⚠️ `!lib.booting`：切库时 items 被 reset 清空、而 refresh 还没发出，
           这一小段 `loading` 也是 false —— 不加这条就会先闪一下「暂无素材」再出内容
           （录屏里看到的就是：左栏已换成新库、中栏写着「暂无素材」、半秒后素材冒出来）。 -->
      <div v-if="!assets.items.length && !assets.loading && !lib.booting" class="empty">
        <template v-if="inTrash && !filtering">
          <p>回收站是空的</p>
          <p class="empty-sub">删除的素材会先移到这里，可随时还原或彻底删除</p>
        </template>
        <template v-else-if="filtering">
          <p>没有匹配的素材</p>
          <p class="empty-sub">已应用 {{ assets.activeFilterCount }} 个筛选条件，试试放宽或清除</p>
          <button class="w-btn small" @click="clearAllFilters">清除筛选</button>
        </template>
        <template v-else>
          <p>暂无素材</p>
          <p class="empty-sub">点击上方「导入」添加文件</p>
        </template>
      </div>

      <!-- 拖文件进窗口时的导入提示（松手即导入到当前文件夹） -->
      <div v-if="dropActive" class="drop-hint" data-drop-hint>
        <div class="dh-inner">
          <svg viewBox="0 0 24 24" fill="none">
            <path d="M12 15V4M8 8l4-4 4 4M4 15v3.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V15" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          <span>松开即可导入到此文件夹</span>
        </div>
      </div>
    </div>

    <!--
      回到顶部浮标：素材多、浏览到下方时出现，一键回顶。
      它是 `.grid-wrap` 的**兄弟节点**（不能放进去）—— 放进去就跟着内容一起滚走了。
      瀑布视图和列表视图共用同一个滚动容器，所以这一个按钮同时覆盖两种视图。
    -->
    <!-- :duration 显式兜底 160ms（= .toTop 过渡时长）：后台/遮挡窗口不推进过渡时也能正常卸载 -->
    <Transition name="toTop" :duration="160">
      <button
        v-if="scrolledDown"
        class="to-top"
        :class="{ 'with-batchbar': assets.selectedCount > 0 }"
        type="button"
        title="回到顶部"
        aria-label="回到顶部"
        data-to-top
        @click="scrollToTop"
      >
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
          <path d="M8 12.6V4M4.2 7.6L8 3.8l3.8 3.8" />
        </svg>
      </button>
    </Transition>

    <!-- 重复 / 相似图片弹窗（工具栏「查找重复」打开；内部 Teleport 到 body） -->
    <SimilarModal />

    <!-- 中栏放大预览浮层（双击素材打开；方案 A：覆盖中栏、压暗网格） -->
    <PreviewStage v-if="assets.previewId != null" />

    <!-- 底部悬浮条 -->
    <BatchBar
      @move="openMoveDialog"
      @remove="openDeleteDialog"
      @compress="openCompressDialog"
      @restore="assets.bulkRestore()"
      @purge="openPurgeDialog"
    />

    <!-- 压缩对话框（不可逆：原地替换原文件） -->
    <Teleport to="body">
      <CompressDialog v-if="compressOpen" @close="compressOpen = false" />
    </Teleport>

    <!-- 拖动素材时的跟随浮层（Teleport 到 body，避免被画廊的滚动容器裁掉） -->
    <Teleport to="body">
      <div
        v-if="ghostPos && assets.dragIds.length"
        class="drag-ghost"
        :style="{ left: ghostPos.x + 'px', top: ghostPos.y + 'px' }"
      >
        <img v-if="ghostThumb" :src="ghostThumb" draggable="false" alt="" />
        <span class="dg-count">{{ assets.dragIds.length }} 项</span>
      </div>
    </Teleport>

    <!-- 工具栏芯片下拉（类型 / 评分 / 排序共用一个骨架） -->
    <Teleport to="body">
      <div
        v-if="chipMenu"
        class="chip-menu"
        :data-menu="chipMenu.key"
        :style="{ left: chipMenu.x + 'px', top: chipMenu.y + 'px' }"
        @contextmenu.prevent
      >
        <template v-if="chipMenu.key === 'type'">
          <button
            v-for="o in TYPE_OPTS"
            :key="o.label"
            class="chip-menu-item"
            :class="{ on: assets.query.type === o.value }"
            :data-type="o.value ?? 'all'"
            @click="setType(o.value)"
          >
            {{ o.label }}
          </button>
        </template>

        <template v-else-if="chipMenu.key === 'rating'">
          <button
            v-for="o in RATING_OPTS"
            :key="o.value"
            class="chip-menu-item"
            :class="{ on: assets.query.rating === o.value }"
            :data-rating="o.value"
            :title="o.label"
            @click="setRating(o.value)"
          >
            <span v-if="o.value === 0" class="cmi-text">不限</span>
            <template v-else>
              <span class="cmi-stars">
                <svg
                  v-for="n in 5"
                  :key="n"
                  class="cmi-star"
                  :class="{ off: n > o.value }"
                  viewBox="0 0 12 12"
                  :fill="n <= o.value ? 'currentColor' : 'none'"
                  :stroke="n <= o.value ? 'none' : 'currentColor'"
                  stroke-width="1"
                  stroke-linejoin="round"
                >
                  <path d="M6 1.4l1.4 2.9 3.2.5-2.3 2.2.5 3.2L6 8.7l-2.8 1.5.5-3.2L1.4 4.8l3.2-.5L6 1.4z" />
                </svg>
              </span>
              <span class="cmi-text">及以上</span>
            </template>
          </button>
        </template>

        <template v-else>
          <button
            v-for="o in SORT_OPTS"
            :key="o.value"
            class="chip-menu-item"
            :class="{ on: assets.query.sort === o.value }"
            :data-sort="o.value"
            @click="setSort(o.value)"
          >
            <span class="cmi-text">{{ o.label }}</span>
            <span v-if="assets.query.sort === o.value" class="cmi-dir">{{ assets.query.order === 'asc' ? '↑' : '↓' }}</span>
          </button>
        </template>
      </div>
    </Teleport>

    <!-- 右键菜单 -->
    <Teleport to="body">
      <div
        v-if="menu"
        class="ctx-menu"
        :style="{ left: menu.x + 'px', top: menu.y + 'px' }"
        @contextmenu.prevent
      >
        <div class="ctx-head">
          {{ assets.selectedCount > 1 ? `已选 ${assets.selectedCount} 项` : inTrash ? '回收站' : '素材操作' }}
        </div>

        <!-- 回收站视图：只给「还原 / 彻底删除」 -->
        <template v-if="inTrash">
          <button class="ctx-item" data-ctx="restore" title="还原到原文件夹" @click="menuRestore">
            <svg viewBox="0 0 13 13" fill="none">
              <path d="M2.6 6.2a3.9 3.9 0 1 1 1.1 2.8" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" />
              <path d="M2.2 3.4v2.9h2.9" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            还原
          </button>
          <div class="ctx-sep"></div>
          <template v-if="!menuConfirm">
            <button class="ctx-item danger" data-ctx="purge" @click="openMenuConfirm">
              <svg viewBox="0 0 13 13" fill="none">
                <path d="M2.4 3.6h8.2M5.1 3.6V2.4h2.8v1.2M3.4 3.6l.5 7h5.2l.5-7" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
              彻底删除
            </button>
          </template>
          <div v-else class="ctx-confirm">
            <p class="ctx-confirm-text">彻底删除选中的 {{ assets.selectedCount }} 项？</p>
            <p class="ctx-confirm-sub">从磁盘永久删除，不可恢复</p>
            <button class="ctx-confirm-btn danger-strong" @click="confirmDelete">彻底删除</button>
            <button class="ctx-confirm-btn" @click="menuConfirm = false">取消</button>
          </div>
        </template>

        <template v-else>
        <div class="ctx-row">
          <span class="ctx-label">评分</span>
          <div class="ctx-stars" @mouseleave="menuHoverStar = 0">
            <svg
              v-for="n in 5"
              :key="n"
              class="ctx-star"
              :class="{ on: menuStarOn(n) }"
              viewBox="0 0 12 12"
              :fill="menuStarOn(n) ? 'currentColor' : 'none'"
              :stroke="menuStarOn(n) ? 'none' : 'currentColor'"
              stroke-width="1"
              stroke-linejoin="round"
              @mouseenter="menuHoverStar = n"
              @click="menuRate(n)"
            >
              <path d="M6 1.2l1.45 2.95 3.25.5-2.35 2.3.55 3.25L6 8.7 3.1 10.2l.55-3.25L1.3 4.65l3.25-.5L6 1.2z" />
            </svg>
            <span v-if="assets.selectedRatingMixed" class="ctx-mixed" title="选中项评分不一致">混合</span>
          </div>
        </div>

        <button class="ctx-item" @click="menuFav">
          <svg viewBox="0 0 13 13" :fill="assets.selectedAllFav ? 'currentColor' : 'none'">
            <path d="M6.5 10.8S1.8 8.2 1.8 4.9c0-1.5 1.2-2.7 2.6-2.7 1 0 1.7.6 2.1 1.2.4-.6 1.1-1.2 2.1-1.2 1.4 0 2.6 1.2 2.6 2.7 0 3.3-4.7 5.9-4.7 5.9z" stroke="currentColor" stroke-width="1.1" />
          </svg>
          {{ assets.selectedAllFav ? '取消喜欢' : '设为喜欢' }}
        </button>

        <div class="ctx-sep"></div>

        <!--
          三项「打开 / 定位」——只在单选时出现。
          多选时直接**隐藏**而不是禁用：「用默认应用打开」会一口气弹出 N 个窗口、
          「在资源管理器里定位」会开 N 个资源管理器窗口，把用户桌面淹掉；
          而禁用的按钮还得额外解释原因，不如不给入口（与「重命名文件」同一条约定）。
          第 2、3 条名字接近，靠 title 区分：一个去系统的资源管理器，一个去软件内的文件夹。
        -->
        <template v-if="assets.selectedCount === 1">
          <button
            class="ctx-item"
            data-ctx="open-shell"
            title="用系统默认程序打开该文件"
            @click="menuOpenWithShell"
          >
            <svg viewBox="0 0 13 13" fill="none">
              <path d="M7.7 1.9h3.4v3.4" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round" />
              <path d="M11.1 1.9L6.5 6.5" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" />
              <path d="M10 7.6v2.9a1.1 1.1 0 0 1-1.1 1.1H2.9a1.1 1.1 0 0 1-1.1-1.1V4.5a1.1 1.1 0 0 1 1.1-1.1h2.9" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            用系统默认应用打开
          </button>
          <button
            class="ctx-item"
            data-ctx="reveal"
            title="在 Windows 资源管理器中定位该文件"
            @click="menuRevealInShell"
          >
            <svg viewBox="0 0 13 13" fill="none">
              <path d="M1.3 3.5h3.2l1.1 1.5h5.9v5.9a1.1 1.1 0 0 1-1.1 1.1H2.4a1.1 1.1 0 0 1-1.1-1.1z" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round" />
              <circle cx="7.4" cy="7.5" r="1.8" stroke="currentColor" stroke-width="1.1" />
              <path d="M8.8 8.9l1.5 1.5" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" />
            </svg>
            在文件浏览器中显示
          </button>
          <button
            class="ctx-item"
            data-ctx="goto-folder"
            title="跳到软件内该素材所在的文件夹"
            @click="menuGotoFolder"
          >
            <svg viewBox="0 0 13 13" fill="none">
              <path d="M1.3 3.5h3.2l1.1 1.5h5.9v5.9a1.1 1.1 0 0 1-1.1 1.1H2.4a1.1 1.1 0 0 1-1.1-1.1z" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round" />
              <path d="M4.4 8.3h4.2M7.2 6.9l1.4 1.4-1.4 1.4" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            在所在文件夹中显示
          </button>
        </template>

        <button class="ctx-item" data-ctx="copy" @click="menuCopy">
          <svg viewBox="0 0 13 13" fill="none">
            <rect x="4.4" y="1.6" width="7" height="7.8" rx="1.3" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round" />
            <path d="M8.6 11.4H3.3a1.3 1.3 0 0 1-1.3-1.3V4.6" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          复制（Ctrl+C）
        </button>
        <button class="ctx-item" data-ctx="paste" @click="menuPaste">
          <svg viewBox="0 0 13 13" fill="none">
            <path d="M4.6 2.2h3.8v1.6H4.6z" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round" />
            <path d="M4.6 3H3.4a1.2 1.2 0 0 0-1.2 1.2v6.2a1.2 1.2 0 0 0 1.2 1.2h6.2a1.2 1.2 0 0 0 1.2-1.2V4.2A1.2 1.2 0 0 0 9.6 3H8.4" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          粘贴（Ctrl+V）
        </button>
        <button
          v-if="assets.selectedCount === 1"
          class="ctx-item"
          data-ctx="rename"
          @click="openRenameDialog"
        >
          <svg viewBox="0 0 13 13" fill="none">
            <path d="M8.4 1.9l2.7 2.7-6.6 6.6-3.2.5.5-3.2 6.6-6.6z" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round" />
          </svg>
          重命名文件
        </button>

        <button class="ctx-item" data-ctx="compress" @click="openCompressDialog">
          <svg viewBox="0 0 13 13" fill="none">
            <path
              d="M3.2 5.4V3.2h2.2M7.6 3.2h2.2v2.2M9.8 7.6v2.2H7.6M5.4 9.8H3.2V7.6"
              stroke="currentColor"
              stroke-width="1.1"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
          压缩为 JPG…
        </button>

        <button class="ctx-item" @click="openMoveDialog">
          <svg viewBox="0 0 13 13" fill="none">
            <path d="M1.6 4.2h9.8v6.2H1.6z" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round" />
            <path d="M1.6 4.2V2.6h3.1l1.1 1.6" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round" />
          </svg>
          移动到…
        </button>

        <button class="ctx-item" data-ctx="export" @click="menuExport">
          <svg viewBox="0 0 13 13" fill="none">
            <path d="M6.5 1.8v6.4M4.1 5.9l2.4 2.4 2.4-2.4" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round" />
            <path d="M2.2 9.4v1.2a1.2 1.2 0 0 0 1.2 1.2h6.2a1.2 1.2 0 0 0 1.2-1.2V9.4" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          导出到…
        </button>

        <template v-if="!menuConfirm">
          <div class="ctx-sep"></div>
          <button class="ctx-item danger" @click="openMenuConfirm">
            <svg viewBox="0 0 13 13" fill="none">
              <path d="M2.4 3.6h8.2M5.1 3.6V2.4h2.8v1.2M3.4 3.6l.5 7h5.2l.5-7" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            删除
          </button>
        </template>
        <div v-else class="ctx-confirm">
          <p class="ctx-confirm-text">删除选中的 {{ assets.selectedCount }} 项？</p>
          <p class="ctx-confirm-sub">移入回收站，可还原或彻底删除</p>
          <button class="ctx-confirm-btn danger-strong" @click="confirmDelete">删除</button>
          <button class="ctx-confirm-btn" @click="menuConfirm = false">取消</button>
        </div>
        </template>
      </div>
    </Teleport>

    <!-- 移动到… 弹窗 -->
    <Teleport to="body">
      <div v-if="moveOpen" class="modal-mask" @click.self="moveOpen = false">
        <div class="modal">
          <div class="modal-title">移动 {{ assets.selectedCount }} 项到</div>
          <div class="modal-body">
            <div
              v-for="f in moveRows"
              :key="f.id"
              class="move-row"
              :class="{ on: moveTarget === f.id }"
              @click="moveTarget = f.id"
            >
              <span class="move-indent" :style="{ width: f.indent * 13 + 'px' }"></span>
              <span class="move-icon" v-html="folderIcon"></span>
              <span class="move-name">{{ f.name }}</span>
            </div>
            <div v-if="!moveRows.length" class="move-empty">库内还没有文件夹</div>
          </div>
          <div class="modal-foot">
            <button class="w-btn" @click="moveOpen = false">取消</button>
            <button class="w-btn primary" :disabled="moveTarget == null" @click="confirmMove">移动到此处</button>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- 删除确认弹窗（移入回收站） -->
    <Teleport to="body">
      <div v-if="deleteOpen" class="modal-mask" @click.self="deleteOpen = false">
        <div class="modal">
          <div class="modal-title">删除 {{ assets.selectedCount }} 项素材？</div>
          <div class="modal-body">
            <p class="modal-text">
              将移入<b>回收站</b>（文件会搬到库内 <code>.trash</code> 目录），可随时还原或彻底删除。
            </p>
          </div>
          <div class="modal-foot">
            <button class="w-btn" @click="deleteOpen = false">取消</button>
            <button class="w-btn danger-strong" @click="confirmDelete">移入回收站</button>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- 回收站：彻底删除选中项 / 清空回收站 的确认弹窗 -->
    <Teleport to="body">
      <div v-if="purgeOpen" class="modal-mask" @click.self="purgeOpen = false">
        <div class="modal">
          <div class="modal-title">彻底删除 {{ assets.selectedCount }} 项素材？</div>
          <div class="modal-body">
            <p class="modal-text">
              将从磁盘上<b>永久删除</b>，<b>不可恢复</b>。
            </p>
          </div>
          <div class="modal-foot">
            <button class="w-btn" @click="purgeOpen = false">取消</button>
            <button class="w-btn danger-strong" data-purge-ok @click="confirmPurge">彻底删除</button>
          </div>
        </div>
      </div>
    </Teleport>
    <Teleport to="body">
      <div v-if="emptyTrashOpen" class="modal-mask" @click.self="emptyTrashOpen = false">
        <div class="modal">
          <div class="modal-title">清空回收站？</div>
          <div class="modal-body">
            <p class="modal-text">
              将永久删除回收站中的 <b>{{ lib.counts.trashed }}</b> 项素材及其索引记录，<b>不可恢复</b>。
            </p>
          </div>
          <div class="modal-foot">
            <button class="w-btn" @click="emptyTrashOpen = false">取消</button>
            <button class="w-btn danger-strong" data-empty-trash-ok @click="confirmEmptyTrash">清空回收站</button>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- 重命名文件弹窗：扩展名固定不可改，输入框只编辑主名 -->
    <Teleport to="body">
      <div v-if="renameOpen" class="modal-mask" @click.self="closeRename">
        <div class="modal">
          <div class="modal-title">重命名文件</div>
          <div class="modal-body">
            <div class="rename-line">
              <input
                ref="renameInput"
                v-model="renameBase"
                class="rename-input"
                data-rename-input
                spellcheck="false"
                @keydown.enter="confirmRename"
                @keydown.esc="closeRename"
              />
              <span v-if="renameExt" class="rename-ext" data-rename-ext>{{ renameExt }}</span>
            </div>
            <p class="modal-sub">扩展名不可修改。若该名称已存在，会自动加序号（如「{{ renameBase || '名字' }} (1){{ renameExt }}」）。</p>
          </div>
          <div class="modal-foot">
            <button class="w-btn" @click="closeRename">取消</button>
            <button class="w-btn primary" data-rename-ok @click="confirmRename">确定</button>
          </div>
        </div>
      </div>
    </Teleport>
  </main>
</template>
