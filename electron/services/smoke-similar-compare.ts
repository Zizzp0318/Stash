// 大图对比层冒烟（--smoke-similar-compare）
//
// 夹具：同一底图的 PNG / JPEG 缩小 / WEBP 压缩三张（指纹模式成一组）。
// 覆盖：大图对比入口（头部按钮 / 卡片按钮）、A/B 选择器与交换、四种模式切换（并排 / 滑动 / 叠加 / 差异热力图）、
// Esc 关闭对比不改选择、保留 B 标记删除 A（仅标记不删文件）、回主弹窗后按钮变「移入回收站 (1)」再执行。
import { app, BrowserWindow } from 'electron'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import sharp from 'sharp'
import { unwatchLibrary } from './watcher'
import { closeCurrent, createLibrary, forgetLibrary, requireCurrent } from './library'
import { importFiles } from './importer'
import { patchSettings } from './config'

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

const A = '对比底图.png'
const B = '对比底图_缩小.jpg'
const C = '对比底图_压缩.webp'

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480">
  <defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#2b1055"/><stop offset="0.55" stop-color="#7b2d6e"/><stop offset="1" stop-color="#ff9a56"/>
  </linearGradient></defs>
  <rect width="640" height="480" fill="url(#g)"/>
  <circle cx="470" cy="150" r="92" fill="#ffe27a"/>
  <path d="M0 360 L120 280 L250 350 L390 250 L520 330 L640 270 L640 480 L0 480 Z" fill="#1b1233"/>
  <rect x="40" y="40" width="120" height="36" rx="10" fill="#ffffff" opacity="0.55"/>
</svg>`

export async function runSmokeSimilarCompare(win: BrowserWindow): Promise<void> {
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

  let dir: string | null = null
  let libPath = ''
  const absOf = (rel: string): string => join(libPath, ...rel.split('/'))
  const rowOf = (name: string): { id: number; rel_path: string; deleted_at: number | null } =>
    requireCurrent()
      .db.prepare('SELECT id, rel_path, deleted_at FROM assets WHERE name=? ORDER BY id LIMIT 1')
      .get(name) as { id: number; rel_path: string; deleted_at: number | null }

  try {
    await sleep(1200)
    dir = mkdtempSync(join(tmpdir(), 'stash-smoke-compare-'))
    libPath = createLibrary({ name: 'cmp', parentDir: dir }).path
    const base = await sharp(Buffer.from(SVG)).png().toBuffer()
    const files: string[] = []
    writeFileSync(join(dir, A), base)
    files.push(join(dir, A))
    await sharp(base).resize(480, 360, { fit: 'fill' }).jpeg({ quality: 70 }).toFile(join(dir, B))
    files.push(join(dir, B))
    await sharp(base).resize(520, 390, { fit: 'fill' }).webp({ quality: 70 }).toFile(join(dir, C))
    files.push(join(dir, C))
    patchSettings({ importing: { dedupe: false } })
    const imported = await new Promise<{ added: number }>((resolve) =>
      importFiles({ paths: files, folderId: null, mode: 'copy', onDone: (x) => resolve(x) })
    )
    R.imported = imported.added

    await rawJs(`window.stash.library.open(${JSON.stringify(libPath)}).then(() => location.reload())`)
    await onceLoaded()
    await sleep(2500)

    // 打开弹窗 → 等对比区出现
    await click('[data-dup-entry]')
    const ready = await waitUntil(
      "!!document.querySelector('[data-sm-compare]') || !!document.querySelector('[data-sm-done]')",
      30000
    )
    await sleep(400)
    const hasHeaderBtn = (await count('[data-sm-open-compare]')) === 1
    const hasCardBtn = (await count('[data-sm-card-compare]')) >= 2

    // 忽略（误报标记）：组留在列表原位、文件不动、可取消；只做标记不计入已处理
    const aPathBefore = absOf(rowOf(A).rel_path)
    const groupsBefore = await count('[data-sm-group]')
    // 忽略前：工具栏「查找重复」角标应显示待处理 1 组（被忽略的组不计入）
    const dupBadgeBefore = (await count('[data-dup-badge]')) === 1 ? await text('[data-dup-badge]') : ''
    const ignoredClicked = await click('[data-sm-ignore]')
    await sleep(350)
    const dupBadgeAfterIgnore = await count('[data-dup-badge]')
    const ignoreUi = {
      badge: (await count('[data-sm-ignored-badge]')) === 1,
      cards: (await count('[data-sm-card].is-ignored')) >= 2,
      groupsStay: (await count('[data-sm-group]')) === groupsBefore && groupsBefore > 0,
      liPill: (await count('[data-sm-li-ignored]')) === 1,
      fileKept: existsSync(aPathBefore),
      stored: ((await js<boolean>(
        "(() => { try { const a = JSON.parse(localStorage.getItem('stash.similar.ignored.v1') || '[]'); return Array.isArray(a) && a.length > 0 } catch { return false } })()"
      )) ?? false),
      btnSwapped: (await count('[data-sm-ignore]')) === 0 && (await count('[data-sm-unignore]')) === 1
    }
    // 重扫后忽略标记持久保留（组不消失，仍在列表原位）；点回该组仍显示「已忽略」，再取消忽略恢复
    const rescanned = await click('[data-sm-rescan]')
    let ignorePersist = false
    let pillAfterRescan = 0
    let groupsAfterRescan = 0
    if (rescanned) {
      await sleep(250)
      await waitUntil("!document.querySelector('[data-sm-scan]') && !!document.querySelector('[data-sm-done], [data-sm-compare]')", 20000)
      await sleep(450)
      groupsAfterRescan = await count('[data-sm-group]')
      pillAfterRescan = await count('[data-sm-li-ignored]')
      const pickedIgnored = await js<boolean>(
        "(() => { const p = document.querySelector('[data-sm-li-ignored]'); const li = p?.closest('[data-sm-group]'); if (!li) return false; li.click(); return true })()"
      )
      if (pickedIgnored) {
        await waitUntil("!!document.querySelector('[data-sm-ignored-badge]')", 3000)
        ignorePersist = (await count('[data-sm-ignored-badge]')) === 1
      }
    }
    const ignorePersistOk =
      rescanned === true && groupsAfterRescan === groupsBefore && pillAfterRescan === 1 && ignorePersist === true
    // 已忽略组打开大图对比：**只读**（无保留/删除按钮，不能写 acts / 标删除）—— 不是可操作态
    const ignoredCompareUi = {
      opened: false,
      noActBtns: false,
      closed: false,
      noCardsMarked: false
    }
    if (ignorePersist) {
      const openedIg = await click('[data-sm-card-compare]')
      const stageIg = openedIg ? await waitUntil("!!document.querySelector('[data-sm-compare-stage]')", 4000) : false
      await sleep(250)
      ignoredCompareUi.opened = stageIg === true
      ignoredCompareUi.noActBtns =
        (await count('[data-cmp-keep-a]')) === 0 &&
        (await count('[data-cmp-keep-b]')) === 0 &&
        (await count('[data-cmp-keep-both]')) === 0
      await js("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
      ignoredCompareUi.closed = await waitUntil("!document.querySelector('[data-sm-compare-stage]')", 3000)
      ignoredCompareUi.noCardsMarked = (await count('[data-sm-card].is-del')) === 0
    }
    const ignoreCompareReadOnly =
      ignoredCompareUi.opened && ignoredCompareUi.noActBtns && ignoredCompareUi.closed && ignoredCompareUi.noCardsMarked
    const unignoreClicked = await click('[data-sm-unignore]')
    await sleep(350)
    const ignoreUiAfter = {
      badgeGone: (await count('[data-sm-ignored-badge]')) === 0,
      btnBack: (await count('[data-sm-ignore]')) === 1,
      noCardMark: (await count('[data-sm-card].is-ignored')) === 0,
      noLiPill: (await count('[data-sm-li-ignored]')) === 0
    }
    const dupBadgeAfterUnignore = (await count('[data-dup-badge]')) === 1 ? await text('[data-dup-badge]') : ''
    const ignoreRestored = unignoreClicked === true && Object.values(ignoreUiAfter).every(Boolean)
    const ignoreOk = ignoredClicked === true && Object.values(ignoreUi).every(Boolean) && ignoreRestored

    // ---------- 忽略标记的作用域：清「已忽略 N」只清当前结果集的 N 条签名 ----------
    // 再忽略 hash 组 → 切结构比对忽略同一批图（两份签名并存）→ 切回 hash 点「已忽略 1」
    const reignoreClicked = await click('[data-sm-ignore]')
    await sleep(350)
    const dupBadgeAfterReignore = await count('[data-dup-badge]')
    const modeStructClicked = await click('[data-sm-mode="struct"]')
    const structReady = await waitUntil(
      "!document.querySelector('[data-sm-scan]') && document.querySelectorAll('[data-sm-group]').length > 0",
      20000
    )
    await sleep(400)
    await js("(() => { const li = document.querySelector('[data-sm-group]'); if (li) li.click(); return true })()")
    await waitUntil("!!document.querySelector('[data-sm-ignore]') || !!document.querySelector('[data-sm-unignore]')", 5000)
    const structIgnored = await click('[data-sm-ignore]')
    await sleep(400)
    const readIgnoredKeys = async (): Promise<string[]> => {
      const raw = (await js<string>(
        "(() => { try { return localStorage.getItem('stash.similar.ignored.v1') || '[]' } catch { return '[]' } })()"
      )) ?? '[]'
      try {
        const a = JSON.parse(raw)
        return Array.isArray(a) ? (a as string[]) : []
      } catch {
        return []
      }
    }
    const twoScopeKeys = await readIgnoredKeys()
    const hasHashKey = twoScopeKeys.some((k) => k.startsWith('hash|'))
    const hasStructKey = twoScopeKeys.some((k) => k.startsWith('struct|'))

    await click('[data-sm-mode="hash"]')
    const hashReady2 = await waitUntil(
      "!document.querySelector('[data-sm-scan]') && document.querySelectorAll('[data-sm-group]').length > 0 && !!document.querySelector('[data-sm-clear-ignored]')",
      20000
    )
    await sleep(400)
    const clearBtnText = await text('[data-sm-clear-ignored]')
    const clearClicked = await click('[data-sm-clear-ignored]')
    await sleep(450)
    const afterClearKeys = await readIgnoredKeys()
    const hashKeyStillThere = afterClearKeys.some((k) => k.startsWith('hash|'))
    const structKeyKept = afterClearKeys.some((k) => k.startsWith('struct|'))
    const clearToast = await text('[data-sm-toast]')

    // 切回结构比对：struct 的忽略标记仍在（侧栏「已忽略」药丸），再取消忽略；切回 hash 供后面的对比段
    await click('[data-sm-mode="struct"]')
    await waitUntil("!document.querySelector('[data-sm-scan]') && document.querySelectorAll('[data-sm-group]').length > 0", 20000)
    await sleep(400)
    const structPillKept = await count('[data-sm-li-ignored]')
    await js("(() => { const li = document.querySelector('[data-sm-group]'); if (li) li.click(); return true })()")
    await waitUntil("!!document.querySelector('[data-sm-unignore]')", 5000)
    const structUnignored = await click('[data-sm-unignore]')
    await sleep(350)
    await click('[data-sm-mode="hash"]')
    await waitUntil(
      "!document.querySelector('[data-sm-scan]') && document.querySelectorAll('[data-sm-group]').length > 0",
      20000
    )
    await sleep(400)
    await js("(() => { const li = document.querySelector('[data-sm-group]'); if (li) li.click(); return true })()")
    await waitUntil("!!document.querySelector('[data-sm-open-compare]')", 5000)
    await sleep(250)
    const clearIgnoredScoped =
      reignoreClicked === true &&
      modeStructClicked === true &&
      structReady === true &&
      structIgnored === true &&
      hasHashKey &&
      hasStructKey &&
      hashReady2 === true &&
      /已忽略\s*1/.test(clearBtnText) &&
      clearClicked === true &&
      !hashKeyStillThere &&
      structKeyKept &&
      /已恢复\s*1\s*组/.test(clearToast) &&
      structPillKept === 1 &&
      structUnignored === true
    const pendingBadgeExcludesIgnored =
      String(dupBadgeBefore) === '1' && dupBadgeAfterIgnore === 0 && String(dupBadgeAfterUnignore) === '1' && dupBadgeAfterReignore === 0

    const opened = await click('[data-sm-open-compare]')
    const stageReady = await waitUntil("!!document.querySelector('[data-sm-compare-stage]')", 5000)
    await sleep(350)
    const modeCount = await count('[data-cmp-mode]')
    const optCount = ((await js<number>("document.querySelector('[data-cmp-a]')?.options?.length ?? 0")) ?? 0)
    const initialA = ((await js<string>("document.querySelector('[data-cmp-a]')?.value ?? ''")) ?? '')
    const initialB = ((await js<string>("document.querySelector('[data-cmp-b]')?.value ?? ''")) ?? '')

    // 交换 A/B
    const swapped = await click('[data-cmp-swap]')
    await sleep(250)
    const afterSwapA = ((await js<string>("document.querySelector('[data-cmp-a]')?.value ?? ''")) ?? '')
    const afterSwapB = ((await js<string>("document.querySelector('[data-cmp-b]')?.value ?? ''")) ?? '')

    // 四种模式（差异模式需 Canvas 读取像素，验证 CORS 头生效）
    const modeSwitches: Record<string, boolean> = {}
    for (const m of ['side', 'slider', 'overlay', 'diff']) {
      modeSwitches[m] = await click(`[data-cmp-mode="${m}"]`)
      await sleep(250)
    }
    const diffReady = await waitUntil("!!document.querySelector('[data-cmp-diff-pct]')", 8000)
    const diffText = await text('[data-cmp-diff-pct]')

    // Esc 关闭对比：主弹窗仍在且未做选择
    await js("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
    const closedByEsc = await waitUntil("!document.querySelector('[data-sm-compare-stage]')", 3000)
    const modalStays = (await count('[data-similar-modal]')) === 1
    const delBefore = await count('[data-sm-card].is-del')

    // 重新打开（点第一张卡片上的对比按钮）→ 保留 B，删 A
    const cardOpened = await click('[data-sm-card-compare]')
    const stageReady2 = await waitUntil("!!document.querySelector('[data-sm-compare-stage]')", 4000)
    await sleep(250)
    const keepBClicked = await click('[data-cmp-keep-b]')
    const stageClosed = await waitUntil("!document.querySelector('[data-sm-compare-stage]')", 4000)
    await sleep(300)
    const delAfter = await count('[data-sm-card].is-del')
    const applyText = await text('[data-sm-apply]')
    const aRowBefore = rowOf(A)
    const fileStillThere = existsSync(absOf(aRowBefore.rel_path))
    await click('[data-sm-apply]')
    await waitUntil("!!document.querySelector('[data-sm-toast]')", 8000)
    await sleep(300)
    const aRowAfter = rowOf(A)
    const trashDir = join(libPath, '.trash')
    const trashFiles = existsSync(trashDir) ? readdirSync(trashDir).length : 0
    const toast = await text('[data-sm-toast]')

    R.ui = {
      ready, hasHeaderBtn, hasCardBtn, ignoreUi, ignoreUiAfter, ignoreRestored,
      ignoredCompareUi, clearIgnored: {
        clearBtnText, clearToast, twoScopeKeys, afterClearKeys, structPillKept,
        dupBadgeBefore, dupBadgeAfterIgnore, dupBadgeAfterUnignore, dupBadgeAfterReignore
      },
      ignorePersist: ignorePersistOk, groupsAfterRescan, pillAfterRescan, opened, stageReady, modeCount, optCount, initialA, initialB,
      swapped, afterSwapA, afterSwapB, modeSwitches, diffReady, diffText,
      closedByEsc, modalStays, delBefore, cardOpened, stageReady2, keepBClicked, stageClosed, delAfter,
      applyText, fileStillThere, moveToTrash: aRowAfter.deleted_at != null && trashFiles === 1, toast
    }

    R.checks = {
      importedThree: imported.added === 3,
      entriesPresent: hasHeaderBtn === true && hasCardBtn === true,
      ignoreMarksNotHides: ignoreOk === true && ignorePersistOk === true,
      ignoredCompareReadOnly: ignoreCompareReadOnly === true,
      clearIgnoredScoped: clearIgnoredScoped === true,
      pendingBadgeExcludesIgnored: pendingBadgeExcludesIgnored === true,
      compareOpens: opened === true && stageReady === true && modeCount === 4 && optCount === 3,
      swapWorks: swapped === true && afterSwapA === initialB && afterSwapB === initialA,
      modesSwitch: Object.values(modeSwitches).every(Boolean),
      diffHeatmapWorks: diffReady === true && /%/.test(diffText),
      escClosesOnlyCompare: closedByEsc === true && modalStays === true && delBefore === 0,
      cardCompareOpens: cardOpened === true && stageReady2 === true,
      decideMarksOnly: keepBClicked === true && stageClosed === true && delAfter === 1 &&
        String(applyText).includes('移入回收站 (1)') && fileStillThere === true,
      applyMovesToTrash: (R.ui as any).moveToTrash === true && String(toast).includes('已移入回收站'),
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
    console.log('[SMOKE-SIMILAR-COMPARE] ' + JSON.stringify(R))
    app.exit(0)
  }
}
