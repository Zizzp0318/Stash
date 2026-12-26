// AI 相似检测（imagededup CNN）冒烟（--smoke-similar-cnn）
//
// 需要预先准备 AI 组件并设置环境变量 `STASH_SIMILAR_WORKER_DIR` 指向它（含 stash-similar-worker.exe）。
// 未设置时只验证「切到 AI 特征 → 显示组件安装引导」，其余断言跳过（skipped: true）。
//
// 夹具（5 张）：原图/子副本（字节相同）、原图缩放到 JPEG（近似）、原图换配色（颜色否决应挡掉）、无关插画
// 覆盖：服务层 CNN 特征计算 + 入库缓存 + 余弦分组 + 颜色否决；弹窗里手动切 AI 模式、指标文案、色差否决开关。
import { app, BrowserWindow } from 'electron'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import sharp from 'sharp'
import { unwatchLibrary } from './watcher'
import { closeCurrent, createLibrary, forgetLibrary, requireCurrent } from './library'
import { importFiles } from './importer'
import { patchSettings } from './config'
import { detectAndScan } from './similar'
import { CNN_MODEL, countMissingCnn, workerStatus } from './similar-cnn'

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

const ORIG = '原图.png'
const COPY = '原图 副本.png'
const SMALL = '原图_缩小.jpg'
const RECOLOR = '原图_换色.jpg'
const OTHER = '无关插画.png'

const SVG_A = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480">
  <defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#2b1055"/><stop offset="0.55" stop-color="#7b2d6e"/><stop offset="1" stop-color="#ff9a56"/>
  </linearGradient></defs>
  <rect width="640" height="480" fill="url(#g)"/>
  <circle cx="470" cy="150" r="92" fill="#ffe27a"/>
  <path d="M0 360 L120 280 L250 350 L390 250 L520 330 L640 270 L640 480 L0 480 Z" fill="#1b1233"/>
  <rect x="40" y="40" width="120" height="36" rx="10" fill="#ffffff" opacity="0.55"/>
</svg>`

const SVG_B = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480">
  <rect width="640" height="480" fill="#eef1f5"/>
  <g fill="#2f8f5b">${[0, 1, 2, 3, 4, 5, 6].map((r) => [0, 1, 2, 3, 4, 5, 6, 7, 8].map((c) => `<circle cx="${400 + c * 26}" cy="${50 + r * 26}" r="7"/>`).join('')).join('')}</g>
  <path d="M60 420 L200 80 L340 420 Z" fill="#d64545"/>
  <rect x="60" y="420" width="280" height="30" fill="#2d3340"/>
</svg>`

export async function runSmokeSimilarCnn(win: BrowserWindow): Promise<void> {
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
  const waitUntil = async (expr: string, timeoutMs = 120000): Promise<boolean> => {
    const t0 = Date.now()
    while (Date.now() - t0 < timeoutMs) {
      if (await js<boolean>(expr)) return true
      await sleep(120)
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

  let dir: string | null = null
  let libPath = ''
  const db = (): ReturnType<typeof requireCurrent>['db'] => requireCurrent().db
  const absOf = (rel: string): string => join(libPath, ...rel.split('/'))

  try {
    await sleep(1200)
    dir = mkdtempSync(join(tmpdir(), 'stash-smoke-cnn-'))
    libPath = createLibrary({ name: 'cnnlib', parentDir: dir }).path

    const basePng = await sharp(Buffer.from(SVG_A)).png().toBuffer()
    const files: string[] = []
    const put = (name: string, buf: Buffer): void => {
      const p = join(dir as string, name)
      writeFileSync(p, buf)
      files.push(p)
    }
    put(ORIG, basePng)
    put(COPY, basePng)
    await sharp(basePng).resize(480, 360, { fit: 'fill' }).jpeg({ quality: 70 }).toFile(join(dir, SMALL))
    files.push(join(dir, SMALL))
    await sharp(basePng).modulate({ hue: 150, saturation: 1.25 }).jpeg({ quality: 85 }).toFile(join(dir, RECOLOR))
    files.push(join(dir, RECOLOR))
    await sharp(Buffer.from(SVG_B)).png().toFile(join(dir, OTHER))
    files.push(join(dir, OTHER))

    patchSettings({ importing: { dedupe: false } })
    const imported = await new Promise<{ added: number }>((resolve) =>
      importFiles({ paths: files, folderId: null, mode: 'copy', onDone: (x) => resolve(x) })
    )
    R.imported = imported.added
    const status = workerStatus()
    R.worker = status

    await rawJs(`window.stash.library.open(${JSON.stringify(libPath)}).then(() => location.reload())`)
    await onceLoaded()
    await sleep(2500)

    if (!status.installed) {
      // 没装组件：切 AI 模式应出现安装引导而不是报错/空态
      await click('[data-dup-entry]')
      await waitUntil("!!document.querySelector('[data-sm-compare]') || !!document.querySelector('[data-sm-done]')", 20000)
      const hashFirstReady = await waitUntil(
        "!!document.querySelector('[data-sm-compare]') || !!document.querySelector('[data-sm-done]')",
        20000
      )
      await click('[data-sm-mode="cnn"]')
      const installShown = await waitUntil("!!document.querySelector('[data-sm-install]')", 8000)
      /*
       * 回归（用户实测）：AI 模式 + 组件未装时**关闭弹窗再重开**（切库后重开同理）——
       * 重开会再次触发 scan() 并命中「组件未安装」提前 return；旧实现 inflight 没复位，
       * 之后点「指纹检测 / 结构比对」全被 `if (inflight) return` 吞掉（按钮无反应）。
       */
      await click('[data-sm-close]')
      const closedOk = await waitUntil("!document.querySelector('[data-similar-modal]')", 5000)
      await click('[data-dup-entry]')
      const reopenedInstall = await waitUntil("!!document.querySelector('[data-sm-install]')", 8000)
      await sleep(350)
      await click('[data-sm-mode="hash"]')
      const hashSwitched = await waitUntil(
        "document.querySelector('[data-sm-mode=\"hash\"]')?.classList.contains('on') === true",
        8000
      )
      const hashReady = hashSwitched
        ? await waitUntil(
            "!!document.querySelector('[data-sm-compare]') || !!document.querySelector('[data-sm-done]')",
            20000
          )
        : false
      await click('[data-sm-mode="struct"]')
      const structSwitched = await waitUntil(
        "document.querySelector('[data-sm-mode=\"struct\"]')?.classList.contains('on') === true",
        8000
      )
      R.skipped = true
      R.ui = { hashFirstReady, closedOk, reopenedInstall, hashSwitched, hashReady, structSwitched }
      R.checks = {
        installGuideShown: installShown,
        reopenThenSwitchBack: closedOk && reopenedInstall && hashSwitched && hashReady,
        structSwitchable: structSwitched,
        noJsErrors: jsErrors.length === 0
      }
      R.ok = Object.values(R.checks as Record<string, boolean>).every(Boolean)
      return
    }

    // ---------- 服务层：CNN 检测（颜色否决 开） ----------
    const prog: Array<{ done: number; total: number; phase: string }> = []
    const rVeto = await detectAndScan({}, { mode: 'cnn', colorVeto: true, onProgress: (p) => prog.push(p) })
    const rowsAfter = db()
      .prepare('SELECT content_hash, dim, length(vec) AS bytes, sig FROM asset_embeddings WHERE model=?')
      .all(CNN_MODEL) as Array<{ content_hash: string; dim: number; bytes: number; sig: string | null }>
    R.service = {
      mode: rVeto.mode,
      scanned: rVeto.scanned,
      pending: rVeto.pending,
      groups: rVeto.groups.map((g) => ({ kind: g.kind, names: g.members.map((m) => m.name).sort(), cos: g.cos })),
      embeddings: rowsAfter.length,
      dim: rowsAfter[0]?.dim,
      bytes: rowsAfter[0]?.bytes,
      sigLen: rowsAfter[0]?.sig?.length,
      missingAfter: countMissingCnn(db(), null),
      phases: [...new Set(prog.map((p) => p.phase))],
      maxCnnDone: Math.max(0, ...prog.filter((p) => p.phase === 'cnn').map((p) => p.done)),
      cnnTotal: Math.max(0, ...prog.filter((p) => p.phase === 'cnn').map((p) => p.total))
    }
    const groupNames = (rVeto.groups[0]?.members ?? []).map((m) => m.name)
    R.vetoGroupNames = groupNames

    // 关掉颜色否决再扫一次（向量缓存命中，不重算）
    const rNoVeto = await detectAndScan({}, { mode: 'cnn', colorVeto: false })
    R.noVeto = {
      groups: rNoVeto.groups.map((g) => ({ kind: g.kind, names: g.members.map((m) => m.name).sort(), cos: g.cos })),
      tookMs: rNoVeto.tookMs
    }

    // ---------- UI：切到 AI 特征 ----------
    await click('[data-dup-entry]')
    await waitUntil("!!document.querySelector('[data-sm-compare]') || !!document.querySelector('[data-sm-done]')", 30000)
    const switched = await click('[data-sm-mode="cnn"]')
    const cnnReady = await waitUntil(
      "!!document.querySelector('[data-sm-compare]') || !!document.querySelector('[data-sm-done]')",
      180000
    )
    await sleep(500)
    const filterNear = await text('[data-sm-filter="near"]')
    const vetoBtn = await count('[data-sm-veto]')
    const listCount = await count('[data-sm-group]')
    const cards = await count('[data-sm-card]')
    const metrics = await text('[data-sm-metrics]')
    const sub = await text('[data-sm-sub]')
    const kind = await text('.sm-kind')

    // 关掉颜色否决（if noVeto 多出组，则 UI 组数应变化；不论如何指标应出现「颜色否决 关」）
    const vetoClicked = await click('[data-sm-veto]')
    await sleep(600)
    const vetoToggled = await waitUntil(
      "!!document.querySelector('[data-sm-veto]') && !document.querySelector('[data-sm-veto]').classList.contains('on')",
      30000
    )
    await waitUntil("!!document.querySelector('[data-sm-compare]') || !!document.querySelector('[data-sm-done]')", 60000)
    await sleep(400)
    const listAfterToggle = await count('[data-sm-group]')
    R.ui = {
      switched,
      cnnReady,
      filterNear,
      vetoBtn,
      listCount,
      cards,
      metrics,
      sub,
      kind,
      vetoClicked,
      vetoToggled,
      listAfterToggle
    }

    const expExactOrNear = [ORIG, COPY, SMALL].sort().join('|')
    const exactGroup = rVeto.groups.find((g) => g.members.some((m) => m.name === ORIG))
    R.checks = {
      workerInstalled: status.installed === true,
      importedFive: imported.added === 5,
      cnnComputedAndCached:
        (R.service as any)?.embeddings === 4 &&
        (R.service as any)?.dim === 576 &&
        (R.service as any)?.bytes === 576 * 4 &&
        (R.service as any)?.sigLen === 16 &&
        (R.service as any)?.missingAfter === 0,
      cnnProgress: (R.service as any)?.phases?.includes('cnn') && (R.service as any)?.cnnTotal === 4 && (R.service as any)?.maxCnnDone === 4,
      cnnGroupsNear:
        rVeto.mode === 'cnn' &&
        rVeto.groups.length === 1 &&
        (exactGroup?.members ?? []).map((m) => m.name).sort().join('|') === expExactOrNear &&
        (exactGroup?.cos ?? 0) >= 0.9 &&
        !(exactGroup?.members ?? []).some((m) => m.name === RECOLOR) &&
        !(exactGroup?.members ?? []).some((m) => m.name === OTHER) &&
        rVeto.pending === 0,
      colorVetoEffective:
        !(exactGroup?.members ?? []).some((m) => m.name === RECOLOR),
      uiModeSwitch:
        switched === true && cnnReady === true && vetoBtn === 1 && String(filterNear).includes('AI 相似') &&
        String(kind).includes('AI 相似') && listCount >= 1 && cards >= 3,
      uiCnnMetrics: String(metrics).includes('余弦相似度') && String(metrics).includes('CNN 特征') && String(metrics).includes('≥ 0.90'),
      uiVetoToggle: vetoClicked === true && vetoToggled === true,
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
    console.log('[SMOKE-SIMILAR-CNN] ' + JSON.stringify(R))
    app.exit(0)
  }
}
