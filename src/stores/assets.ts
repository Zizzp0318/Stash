// 素材列表/筛选/选中/详情 + 导入进度状态
import { defineStore } from 'pinia'
import { computed, reactive, ref } from 'vue'
import { useLibraryStore } from './library'
import { useSettingsStore, VIEW_ZOOM_MIN, VIEW_ZOOM_MAX } from './settings'
import type { StashAssetRow, StashAssetDetail, StashPrunedTag, StashCardFields } from '../env'

const PAGE = 200

/**
 * 服务端单次查询的**硬上限**（`electron/services/assets.ts` 的 `LIST_LIMIT_MAX`）。
 *
 * ⚠️ 这两个常量**必须相等**，而且这里只是「提前按上限钳一次」，绝不能更大 ——
 * 一旦渲染层传 `limit` 超过服务端上限，服务端会**静默截断**（`Math.min(limit, 1000)`），
 * 而 `assets.items` 却以为拿全了：表现为「滚到 3000 条时外部文件一变，列表被悄悄砍到 1000 条」。
 * 跨进程没有共享模块，所以这一处靠注释钉住（`--smoke-vscroll` 的 R6 段有回归断言）。
 */
const SERVER_LIST_LIMIT_MAX = 1000

/**
 * 工具栏上「显示字段」的快捷开关。
 * 注意它**不是** `settings.cardFields` 的全部：缩略图类型角标（typeBadge）也在偏好里，
 * 但它属于浮层装饰而不是卡片下方那行信息，所以只在设置面板里给 —— 工具栏留 4 个高频的。
 */
export type CardField = 'name' | 'dims' | 'size' | 'time'
export const CARD_FIELDS: Array<{ key: CardField; label: string }> = [
  { key: 'name', label: '文件名' },
  { key: 'dims', label: '尺寸' },
  { key: 'size', label: '大小' },
  { key: 'time', label: '导入时间' }
]

// 视图缩放的上下限定义在 stores/settings.ts（滑块、设置面板、钳制同源），这里只做转出
export { VIEW_ZOOM_MIN, VIEW_ZOOM_MAX }

/**
 * 测试缝（仅 `--smoke-search` 用）：把**下一次**列表查询延后 ms 毫秒再发出。
 *
 * 为什么必须有它：`refresh` 的世代令牌防的是「旧请求后到，把新筛选的结果覆盖掉」。
 * 现实里哪个请求先到由 IPC 与磁盘速度决定 —— 冒烟从外部没法稳定构造那个交错，
 * 只能靠"多跑几次碰运气"，那种断言迟早变成随机红。
 * 让冒烟把**指定那一次**请求拖慢，「新请求先落地、旧请求后到」就变成了必然。
 *
 * 生产路径从不调用它；未设置时 `nextListDelayMs` 恒为 0，行为与没有这段代码完全一致。
 * 与 `window.__vsDebug`（GalleryGrid）同一套做法：生产保留、纯测试用途、无副作用。
 */
let nextListDelayMs = 0
if (typeof window !== 'undefined') {
  window.__delayNextList = (ms: number): void => {
    nextListDelayMs = Math.max(0, Math.min(5000, Math.round(ms) || 0))
  }
}

export const useAssetStore = defineStore('assets', () => {
  const settings = useSettingsStore()
  const query = reactive({
    folderId: null as number | null,
    tagId: null as number | null,
    type: null as string | null,
    rating: 0,
    fav: false,
    keyword: '',
    /** 回收站视图（侧栏「回收站」）：true 时只看已删除素材 */
    trash: false,
    sort: 'imported_at',
    order: 'desc'
  })
  const items = ref<StashAssetRow[]>([])
  const total = ref(0)
  const loading = ref(false)
  /**
   * 「这个库的首屏查询至少成功跑完过一次」——开库骨架屏的收尾信号（见 App.vue 的 checkBootDone）。
   *
   * 为什么不用 loading 的边沿：切库时 eset() 会把 items 清空、refresh 又是一帧后才发，
   * 只盯 loading 会「提前收骨架 → 闪一下空网格」。loadedOnce 是新库第一次查询**真的回来**的证据；
   * eset()（切库）会把它复位，所以每个库都要重新等一次。
   */
  const loadedOnce = ref(false)
  const selectedId = ref<number | null>(null)
  const detail = ref<StashAssetDetail | null>(null)

  // —— 多选集合（批量操作的作用域）——
  // 对外仍是数组（`selectedIds` 的类型与所有调用点都不变），但内部另存一份 Set 供查询：
  // 网格里 `isSelected` 是热路径（每帧每卡一次），框选几千条时 `includes` 会退化成 O(n·m)。
  // Set 由 computed 派生 —— `selectedIds` 每次替换式赋值都会让它重建，不存在「Set 落后」的窗口。
  const selectedIds = ref<number[]>([])
  const selectedSet = computed(() => new Set(selectedIds.value))
  const selectedCount = computed(() => selectedIds.value.length)
  /** 选中项是否全部已喜欢（决定右键/悬浮条显示「设为喜欢」还是「取消喜欢」） */
  const selectedAllFav = computed(() => {
    if (!selectedIds.value.length) return false
    const set = selectedSet.value
    const list = items.value.filter((i) => set.has(i.id))
    return list.length > 0 && list.every((i) => i.is_fav === 1)
  })
  /** 选中项的公共评分：全部一致时返回该值，不一致返回 0（UI 另用 mixed 提示，避免被误读成「无评分」） */
  const selectedRating = computed(() => {
    const set = selectedSet.value
    const list = items.value.filter((i) => set.has(i.id))
    if (!list.length) return 0
    const first = list[0].rating
    return list.every((i) => i.rating === first) ? first : 0
  })
  /** 选中项评分是否存在分歧 */
  const selectedRatingMixed = computed(() => {
    const set = selectedSet.value
    const list = items.value.filter((i) => set.has(i.id))
    if (list.length < 2) return false
    return list.some((i) => i.rating !== list[0].rating)
  })

  /**
   * 某项是否在选中集合里。
   * 走 Set（O(1)）而不是数组 `includes`（O(n)）：窗口化后调用次数已经降到 ~100/帧，
   * 但框选几千条时仍然是 100×5000 量级，而这条改动对外 API 完全不变。
   */
  function isSelected(id: number): boolean {
    return selectedSet.value.has(id)
  }

  // 导入浮层状态
  const importing = ref<{ done: number; total: number } | null>(null)
  /**
   * 导出进度（右键「导出到…」时由 GalleryGrid 置初值、主进程逐个推）。
   * 与 `importing` 分开是因为文案不同（“正在导出” vs “正在导入”），
   * 但浮层样式共用 —— App 里取 `exporting ?? importing`。
   */
  const exporting = ref<{ done: number; total: number } | null>(null)
  // 导入结果提示（错误 / 摘要）
  const importNotice = ref<{ kind: 'error' | 'info'; text: string } | null>(null)

  /** 统一的轻提示出口（批量操作等非导入场景也走这里，自动消失） */
  let noticeTimer: ReturnType<typeof setTimeout> | null = null
  function notify(kind: 'error' | 'info', text: string): void {
    importNotice.value = { kind, text }
    if (noticeTimer) clearTimeout(noticeTimer)
    noticeTimer = setTimeout(() => (importNotice.value = null), kind === 'error' ? 10000 : 5000)
  }

  // 卡片下方常驻显示哪些字段（偏好统一存在全局设置里，见 stores/settings.ts）
  const cardFields = computed(() => settings.settings.cardFields)
  function toggleCardField(key: CardField): void {
    const next: Partial<StashCardFields> = {}
    next[key] = !cardFields.value[key]
    void settings.patch({ cardFields: next })
  }

  // 瀑布视图缩放（目标列宽 px）。可写 computed：滑块 v-model 直接写它，落盘交给设置
  const viewZoom = computed({
    get: () => settings.settings.viewZoom,
    set: (v: number) => void settings.patch({ viewZoom: v })
  })

  /**
   * 右侧信息栏是否收起。
   *
   * 这是**一个显式的布局状态**，不是「当前有没有选中素材」的派生值 ——
   * 所以收起之后点素材也不会把它拉回来（渲染只看这个标志）。
   * 收起时整个面板不渲染：既省掉 detail 缩略图的预生成，也让中栏顺势占满宽度。
   */
  const detailCollapsed = computed({
    get: () => settings.settings.detailCollapsed,
    set: (v: boolean) => void settings.patch({ detailCollapsed: v })
  })
  function toggleDetail(): void {
    detailCollapsed.value = !detailCollapsed.value
  }

  // 缩略图版本号：后台批量生成完成后 +1，URL 加 ?v= 触发 <img> 重新加载
  const thumbV = ref(0)
  function bumpThumbs(): void {
    thumbV.value++
  }

  /**
   * **媒体版本号（按素材 id）**：只在「我们确实把这个素材的媒体流 destroy 掉了」时才 +1。
   *
   * 为什么不能拿 `rel_path` 当「该重载了」的信号（QA 实测的回归，别再改回去）：
   *   `stash://media/{id}` 在主进程是**按 id 查库**解析绝对路径的，`rel_path` 变了 URL 也不变；
   *   更关键的是 `rel_path` 在**与播放无关**的场景也会变（外部变更 → `onExternal` 每 ~1.4s 的
   *   `reloadDetail()` 会给 detail 换一个新对象）—— 用 `rel_path` 驱动会让正在播的视频
   *   每隔 1.4s 被换一次 `src`，从头播（实测 ct 2.01s → 0、paused=true）。
   *   而 `asset.rename` / `moveAssets` 改的是**文件**（探针 [a2]：文件改名不被句柄挡住），
   *   旧 fd 依然有效，本来就该继续播。
   * ⇒ 只有 `library.renameFolder`（那条路径会 destroy 该子树的读流）才需要重载，
   *   由 `SideBar.commitDraft` 在确认「预览素材就在被改名子树内」时显式 bump。
   */
  const mediaRev = ref<Record<number, number>>({})
  function bumpMedia(id: number): void {
    mediaRev.value = { ...mediaRev.value, [id]: (mediaRev.value[id] ?? 0) + 1 }
  }
  /** 读某素材的媒体版本号（`usePreviewMedia` 的 watch 依赖它，必须是标量） */
  function mediaRevOf(id: number | null | undefined): number {
    return id == null ? 0 : (mediaRev.value[id] ?? 0)
  }

  // —— AI 来源标识的中文名（主进程下发，渲染层不自己抄一份）——
  const aiLabels = ref<Record<string, string>>({})
  async function loadAiLabels(): Promise<void> {
    const r = await window.stash.meta.labels()
    if (r.ok && r.data) aiLabels.value = r.data
  }
  function aiSourceLabel(id: string | null | undefined): string {
    if (!id) return ''
    return aiLabels.value[id] ?? id
  }

  /**
   * 重新拉一次当前选中的素材详情。
   * 后台补扫生成参数是异步的（导入后/开库时才跑），扫完要是不重拉，
   * 详情栏会一直停在「没有生成参数」那一版 —— 用户以为功能没生效。
   */
  async function reloadDetail(): Promise<void> {
    if (selectedId.value == null) return
    const r = await window.stash.asset.get(selectedId.value)
    if (r.ok && r.data) detail.value = r.data
  }

  function thumbUrl(hash: string | null, size: 'grid' | 'detail' = 'grid'): string {
    if (!hash) return ''
    const lib = useLibraryStore()
    if (!lib.info) return ''
    // 走自定义协议 stash://（主进程 protocol.handle 直接读当前库 .thumbs 目录）。
    // 不用 file://：开发模式下渲染层起源是 http://localhost:xxxx，Chromium 会拦截
    // http 页面加载 file:// 子资源（Not allowed to load local resource），缩略图全空白。
    // 自定义协议在 http:// 与 file:// 两种起源下均可加载。
    return `stash://thumb/${hash}/${size}.webp?v=${thumbV.value}`
  }

  // ==================== 中栏放大预览（浮出层）====================
  /**
   * 正在浮层里查看的素材 id；null = 浮层关闭。
   *
   * **触发是双击**（用户拍板）：单击仍然是「选中 + 右侧详情」，所以这个状态与
   * `selectedId` 完全独立 —— 不能写成「选中就弹浮层」，那会把多选流程整个打乱。
   */
  const previewId = ref<number | null>(null)

  /**
   * 预览里有没有未保存的改动（P4 的文本编辑器会写它）。
   * 放 store 而不是组件里：浮层要拦「关闭 / 左右切换」，编辑器要上报 —— 两头都得读得到。
   */
  const previewDirty = ref(false)

  function openPreview(id: number): void {
    previewId.value = id
  }

  function closePreview(): void {
    previewId.value = null
    previewDirty.value = false
  }

  /**
   * 在**当前列表顺序**里前后切换。
   * 只在已加载的 `items` 里走，越界就停住（不自动 loadMore —— 翻页加载是异步的，
   * 浮层里等加载再跳会闪一下；想看更后面的，关掉浮层滚下去再双击即可）。
   * 返回是否真的切换了（没切换时 UI 不用重置媒体状态）。
   */
  function stepPreview(delta: number): boolean {
    const id = previewId.value
    if (id == null || items.value.length === 0) return false
    const idx = items.value.findIndex((i) => i.id === id)
    if (idx < 0) return false
    const next = items.value[idx + delta]
    if (!next) return false
    previewId.value = next.id
    return true
  }

  /** 切换库时清空全部素材状态（查询条件、列表、选中、详情、浮层） */
  function reset(): void {
    query.folderId = null
    query.tagId = null
    query.type = null
    query.rating = 0
    query.fav = false
    query.keyword = ''
    query.trash = false
    query.sort = 'imported_at'
    query.order = 'desc'
    items.value = []
    total.value = 0
    selectedId.value = null
    selectedIds.value = []
    detail.value = null
    previewId.value = null
    previewDirty.value = false
    // 切库清空：媒体版本号是按素材 id 记的，而各库 id 从 1 起（MEMORY A9 的同一条教训）
    mediaRev.value = {}
    loadedOnce.value = false
  }

  /**
   * 点文件夹时递归取子文件夹的素材。
   *
   * 只有真的选了文件夹才加这个键 —— 没选文件夹时后端压根不看它，
   * 但传出去会让「同一次浏览的查询对象长什么样」变得不一致（调试时容易被误导）。
   * 刻意写成普通函数而不是 `computed`：store setup 内部拿到的是 ref，`...ref` 展开是空的。
   */
  const deepOpt = (): { folderDeep?: boolean } =>
    !query.trash && query.folderId != null ? { folderDeep: true } : {}

  /**
   * 重新拉取当前查询的列表。
   *
   * `opts.keepDepth`：外部改动触发的自动刷新会用到。默认（不传）取第一页 `PAGE` 条；
   * 传 keepDepth 且用户已经加载超过一页时，按**当前已加载的数量**重新取（offset 仍是 0），
   * 保住浏览深度 —— 否则用户滚到第 5 页时，外部一改就被弹回顶部，是很明显的打扰。
   *
   * ⚠️ 这里修掉了一个**既有 bug**（虚拟滚动的 R6）：服务端 `listAssets` 把 `limit` 钳在 1000，
   * 而以前这里直接传 `items.length` —— 滚到 3000 条时外部文件一变，服务端**静默**返回 1000 条，
   * `items` 凭空少掉 2000 条、`scrollTop` 被浏览器夹回上方（用户正看着第 3000 条，画面直接跳走）。
   * 修法两层：
   *   ① 单次请求的 `limit` 钳到 `SERVER_LIST_LIMIT_MAX`（与 `electron/services/assets.ts` 对齐）；
   *   ② 深浏览（> 1000）按服务端上限**分页补齐**，把「已加载深度」真的还回来 ——
   *      只钳不补的话列表照样会缩水，只是缩到 1000 而不是 3000，用户看到的仍是同一个 bug。
   *   渲染层另有兜底：`GalleryGrid` 的布局 watcher 会按「锚点 id」恢复滚动位置，
   *   锚点不在新结果里（真的被截断/换了一批数据）就退回顶部。
   *
   * ⚠️ 默认行为必须与改动前一字不差：大量调用点与冒烟都依赖它。
   */
  /**
   * `refresh` / `loadMore` 的**世代令牌**。
   *
   * 为什么必须有（两个真实可复现的交错）：
   *  ① 外部变更（`library:external`，长拷贝期间每 ~1.4s 一次）会 `await refresh({keepDepth})`，
   *     用户这时点侧栏换文件夹 → 又发起一次 refresh。两个请求在飞，**先发的可能后到**，
   *     旧结果无条件 `items.value = rows` 会把新筛选的列表盖掉 —— 侧栏高亮是 B，
   *     列表里却是 A，用户会以为文件被搬乱了。
   *  ② 深浏览（>1000 条）时 `refresh` 要发 2~3 个分页 IPC；循环里若重新展开 `...query`，
   *     中途改筛选会让第 2 段用新条件、第 1 段用旧条件 → concat 出「A 的前 1000 条 + B 的后半段」。
   *
   * 所以：入口 `++refreshGen` 取号，每次 `await` 回来先比号，不是最新就整段作废；
   * 查询条件在入口**一次性快照**，循环里只复用快照。
   */
  let refreshGen = 0

  async function refresh(opts?: { keepDepth?: boolean }): Promise<void> {
    const my = ++refreshGen
    // 查询条件快照：分页补齐要发多个 IPC，循环里再展开 `...query` 就会读到中途被改过的值
    const q = { ...query, ...deepOpt() }
    // 测试缝：取走即清零，只影响这一次（见 nextListDelayMs 的说明）
    const delayed = nextListDelayMs
    nextListDelayMs = 0
    loading.value = true
    let rows: StashAssetRow[] | null = null
    let nextTotal = 0
    let failMsg: string | null = null
    try {
      // 目标深度：默认一页；keepDepth 时「至少一页，且不少于当前已加载的条数」
      const target = opts?.keepDepth ? Math.max(items.value.length, PAGE) : PAGE
      /*
       * 延迟放在**发请求之前**，而且延迟结束后**照样发**（不提前 return）——
       * 这样这一次的响应必然晚于随后发起的下一次 refresh，交错才真的发生。
       * 提前 return 就变成了"什么都没测到"。
       */
      if (delayed > 0) await new Promise<void>((r) => setTimeout(r, delayed))
      const first = await window.stash.asset.list({
        ...q,
        offset: 0,
        limit: Math.min(target, SERVER_LIST_LIMIT_MAX)
      })
      if (my !== refreshGen) return // 已有更新的一次 refresh 在跑 → 这次的结果作废
      // ⚠️ 必须判 ok：`{ok:false}` 时静默 return 会让界面停在旧列表 + 旧计数上，
      // 用户对着早已失效的行继续删/移动，而屏幕上没有任何提示。
      if (!first.ok) failMsg = first.error ?? '加载失败'
      if (first.data) {
        rows = first.data.items
        nextTotal = first.data.total
        // 分页补齐（只在 keepDepth 且超过服务端上限时才会进这个循环）
        while (rows.length < target && rows.length < nextTotal) {
          const want = Math.min(SERVER_LIST_LIMIT_MAX, target - rows.length)
          if (want <= 0) break
          const next = await window.stash.asset.list({
            ...q,
            offset: rows.length,
            limit: want
          })
          if (my !== refreshGen) return // 中途换了一批数据 → 已拼好的部分也不能要
          if (!next.data) break
          nextTotal = next.data.total
          const seen: Set<number> = new Set(rows.map((i) => i.id))
          const add: StashAssetRow[] = next.data.items.filter((i) => !seen.has(i.id))
          // 一行都没新增就停：offset 语义异常时也绝不死循环
          if (!add.length) break
          rows = rows.concat(add)
        }
      }
    } finally {
      // 只有最新那次才有资格关 loading（旧的那次关掉会把新请求的转圈一起抹了）
      if (my === refreshGen) loading.value = false
    }
    if (my !== refreshGen) return
    if (rows) loadedOnce.value = true
    if (!rows) {
      // 关库/切库导致的失败不提示：用户已经回到欢迎页，弹一条红字只会莫名其妙
      if (failMsg && failMsg !== 'ERR_NO_LIBRARY') notify('error', `加载素材列表失败：${failMsg}`)
      return
    }
    items.value = rows
    total.value = nextTotal
    // 选中项可能已不在列表中（被删/被移走/切换了筛选条件）
    const visible = new Set(items.value.map((i) => i.id))
    const kept = selectedIds.value.filter((id) => visible.has(id))
    if (kept.length !== selectedIds.value.length) selectedIds.value = kept
    if (selectedId.value != null && !visible.has(selectedId.value)) {
      selectedId.value = null
      detail.value = null
    }
  }

  async function loadMore(): Promise<void> {
    if (loading.value || items.value.length >= total.value) return
    // 记下这次续页属于哪一代：期间若发生过 refresh（换筛选/切库），这批行属于旧列表，必须丢掉 ——
    // 否则会把 A 的下一页追加到 B 的列表尾巴上。
    const my = refreshGen
    const q = { ...query, ...deepOpt() }
    const offset = items.value.length
    loading.value = true
    const r = await window.stash.asset.list({ ...q, offset, limit: PAGE })
    if (my !== refreshGen) return // 换代了：结果作废，loading 由新那次负责收
    loading.value = false
    if (!r.ok) {
      notify('error', `加载更多失败：${r.error ?? '未知原因'}`)
      return
    }
    if (r.data) {
      const seen = new Set(items.value.map((i) => i.id))
      items.value.push(...r.data.items.filter((i) => !seen.has(i.id)))
      total.value = r.data.total
    }
  }

  // —— 筛选状态 ——
  /**
   * 工具栏上生效的筛选条件数（关键词 / 类型 / 评分 / 喜欢）。
   *
   * 刻意**不统计** folderId 与 tagId：那是侧栏的「导航定位」，
   * 用户点「设计稿」文件夹是想看那里面的东西，不是给结果加了道筛子；
   * 把它们算进去会让「清除筛选」变成「跳回全部素材」，误伤导航意图。
   */
  const activeFilterCount = computed(
    () =>
      (query.keyword ? 1 : 0) + (query.type ? 1 : 0) + (query.rating > 0 ? 1 : 0) + (query.fav ? 1 : 0)
  )

  /** 清空工具栏筛选（保留文件夹/标签定位与排序偏好），需调用方自行 refresh */
  function clearFilters(): void {
    query.keyword = ''
    query.type = null
    query.rating = 0
    query.fav = false
  }

  /** 拉取详情并把它设为右侧面板展示的对象 */
  async function loadDetail(id: number): Promise<void> {
    selectedId.value = id
    const r = await window.stash.asset.get(id)
    detail.value = r.data ?? null
  }

  /** 普通左键点击：单选（清掉其他选中），右侧详情同步 */
  async function select(id: number): Promise<void> {
    selectedIds.value = [id]
    await loadDetail(id)
  }

  /** Ctrl+左键点击：把该项加入 / 移出选中集合 */
  async function toggleSelect(id: number): Promise<void> {
    if (selectedIds.value.includes(id)) {
      const rest = selectedIds.value.filter((x) => x !== id)
      selectedIds.value = rest
      if (selectedId.value === id) {
        const next = rest[rest.length - 1]
        if (next != null) await loadDetail(next)
        else {
          selectedId.value = null
          detail.value = null
        }
      }
    } else {
      selectedIds.value = [...selectedIds.value, id]
      await loadDetail(id)
    }
  }

  /** 框选：additive=true（Ctrl 拖拽）在现有选中上追加，否则整体替换 */
  async function selectMany(ids: number[], additive = false): Promise<void> {
    const next = additive ? Array.from(new Set([...selectedIds.value, ...ids])) : ids.slice()
    selectedIds.value = next
    const last = next[next.length - 1]
    if (last != null) await loadDetail(last)
    else {
      selectedId.value = null
      detail.value = null
    }
  }

  /** 取消选择（点击空白处触发） */
  function clearSelection(): void {
    selectedIds.value = []
    selectedId.value = null
    detail.value = null
  }

  // ==================== 拖拽素材到文件夹 ====================
  // 状态放 store：拖拽要跨越两个组件 —— 画廊负责跟随鼠标的 ghost，
  // 侧栏负责把落点文件夹高亮出来（两者都需要知道「正在拖什么、悬停在哪个文件夹」）。
  const dragIds = ref<number[]>([])
  /** 当前鼠标悬停的落点文件夹；不可能是有效落点时（源文件夹 / 空白）保持 null */
  const dragOverFolderId = ref<number | null>(null)
  /** 被拖素材的公共源文件夹（跨目录多选时为 null）——用来判定「拖回原地」这个无效落点 */
  const dragOriginFolderId = ref<number | null>(null)

  function beginDragMove(ids: number[], originFolderId: number | null): void {
    dragIds.value = ids.slice()
    dragOriginFolderId.value = originFolderId
    dragOverFolderId.value = null
  }

  function setDragOver(folderId: number | null): void {
    // 拖回素材原本所在的文件夹等于什么都没做，不作为有效落点（否则会白亮一下再消失）
    dragOverFolderId.value = folderId != null && folderId === dragOriginFolderId.value ? null : folderId
  }

  function endDragMove(): void {
    dragIds.value = []
    dragOverFolderId.value = null
    dragOriginFolderId.value = null
  }

  // —— 批量操作：作用于当前选中集合 ——

  /** 批量评分：0 表示清除评分 */
  async function bulkRate(rating: number): Promise<void> {
    const ids = selectedIds.value.slice()
    if (!ids.length) return
    const r = await window.stash.asset.bulkUpdate(ids, { rating })
    if (!r.ok) {
      notify('error', `设置评分失败：${r.error}`)
      return
    }
    const set = new Set(ids)
    for (const it of items.value) if (set.has(it.id)) it.rating = rating
    if (detail.value && set.has(detail.value.id)) detail.value.rating = rating
    notify('info', rating > 0 ? `已为 ${ids.length} 项设置 ${rating} 星` : `已清除 ${ids.length} 项的评分`)
  }

  /** 批量喜欢 / 取消喜欢 */
  async function bulkFav(isFav: boolean): Promise<void> {
    const ids = selectedIds.value.slice()
    if (!ids.length) return
    const r = await window.stash.asset.bulkUpdate(ids, { isFav })
    if (!r.ok) {
      notify('error', `操作失败：${r.error}`)
      return
    }
    const v = isFav ? 1 : 0
    const set = new Set(ids)
    for (const it of items.value) if (set.has(it.id)) it.is_fav = v
    if (detail.value && set.has(detail.value.id)) detail.value.is_fav = v
    notify('info', isFav ? `已喜欢 ${ids.length} 项` : `已取消喜欢 ${ids.length} 项`)
  }

  /**
   * 移动失败的原因 → 人话。
   *
   * `ERR_MOVE_BUSY` 来自 `fsutil.moveFileSync` 的「删源」那一步：拷贝已经成功、源文件却因为
   * 被别的进程占着删不掉。2026-11-07 用户反馈里看到的是裸的
   * `EBUSY: resource busy or locked, unlink 'E:\我的资料库\...\IMG_7260.MOV'` ——
   * 用户既不知道发生了什么，也不知道"其实目标文件夹里已经多了一份"。
   */
  const MOVE_ERR_TEXT: Record<string, string> = {
    ERR_MOVE_BUSY:
      '文件正被其它程序占用（可能在播放 / 预览，或被同步盘、杀毒软件扫描），关掉它或稍等几秒再试',
    ERR_FOLDER_NOT_FOUND: '目标文件夹已不存在（可能被删除或移动过）',
    ERR_NO_LIBRARY: '当前没有打开的素材库'
  }
  const moveErrText = (code?: string): string => MOVE_ERR_TEXT[code ?? ''] ?? String(code ?? '未知原因')

  /**
   * 批量移动到库内文件夹：文件真的搬走，列表与侧栏计数同步刷新。
   * `explicitIds` 供拖拽移动使用 —— 那种场景下「要拖的东西」不一定等于当前选中集合。
   */
  async function bulkMove(folderId: number, explicitIds?: number[]): Promise<void> {
    const ids = (explicitIds ?? selectedIds.value).slice()
    if (!ids.length) return
    const r = await window.stash.asset.move(ids, folderId)
    if (!r.ok) {
      notify('error', `移动失败：${moveErrText(r.error)}`)
      return
    }
    const moved = r.data?.moved ?? 0
    const renamed = r.data?.renamed ?? 0
    const failed = r.data?.failed ?? []
    clearSelection()
    const lib = useLibraryStore()
    const target = lib.folderById.get(folderId)?.name
    await lib.loadMeta()
    // keepDepth：移动只是把一部分行从这个文件夹挪走，"看到第几屏"没变
    await refresh({ keepDepth: true })
    // 目标文件夹里已有同名文件时会被自动改成 `名字 (1).ext`，得说清楚，否则用户会以为文件被覆盖了
    const note = renamed ? `（${renamed} 个因重名已自动改名）` : ''
    if (failed.length) notify('error', `${moved} 项已移动，${failed.length} 项失败（${failed[0].name}：${moveErrText(failed[0].error)}）`)
    else notify('info', `${target ? `已移动 ${moved} 项到「${target}」` : `已移动 ${moved} 项`}${note}`)
  }

  /**
   * 标签被自动删除时的说明文案，无则空串。
   *
   * ⚠️ 刻意**不在这里 notify**：通知是单槽位（后一条直接覆盖前一条），
   * 若这里弹一次、调用方紧接着又弹自己的结果，前一条会被吃掉。
   * 所以这里只产出文案片段，由调用方拼进自己的那一条提示里。
   */
  function prunedNote(pruned?: StashPrunedTag[]): string {
    if (!pruned?.length) return ''
    return `标签${pruned.map((p) => `「${p.name}」`).join('')}已无任何素材，已自动清除`
  }

  /**
   * 清掉指向「已被自动删除的标签」的筛选，返回是否真的重置了。
   *
   * 服务层在各条会减少标签关联的路径（摘标签 / 删素材 / 删文件夹）收尾时会清空标签
   * （见 `pruneUnlinkedTags`）。此时若 `query.tagId` 还指着它，列表就卡在一个
   * 永远查不到东西的条件上 —— 表现为「删完标签，列表变成空的」。
   * **必须在 refresh 之前调用**，否则刷新用的还是旧条件。
   */
  function dropPrunedTagFilter(pruned?: StashPrunedTag[]): boolean {
    if (!pruned?.length) return false
    if (pruned.some((p) => p.id === query.tagId)) {
      query.tagId = null
      return true
    }
    return false
  }

  /** 批量删除：**移入回收站**（软删除，可还原；调用方必须先做二次确认） */
  async function bulkDelete(): Promise<void> {
    const ids = selectedIds.value.slice()
    if (!ids.length) return
    const r = await window.stash.asset.trash(ids)
    if (!r.ok) {
      notify('error', `移入回收站失败：${r.error}`)
      return
    }
    const trashed = r.data?.trashed ?? 0
    const failed = r.data?.failed ?? []
    clearSelection()
    const lib = useLibraryStore()
    // 移入回收站时会先摘下标签：归零的标签照常自删（与旧删除一致）→ 先清掉指向它的筛选再刷新
    const pruned = r.data?.pruned
    dropPrunedTagFilter(pruned)
    await lib.loadMeta()
    // keepDepth：批量删除后停在原地比弹回第一页自然（尤其"删完接着看下面的"这种扫库式操作）
    await refresh({ keepDepth: true })
    const note = prunedNote(pruned)
    const tail = note ? `；${note}` : ''
    if (failed.length) notify('error', `${trashed} 项已移入回收站，${failed.length} 项失败（${failed[0].name}：${failed[0].error}）${tail}`)
    else notify('info', `已移入回收站 ${trashed} 项（可在回收站还原）${tail}`)
  }

  /** 进入回收站视图：清掉文件夹/标签/筛选定位，只看已删除的素材 */
  async function enterTrash(): Promise<void> {
    query.trash = true
    query.folderId = null
    query.tagId = null
    query.type = null
    query.rating = 0
    query.fav = false
    query.keyword = ''
    clearSelection()
    await refresh()
  }

  /** 退出回收站（回到所有素材） */
  async function exitTrash(): Promise<void> {
    query.trash = false
    clearSelection()
    await refresh()
  }

  /** 从回收站还原选中素材到原文件夹（原名被占自动加序号） */
  async function bulkRestore(): Promise<void> {
    const ids = selectedIds.value.slice()
    if (!ids.length) return
    const r = await window.stash.asset.restore(ids)
    if (!r.ok) {
      notify('error', `还原失败：${r.error}`)
      return
    }
    const restored = r.data?.restored ?? 0
    const failed = r.data?.failed ?? []
    clearSelection()
    const lib = useLibraryStore()
    await lib.loadMeta()
    await refresh({ keepDepth: true })
    if (failed.length) notify('error', `${restored} 项已还原，${failed.length} 项失败（${failed[0].name}：${failed[0].error}）`)
    else notify('info', `已还原 ${restored} 项`)
  }

  /** 彻底删除（回收站视图用）：从磁盘永久删除选中项，不可恢复 */
  async function bulkPurge(): Promise<void> {
    const ids = selectedIds.value.slice()
    if (!ids.length) return
    const r = await window.stash.asset.remove(ids)
    if (!r.ok) {
      notify('error', `彻底删除失败：${r.error}`)
      return
    }
    const deleted = r.data?.deleted ?? 0
    const failed = r.data?.failed ?? []
    clearSelection()
    const lib = useLibraryStore()
    // 彻底删除会让挂在素材上的标签归零 —— 先清掉指向这些标签的筛选，再刷新
    const pruned = r.data?.pruned
    dropPrunedTagFilter(pruned)
    await lib.loadMeta()
    await refresh({ keepDepth: true })
    const note = prunedNote(pruned)
    const tail = note ? `；${note}` : ''
    if (failed.length) notify('error', `${deleted} 项已彻底删除，${failed.length} 项失败（${failed[0].name}：${failed[0].error}）${tail}`)
    else notify('info', `已彻底删除 ${deleted} 项（不可恢复）${tail}`)
  }

  /** 清空回收站：彻底删除回收站里的全部素材，不可恢复 */
  async function emptyTrash(): Promise<void> {
    const r = await window.stash.asset.emptyTrash()
    if (!r.ok) {
      notify('error', `清空回收站失败：${r.error}`)
      return
    }
    const deleted = r.data?.deleted ?? 0
    const failed = r.data?.failed ?? []
    const pruned = r.data?.pruned
    clearSelection()
    const lib = useLibraryStore()
    dropPrunedTagFilter(pruned)
    await lib.loadMeta()
    await refresh()
    const note = prunedNote(pruned)
    const tail = note ? `；${note}` : ''
    if (failed.length) notify('error', `已清空 ${deleted} 项，${failed.length} 项失败（${failed[0].name}：${failed[0].error}）${tail}`)
    else notify('info', `回收站已清空（${deleted} 项已彻底删除）${tail}`)
  }

  /**
   * 选中集合的标签分布：`tagId → 选中项里挂了它的个数`。
   *
   * 批量打标浮层要显示每个标签的三态（全部挂 / 部分挂 / 都没挂），而列表行
   * （`StashAssetRow`）**不带 tags** —— 标签只挂在详情对象上。
   *
   * ⚠️ 以前这里是 `Promise.all(ids.map(id => asset.get(id)))`，也就是"每个选中项一次 IPC"。
   * 框选是能跨屏的（见 GalleryGrid 的 D5），选中上千张时就是上千次往返，主进程被占满、
   * 界面几秒内没响应。现在收口成服务层的一条 GROUP BY（`asset:tag-counts`）。
   */
  async function selectedTagCounts(): Promise<Record<number, number>> {
    const ids = selectedIds.value.slice()
    if (!ids.length) return {}
    const r = await window.stash.asset.tagCounts(ids)
    if (!r.ok || !r.data) {
      // 静默返回空表会让浮层把"全都未挂"当成事实画出来 —— 说清楚比猜好
      notify('error', `读取标签分布失败：${r.error ?? '未知原因'}`)
      return {}
    }
    return r.data
  }

  /**
   * 批量挂 / 摘一张标签（多选批量条的「标签」浮层）。
   *
   * 与详情页的单张编辑语义不同：服务层 `asset:bulk-tags` 是**增量**的 ——
   * attach 只追加，绝不覆盖每张素材原有的其他标签；detach 只摘指定标签。
   *
   * 收尾与 `bulkDelete` 对齐：detach 可能让标签归零，服务层会把它自动删掉
   * （`pruned`），此时先清掉指向它的筛选再刷新，否则列表会卡在一个永远查不到东西的条件上。
   * 刷新走 `keepDepth`：批量打标不改变"看哪一屏"，把用户弹回第一页是纯打扰。
   *
   * @returns 是否成功（调用方据此决定要不要更新自己的三态缓存）
   */
  async function bulkTag(tagId: number, mode: 'attach' | 'detach'): Promise<boolean> {
    const ids = selectedIds.value.slice()
    if (!ids.length) return false
    const lib = useLibraryStore()
    // 名字要在 IPC **之前**取：detach 若把标签摘到归零，服务层会顺手删掉它，
    // 事后再查 lib.tags 就查不到了，提示会变成空的「标签「」」
    const tagName = lib.tags.find((t) => t.id === tagId)?.name ?? ''
    const r = await window.stash.asset.bulkTags(ids, [tagId], mode)
    if (!r.ok) {
      notify('error', `${mode === 'attach' ? '挂' : '摘'}标签失败：${r.error ?? '未知错误'}`)
      return false
    }
    const pruned = r.data?.pruned
    // detach 可能让标签归零并被服务层自动删除 → 先清掉指向它的筛选（必须在 refresh 之前）
    dropPrunedTagFilter(pruned)
    // 标签列表与侧栏计数：挂/摘都会变（挂上去 +N，摘下来 -N，归零的标签直接消失）
    await lib.loadMeta()
    // 列表本身也可能受影响：正按这个标签筛选时，摘掉后该素材就不该再出现在结果里
    await refresh({ keepDepth: true })
    // 详情栏若正显示其中一张选中素材，它的标签 chips 要跟着变
    await reloadDetail()
    const note = prunedNote(pruned)
    const tail = note ? `；${note}` : ''
    /**
     * 数量文案。数字分支**自带前导空格**：拼出来是「已为 3 项…」而不是「已为3 项…」，
     * 与邻近的「已删除 3 项（…）」「已取消喜欢 1 项」排版一致
     * （挂/摘两条提示共用这个片段，摘除分支同样是「已从 3 项上摘除…」）。
     * 单张走「该素材」，此时不需要空格：中文里「已为该素材挂上标签」本来就通顺。
     */
    const who = ids.length === 1 ? '该素材' : ` ${ids.length} 项`
    notify(
      'info',
      mode === 'attach' ? `已为${who}挂上标签「${tagName}」${tail}` : `已从${who}上摘除标签「${tagName}」${tail}`
    )
    return true
  }

  /**
   * 详情页 / 卡片上的即时改评分与喜欢。
   *
   * ⚠️ 入参用 **DB 列名**（`is_fav`）而不是 IPC 那边的 camelCase `isFav`，
   * 因为它会被直接 `Object.assign` 到本地行对象上；行对象字段名取自数据库。
   * 曾经这里收 `isFav` 就原样 assign，结果本地对象被塞了个没人读的 `isFav` 字段，
   * **数据库确实改了、但模板绑定的 `is_fav` 没变 → UI 不刷新**，
   * 表现为「点详情页爱心没反应」（重开库才看得到其实早已生效）。
   * 两个方向的映射都在这里显式做掉，调用方不用关心。
   *
   * 另注意：`rating` 两边同名，所以它一直是正常的。
   */
  async function patchLocal(id: number, patch: Partial<Pick<StashAssetRow, 'rating' | 'is_fav'>>): Promise<void> {
    const r = await window.stash.asset.update(id, {
      rating: patch.rating,
      isFav: patch.is_fav == null ? undefined : patch.is_fav === 1
    })
    if (!r.ok) {
      // 写库失败必须说出来，否则又是一次「点了没反应」
      notify('error', `保存失败：${r.error}`)
      return
    }
    const it = items.value.find((i) => i.id === id)
    if (it) Object.assign(it, patch)
    if (detail.value?.id === id) Object.assign(detail.value, patch)
  }

  /**
   * 改提示词 / 备注。
   *
   * 同样**不能**直接 `Object.assign` 到后端那份 —— 这里传的是 DB 列名 `note`，两边同名，
   * 但服务层会把纯空白存成 NULL，本地也照着归一化，免得「有内容」和「没内容」判断不一致。
   */
  async function saveNote(id: number, note: string): Promise<boolean> {
    const r = await window.stash.asset.update(id, { note })
    if (!r.ok) {
      notify('error', `保存提示词失败：${r.error}`)
      return false
    }
    const normalized = note.trim() ? note : null
    const it = items.value.find((i) => i.id === id)
    if (it) it.note = normalized
    if (detail.value?.id === id) detail.value.note = normalized
    return true
  }

  // —— 复制 / 粘贴源文件 ——

  /** 库内相对路径 → 绝对路径（复制源文件时要交给系统剪贴板） */
  function absPathOf(relPath: string): string {
    const root = useLibraryStore().info?.path
    if (!root) return ''
    return `${root}\\${relPath.replace(/\//g, '\\')}`
  }

  /**
   * 复制选中素材的**源文件**到系统剪贴板（Windows 上是 CF_HDROP，
   * 所以既能去资源管理器 Ctrl+V，也能在本应用内 Ctrl+V 得到副本）。
   */
  async function copySelection(ids?: number[]): Promise<void> {
    const list = (ids ?? selectedIds.value).slice()
    if (!list.length) return
    const paths = list
      .map((id) => items.value.find((i) => i.id === id)?.rel_path)
      .filter((p): p is string => !!p)
      .map(absPathOf)
      .filter(Boolean)
    if (!paths.length) return void notify('error', '复制失败：找不到源文件路径')
    const r = await window.stash.clipboard.writeFiles(paths)
    if (!r.ok) return void notify('error', `复制失败：${r.error}`)
    notify('info', `已复制 ${paths.length} 个文件，可粘贴到当前文件夹或资源管理器`)
  }

  /**
   * 粘贴：读系统剪贴板里的文件列表再交给服务层分流 ——
   * 库内文件生成**保留评分/喜欢/备注/标签的副本**，库外文件走导入管线。
   * 导入那部分的进度/完成由 `import:progress|done` 事件驱动（App.vue 统一处理）。
   */
  async function pasteInto(folderId: number | null): Promise<void> {
    const r = await window.stash.clipboard.readFiles()
    if (!r.ok) return void notify('error', `读取剪贴板失败：${r.error}`)
    const paths = r.data ?? []
    if (!paths.length) return void notify('info', '剪贴板里没有可粘贴的文件')

    const p = await window.stash.asset.paste(paths, folderId)
    if (!p.ok) return void notify('error', `粘贴失败：${p.error}`)
    const copied = p.data?.copied ?? 0
    const renamed = p.data?.renamed ?? 0
    const importing = p.data?.importing ?? 0
    const failed = p.data?.failed ?? []

    if (copied) {
      const lib = useLibraryStore()
      await lib.loadMeta()
      await refresh()
    }
    const parts: string[] = []
    if (copied) parts.push(`已创建 ${copied} 份副本${renamed ? `（${renamed} 个因重名已自动改名）` : ''}`)
    if (importing) parts.push(`正在粘贴 ${importing} 个文件…`)
    if (failed.length) {
      notify('error', `${parts.join('，') || '粘贴未完成'}；${failed.length} 项失败（${failed[0].name}：${failed[0].error}）`)
      return
    }
    if (parts.length) notify('info', parts.join('，'))
  }

  /** 测试缝：资产列表状态快照（冒烟定位「骨架为什么不收 / 内容为什么没来」用） */
  ;(window as unknown as Record<string, unknown>).__assetsState = (): Record<string, unknown> => ({
    loadedOnce: loadedOnce.value,
    loading: loading.value,
    total: total.value,
    items: items.value.length
  })

  return {
    query, items, total, loading, loadedOnce,
    selectedId, detail,
    selectedIds, selectedCount, selectedAllFav, selectedRating, selectedRatingMixed, isSelected,
    importing, importNotice, notify,
    exporting,
    thumbV, bumpThumbs, thumbUrl,
    mediaRev, bumpMedia, mediaRevOf,
    aiLabels, loadAiLabels, aiSourceLabel, reloadDetail,
    cardFields, toggleCardField, viewZoom,
    detailCollapsed, toggleDetail,
    previewId, previewDirty, openPreview, closePreview, stepPreview,
    activeFilterCount, clearFilters,
    refresh, loadMore, select, loadDetail, toggleSelect, selectMany, clearSelection,
    dragIds, dragOverFolderId, dragOriginFolderId, beginDragMove, setDragOver, endDragMove,
    enterTrash, exitTrash, bulkRestore, bulkPurge, emptyTrash,
    patchLocal, saveNote, copySelection, pasteInto, bulkRate, bulkFav, bulkMove, bulkDelete, reset,
    bulkTag, selectedTagCounts,
    prunedNote, dropPrunedTagFilter
  }
})
