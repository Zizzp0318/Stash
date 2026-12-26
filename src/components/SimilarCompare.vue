<script setup lang="ts">
/**
 * 相似图「大图对比」层：覆盖在 SimilarModal 之上，用来决定保留/删除哪张。
 *
 * 四种查看方式：
 *   side   并排（panzoom 同步缩放/平移）
 *   slider 滑动分屏（拖分割线看同一位置 A/B 差异）
 *   overlay 叠加洋葱皮（A↔B 透明度 + 闪烁对比）
 *   diff   差异热力图（512px 归一化后逐像素比较，Canvas 绘制；依赖 stash 协议的 CORS 头）
 *
 * 只做「选择」：保留 A / 保留 B / 都保留 → 通知父组件标记 acts 并关闭本层，
 * 真正移入回收站仍由主弹窗的「移入回收站」按钮 + 撤销链路执行，避免对比层里误删。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import Panzoom from '@panzoom/panzoom'
import { useAssetStore } from '../stores/assets'
import { fmtSize } from '../utils/format'
import type { StashSimilarItem } from '../env'

type Mode = 'side' | 'slider' | 'overlay' | 'diff'
type DecidePayload = { delId?: number; keepId?: number; allKeep?: boolean }

const props = defineProps<{
  members: StashSimilarItem[]
  initialA: number
  initialB: number
  recommended: number
  /** 本组已处理（移入回收站/都保留）时只允许查看，不再提供标记动作 */
  locked?: boolean
}>()
const emit = defineEmits<{ (e: 'close'): void; (e: 'decide', p: DecidePayload): void }>()

const assets = useAssetStore()

/* ==================== A/B 选择 ==================== */
const aId = ref(props.initialA)
const bId = ref(props.initialB)
const aItem = computed(() => props.members.find((m) => m.id === aId.value) ?? props.members[0])
const bItem = computed(() => props.members.find((m) => m.id === bId.value) ?? props.members[1] ?? props.members[0])

function pickA(e: Event): void {
  const id = Number((e.target as HTMLSelectElement).value)
  if (id === bId.value) bId.value = aId.value
  aId.value = id
}
function pickB(e: Event): void {
  const id = Number((e.target as HTMLSelectElement).value)
  if (id === aId.value) aId.value = bId.value
  bId.value = id
}
function swap(): void {
  const t = aId.value
  aId.value = bId.value
  bId.value = t
}

/* ==================== 图片源 ==================== */
const useOriginal = ref(false)
const detailFail = ref<Record<number, boolean>>({})
const origFail = ref<Record<number, boolean>>({})
const dead = ref<Record<number, boolean>>({})

function mediaSrc(m: StashSimilarItem): string {
  return `stash://media/${m.id}`
}
function detailSrc(m: StashSimilarItem): string | null {
  return m.hash ? assets.thumbUrl(m.hash, 'detail') : null
}
function srcOf(m: StashSimilarItem): string {
  if (dead.value[m.id]) return ''
  if (useOriginal.value && !origFail.value[m.id]) return mediaSrc(m)
  if (!detailFail.value[m.id]) {
    const d = detailSrc(m)
    if (d) return d
  }
  if (!origFail.value[m.id]) return mediaSrc(m)
  return ''
}
function onImgErr(m: StashSimilarItem): void {
  if (!detailFail.value[m.id] && detailSrc(m)) {
    detailFail.value = { ...detailFail.value, [m.id]: true }
    return
  }
  if (!origFail.value[m.id]) {
    origFail.value = { ...origFail.value, [m.id]: true }
    return
  }
  dead.value = { ...dead.value, [m.id]: true }
}

/* ==================== 模式 ==================== */
const MODES: Array<{ key: Mode; label: string; title: string }> = [
  { key: 'side', label: '并排', title: '左右并排大图，可同步缩放平移' },
  { key: 'slider', label: '滑动', title: '拖动分割线对比同一位置的差异' },
  { key: 'overlay', label: '叠加', title: '半透明叠加 / 闪烁对比' },
  { key: 'diff', label: '差异', title: '差异热力图（像素级比较）' }
]
const mode = ref<Mode>('side')

/* ==================== 并排：panzoom ==================== */
const innerA = ref<HTMLElement | null>(null)
const innerB = ref<HTMLElement | null>(null)
const imgAEl = ref<HTMLImageElement | null>(null)
const imgBEl = ref<HTMLImageElement | null>(null)
const syncZoom = ref(true)
const scalePct = ref(100)

let pzA: ReturnType<typeof Panzoom> | null = null
let pzB: ReturnType<typeof Panzoom> | null = null
let wheelA: { el: HTMLElement; fn: (e: Event) => void } | null = null
let wheelB: { el: HTMLElement; fn: (e: Event) => void } | null = null
let pzElA: HTMLElement | null = null
let pzElB: HTMLElement | null = null
let syncEvA: ((e: Event) => void) | null = null
let syncEvB: ((e: Event) => void) | null = null
let syncing = false

function destroyPz(): void {
  if (wheelA) wheelA.el.removeEventListener('wheel', wheelA.fn)
  if (wheelB) wheelB.el.removeEventListener('wheel', wheelB.fn)
  if (pzElA && syncEvA) pzElA.removeEventListener('panzoom', syncEvA)
  if (pzElB && syncEvB) pzElB.removeEventListener('panzoom', syncEvB)
  wheelA = wheelB = null
  pzElA = pzElB = null
  syncEvA = syncEvB = null
  pzA?.destroy()
  pzB?.destroy()
  pzA = pzB = null
}

function setupPz(): void {
  destroyPz()
  if (mode.value !== 'side') return
  const elA = innerA.value
  const elB = innerB.value
  if (!elA || !elB) return
  const opts = {
    maxScale: 8,
    minScale: 1,
    step: 0.35,
    contain: 'outside' as const,
    panOnlyWhenZoomed: true,
    cursor: 'grab'
  }
  pzA = Panzoom(elA, opts)
  pzB = Panzoom(elB, opts)
  const onWheelA = (ev: Event): void => pzA?.zoomWithWheel(ev as WheelEvent)
  const onWheelB = (ev: Event): void => pzB?.zoomWithWheel(ev as WheelEvent)
  elA.addEventListener('wheel', onWheelA, { passive: false })
  elB.addEventListener('wheel', onWheelB, { passive: false })
  wheelA = { el: elA, fn: onWheelA }
  wheelB = { el: elB, fn: onWheelB }

  const onEvA = (e: Event): void => {
    const d = (e as CustomEvent).detail as { x: number; y: number; scale: number }
    scalePct.value = Math.round((d?.scale ?? 1) * 100)
    if (!syncZoom.value || syncing || !pzB) return
    syncing = true
    try {
      pzB.zoom(d.scale, { animate: false })
      pzB.pan(d.x, d.y, { animate: false })
    } finally {
      syncing = false
    }
  }
  const onEvB = (e: Event): void => {
    const d = (e as CustomEvent).detail as { x: number; y: number; scale: number }
    scalePct.value = Math.round((d?.scale ?? 1) * 100)
    if (!syncZoom.value || syncing || !pzA) return
    syncing = true
    try {
      pzA.zoom(d.scale, { animate: false })
      pzA.pan(d.x, d.y, { animate: false })
    } finally {
      syncing = false
    }
  }
  elA.addEventListener('panzoom', onEvA)
  elB.addEventListener('panzoom', onEvB)
  pzElA = elA
  pzElB = elB
  syncEvA = onEvA
  syncEvB = onEvB
}

function fitView(): void {
  pzA?.reset()
  pzB?.reset()
  scalePct.value = 100
}
function oneToOne(): void {
  const el = imgAEl.value ?? imgBEl.value
  if (!el || !el.naturalWidth || !el.clientWidth) return
  const s = Math.max(1, el.naturalWidth / el.clientWidth)
  pzA?.zoom(s, { animate: true })
  pzB?.zoom(s, { animate: true })
  scalePct.value = Math.round(s * 100)
}

/* ==================== 滑动分屏 ==================== */
const sliderPos = ref(50)
const singleStage = ref<HTMLElement | null>(null)
let sliderDragging = false
function updateSlider(e: PointerEvent): void {
  const el = singleStage.value
  if (!el) return
  const r = el.getBoundingClientRect()
  if (!r.width) return
  sliderPos.value = Math.max(0, Math.min(100, ((e.clientX - r.left) / r.width) * 100))
}
function onSliderDown(e: PointerEvent): void {
  sliderDragging = true
  try {
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
  } catch {
    /* ignore */
  }
  updateSlider(e)
}
function onSliderMove(e: PointerEvent): void {
  if (sliderDragging) updateSlider(e)
}
function onSliderUp(): void {
  sliderDragging = false
}

/* ==================== 叠加 / 闪烁 ==================== */
const overlayPos = ref(50)
const blinking = ref(false)
let blinkTimer: number | null = null
function stopBlink(): void {
  if (blinkTimer != null) {
    window.clearInterval(blinkTimer)
    blinkTimer = null
  }
  blinking.value = false
}
function toggleBlink(): void {
  if (blinking.value) {
    stopBlink()
    return
  }
  blinking.value = true
  blinkTimer = window.setInterval(() => {
    overlayPos.value = overlayPos.value >= 50 ? 0 : 100
  }, 800)
}

/* ==================== 差异热力图 ==================== */
const diffCanvas = ref<HTMLCanvasElement | null>(null)
const diffState = ref<'idle' | 'computing' | 'ready' | 'error'>('idle')
const diffPct = ref<number | null>(null)
const diffErr = ref('')
let diffSeq = 0

function loadCors(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('ERR_IMG'))
    img.src = url
  })
}
async function loadForDiff(m: StashSimilarItem): Promise<HTMLImageElement> {
  const d = !detailFail.value[m.id] ? detailSrc(m) : null
  if (d) {
    try {
      return await loadCors(d)
    } catch {
      detailFail.value = { ...detailFail.value, [m.id]: true }
    }
  }
  return await loadCors(mediaSrc(m))
}

function makeImageData(img: HTMLImageElement, w: number, h: number): ImageData {
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  const ctx = c.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('ERR_CANVAS')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, w, h)
  const iw = img.naturalWidth || img.width
  const ih = img.naturalHeight || img.height
  if (iw && ih) {
    const s = Math.min(w / iw, h / ih)
    const dw = iw * s
    const dh = ih * s
    ctx.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh)
  }
  return ctx.getImageData(0, 0, w, h)
}

async function computeDiff(): Promise<void> {
  const seq = ++diffSeq
  diffState.value = 'computing'
  diffErr.value = ''
  diffPct.value = null
  try {
    const a = aItem.value
    const b = bItem.value
    if (!a || !b) throw new Error('ERR_ITEM')
    const [ia, ib] = await Promise.all([loadForDiff(a), loadForDiff(b)])
    if (seq !== diffSeq) return
    // 统一缩到长边 512，保持 A 的宽高比；B 等比 contain 居中
    const aw = ia.naturalWidth || 1
    const ah = ia.naturalHeight || 1
    let W = 512
    let H = 512
    if (aw >= ah) H = Math.max(32, Math.round((512 * ah) / aw))
    else W = Math.max(32, Math.round((512 * aw) / ah))
    const da = makeImageData(ia, W, H)
    const db = makeImageData(ib, W, H)
    const srcA = da.data
    const srcB = db.data
    const canvas = diffCanvas.value
    if (!canvas) throw new Error('ERR_CANVAS')
    canvas.width = W
    canvas.height = H
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('ERR_CANVAS')
    const out = ctx.createImageData(W, H)
    const dst = out.data
    const THRESH = 10
    let changed = 0
    for (let i = 0; i < W * H; i++) {
      const o = i * 4
      const dr = Math.abs(srcA[o] - srcB[o])
      const dg = Math.abs(srcA[o + 1] - srcB[o + 1])
      const dbl = Math.abs(srcA[o + 2] - srcB[o + 2])
      const d = (dr + dg + dbl) / 3
      const lum = 0.299 * srcA[o] + 0.587 * srcA[o + 1] + 0.114 * srcA[o + 2]
      const base = Math.round(110 + lum * 0.42)
      if (d > THRESH) {
        changed++
        const k = Math.min(1, (d - THRESH) / 70)
        const heatR = 255
        const heatG = Math.round(210 - 170 * k)
        const heatB = Math.round(60 - 30 * k)
        const alpha = 0.35 + 0.6 * k
        dst[o] = Math.round(base * (1 - alpha) + heatR * alpha)
        dst[o + 1] = Math.round(base * (1 - alpha) + heatG * alpha)
        dst[o + 2] = Math.round(base * (1 - alpha) + heatB * alpha)
      } else {
        dst[o] = base
        dst[o + 1] = base
        dst[o + 2] = base
      }
      dst[o + 3] = 255
    }
    if (seq !== diffSeq) return
    ctx.putImageData(out, 0, 0)
    diffPct.value = Math.round((changed / (W * H)) * 1000) / 10
    diffState.value = 'ready'
  } catch (e) {
    if (seq !== diffSeq) return
    diffState.value = 'error'
    diffErr.value = '无法计算像素差异（图片加载或读取失败）'
  }
}

/* ==================== 元信息对比 ==================== */
function fmtDay(ts: number): string {
  const d = new Date(ts)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${mm}-${dd}`
}
const pixelsA = computed(() => (aItem.value?.w && aItem.value?.h ? aItem.value.w * aItem.value.h : 0))
const pixelsB = computed(() => (bItem.value?.w && bItem.value?.h ? bItem.value.w * bItem.value.h : 0))
function better(which: 'res' | 'size'): 'a' | 'b' | '' {
  const a = aItem.value
  const b = bItem.value
  if (!a || !b) return ''
  if (which === 'res') {
    if (!pixelsA.value || !pixelsB.value || pixelsA.value === pixelsB.value) return ''
    return pixelsA.value > pixelsB.value ? 'a' : 'b'
  }
  if (a.size === b.size) return ''
  return a.size > b.size ? 'a' : 'b'
}

/* ==================== 动作 / 键盘 ==================== */
function keepA(): void {
  if (!aItem.value || !bItem.value) return
  emit('decide', { keepId: aItem.value.id, delId: bItem.value.id })
}
function keepB(): void {
  if (!aItem.value || !bItem.value) return
  emit('decide', { keepId: bItem.value.id, delId: aItem.value.id })
}
function keepBoth(): void {
  emit('decide', { allKeep: true })
}
function close(): void {
  emit('close')
}
function onKey(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    e.preventDefault()
    e.stopPropagation()
    close()
    return
  }
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    // 别让方向键穿透到主弹窗去切「上一组 / 下一组」
    e.preventDefault()
    e.stopPropagation()
  }
}

/* ==================== 生命周期 / 监听 ==================== */
function afterPairChange(): void {
  detailFail.value = {}
  origFail.value = {}
  dead.value = {}
  scalePct.value = 100
  sliderPos.value = 50
  overlayPos.value = 50
  stopBlink()
  nextTick(() => {
    if (mode.value === 'side') setupPz()
  })
}

watch([aId, bId], () => {
  afterPairChange()
  if (mode.value === 'diff') void computeDiff()
})

watch(mode, (m) => {
  if (m !== 'overlay') stopBlink()
  if (m === 'side') {
    nextTick(() => setupPz())
  } else {
    destroyPz()
  }
  if (m === 'diff') void computeDiff()
})

watch(useOriginal, () => {
  if (mode.value === 'side') fitView()
  if (mode.value === 'diff') void computeDiff()
})

onMounted(() => {
  document.addEventListener('keydown', onKey, true)
  nextTick(() => {
    if (mode.value === 'side') setupPz()
    if (mode.value === 'diff') void computeDiff()
  })
})
onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKey, true)
  destroyPz()
  stopBlink()
  diffSeq++
})
</script>

<template>
  <div class="cmp-root" data-sm-compare-stage>
    <!-- 顶部工具栏 -->
    <header class="cmp-top">
      <div class="cmp-pair">
        <label class="cmp-pick">
          <span class="cmp-tag a">A</span>
          <select :value="aId" data-cmp-a @change="pickA">
            <option v-for="m in members" :key="m.id" :value="m.id">{{ m.name }}</option>
          </select>
        </label>
        <button type="button" class="cmp-icon" data-cmp-swap title="交换 A / B" @click="swap">
          <svg viewBox="0 0 16 16" fill="none"><path d="M2.5 5.5h10M9.5 2.7l3 2.8-3 2.8M13.5 10.5h-10M6.5 7.7l-3 2.8 3 2.8" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" /></svg>
        </button>
        <label class="cmp-pick">
          <span class="cmp-tag b">B</span>
          <select :value="bId" data-cmp-b @change="pickB">
            <option v-for="m in members" :key="m.id" :value="m.id">{{ m.name }}</option>
          </select>
        </label>
      </div>

      <div class="cmp-modes" role="tablist" aria-label="对比方式">
        <button
          v-for="m in MODES"
          :key="m.key"
          type="button"
          class="cmp-modebtn"
          :class="{ on: mode === m.key }"
          :data-cmp-mode="m.key"
          :title="m.title"
          @click="mode = m.key"
        >{{ m.label }}</button>
      </div>

      <div class="cmp-tools">
        <button
          type="button"
          class="cmp-tool"
          :class="{ on: useOriginal }"
          data-cmp-orig
          title="优先加载原图（否则用 800px 细节缩略图）"
          @click="useOriginal = !useOriginal"
        >原图</button>
        <template v-if="mode === 'side'">
          <button
            type="button"
            class="cmp-tool"
            :class="{ on: syncZoom }"
            data-cmp-sync
            title="两侧同步缩放 / 平移"
            @click="syncZoom = !syncZoom"
          >同步</button>
          <button type="button" class="cmp-tool" data-cmp-fit title="适应窗口" @click="fitView">适应</button>
          <button type="button" class="cmp-tool" data-cmp-11 title="按原图 1:1 显示" @click="oneToOne">1:1</button>
          <span class="cmp-zoom">{{ scalePct }}%</span>
        </template>
        <template v-else-if="mode === 'overlay'">
          <button
            type="button"
            class="cmp-tool"
            :class="{ on: blinking }"
            data-cmp-blink
            title="每 0.8 秒在 A / B 间切换"
            @click="toggleBlink"
          >闪烁</button>
        </template>
        <button type="button" class="cmp-icon" data-cmp-close title="关闭对比（Esc）" @click="close">
          <svg viewBox="0 0 16 16" fill="none"><path d="M3.6 3.6l8.8 8.8M12.4 3.6l-8.8 8.8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" /></svg>
        </button>
      </div>
    </header>

    <!-- 舞台 -->
    <div class="cmp-stage" data-cmp-stage :data-cmp-active-mode="mode">
      <!-- 并排 -->
      <div v-if="mode === 'side'" class="cmp-side">
        <div class="cmp-pane">
          <div class="cmp-pane-label"><span class="cmp-tag a">A</span>{{ aItem.name }}<em v-if="aItem.id === recommended">推荐保留</em></div>
          <div class="cmp-viewport">
            <div ref="innerA" class="cmp-inner" data-cmp-pane="a">
              <img
                v-if="aItem && srcOf(aItem)"
                ref="imgAEl"
                :key="'a' + aItem.id + srcOf(aItem)"
                :src="srcOf(aItem)"
                alt=""
                draggable="false"
                @error="onImgErr(aItem)"
              />
              <div v-else class="cmp-img-fallback">无法预览</div>
            </div>
          </div>
        </div>
        <div class="cmp-pane">
          <div class="cmp-pane-label"><span class="cmp-tag b">B</span>{{ bItem.name }}<em v-if="bItem.id === recommended">推荐保留</em></div>
          <div class="cmp-viewport">
            <div ref="innerB" class="cmp-inner" data-cmp-pane="b">
              <img
                v-if="bItem && srcOf(bItem)"
                ref="imgBEl"
                :key="'b' + bItem.id + srcOf(bItem)"
                :src="srcOf(bItem)"
                alt=""
                draggable="false"
                @error="onImgErr(bItem)"
              />
              <div v-else class="cmp-img-fallback">无法预览</div>
            </div>
          </div>
        </div>
      </div>

      <!-- 滑动分屏 -->
      <div
        v-else-if="mode === 'slider'"
        ref="singleStage"
        class="cmp-single"
        data-cmp-slider
        @pointerdown="onSliderDown"
        @pointermove="onSliderMove"
        @pointerup="onSliderUp"
        @pointercancel="onSliderUp"
      >
        <div class="cmp-layer">
          <img
            v-if="aItem && srcOf(aItem)"
            :key="'sa' + aItem.id + srcOf(aItem)"
            :src="srcOf(aItem)"
            alt=""
            draggable="false"
            @error="onImgErr(aItem)"
          />
        </div>
        <div class="cmp-layer cmp-layer-top" :style="{ clipPath: `inset(0 0 0 ${sliderPos}%)` }">
          <img
            v-if="bItem && srcOf(bItem)"
            :key="'sb' + bItem.id + srcOf(bItem)"
            :src="srcOf(bItem)"
            alt=""
            draggable="false"
            @error="onImgErr(bItem)"
          />
        </div>
        <span class="cmp-side-tag a">A</span>
        <span class="cmp-side-tag b">B</span>
        <div class="cmp-divider" :style="{ left: sliderPos + '%' }">
          <span class="cmp-handle"><i></i><i></i></span>
        </div>
      </div>

      <!-- 叠加 / 闪烁 -->
      <div v-else-if="mode === 'overlay'" class="cmp-single cmp-overlay" data-cmp-overlay>
        <div class="cmp-layer">
          <img
            v-if="aItem && srcOf(aItem)"
            :key="'oa' + aItem.id + srcOf(aItem)"
            :src="srcOf(aItem)"
            alt=""
            draggable="false"
            @error="onImgErr(aItem)"
          />
        </div>
        <div class="cmp-layer cmp-layer-top" :style="{ opacity: overlayPos / 100 }">
          <img
            v-if="bItem && srcOf(bItem)"
            :key="'ob' + bItem.id + srcOf(bItem)"
            :src="srcOf(bItem)"
            alt=""
            draggable="false"
            @error="onImgErr(bItem)"
          />
        </div>
        <span class="cmp-side-tag a">A</span>
        <span class="cmp-side-tag b">B {{ overlayPos }}%</span>
      </div>

      <!-- 差异热力图 -->
      <div v-else class="cmp-diff" data-cmp-diff>
        <div v-if="diffState === 'computing'" class="cmp-diff-msg">正在计算像素差异…</div>
        <div v-else-if="diffState === 'error'" class="cmp-diff-msg">{{ diffErr }}</div>
        <canvas v-show="diffState === 'ready'" ref="diffCanvas" class="cmp-diff-canvas" data-cmp-diff-canvas></canvas>
        <div v-if="diffState === 'ready'" class="cmp-diff-legend">
          <span class="cmp-diff-pct" data-cmp-diff-pct>
            {{ (diffPct ?? 0) === 0 ? '像素一致（差异 0%）' : `差异像素 ${(diffPct ?? 0).toFixed(1)}%` }}
          </span>
          <span class="cmp-diff-scale"><i></i>灰：相同　<i class="hot"></i>红：差异</span>
        </div>
      </div>
    </div>

    <!-- 叠加透明度控制 -->
    <div v-if="mode === 'overlay'" class="cmp-subbar">
      <span>A</span>
      <input v-model.number="overlayPos" type="range" min="0" max="100" step="1" data-cmp-overlay-range />
      <span>B</span>
      <span class="cmp-subhint">拖动滑块看 B 的透明度（0% = 只看 A，100% = 只看 B）</span>
    </div>
    <div v-else-if="mode === 'slider'" class="cmp-subbar">
      <span class="cmp-subhint">拖动画面里的分割线，左 A / 右 B；也可以在画面上按住拖动</span>
    </div>

    <!-- 信息对比条 -->
    <section class="cmp-meta" data-cmp-meta>
      <div class="cmp-meta-row head">
        <span></span>
        <span><b class="cmp-tag a">A</b>{{ aItem.name }}<em v-if="aItem.id === recommended">推荐保留</em></span>
        <span><b class="cmp-tag b">B</b>{{ bItem.name }}<em v-if="bItem.id === recommended">推荐保留</em></span>
      </div>
      <div class="cmp-meta-row">
        <span class="k">分辨率</span>
        <span :class="{ best: better('res') === 'a' }">{{ aItem.w && aItem.h ? `${aItem.w} × ${aItem.h}` : '未知' }}</span>
        <span :class="{ best: better('res') === 'b' }">{{ bItem.w && bItem.h ? `${bItem.w} × ${bItem.h}` : '未知' }}</span>
      </div>
      <div class="cmp-meta-row">
        <span class="k">体积</span>
        <span :class="{ best: better('size') === 'a' }">{{ fmtSize(aItem.size) }}</span>
        <span :class="{ best: better('size') === 'b' }">{{ fmtSize(bItem.size) }}</span>
      </div>
      <div class="cmp-meta-row">
        <span class="k">格式 / 日期</span>
        <span>{{ aItem.fmt }} · {{ fmtDay(aItem.date) }}</span>
        <span>{{ bItem.fmt }} · {{ fmtDay(bItem.date) }}</span>
      </div>
      <div class="cmp-meta-row">
        <span class="k">文件夹</span>
        <span class="ell" :title="aItem.folder">{{ aItem.folder }}</span>
        <span class="ell" :title="bItem.folder">{{ bItem.folder }}</span>
      </div>
    </section>

    <!-- 底部动作 -->
    <footer class="cmp-foot">
      <span class="cmp-hint">选择只回到列表标红待删项，仍需在主弹窗点「移入回收站」确认</span>
      <div v-if="!locked" class="cmp-acts">
        <button type="button" class="cmp-btn primary" data-cmp-keep-a @click="keepA">保留 A，删 B</button>
        <button type="button" class="cmp-btn primary" data-cmp-keep-b @click="keepB">保留 B，删 A</button>
        <button type="button" class="cmp-btn" data-cmp-keep-both @click="keepBoth">都保留</button>
      </div>
      <span v-else class="cmp-hint">本组已处理，仅可查看对比</span>
    </footer>
  </div>
</template>

<style scoped>
:where(.cmp-root) button,
:where(.cmp-root) select,
:where(.cmp-root) input {
  margin: 0;
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
}
.cmp-root {
  position: absolute;
  inset: 0;
  z-index: 20;
  display: flex;
  flex-direction: column;
  background: var(--bg-panel);
  color: var(--text-1);
}

/* ---------- 顶栏 ---------- */
.cmp-top {
  flex-shrink: 0;
  display: flex; align-items: center; gap: 10px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
}
.cmp-pair { display: flex; align-items: center; gap: 4px; min-width: 0; }
.cmp-pick {
  display: flex; align-items: center; gap: 5px;
  min-width: 0; max-width: 190px;
  padding: 3px 6px 3px 5px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--bg-input);
}
.cmp-pick select {
  min-width: 0; max-width: 150px;
  font-size: 12px; font-family: var(--font);
  color: var(--text-1);
  outline: none;
  cursor: pointer;
  text-overflow: ellipsis;
}
.cmp-tag {
  flex: none;
  display: inline-grid; place-items: center;
  width: 18px; height: 18px;
  border-radius: 5px;
  font-size: 10px; font-weight: 700; font-style: normal;
  color: #fff;
}
.cmp-tag.a { background: #3b7ddd; }
.cmp-tag.b { background: #d17a22; }
.cmp-icon {
  width: 28px; height: 28px; flex: none;
  display: grid; place-items: center;
  border-radius: 6px;
  color: var(--text-2);
  transition: background 0.15s ease, color 0.15s ease;
}
.cmp-icon:hover { background: var(--bg-hover); color: var(--text-1); }
.cmp-icon svg { width: 15px; height: 15px; }

.cmp-modes {
  margin-left: auto;
  display: flex;
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
  flex: none;
}
.cmp-modebtn {
  padding: 5px 11px;
  font-size: 12px; font-family: var(--font);
  color: var(--text-2);
  transition: background 0.15s ease, color 0.15s ease;
}
.cmp-modebtn:hover:not(.on) { color: var(--text-1); }
.cmp-modebtn.on { background: var(--accent-soft); color: var(--text-1); }

.cmp-tools { display: flex; align-items: center; gap: 4px; flex: none; }
.cmp-tool {
  height: 26px; padding: 0 9px;
  border: 1px solid var(--border);
  border-radius: 6px;
  font-size: 11.5px; font-family: var(--font);
  color: var(--text-2);
  transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
}
.cmp-tool:hover { color: var(--text-1); background: var(--bg-hover); }
.cmp-tool.on { color: var(--accent); border-color: var(--accent-border); background: var(--accent-soft); }
.cmp-zoom {
  min-width: 42px; text-align: right;
  font-size: 11px; color: var(--text-3);
  font-variant-numeric: tabular-nums;
}

/* ---------- 舞台 ---------- */
.cmp-stage {
  flex: 1; min-height: 0;
  position: relative;
  background: var(--bg-media, #111214);
  overflow: hidden;
}
.cmp-side { display: grid; grid-template-columns: 1fr 1fr; height: 100%; gap: 1px; background: var(--border); }
.cmp-pane { display: flex; flex-direction: column; min-width: 0; min-height: 0; background: var(--bg-media, #111214); }
.cmp-pane-label {
  flex-shrink: 0;
  display: flex; align-items: center; gap: 6px;
  padding: 7px 10px;
  font-size: 11.5px; color: var(--text-2);
  background: color-mix(in srgb, var(--bg-panel) 88%, transparent);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.cmp-pane-label em { margin-left: auto; font-style: normal; font-size: 10.5px; color: var(--accent); }
.cmp-viewport { position: relative; flex: 1; min-height: 0; overflow: hidden; }
.cmp-inner {
  position: absolute; inset: 0;
  display: flex; align-items: center; justify-content: center;
  cursor: grab;
  touch-action: none;
}
.cmp-inner img {
  display: block;
  max-width: 100%; max-height: 100%;
  object-fit: contain;
  user-select: none; pointer-events: none;
}
.cmp-img-fallback {
  font-size: 12px; color: var(--text-3);
}

.cmp-single {
  position: absolute; inset: 0;
  display: grid; place-items: center;
  overflow: hidden;
  cursor: ew-resize;
  touch-action: none;
  user-select: none;
}
.cmp-layer {
  position: absolute; inset: 0;
  display: flex; align-items: center; justify-content: center;
}
.cmp-layer img {
  display: block;
  max-width: 100%; max-height: 100%;
  object-fit: contain;
  pointer-events: none;
}
.cmp-layer-top { pointer-events: none; }
.cmp-side-tag {
  position: absolute; top: 10px;
  padding: 2px 8px; border-radius: 6px;
  font-size: 11px; font-weight: 700; color: #fff;
  background: rgba(12, 12, 14, 0.66);
  backdrop-filter: blur(4px);
  pointer-events: none;
}
.cmp-side-tag.a { left: 10px; }
.cmp-side-tag.b { right: 10px; }
.cmp-divider {
  position: absolute; top: 0; bottom: 0;
  width: 2px; margin-left: -1px;
  background: rgba(255, 255, 255, 0.82);
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.35);
  pointer-events: none;
}
.cmp-handle {
  position: absolute; left: 50%; top: 50%;
  transform: translate(-50%, -50%);
  width: 28px; height: 28px; border-radius: 50%;
  display: flex; align-items: center; justify-content: center; gap: 3px;
  background: rgba(20, 20, 22, 0.82);
  border: 1px solid rgba(255, 255, 255, 0.55);
  color: #fff;
}
.cmp-handle i { display: block; width: 6px; height: 6px; border-left: 1.4px solid currentColor; border-top: 1.4px solid currentColor; }
.cmp-handle i:first-child { transform: rotate(-45deg); }
.cmp-handle i:last-child { transform: rotate(135deg); }

.cmp-overlay { cursor: default; }

/* 差异热力图 */
.cmp-diff {
  position: absolute; inset: 0;
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 10px;
  padding: 14px;
}
.cmp-diff-canvas {
  max-width: 100%; max-height: calc(100% - 34px);
  object-fit: contain;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: #fff;
}
.cmp-diff-msg { font-size: 12.5px; color: var(--text-3); }
.cmp-diff-legend {
  display: flex; align-items: center; gap: 16px;
  font-size: 11.5px; color: var(--text-2);
}
.cmp-diff-pct { font-weight: 600; color: var(--text-1); }
.cmp-diff-scale { display: inline-flex; align-items: center; gap: 5px; color: var(--text-3); }
.cmp-diff-scale i {
  display: inline-block; width: 10px; height: 10px; border-radius: 2px;
  background: #8b8f96;
}
.cmp-diff-scale i.hot { background: #e0483e; margin-left: 8px; }

/* 子栏（overlay/slider 提示） */
.cmp-subbar {
  flex-shrink: 0;
  display: flex; align-items: center; gap: 8px;
  padding: 7px 16px;
  border-top: 1px solid var(--border-soft);
  font-size: 11.5px; color: var(--text-2);
}
.cmp-subbar input[type='range'] { width: 220px; accent-color: var(--accent); }
.cmp-subhint { color: var(--text-3); }

/* ---------- 元信息 ---------- */
.cmp-meta {
  flex-shrink: 0;
  padding: 8px 16px;
  border-top: 1px solid var(--border);
  font-size: 11.5px; color: var(--text-2);
}
.cmp-meta-row {
  display: grid;
  grid-template-columns: 78px minmax(0, 1fr) minmax(0, 1fr);
  gap: 10px;
  align-items: center;
  padding: 3px 0;
}
.cmp-meta-row.head { color: var(--text-1); font-weight: 600; padding-bottom: 5px; }
.cmp-meta-row.head span { display: flex; align-items: center; gap: 6px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cmp-meta-row.head em { font-style: normal; font-size: 10.5px; color: var(--accent); font-weight: 500; }
.cmp-meta-row .k { color: var(--text-3); }
.cmp-meta-row .ell { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cmp-meta-row .best { color: var(--accent); font-weight: 600; }
.cmp-meta-row .best::after { content: ' · 更优'; font-size: 10.5px; font-weight: 500; }

/* ---------- 底部 ---------- */
.cmp-foot {
  flex-shrink: 0;
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 10px 16px;
  border-top: 1px solid var(--border);
}
.cmp-hint { font-size: 11.5px; color: var(--text-3); }
.cmp-acts { display: flex; align-items: center; gap: 8px; flex: none; }
.cmp-btn {
  height: 32px; padding: 0 13px;
  border: 1px solid var(--border);
  border-radius: 8px;
  font-size: 12.5px; font-family: var(--font);
  color: var(--text-2);
  transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
}
.cmp-btn:hover { background: var(--bg-hover); color: var(--text-1); }
.cmp-btn.primary {
  border-color: var(--accent-border);
  background: var(--accent-soft);
  color: var(--text-1);
}
.cmp-btn.primary:hover { filter: brightness(1.04); }
</style>
