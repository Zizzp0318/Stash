// M4 冒烟：多选（Ctrl 点选 / 拖拽框选 / 空白取消）+ 批量操作（评分 / 喜欢 / 移动 / 删除）
// 全程在临时库里跑，用真实鼠标输入事件驱动渲染层，最后核对磁盘与数据库
//
// ⑬ 段额外盯**轻提示条的位置**：它必须浮在工具栏「标题 … 导入」那一行的中段。
// 写这几条是因为踩过：提示条原本 `position: fixed; bottom: 28px`，与底部悬浮的批量条
// 都在底部居中，一出现就叠在一起（用户截图里就是「已取消喜欢 1 项」压住批量条）。
// 几何断言必须**同时**验证「不重叠」与「不占位」：
//   - 只测不重叠 → 挪到任何别的空角落也能过；
//   - 只测不占位 → 把 position 改成 fixed 吊回底部照样过。
import { app, BrowserWindow } from 'electron'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import sharp from 'sharp'
import { unwatchLibrary } from './watcher'
import { closeCurrent, createLibrary, forgetLibrary, mkdirRel, requireCurrent } from './library'
import {
  counts as svcCounts,
  deleteAssets,
  emptyTrash,
  listAssets,
  restoreAssets,
  trashAssets
} from './assets'
import { importFiles } from './importer'
import { makeWaitUntil, type InputModifiers } from './smoke-util'

type Rect = { id: number; x: number; y: number; w: number; h: number; cx: number; cy: number }

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

function onceLoaded(win: BrowserWindow): Promise<void> {
  return new Promise((resolve) => win.webContents.once('did-finish-load', () => resolve()))
}

export async function runSmokeM4(win: BrowserWindow): Promise<void> {
  const R: Record<string, unknown> = {}
  const jsErrors: Array<{ code: string; error: string }> = []
  const rendererLogs: string[] = []
  win.webContents.on('console-message', (_e, _lvl, message) => {
    rendererLogs.push(message.slice(0, 300))
    if (rendererLogs.length > 40) rendererLogs.shift()
  })
  const rawJs = (code: string): Promise<unknown> => win.webContents.executeJavaScript(code)
  /** 单个脚本失败不再中断整条链路，把出错脚本与原因记下来继续跑 */
  const js = async (code: string): Promise<unknown> => {
    try {
      return await rawJs(code)
    } catch (e) {
      jsErrors.push({ code: code.replace(/\s+/g, ' ').slice(0, 160), error: String(e).slice(0, 160) })
      return null
    }
  }
  /** 有界轮询（G4）：共享实现见 smoke-util.ts —— 超时返回 false，调用方必须把结果并入断言/诊断 */
  const waitUntil = makeWaitUntil(js)
  const click = (x: number, y: number, ctrl = false): void => {
    const m: InputModifiers = ctrl ? ['control'] : []
    win.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(x), y: Math.round(y), modifiers: m })
    win.webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1, modifiers: m })
    win.webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1, modifiers: m })
  }
  const drag = (x1: number, y1: number, x2: number, y2: number, ctrl = false): void => {
    const m: InputModifiers = ctrl ? ['control'] : []
    win.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(x1), y: Math.round(y1), modifiers: m })
    win.webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(x1), y: Math.round(y1), button: 'left', clickCount: 1, modifiers: m })
    // 分步移动，确保超过拖拽阈值并触发多次 mousemove
    for (let i = 1; i <= 6; i++) {
      win.webContents.sendInputEvent({
        type: 'mouseMove',
        x: Math.round(x1 + ((x2 - x1) * i) / 6),
        y: Math.round(y1 + ((y2 - y1) * i) / 6),
        modifiers: m
      })
    }
    win.webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(x2), y: Math.round(y2), button: 'left', clickCount: 1, modifiers: m })
  }
  const cards = async (): Promise<Rect[]> => {
    const s = (await js(`JSON.stringify([...document.querySelectorAll('.masonry-card')].map(c => {
        const r = c.getBoundingClientRect()
        return { id: +c.dataset.id, x: r.left, y: r.top, w: r.width, h: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 }
      }))`)) as string | null
    return s ? (JSON.parse(s) as Rect[]) : []
  }
  const selIds = async (): Promise<number[]> => {
    const s = (await js(`JSON.stringify([...document.querySelectorAll('.masonry-card.selected')].map(c => +c.dataset.id))`)) as
      | string
      | null
    return s ? (JSON.parse(s) as number[]) : []
  }
  const dbRows = (): Array<{ id: number; rating: number; is_fav: number; rel_path: string; folder_id: number }> =>
    requireCurrent().db.prepare('SELECT id, rating, is_fav, rel_path, folder_id FROM assets ORDER BY id').all() as never
  /** 元素中心点（用于把「点击 SVG 里的星星」变成真实鼠标点击 —— SVGElement 没有 .click()） */
  const elPoint = async (selector: string, index = 0): Promise<{ x: number; y: number } | null> => {
    const s = (await js(`(() => {
      const e = document.querySelectorAll(${JSON.stringify(selector)})[${index}]
      if (!e) return 'null'
      e.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      const r = e.getBoundingClientRect()
      return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 })
    })()`)) as string | null
    return s && s !== 'null' ? (JSON.parse(s) as { x: number; y: number }) : null
  }
  const clickEl = async (selector: string, index = 0): Promise<boolean> => {
    const p = await elPoint(selector, index)
    if (!p) return false
    click(p.x, p.y)
    return true
  }
  const notice = async (): Promise<string | null> =>
    (await js(`document.querySelector('.notice-toast')?.textContent.trim() ?? null`)) as string | null
  /** 把鼠标挪到左上角，让 .stars 触发 mouseleave（否则 hoverStar 会覆盖真实显示） */
  const moveAway = (): void => {
    win.webContents.sendInputEvent({ type: 'mouseMove', x: 4, y: 4 })
  }
  /**
   * 详情页心心的真实 DOM 状态。
   * 必须查 DOM 而不只查数据库：曾出现「DB 写成功、UI 不刷新」的假绿
   * （store 把 IPC 的 camelCase `isFav` 直接 assign 到 snake_case 行对象上）。
   */
  const detailHeartDom = async (): Promise<{ on: boolean; fill: string | null; color: string } | null> =>
    (await js(`(() => {
      const b = document.querySelector('.detail .heart-btn')
      if (!b) return null
      return { on: b.classList.contains('on'), fill: b.querySelector('svg')?.getAttribute('fill') ?? null, color: getComputedStyle(b).color }
    })()`)) as { on: boolean; fill: string | null; color: string } | null
  /**
   * 详情页当前点亮了几颗星（看 DOM 的 fill，不看数据库）。
   * 调用前务必先 moveAway()：星星有 `@mouseenter` 悬停预览，
   * 鼠标停在上面时点亮数会等于悬停星号，正好和刚点下的 rating 相同 → 断言假绿。
   */
  const detailStarOnCount = async (): Promise<number> =>
    ((await js(`[...document.querySelectorAll('.detail .star')].filter(x => x.getAttribute('fill') === 'currentColor').length`)) as
      | number
      | null) ?? -1
  const capture = async (name: string): Promise<void> => {
    const img = await win.webContents.capturePage()
    writeFileSync(join(process.cwd(), name), img.toPNG())
  }

  let dir: string | null = null
  let libPath = ''
  try {
    dir = mkdtempSync(join(tmpdir(), 'stash-smoke4-'))
    libPath = createLibrary({ name: 'm4lib', parentDir: dir }).path
    mkdirRel('目标文件夹')

    // —— 造 6 张真实图片并导入 ——
    const src = join(dir, 'src')
    mkdirSync(src)
    const paths: string[] = []
    // 多造一张（8 张）：img-6 用来验「彻底删除」，img-1 用来验回收站链路（移入→还原→清空），
    // 剩下 6 张留给后面 UI 断言（原口径就是 6 张卡片）
    for (let i = 0; i < 8; i++) {
      const p = join(src, `img-${i}.png`)
      await sharp({ create: { width: 240 + i * 40, height: 180, channels: 3, background: { r: 30 + i * 30, g: 90, b: 150 } } })
        .png()
        .toFile(p)
      paths.push(p)
    }
    const imp = await new Promise<{ added: number; failed: unknown[] }>((resolve) =>
      importFiles({ paths, mode: 'copy', onDone: (x) => resolve(x) })
    )
    R.import = { added: imp.added, failed: imp.failed.length }

    // —— 服务层直调：确认真删除是物理删除，且不留 .trash 目录 ——
    const fbRow = requireCurrent()
      .db.prepare("SELECT id, rel_path FROM assets WHERE name='img-6.png'")
      .get() as { id: number; rel_path: string } | undefined
    if (fbRow) {
      const fb = deleteAssets([fbRow.id])
      R.hardDeleteCheck = {
        result: fb,
        fileGone: !existsSync(join(libPath, ...fbRow.rel_path.split('/'))),
        rowGone: !requireCurrent().db.prepare('SELECT id FROM assets WHERE id=?').get(fbRow.id),
        trashDirCreated: existsSync(join(libPath, '.trash'))
      }
    }

    // —— 服务层直调：回收站完整链路（移入 → 计数/列表分流 → 还原 → 再移入 → 清空彻底删除）——
    {
      const d = requireCurrent().db
      const row = d.prepare("SELECT id, name, rel_path FROM assets WHERE name='img-1.png'").get() as
        | { id: number; name: string; rel_path: string }
        | undefined
      if (row) {
        const before = svcCounts()
        const t1 = trashAssets([row.id])
        const trashedRow = d.prepare('SELECT rel_path, deleted_at FROM assets WHERE id=?').get(row.id) as
          | { rel_path: string; deleted_at: number | null }
          | undefined
        const originalGone = !existsSync(join(libPath, ...row.rel_path.split('/')))
        const trashFileExists = !!trashedRow && existsSync(join(libPath, ...trashedRow.rel_path.split('/')))
        const mid = svcCounts()
        const inNormal = listAssets({ keyword: 'img-1.png' }).items.length
        const inTrash = listAssets({ trash: true, keyword: 'img-1.png' }).items.length
        const r1 = restoreAssets([row.id])
        const restoredRow = d.prepare('SELECT rel_path, deleted_at FROM assets WHERE id=?').get(row.id) as
          | { rel_path: string; deleted_at: number | null }
          | undefined
        const restoredDisk = existsSync(join(libPath, ...row.rel_path.split('/')))
        trashAssets([row.id])
        const trashRel2 = (d.prepare('SELECT rel_path FROM assets WHERE id=?').get(row.id) as { rel_path: string }).rel_path
        const e1 = emptyTrash()
        R.trashService = {
          trashOk: t1.trashed === 1 && trashedRow?.deleted_at != null && !!trashedRow.rel_path.startsWith('.trash/'),
          originalGone,
          trashFileExists,
          countsShifted: mid.total === before.total - 1 && mid.trashed === before.trashed + 1,
          hiddenFromNormal: inNormal === 0,
          visibleInTrash: inTrash === 1,
          restoreOk: r1.restored === 1 && restoredRow?.deleted_at == null && restoredRow?.rel_path === row.rel_path && restoredDisk,
          emptyOk:
            e1.deleted === 1 &&
            !d.prepare('SELECT id FROM assets WHERE id=?').get(row.id) &&
            !existsSync(join(libPath, ...trashRel2.split('/')))
        }
      }
    }

    // —— 让渲染层打开这个库并重新挂载 ——
    await rawJs(`window.stash.library.open(${JSON.stringify(libPath)}).then(() => location.reload())`)
    await onceLoaded(win)
    await sleep(2500)

    const run = async (): Promise<void> => {
      let cs = await cards()
      R.cardCount = cs.length
      if (cs.length < 6) {
        R.abort = '卡片数量不足：' + cs.length
        return
      }

      // ⓪ 导入按钮 → 下拉菜单（IF-9，**真实鼠标点击**）
      //
      // 用户原话：「点击导入，下拉列表会显示导入文件和导入文件夹」。
      // 所以这里必须真点一次 `.import-btn` —— 只断言 `toggleImportMenu` 函数存在是没意义的
      // （那正是上一轮的教训：照实现写的断言只能防退化、防不了设计错误）。
      //
      // 只验**开合与文案**，不点两个菜单项：它们各自会拉起系统「选文件 / 选文件夹」对话框，
      // 在冒烟里点下去就是挂死。菜单项真正干活的路径由 `--smoke-folder` 的 IF-1..IF-8 覆盖
      //（那几条直接调 `importFolder`，覆盖的是同一段扫描/落库逻辑）。
      const imClick1 = await clickEl('.import-btn')
      const imOpened1 = imClick1 && (await waitUntil("!!document.querySelector('.import-menu')", 4000))
      const imItemsRaw = (await js(
        `JSON.stringify([...document.querySelectorAll('.import-menu-item')].map(x => x.textContent.trim()))`
      )) as string | null
      // 按 Esc 关闭（键盘路径）
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
      const imEscClosed = await waitUntil("!document.querySelector('.import-menu')", 4000)
      // 再开一次，然后点页面别处关闭（鼠标路径；与 Esc 是两条不同的出口）
      const imClick2 = await clickEl('.import-btn')
      const imReopened = imClick2 && (await waitUntil("!!document.querySelector('.import-menu')", 4000))
      const imBlank = JSON.parse(
        (await js(`(() => { const r = document.querySelector('.grid-wrap').getBoundingClientRect(); return JSON.stringify({ x: r.left + 6, y: r.top + 60 }) })()`)) as string
      ) as { x: number; y: number }
      click(imBlank.x, imBlank.y)
      const imOutsideClosed = await waitUntil("!document.querySelector('.import-menu')", 4000)
      R.step0_importMenu = {
        clicked: imClick1 && imClick2,
        opened: imOpened1,
        reopened: imReopened,
        items: imItemsRaw ? (JSON.parse(imItemsRaw) as string[]) : null,
        escClosed: imEscClosed,
        outsideClosed: imOutsideClosed
      }

      // ① 普通点击 = 单选
      click(cs[1].cx, cs[1].cy)
      await sleep(250)
      R.step1_singleClick = await selIds()

      // ② Ctrl+点击 = 追加一项
      click(cs[3].cx, cs[3].cy, true)
      await sleep(250)
      R.step2_ctrlClick = await selIds()

      // ③ Ctrl+拖拽 = 框选追加（框住前 5 张卡片的外接范围）
      cs = await cards()
      const box = {
        x1: Math.min(...cs.slice(0, 5).map((c) => c.x)) + 2,
        y1: Math.min(...cs.slice(0, 5).map((c) => c.y)) + 2,
        x2: Math.max(...cs.slice(0, 5).map((c) => c.x + c.w)) - 2,
        y2: Math.max(...cs.slice(0, 5).map((c) => c.y + c.h)) - 2
      }
      drag(box.x1, box.y1, box.x2, box.y2, true)
      await sleep(300)
      const afterBand = await selIds()
      R.step3_ctrlBand = { ids: afterBand, count: afterBand.length }
      R.step3_marqueeGone = !(await js(`!!document.querySelector('.marquee')`))

      // ④ 底部悬浮条
      R.step4_batchbar = await js(`(() => {
        const b = document.querySelector('.batchbar')
        if (!b) return null
        return { text: b.querySelector('.bb-count')?.textContent.trim(), stars: b.querySelectorAll('.bb-star').length, btns: [...b.querySelectorAll('.bb-btn')].map(x => x.textContent.trim()) }
      })()`)

      // ④b 未点亮星必须是「空心描边」而不是隐形：fill=none 时必须有 stroke，否则整颗星看不见
      R.step4_bbStarPaint = await js(`(() => {
        const s = [...document.querySelectorAll('.batchbar .bb-star')]
        return s.length ? { fill: s[0].getAttribute('fill'), stroke: s[0].getAttribute('stroke'), color: getComputedStyle(s[0]).color } : null
      })()`)

      // ⑤ 批量评分：点第 4 颗星（真实鼠标点击，顺带验证星星没被别的东西盖住）
      R.step5_clicked = await clickEl('.batchbar .bb-star', 3)
      await sleep(700)
      const rated = dbRows().filter((r) => afterBand.includes(r.id))
      R.step5_bulkRate = { expect: 4, got: rated.map((r) => r.rating), allOk: rated.every((r) => r.rating === 4), notice: await notice() }

      // ⑥ 批量喜欢
      await js(`[...document.querySelectorAll('.batchbar .bb-btn')].find(b => b.textContent.includes('喜欢')).click()`)
      await sleep(600)
      const faved = dbRows().filter((r) => afterBand.includes(r.id))
      R.step6_bulkFav = { got: faved.map((r) => r.is_fav), allOk: faved.every((r) => r.is_fav === 1) }

      // ⑦ 批量移动：悬浮条「移动」→ 选目标文件夹 → 确认
      await js(`[...document.querySelectorAll('.batchbar .bb-btn')].find(b => b.textContent.includes('移动')).click()`)
      await sleep(250)
      R.step7_moveDialog = await js(`(() => {
        const m = document.querySelector('.modal')
        if (!m) return null
        return { title: m.querySelector('.modal-title')?.textContent.trim(), rows: [...m.querySelectorAll('.move-row')].map(r => r.textContent.trim()) }
      })()`)
      const picked = await js(`(() => {
        const row = [...document.querySelectorAll('.move-row')].find(r => r.textContent.includes('目标文件夹'))
        if (!row) return false
        row.click(); return true
      })()`)
      R.step7_picked = picked
      await sleep(150)
      await js(`[...document.querySelectorAll('.modal .w-btn')].find(b => b.textContent.includes('移动到此处')).click()`)
      await sleep(1200)
      const movedDir = join(libPath, '目标文件夹')
      const onDisk = existsSync(movedDir) ? readdirSync(movedDir) : []
      const afterMove = dbRows().filter((r) => afterBand.includes(r.id))
      R.step7_bulkMove = {
        filesInTarget: onDisk.length,
        relPaths: afterMove.map((r) => r.rel_path),
        relAllInTarget: afterMove.every((r) => r.rel_path.startsWith('目标文件夹/')),
        selectionCleared: (await selIds()).length === 0
      }

      // ⑧ 右键菜单（单张）：右键 → 菜单出现 → 「设为喜欢」不适用时显示「取消喜欢」
      cs = await cards()
      const ctx = await js(`(() => {
        const c = document.querySelectorAll('.masonry-card')[0]
        const r = c.getBoundingClientRect()
        c.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 20 }))
        return true
      })()`)
      R.step8_ctxDispatched = ctx
      await sleep(300)
      R.step8_ctxMenu = await js(`(() => {
        const m = document.querySelector('.ctx-menu')
        if (!m) return null
        return { head: m.querySelector('.ctx-head')?.textContent.trim(), items: [...m.querySelectorAll('.ctx-item')].map(x => x.textContent.trim()), stars: m.querySelectorAll('.ctx-star').length }
      })()`)
      // ⑧b 右键菜单里「未点亮的那颗星」同样要可见（关态描边），且与详情页星色一致
      // 注意：比对基准必须也是详情页里**未点亮**的星，取第一颗会拿到金色点亮态
      R.step8_ctxStarPaint = await js(`(() => {
        const s = [...document.querySelectorAll('.ctx-menu .ctx-star')]
        const off = s.find(x => x.getAttribute('fill') === 'none')
        const detailOff = [...document.querySelectorAll('.detail .star')].find(x => x.getAttribute('fill') === 'none')
        return off ? {
          fill: off.getAttribute('fill'),
          stroke: off.getAttribute('stroke'),
          color: getComputedStyle(off).color,
          detailOffColor: detailOff ? getComputedStyle(detailOff).color : null
        } : null
      })()`)

      // ⑨ 右键菜单里改评分：点第 5 颗星
      R.step9_clicked = await clickEl('.ctx-menu .ctx-star', 4)
      await sleep(700)
      R.step9_ctxRate = {
        menuClosed: !(await js(`!!document.querySelector('.ctx-menu')`)),
        ratings: dbRows().map((r) => r.rating),
        notice: await notice()
      }

      // ⑩ 右键 → 删除（移入回收站，可还原）
      cs = await cards()
      const target = cs[0]
      const before = dbRows()
      const victim = before.find((r) => r.id === target.id)
      await js(`(() => {
        const c = [...document.querySelectorAll('.masonry-card')].find(x => +x.dataset.id === ${target.id})
        const r = c.getBoundingClientRect()
        c.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 20 }))
      })()`)
      await sleep(300)
      await js(`[...document.querySelectorAll('.ctx-menu .ctx-item')].find(b => b.textContent.trim() === '删除').click()`)
      await sleep(200)
      R.step10_confirmVisible = await js(`!!document.querySelector('.ctx-confirm')`)
      R.step10_confirmText = await js(`document.querySelector('.ctx-confirm-text')?.textContent.trim() ?? null`)
      await js(`[...document.querySelectorAll('.ctx-confirm-btn')].find(b => b.textContent.trim() === '删除').click()`)
      await sleep(2000)
      const noticeAfterDelete = await notice()
      const victimFile = join(libPath, ...victim!.rel_path.split('/'))
      const after = dbRows()
      const victimAfter = requireCurrent().db.prepare('SELECT rel_path, deleted_at FROM assets WHERE id=?').get(target.id) as
        | { rel_path: string; deleted_at: number | null }
        | undefined
      const trashFile = victimAfter ? join(libPath, ...victimAfter.rel_path.split('/')) : ''
      // 侧栏「回收站」入口：就在「所有素材」下面；点进去能看到刚删的素材
      const trashSideRaw = (await js(`(() => {
        const el = document.querySelector('[data-side-trash]')
        const root = document.querySelector('[data-side-root]')
        if (!el || !root) return null
        const er = el.getBoundingClientRect(); const rr = root.getBoundingClientRect()
        return JSON.stringify({ text: el.textContent.replace(/\\s+/g, ' ').trim(), below: er.top >= rr.bottom - 2 })
      })()`)) as string | null
      const trashSide = trashSideRaw ? (JSON.parse(trashSideRaw) as { text: string; below: boolean }) : null
      await js(`(() => { const el = document.querySelector('[data-side-trash]'); if (el) el.click() })()`)
      const trashViewShown = await waitUntil(
        `!!document.querySelector('.masonry-card[data-id="${target.id}"]') && document.querySelector('.toolbar-head h1')?.textContent.trim() === '回收站'`,
        6000
      )
      const trashTitle = (await js(`document.querySelector('.toolbar-head h1')?.textContent.trim() ?? null`)) as string | null
      // 回「所有素材」，后续步骤继续在正常视图跑
      await js(`(() => { const el = document.querySelector('[data-side-root]'); if (el) el.click() })()`)
      const backToAll = await waitUntil(
        `!document.querySelector('[data-side-trash].active') && !!document.querySelector('.masonry-card')`,
        6000
      )
      R.step10_delete = {
        victim: victim!.rel_path,
        fileGone: !existsSync(victimFile),
        rowKept: !!victimAfter,
        trashed: victimAfter?.deleted_at != null && !!victimAfter.rel_path.startsWith('.trash/'),
        trashFileExists: !!trashFile && existsSync(trashFile),
        remaining: after.length,
        notice: noticeAfterDelete,
        // 素材删掉之后右键菜单必须一起收掉（不能留在原地写着「删除选中的 0 项」）
        menuGone: !(await js(`!!document.querySelector('.ctx-menu')`)),
        sidebarBelowRoot: trashSide?.below === true,
        sidebarText: trashSide?.text ?? null,
        trashViewShown,
        trashTitle,
        backToAll
      }

      // ⑩附加诊断：绕开 UI 直接调服务层，拿到真实错误
      const diagRow = dbRows()[0]
      if (diagRow) {
        try {
          R.diag_delete = deleteAssets([diagRow.id])
        } catch (e) {
          R.diag_delete = { error: String((e as Error).message ?? e) }
        }
      }

      // ⑪ 点击空白处取消选择
      cs = await cards()
      click(cs[0].cx, cs[0].cy, true)
      // 点卡片后先轮询「选择真的生效」（.masonry-card.selected 出现）—— 否则「点空白」这一步的前提
      // 不成立，blankClears 的红会被误判成「取消选择坏了」。原来这里是固定 sleep(300)（G12）。
      const s11SelT0 = Date.now()
      const s11SelReady = await waitUntil("document.querySelectorAll('.masonry-card.selected').length > 0", 5000)
      const s11SelWaitMs = Date.now() - s11SelT0 // 诊断：实际等了多久（只增字段，不改判据/阈值）
      const blankRaw = (await js(`(() => {
           const wr = document.querySelector('.grid-wrap').getBoundingClientRect()
           return JSON.stringify({ x: wr.left + 6, y: wr.top + 60 })
         })()`)) as string | null
      const blankPt = (blankRaw ? JSON.parse(blankRaw) : { x: 0, y: 0 }) as { x: number; y: number }
      click(blankPt.x, blankPt.y)
      // 点空白后轮询「选择已清空 + 批量条已消失」（上限 5s）—— 原来固定 sleep(800)
      const s11ClrT0 = Date.now()
      const s11Cleared = await waitUntil(
        "document.querySelectorAll('.masonry-card.selected').length === 0 && !document.querySelector('.batchbar')",
        5000
      )
      const s11ClearWaitMs = Date.now() - s11ClrT0 // 诊断：实际等了多久（只增字段，不改判据/阈值）
      R.step11_blankClear = {
        selReady: s11SelReady,
        selWaitMs: s11SelWaitMs,
        cleared: s11Cleared,
        clearWaitMs: s11ClearWaitMs,
        selectedAfter: (await selIds()).length,
        batchbarGone: !(await js(`!!document.querySelector('.batchbar')`))
      }

      // ⑫ 详情面板星级 / 心心
      // 每个动作都同时采 **数据库** 与 **DOM** 两份证据 —— 只查 DB 会漏掉「写成功但 UI 不刷新」
      cs = await cards()
      click(cs[0].cx, cs[0].cy)
      await sleep(400)
      const detailId = (await selIds())[0]
      const ratingBefore = dbRows().find((x) => x.id === detailId)?.rating
      moveAway()
      await sleep(200)
      const starOnBefore = await detailStarOnCount()

      R.step12_starClicked = await clickEl('.detail .star', 2)
      await sleep(400)
      moveAway() // 必须挪开：鼠标停在星上时 hoverStar 会覆盖显示，导致断言假绿
      await sleep(250)
      const ratingAfter = dbRows().find((x) => x.id === detailId)?.rating
      const starOnAfter = await detailStarOnCount()

      // 心心连点两次，两个方向都覆盖：喜欢→取消 与 取消→喜欢
      moveAway()
      await sleep(150)
      const favBefore = dbRows().find((x) => x.id === detailId)?.is_fav
      const heartBefore = await detailHeartDom()
      R.step12_heartClicked = await clickEl('.detail .heart-btn')
      await sleep(600)
      moveAway()
      await sleep(150)
      const favMid = dbRows().find((x) => x.id === detailId)?.is_fav
      const heartMid = await detailHeartDom()
      await clickEl('.detail .heart-btn')
      await sleep(600)
      moveAway()
      await sleep(150)
      const favEnd = dbRows().find((x) => x.id === detailId)?.is_fav
      const heartEnd = await detailHeartDom()

      R.step12_detail = {
        ratingBefore,
        ratingAfterStarClick: ratingAfter,
        starOnBefore,
        starOnAfter,
        favBefore,
        favMid,
        favEnd,
        heartBefore,
        heartMid,
        heartEnd,
        // 数据库：两次点击各翻转一次、最终回到起点
        heartDbToggled: favBefore != null && favBefore !== favMid && favMid !== favEnd && favBefore === favEnd,
        // DOM：class.on 同样翻转，且 fill 在 none / currentColor 之间切换
        heartDomToggled:
          !!heartBefore && !!heartMid && !!heartEnd &&
          heartBefore.on !== heartMid.on &&
          heartMid.on !== heartEnd.on &&
          heartBefore.on === heartEnd.on &&
          heartMid.fill !== heartBefore.fill,
        // DOM 点亮的星数必须与 DB 里的 rating 一致（点击前 + 点击后都要对）
        starDomFollowsDb: starOnAfter === (ratingAfter ?? -1) && starOnBefore === (ratingBefore ?? -1)
      }

      // ⑬ 轻提示条的位置：必须浮在「标题 … 导入」那一行的中段，且不占文档流
      //
      // 用户报的现象：底部悬浮批量条出现时点「喜欢」，提示条正好压在批量条上（两者都在底部居中）。
      // 这里刻意复现那个场景 —— 选中 1 项 + 点一下喜欢，让两件 UI 同时在场才好比几何。
      // 三条证据缺一不可：
      //   ① 与批量条矩形不相交、且整体在它上方：改回 fixed 吊底部会立刻变红；
      //   ② 水平中心 ≈ 工具栏标题行中心：挪到别的列、或按窗口居中（画廊被左右两栏挤偏 20px）都会红；
      //   ③ 把提示条临时 display:none 后，下方筛选芯片行的位置分毫不动 —— 这是「真悬浮」与
      //      「参与布局」的分水岭（改成 static 它就成了一个 flex 项，会把芯片行顶下去）。
      cs = await cards()
      click(cs[0].cx, cs[0].cy)
      await sleep(300)
      moveAway()
      await sleep(150)
      // 第 1 个 .bb-btn 就是「喜欢 / 取消喜欢」（后面依次是 移动、删除、取消选择）
      R.h13_favClicked = await clickEl('.batchbar .bb-btn', 0)
      await sleep(700)
      moveAway()
      await sleep(200)
      R.h13_geom = JSON.parse(
        ((await js(`(() => {
          const t = document.querySelector('.notice-toast')
          const h = document.querySelector('.toolbar-head')
          const b = document.querySelector('.batchbar')
          const c = document.querySelector('.chips')
          if (!t || !h || !b || !c) return JSON.stringify({ toast: !!t, head: !!h, batch: !!b, chips: !!c })
          const rect = (e) => {
            const x = e.getBoundingClientRect()
            return { l: Math.round(x.left), t: Math.round(x.top), r: Math.round(x.right), b: Math.round(x.bottom), w: Math.round(x.width), h: Math.round(x.height) }
          }
          const tr = t.getBoundingClientRect()
          const hr = h.getBoundingClientRect()
          const chipsShown = Math.round(c.getBoundingClientRect().top)
          // 临时藏掉再量一次参照行：真悬浮 → 一动不动
          t.style.display = 'none'
          const chipsHidden = Math.round(c.getBoundingClientRect().top)
          t.style.display = ''
          return JSON.stringify({
            toast: rect(t), head: rect(h), batch: rect(b),
            text: t.textContent.trim(),
            position: getComputedStyle(t).position,
            toastCenterX: Math.round(tr.left + tr.width / 2),
            headCenterX: Math.round(hr.left + hr.width / 2),
            chipsShown, chipsHidden,
            // 批量条的半透明度：color-mix 的结果在 Chromium 里带 alpha，测一下才敢说「真的透了」
            batchBg: getComputedStyle(b).backgroundColor
          })
        })()`)) as string | null) ?? '{}'
      )
      await capture('shot-notice.png')

      // ==================== 截图留证 ====================
      try {
        const wp = JSON.parse(
          (await js(`(() => { const r = document.querySelector('.grid-wrap').getBoundingClientRect(); return JSON.stringify({ x: r.left + 6, y: r.top + 60 }) })()`)) as string
        ) as { x: number; y: number }
        click(wp.x, wp.y)
        await sleep(500)

        // ① 框选进行中：选框、命中卡片、底部悬浮条同框
        cs = await cards()
        const bx1 = Math.min(...cs.slice(0, 4).map((c) => c.x)) + 2
        const by1 = Math.min(...cs.slice(0, 4).map((c) => c.y)) + 2
        const bx2 = Math.max(...cs.slice(0, 4).map((c) => c.x + c.w)) - 2
        const by2 = Math.max(...cs.slice(0, 4).map((c) => c.y + c.h)) - 70
        win.webContents.sendInputEvent({ type: 'mouseMove', x: bx1, y: by1, modifiers: ['control'] })
        win.webContents.sendInputEvent({ type: 'mouseDown', x: bx1, y: by1, button: 'left', clickCount: 1, modifiers: ['control'] })
        for (let i = 1; i <= 6; i++) {
          win.webContents.sendInputEvent({
            type: 'mouseMove',
            x: Math.round(bx1 + ((bx2 - bx1) * i) / 6),
            y: Math.round(by1 + ((by2 - by1) * i) / 6),
            modifiers: ['control']
          })
        }
        await sleep(300)
        await capture('shot-band.png')
        win.webContents.sendInputEvent({ type: 'mouseUp', x: bx2, y: by2, button: 'left', clickCount: 1, modifiers: ['control'] })
        await sleep(700)
        await capture('shot-selected.png')

        // ② 右键菜单
        const first = (await cards())[0]
        await js(`(() => {
          const c = [...document.querySelectorAll('.masonry-card')].find(x => +x.dataset.id === ${first.id})
          const r = c.getBoundingClientRect()
          c.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }))
        })()`)
        await sleep(450)
        await capture('shot-menu.png')

        // ③ 移动弹窗
        await js(`[...document.querySelectorAll('.ctx-menu .ctx-item')].find(b => b.textContent.includes('移动到')).click()`)
        await sleep(450)
        await capture('shot-move.png')
        await js(`[...document.querySelectorAll('.modal .w-btn')].find(b => b.textContent.includes('取消'))?.click()`)
        await sleep(250)
      } catch (e) {
        R.shotError = String((e as Error).message ?? e)
      }
    }

    await run()

    // —— 断言汇总 ——
    const s1 = R.step1_singleClick as number[]
    const im = R.step0_importMenu as
      | { clicked: boolean; opened: boolean; reopened: boolean; items: string[] | null; escClosed: boolean; outsideClosed: boolean }
      | undefined
    const s2 = R.step2_ctrlClick as number[]
    const s3 = R.step3_ctrlBand as { count: number }
    const s4p = R.step4_bbStarPaint as { fill: string; stroke: string; color: string } | null
    const s8p = R.step8_ctxStarPaint as { fill: string; stroke: string; color: string; detailOffColor: string | null } | null
    const s5 = R.step5_bulkRate as { allOk: boolean }
    const s6 = R.step6_bulkFav as { allOk: boolean }
    const s7 = R.step7_bulkMove as { relAllInTarget: boolean; filesInTarget: number; selectionCleared: boolean }
    const s10 = R.step10_delete as {
      fileGone: boolean
      rowKept: boolean
      trashed: boolean
      trashFileExists: boolean
      menuGone: boolean
      sidebarBelowRoot: boolean
      sidebarText: string | null
      trashViewShown: boolean
      trashTitle: string | null
      backToAll: boolean
    } | undefined
    const svc = R.trashService as
      | {
          trashOk: boolean
          originalGone: boolean
          trashFileExists: boolean
          countsShifted: boolean
          hiddenFromNormal: boolean
          visibleInTrash: boolean
          restoreOk: boolean
          emptyOk: boolean
        }
      | undefined
    const s11 = R.step11_blankClear as { selReady: boolean; cleared: boolean; selectedAfter: number; batchbarGone: boolean }
    const s12 = R.step12_detail as {
      ratingAfterStarClick: number
      starDomFollowsDb: boolean
      heartDbToggled: boolean
      heartDomToggled: boolean
    }
    const hd = R.hardDeleteCheck as { fileGone: boolean; rowGone: boolean; trashDirCreated: boolean } | undefined
    const h13 = R.h13_geom as {
      toast: { l: number; t: number; r: number; b: number; w: number; h: number }
      head: { l: number; t: number; r: number; b: number; w: number; h: number }
      batch: { l: number; t: number; r: number; b: number; w: number; h: number }
      batchBg: string
      text: string
      position: string
      toastCenterX: number
      headCenterX: number
      chipsShown: number
      chipsHidden: number
    } | null

    R.checks = {
      // ⓘ 导入下拉（IF-9）：真实点击后才算数。`opened`/`reopened`/`escClosed`/`outsideClosed`
      // 都是**有界轮询的返回值**，必须并进断言 —— 否则超时后菜单恰好还在/已不在，就会假绿。
      importMenuDropdown: im?.clicked === true && im?.opened === true && im?.reopened === true &&
        (im?.items ?? []).join('|') === '导入文件|导入文件夹' &&
        im?.escClosed === true && im?.outsideClosed === true,
      singleClick: s1?.length === 1,
      ctrlClickAdds: s2?.length === 2,
      ctrlBandAdds: s3?.count >= 5,
      bulkRate: !!s5?.allOk,
      bulkFav: !!s6?.allOk,
      bulkMove: !!s7?.relAllInTarget && s7?.filesInTarget >= 5 && !!s7?.selectionCleared,
      // 未点亮的星必须是「空心描边」（fill:none + stroke:currentColor），不能是隐形的
      offStarOutlined:
        s4p?.fill === 'none' && s4p?.stroke === 'currentColor' &&
        s8p?.fill === 'none' && s8p?.stroke === 'currentColor',
      // 且关态颜色与详情页星星一致（详情面板未开时至少要求两处悬浮 UI 彼此一致）
      offStarColorMatchesDetail:
        !!s4p && !!s8p && s4p.color === s8p.color &&
        (s8p.detailOffColor == null || s8p.color === s8p.detailOffColor),
      // 删除 = 移入回收站：原位置文件没了、索引行保留且进 .trash、菜单收起；
      // 侧栏「回收站」紧贴「所有素材」下面，点进去能看到刚删的素材并能回「所有素材」
      moveToTrash:
        !!s10?.trashed &&
        s10?.fileGone === true &&
        s10?.rowKept === true &&
        s10?.trashFileExists === true &&
        s10?.menuGone === true &&
        s10?.sidebarBelowRoot === true &&
        s10?.trashViewShown === true &&
        s10?.trashTitle === '回收站' &&
        s10?.backToAll === true,
      // 服务层回收站链路：移入（原文件消失/进 .trash）→ 计数与列表分流 → 还原回原路径 → 清空彻底删除
      recycleBinService:
        svc?.trashOk === true &&
        svc?.originalGone === true &&
        svc?.trashFileExists === true &&
        svc?.countsShifted === true &&
        svc?.hiddenFromNormal === true &&
        svc?.visibleInTrash === true &&
        svc?.restoreOk === true &&
        svc?.emptyOk === true,
      // `selReady`/`cleared` 是两次有界轮询的结果（防假绿闸门，G11）：超时 → 这条明确红，
      // 红因能区分「没先选中（前提不成立）」还是「点空白没清空」
      blankClears: s11?.selReady === true && s11?.cleared === true &&
        s11?.selectedAfter === 0 && !!s11?.batchbarGone,
      // 详情页评分：DB 值 + DOM 点亮星数都要对
      detailStar: s12?.ratingAfterStarClick === 3 && !!s12?.starDomFollowsDb,
      // 详情页心心：DB 与 DOM 都必须翻转（只测 DB 会漏掉「没反应」这类 UI 层 bug）
      detailHeart: !!s12?.heartDbToggled && !!s12?.heartDomToggled,
      // 服务层直调同样不留孤儿行、不留回收站
      serviceHardDelete: hd?.rowGone === true && hd?.fileGone === true && hd.trashDirCreated === false,

      // ==================== ⑬ 轻提示条浮在工具栏标题行中段 ====================
      // 先证明「这一刻提示条真的在场」，否则后面几条几何断言在元素缺失时全都恒真/恒假
      noticeTextIsBulkFav: h13?.text != null && /^已(取消)?喜欢 1 项$/.test(h13.text),
      // ① 与批量条矩形完全不相交，且整体在它上方（改回 fixed 吊底部 → 这两条一起红）
      noticeAboveBatchbar: (h13?.toast?.b ?? 0) > 0 && (h13?.toast?.b ?? 0) < (h13?.batch?.t ?? -1),
      noticeBatchbarNoOverlap:
        !!h13?.toast && !!h13?.batch &&
        !(
          h13.toast.l < h13.batch.r &&
          h13.batch.l < h13.toast.r &&
          h13.toast.t < h13.batch.b &&
          h13.batch.t < h13.toast.b
        ),
      // ② 落点在工具栏标题行内（上下各留 6px 容差：提示条比行本身高一点是正常的）
      // 批量条的底色必须是半透明（color-mix 算出来的 alpha 0.78），否则等于没改
      batchbarTranslucent: /0\.78/.test(h13?.batchBg ?? ''),
      noticeSitsInToolbarRow:
        h13?.position === 'absolute' &&
        h13.toast.t >= h13.head.t - 6 &&
        h13.toast.b <= h13.head.b + 6,
      // ③ 水平中心与标题行中心对齐（按窗口居中会差 20px —— 画廊被左右两栏挤偏了）
      noticeCenteredOnToolbarHead: Math.abs((h13?.toastCenterX ?? 0) - (h13?.headCenterX ?? -1)) <= 2,
      // ④ 真悬浮：临时隐藏后下方筛选芯片行位置分毫不动
      noticeNotInFlow: (h13?.chipsShown ?? 0) > 0 && h13?.chipsShown === h13?.chipsHidden
    }
    R.ok = Object.values(R.checks as Record<string, boolean>).every(Boolean)
  } catch (e) {
    R.ok = false
    R.error = String((e as Error).stack ?? e)
  } finally {
    R.jsErrors = jsErrors
    if (jsErrors.length) R.rendererLogs = rendererLogs.filter((l) => /error|Error|warn|Warn/.test(l)).slice(-8)
    // ⚠️ 删目录前先停 chokidar：它还持有库目录句柄，Windows 上会让 rmSync 抛 ENOTEMPTY/EPERM，
    // 于是外层的 rmSync(dir) 必然也失败、临时库永远留在临时目录里。
    // 这是 `library:close` 早就写死的纪律，`smoke-folder.ts` 也已对齐，这里补齐。
    // `forgetLibrary` 只清 `config.json` 的最近库记录（不再物理删库），删目录由外层 rmSync(dir) 负责。
    unwatchLibrary()
    try {
      if (libPath) forgetLibrary(libPath)
    } catch (e) {
      R.cleanupError = String(e)
    }
    closeCurrent()
    // 临时目录清理失败只记录、不抛 —— 这一段夹在「结果 JSON」与 `app.exit(0)` 之间，
    // 一旦抛出就把整轮结论一起吞掉（表现为「无结论地挂死」，只能靠外部超时杀；QA 本轮就被这个卡住）。
    try {
      if (dir) rmSync(dir, { recursive: true, force: true })
    } catch (e) {
      R.cleanupError = `${R.cleanupError ? `${R.cleanupError}；` : ''}临时目录清理失败：${String((e as Error).message ?? e)}`
    }
    console.log('[SMOKE-M4] ' + JSON.stringify(R))
    app.exit(0)
  }
}
