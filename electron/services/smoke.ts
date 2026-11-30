// M1 冒烟测试：electron . --smoke-m1
// 验收：建库 → 导入 1 万文件（计时）→ 全库查重二次导入全跳过 → SQL 可查
//   第 8 段：跨库中止（导入在飞 / 排队中切库，不许把文件或索引写到别的库）
import { app } from 'electron'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { DatabaseSync } from 'node:sqlite'
import { createLibrary, mkdirRel, closeCurrent, openLibrary, getDatabase } from './library'
import { importFiles } from './importer'
import { listAssets } from './assets'

const N = 10000

/** 单个标量查询（断言用，别在业务代码里照抄） */
function scalar(db: DatabaseSync, sql: string): number {
  return (db.prepare(sql).get() as { c: number }).c
}

/**
 * 递归数库目录里的真实素材文件数（跳过 `.stash*` 与 `.thumbs`）。
 *
 * 为什么需要它：跨库中止的验收标准不是「报错了对不对」，而是
 * **磁盘上多出来的文件有没有索引行** —— 孤儿文件正是这个 bug 的最终伤害形态。
 */
function countLibraryFiles(root: string): number {
  let n = 0
  const stack = [root]
  while (stack.length) {
    const cur = stack.pop() as string
    for (const d of readdirSync(cur, { withFileTypes: true })) {
      if (d.name.startsWith('.stash') || d.name === '.thumbs') continue
      const p = join(cur, d.name)
      if (d.isDirectory()) stack.push(p)
      else if (d.isFile()) n++
    }
  }
  return n
}

export async function runSmoke(): Promise<void> {
  const result: Record<string, unknown> = {}
  let dir: string | null = null
  try {
    dir = mkdtempSync(join(tmpdir(), 'stash-smoke-'))

    // 1. 建库
    const lib = createLibrary({ name: 'smoke-lib', parentDir: dir })
    result.library = lib

    // 2. 目标文件夹（真实目录 + 索引）
    const folder = mkdirRel('照片/批次A')
    result.folder = folder.path

    // 3. 生成 1 万个测试文件
    const srcDir = join(dir, 'src')
    mkdirSync(srcDir)
    const paths: string[] = []
    for (let i = 0; i < N; i++) {
      const p = join(srcDir, `file_${String(i).padStart(5, '0')}.txt`)
      writeFileSync(p, `stash smoke test payload ${i} ${'x'.repeat(200)}`)
      paths.push(p)
    }
    result.generated = paths.length

    // 4. 导入（复制模式）+ 计时
    const t0 = Date.now()
    const first = await new Promise<{ added: number; skipped: number }>((resolve) => {
      importFiles({
        paths, folderId: folder.id, mode: 'copy',
        onDone: (r) => resolve(r)
      })
    })
    result.importMs = Date.now() - t0
    result.firstImport = first

    // 5. SQL 可查
    const list = listAssets({ folderId: folder.id, limit: 5 })
    result.queryTotal = list.total

    // 6. 查重：重复导入应全跳过
    const t1 = Date.now()
    const second = await new Promise<{ added: number; skipped: number }>((resolve) => {
      importFiles({
        paths, folderId: folder.id, mode: 'copy',
        onDone: (r) => resolve(r)
      })
    })
    result.dedupMs = Date.now() - t1
    result.secondImport = second

    // 7. 重新打开库（可迁移验证的前半段）
    closeCurrent()
    openLibrary(lib.path)
    result.reopenTotal = listAssets({ type: 'text', limit: 1 }).total

    // ── 8. 跨库中止（P1 回归）──────────────────────────────────────────────
    // 场景：导入 #1 在飞（A 库）→ 用户切到 B 库 → #2 还在排队、切库之后才开跑（陈旧句柄）。
    // 期望：两次都中止并报 ERR_LIBRARY_CHANGED；B 库**零写入**（不许出现「未分类」）；
    //       A 库磁盘文件数 == 索引行数（中止前提交的前缀一致，不许留孤儿拷贝）。
    // 判别力：把 importer 的入口/让位点守卫删掉 → bFolders / bAssets / aRows===aDisk 三条全红。
    const libB = createLibrary({ name: 'smoke-lib-b', parentDir: dir })
    openLibrary(lib.path) // 回到 A 库（createLibrary 会把 current 换成 B）
    result.libB = libB.path

    const srcDir2 = join(dir, 'src2')
    mkdirSync(srcDir2)
    const batchB: string[] = []
    for (let i = 0; i < 1500; i++) {
      const p = join(srcDir2, `cross_${String(i).padStart(5, '0')}.txt`)
      writeFileSync(p, `cross-library payload ${i} ${'y'.repeat(200)}`)
      batchB.push(p)
    }
    const batchC: string[] = []
    for (let i = 0; i < 50; i++) {
      const p = join(srcDir2, `queued_${String(i).padStart(3, '0')}.txt`)
      writeFileSync(p, `queued payload ${i} ${'z'.repeat(200)}`)
      batchC.push(p)
    }

    type Done = { importId: number; added: number; skipped: number; renamed: number; failed: { path: string; error: string }[] }
    // 用对象槽而不是裸 let：赋值发生在回调里，TS 的控制流分析看不到，let 会被窄化成 null
    const doneSlot: { one: Done | null; two: Done | null } = { one: null, two: null }
    let progress1 = 0

    const p1 = new Promise<void>((res) => {
      importFiles({
        paths: batchB,
        folderId: null, // 落点 = 「未分类」：这条路径会走 mkdirRel（requireCurrent），是污染的主入口
        mode: 'copy',
        onProgress: (p) => {
          progress1 = p.done
        },
        onDone: (r) => {
          doneSlot.one = r as unknown as Done
          res()
        }
      })
    })
    const p2 = new Promise<void>((res) => {
      importFiles({
        paths: batchC,
        folderId: null,
        mode: 'copy',
        onDone: (r) => {
          doneSlot.two = r as unknown as Done
          res()
        }
      })
    })

    // 等 #1 真的开跑（首个 progress）再切库 —— 固定 sleep 是在赌机器速度（纪律 1）。
    // 超时上限给足 5s；返回值并入断言，不然「没等到就切库」会让本段退化成空转。
    for (let i = 0; i < 250 && progress1 === 0; i++) {
      await new Promise((r) => setTimeout(r, 20))
    }
    const startedBeforeSwitch = progress1 > 0
    result.crossStartedBeforeSwitch = startedBeforeSwitch

    openLibrary(libB.path) // ← 用户切库（#1 在飞、#2 排队）

    await Promise.all([p1, p2])

    const firstErr = doneSlot.one?.failed?.[0]?.error ?? ''
    const secondErr = doneSlot.two?.failed?.[0]?.error ?? ''
    result.crossFirstError = firstErr
    result.crossSecondError = secondErr
    result.crossFirstAdded = doneSlot.one?.added ?? -1
    result.crossSecondAdded = doneSlot.two?.added ?? -1

    // B 库此刻是 current：直接查它有没有被写脏
    const bDb = getDatabase()
    const bFolders = scalar(bDb, 'SELECT count(*) c FROM folders')
    const bAssets = scalar(bDb, 'SELECT count(*) c FROM assets')
    result.crossBFolders = bFolders
    result.crossBAssets = bAssets

    // 回到 A 库：核对「磁盘文件 = 索引行」（孤儿检查）
    closeCurrent()
    openLibrary(lib.path)
    const aDb = getDatabase()
    const aRows = scalar(aDb, 'SELECT count(*) c FROM assets')
    const aDisk = countLibraryFiles(lib.path)
    result.crossARows = aRows
    result.crossADiskFiles = aDisk

    result.ok =
      first.added === N &&
      list.total === N &&
      second.skipped === N &&
      second.added === 0 &&
      result.reopenTotal === N &&
      startedBeforeSwitch &&
      firstErr === 'ERR_LIBRARY_CHANGED' &&
      secondErr === 'ERR_LIBRARY_CHANGED' &&
      doneSlot.two?.added === 0 &&
      /*
       * 结果里的 `added` 必须等于库里真实新增的行数 —— 盯的是「中止时上报 0 个」那个坑：
       * 改前顶层 catch 把计数硬写成 0，用户会整批重导，生成一堆 `名字 (1).ext` 重复素材。
       */
      doneSlot.one?.added === aRows - N &&
      bFolders === 0 &&
      bAssets === 0 &&
      aRows === aDisk &&
      aRows >= N

    console.log('[SMOKE-M1] ' + JSON.stringify(result, null, 2))
  } catch (e) {
    result.ok = false
    result.error = String(e)
    console.log('[SMOKE-M1] ' + JSON.stringify(result, null, 2))
  } finally {
    closeCurrent()
    if (dir) rmSync(dir, { recursive: true, force: true })
    app.exit(0)
  }
}
