// 相似图冒烟（--smoke-similar）：
//   A. 指纹回填：老库打开后缩略图管线自动补算 phash / dhash（6 张图全部有值）
//   B. 服务层分组：字节相同组（SHA-256 复核）、近似组（pHash/dHash 双阈值，3 张成员）、
//      无关图不误入组；推荐保留 = 体积最大项
//   C. 弹窗交互：入口按钮角标 → 打开 → 分类筛选 → 3 张组「都删除」两步确认 → 移入回收站（真文件进 .trash）
//      → toast 撤销（还原回原路径）→ 单删 + 撤销 → 都保留 + 撤销本次处理 → 全部完成态 → 关闭
import { app, BrowserWindow } from 'electron'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import sharp from 'sharp'
import { unwatchLibrary } from './watcher'
import { closeCurrent, createLibrary, forgetLibrary, requireCurrent } from './library'
import { counts } from './assets'
import { importFiles } from './importer'
import { patchSettings } from './config'
import { scan as scanSimilar } from './similar'

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

const EXACT_ORIG = '卡片_原图.png'
const EXACT_COPY = '卡片_原图 副本.png'
const BASE = '构图的底图.png'
const SMALL = '构图的底图_小图.jpg'
const MID = '构图的底图_中图.webp'
const OTHER = '无关插画.png'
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

  const waitUntil = async (expr: string, timeoutMs = 8000): Promise<boolean> => {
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
  }
  const rowOf = (name: string): Row => {
    const r = D()
      .prepare('SELECT id, name, rel_path, deleted_at FROM assets WHERE name=? ORDER BY id LIMIT 1')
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

  try {
    await sleep(1200)
    dir = mkdtempSync(join(tmpdir(), 'stash-smoke-similar-'))
    libPath = createLibrary({ name: 'similarlib', parentDir: dir }).path

    // ==================== A. 造素材 ====================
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
    await sharp(Buffer.from(SVG_OTHER)).png().toFile(join(dir, OTHER))
    files.push(join(dir, OTHER))

    // 导入的内容去重默认是开的（同内容第二份会被跳过）—— 本测试就是要造出字节相同的两份，先关掉
    patchSettings({ importing: { dedupe: false } })
    const imported = await new Promise<{ added: number }>((resolve) =>
      importFiles({ paths: files, folderId: null, mode: 'copy', onDone: (x) => resolve(x) })
    )
    R.a_imported = { added: imported.added, rows: (D().prepare('SELECT count(*) c FROM assets').get() as { c: number }).c }

    // 渲染层自己开到库里（与 smoke-search 同款：open + reload + 等加载完）
    await rawJs(`window.stash.library.open(${JSON.stringify(libPath)}).then(() => location.reload())`)
    await onceLoaded()
    await sleep(2500)

    // 开库后缩略图回填会自动补算指纹；轮询等 6 张图都有 phash/dhash
    step('B-等指纹回填')
    let fpReady = false
    for (let i = 0; i < 150; i++) {
      const row = D()
        .prepare("SELECT count(*) AS c FROM assets WHERE type='image' AND (phash IS NULL OR dhash IS NULL OR length(phash)<>16 OR length(dhash)<>16)")
        .get() as { c: number }
      if (row.c === 0) {
        fpReady = true
        break
      }
      if (i === 15) void js("window.stash.thumb.backfill('grid')")
      await sleep(200)
    }
    const fpRows = D().prepare('SELECT name, phash, dhash FROM assets ORDER BY id').all() as Array<{
      name: string
      phash: string | null
      dhash: string | null
    }>
    R.b_fp = { fpReady, rows: fpRows.length, all16: fpRows.every((r) => /^[0-9a-f]{16}$/.test(r.phash ?? '') && /^[0-9a-f]{16}$/.test(r.dhash ?? '')) }

    // ==================== B. 服务层分组 ====================
    step('B-服务层分组')
    const res = scanSimilar()
    const exactG = res.groups.find((g) => g.kind === 'exact')
    const nearG = res.groups.find((g) => g.kind === 'near')
    const names = (g: typeof res.groups[number] | undefined): string[] =>
      (g?.members ?? []).map((m) => m.name).slice().sort()
    const expectedExact = [EXACT_ORIG, EXACT_COPY].slice().sort().join('|')
    const expectedNear = NEAR_NAMES.slice().sort().join('|')
    const allMemberNames = res.groups.flatMap((g) => g.members.map((m) => m.name))
    const nearMaxSize = Math.max(...(nearG?.members ?? []).map((m) => m.size))
    const nearReco = nearG?.members.find((m) => m.id === nearG?.recommended)
    R.b_scan = {
      scanned: res.scanned,
      pending: res.pending,
      oversized: res.oversized,
      groups: res.groups.map((g) => ({ kind: g.kind, sim: g.sim, pd: g.pd, dd: g.dd, n: g.members.length, reclaim: g.reclaim }))
    }
    R.b_groups = {
      exactNames: names(exactG).join('|'),
      nearNames: names(nearG).join('|'),
      exactOk:
        !!exactG &&
        exactG.members.length === 2 &&
        names(exactG).join('|') === expectedExact &&
        exactG.sim === 100 &&
        exactG.pd === 0 &&
        exactG.dd === 0 &&
        exactG.recommended === Math.min(...exactG.members.map((m) => m.id)) &&
        exactG.reclaim === Math.max(...exactG.members.map((m) => m.size))
      ,
      nearOk:
        !!nearG &&
        nearG.members.length === 3 &&
        names(nearG).join('|') === expectedNear &&
        nearG.kind === 'near' &&
        nearG.pd <= res.thresholds.p &&
        nearG.dd <= res.thresholds.d &&
        nearG.sim > 80 &&
        nearG.sim < 100 &&
        nearG.recommended === nearReco?.id &&
        nearReco?.size === nearMaxSize &&
        nearG.reclaim === nearG.members.reduce((s, m) => s + m.size, 0) - nearMaxSize,
      onlyTwoGroups: res.groups.length === 2,
      unrelatedNotGrouped: !allMemberNames.includes(OTHER)
    }

    // ==================== C. 弹窗入口与分类筛选 ====================
    step('C-入口与筛选')
    await waitUntil("!!document.querySelector('[data-dup-badge]')", 6000)
    const badge0 = await text('[data-dup-badge]')
    const opened = await click('[data-dup-entry]')
    const modalReady = await waitUntil(
      "!!document.querySelector('[data-sm-compare]') || !!document.querySelector('[data-sm-done]')",
      8000
    )
    await sleep(250)
    const listCount0 = await count('[data-sm-group]')
    const cards0 = await count('[data-sm-card]')

    await click('[data-sm-filter="exact"]')
    await sleep(220)
    const exactFilter = { list: await count('[data-sm-group]'), kind: await text('.sm-kind') }
    await click('[data-sm-filter="near"]')
    await sleep(220)
    const nearFilter = { list: await count('[data-sm-group]'), kind: await text('.sm-kind') }
    await click('[data-sm-filter="all"]')
    await sleep(220)
    const allFilter = { list: await count('[data-sm-group]') }
    R.c_open = { badge0, opened, modalReady, listCount0, cards0, exactFilter, nearFilter, allFilter }

    // ==================== D. 3 张近似组：都删除（两步确认）→ 回收站 → toast 撤销 ====================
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

    // ==================== E. 字节相同组：单删一张 → 回收站 → 撤销 ====================
    step('E-单删与撤销')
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
    R.e_exact = { pickedExact, exact2, exactKind, exactMetrics, delOne, sum1, applyOneLabel, oneDone, trashState: oneTrashState, undone: oneUndone, undoState: oneUndoState }

    // ==================== F. 都保留 / 撤销本次处理 / 全部完成态 ====================
    step('F-保留与完成态')
    // 当前在字节相同组（撤销后自动选中）。都保留 → done；再撤销本次处理 → 回到待处理
    const keepExact1 = await click('[data-sm-keep-both]')
    const keepDone1 = await waitUntil(
      "document.querySelectorAll('[data-sm-group].done').length === 1 && !!document.querySelector('[data-sm-toast]')",
      6000
    )
    await sleep(220)
    const pillKept = await text('[data-sm-group].done .sm-pill')
    // 点回已处理的那一组：底栏应变成「本组已处理…」+「撤销本次处理」
    await clickGroupByText('字节相同')
    await sleep(260)
    const sumKept = await text('[data-sm-sum]')
    const redoVisible = ((await js<boolean>("!!document.querySelector('[data-sm-redo]') && !document.querySelector('[data-sm-apply]')")) ?? false)
    await click('[data-sm-redo]')
    const redoBack = await waitUntil("document.querySelectorAll('[data-sm-group].done').length === 0", 5000)
    await sleep(250)
    const afterRedo = { sum: await text('[data-sm-sum]') }

    // 字节相同组都保留，再选近似组都保留 → 全部处理完成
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
    const badgeAfterAll = await js<boolean>("!document.querySelector('[data-dup-badge]')")
    await click('[data-sm-done-close]')
    const closed = await waitUntil("!document.querySelector('[data-similar-modal]')", 4000)
    R.f_keep = {
      keepExact1, keepDone1, pillKept, sumKept, redoVisible, redoBack, afterRedo,
      allDone, doneText: doneText.slice(0, 120), badgeHiddenWhenAllDone: badgeAfterAll, closed,
      countsEnd: counts()
    }

    // ==================== 断言汇总 ====================
    const fp = R.b_fp as { fpReady: boolean; rows: number; all16: boolean }
    const bg = R.b_groups as Record<string, unknown>
    const co = R.c_open as Record<string, unknown>
    const dn = R.d_near as Record<string, any>
    const ee = R.e_exact as Record<string, any>
    const fk = R.f_keep as Record<string, any>

    R.checks = {
      fingerprintsReady: fp.fpReady && fp.all16 && fp.rows === 6,
      serviceScannedAll: res.scanned === 6 && res.pending === 0 && res.oversized === 0,
      exactGroupOk: bg.exactOk === true,
      nearGroupOk: bg.nearOk === true,
      twoGroupsOnly: bg.onlyTwoGroups === true && bg.unrelatedNotGrouped === true,

      badgeShowsGroupCount: co.badge0 === '2',
      modalOpensWithCompare:
        co.opened === true && co.modalReady === true && co.listCount0 === 2 && (co.cards0 as number) >= 2,
      filtersWork:
        (co.exactFilter as any)?.list === 1 && (co.exactFilter as any)?.kind === '字节相同' &&
        (co.nearFilter as any)?.list === 1 && (co.nearFilter as any)?.kind === '近似重复' &&
        (co.allFilter as any)?.list === 2,

      nearThreeCardsWithMetrics:
        dn.pickedNear === true && dn.near3 === true && dn.nearKind === '近似重复' &&
        String(dn.nearMetrics).includes('pHash 距离') &&
        (String(dn.nearMetrics).includes('组内') || String(dn.nearMetrics).includes('3 张')),
      nearBothDelTwoStep:
        String(dn.warn1).includes('3 张都将移入回收站') &&
        dn.label1 === '全部移入回收站 (3)' &&
        dn.label2 === '确认删除全部 3 张' &&
        String(dn.warn2).includes('再点一次'),
      nearTrashWorked:
        dn.nearDone === true &&
        dn.trashState.counts.total === 3 && dn.trashState.counts.trashed === 3 &&
        dn.trashState.inTrash === true && dn.trashState.originalsGone === true && dn.trashState.trashFiles === 3 &&
        dn.nearPill === '已删 3' && String(dn.toast1).includes('已移入回收站 3 张'),
      nearAutoAdvancedToNextPending: dn.afterKind === '字节相同',
      nearToastUndoRestored:
        dn.undone === true &&
        dn.undoState.counts.total === 6 && dn.undoState.counts.trashed === 0 &&
        dn.undoState.restored === true && dn.undoState.relBack === true &&
        dn.undoState.filesBack === true && dn.undoState.trashFiles === 0 &&
        dn.undoState.activeCards === 3 && dn.undoState.activeDel === 0,

      exactGroupUi:
        ee.pickedExact === true && ee.exact2 === true && ee.exactKind === '字节相同' &&
        String(ee.exactMetrics).includes('SHA-256'),
      singleDeleteFlow:
        ee.delOne === true && String(ee.sum1).includes('将删除 B') && ee.applyOneLabel === '移入回收站 (1)' &&
        ee.oneDone === true &&
        ee.trashState.counts.total === 5 && ee.trashState.counts.trashed === 1 &&
        ee.trashState.moved === true && ee.trashState.originalGone === true && ee.trashState.trashFiles === 1,
      singleDeleteUndo:
        ee.undone === true &&
        ee.undoState.counts.total === 6 && ee.undoState.counts.trashed === 0 &&
        ee.undoState.restored === true && ee.undoState.fileBack === true && ee.undoState.trashFiles === 0,

      // 撤销后回到「什么都没选」的待处理态（选择是弹窗本地临时状态，撤销不恢复旧的勾选）
      keepBothAndRedo:
        fk.keepExact1 === true && fk.keepDone1 === true && fk.pillKept === '已保留' &&
        String(fk.sumKept).includes('本组已处理') && fk.redoVisible === true &&
        fk.redoBack === true && String((fk.afterRedo as any)?.sum).includes('在下方选择'),
      allDoneView:
        fk.allDone === true && String(fk.doneText).includes('全部处理完成') &&
        String(fk.doneText).includes('移入回收站 0 张') &&
        fk.badgeHiddenWhenAllDone === true && fk.closed === true &&
        fk.countsEnd.total === 6 && fk.countsEnd.trashed === 0,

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
