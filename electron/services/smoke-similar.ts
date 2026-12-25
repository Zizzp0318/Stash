// 相似图冒烟（--smoke-similar）：
//   A. 建库导入 7 张图（精确 2 / 近似 3 / 无关 1 / 损坏 1），精确放「父级/子级」、近似放「近似组」、其余在根
//   B. 独立检测：开库后**不会**自动算指纹（不再挂缩略图回填），也不显示角标
//   C. 范围检测（服务层）：
//        - 只传 近似组 → 只算这 3 张的指纹，仅返回近似组
//        - 只传 父级 → 子树含 子级（2 张精确）→ 只算这 2 张，仅返回精确组
//        - 不传范围（全库）→ 补上无关图 + 损坏图（写 '' 哨兵），返回两组、损坏图不计 pending
//        - 再扫一次全库：total=0（不重算），结果一致
//   D. 弹窗交互（所有素材视图）：入口角标出现、筛选、3 张组「都删除」两步确认 → 进回收站 → toast 撤销还原、
//      单删 + 撤销、都保留 + 撤销本次处理、全部完成态
//   E. 文件夹范围（UI）：进入 近似组 点按钮 → 只检测/展示 1 组且为近似组（3 张）；角标随范围匹配；
//      回 所有素材 角标隐藏；进入 父级（含子文件夹）→ 1 组字节相同（2 张）；回所有素材 → 2 组
import { app, BrowserWindow } from 'electron'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import sharp from 'sharp'
import { unwatchLibrary } from './watcher'
import { closeCurrent, createLibrary, forgetLibrary, mkdirChild, requireCurrent } from './library'
import { counts, moveAssets } from './assets'
import { importFiles } from './importer'
import { patchSettings } from './config'
import { detectAndScan, type SimilarProgress } from './similar'

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

const EXACT_ORIG = '卡片_原图.png'
const EXACT_COPY = '卡片_原图 副本.png'
const BASE = '构图的底图.png'
const SMALL = '构图的底图_小图.jpg'
const MID = '构图的底图_中图.webp'
const OTHER = '无关插画.png'
const RECOLOR = '构图的底图_换色.jpg'
const CORRUPT = '坏图.png'
const NEAR_NAMES = [BASE, SMALL, MID]

const SVG_BASE = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480">
  <defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#2b1055"/><stop offset="0.55" stop-color="#7b2d6e"/><stop offset="1" stop-color="#ff9a56"/>
  </linearGradient></defs>
  <rect width="640" height="480" fill="url(#g)"/>
  <circle cx="470" cy="150" r="92" fill="#ffe27a"/>
  <path d="M0 360 L120 280 L250 350 L390 250 L520 330 L640 270 L640 480 L0 480 Z" fill="#1b1233"/>
  <path d="M80 390 L200 320 L320 390 Z" fill="#3a2a5c"/>
  <rect x="40" y="40" width="120" height="36" rx="10" fill="#ffffff" opacity="0.55"/>
</svg>`

const SVG_CARD = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480">
  <rect width="640" height="480" fill="#0f3b4a"/>
  <g transform="rotate(-24 320 240)">
    <rect x="-120" y="60" width="900" height="46" fill="#f2e8c9"/>
    <rect x="-120" y="170" width="900" height="46" fill="#e2b04a"/>
    <rect x="-120" y="280" width="900" height="46" fill="#f2e8c9"/>
    <rect x="-120" y="390" width="900" height="46" fill="#e2b04a"/>
  </g>
  <rect x="236" y="156" width="168" height="168" rx="24" fill="#ffffff" opacity="0.92"/>
  <circle cx="320" cy="240" r="44" fill="#0f3b4a"/>
</svg>`

const SVG_OTHER = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480">
  <rect width="640" height="480" fill="#eef1f5"/>
  <g fill="#2f8f5b">
    ${[0, 1, 2, 3, 4, 5, 6].map((r) => [0, 1, 2, 3, 4, 5, 6, 7, 8].map((c) => `<circle cx="${400 + c * 26}" cy="${50 + r * 26}" r="7"/>`).join('')).join('')}
  </g>
  <path d="M60 420 L200 80 L340 420 Z" fill="#d64545"/>
  <rect x="60" y="420" width="280" height="30" fill="#2d3340"/>
  <circle cx="120" cy="120" r="46" fill="none" stroke="#2d3340" stroke-width="12"/>
</svg>`

export async function runSmokeSimilar(win: BrowserWindow): Promise<void> {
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

  let dir: string | null = null
  let libPath = ''
  const D = (): ReturnType<typeof requireCurrent>['db'] => requireCurrent().db
  const step = (s: string): void => console.log('[SMOKE-SIMILAR-STEP] ' + s)

  const waitUntil = async (expr: string, timeoutMs = 10000): Promise<boolean> => {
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
  const clickGroupByText = async (needle: string): Promise<boolean> =>
    ((await js(`(() => {
      const li = [...document.querySelectorAll('[data-sm-group]')].find(x => (x.textContent || '').includes(${JSON.stringify(needle)}))
      if (!li) return false
      li.click()
      return true
    })()`)) as boolean | null) ?? false

  interface Row {
    id: number
    name: string
    rel_path: string
    deleted_at: number | null
    phash: string | null
    dhash: string | null
    chash: string | null
  }
  const rowOf = (name: string): Row => {
    const r = D()
      .prepare('SELECT id, name, rel_path, deleted_at, phash, dhash, chash FROM assets WHERE name=? ORDER BY id LIMIT 1')
      .get(name) as Row | undefined
    if (!r) throw new Error('素材不存在：' + name)
    return r
  }
  const absOf = (rel: string): string => join(libPath, ...rel.split('/'))
  const trashCount = (): number => {
    const t = join(libPath, '.trash')
    return existsSync(t) ? readdirSync(t).length : 0
  }
  const clickSecondCardDel = async (): Promise<boolean> =>
    ((await js(`(() => {
      const c = document.querySelectorAll('[data-sm-card]')[1]
      const b = c && c.querySelector('[data-sm-act="del"]')
      if (!b) return false
      b.click()
      return true
    })()`)) as boolean | null) ?? false
  const namesOf = (g: { members: Array<{ name: string }> } | undefined): string =>
    (g?.members ?? []).map((m) => m.name).slice().sort().join('|')

  /** 指纹列现状：NULL=还没检测，''=检测过但解不开（哨兵），16 位 hex=有效指纹 */
  const fpStats = (): { total: number; nulls: number; sentinel: number; hashes: number; colorHashes: number } => {
    const rows = D().prepare("SELECT phash, dhash, chash FROM assets WHERE type='image'").all() as Array<{
      phash: string | null
      dhash: string | null
      chash: string | null
    }>
    return {
      total: rows.length,
      nulls: rows.filter((r) => r.phash === null || r.dhash === null || r.chash === null).length,
      sentinel: rows.filter((r) => r.phash === '' && r.dhash === '').length,
      hashes: rows.filter((r) => /^[0-9a-f]{16}$/.test(r.phash ?? '') && /^[0-9a-f]{16}$/.test(r.dhash ?? '')).length,
      colorHashes: rows.filter((r) => /^[0-9a-f]{96}$/.test(r.chash ?? '')).length
    }
  }

  try {
    await sleep(1200)
    dir = mkdtempSync(join(tmpdir(), 'stash-smoke-similar-'))
    libPath = createLibrary({ name: 'similarlib', parentDir: dir }).path

    // ==================== A. 造素材与文件夹结构 ====================
    step('A-造素材')
    const basePng = await sharp(Buffer.from(SVG_BASE)).png().toBuffer()
    const cardPng = await sharp(Buffer.from(SVG_CARD)).png().toBuffer()
    const files: string[] = []
    const put = (name: string, buf: Buffer): void => {
      const p = join(dir as string, name)
      writeFileSync(p, buf)
      files.push(p)
    }
    put(EXACT_ORIG, cardPng)
    put(EXACT_COPY, cardPng)
    put(BASE, basePng)
    await sharp(basePng).resize(320, 240, { fit: 'fill' }).jpeg({ quality: 60 }).toFile(join(dir, SMALL))
    files.push(join(dir, SMALL))
    await sharp(basePng).resize(480, 360, { fit: 'fill' }).webp({ quality: 70 }).toFile(join(dir, MID))
    files.push(join(dir, MID))
    // 同构图、只换配色的版本：pHash/dHash 仍很接近，但衣服/配色完全不同 → 颜色签名必须否掉它
    await sharp(basePng).modulate({ hue: 150, saturation: 1.25 }).jpeg({ quality: 80 }).toFile(join(dir, RECOLOR))
    files.push(join(dir, RECOLOR))
    await sharp(Buffer.from(SVG_OTHER)).png().toFile(join(dir, OTHER))
    files.push(join(dir, OTHER))
    put(CORRUPT, Buffer.from('this is definitely not a png file, used to test decode failure path'))

    // 导入内容去重默认开（同内容第二份会被跳过）—— 本测试要造字节相同的两份，先关掉
    patchSettings({ importing: { dedupe: false } })
    const imported = await new Promise<{ added: number }>((resolve) =>
      importFiles({ paths: files, folderId: null, mode: 'copy', onDone: (x) => resolve(x) })
    )
    const idOf = (name: string): number => rowOf(name).id

    // 文件夹结构：父级/子级 ← 精确 2 张；近似组 ← 近似 3 张；无关图与坏图留在根（未分类）
    const parent = mkdirChild('', '父级')
    const child = mkdirChild(parent.path, '子级')
    const near = mkdirChild('', '近似组')
    const mvExact = moveAssets([idOf(EXACT_ORIG), idOf(EXACT_COPY)], child.id)
    const mvNear = moveAssets(NEAR_NAMES.map(idOf), near.id)
    R.a_imported = {
      added: imported.added,
      rows: (D().prepare('SELECT count(*) c FROM assets').get() as { c: number }).c,
      movedExact: mvExact.moved,
      movedNear: mvNear.moved,
      folders: { parentId: parent.id, parentPath: parent.path, childId: child.id, childPath: child.path, nearId: near.id, nearPath: near.path }
    }

    // 渲染层自己开到库里（与 smoke-search 同款：open + reload + 等加载完）
    await rawJs(`window.stash.library.open(${JSON.stringify(libPath)}).then(() => location.reload())`)
    await onceLoaded()
    await sleep(2500)

    // ==================== B. 独立检测：开库不自动算指纹 ====================
    step('B-开库不自动检测')
    const fpAfterBoot = fpStats()
    const badgeAbsentBeforeScan = ((await js<boolean>("!document.querySelector('[data-dup-badge]')")) ?? false)
    R.b_boot = { fpAfterBoot, badgeAbsentBeforeScan }

    // ==================== C. 范围检测（服务层） ====================
    step('C-范围检测')
    const progNear: SimilarProgress[] = []
    const rNear = await detectAndScan({ folderId: near.id }, (p) => progNear.push(p))
    const fpAfterNear = fpStats()
    const progParent: SimilarProgress[] = []
    const rParent = await detectAndScan({ folderId: parent.id }, (p) => progParent.push(p))
    const fpAfterParent = fpStats()
    const progAll: SimilarProgress[] = []
    const rAll = await detectAndScan({}, (p) => progAll.push(p))
    const fpAfterAll = fpStats()
    const corruptRow = rowOf(CORRUPT)
    const progAllAgain: SimilarProgress[] = []
    const rAllAgain = await detectAndScan({}, (p) => progAllAgain.push(p))

    const nearScopeGroup = rNear.groups[0]
    const parentScopeGroup = rParent.groups[0]
    const allExact = rAll.groups.find((g) => g.kind === 'exact')
    const allNear = rAll.groups.find((g) => g.kind === 'near')
    const allNames = rAll.groups.flatMap((g) => g.members.map((m) => m.name))

    R.c_scope = {
      near: {
        scanned: rNear.scanned, pending: rNear.pending, groups: rNear.groups.length,
        kind: nearScopeGroup?.kind, names: namesOf(nearScopeGroup), fp: fpAfterNear,
        progFirst: progNear[0], progLast: progNear[progNear.length - 1],
        progHasGroupPhase: progNear.some((p) => p.phase === 'group'),
        progMaxDone: Math.max(0, ...progNear.map((p) => p.done))
      },
      parent: {
        scanned: rParent.scanned, pending: rParent.pending, groups: rParent.groups.length,
        kind: parentScopeGroup?.kind, names: namesOf(parentScopeGroup), fp: fpAfterParent,
        progFirst: progParent[0], progMaxDone: Math.max(0, ...progParent.map((p) => p.done)),
        progTotal: Math.max(0, ...progParent.map((p) => p.total))
      },
      all: {
        scanned: rAll.scanned, pending: rAll.pending, groups: rAll.groups.length,
        exactNames: namesOf(allExact), nearNames: namesOf(allNear),
        unrelatedNotGrouped: !allNames.includes(OTHER), corruptNotGrouped: !allNames.includes(CORRUPT),
        recolorNotGrouped: !allNames.includes(RECOLOR),
        recolorChash: rowOf(RECOLOR).chash !== null,
        fp: fpAfterAll, corruptFp: { phash: corruptRow.phash, dhash: corruptRow.dhash },
        progFirst: progAll[0], progMaxDone: Math.max(0, ...progAll.map((p) => p.done)),
        progTotal: Math.max(0, ...progAll.map((p) => p.total))
      },
      allAgain: { scanned: rAllAgain.scanned, pending: rAllAgain.pending, groups: rAllAgain.groups.length, progAllZeroTotal: progAllAgain.every((p) => p.total === 0) }
    }

    // ==================== D. 弹窗交互（所有素材视图） ====================
    step('D-入口与筛选')
    const opened = await click('[data-dup-entry]')
    const modalReady = await waitUntil(
      "!!document.querySelector('[data-sm-compare]') || !!document.querySelector('[data-sm-done]')",
      10000
    )
    await sleep(250)
    const listCount0 = await count('[data-sm-group]')
    const cards0 = await count('[data-sm-card]')
    const badgeAfterScan = await text('[data-dup-badge]')
    const sub0 = await text('[data-sm-sub]')

    await click('[data-sm-filter="exact"]')
    await sleep(240)
    const exactFilter = { list: await count('[data-sm-group]'), kind: await text('.sm-kind') }
    await click('[data-sm-filter="near"]')
    await sleep(240)
    const nearFilter = { list: await count('[data-sm-group]'), kind: await text('.sm-kind') }
    await click('[data-sm-filter="all"]')
    await sleep(240)
    const allFilter = { list: await count('[data-sm-group]') }
    R.d_open = { opened, modalReady, listCount0, cards0, badgeAfterScan, sub0, exactFilter, nearFilter, allFilter }

    // ---- 3 张近似组：都删除（两步确认）→ 回收站 → toast 撤销 ----
    step('D-都删除与撤销')
    const nearBefore = NEAR_NAMES.map((n) => ({ name: n, rel: rowOf(n).rel_path }))
    const pickedNear = await clickGroupByText('近似')
    const near3 = await waitUntil("document.querySelectorAll('[data-sm-card]').length === 3", 4000)
    await sleep(200)
    const nearKind = await text('.sm-kind')
    const nearMetrics = await text('[data-sm-metrics]')
    await click('[data-sm-del-both]')
    await waitUntil("document.querySelectorAll('[data-sm-card].is-del').length === 3", 3000)
    const warn1 = await text('[data-sm-warn]')
    const label1 = await text('[data-sm-apply]')
    await click('[data-sm-apply]')
    await sleep(220)
    const label2 = await text('[data-sm-apply]')
    const warn2 = await text('[data-sm-warn]')
    await click('[data-sm-apply]')
    const nearDone = await waitUntil(
      "document.querySelectorAll('[data-sm-group].done').length === 1 && !!document.querySelector('[data-sm-toast]')",
      8000
    )
    await sleep(300)
    const nearPill = await text('[data-sm-group].done .sm-pill')
    const toast1 = await text('[data-sm-toast]')
    const afterKind = await text('.sm-kind')
    const afterTrashRows = NEAR_NAMES.map((n) => rowOf(n))
    const nearTrashState = {
      counts: counts(),
      inTrash: afterTrashRows.every((r) => r.deleted_at != null && r.rel_path.startsWith('.trash/')),
      originalsGone: nearBefore.every((b) => !existsSync(absOf(b.rel))),
      trashFiles: trashCount()
    }
    await click('[data-sm-toast-undo]')
    const nearUndone = await waitUntil("document.querySelectorAll('[data-sm-group].done').length === 0", 9000)
    await sleep(350)
    const afterUndoRows = NEAR_NAMES.map((n) => rowOf(n))
    const nearUndoState = {
      counts: counts(),
      restored: afterUndoRows.every((r) => r.deleted_at == null),
      relBack: nearBefore.every((b) => rowOf(b.name).rel_path === b.rel),
      filesBack: nearBefore.every((b) => existsSync(absOf(b.rel))),
      trashFiles: trashCount(),
      activeCards: await count('[data-sm-card]'),
      activeDel: await count('[data-sm-card].is-del')
    }
    R.d_near = {
      pickedNear, near3, nearKind, nearMetrics,
      warn1, label1, label2, warn2,
      nearDone, nearPill, toast1, afterKind,
      trashState: nearTrashState, undoState: nearUndoState, undone: nearUndone
    }

    // ---- 字节相同组：单删一张 → 回收站 → 撤销 ----
    step('D-单删与撤销')
    const pickedExact = await clickGroupByText('字节相同')
    const exact2 = await waitUntil("document.querySelectorAll('[data-sm-card]').length === 2", 4000)
    await sleep(200)
    const exactKind = await text('.sm-kind')
    const exactMetrics = await text('[data-sm-metrics]')
    const exactOrigRel = rowOf(EXACT_COPY).rel_path
    const delOne = await clickSecondCardDel()
    await waitUntil("document.querySelectorAll('[data-sm-card].is-del').length === 1", 3000)
    const sum1 = await text('[data-sm-sum]')
    const applyOneLabel = await text('[data-sm-apply]')
    await click('[data-sm-apply]')
    const oneDone = await waitUntil(
      "document.querySelectorAll('[data-sm-group].done').length === 1 && !!document.querySelector('[data-sm-toast]')",
      8000
    )
    await sleep(300)
    const rowAfterOne = rowOf(EXACT_COPY)
    const oneTrashState = {
      counts: counts(),
      moved: !!rowAfterOne.deleted_at && rowAfterOne.rel_path.startsWith('.trash/'),
      originalGone: !existsSync(absOf(exactOrigRel)),
      trashFiles: trashCount(),
      toast: await text('[data-sm-toast]')
    }
    await click('[data-sm-toast-undo]')
    const oneUndone = await waitUntil("document.querySelectorAll('[data-sm-group].done').length === 0", 9000)
    await sleep(350)
    const rowAfterOneUndo = rowOf(EXACT_COPY)
    const oneUndoState = {
      counts: counts(),
      restored: rowAfterOneUndo.deleted_at == null && rowAfterOneUndo.rel_path === exactOrigRel,
      fileBack: existsSync(absOf(exactOrigRel)),
      trashFiles: trashCount()
    }
    R.d_exact = { pickedExact, exact2, exactKind, exactMetrics, delOne, sum1, applyOneLabel, oneDone, trashState: oneTrashState, undone: oneUndone, undoState: oneUndoState }

    // ---- 都保留 / 撤销本次处理 / 全部完成态 ----
    step('D-保留与完成态')
    const keepExact1 = await click('[data-sm-keep-both]')
    const keepDone1 = await waitUntil(
      "document.querySelectorAll('[data-sm-group].done').length === 1 && !!document.querySelector('[data-sm-toast]')",
      6000
    )
    await sleep(220)
    const pillKept = await text('[data-sm-group].done .sm-pill')
    await clickGroupByText('字节相同')
    await sleep(260)
    const sumKept = await text('[data-sm-sum]')
    const redoVisible = ((await js<boolean>("!!document.querySelector('[data-sm-redo]') && !document.querySelector('[data-sm-apply]')")) ?? false)
    await click('[data-sm-redo]')
    const redoBack = await waitUntil("document.querySelectorAll('[data-sm-group].done').length === 0", 5000)
    await sleep(250)
    const afterRedo = { sum: await text('[data-sm-sum]') }

    await clickGroupByText('字节相同')
    await waitUntil("document.querySelectorAll('[data-sm-card]').length === 2", 3000)
    await sleep(150)
    await click('[data-sm-keep-both]')
    await waitUntil("document.querySelectorAll('[data-sm-group].done').length === 1", 5000)
    await sleep(220)
    await clickGroupByText('近似')
    await waitUntil("document.querySelectorAll('[data-sm-card]').length === 3", 3000)
    await sleep(150)
    await click('[data-sm-keep-both]')
    const allDone = await waitUntil(
      "document.querySelectorAll('[data-sm-group].done').length === 2 && !!document.querySelector('[data-sm-done]')",
      6000
    )
    await sleep(250)
    const doneText = await text('[data-sm-done]')
    const badgeHiddenWhenAllDone = ((await js<boolean>("!document.querySelector('[data-dup-badge]')")) ?? false)
    await click('[data-sm-done-close]')
    const closed = await waitUntil("!document.querySelector('[data-similar-modal]')", 4000)
    R.d_keep = {
      keepExact1, keepDone1, pillKept, sumKept, redoVisible, redoBack, afterRedo,
      allDone, doneText: doneText.slice(0, 160), badgeHiddenWhenAllDone, closed,
      countsEnd: counts()
    }

    // ==================== E. 文件夹范围（UI）：点进文件夹 → 只检测当前文件夹（含子文件夹） ====================
    step('E-文件夹范围')
    const clickFolder = async (id: number): Promise<boolean> =>
      ((await js(`(() => { const el = document.querySelector('[data-folder-id="${id}"]'); if (!el) return false; el.click(); return true })()`)) as
        | boolean
        | null) ?? false

    // 进「近似组」→ 1 组近似
    const clickedNear = await clickFolder(near.id)
    const titleNear = await waitUntil("document.querySelector('.toolbar-head h1')?.textContent?.trim() === '近似组'", 6000)
    await sleep(400)
    const badgeAfterScopeSwitch = ((await js<boolean>("!document.querySelector('[data-dup-badge]')")) ?? false)
    await click('[data-dup-entry]')
    const nearModalReady = await waitUntil("!!document.querySelector('[data-sm-compare]') || !!document.querySelector('[data-sm-done]')", 10000)
    await sleep(300)
    const scopeNear = {
      list: await count('[data-sm-group]'),
      kind: await text('.sm-kind'),
      cards: await count('[data-sm-card]'),
      sub: await text('[data-sm-sub]')
    }
    await click('[data-sm-close]')
    const closed1 = await waitUntil("!document.querySelector('[data-similar-modal]')", 4000)
    await sleep(250)
    const badgeInNearScope = await text('[data-dup-badge]')

    // 回「所有素材」→ 角标因范围不匹配而隐藏（旧范围结果不冒充全库）
    await click('[data-side-root]')
    const titleAll = await waitUntil("document.querySelector('.toolbar-head h1')?.textContent?.trim() === '所有素材'", 6000)
    await sleep(300)
    const badgeHiddenOnRoot = ((await js<boolean>("!document.querySelector('[data-dup-badge]')")) ?? false)

    // 进「父级」→ 子树含「子级」的 2 张精确图
    const clickedParent = await clickFolder(parent.id)
    const titleParent = await waitUntil("document.querySelector('.toolbar-head h1')?.textContent?.trim() === '父级'", 6000)
    await sleep(400)
    await click('[data-dup-entry]')
    const parentModalReady = await waitUntil("!!document.querySelector('[data-sm-compare]') || !!document.querySelector('[data-sm-done]')", 10000)
    await sleep(300)
    const scopeParent = {
      list: await count('[data-sm-group]'),
      kind: await text('.sm-kind'),
      cards: await count('[data-sm-card]'),
      sub: await text('[data-sm-sub]')
    }
    await click('[data-sm-close]')
    const closed2 = await waitUntil("!document.querySelector('[data-similar-modal]')", 4000)

    // 回「所有素材」再点 → 重新检测全库，2 组
    await click('[data-side-root]')
    await waitUntil("document.querySelector('.toolbar-head h1')?.textContent?.trim() === '所有素材'", 6000)
    await sleep(350)
    await click('[data-dup-entry]')
    const backAllReady = await waitUntil("!!document.querySelector('[data-sm-compare]') || !!document.querySelector('[data-sm-done]')", 10000)
    await sleep(300)
    const scopeBackAll = {
      list: await count('[data-sm-group]'),
      sub: await text('[data-sm-sub]')
    }
    await click('[data-sm-close]')
    const closed3 = await waitUntil("!document.querySelector('[data-similar-modal]')", 4000)

    R.e_scope = {
      clickedNear, titleNear, badgeAfterScopeSwitch, nearModalReady, scopeNear, closed1, badgeInNearScope,
      titleAll, badgeHiddenOnRoot,
      clickedParent, titleParent, parentModalReady, scopeParent, closed2,
      backAllReady, scopeBackAll, closed3,
      countsEnd: counts()
    }

    // ==================== 断言汇总 ====================
    const a = R.a_imported as Record<string, any>
    const b = R.b_boot as Record<string, any>
    const c = R.c_scope as Record<string, any>
    const dn = R.d_open as Record<string, any>
    const dNear = R.d_near as Record<string, any>
    const dExact = R.d_exact as Record<string, any>
    const dk = R.d_keep as Record<string, any>
    const es = R.e_scope as Record<string, any>

    const expectedExact = [EXACT_ORIG, EXACT_COPY].slice().sort().join('|')
    const expectedNear = NEAR_NAMES.slice().sort().join('|')

    R.checks = {
      fixtureImported: a.added === 8 && a.rows === 8 && a.movedExact === 2 && a.movedNear === 3,
      // 独立检测：开库后（缩略图回填照跑）也不会自动算指纹、不出现角标
      noAutoFingerprintOnBoot:
        b.fpAfterBoot?.total === 8 && b.fpAfterBoot?.nulls === 8 && b.fpAfterBoot?.hashes === 0 && b.fpAfterBoot?.colorHashes === 0 &&
        b.badgeAbsentBeforeScan === true,
      // 范围=近似组：只算这 3 张、只返回近似组，其余仍为 NULL
      scopeNearDetected:
        c.near?.scanned === 3 && c.near?.pending === 0 && c.near?.groups === 1 &&
        c.near?.kind === 'near' && c.near?.names === expectedNear &&
        c.near?.fp?.hashes === 3 && c.near?.fp?.nulls === 5 && c.near?.fp?.sentinel === 0 && c.near?.fp?.colorHashes === 3,
      scopeNearProgress:
        c.near?.progFirst?.total === 3 && c.near?.progFirst?.done === 0 && c.near?.progFirst?.phase === 'fingerprint' &&
        c.near?.progMaxDone === 3 && c.near?.progHasGroupPhase === true && c.near?.progLast?.phase === 'done',
      // 范围=父级：含子文件夹里的精确 2 张，只算 2 张
      scopeParentSubtree:
        c.parent?.scanned === 2 && c.parent?.pending === 0 && c.parent?.groups === 1 &&
        c.parent?.kind === 'exact' && c.parent?.names === expectedExact &&
        c.parent?.fp?.hashes === 5 && c.parent?.fp?.nulls === 3 && c.parent?.fp?.sentinel === 0 && c.parent?.fp?.colorHashes === 5 &&
        c.parent?.progTotal === 2 && c.parent?.progMaxDone === 2,
      // 全库：补上无关图（参与比对但不入组）+ 坏图（'' 哨兵、不计 pending）
      scopeAllDetected:
        c.all?.scanned === 7 && c.all?.pending === 0 && c.all?.groups === 2 &&
        c.all?.exactNames === expectedExact && c.all?.nearNames === expectedNear &&
        c.all?.unrelatedNotGrouped === true && c.all?.corruptNotGrouped === true &&
        c.all?.recolorNotGrouped === true && c.all?.recolorChash === true &&
        c.all?.fp?.hashes === 7 && c.all?.fp?.nulls === 0 && c.all?.fp?.sentinel === 1 && c.all?.fp?.colorHashes === 7 &&
        c.all?.corruptFp?.phash === '' && c.all?.corruptFp?.dhash === '' &&
        c.all?.progTotal === 3 && c.all?.progMaxDone === 3,
      scopeAgainNoRecompute:
        c.allAgain?.scanned === 7 && c.allAgain?.pending === 0 && c.allAgain?.groups === 2 && c.allAgain?.progAllZeroTotal === true,

      modalOpensScopedAll:
        dn.opened === true && dn.modalReady === true && dn.listCount0 === 2 && dn.cards0 >= 2 &&
        dn.badgeAfterScan === '2' && String(dn.sub0).includes('所有素材 · 共 2 组'),
      filtersWork:
        dn.exactFilter?.list === 1 && dn.exactFilter?.kind === '字节相同' &&
        dn.nearFilter?.list === 1 && dn.nearFilter?.kind === '近似重复' &&
        dn.allFilter?.list === 2,

      nearThreeCardsWithMetrics:
        dNear.pickedNear === true && dNear.near3 === true && dNear.nearKind === '近似重复' &&
        String(dNear.nearMetrics).includes('pHash 距离') &&
        (String(dNear.nearMetrics).includes('组内') || String(dNear.nearMetrics).includes('3 张')),
      nearBothDelTwoStep:
        String(dNear.warn1).includes('3 张都将移入回收站') &&
        dNear.label1 === '全部移入回收站 (3)' &&
        dNear.label2 === '确认删除全部 3 张' &&
        String(dNear.warn2).includes('再点一次'),
      nearTrashWorked:
        dNear.nearDone === true &&
        dNear.trashState.counts.total === 5 && dNear.trashState.counts.trashed === 3 &&
        dNear.trashState.inTrash === true && dNear.trashState.originalsGone === true && dNear.trashState.trashFiles === 3 &&
        dNear.nearPill === '已删 3' && String(dNear.toast1).includes('已移入回收站 3 张'),
      nearAutoAdvancedToNextPending: dNear.afterKind === '字节相同',
      nearToastUndoRestored:
        dNear.undone === true &&
        dNear.undoState.counts.total === 8 && dNear.undoState.counts.trashed === 0 &&
        dNear.undoState.restored === true && dNear.undoState.relBack === true &&
        dNear.undoState.filesBack === true && dNear.undoState.trashFiles === 0 &&
        dNear.undoState.activeCards === 3 && dNear.undoState.activeDel === 0,

      exactGroupUi:
        dExact.pickedExact === true && dExact.exact2 === true && dExact.exactKind === '字节相同' &&
        String(dExact.exactMetrics).includes('SHA-256'),
      singleDeleteFlow:
        dExact.delOne === true && String(dExact.sum1).includes('将删除 B') && dExact.applyOneLabel === '移入回收站 (1)' &&
        dExact.oneDone === true &&
        dExact.trashState.counts.total === 7 && dExact.trashState.counts.trashed === 1 &&
        dExact.trashState.moved === true && dExact.trashState.originalGone === true && dExact.trashState.trashFiles === 1,
      singleDeleteUndo:
        dExact.undone === true &&
        dExact.undoState.counts.total === 8 && dExact.undoState.counts.trashed === 0 &&
        dExact.undoState.restored === true && dExact.undoState.fileBack === true && dExact.undoState.trashFiles === 0,

      keepBothAndRedo:
        dk.keepExact1 === true && dk.keepDone1 === true && dk.pillKept === '已保留' &&
        String(dk.sumKept).includes('本组已处理') && dk.redoVisible === true &&
        dk.redoBack === true && String(dk.afterRedo?.sum).includes('在下方选择'),
      allDoneView:
        dk.allDone === true && String(dk.doneText).includes('全部处理完成') &&
        String(dk.doneText).includes('移入回收站 0 张') &&
        dk.badgeHiddenWhenAllDone === true && dk.closed === true &&
        dk.countsEnd.total === 8 && dk.countsEnd.trashed === 0,

      // ---- 文件夹范围（UI） ----
      folderNearScope:
        es.clickedNear === true && es.titleNear === true && es.badgeAfterScopeSwitch === true &&
        es.nearModalReady === true && es.scopeNear?.list === 1 && es.scopeNear?.kind === '近似重复' &&
        es.scopeNear?.cards === 3 && String(es.scopeNear?.sub).includes('近似组 · 共 1 组'),
      folderScopeBadgeMatchesScope:
        es.closed1 === true && es.badgeInNearScope === '1' &&
        es.titleAll === true && es.badgeHiddenOnRoot === true,
      folderParentSubtreeScope:
        es.clickedParent === true && es.titleParent === true && es.parentModalReady === true &&
        es.scopeParent?.list === 1 && es.scopeParent?.kind === '字节相同' &&
        es.scopeParent?.cards === 2 && String(es.scopeParent?.sub).includes('父级 · 共 1 组'),
      backToAllScopeRescans:
        es.closed2 === true && es.backAllReady === true && es.scopeBackAll?.list === 2 &&
        String(es.scopeBackAll?.sub).includes('所有素材 · 共 2 组') && es.closed3 === true &&
        es.countsEnd?.total === 8 && es.countsEnd?.trashed === 0,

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
    console.log('[SMOKE-SIMILAR] ' + JSON.stringify(R))
    app.exit(0)
  }
}
