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
