// 结构比对模式（AntiDupl 风格）冒烟（--smoke-similar-struct）
//
// 夹具：同一线稿的 PNG / JPEG 缩小版 / WEBP 压缩版（应成一组）+ 不同构图的另一张线稿（不应入组）。
// 覆盖：服务层结构分组（阈值 3% / 0.5% 严格档）、g32 派生字段回填；弹窗手动切「结构比对」、
// 指标文案、阈值按钮（3% → 6% 重扫）。
import { app, BrowserWindow } from 'electron'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import sharp from 'sharp'
import { unwatchLibrary } from './watcher'
import { closeCurrent, createLibrary, forgetLibrary, requireCurrent } from './library'
import { importFiles } from './importer'
import { patchSettings } from './config'
import { detectAndScan } from './similar'

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

const A = '线稿A.png'
const A_SMALL = '线稿A_缩小.jpg'
const A_WEBP = '线稿A_压缩.webp'
const B = '线稿B.png'

const SVG_A = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="960">
  <rect width="640" height="960" fill="#ffffff"/>
  <g fill="none" stroke="#222222" stroke-width="7" stroke-linejoin="round" stroke-linecap="round">
    <circle cx="320" cy="170" r="62"/>
    <path d="M320 232 L320 520"/>
    <path d="M320 300 L190 420 M320 300 L450 420"/>
    <path d="M320 520 L230 760 M320 520 L420 760"/>
    <path d="M230 760 L190 880 M420 760 L470 880"/>
    <path d="M258 170 h18 M364 170 h18 M300 210 q20 16 40 0"/>
  </g>
</svg>`

const SVG_B = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="960">
  <rect width="640" height="960" fill="#ffffff"/>
  <g fill="none" stroke="#222222" stroke-width="7" stroke-linejoin="round" stroke-linecap="round">
    <circle cx="250" cy="260" r="58"/>
    <path d="M250 318 L300 560"/>
    <path d="M270 370 L140 250 M285 360 L460 300"/>
    <path d="M300 560 q-130 30 -90 200 q40 60 130 20"/>
    <path d="M320 580 q150 -20 180 120"/>
    <circle cx="480" cy="700" r="42"/>
  </g>
</svg>`

export async function runSmokeSimilarStruct(win: BrowserWindow): Promise<void> {
  const R: Record<string, unknown> = {}
  const jsErrors: Array<{ code: string; error: string }> = []
  const js = async <T = unknown>(code: string): Promise<T | null> => {
    try {
      return (await win.webContents.executeJavaScript(code)) as T
    } catch (e) {
      jsErrors.push({ code: code.replace(/\s+/g, ' ').slice(0, 160), error: String(e).slice(0, 160) })
      return null
    }
  }
  const rawJs = (code: string): Promise<unknown> => win.webContents.executeJavaScript(code)
  const onceLoaded = (): Promise<void> =>
    new Promise((resolve) => win.webContents.once('did-finish-load', () => resolve()))
  const waitUntil = async (expr: string, timeoutMs = 30000): Promise<boolean> => {
    const t0 = Date.now()
    while (Date.now() - t0 < timeoutMs) {
      if (await js<boolean>(expr)) return true
      await sleep(100)
    }
    return false
  }
  const click = async (sel: string): Promise<boolean> =>
    ((await js(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true })()`)) as
      | boolean
      | null) ?? false
  const text = async (sel: string): Promise<string> =>
    ((await js(`document.querySelector(${JSON.stringify(sel)})?.textContent?.trim() ?? ''`)) as string | null) ?? ''
  const count = async (sel: string): Promise<number> =>
    ((await js(`document.querySelectorAll(${JSON.stringify(sel)}).length`)) as number | null) ?? 0
  const namesOf = (g: { members: Array<{ name: string }> } | undefined): string =>
    (g?.members ?? []).map((m) => m.name).slice().sort().join('|')

  let dir: string | null = null
  let libPath = ''
  try {
    await sleep(1200)
    dir = mkdtempSync(join(tmpdir(), 'stash-smoke-struct-'))
    libPath = createLibrary({ name: 'structlib', parentDir: dir }).path
    const basePng = await sharp(Buffer.from(SVG_A)).png().toBuffer()
    const files: string[] = []
    const put = (name: string, buf: Buffer): void => {
      const p = join(dir as string, name)
      writeFileSync(p, buf)
      files.push(p)
    }
    put(A, basePng)
    await sharp(basePng).resize(480, 720, { fit: 'fill' }).jpeg({ quality: 88 }).toFile(join(dir, A_SMALL))
    files.push(join(dir, A_SMALL))
    await sharp(basePng).resize(560, 840, { fit: 'fill' }).webp({ quality: 82 }).toFile(join(dir, A_WEBP))
    files.push(join(dir, A_WEBP))
    await sharp(Buffer.from(SVG_B)).png().toFile(join(dir, B))
    files.push(join(dir, B))
    patchSettings({ importing: { dedupe: false } })
    const imported = await new Promise<{ added: number }>((resolve) =>
      importFiles({ paths: files, folderId: null, mode: 'copy', onDone: (x) => resolve(x) })
    )
    R.imported = imported.added

    await rawJs(`window.stash.library.open(${JSON.stringify(libPath)}).then(() => location.reload())`)
    await onceLoaded()
    await sleep(2500)

    // ---------- 服务层 ----------
    const r3 = await detectAndScan({}, { mode: 'struct', structDiff: 3 })
    const g3 = r3.groups[0]
    const row = requireCurrent()
      .db.prepare("SELECT length(g32) AS len FROM assets WHERE name=?")
      .get(A) as { len: number | null }
    const rStrict = await detectAndScan({}, { mode: 'struct', structDiff: 0.2 })
    R.service = {
      mode: r3.mode,
      scanned: r3.scanned,
      pending: r3.pending,
      groups: r3.groups.map((g) => ({ names: namesOf(g), sim: g.sim, diff: g.structDiff })),
      thresholds: r3.thresholds,
      g32len: row?.len,
      strictGroups: rStrict.groups.length,
      strictDetail: rStrict.groups.map((g) => ({ names: namesOf(g), diff: g.structDiff, sim: g.sim }))
    }

    // ---------- UI：切结构比对 ----------
    await click('[data-dup-entry]')
    await waitUntil("!!document.querySelector('[data-sm-compare]') || !!document.querySelector('[data-sm-done]')", 15000)
    const switched = await click('[data-sm-mode="struct"]')
    const ready = await waitUntil(
      "!!document.querySelector('[data-sm-compare]') || !!document.querySelector('[data-sm-done]')",
      30000
    )
    await sleep(350)
    const filterNear = await text('[data-sm-filter="near"]')
    const kind = await text('.sm-kind')
    const metrics = await text('[data-sm-metrics]')
    const threshText = await text('[data-sm-struct-threshold]')
    const listCount = await count('[data-sm-group]')
    const cards = await count('[data-sm-card]')
    const clickedThr = await click('[data-sm-struct-threshold]')
    await sleep(400)
    await waitUntil(
      "!!document.querySelector('[data-sm-compare]') || !!document.querySelector('[data-sm-done]')",
      15000
    )
    await sleep(250)
    const threshText2 = await text('[data-sm-struct-threshold]')
    const listCount2 = await count('[data-sm-group]')
    R.ui = { switched, ready, filterNear, kind, metrics, threshText, listCount, cards, clickedThr, threshText2, listCount2 }

    const expected = [A, A_SMALL, A_WEBP].slice().sort().join('|')
    R.checks = {
      importedFour: imported.added === 4,
      g32Stored: (R.service as any)?.g32len === 1024,
      structGroups: (R.service as any)?.groups?.length === 1 &&
        (R.service as any)?.groups?.[0]?.names === expected &&
        !String((R.service as any)?.groups?.[0]?.names).includes(B),
      structThresholdApplied:
        (R.service as any)?.thresholds?.structDiff === 3 &&
        ((R.service as any)?.groups?.[0]?.diff ?? 99) <= 3 &&
        ((R.service as any)?.groups?.[0]?.sim ?? 0) >= 97,
      strictExcludes: (R.service as any)?.strictGroups === 0,
      uiSwitch:
        switched === true && ready === true && String(filterNear).includes('结构相似') &&
        String(kind).includes('结构相似') && listCount === 1 && cards === 3,
      uiStructMetrics:
        String(metrics).includes('结构差异') && String(metrics).includes('灰度 32×32') &&
        String(metrics).includes('MSE + SSIM'),
      uiThresholdCycles:
        String(threshText).includes('3%') && clickedThr === true && String(threshText2).includes('6%') &&
        listCount2 >= 1,
      noJsErrors: jsErrors.length === 0
    }
    R.ok = Object.values(R.checks as Record<string, boolean>).every(Boolean)
  } catch (e) {
    R.ok = false
    R.error = String((e as Error).stack ?? e)
  } finally {
    R.jsErrors = jsErrors
    unwatchLibrary()
    try {
      if (libPath) forgetLibrary(libPath)
    } catch (e) {
      R.cleanupError = String(e)
    }
    closeCurrent()
    try {
      if (dir) rmSync(dir, { recursive: true, force: true })
    } catch (e) {
      R.cleanupError = `${R.cleanupError ? `${R.cleanupError}；` : ''}临时目录清理失败：${String((e as Error).message ?? e)}`
    }
    console.log('[SMOKE-SIMILAR-STRUCT] ' + JSON.stringify(R))
    app.exit(0)
  }
}
