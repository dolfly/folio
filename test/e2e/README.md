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
