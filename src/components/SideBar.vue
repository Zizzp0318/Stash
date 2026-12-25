<script setup lang="ts">
import { ref, computed, nextTick, onMounted, onBeforeUnmount, watch } from 'vue'
import type { StashLibraryUsage } from '../env'
import { folderIcon } from '@/data/mock'
import { FOLDER_ICON_GROUPS, FOLDER_ICON_MAP } from '@/data/folderIcons'
import { FOLDER_EMOJI_GROUPS } from '@/data/folderEmojis'
import { FOLDER_COLORS, folderTint } from '@/data/folderAppearance'
import { useLibraryStore, type FolderRow, type TagRow } from '../stores/library'
import { useAssetStore } from '../stores/assets'
import { useSettingsStore } from '../stores/settings'
import { fmtCount, fmtSize } from '../utils/format'
import { TAG_COLORS } from '../utils/tagColors'

const lib = useLibraryStore()
const assets = useAssetStore()
const settings = useSettingsStore()

// —— 文件夹树（按路径深度缩进）——
/** 有子级的文件夹 path 集合（决定是否显示折叠箭头） */const parentPaths = computed(() => {
  const s = new Set<string>()
  for (const f of lib.folders) {
    const i = f.path.lastIndexOf('/')
    if (i > 0) s.add(f.path.slice(0, i))
  }
  return s
})

/** 被某个已折叠的祖先藏起来的行不渲染 */
function hiddenByCollapse(path: string): boolean {
  for (const c of lib.collapsed) if (path.startsWith(c + '/')) return true
  return false
}

/**
 * count 用 `subtreeCount`（含子文件夹），与点进去列表里实际会看到的卡片数一致：
 * 后端 `folderDeep` 会按 folders.path 前缀把整棵子树的 `folder_id` 一起匹配。
 * 用直属数会让父文件夹显示 0、点进去却有一屏卡片（数字与列表对不上）。
 */
const folderRows = computed(() =>
  lib.folders
    .slice()
    .sort((a, b) => a.path.localeCompare(b.path))
    .filter((f) => !hiddenByCollapse(f.path))
    .map((f) => ({
      ...f,
      indent: f.path.split('/').length - 1,
      count: lib.subtreeCount(f),
      /** 只算本层：仅在悬停提示里用来解释「数字里有多少是子文件夹贡献的」 */
      own: lib.counts.byFolder[String(f.id)] ?? 0,
      hasChildren: parentPaths.value.has(f.path),
      folded: lib.isCollapsed(f.path),
      // 预先解释一次 glyph，模板里就不用反复查表（也避免 emoji / 图标两条分支重复判断）
      glyph: folderGlyphOf(f)
    }))
)

const noFilter = computed(() => assets.query.folderId == null && assets.query.tagId == null && !assets.query.trash)

/**
 * 文件夹计数的悬停解释。
 *
 * 数字含子文件夹，所以父文件夹的数字常常大于「本层肉眼能数到的张数」——
 * 不说清楚就会被当成数错了。本层就是全部时不啰嗦（绝大多数叶子文件夹走这一支）。
 */
function folderCountTitle(f: { count: number; own: number }): string {
  return f.count > f.own ? `含子文件夹（本层 ${f.own} 张）` : '本文件夹内的素材'
}

async function pickFolder(f: FolderRow): Promise<void> {
  assets.query.trash = false
  assets.query.folderId = f.id
  assets.query.tagId = null
  await assets.refresh()
}

async function pickAll(): Promise<void> {
  assets.query.trash = false
  assets.query.folderId = null
  assets.query.tagId = null
  await assets.refresh()
}

async function pickTag(id: number): Promise<void> {
  assets.query.trash = false
  assets.query.tagId = id
  assets.query.folderId = null
  await assets.refresh()
}

/** 回收站：清掉文件夹/标签/筛选定位，只看已删除素材（store 里的 enterTrash 统一收口） */
async function pickTrash(): Promise<void> {
  await assets.enterTrash()
}

// ==================== 拖动文件夹（连同整棵子树）到另一个文件夹 ====================
/**
 * 为什么这里用 **HTML5 原生 DnD**，而网格里的「拖素材到文件夹」是自绘 ghost：
 * 本功能的拖动源与落点**都在侧栏内**，原生 DnD 自带「禁止光标 / 自动滚动 / Esc 取消」；
 * 自绘还得自己做命中测试，收益为零。且素材拖拽走 mousedown+mousemove，不会触发
 * `dragstart` 之类的事件 —— 两套互不干扰，不需要额外开关。
 *
 * 落点判定放在渲染层（`canDropInto`）**只是提前反馈**（非法落点显示禁止光标），
 * 真正的把关在主进程 `moveFolder`：防环、目标缺失、重名改名都在那边，UI 骗不过它。
 */
const FOLDER_MIME = 'application/x-stash-folder'
const draggingFolderId = ref<number | null>(null)
/** 当前高亮的落点：文件夹 id 或 `'root'`（「所有素材」= 库根） */
const dropTargetId = ref<number | 'root' | null>(null)

function isFolderDrag(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes(FOLDER_MIME)
}

/** 拖动源路径（防环判断用） */
function dragSourcePath(): string {
  const id = draggingFolderId.value
  return id == null ? '' : (lib.folderById.get(id)?.path ?? '')
}

/**
 * 落点是否合法：
 * - 不能拖到自己身上，也不能拖进自己的子孙（那会形成环，物理 rename 也必然失败）
 * - 拖回当前父位置是合法的，只是后端会 early-return（用户手抖落回原处不该报错）
 */
function canDropInto(targetPath: string, targetId: number | 'root'): boolean {
  const srcPath = dragSourcePath()
  if (!srcPath) return false
  if (targetId !== 'root' && targetId === draggingFolderId.value) return false
  const a = srcPath.toLowerCase()
  const b = targetPath.toLowerCase()
  return b !== a && !b.startsWith(`${a}/`)
}

function onFolderDragStart(f: { id: number; path: string }, e: DragEvent): void {
  draggingFolderId.value = f.id
  dropTargetId.value = null
  if (e.dataTransfer) {
    e.dataTransfer.setData(FOLDER_MIME, String(f.id))
    // 只设自定义类型时个别 Chromium 版本不启动拖拽，补一个 text/plain（内容不参与判断）
    e.dataTransfer.setData('text/plain', f.path)
    e.dataTransfer.effectAllowed = 'move'
  }
}

function onFolderDragEnd(): void {
  draggingFolderId.value = null
  dropTargetId.value = null
}

function onFolderDragOver(targetPath: string, targetId: number | 'root', e: DragEvent): void {
  if (!isFolderDrag(e)) return
  // 非法落点**不 preventDefault**：浏览器显示禁止光标，也不会派发 drop
  if (!canDropInto(targetPath, targetId)) {
    dropTargetId.value = null
    return
  }
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
  dropTargetId.value = targetId
}

function onFolderDragLeave(targetId: number | 'root'): void {
  if (dropTargetId.value === targetId) dropTargetId.value = null
}

async function onFolderDrop(targetPath: string, targetId: number | 'root', e: DragEvent): Promise<void> {
  if (!isFolderDrag(e)) return
  const srcId = draggingFolderId.value
  // ⚠️ 顺序：**先判合法再清状态** —— `canDropInto` 依赖 draggingFolderId，清早了会恒判非法
  const ok = srcId != null && canDropInto(targetPath, targetId)
  e.preventDefault()
  dropTargetId.value = null
  draggingFolderId.value = null
  if (!ok || srcId == null) return

  const r = await window.stash.folder.move(srcId, targetId === 'root' ? null : targetId)
  if (!r.ok) {
    fail(`移动失败：${errText(r.error)}`)
    return
  }
  const where = targetId === 'root' ? '库根' : (lib.folderById.get(targetId)?.name ?? '目标文件夹')
  await lib.loadMeta()
  // 整棵子树的 rel_path 都变了 → 列表必须重拉。keepDepth：用户看的是同一批内容，不该被弹回顶部
  await assets.refresh({ keepDepth: true })
  if (r.data?.renamed) {
    // 重名是**自动改名**而不是失败，所以走 warn 色的红条并把新名字说清楚
    fail(`已移动到「${where}」，但目标位置已有同名文件夹，已重命名为「${r.data.name}」`)
  } else {
    assets.notify('info', `已移动「${r.data?.name ?? ''}」到「${where}」（含其中的子文件夹与素材）`)
  }
}

// —— 内联新建输入（文件夹 / 标签共用模式）——
const creatingFolder = ref(false)
const newFolderName = ref('')
const creatingTag = ref(false)
const newTagName = ref('')
const folderInput = ref<HTMLInputElement | null>(null)
const tagInput = ref<HTMLInputElement | null>(null)

/** 后端错误码 → 人话（直接抛 ERR_XXX 给用户看不懂） */
const FOLDER_ERR: Record<string, string> = {
  ERR_EMPTY_NAME: '名称不能为空',
  ERR_INVALID_NAME: '名称含非法字符（\\ / : * ? " < > |）或为系统保留名，也不能以点或空格结尾',
  ERR_FOLDER_EXISTS: '同级下已存在同名文件夹',
  ERR_FOLDER_NOT_FOUND: '文件夹不存在（可能已被外部删除）',
  ERR_FOLDER_MISSING: '磁盘上找不到该目录，请重新打开库以同步',
  // 拖动文件夹时把 A 拖进 A 的子孙里（或拖到它自己身上）：物理上 rename 必然失败，
  // 语义上也是一棵环 —— 动手前就该拦住
  ERR_FOLDER_CYCLE: '不能把文件夹移动到它自己或它的子文件夹里',
  // 目录内某文件正被占用（缩略图生成中 / 资源管理器或杀软正在读 / 正在预览播放）→ rename 被系统拒绝
  ERR_FOLDER_BUSY: '该文件夹正被占用（可能有文件正在预览/播放，或被其它程序读取），请稍后重试',
  // 删除进行到一半被系统拒绝（目录里有文件被别的程序独占）。**文件可能已经被删掉一部分**，
  // 所以文案必须说清「已删的已标记失效」，不能让用户以为「删除失败 = 什么都没发生」。
  ERR_FOLDER_DELETE_PARTIAL:
    '删除被中断：部分文件已被删除（可能有文件正被其它程序占用）。已删除的条目已在索引中标记失效，' +
    '请关闭占用该文件夹的程序后重试',
  ERR_PROTECTED_FOLDER: '该目录受保护，不能操作',
  ERR_OUTSIDE_LIBRARY: '路径超出库目录',
  ERR_NO_LIBRARY: '未打开任何库'
}
function errText(raw: string | undefined): string {
  const s = String(raw ?? '').trim()
  /*
   * 删除失败会带出「卡住的文件名|错误码」（见 library.deleteFolder）。
   * 只读 / 占用 / 权限不足在系统层面是同一类硬失败，但用户的处理方式不同，
   * 至少要说清是**哪个文件**卡住的，否则「关掉占用它的程序」根本无从下手。
   */
  const [code, file, errno] = s.split('|')
  if (code === 'ERR_FOLDER_DELETE_PARTIAL' && file) {
    const why =
      errno === 'EPERM' || errno === 'EACCES'
        ? '是只读文件或没有权限'
        : errno === 'EBUSY' || errno === 'ENOTEMPTY'
          ? '正被其它程序占用'
          : `无法删除（${errno || '未知错误'}）`
    return `删除被中断：${file} ${why}。已删除的部分已在索引里标记失效，处理后再重试`
  }
  return FOLDER_ERR[code] ?? s
}

function fail(msg: string): void {
  assets.notify('error', msg)
}

/** 打开内联输入框并立即聚焦（autofocus 对动态插入的元素不生效） */
function openFolderInput(): void {
  creatingFolder.value = true
  nextTick(() => folderInput.value?.focus())
}
function openTagInput(): void {
  creatingTag.value = true
  nextTick(() => tagInput.value?.focus())
}

/** IME 兼容：输入法组词时的回车（isComposing）不触发提交 */
function onFolderEnter(e: KeyboardEvent): void {
  if (e.isComposing) return
  void confirmFolder()
}
function onTagEnter(e: KeyboardEvent): void {
  if (e.isComposing) return
  void confirmTag()
}

/**
 * 新建文件夹 / 标签的**提交闸**。
 *
 * 这两处各有两条提交入口：回车（`@keydown.enter`）与失焦（`@blur`）。回车之后、IPC 还没返回时
 * 焦点若移出（用户顺手点一下网格或侧栏别处），blur 会拿**同一个名字**再提交一次 ——
 * 第二次必然返回 `ERR_FOLDER_EXISTS` / `ERR_TAG_EXISTS`，于是弹一条红字「新建失败：已存在同名」，
 * 而那个文件夹其实**已经建好了**。同文件的 `commitDraft` 早就有 `draftSeq` 防重入，这两处漏了。
 */
let folderSubmitting = false
let tagSubmitting = false

async function confirmFolder(): Promise<void> {
  if (folderSubmitting) return
  const name = newFolderName.value.trim()
  if (!name) {
    creatingFolder.value = false
    return
  }
  folderSubmitting = true
  try {
    // 顶部 ＋ 统一建在库根目录；子级嵌套走文件夹右键菜单
    const r = await window.stash.folder.mkdirChild('', name)
    if (!r.ok) throw new Error(r.error ?? '创建失败')
    await lib.loadMeta()
    creatingFolder.value = false
    newFolderName.value = ''
  } catch (e) {
    fail(`新建文件夹失败：${errText((e as Error).message)}`)
  } finally {
    folderSubmitting = false
  }
}

async function confirmTag(): Promise<void> {
  if (tagSubmitting) return
  const name = newTagName.value.trim()
  if (!name) {
    creatingTag.value = false
    return
  }
  tagSubmitting = true
  try {
    const r = await window.stash.tag.create({ name })
    if (!r.ok) throw new Error(r.error ?? '创建失败')
    await lib.loadMeta()
    creatingTag.value = false
    newTagName.value = ''
  } catch (e) {
    fail(`新建标签失败：${String((e as Error).message ?? e)}`)
  } finally {
    tagSubmitting = false
  }
}

// ==================== 文件夹右键菜单 ====================
const menu = ref<{ x: number; y: number; folder: FolderRow } | null>(null)

function openMenu(e: MouseEvent, f: FolderRow): void {
  e.preventDefault()
  e.stopPropagation()
  // 靠近窗口右/下边缘时向内收，避免被裁掉。
  // 高度按「5 个条目 + 分隔线 + 标题」估：少估会把菜单顶出窗口底部。
  const w = 184
  const h = 200
  menu.value = {
    folder: f,
    x: Math.max(6, Math.min(e.clientX, window.innerWidth - w - 6)),
    y: Math.max(6, Math.min(e.clientY, window.innerHeight - h - 6))
  }
}
function closeMenu(): void {
  menu.value = null
  cancelSubClose()
  iconPanel.value = null
}

// ==================== 文件夹外观：glyph（emoji / 图标）+ 颜色 ====================
//
// 三个字段：
//   glyph_kind  'emoji' | 'icon' | null
//   icon        具体值（emoji 字符 / 图标 key）
//   color       语义色 ID（blue/indigo/…）—— 不是 hex，深浅主题各一套色值
//
// 交互：右键菜单第一项「图标与颜色」，**鼠标移上去**在右侧展开二级面板；
// 面板离开后 160ms 才关（鼠标斜着划过去不会误关）。

const iconPanel = ref<FolderRow | null>(null)
const panelPos = ref({ left: 0, top: 0 })
let subCloseTimer: ReturnType<typeof setTimeout> | null = null

function cancelSubClose(): void {
  if (subCloseTimer !== null) {
    clearTimeout(subCloseTimer)
    subCloseTimer = null
  }
}

function scheduleSubClose(): void {
  cancelSubClose()
  subCloseTimer = setTimeout(() => {
    iconPanel.value = null
    subCloseTimer = null
  }, 160)
}

/**
 * 展开二级面板并定位。
 *
 * 默认贴在菜单项右侧；右边放不下就翻到菜单**左侧**（不能遮住菜单本身），
 * 上下也夹在视口内 —— 否则靠近屏幕底部的文件夹右键后，面板会有一半在窗口外。
 */
function openIconSub(e?: MouseEvent): void {
  const f = menu.value?.folder
  if (!f) return
  cancelSubClose()
  if (iconPanel.value?.id !== f.id) iconPanel.value = f

  const el =
    (e?.currentTarget as HTMLElement | null) ??
    document.querySelector<HTMLElement>('.folder-ctx [data-ctx="folder-appearance"]')
  if (!el) return

  const r = el.getBoundingClientRect()
  const W = 306
  const H = Math.min(430, window.innerHeight - 64)
  let left = r.right + 6
  if (left + W > window.innerWidth - 8) left = Math.max(8, r.left - W - 6)
  let top = r.top - 8
  if (top + H > window.innerHeight - 8) top = Math.max(8, window.innerHeight - H - 8)
  panelPos.value = { left, top }
}

/** 把库里的两个字段解释成渲染指令；未知值一律回落默认文件夹图标 */
function folderGlyphOf(f: { glyph_kind: string | null; icon: string | null }): {
  kind: 'emoji' | 'icon' | 'default'
  value: string | null
  svg: string | null
} {
  if (f.glyph_kind === 'emoji' && f.icon) return { kind: 'emoji', value: f.icon, svg: null }
  if (f.glyph_kind === 'icon' && f.icon) {
    const def = FOLDER_ICON_MAP[f.icon]
    if (def) return { kind: 'icon', value: f.icon, svg: def.svg }
  }
  return { kind: 'default', value: null, svg: null }
}

function folderIconFor(f: { glyph_kind: string | null; icon: string | null }): string {
  return folderGlyphOf(f).svg ?? folderIcon
}

/**
 * 文件夹行的内联样式：缩进 + 颜色变量。
 * `--folder-tint` 同时给两处用：图标线条的 color，以及选中态那层淡底。
 */
function folderRowStyle(f: { indent: number; color: string | null }): Record<string, string> {
  const s: Record<string, string> = { paddingLeft: `${8 + f.indent * 13}px` }
  const tint = folderTint(f.color)
  if (tint) s['--folder-tint'] = tint
  return s
}

/** 面板里的 f 是 folderRows 的浅拷贝，侧栏那一行是 lib.folders 里的原对象 —— 两处都要改 */
function patchFolderRow(id: number, patch: Partial<FolderRow>): void {
  const row = lib.folders.find((x) => x.id === id)
  if (row) Object.assign(row, patch)
}

/**
 * 选字形。**再点一次同一个 = 取消**（颜色保留）—— 和 Serpent 一致：
 * 想拿掉图标时不用先去找「默认」那一格。
 */
async function setGlyph(kind: 'emoji' | 'icon', value: string): Promise<void> {
  const f = iconPanel.value
  if (!f) return
  const same = f.glyph_kind === kind && f.icon === value
  const nextKind = same ? null : kind
  const nextValue = same ? null : value
  const r = await window.stash.folder.setMeta(f.id, { glyphKind: nextKind, glyphValue: nextValue })
  if (!r.ok) {
    assets.notify('error', `设置图标失败：${r.error ?? '未知错误'}`)
    return
  }
  f.glyph_kind = nextKind
  f.icon = nextValue
  patchFolderRow(f.id, { glyph_kind: nextKind, icon: nextValue })
}

async function setFolderColor(colorId: string | null): Promise<void> {
  const f = iconPanel.value
  if (!f) return
  const r = await window.stash.folder.setMeta(f.id, { colorId })
  if (!r.ok) {
    assets.notify('error', `设置颜色失败：${r.error ?? '未知错误'}`)
    return
  }
  f.color = colorId
  patchFolderRow(f.id, { color: colorId })
}

/** 恢复默认：字形和颜色一起清掉 */
async function clearAppearance(): Promise<void> {
  const f = iconPanel.value
  if (!f) return
  const r = await window.stash.folder.setMeta(f.id, { glyphKind: null, glyphValue: null, colorId: null })
  if (!r.ok) {
    assets.notify('error', `清除失败：${r.error ?? '未知错误'}`)
    return
  }
  f.glyph_kind = null
  f.icon = null
  f.color = null
  patchFolderRow(f.id, { glyph_kind: null, icon: null, color: null })
}

// ==================== 草稿编辑（新建子级 / 重命名 共用一套内联输入）====================
const creatingIn = ref<number | null>(null) // 在哪个文件夹下新建子级
const renamingId = ref<number | null>(null) // 正在重命名的文件夹
const draftName = ref('')
const draftInput = ref<HTMLInputElement | null>(null)

/**
 * 草稿序号：blur 提交是异步的（要等 IPC），而用户可能在提交完成前就发起了新的编辑
 * （典型：正在重命名 A，鼠标点到菜单里的「重命名 B」）。没有这个序号的话，
 * A 的异步提交返回后会把 B 的输入框一起清掉。每次进入/退出编辑都自增，异步回调只认自己的号。
 */
let draftSeq = 0

/** 动态插入的输入框用函数 ref 抓 DOM（v-for 里写字符串 ref 会拿到数组） */
function setDraftInput(el: unknown): void {
  if (el) draftInput.value = el as HTMLInputElement
}

function beginDraft(patch: { creatingIn?: number | null; renamingId?: number | null; name: string }): void {
  draftSeq++
  creatingIn.value = patch.creatingIn ?? null
  renamingId.value = patch.renamingId ?? null
  draftName.value = patch.name
}

function clearDraft(seq: number): void {
  if (seq !== draftSeq) return // 已被新的编辑接管，别动它的状态
  draftSeq++
  creatingIn.value = null
  renamingId.value = null
  draftName.value = ''
}

function cancelDraft(): void {
  clearDraft(draftSeq)
}

/**
 * 收起 / 展开当前右键的文件夹。
 *
 * 菜单文案与图标方向都跟着实时状态走：已收起 → 「展开文件夹」+ 箭头朝右；
 * 展开着 → 「收起文件夹」+ 箭头朝下。折叠状态本身存在 lib.collapsed（按库隔离）。
 */
function toggleMenuFolder(): void {
  const f = menu.value?.folder
  closeMenu()
  if (!f) return
  lib.toggleCollapse(f.path)
}

function startCreateChild(): void {
  const f = menu.value?.folder
  closeMenu()
  if (!f) return
  beginDraft({ creatingIn: f.id, name: '' })
  nextTick(() => draftInput.value?.focus())
}

function startRename(): void {
  const f = menu.value?.folder
  closeMenu()
  if (!f) return
  beginDraft({ renamingId: f.id, name: f.name })
  nextTick(() => {
    draftInput.value?.focus()
    draftInput.value?.select() // 预填原名并全选，便于直接覆盖
  })
}

function onDraftEnter(e: KeyboardEvent): void {
  if (e.isComposing) return
  void commitDraft()
}

async function commitDraft(): Promise<void> {
  const seq = draftSeq
  const name = draftName.value.trim()
  const renameId = renamingId.value
  const parentId = creatingIn.value
  if (!name || (renameId == null && parentId == null)) return cancelDraft()

  try {
    if (renameId != null) {
      const target = lib.folderById.get(renameId)
      if (!target) return cancelDraft()
      if (target.name === name) return clearDraft(seq) // 名字没变，什么都不做
      // 哪些「正在被预览的素材」落在这棵子树里 —— 改名会 destroy 它们的媒体读流，
      // 所以只有这些素材需要重载一次（见 stores/assets 的 `mediaRev`）。
      // 必须在改名**之前**取：改完 lib.items / detail 里的 rel_path 都已经换成新路径了。
      const prefix = `${target.path}/`
      const affectedPreviewIds: number[] = []
      if (assets.detail && assets.detail.rel_path.startsWith(prefix)) affectedPreviewIds.push(assets.detail.id)
      const overlayRow = assets.previewId != null ? assets.items.find((i) => i.id === assets.previewId) : undefined
      if (overlayRow && overlayRow.rel_path.startsWith(prefix) && !affectedPreviewIds.includes(overlayRow.id)) {
        affectedPreviewIds.push(overlayRow.id)
      }
      const r = await window.stash.folder.rename(renameId, name)
      if (!r.ok) throw new Error(r.error ?? '重命名失败')
      clearDraft(seq)
      // 重命名会改动该子树的 rel_path，列表刷新一次拿新路径
      await lib.loadMeta()
      await assets.refresh()
      // 详情栏也要重拉：素材 id 没变但 rel_path 变了，`stash://media/{id}` 在主进程按 id 查库解析，
      // 重拉能拿到新的 rel_path / 尺寸等展示字段（与 App.vue 的 onExternal 同一条路径）。
      await assets.reloadDetail()
      // 只有「媒体流被我们 destroy 掉」的素材才 bump 版本号 —— 它会让 `<video>`/`<img>` 换 URL 重载。
      // 注意**不要**把这件事做成「rel_path 变了就重载」：外部变更也会改 rel_path 对象，
      // 那会把正在播的视频每隔 ~1.4s 打回 0 秒（QA 实测过的回归）。
      for (const id of affectedPreviewIds) assets.bumpMedia(id)
      assets.notify(
        'info',
        affectedPreviewIds.length
          ? `已重命名为「${name}」（其中的预览已停止并重新加载）`
          : `已重命名为「${name}」`
      )
    } else if (parentId != null) {
      const parent = lib.folderById.get(parentId)
      if (!parent) return cancelDraft()
      const r = await window.stash.folder.mkdirChild(parent.path, name)
      if (!r.ok) throw new Error(r.error ?? '新建失败')
      clearDraft(seq)
      // 父级若是收起的，新子级会被折叠规则藏起来 —— 顺手把父级展开，让用户看到结果
      lib.expandTo(`${parent.path}/${name}`)
      await lib.loadMeta()
      assets.notify('info', `已在「${parent.name}」下新建「${name}」`)
    }
  } catch (e) {
    // 失败时保留输入内容，让用户改完再回车（否则白打一遍）
    fail(`操作失败：${errText((e as Error).message)}`)
    nextTick(() => draftInput.value?.focus())
  }
}

// ==================== 删除文件夹 ====================
const pendingDelete = ref<FolderRow | null>(null)
const busy = ref(false)

/** 待删文件夹的规模：子文件夹数 + 素材数（含整棵子树） */
const deleteInfo = computed(() => {
  const f = pendingDelete.value
  if (!f) return { subs: 0, assets: 0 }
  const prefix = f.path + '/'
  return {
    subs: lib.folders.filter((x) => x.path.startsWith(prefix)).length,
    assets: lib.subtreeCount(f)
  }
})

function askDelete(): void {
  const f = menu.value?.folder
  closeMenu()
  pendingDelete.value = f ?? null
}

async function confirmDeleteFolder(): Promise<void> {
  const f = pendingDelete.value
  if (!f || busy.value) return
  busy.value = true
  try {
    const r = await window.stash.folder.remove(f.id)
    if (!r.ok) throw new Error(r.error ?? '删除失败')
    pendingDelete.value = null
    cancelDraft()
    // 当前筛选正指向被删的子树 → 回到「所有素材」，否则会停在空列表上
    const sel = assets.query.folderId
    if (sel != null && isUnder(sel, f)) assets.query.folderId = null
    // 连带删掉的素材可能让某些标签一个素材都不剩（服务层已自动清除它们），
    // 指向这些标签的筛选也要一起清掉
    const pruned = r.data?.pruned
    assets.dropPrunedTagFilter(pruned)
    await lib.loadMeta()
    await assets.refresh()
    const note = assets.prunedNote(pruned)
    assets.notify('info', `已删除文件夹「${f.name}」（${r.data?.assets ?? 0} 个素材已从磁盘移除）${note ? `；${note}` : ''}`)
  } catch (e) {
    fail(`删除文件夹失败：${errText((e as Error).message)}`)
  } finally {
    busy.value = false
  }
}

/** targetId 是否就是 root 或位于 root 子树内（需在 loadMeta 之前调用） */
function isUnder(targetId: number, root: FolderRow): boolean {
  if (targetId === root.id) return true
  const t = lib.folderById.get(targetId)
  return !!t && t.path.startsWith(root.path + '/')
}

// ==================== 标签右键菜单 / 删除标签 ====================
/**
 * 标签有两层「删除」，语义不同，别混：
 *  - 详情页点标签 chip = 从**这个素材**上摘掉（`asset.setTags`，标签本体还在，其它素材照旧）
 *  - 这里右键删除 = 删掉**标签本体**（`tag.remove`，所有素材一并解绑）
 */
const tagMenu = ref<{ x: number; y: number; tag: TagRow } | null>(null)

function openTagMenu(e: MouseEvent, t: TagRow): void {
  e.preventDefault()
  e.stopPropagation()
  const w = 168
  const h = 132
  tagMenu.value = {
    tag: t,
    x: Math.max(6, Math.min(e.clientX, window.innerWidth - w - 6)),
    y: Math.max(6, Math.min(e.clientY, window.innerHeight - h - 6))
  }
}
function closeTagMenu(): void {
  tagMenu.value = null
}

// ==================== 标签重命名（内联输入，复用与文件夹相同的草稿序号保护）====================
const renamingTagId = ref<number | null>(null)
const tagDraftName = ref('')
const tagDraftInput = ref<HTMLInputElement | null>(null)
/** 与 folder 那套 `draftSeq` 同理：blur 提交是异步的，防新编辑被旧回调清掉 */
let tagDraftSeq = 0

const TAG_ERR: Record<string, string> = {
  ERR_EMPTY_NAME: '标签名不能为空',
  ERR_TAG_EXISTS: '已存在同名标签',
  ERR_TAG_NOT_FOUND: '标签不存在（可能已被删除）',
  ERR_INVALID_COLOR: '颜色格式不对（应为 #RRGGBB）'
}
function tagErrText(code?: string): string {
  return TAG_ERR[code ?? ''] ?? String(code ?? '未知错误')
}

function setTagDraftInput(el: unknown): void {
  if (el) tagDraftInput.value = el as HTMLInputElement
}

/**
 * 退出标签重命名并丢弃草稿。
 *
 * ⚠️ 这个函数是「点别处取消」的唯一出口：输入框 blur → commitTagRename →
 * 名字没变/为空 → 调它。它一旦缺失，那条分支会抛 ReferenceError，
 * 状态清不掉，输入框就永远退不出去（用户看到的是「必须改名才能离开」）。
 * Esc 键也走这里。
 */
function cancelTagRename(): void {
  tagDraftSeq++
  renamingTagId.value = null
  tagDraftName.value = ''
}

/**
 * 改标签颜色：只动配色，不动名字与素材关联。
 *
 * 选中的颜色与当前一致就只关菜单（先 `return` 避免一次无意义 IPC）。
 * 成功后 `loadMeta()` 重刷标签列表 —— 侧栏色点、详情页 chip 的色点都读同一份数据，
 * 不需要各自再改一遍；详情页若是展开的，让它重拉一次详情把 chip 颜色带回来。
 */
async function pickTagColor(hex: string): Promise<void> {
  const t = tagMenu.value?.tag
  closeTagMenu()
  if (!t) return
  if ((t.color ?? '').toUpperCase() === hex.toUpperCase()) return
  const r = await window.stash.tag.setColor(t.id, hex)
  if (!r.ok) {
    fail(`改颜色失败：${tagErrText(r.error)}`)
    return
  }
  await lib.loadMeta()
  const openId = assets.selectedId
  if (openId != null) await assets.loadDetail(openId)
}

function startRenameTag(): void {
  const t = tagMenu.value?.tag
  closeTagMenu()
  if (!t) return
  tagDraftSeq++
  renamingTagId.value = t.id
  tagDraftName.value = t.name
  nextTick(() => {
    tagDraftInput.value?.focus()
    tagDraftInput.value?.select() // 预填原名并全选，便于直接覆盖
  })
}

function onTagDraftEnter(e: KeyboardEvent): void {
  if (e.isComposing) return
  void commitTagRename()
}

async function commitTagRename(): Promise<void> {
  const seq = tagDraftSeq
  const id = renamingTagId.value
  if (id == null) return
  const name = tagDraftName.value.trim()
  const cur = lib.tags.find((t) => t.id === id)
  if (!cur) return cancelTagRename()
  if (!name || name === cur.name) return cancelTagRename()

  try {
    const r = await window.stash.tag.rename(id, name)
    if (!r.ok) throw new Error(r.error ?? '重命名失败')
    if (seq === tagDraftSeq) {
      tagDraftSeq++
      renamingTagId.value = null
      tagDraftName.value = ''
    }
    await lib.loadMeta()
    // 详情面板里挂着这个标签的话，chip 上的名字也要跟着变
    const openId = assets.selectedId
    if (openId != null) await assets.loadDetail(openId)
    assets.notify('info', `标签已重命名为「${name}」`)
  } catch (e) {
    // 失败保留输入内容，让用户改完再回车
    fail(`重命名标签失败：${tagErrText((e as Error).message)}`)
    nextTick(() => tagDraftInput.value?.focus())
  }
}

const pendingTagDelete = ref<TagRow | null>(null)
/** 删这个标签会影响多少个素材（用后端计数，不是当前列表长度） */
const tagDeleteInfo = computed(() => {
  const t = pendingTagDelete.value
  return { assets: t ? (lib.counts.byTag[String(t.id)] ?? 0) : 0 }
})

function askDeleteTag(): void {
  const t = tagMenu.value?.tag
  closeTagMenu()
  pendingTagDelete.value = t ?? null
}

async function confirmDeleteTag(): Promise<void> {
  const t = pendingTagDelete.value
  if (!t || busy.value) return
  busy.value = true
  try {
    const r = await window.stash.tag.remove(t.id)
    if (!r.ok) throw new Error(r.error ?? '删除失败')
    pendingTagDelete.value = null
    // 当前正按这个标签筛选 → 回到「所有素材」，否则会停在空列表上
    if (assets.query.tagId === t.id) assets.query.tagId = null
    await lib.loadMeta()
    await assets.refresh()
    // 详情面板里可能正挂着这个标签 —— 重新拉一次详情，否则 chip 会赖在界面上
    // （用 loadDetail 而不是 select：后者会把用户的多选状态清成单个）
    const openId = assets.selectedId
    if (openId != null) await assets.loadDetail(openId)
    assets.notify('info', `已删除标签「${t.name}」（从 ${r.data?.unlinked ?? 0} 个素材上移除）`)
  } catch (e) {
    fail(`删除标签失败：${String((e as Error).message ?? e)}`)
  } finally {
    busy.value = false
  }
}

// ==================== 全局按键 / 点击 ====================
function onKeyDown(e: KeyboardEvent): void {
  if (e.key !== 'Escape') return
  if (renamingTagId.value != null) return cancelTagRename()
  if (tagMenu.value) return closeTagMenu()
  if (menu.value) return closeMenu()
  if (pendingTagDelete.value) return void (pendingTagDelete.value = null)
  if (pendingDelete.value) return void (pendingDelete.value = null)
  cancelDraft()
}

/** 点击菜单以外的任何地方都关闭右键菜单 */
function onWindowMouseDown(e: MouseEvent): void {
  const t = e.target as HTMLElement
  /*
   * ⚠️ 二级外观面板必须一起排除。
   * 它是 portal 到 body 的，不在 `.ctx-menu` 里；只判断 `.ctx-menu` 的话，
   * 点面板里的图标会先走到这里 → closeMenu() → iconPanel 变 null → 面板在
   * **mousedown 阶段就被卸载**，随后的 mouseup/click 没有目标，用户看到的就是「点了没反应」。
   * （`el.click()` 只发 click 不发 mousedown，所以自动化测试测不出这个问题。）
   */
  if (menu.value && !t.closest('.ctx-menu') && !t.closest('.folder-appearance')) closeMenu()
  if (tagMenu.value && !t.closest('.ctx-menu')) closeTagMenu()
}

// ==================== 占用空间（侧栏底部） ====================
/**
 * 库占用 = 素材文件 + `.thumbs` 缓存。
 *
 * ⚠️ 这条链路曾经是「开库卡死」的元凶：主进程每次都要同步遍历 `.thumbs` 的每个文件
 * （实测 2 万条库 1.1 s、5 万条 2.8 s），而侧栏 `watch(counts.total)` 一变就再算一次 ——
 * 等于开库、导入收尾、删除之后各冻一次界面。
 *
 * 现在主进程只读账本（`meta.thumbs_bytes`，O(1)，由 `usage.ts` 增量维护）：
 *   · 有账 → 立刻给数字；
 *   · 没账（新库 / 老库首次升级）→ 先回 `thumbsPending:true`，后台分块重算，
 *     算完推 `library:usage` 事件，下面 `onUsage` 把数字补上。
 * 所以这里的 debounce 只是为了让「连续导入」时少发几次 IPC，不再是为了躲避扫盘。
 */
/**
 * 排到「下一帧画完」之后（rAF → 宏任务）。
 * 用它而不是 `await nextTick()`：nextTick 只是等 Vue 的 patch，仍在同一帧里，
 * 会跟首屏渲染抢同一段主线程时间。
 */
function nextPaint(): Promise<void> {
  return new Promise<void>((resolve) => {
    requestAnimationFrame(() => setTimeout(resolve, 0))
  })
}

const usage = ref<StashLibraryUsage | null>(null)
const usageBusy = ref(false)
let usageTimer: ReturnType<typeof setTimeout> | null = null

async function refreshUsage(): Promise<void> {
  if (usageBusy.value) return
  usageBusy.value = true
  const r = await window.stash.library.usage()
  usageBusy.value = false
  if (r.ok && r.data) usage.value = r.data
}

/** 账本算完了（主进程推）→ 直接落值，不再回一趟 IPC */
let unsubUsage: (() => void) | null = null
function onUsagePushed(d: StashLibraryUsage): void {
  usage.value = d
}

function scheduleUsage(): void {
  if (usageTimer) clearTimeout(usageTimer)
  usageTimer = setTimeout(() => void refreshUsage(), 800)
}

/** 悬停说明：把两块钱分开写清楚，用户才知道「占用」里都算了什么 */
const usageTitle = computed(() => {
  const u = usage.value
  if (!u) return '正在统计库占用…（点一下可重新统计）'
  if (u.thumbsPending) return `素材 ${fmtSize(u.assetsBytes)} · 缩略图缓存 正在统计…（点一下可立即重算）`
  return `素材 ${fmtSize(u.assetsBytes)} · 缩略图缓存 ${fmtSize(u.thumbsBytes)}（点一下重新统计）`
})

/**
 * 数值文案：账本没算完时显示 `…`（不显示一个偏小的假数字）——
 * 素材部分的字节数其实已经有了，但「占用空间」这一行给的是**合计**，只报素材会误导。
 */
const usageValueText = computed(() => {
  const u = usage.value
  if (!u) return '…'
  if (u.thumbsPending) return '…'
  return fmtSize(u.totalBytes)
})

// 条数变了（导入/删除）与体积变了（压缩/文本保存）都要重算；
// 后者不改条数，只靠 `usageRev` 这个显式信号（见 stores/library 的说明）
watch([() => lib.counts.total, () => lib.usageRev], scheduleUsage)

onMounted(() => {
  window.addEventListener('keydown', onKeyDown)
  window.addEventListener('mousedown', onWindowMouseDown)
  unsubUsage = window.stash.library.onUsage(onUsagePushed)
  // 首屏先让位：这一行只是「看个大概」，不值得和第一批缩略图/布局抢主进程。
  // 用 rAF + setTimeout(0) 排到第一帧之后，而不是直接在 onMounted 里 await。
  void nextPaint().then(() => refreshUsage())
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeyDown)
  window.removeEventListener('mousedown', onWindowMouseDown)
  if (usageTimer) clearTimeout(usageTimer)
  unsubUsage?.()
  unsubUsage = null
})
</script>

<template>
  <aside class="sidebar">
    <div class="side-scroll">
      <div class="side-section side-nav">
        <div
          class="side-item"
          :class="{ active: noFilter, 'drop-on': dropTargetId === 'root' }"
          data-side-root
          @click="pickAll"
          @dragover="onFolderDragOver('', 'root', $event)"
          @dragleave="onFolderDragLeave('root')"
          @drop="onFolderDrop('', 'root', $event)"
        >
          <svg viewBox="0 0 14 14" fill="none">
            <rect x="1.4" y="1.4" width="11.2" height="11.2" rx="2.4" stroke="currentColor" stroke-width="1.2" />
            <path d="M1.4 5h11.2" stroke="currentColor" stroke-width="1.2" />
          </svg>
          所有素材 <span class="n">{{ fmtCount(lib.counts.total) }}</span>
        </div>
        <!-- 回收站：紧贴「所有素材」下面。删除的素材先落到这里，可还原或彻底删除 -->
        <div
          class="side-item"
          :class="{ active: assets.query.trash }"
          data-side-trash
          title="已删除的素材（可还原或彻底删除）"
          @click="pickTrash"
        >
          <svg viewBox="0 0 14 14" fill="none">
            <path d="M2.4 4h9.2M5.4 4V2.7h3.2V4M3.6 4l.5 7.1h5.8l.5-7.1" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" />
            <path d="M5.7 6.2v3.2M8.3 6.2v3.2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
          </svg>
          回收站 <span class="n" data-trash-count>{{ fmtCount(lib.counts.trashed) }}</span>
        </div>
      </div>

      <div class="side-section">
        <div class="side-label">
          文件夹
          <span class="action" title="新建文件夹（库根目录）" @click="openFolderInput">＋</span>
        </div>
        <div v-if="creatingFolder" class="inline-form">
          <input
            ref="folderInput"
            v-model="newFolderName"
            placeholder="文件夹名称"
            spellcheck="false"
            @keydown.enter="onFolderEnter"
            @blur="confirmFolder"
            @keydown.esc="creatingFolder = false; newFolderName = ''"
          />
          <div class="inline-hint">将创建在库根目录（顶层）· 右键文件夹可建子级</div>
        </div>

        <template v-for="f in folderRows" :key="f.id">
          <div
            class="side-item"
            :class="{
              active: assets.query.folderId === f.id,
              'drop-on': assets.dragOverFolderId === f.id || dropTargetId === f.id,
              'has-color': !!f.color
            }"
            :data-folder-id="f.id"
            :data-folder-path="f.path"
            :style="folderRowStyle(f)"
            :draggable="renamingId !== f.id"
            @click="pickFolder(f)"
            @contextmenu="openMenu($event, f)"
            @dragstart="onFolderDragStart(f, $event)"
            @dragend="onFolderDragEnd"
            @dragover="onFolderDragOver(f.path, f.id, $event)"
            @dragleave="onFolderDragLeave(f.id)"
            @drop="onFolderDrop(f.path, f.id, $event)"
          >
            <span
              class="fold-toggle"
              :class="{ folded: f.folded, leaf: !f.hasChildren }"
              :data-fold-path="f.path"
              :title="f.hasChildren ? (f.folded ? '展开' : '收起') : ''"
              @click.stop="lib.toggleCollapse(f.path)"
            >
              <svg viewBox="0 0 8 8" fill="none">
                <path d="M2.7 1.3L5.7 4l-3 2.7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
            </span>
            <span class="folder-ico">
              <span v-if="f.glyph.kind === 'emoji'" class="folder-emoji">{{ f.glyph.value }}</span>
              <span v-else v-html="f.glyph.svg ?? folderIcon"></span>
            </span>
            <input
              v-if="renamingId === f.id"
              :ref="setDraftInput"
              v-model="draftName"
              class="side-rename"
              spellcheck="false"
              @click.stop
              @keydown.enter="onDraftEnter"
              @keydown.esc="cancelDraft"
              @blur="commitDraft"
            />
            <template v-else>
              <!-- 名字单独一层：拖宽侧栏时才能在**同一行**里多显示几个字（见 main.css 的 .side-name）。
                   名字与计数之间那个空格不能删：冒烟脚本按 textContent 截取标签名/文件夹名，
                   没有分隔符时「标签10」+ 计数 10 会被切成「标签1」（smoke-tag.ts 的 sidebarTags）。 -->
              <span class="side-name">{{ f.name }}</span>{{ ' ' }}<span class="n" :title="folderCountTitle(f)">{{ fmtCount(f.count) }}</span>
            </template>
          </div>
          <div
            v-if="creatingIn === f.id"
            class="inline-form"
            :style="{ paddingLeft: 8 + (f.indent + 1) * 13 + 'px' }"
          >
            <input
              :ref="setDraftInput"
              v-model="draftName"
              placeholder="子文件夹名称"
              spellcheck="false"
              @keydown.enter="onDraftEnter"
              @keydown.esc="cancelDraft"
              @blur="commitDraft"
            />
            <div class="inline-hint">将创建在「{{ f.name }}」内</div>
          </div>
        </template>
      </div>

      <div class="side-section">
        <div class="side-label">
          标签
          <span class="action" title="新建标签" @click="openTagInput">＋</span>
        </div>
        <div v-if="creatingTag" class="inline-form">
          <input
            ref="tagInput"
            v-model="newTagName"
            placeholder="标签名称"
            spellcheck="false"
            @keydown.enter="onTagEnter"
            @blur="confirmTag"
            @keydown.esc="creatingTag = false; newTagName = ''"
          />
        </div>
        <div
          v-for="t in lib.tags"
          :key="t.id"
          class="side-item"
          :class="{ active: assets.query.tagId === t.id }"
          :data-tag-id="t.id"
          :title="`点击按「${t.name}」筛选，右键管理`"
          @click="pickTag(t.id)"
          @contextmenu.prevent.stop="openTagMenu($event, t)"
        >
          <span class="tag-dot" :style="{ background: t.color }"></span>
          <input
            v-if="renamingTagId === t.id"
            :ref="setTagDraftInput"
            v-model="tagDraftName"
            class="side-rename"
            spellcheck="false"
            @click.stop
            @keydown.enter="onTagDraftEnter"
            @keydown.esc="cancelTagRename"
            @blur="commitTagRename"
          />
          <template v-else>
            <!-- 与文件夹行同构：名字单独可省略的一层，空格见上一条注释 -->
            <span class="side-name">{{ t.name }}</span>{{ ' ' }}<span class="n">{{ fmtCount(lib.counts.byTag[String(t.id)] ?? 0) }}</span>
          </template>
        </div>
      </div>
    </div>

    <div class="side-footer">
      <!-- 占用空间：素材 + 缩略图缓存。放在「设置」上方，点一下立即重算（数值会跟着增删自动刷新） -->
      <div
        class="side-usage"
        role="button"
        tabindex="0"
        data-side-usage
        :title="usageTitle"
        @click="refreshUsage"
        @keydown.enter="refreshUsage"
      >
        <svg viewBox="0 0 14 14" fill="none">
          <ellipse cx="7" cy="3.6" rx="4.6" ry="1.9" stroke="currentColor" stroke-width="1.2" />
          <path d="M2.4 3.6v6.8c0 1.05 2.06 1.9 4.6 1.9s4.6-.85 4.6-1.9V3.6" stroke="currentColor" stroke-width="1.2" />
          <path d="M2.4 7c0 1.05 2.06 1.9 4.6 1.9s4.6-.85 4.6-1.9" stroke="currentColor" stroke-width="1.2" />
        </svg>
        <span class="su-label">占用空间</span>
        <span class="su-value" data-side-usage-value>{{ usageValueText }}</span>
      </div>
      <div
        class="side-item"
        role="button"
        tabindex="0"
        data-open-settings
        title="设置"
        @click="settings.openPanel()"
        @keydown.enter="settings.openPanel()"
      >
        <svg viewBox="0 0 14 14" fill="none">
          <circle cx="7" cy="7" r="2.1" stroke="currentColor" stroke-width="1.2" />
          <path d="M7 1.4v1.7M7 10.9v1.7M1.4 7h1.7M10.9 7h1.7M3.2 3.2l1.2 1.2M9.6 9.6l1.2 1.2M10.8 3.2L9.6 4.4M4.4 9.6l-1.2 1.2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
        </svg>
        设置
      </div>
    </div>

    <!-- 文件夹右键菜单 -->
    <Teleport to="body">
      <div
        v-if="menu"
        class="ctx-menu folder-ctx"
        :style="{ left: menu.x + 'px', top: menu.y + 'px' }"
        @mousedown.stop
      >
        <div class="ctx-head">{{ menu.folder.path }}</div>
        <!-- 外观放最上面：改图标是「看一眼就想调」的动作，比新建/重命名更常被找 -->
        <button
          class="ctx-item ctx-item--sub"
          data-ctx="folder-appearance"
          @mouseenter="openIconSub($event)"
          @mouseleave="scheduleSubClose"
          @focus="openIconSub()"
          @click.stop="openIconSub($event)"
        >
          <svg viewBox="0 0 13 13" fill="none">
            <path d="M6.5 1.6a2.1 2.1 0 0 1 2.1 2.1c0 1-.7 1.6-1.3 2.1-.4.3-.8.6-.8 1.2" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" />
            <circle cx="6.5" cy="10.4" r="1" fill="currentColor" />
            <path d="M1.7 6.5a4.8 4.8 0 1 1 9.6 0c0 1.5-1 2.3-2 2.3" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" />
          </svg>
          图标与颜色
          <svg class="ctx-arrow" viewBox="0 0 8 8" fill="none">
            <path d="M3 1.6L5.4 4 3 6.4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </button>
        <button class="ctx-item" @click="startCreateChild">
          <svg viewBox="0 0 13 13" fill="none">
            <path d="M1.6 4.2h9.8v6.2H1.6z" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round" />
            <path d="M1.6 4.2V2.6h3.1l1.1 1.6" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round" />
            <path d="M6.5 6.2v3.2M4.9 7.8h3.2" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" />
          </svg>
          新建子文件夹
        </button>
        <!-- 收起 / 展开：夹在「新建子文件夹」与「重命名」之间 -->
        <button class="ctx-item" data-ctx="toggle-folder" @click="toggleMenuFolder">
          <svg
            viewBox="0 0 13 13"
            fill="none"
            :style="{ transform: lib.isCollapsed(menu.folder.path) ? 'rotate(-90deg)' : 'none' }"
          >
            <path d="M3 5l3.5 3.5L10 5" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          {{ lib.isCollapsed(menu.folder.path) ? '展开文件夹' : '收起文件夹' }}
        </button>
        <button class="ctx-item" @click="startRename">
          <svg viewBox="0 0 13 13" fill="none">
            <path d="M8.4 1.9l2.7 2.7-6.6 6.6-3.2.5.5-3.2 6.6-6.6z" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round" />
          </svg>
          重命名
        </button>
        <div class="ctx-sep"></div>
        <button class="ctx-item danger" @click="askDelete">
          <svg viewBox="0 0 13 13" fill="none">
            <path d="M2.4 3.6h8.2M5.1 3.6V2.4h2.8v1.2M3.4 3.6l.5 7h5.2l.5-7" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          删除文件夹
        </button>
      </div>
    </Teleport>

    <!-- 文件夹外观二级面板：菜单项 hover 时在右侧展开（定位由 openIconSub 计算） -->
    <Teleport to="body">
      <div
        v-if="iconPanel"
        class="folder-appearance"
        :style="{ left: panelPos.left + 'px', top: panelPos.top + 'px' }"
        role="group"
        aria-label="文件夹图标与颜色"
        @mousedown.stop
        @mouseenter="cancelSubClose"
        @mouseleave="scheduleSubClose"
        @contextmenu.prevent
      >
        <div class="fa-colors" role="listbox" aria-label="颜色">
          <button
            class="fa-swatch is-none"
            :class="{ on: !iconPanel.color }"
            type="button"
            title="无颜色"
            @click="setFolderColor(null)"
          />
          <button
            v-for="c in FOLDER_COLORS"
            :key="c.id"
            class="fa-swatch"
            :class="{ on: iconPanel.color === c.id }"
            type="button"
            :title="c.label"
            :style="{ background: `var(--folder-tint-${c.id})` }"
            @click="setFolderColor(c.id)"
          />
        </div>

        <div class="fa-scroll">
          <section v-for="g in FOLDER_EMOJI_GROUPS" :key="'e-' + g.id" class="fa-group">
            <h4>{{ g.label }}</h4>
            <div class="fa-grid">
              <button
                v-for="e in g.items"
                :key="e"
                class="fa-cell"
                :class="{ on: iconPanel.glyph_kind === 'emoji' && iconPanel.icon === e }"
                data-glyph="emoji"
                type="button"
                @click="setGlyph('emoji', e)"
              >{{ e }}</button>
            </div>
          </section>

          <section v-for="g in FOLDER_ICON_GROUPS" :key="'i-' + g.id" class="fa-group">
            <h4>{{ g.label }}</h4>
            <div class="fa-grid">
              <button
                v-for="it in g.items"
                :key="it.key"
                class="fa-cell"
                :class="{ on: iconPanel.glyph_kind === 'icon' && iconPanel.icon === it.key }"
                data-glyph="icon"
                :data-key="it.key"
                type="button"
                :title="it.label"
                v-html="it.svg"
                @click="setGlyph('icon', it.key)"
              ></button>
            </div>
          </section>
        </div>

        <div class="fa-foot">
          <span class="fa-preview">
            <span
              class="fa-preview-glyph"
              :style="iconPanel.color ? { '--folder-tint': folderTint(iconPanel.color) ?? '' } : {}"
            >
              <span v-if="iconPanel.glyph_kind === 'emoji' && iconPanel.icon" class="folder-emoji">{{ iconPanel.icon }}</span>
              <span v-else v-html="folderIconFor(iconPanel)"></span>
            </span>
            <span class="fa-preview-name">{{ iconPanel.name }}</span>
          </span>
          <button
            class="fa-clear"
            type="button"
            :disabled="!iconPanel.icon && !iconPanel.color"
            @click="clearAppearance"
          >
            清除
          </button>
        </div>
      </div>
    </Teleport>

    <!-- 删除文件夹确认（物理删除，没有回收站） -->
    <Teleport to="body">
      <div v-if="pendingDelete" class="modal-mask" @click.self="pendingDelete = null">
        <div class="modal">
          <div class="modal-title">删除文件夹「{{ pendingDelete.name }}」？</div>
          <div class="modal-body">
            <p class="modal-text">
              该文件夹及其 <b>{{ deleteInfo.subs }}</b> 个子文件夹、<b>{{ deleteInfo.assets }}</b> 个素材
              将从磁盘上<b>直接删除</b>，<b>没有回收站，无法恢复</b>。
            </p>
          </div>
          <div class="modal-foot">
            <button class="w-btn" :disabled="busy" @click="pendingDelete = null">取消</button>
            <button class="w-btn danger-strong" :disabled="busy" @click="confirmDeleteFolder">删除</button>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- 标签右键菜单 -->
    <Teleport to="body">
      <div
        v-if="tagMenu"
        class="ctx-menu tag-ctx"
        :style="{ left: tagMenu.x + 'px', top: tagMenu.y + 'px' }"
        @mousedown.stop
      >
        <div class="ctx-head">{{ tagMenu.tag.name }}</div>
        <button class="ctx-item" data-ctx="rename-tag" @click="startRenameTag">
          <svg viewBox="0 0 13 13" fill="none">
            <path d="M8.4 1.9l2.7 2.7-6.6 6.6-3.2.5.5-3.2 6.6-6.6z" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round" />
          </svg>
          重命名标签
        </button>
        <!--
          改颜色：一排色块，点一下立即生效（不弹二次确认——颜色可随时再改，没有破坏性）。
          当前颜色用外圈高亮标出来，否则一排圆点里分不清哪个是正在用的。
        -->
        <div class="ctx-color-row" data-ctx="tag-color-row">
          <span class="ctx-color-label">颜色</span>
          <div class="ctx-color-grid">
            <button
              v-for="c in TAG_COLORS"
              :key="c.hex"
              class="ctx-color-swatch"
              :class="{ on: (tagMenu.tag.color ?? '').toUpperCase() === c.hex.toUpperCase() }"
              :style="{ background: c.hex }"
              :title="c.label"
              :data-tag-color="c.hex"
              @click="pickTagColor(c.hex)"
            />
          </div>
        </div>
        <div class="ctx-sep"></div>
        <button class="ctx-item danger" @click="askDeleteTag">
          <svg viewBox="0 0 13 13" fill="none">
            <path d="M2.4 3.6h8.2M5.1 3.6V2.4h2.8v1.2M3.4 3.6l.5 7h5.2l.5-7" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          删除标签
        </button>
      </div>
    </Teleport>

    <!-- 删除标签确认（只解绑素材，不删文件） -->
    <Teleport to="body">
      <div v-if="pendingTagDelete" class="modal-mask" @click.self="pendingTagDelete = null">
        <div class="modal">
          <div class="modal-title">删除标签「{{ pendingTagDelete.name }}」？</div>
          <div class="modal-body">
            <p class="modal-text">
              该标签会从 <b>{{ tagDeleteInfo.assets }}</b> 个素材上移除。
              <b>素材文件本身不受影响</b>，只是不再带这个标签。
            </p>
          </div>
          <div class="modal-foot">
            <button class="w-btn" :disabled="busy" @click="pendingTagDelete = null">取消</button>
            <button class="w-btn danger-strong" :disabled="busy" @click="confirmDeleteTag">删除</button>
          </div>
        </div>
      </div>
    </Teleport>
  </aside>
</template>
