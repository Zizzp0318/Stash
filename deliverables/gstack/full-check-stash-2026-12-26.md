# Stash 素材库 v0.3.1 全检报告（代码审查 + 安全审计 + QA 测试）

**日期**：2026-12-26
**场景**：全检 / 发布前检查（代码审查 + 安全审计 + QA 自动化测试）
**参与成员**：产品评审员（代码审查） + 安全官（OWASP Top 10 + STRIDE） + QA 与发布负责人（自动化冒烟实跑 + 性能实测）
**审查对象**：`D:/Agent项目/WorkBuddy/Stash` v0.3.1（含未提交的结构比对 diff：`SimilarCompare.vue` 新增 975 行、`smoke-similar-compare.ts` 新增 245 行、`SimilarModal.vue`、`stores/similar.ts`、`electron/main.ts`、`preview.ts`、`scripts/release.mjs`）

---

## 📌 TL;DR（执行摘要，3-5 行）
- **整体结论：🟡 条件通过（Conditional Go）** —— 无致命缺陷（0 🔴）、无数据丢失/崩溃；构建与类型检查全绿，功能面全绿。
- **阻塞/优先项：4 条 🟠 高危 + 3 个红灯冒烟**：sharp 依赖 librsvg 高危公告、结构比对扫描同步阻塞主进程（1 万张实测 4.9–12.0s 全程无响应）、生产 CSP `unsafe-inline` + 81 个 IPC 无调用方校验、`resolveInLib` 库内路径别名可写穿 `.stash/.thumbs`。
- **自动化测试**：`tsc --noEmit` 0 错，`electron-vite build` 0 警告；22 个 `--smoke-*` 入口全部实跑，**19 绿 / 3 红**，1244 条断言 **1241 通过 / 3 失败（99.76%）**。本次新增的 `--smoke-similar-compare` **12/12 全绿**。
- **本次 diff 可以合入，但建议先做「15 分钟级」修复**：`similar.ts:499` 去掉每锚点冗余 `Set+filter+sort`、`GalleryGrid.vue:2326` 的 `<Transition name="raise">` 改 `toTop`、`smoke-vscroll.ts:1385` 断言改数据态、升 `sharp ≥0.35.5` + `markdown-it ≥15.0.3`、`release.mjs:257` 凭据移出 argv 并轮换 token。

---

## 🎯 核心结论卡片

| 项目 | 内容 |
|------|------|
| Go / No-Go | 🟡 条件 Go（带已知问题可发布；4 条 🟠 建议下一版/合并前修） |
| 严重度分布 | 🔴 0 / 🟠 4 / 🟡 11 / 🟢 14 |
| 静态检查 | `typecheck` ✅ 0 错 · `build` ✅ 0 警告 |
| 自动化冒烟 | 22 入口 · 19 ✅ / 3 ❌ · 断言 1241/1244（99.76%） |
| 关键行动项 | 8 条（P0 四项 + P1 四项） |
| 建议负责人 | 工程负责人（安全升级 + 路径校验 + 性能让位） / QA（断言口径 + 入口统一） |

---

## 1. 各成员核心结论

### 🔍 产品评审员（代码审查）
- **核心判断**：整体质量中上偏优，**本次 diff 逻辑与不变量自洽、可以放行**。`SimilarCompare` 只标记不碰文件、「忽略」不写 `similar.results`、单一删除出口守得死；preload 47 个 invoke 通道与 main 的 handler 1:1 对应；产品代码零 `any`、零非空断言；`v-html` 仅常量 SVG 与已转义文本（`markdown-it html:false`）；`typecheck` 通过。
- **关键问题**：① `similar.ts:433-451 / :499` 结构比对每个锚点都构造全库候选并 `Set+filter+sort`，复杂度 O(n²·log n)，且整段同步跑在主进程无让位/无取消；② `similar.ts:148-155` `clearIgnored()` 清空全部忽略签名与按钮「已忽略 N」的作用域不一致；③ `trashAssets/restoreAssets` 失败缺补偿（文件已移但 DB 写失败会磁盘与索引分叉）；④ `compareOpen` 不随弹窗关闭复位、`health.scanMissing` 全表同步 `statSync`。
- **建议**：先修 `similar.ts:499` 冗余（预计最坏档耗时砍半以上），再给聚类循环加让位；其余 🟢 项合并成一次随手清理。

### 🛡️ 安全官（OWASP Top 10 + STRIDE 审计）
- **核心判断**：**安全态势良好、可放行**；全仓与 git 历史无硬编码凭据，Electron 主链路（`contextIsolation:true`、`nodeIntegration:false`、`will-navigate` 解析后精确比对、`setWindowOpenHandler` 全拒、`shell.openExternal` 白名单、SQL 全参数化、协议 hash 单一闸门）逐项读过均达标。风险集中在「本地恶意素材 / 被构造的库 / 渲染层一旦被注入」三条链路。
- **关键问题**：① 🟠 `sharp@0.35.4` 命中 librsvg 高危公告（`npm audit --omit=dev` high，修复版 ≥0.35.5），且对任意图片/ SVG 素材自动在主进程解析；② 🟠 生产 CSP 含 `script-src 'unsafe-inline'` 与 `connect-src ws: http://localhost:*`，且 81 个 IPC handler 无 `senderFrame` 校验；③ 🟠 `resolveInLib` 只挡逃出库根、不挡库内别名（Node 实测 `x/../.stash`、`x/../.thumbs` 合法通过），可写穿/删索引；④ 🟡 `release.mjs:257` 把 `GITHUB_TOKEN` 拼进 `git push` URL → argv 与失败日志可见，需改 `GIT_ASKPASS` 并轮换 token；另有 `markdown-it 15.0.2` ReDoS、`sandbox:false`、CN N 组件下载链（重定向不限协议/域名、校验可被 env 关闭）、冒烟代码进发行包等。
- **建议**：先做 P0 三条（升 sharp、release 凭据、resolveInLib 别名），再收 CSP + IPC 校验 + 开沙箱。

### ✅ QA 与发布负责人（QA 测试）
- **核心判断**：**条件 Go**。`tsc` 0 错、`build` 成功；22 套冒烟全部真跑（真实 Electron + 真实 SQLite + 临时库），19 绿 / 3 红、断言 99.76%；建库/导入/浏览/搜索/标签/预览/压缩/回收站/相似/结构比对/大图对比/监听/设置核心流程全绿；所有套件 `jsErrors:[]`。
- **关键问题**：① 🟠（QA-004）struct 扫描 1 万张实测 4.88s / 最坏 11.99s，期间并发 ping 最长 RTT ≈ 全时长（4.8s / 11.9s），窗口整段无响应（hash 对照 703ms）；② 🟡（QA-001）`GalleryGrid.vue:2326` `<Transition name="raise">` 误套 BatchBar 动画，回顶浮标与批量条瞬时重叠（gap 12→0，160ms）、`.toTop-*` 成死代码，`--smoke-edit` 129/130；③ 🟡（QA-003）`--smoke-boot` E 段 rAF 降频时判据永不满足，靠 30s 硬闸兜底，窗口被遮挡/后台时骨架可能滞留；④ 🟡（QA-002）`--smoke-vscroll` QA-17B2 用 DOM `.selected` 断言选中集，违反自家 §10.3 铁律 4（产品数据态单调，属测试缺陷，但会遮蔽真回归）；⑤ 其余：CNN 冒烟因未安装组件实质跳过、无 `npm test` 入口、文档口径 16 vs 22、`%TEMP%` 残留 29 个 `stash-smoke-*`。
- **建议**：合并前必修 QA-002（改断言）与 QA-001（改 Transition 名）；性能项给进度/范围提示或按定位修。

---

## 2. 综合审查发现（去重合并后按严重度排序）

| # | 严重度 | 类别 | 位置 | 问题描述 | 建议 | 来源成员 |
|---|--------|------|------|----------|------|----------|
| 1 | 🟠 高 | 安全/供应链 | `package.json:29`；`thumbs.ts:43,47,58`；`preview.ts:434` | `sharp@0.35.4` 命中 librsvg 高危公告（`npm audit --omit=dev` high，CVE-2026-96889），且对任意图片/SVG 素材**自动**在主进程原生解析（libvips 按内容识别，改名 `.png` 也进） | 升 `sharp ≥0.35.5`；给图片解码加像素/输出上限与超时；短期可拒 SVG 自动缩略图。修后 `npm audit --omit=dev` 复验 0 high | 安全官 |
| 2 | 🟠 高 | 性能/卡死 | `similar.ts:433-451,499`；`main.ts:954-972` | 结构比对候选集=全库 + 每个锚点 `new Set→filter→sort`，O(n²·log n)；`scan()` 全同步跑在主进程，无让位/无取消。实测 1 万张 4.88s（最坏 11.99s），并发 ping 最长 RTT ≈ 全程（hash 对照 703ms）；5000 张 1.52–2.68s | ① struct 模式删掉 `Set/filter/sort` 直接遍历 `allIdx`（hash 模式换 `Uint8Array` 标记）；② 聚类外层分批让位并复核库未切换；③ 可选 4×4 均值做粗索引；④ 修后 QA 复测 1 万档对比 | 产品评审员 + QA（QA-004） |
| 3 | 🟠 高 | 安全配置/注入放大器 | `src/index.html:39-40`；`preload.ts:10-262`；`main.ts:807-1236` | 生产 CSP 含 `script-src 'unsafe-inline'` 与 `connect-src ws: http://localhost:*`（scheme 放行任意 `wss:`）；81 个 IPC handler 无 `senderFrame` 同源校验，含任意路径导入/移动、任意 `parentDir` 建库、安装并执行 worker。当前无注入点（已查 v-html/markdown-it），属放大器 | 生产 CSP 收紧为 `script-src 'self'`、`connect-src 'self'`（首帧主题已由主进程 `?theme=` 下发，内联脚本可删；dev 单独一份）；`wrap()` 加 `senderFrame` 同源校验；`import:files/folder`、`library:create` 加路径白名单 | 安全官（F-02） |
| 4 | 🟠 高 | 路径校验/数据完整性 | `paths.ts:25-31`；`assets.ts:530`；`preview.ts:702`；`library.ts:844` | `resolveInLib` 只判「逃出库根」，`x/../.stash`、`x/../.thumbs`、`./.trash/x` 合法通过（Node 实测）；`library.ts:844` 隐藏目录保护只看原始 `startsWith('.')`；且不校验 symlink/junction → 被构造的库可删索引、把文本写进 SQLite、绕过保护递归删 `.thumbs` | `resolveInLib` 增加「规范化后首段以 `.` 开头一律拒绝」；`library.ts:844` 改判规范化首段；写路径前 `lstat` 拒 symlink / `realpath` 复核 | 安全官（F-03） |
| 5 | 🟡 中 | 安全/发布凭据 | `scripts/release.mjs:257,265-268` | `GITHUB_TOKEN` 拼进 `git push` URL → 子进程 argv 可见；失败打印 `e.message/e.stderr` 含完整命令行 → token 进终端/CI 日志（与脚本自身注释矛盾） | 改 `GIT_ASKPASS` 或 `http.extraHeader` 经 env 传凭据；输出做 token 脱敏；**随即轮换现有 token** | 安全官（F-04） |
| 6 | 🟡 中 | 安全/依赖 | `package.json`（markdown-it 15.0.2）；`PreviewText.vue:30` | markdown-it 15.0.2 命中 `npm audit` high（单条多行链接引用定义即可二次方耗时 ReDoS），应用对用户 `.md` 直接 `md.render` → 打开恶意 md 渲染进程长时间无响应 | 升 `markdown-it ≥15.0.3` | 安全官（A06/F-05） |
| 7 | 🟡 中 | 安全/组件加固 | `main.ts:561`；`similar-cnn.ts:37-42,81-89,131-139,189-211,565`；`update` 临时名 | ① `sandbox:false` 显式关闭 Chromium 沙箱（Electron 20+ 默认 true）；② CNN 组件下载跟随最多 6 次重定向且不限协议/域名（https→http 可降级）、`STASH_SIMILAR_WORKER_SHA256=''` 可关校验、解压交系统 tar/PowerShell 无条目级路径校验、worker 安装后每次 spawn 不复验哈希；③ `%TEMP%` 临时名可预测 | 开 `sandbox:true`（`--stash-smoke` 改走 `additionalArguments`）；重定向限 https+host 白名单、空 SHA 视为错误、解压后校验条目、spawn 前复验哈希；临时名改 `mkdtempSync` | 安全官（F-06/F-07/F-12） |
| 8 | 🟡 中 | 安全/发行包 | `main.ts:261,353-361,1355-1471`；`electron-builder.yml:20-38` | 18 套冒烟模块打进发行包且打包态无条件响应 `--smoke-*`；参数触发时把 userData 指向 `%TEMP%\stash-smoke-ud` 并 `rmSync(recursive,force)` 固定路径 | `app.isPackaged` 时要求额外 `--allow-smoke`；临时 userData 改 `mkdtempSync`；`rmSync` 前确认目标非 reparse point | 安全官（F-08） |
| 9 | 🟡 中 | 依赖/安全 | `package.json:25`（ffmpeg-static 6.1.1）；`heif2jpeg@0.1.6`；`preview.ts:397` | 第三方原生解析器版本偏旧（ffmpeg 6.1.1 为 2023 年构建），在主进程/子进程解析不可信媒体；ffmpeg 转码有 `-progress` 但无超时/输出上限 | 升级 ffmpeg-static（7.x 构建）；转码/探测放入独立子进程并设超时+内存上限；季度依赖复查 | 安全官（F-05） |
| 10 | 🟡 中 | 数据一致性/交互 | `stores/similar.ts:148-155`；`SimilarModal.vue:702-710` | 「已忽略 N」的 N 只数**当前结果集**内忽略组，点击却 `clearIgnored()` 清空**全部**忽略签名（跨库/跨范围/跨检测模式），toast 还说「已恢复 N 组」 | 只清当前 `groups` 内的 `groupKey`，或保留全清但改文案+确认；并补冒烟断言（`data-sm-clear-ignored` 等 3 条零覆盖分支） | 产品评审员（F3）+ QA（QA-005） |
| 11 | 🟡 中 | 渲染/交互缺陷 | `GalleryGrid.vue:2326`；`main.css:2025-2026` | `<Transition name="raise">` 包 `.to-top`，误套 BatchBar 的 `raise-*` 动画（`translate(-50%,10px)`）；`.toTop-*` 规则成死代码。动画期回顶浮标左移 19px 下移 12px，与批量条重叠 160ms（gap 12→0）；`--smoke-edit` 两次复跑均红 | 改 `name="toTop"`（或把规则限定到 `.batchbar.raise-*`） | QA（QA-001） |
| 12 | 🟡 中 | 测试/断言口径 | `smoke-vscroll.ts:1385`；`App.vue:150-162,180-196`（QA-003 关联） | `--smoke-vscroll` QA-17B2 用 DOM `.masonry-card.selected` 取选中集，违反 §10.3 铁律 4（虚拟窗口外节点已卸载）；产品数据态按 `autoScrollFrame` 代码单调不丢。红灯会遮蔽真回归 | `selIds` 改读数据态（`__vsDebug()` 或 `assets.selected`）；给该断言做注入验证 | QA（QA-002） |
| 13 | 🟡 中 | 产品健壮性/启动 | `App.vue:150-162,180-196,81`；`--smoke-boot` | `frameGapsOk()`/`waitMainResponsive()` 判据为绝对 `p95 ≤ 40ms`，对「rAF 降频不停」（~13fps，帧间隔 75ms）永不满足，「无帧豁免」不触发 → 窗口被遮挡/后台时骨架可滞留至 30s 硬闸（回前台 ~0.5s 自愈）；`--smoke-boot` 18/19 | 判据改相对基线：最近 1s 帧数 < N 视为无判断力直接放行；或降低绝对帧率门槛 | QA（QA-003） |
| 14 | 🟡 中 | 原子性/数据一致性 | `assets.ts:611-634,671-700` | `trashAssets`/`restoreAssets` 事务内逐项 `try/catch` 把「移动文件 + DB 写」包一起：文件移成功、`upd.run` 抛错时 catch 只记 failed 就 continue，事务仍 COMMIT → 磁盘与索引不一致（孤儿文件 + 素材变灰） | catch 内做补偿：已移动则尽力移回（trash↔src）；补偿失败时文案提示用「库体检」 | 产品评审员（F5） |
| 15 | 🟡 中 | 主进程阻塞 | `health.ts:111-143,163-210` | 库体检对全表逐行同步 `statSync`，无让位/无进度；大库/机械盘/网络盘连续冻结数秒至数十秒 | 改 `fs/promises.stat` 分批 + 每 200 行让位 + 回传 `{done,total}` 进度 | 产品评审员（F8） |
| 16 | 🟢 低 | 纵深防御 | `main.ts:243,1274`；`preview.ts:1128` | `stash:` 开启 `corsEnabled`，thumb/media 响应 `access-control-allow-origin: *`，配合连续整数 id 可让任意来源脚本枚举读整库字节。当前无外部来源，`--smoke-similar-compare` 验证热力图链路绿；属上一条 CSP/IPC 放大器的子项 | ACAO 收窄为精确 origin（打包态 `file://`、dev `localhost:PORT`），或改 `fetch+blob:` 中转单点放行 | 产品评审员（F6）+ 安全官（F-09） |
| 17 | 🟡 中→🟢 | 状态机 | `SimilarModal.vue:490-502,752-755,1353,758`；`stores/similar.ts:301-318` | `compareOpen` 不在弹窗关闭/`reset()` 时复位；仅「库路径变化 → `reset()`」时可暴露（实际可达性低）。一旦复现：再开弹窗选第一组即自动弹对比层，且 `onKey` 提前 return 导致 ←/→ 失效 | `watch(similar.open)` else 分支与 `watch(groups)` 里 `compareOpen=false`；`reset()` 清 `compareA/B` | 产品评审员（F9） |
| 18 | 🟢 低 | 渲染性能 | `stores/similar.ts:126-135`；`SimilarModal.vue:114,293,930-958` | `isIgnored(g)` 每次调用 `map→sort→join` 造字符串、无缓存，模板/computed 每组每次渲染调用 4–5 次；上千组连续操作掉帧 | modal 内 `computed ignoredIds: Set`，模板读它；或 WeakMap 缓存 `group→key` | 产品评审员（F4） |
| 19 | 🟢 低 | 算法边界 | `fingerprint.ts:215,447`；`SimilarCompare.vue:355,647` | ① `structFastCells` 块均值 `Math.round` 量化误差 ≤0.5 灰度，粗筛阈值与主判定同值时「刚好及格」的成对图可能被粗筛挡掉（漏检）；② 对比层用四舍五入后百分比是否 0 判「像素一致」，只差 1 个点也显示一致 | 粗筛阈值留余量（`> structThr+1`）或块均值存 `Float32Array` 不量化；判据换 `changed === 0` 另存 `changedCount` | 产品评审员（F7、F11） |
| 20 | 🟢 低 | 测试基础设施 | `package.json`；`开发文档.md §10.1/10.2` | 无 `npm test`、无集中 runner，22 个 `--smoke-*` 只能手敲（须先 `unset ELECTRON_RUN_AS_NODE` + 先 build）；文档口径 16 入口 vs README 12 套 vs 实际 22；§10.2 缺 4 行（similar/cnn/struct/compare）；冒烟收尾在 `%TEMP%` 残留（盘点 29 个 `stash-smoke-*`） | 加 `npm run smoke -- <flag>` 封装（自动 unset/env + 校验 build + JSON.ok 判绿）；同步文档 22 入口；收尾先 `unwatchLibrary()`+关 DB 再 `rmSync`，失败打印路径 | QA（QA-006/007） |
| 21 | 🟢 低 | 交互/可访问性/健壮性 nit | `SimilarCompare.vue:386-393,785`；`SimilarModal.vue:684-691,785`；`stores/similar.ts:118-124,425-427`；`smoke-similar-compare.ts:46-47,91-92`；`importer.ts:569-583`；`update` 无签名 | 合并项：① `keepA/keepB` 未校验 `aItem.id !== bItem.id`；② 对比层点遮罩连主弹窗一起关（丢未提交 `acts`）；③ `ignoreActive` 不自动跳下一组（与 submit 行为不一致）；④ `persistIgnored` 无上限无 TTL（触顶后静默失败）；⑤ store 导出可变 `ignoredKeys` 可绕过 `persistIgnored`；⑥ `onceLoaded` 无超时 + reload 竞态、失败时 CI 静默挂死；⑦ 导入 DB 写失败时磁盘留未索引文件；⑧ 安装包/便携包无代码签名；⑨ `ssimDiff` 未封顶 100、`similar.ts:201/325` 缺失查询只看 `g32 IS NULL`、`mkdtempSync` 在 try 外、4 个 icon-only 按钮缺 `aria-label`、`seed` 死变量、`tsconfig` 未开 `noUnusedLocals` | 逐条小修；无签名至少在 Release 正文附 SHA-256 | 产品评审员（F12-20）+ 安全官（F-10/F-11） |

> 说明：Finding 3/4/5/6 的原始分项由安全官给出（含 STRIDE 与 OWASP 完整表，见其报告）；向后映射见「成员产出索引」。产品评审员的 Finding 1/2 与 QA-004 为同一问题，已合并为 #2；Finding 3 与 QA-005 合并为 #10；Finding 6 与 F-09 合并为 #16。

---

## ✅ 行动清单（具体可执行）

| # | 行动 | 负责方 | 紧急度 | 对应发现 |
|---|------|--------|--------|----------|
| 1 | 升 `sharp ≥0.35.5`、`markdown-it ≥15.0.3`；重跑 `npm audit --omit=dev` 确认 0 high | 工程 | P0 | #1 #6 |
| 2 | `scripts/release.mjs:257` 凭据移出 argv（`GIT_ASKPASS`/`http.extraHeader`）+ 失败输出脱敏；**轮换现有 GitHub token** | 工程 | P0 | #5 |
| 3 | `paths.ts resolveInLib` 拒「规范化首段以 `.` 开头」+ `library.ts:844` 改判首段 + 写路径拒 symlink | 工程 | P0 | #4 |
| 4 | `similar.ts:499` 删每锚点 `Set/filter/sort`，struct 直接遍历 `allIdx`；聚类循环加 `setImmediate` 让位；QA 复测 1 万档出前后对比 | 工程 + QA | P0 | #2 |
| 5 | 生产 CSP 收紧（去 `unsafe-inline` / `ws:`，dev 单独一份）+ `wrap()` 加 `senderFrame` 校验 + 危险 IPC 路径白名单 | 工程 | P1 | #3 #16 |
| 6 | `GalleryGrid.vue:2326` Transition 名改 `toTop`（修 QA-001）；`smoke-vscroll.ts:1385` 断言改数据态（修 QA-002）；`App.vue` 帧判据改相对基线（修 QA-003） | 前端 + QA | P1 | #11 #12 #13 |
| 7 | `clearAllIgnored` 作用域对齐 + 补 3 条冒烟（clear-ignored、已忽略对比只读、pending 排除）；`trash/restore` 失败补偿；`compareOpen` 复位 | 工程 | P1 | #10 #14 #17 |
| 8 | 加 `npm run smoke -- <flag>` 入口与 `unset ELECTRON_RUN_AS_NODE` 自动处理；文档 §10 口径对齐 22 入口；冒烟收尾清 `%TEMP%` | QA/工程 | P2 | #20 |

---

## ⚠️ 待完善 / 已知局限

- **未执行/受限项**：AI 相似检测（CNN）冒烟 `worker.installed:false → skipped:true`，仅验证安装引导 UI 与无 JS 错误，向量/余弦/安装流程未实跑；更新检查联网未触发；`package:win`/`package:win:portable`/`release` 打包发布脚本未执行（建议合并前单独跑一次打包自检）；多显示器/DPI/浅色主题与长时（>1h）稳定性未做人工验证。QA 全程用合成夹具与临时库，未触碰用户真实素材库。
- **安全结论边界**：`sharp` 的 CVE 可利用性、CNN 组件解压工具（tar/PowerShell）对 zip-slip 的具体行为需人工进一步确认；`npm audit` 中 `semver`/`source-map-js` 两条经 `npm ls` 复核为构建期依赖，不进运行时产物，不计入风险。
- **严重度口径**：产品评审员曾把 #2 估为「秒级到数十秒」、安全官 F-04 记 🟡 但列为 P0；本报告以 QA 实测（4.9–12.0s）与安全官定级为准，文字已订正。
- **改动归属澄清（经 QA 与产品评审员核对 `git diff --stat`）**：
  - 未提交 diff 只涉及 `main.ts`、`preview.ts`、`release.mjs`、`SimilarModal.vue`、`stores/similar.ts`、`开发文档.md` + 新增 `SimilarCompare.vue`、`smoke-similar-compare.ts`；`GalleryGrid.vue`、`BatchBar.vue`、`BootOverlay.vue`、`App.vue`、`electron/services/similar.ts` 一行未动。
  - 3 套红灯冒烟（`--smoke-edit` QA-001、`--smoke-vscroll` QA-002、`--smoke-boot` QA-003）**均非本次未提交 diff 引入**：QA-001 为存量产品视觉缺陷（Transition 名误用）+ 死 CSS；QA-003 为存量产品健壮性缺陷（本机恒走 30s 超时分支，E 段实际未在验，属「假绿风险 + 真缺陷」）；QA-002 为存量测试债务（断言口径违规）。
  - QA-004 性能问题来自已提交的 `eec38cd`（v0.3.1 新功能本体），属于**本次发布版本内容**，不是未提交 diff 的回归；建议至少加范围/耗时提示或按 #4 修复后再发。
  - 唯一落在未提交新分支里的缺陷是 QA-005（忽略计数与清除作用域不一致），建议合并前顺手对齐。

---

## 📚 成员产出索引

- gstack-product-reviewer（产品评审员 / 代码审查）：20 条发现（含 1 条 🟠 性能、2 条 🟡 语义/阻塞、其余 🟡/🟢）；后续提交「数值订正」确认按 QA 实测替换估算。核心文件：`electron/services/similar.ts`、`electron/services/fingerprint.ts`、`electron/services/assets.ts`、`src/components/SimilarModal.vue`、`src/components/SimilarCompare.vue`、`src/stores/similar.ts`、`electron/services/smoke-similar-compare.ts`。
- gstack-security-officer（安全官 / OWASP + STRIDE）：F-01 ~ F-14（含完整 Electron 加固基线核查表、OWASP Top 10 覆盖表、STRIDE 六维威胁表）。关键证据：`npm audit --omit=dev`、`paths.ts resolveInLib` 路径归一化 Node 实测、`release.mjs:257` argv 暴露。
- gstack-qa-lead（QA 与发布负责人）：实跑命令汇总（27 项）、22 套冒烟逐项表（1244 断言/1241 通过）、30 条测试用例表、QA-001 ~ QA-007、CDP 性能实测数据（2000/5000/10000 三档 × struct/hash）、发布就绪性结论。

> 本报告由软件工坊 AI 协作生成，关键决策请由工程负责人复核。
