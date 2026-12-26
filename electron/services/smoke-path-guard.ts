// 路径安全闸冒烟（--smoke-path-guard）
//
// 守的是什么（安全审计 F-03）：库内 `rel_path` / `folders.path` 来自可被拷贝、可被构造的
// SQLite，单看字符可能「仍在库内」，实际却指向库根下的保留目录或库外：
//   ① 库内别名 `x/../.stash` / `x/../.thumbs` —— 归一化后落回索引/缓存目录；
//   ② 库内符号链接 / junction —— 按字符在库内，真读写发生在库外；
//   ③ 原 `row.path.startsWith('.')` 只看原始字符串，`.thumbs` 换个写法就能绕过保护。
// 本套固化的不变量：
//   - `resolveInLib` 默认拒绝首段为 `.` 的归一化路径与任何已存在的链接段；
//   - 仅 `{allowTrash:true}` 放行 `<库>/.trash/<单段>`（回收站自身操作）；
//   - 服务层（deleteAssets / writeText / deleteFolder）拿被构造的路径确实会拒绝，
//     且不碰 `.stash` / `.thumbs` / 库外文件；正常回收站「移入→还原」链路不受影响。
//
// 注入验证（改坏后本套应变红）：
//   - 去掉 `resolveInLib` 的 `first.startsWith('.')` 分支 → lexicalRejectAlias /
//     deleteRejectsStashAlias / writeTextRejectsThumbsAlias / folderProtected 红；
//   - 去掉 `assertNoLinkInLib` → junctionRejected 红；
//   - 把 `allowTrash` 的「仅单段」条件去掉 → lexicalAllowTrashShape 红；
//   - 去掉 deleteAssets / restoreAssets 的 `allowTrash` → trashRoundTrip 红。
import { app, BrowserWindow } from 'electron'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { unwatchLibrary } from './watcher'
import { closeCurrent, createLibrary, deleteFolder, forgetLibrary, requireCurrent } from './library'
import { importFiles } from './importer'
import { deleteAssets, restoreAssets, trashAssets } from './assets'
import { writeText } from './preview'
import { hasHiddenTopSegment, resolveInLib } from './paths'

export async function runSmokePathGuard(_win: BrowserWindow): Promise<void> {
  const R: Record<string, unknown> = {}
  const checks: Record<string, boolean> = {}
  const detail: Record<string, unknown> = {}
  let dir: string | null = null
  let libPath = ''
  let assetId: number | null = null
  let origRel = ''
  let origType = ''
  let folderId: number | null = null
  let origFolderPath = ''

  const errOf = (fn: () => unknown): string => {
    try {
      fn()
      return ''
    } catch (e) {
      return String((e as Error)?.message ?? e)
    }
  }
  const errOfAsync = async (fn: () => Promise<unknown>): Promise<string> => {
    try {
      await fn()
      return ''
    } catch (e) {
      return String((e as Error)?.message ?? e)
    }
  }

  try {
    dir = mkdtempSync(join(tmpdir(), 'stash-smoke-path-guard-'))
    const libsDir = join(dir, 'libs')
    mkdirSync(libsDir)
    libPath = createLibrary({ name: 'guardlib', parentDir: libsDir }).path
    const { db } = requireCurrent()

    // ---------- 1) 纯路径判据（不依赖服务状态） ----------
    const rejectCases = [
      'a/../.stash',
      'a/../.thumbs/x',
      './.trash/f.png',
      'x/../.trash/f.png',
      'sub/../../outside',
      'C:/Windows/System32',
      '.thumbs',
      '.stash'
    ]
    const aliasResults: Record<string, string> = {}
    let lexicalRejectAlias = true
    for (const p of rejectCases) {
      const msg = errOf(() => resolveInLib(libPath, p))
      aliasResults[p] = msg || '(未拒绝)'
      if (!msg.includes('ERR_OUTSIDE_LIBRARY')) lexicalRejectAlias = false
    }
    const allowOk =
      resolveInLib(libPath, '.trash/f.png', { allowTrash: true }).toLowerCase() ===
      join(libPath, '.trash', 'f.png').toLowerCase()
    const allowBad = ['.trash', '.trash/a/b', '.trash/.hidden'].filter(
      (p) => !errOf(() => resolveInLib(libPath, p, { allowTrash: true })).includes('ERR_OUTSIDE_LIBRARY')
    )
    const lexicalAllowTrashShape = allowOk && allowBad.length === 0
    const normalAbs = resolveInLib(libPath, '未分类/note.txt')
    const hiddenHelper =
      hasHiddenTopSegment('x/../.thumbs') === true &&
      hasHiddenTopSegment('./.trash/a') === true &&
      hasHiddenTopSegment('未分类') === false &&
      hasHiddenTopSegment('a/.b/c') === false
    checks.lexicalRejectAlias = lexicalRejectAlias
    checks.lexicalAllowTrashShape = lexicalAllowTrashShape
    checks.normalPathAllowed = normalAbs.toLowerCase() === join(libPath, '未分类', 'note.txt').toLowerCase()
    checks.hiddenSegmentHelper = hiddenHelper
    detail.lexical = { rejectCases: aliasResults, allowOk, allowBad }

    // ---------- 2) 正常素材 + 回收站往返（allowTrash 不能误伤） ----------
    const srcDir = join(dir, 'src')
    mkdirSync(srcDir)
    const srcFile = join(srcDir, 'note.txt')
    writeFileSync(srcFile, 'path-guard smoke fixture')
    const imported = await new Promise<{ added: number; failed: unknown[] }>((resolve) =>
      importFiles({ paths: [srcFile], folderId: null, mode: 'copy', onDone: (x) => resolve(x) })
    )
    const row = db.prepare('SELECT id, rel_path, type FROM assets ORDER BY id LIMIT 1').get() as
      | { id: number; rel_path: string; type: string }
      | undefined
    if (!row) throw new Error('fixture import produced no asset row')
    assetId = row.id
    origRel = row.rel_path
    origType = row.type

    const tr = trashAssets([assetId])
    const trashedRel = (
      db.prepare('SELECT rel_path FROM assets WHERE id=?').get(assetId) as { rel_path: string }
    ).rel_path
    const trashFileExists = existsSync(join(libPath, ...trashedRel.split('/')))
    const rs = restoreAssets([assetId])
    const restoredRel = (
      db.prepare('SELECT rel_path FROM assets WHERE id=?').get(assetId) as { rel_path: string }
    ).rel_path
    const restoredFileExists = existsSync(join(libPath, ...origRel.split('/')))
    checks.trashRoundTrip =
      imported.added === 1 &&
      tr.trashed === 1 &&
      tr.failed.length === 0 &&
      trashedRel.startsWith('.trash/') &&
      trashFileExists &&
      rs.restored === 1 &&
      rs.failed.length === 0 &&
      restoredRel === origRel &&
      restoredFileExists
    detail.trashRoundTrip = { trashedRel, trashFileExists, restoredRel, restoredFileExists, tr, rs }

    // ---------- 3) 服务层：deleteAssets 拒绝写穿 .stash 的别名 ----------
    db.prepare('UPDATE assets SET rel_path=? WHERE id=?').run('x/../.stash', assetId)
    const del = deleteAssets([assetId])
    const rowStillAfterDel = (db.prepare('SELECT count(*) AS c FROM assets WHERE id=?').get(assetId) as { c: number }).c === 1
    const stashExists = existsSync(join(libPath, '.stash'))
    db.prepare('UPDATE assets SET rel_path=? WHERE id=?').run(origRel, assetId)
    checks.deleteRejectsStashAlias =
      del.deleted === 0 &&
      del.failed.length === 1 &&
      String(del.failed[0]?.error ?? '').includes('ERR_OUTSIDE_LIBRARY') &&
      rowStillAfterDel &&
      stashExists
    detail.deleteRejectsStashAlias = { del, rowStillAfterDel, stashExists }

    // ---------- 4) 服务层：writeText 拒绝写穿 .thumbs 的别名 ----------
    const thumbsBefore = existsSync(join(libPath, '.thumbs'))
    db.prepare("UPDATE assets SET rel_path=?, type='text' WHERE id=?").run('x/../.thumbs/leak', assetId)
    const wErr = await errOfAsync(() => writeText(assetId as number, 'PWNED-BY-ALIAS'))
    const leakAbsent = !existsSync(join(libPath, '.thumbs', 'leak'))
    db.prepare('UPDATE assets SET rel_path=?, type=? WHERE id=?').run(origRel, origType, assetId)
    checks.writeTextRejectsThumbsAlias =
      wErr.includes('ERR_OUTSIDE_LIBRARY') && thumbsBefore && leakAbsent
    detail.writeTextRejectsThumbsAlias = { error: wErr || '(未拒绝)', leakAbsent }

    // ---------- 5) 服务层：库内 junction 指向库外 → 删除必须拒绝且库外文件不受损 ----------
    const outsideDir = join(dir, 'outside')
    mkdirSync(outsideDir)
    const outsideSecret = join(outsideDir, 'secret.txt')
    writeFileSync(outsideSecret, 'OUTSIDE-MUST-SURVIVE')
    let junctionErr = ''
    try {
      symlinkSync(outsideDir, join(libPath, 'linked'), 'junction')
      junctionErr = errOf(() => resolveInLib(libPath, 'linked/secret.txt'))
      db.prepare('UPDATE assets SET rel_path=? WHERE id=?').run('linked/secret.txt', assetId)
      const delJ = deleteAssets([assetId])
      const rowStill = (db.prepare('SELECT count(*) AS c FROM assets WHERE id=?').get(assetId) as { c: number }).c === 1
      db.prepare('UPDATE assets SET rel_path=? WHERE id=?').run(origRel, assetId)
      checks.junctionRejected =
        junctionErr.includes('ERR_OUTSIDE_LIBRARY') &&
        delJ.deleted === 0 &&
        delJ.failed.length === 1 &&
        String(delJ.failed[0]?.error ?? '').includes('ERR_OUTSIDE_LIBRARY') &&
        rowStill &&
        existsSync(outsideSecret)
      detail.junctionRejected = { error: junctionErr, delJ, rowStill, outsideSurvives: existsSync(outsideSecret) }
    } catch (e) {
      // 无法创建 junction（受限环境）→ 明确记红，不假装通过
      checks.junctionRejected = false
      detail.junctionRejected = { setupError: String((e as Error)?.message ?? e) }
    }

    // ---------- 6) 服务层：deleteFolder 的隐藏目录保护按归一化首段判断 ----------
    const folder = db.prepare("SELECT id, path FROM folders WHERE path <> '' ORDER BY id LIMIT 1").get() as
      | { id: number; path: string }
      | undefined
    if (!folder) throw new Error('fixture has no folder row')
    folderId = folder.id
    origFolderPath = folder.path
    db.prepare('UPDATE folders SET path=? WHERE id=?').run('x/../.thumbs', folderId)
    const fErr = await errOfAsync(() => deleteFolder(folderId as number))
    const thumbsIntact = existsSync(join(libPath, '.thumbs'))
    const folderStill = (db.prepare('SELECT count(*) AS c FROM folders WHERE id=?').get(folderId) as { c: number }).c === 1
    db.prepare('UPDATE folders SET path=? WHERE id=?').run(origFolderPath, folderId)
    checks.folderProtected =
      fErr.includes('ERR_PROTECTED_FOLDER') && thumbsIntact && folderStill
    detail.folderProtected = { error: fErr || '(未拒绝)', thumbsIntact, folderStill }

    R.checks = checks
    R.ok = Object.values(checks).every(Boolean)
  } catch (e) {
    R.ok = false
    R.error = String((e as Error)?.stack ?? e)
  } finally {
    R.checks = checks
    R.detail = detail
    unwatchLibrary()
    try {
      if (folderId != null) {
        requireCurrent().db.prepare('UPDATE folders SET path=? WHERE id=?').run(origFolderPath, folderId)
      }
      if (assetId != null) {
        requireCurrent().db.prepare('UPDATE assets SET rel_path=? WHERE id=?').run(origRel, assetId)
      }
    } catch {
      /* 库已关或测试中途建库失败 → 清理阶段不掩盖原结果 */
    }
    try {
      if (libPath) forgetLibrary(libPath)
    } catch (e) {
      R.cleanupError = String(e)
    }
    closeCurrent()
    try {
      if (dir) rmSync(dir, { recursive: true, force: true })
    } catch (e) {
      R.cleanupError = `${R.cleanupError ? `${R.cleanupError}；` : ''}临时目录清理失败：${String((e as Error)?.message ?? e)}`
    }
    console.log('[SMOKE-PATH-GUARD] ' + JSON.stringify(R))
    app.exit(0)
  }
}
