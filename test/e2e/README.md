# Folio SPA — E2E 测试套件（DO-783，TO 维护）

真实浏览器端到端验收：Playwright + headless Chromium（SwiftShader WebGL 软渲染），
对 **生产构建产物 `dist/`** 做黑盒功能验证。与开发实现（`src/`）、单元测试（`test/*.test.ts`，Vitest）相互独立。

## 覆盖

`e2e.py`（20 例）：冷启动零报错 → TXT/EPUB/PDF 导入（含元数据解析）→ 刷新持久化 →
画布点书进阅读器 → URL/Pinia 镜像（`#/book/<id>`、`store.mode`）→ 托盘翻页 →
排版面板（字体切换/字号滑杆）→ 返回书架 → 设置/灯光/排序面板 → 备份导出（ZIP 下载校验）→
干净上下文备份恢复闭环 → 冷启动深链 → 未知路由重定向。

`probe_nav.py`（8 例）：URL→引擎方向回归——warm hash 编辑开合书、history 前进/后退、
阅读中直接换书、无效书 id 及恢复（`pendingTarget` 边界）。

<<<<<<< HEAD
`cancel_race.py`（DO-881）：翻页预取主动取消回归——大图像型 PDF 冷开 + CPU 节流下快速连续翻页，
断言控制台无 `cancelled` 告警、无 `rec.fails` 计数、落位跨页双页纹理渲染；同时插桩
`renderPage` 拒绝计数证明 `cancelWhere` 确实触发过（否则「无告警」是空断言）。夹具
`fixtures/big-images-<N>p.pdf` 运行时生成（N 由 `CANCEL_RACE_PAGES` 控制，默认 60）。
`CANCEL_RACE_ROUNDS/THROTTLE/TURNS` 可调轮数/节流倍率/翻页数。

`read_aloud.py`（14 例，DO-889）：页内朗读验收——工具栏「开启朗读/关闭朗读」两态、
当前跨页起播（非全书第一页）、句级高亮落在发声页（position 与 ink.over 原子同读）、
句索引页内推进、停止后高亮清除+位置冻结、同页重开句级续播、页尽自动翻页续读、
手动翻页重定向、关书会话拆除、全程零 pageerror。夹具为运行时生成的 8 页 PDF
（每页两句，排版确定）；本地 mili 端侧合成，无需后端。

`make_fixtures.py`：生成最小合法 TXT/EPUB/PDF 夹具（运行时生成，不入库）。

## 运行

```bash
npm run build                          # 产出 dist/
python3 -m http.server 8901 -d dist &  # 任意静态服务器均可
python3 test/e2e/make_fixtures.py      # 生成 fixtures/（在 test/e2e 下）
python3 test/e2e/e2e.py                # 主套件，退出码即结论
python3 test/e2e/probe_nav.py          # URL 镜像回归
python3 test/e2e/cancel_race.py        # 预取取消告警回归（DO-881）
python3 test/e2e/read_aloud.py         # 页内朗读（DO-889，约 15-30 分钟）
```

环境变量 `FOLIO_E2E_BASE` 可改服务地址（默认 `http://localhost:8901`）；
`FOLIO_E2E_SHOTS` 可改 read_aloud 截图目录（默认 `test/e2e/shots/`）。
依赖：`pip install playwright && playwright install chromium`。

## 说明

- 引擎开合书/翻页有逐帧动画，软渲染下需数十秒；用例按 `reader.phase === 'reading'`
  与页码变化轮询等待，非固定 sleep。
- 阅读器 opening 动画期 `canTurn() === false`，翻页输入被忽略是设计行为，不是缺陷。
- 已知上游怪癖（main 分支旧版行为一致，非回归）：排版重置生效期间关闭的书会被
  `reopen()` 重新打开一次，套件在 TC8 容忍一次重开后要求最终保持关闭。
- 运行产生的 `fixtures/`、`downloaded-backup.zip`、`e2e-results.json` 为临时产物。

## 书籍云同步双 profile 验收（DO-886/DO-888，TO 维护）

`book_sync_dual_profile.py`：需要真实后端 + 对象存储的独立验收套件，不与上面的纯静态套件共用服务。
两个相互独立的 Chromium profile 模拟两台设备，覆盖：冷启动零 `/api`（同步开关关闭）→
开启同步并注册/登录触发书籍引擎 → **会话中新增书籍是否免刷新上云** → 重载后 manifest/资产
（original/converted_pdf/typeset_map/full_text，字节级一致）/状态上云 → 阅读位置 LWW →
第二 profile 拉取整书（文件/全文/阅读位置恢复、无重复副本）→ **拉回的书能否在第二台设备打开** →
设置纸张编辑器词条本地化（G1 回归）。

```bash
npm run build                                             # 产出 dist/
cd server && go build -o /tmp/folio-server ./cmd/server   # 后端
rc bucket create fnnas/<scratch-bucket>                   # 专用临时桶，禁止用生产桶
FOLIO_ADDR=127.0.0.1:18088 FOLIO_DB_PATH=/tmp/folio-e2e/folio.db \
  FOLIO_JWT_SECRET=$(openssl rand -hex 32) FOLIO_S3_BUCKET=<scratch-bucket> \
  FOLIO_STATIC_DIR=$PWD/dist /tmp/folio-server &
python3 test/e2e/book_sync_dual_profile.py                # 退出码 0/1/2 = 全过/断言失败/ harness 中止
```

环境变量：`FOLIO_E2E_BASE`（默认 `http://127.0.0.1:18088`）、`FOLIO_E2E_USER`/`FOLIO_E2E_PASS`
（测试账号，首跑注册）、`FOLIO_E2E_TXT`（夹具书，默认运行时自生成）、`FOLIO_E2E_SHOTS`（截图目录）。
跑完清理：临时桶、sqlite、测试账号。

注意：探测 IndexedDB 必须先 `indexedDB.databases()` 再 `open()`，裸 `open()` 会建出无 store 的空库，
毒化应用自身的 `onupgradeneeded` 建表路径。登录后应用可能因设置「pull」自刷新，等待登录态要盯
localStorage 会话而非 DOM。书架是 WebGL 非 DOM，翻页/开书走 `window.folio` 引擎句柄，
设置/开关/登录/导入走真实点击。

## D1/R2/R3/R4 验收探针（DO-886 第三轮，TO 维护）

`cloud_bookshelf_readaloud_probe.py`：与双 profile 套件同一环境（真实后端 + 临时桶 + `dist/`）。
覆盖：R4 添加菜单「云端书柜」入口（同步关时隐藏、开时显示、头部旧入口移除）、本地添加自动上云、
云端书柜列表/取回/删除（含原生 confirm）、**一本书在云柜只出现一行（legacy/sync 去重）**、
R2 朗读按钮两态图标（默认 readOff、会话中 read、停止还原）、R3「云端兜底」两态云图标
（aria-pressed + 斜杠态、无文字标签）、D1 空音频不崩（含 `createBuffer(…,0,…)` 在本浏览器
抛错的机制证明）、构建产物 `index.html` 同时保留统计 `script.js` 与记录器 `recorder.js`。

```bash
python3 test/e2e/cloud_bookshelf_readaloud_probe.py   # 环境变量与双 profile 套件相同
```

说明：TTS 云端链路用 `page.route` mock（`/api/tts/*`）；精确 0 帧 edge-tts 分块无法在本地合成
（decodeAudioData 对 0 数据 WAV/裸 MP3 头一律 EncodingError），该路径以单测 + 机制证明 +
失败面无未捕获异常覆盖，生产长稳朗读归 PO 回归。删除用原生 `window.confirm`，探针自动 accept。

## 书籍同步 CDP 端到端（DO-788，TO 维护）

`books-sync-cdp.mjs`：Node 内置 WebSocket 经 CDP 驱动真实 headless Chrome，对真实 folio server（真实 S3）跑书籍同步全流程，无第三方依赖、不进 vitest（文件名非 `*.test.ts`）。

覆盖（14 步）：登录门控 → 未登录 401 → UI 注册 → 面板 → UI 上传 → 服务端核验（元数据 + 字节 sha256 一致）→ 行内改描述并云端回读 → 2001 字符前端拦截 → 整页刷新后读回一致 → 第二用户隔离（404）→ UI 下载字节一致 → UI 删除（行 + S3 俱清）。其中「整页刷新后读回一致」是 DO-788 rd_test 抓到的 SW cache-first 回归守卫（`public/sw.js` 曾对所有同源 GET 含 `/api/*` cache-first）。

运行：先起 folio server（临时 DB + S3 凭据）与 SPA dev server（`/api` 代理），再 `node test/e2e/books-sync-cdp.mjs`。环境变量 `APP_URL`/`API_URL`/`CHROME`；退出码 0/1/2 = 全过/断言失败/harness 错误。
