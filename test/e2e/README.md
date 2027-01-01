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

`make_fixtures.py`：生成最小合法 TXT/EPUB/PDF 夹具（运行时生成，不入库）。

## 运行

```bash
npm run build                          # 产出 dist/
python3 -m http.server 8901 -d dist &  # 任意静态服务器均可
python3 test/e2e/make_fixtures.py      # 生成 fixtures/（在 test/e2e 下）
python3 test/e2e/e2e.py                # 主套件，退出码即结论
python3 test/e2e/probe_nav.py          # URL 镜像回归
```

环境变量 `FOLIO_E2E_BASE` 可改服务地址（默认 `http://localhost:8901`）。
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
