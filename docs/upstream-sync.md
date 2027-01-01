# Folio 上游同步机制（upstream sync）

> 本仓库 `dolfly/folio` 是 `proclus381/folio`（GPL-3.0）的 fork。上游主分支为
> `main`；本 fork 的生产线是 `spa`——它把上游 vanilla `js/` 引擎迁移到 Vite + Vue 3 + TS
> 架构（引擎落 `src/engine/`），并新增了 Go server（`server/`）、TTS（`src/tts/`）、
> `src/components/*.vue`、`public/mili/` 与发布流水线。**因此上游 `main` 永远不能直接
> merge 进 `spa`**：每一次上游更新都走「差异分析 → 按映射移植 → PR → TO 验证合并」，
> 本机制（本文档 + `scripts/upstream-diff.mjs` + 基线表）就是这条可重复流水线。

首次同步于 2026-12-31 建立，处理上游 desktop 1.0.4 / 1.0.5 的 4 个提交（69 文件）。

---

## 1. Remote 与基线

### 1.1 上游 remote

```sh
git remote add upstream https://github.com/proclus381/folio.git
git fetch upstream --tags --prune
```

- 跟踪 `upstream/main`。**永不 `git merge upstream/main` 到 `spa`**；差异只做只读分析，移植一律走 PR。
- 上游 `main` 之外的分支默认不同步，仅记录：`claude/*`、`dependabot/*`、`revert-2-main`。
  若某功能已在 `main`（如 `dictionary-text-search` 已合入），在差异报告里注明即可。

### 1.2 基线（baseline）

「基线」= 上次同步到的上游 commit；每次差异从基线算到 `upstream/main`。

- 首次基线 = 共同祖先 merge-base：`d973579d2fd72b6234d0f2ff2da7f64c4da2af53`（上游 desktop 1.0.3，2026-12-27）。
- 本次目标 = `791256d493a0b40a3f3dea04e787083a612f6a06`（desktop 1.0.5，2026-12-29）。
- 分叉计数（`git rev-list --left-right --count 5a9286e3...upstream/main`）：fork 领先 **54**、落后上游 **4**。

基线状态机：脚本从 `scripts/upstream-sync.state.json` 读 `lastSyncedUpstream` 作为基线，
为空时回退到 `DEFAULT_BASELINE`（merge-base）。**每轮同步合入 `spa` 后**，把
`lastSyncedUpstream` 更新为新的上游 tip，并在下表登记一行。

### 1.3 基线登记表（每次同步追加一行）

| 日期 | upstream sha | 上游版本 | fork 版本 | 处理的提交 | PR |
| --- | --- | --- | --- | --- | --- |
| 2026-12-31（首次，本卡） | `d973579d` → `791256d4` | desktop 1.0.3 → 1.0.5 | v0.2.2（`5a9286e3`） | `a7417848` `40c0fb2b` `81a991bc` `791256d4` | 本卡 DO-885（机制）；功能移植另开子卡 |

### 1.4 分支模型（main 纯镜像 + 同步 feature 分支 + 合回 spa）

首次同步后 dolfly 定稿了三线分支模型（2027-01-01，DO-895）：

| 分支 | 职责 | 规则 |
| --- | --- | --- |
| `main` | **纯镜像**上游 `main` | 只做 `git fetch upstream` + fast-forward，**永不直接开发**、永不 `git merge upstream/main` 到 `spa`；`origin/main` 恒等于 `upstream/main`（当前同为 `791256d4`） |
| `spa` | fork 的生产 / 开发主线 | fork 自有改动（Vue/Vite/TS 重写、Go server、TTS、S3、release 流水线）都在此线，版本轴独立（v0.2.x） |
| 同步 feature 分支 | **锁定一轮移植成果** | 每次同步基于 `spa` 切分支（命名带 issue 编号，如 `do-XXX-<feature>`），把上游差异按功能包移植进去，PR 回 `spa`，TO 验证合并后再推进基线 |

同步方向一句话：**上游 `main` → fork `main`（纯镜像）→ 差异分析 → 基于 `spa` 的 feature 分支移植 → PR 合回 `spa`**。

- `main` 镜像更新是低风险只读写操作：`git fetch upstream && git push origin upstream/main:main`（fast-forward）。极端回退需 `--force-with-lease` 时属破坏性操作，须 dolfly L3 放行，本机制默认不做。
- 上游 `main` 之外的分支默认不同步，仅记录：`claude/*`、`dependabot/*`、`revert-2-main`。上游独立的 `dictionary-text-search` 分支（tip `81a991bc`）已合入 `main`，不再单独跟踪。
- **开放 PR 追踪**：`main` 纯镜像只覆盖已合入的提交，上游还有一批未合入的开放 PR 需要一起 triage（见 §7）。

---

## 2. 目录 / 架构映射表

上游 `js/`（105 个 ES 模块）在 `spa` 里**逐文件迁移**进 `src/engine/`（见
`docs/spa-architecture.md` §2.1、§4）。映射规则（脚本 `mapUpstreamPath` 同一张表）：

| 上游路径 | fork 落点 | 说明 |
| --- | --- | --- |
| `js/<name>.js` | `src/engine/<name>.js` | 同名迁移（引擎逐字节保留） |
| `js/dict/*.js` | `src/engine/dict/*.js` | 字典子模块（新增，需建目录） |
| `js/find/*.js` | `src/engine/find/*.js` | 全文检索子模块（新增，需建目录） |
| `js/type/*.js` | `src/engine/type/*.js` | 排版子模块（同名迁移） |
| `css/app.css` | `src/styles/app.css` | `url()` 已改绝对路径 |
| `sw.js` | `public/sw.js` | 已改为 `__FOLIO_SW_VERSION__` 注入版（`scripts/sw-version.mjs`） |
| `index.html` | 根 `index.html` | 已去掉 importmap / css `<link>`，资源改 `/` 前缀，由 Vite 管理 |
| `manifest.webmanifest` | `public/manifest.webmanifest` | PWA 配置 |
| `assets/*` | `public/assets/*` | 静态拷贝（字体/纹理/排版数据） |
| `icons/*` | `public/icons/*` | 静态拷贝 |
| `fonts/*` | `public/fonts/*` | 静态拷贝 |
| `vendor/three` `vendor/pdfjs` `vendor/pdf-lib` | `src/vendor/*`（打包）+ `public/vendor/pdfjs/*`（运行时 worker/cmaps/字体） | vendored |
| `desktop/*` | `desktop/*`（遗留 Electron 目录，已停用） | 见 `docs/desktop-mygo.md`；本 fork 桌面线是 mygo/Tauri，**桌面-only** |

**本 fork 自有、同步时禁止覆盖**：`server/`、`src/tts/`、`src/components/ReadAloud.vue`、
`public/mili/`、`.github/workflows/*`、`Dockerfile`、`go.mod/go.sum`、`main.go`、`proxy.go`、
`mygo.json`、`package.json`、`vite.config.ts`、`tsconfig.json`（脚本会硬告警）。

### 2.1 本次 4 提交、69 文件的分类结论

分类标签与脚本 `CATEGORIES` 一致。统计（`node scripts/upstream-diff.mjs` 实跑）：

| 类别 | 数量 |
| --- | ---: |
| 需移植-引擎层(修改) | 31 |
| 需移植-引擎层(新增) | 25 |
| 冲突-上游删除(本 fork 仍保留) | 2 |
| 仅数据资产 | 4 |
| 仅数据资产(上游删除) | 1 |
| 需移植-样式 | 1 |
| 需移植-SW/PWA | 1 |
| 需移植-入口HTML | 1 |
| 桌面-only | 3 |

#### 需移植-引擎层(修改) —— 31 个（上游改、fork 已有，套 diff + 补类型/单测）

`binding.js` `book3d.js` `bookmats.js` `catalogue.js` `gestures.js` `icons.js`
`library.js` `lighting.js` `main.js` `pages.js` `pdfdoc.js` `reader.js` `roomlight.js`
`shelf.js` `stage.js` `store.js` `text.js` `words.js`
`type/compose.js` `type/epub.js` `type/faces.js` `type/pdf.js` `type/worker.js`
`ui-book.js` `ui-catalogue.js` `ui-common.js` `ui-panel.js` `ui-pictures.js`
`ui-room.js` `ui-shelf.js` `ui.js`

> 注：上游 `ui-*.js` 在 fork 里仍是引擎层文件（`src/engine/ui-*.js`，逐字迁移、直接做 DOM），
> 并非由 Vue 组件取代；Vue 只承载新增能力（`AccountButton.vue`/`BooksPanel.vue`/`ReadAloud.vue`）。
> 所以 `ui-*.js` 的改动按引擎层移植，只有新 UI 能力才评估是否拆到 Vue 组件/store。

其中 **8 个是 fork 在 SPA 重构中已改、需手工套 diff 而非逐字覆盖**（`DIVERGED_PATHS`）：
`main.js`（boot() 抽取 + SW 注册外移）、`pdfdoc.js`（BASE_URL）、`ui-pictures.js`（BASE_URL）、
`type/worker.js`（BASE_URL）、`css/app.css`、`sw.js`、`index.html`、`catalogue-worker.js`（见下）。

#### 需移植-引擎层(新增) —— 25 个（上游新增、fork 无）

`bookcase.js` `casebooks.js` `casework.js` `haze.js` `lexicon.js` `marks.js`
`niche.js` `places.js` `table.js` `ui-dicts.js`
`dict/{entries,find,folded,greek,library,search-worker,search,spell,volume}.js`（9）
`find/{ask,names,subjects,texts,words,worker}.js`（6）

> **`marks.js` ≠ `textmarks.js` ≠ `markers.js`**（已人工核对）：
> - 上游 `marks.js`：书架/书桌上的**分节卡片**（立在书之间、可折叠的标签条，`makeSkin`/`SHELF_SCALE`）。
> - fork `src/engine/textmarks.js`：**正文高亮/批注**在新排版书上的重放。
> - fork `src/engine/markers.js`：**书签纸条**（页签）。
> 三者职责不同，`marks.js` 应作为新文件迁入 `src/engine/marks.js`，**不得并入 textmarks/markers**。

#### 冲突-上游删除(本 fork 仍保留) —— 2 个（需重构移植，不能盲删）

- `catalogue-worker.js`（上游 `a7417848` 删 88 行，检索 worker 拆进 `dict/search-worker.js` + `find/worker.js`）。fork 仍保留且在 SPA 中改过 BASE_URL。移植包 A 时要**用新检索架构替换**它，而不是删掉。
- `shelfdeco.js`（上游 `791256d4` 删 251 行，书壳/装饰逻辑并进 `bookcase/casebooks/casework/marks/niche/places/table`）。fork 仍保留。移植包 B 时替换，而不是删掉。

#### 仅数据资产 —— 4 新增 + 1 删除

- 新增：`assets/about/about.txt`（828 KB / 71471 行）、`headings.txt`（1.4 MB / 39414 行）、`people.txt`（549 KB / 20369 行），合计约 **2.8 MB / 13.1 万行**；`assets/ui/tables.webp`（4 KB）。
- 删除：`assets/ui/boards.webp`（fork `public/assets/ui/boards.webp` 仍保留，需决策是否跟随删除换 `tables.webp`）。

#### 需移植-样式 / SW / 入口HTML —— 3 个

- `css/app.css` → `src/styles/app.css`（fork 已改绝对路径，套 diff）。
- `sw.js` → `public/sw.js`（fork 已改 VERSION 注入，套 diff 不覆盖注入）。
- `index.html` → 根 `index.html`（fork 已去 importmap/css-link/绝对路径，逐条手合）。

#### 桌面-only —— 3 个（不移植，仅借鉴）

- `desktop/releases/1.0.4.md` / `1.0.5.md`：上游 Electron 发布说明，与本 fork 的 mygo/Tauri 线（`docs/desktop-mygo.md`）**无关**，不落仓库。
- `desktop/test/app.test.cjs`：上游新增「搜索」桌面测试；fork 的 `desktop/` 已停用，**测试用例转写为 fork 的 vitest/黑盒测试**（包 D）。

---

## 3. 可重复同步流程（SOP）

一次上游更新 = 以下 10 步，脚本只读、不自动改代码、不提交：

1. **更新基线认知 + 镜像 `main`**：`git fetch upstream --tags --prune`，看 `upstream/main` 新 tip 与发布说明；确认可 fast-forward 后 `git push origin upstream/main:main`（只 fast-forward，不开发）。
2. **跑脚本出报告**（见 §4）：`node scripts/upstream-diff.mjs --write`，产出提交列表、规模、按映射表归类的文件清单、未映射告警、高冲突路径告警、大资产告警，以及**开放 PR 清单**（§7）。
3. **triage 开放 PR**：对报告末尾列出的上游开放 PR 逐条给出「可采纳 / 待评估 / 跳过」+ 理由 + 与功能包的重叠/依赖，不因「只追踪已发布功能」而漏掉。
4. **按功能拆移植卡/PR**（不是按提交）：依据报告把变更归纳为可独立验收的功能包（参考 §5 首次拆分 A/B/C/D），一卡一 PR。
5. **引擎纯逻辑优先原样迁移**：`js/*.js` → `src/engine/*.js`，保持逐字节一致，只补 TS 类型面（`src/engine/main.d.ts`）与单测；路径引用按 §2 映射（`BASE_URL`、`new URL` → 静态）。
6. **UI 行为按架构重挂**：DOM/事件改动若纯属引擎自绘，留在 `src/engine/ui-*.js`；若是新的用户可见交互（如字典输入面板），评估落到 Vue 组件 + store + engine bridge。
7. **数据资产先评估许可证与体积**：`assets/about/*.txt` 合计 2.8 MB，**默认不进主包、不进 SW 预缓存**，按需懒加载或运行时按 URL 拉取；确认 GPL 与来源许可后再放 `public/assets/`。
8. **对照上游测试补 fork 测试**：把 `desktop/test/app.test.cjs` 的新增行为转写为 vitest/黑盒用例；3D 回归重点（书架渲染、翻页、高亮/批注）。
9. **全绿自测**：`npm run lint` + `npm run typecheck` + `npm test` + `npm run build` + `go test ./...`。
10. **TO 验证合并 → 更新基线**：PR 合入 `spa` 后，更新 `scripts/upstream-sync.state.json` 的 `lastSyncedUpstream` 与 §1.3 基线表。

### 检查清单（每次同步逐项打勾）

- [ ] `upstream` remote 指向 `https://github.com/proclus381/folio.git`，已 fetch。
- [ ] `main` 纯镜像已 fast-forward 到 `upstream/main`（`origin/main == upstream/main`），未在 `main` 上开发。
- [ ] 开放 PR 已 triage（报告末尾清单，结论记入 §7 与对应卡）。
- [ ] 基线正确（state.json 或 merge-base），差异报告与本卡事实一致。
- [ ] 未映射文件 = 0（有则先补映射规则再移植）。
- [ ] 高冲突路径告警已逐一人工确认（禁止覆盖 fork 自有 `server/`、`src/tts/`、`public/mili/`、release 配置）。
- [ ] `DIVERGED_PATHS`（8 个 fork 已改文件）已手工套 diff，未覆盖 fork 改动。
- [ ] 新增引擎模块已补 TS 类型与单测；`marks.js` 未误并入 textmarks/markers。
- [ ] 大资产未进主包/SW 预缓存；许可证与体积已确认。
- [ ] `npm run lint/typecheck/test/build` + `go test ./...` 全绿。
- [ ] 每功能包独立 PR 到 `spa`，标题/分支带 issue 编号，不直推、不自合并。
- [ ] 合入后更新基线表 + state.json。

---

## 4. 脚本用法

`scripts/upstream-diff.mjs`（Node ≥ 20，无第三方依赖，纯 `git` + 内置模块）：

```sh
node scripts/upstream-diff.mjs              # 打印 Markdown 报告到 stdout
node scripts/upstream-diff.mjs --write      # 额外写 docs/sync-reports/YYYY-MM-DD-<sha>.md
node scripts/upstream-diff.mjs --baseline <sha> --target upstream/main
node scripts/upstream-diff.mjs --no-fetch   # 复用已 fetch 的引用
node scripts/upstream-diff.mjs --no-prs     # 跳过开放 PR 抓取（离线 / API 限流）
node scripts/upstream-diff.mjs --help
```

行为：校验/补齐 `upstream` remote → `fetch upstream` → 计算 `baseline..target` 的提交、
`--name-status`/`--numstat` → 按映射表归类 → 抓取上游开放 PR（base `main`）→ 输出报告
（含未映射/高冲突/本 fork 已改/大资产告警 + 开放 PR 清单）。
**只读**：不改代码、不 commit、不 merge。纯逻辑 helpers（`mapUpstreamPath`/`classify`/
`highConflictHits`/`parseNameStatus`/`renderReport`/`summarizePr`/`renderOpenPrs`）在
`test/upstream-diff.test.ts` 单测覆盖。

运行示例（本次实跑，节选）：

```
- 分叉计数：fork 领先 54、落后上游 4
- 变更文件：69 个；行数：+139410 / -889
| 需移植-引擎层(修改) | 31 |   | 需移植-引擎层(新增) | 25 |
| 冲突-上游删除(本fork仍保留) | 2 |   | 仅数据资产 | 4 |  …
- 大资产：assets/about/headings.txt 约 1.4 MB …
```

---

## 5. 首次同步功能包拆分方案（建议，待 dolfly 拍板优先级后开子卡实现）

按功能（非按提交）拆 4 包，各自独立 PR 到 `spa`，TO 独立验证（真实浏览器回归书架/朗读/离线，必要时 CDP）：

### 包 A —— 字典 / 全文检索（优先级：高，建议先做）
- **commit/文件**：`a7417848` + `81a991bc` 主体；`lexicon.js`、`dict/*`(9)、`find/*`(6)、`ui-dicts.js`、`words.js`、`text.js`、`type/pdf.js`、`ui-book.js`、`ui-catalogue.js`、`ui.js`、`main.js`、`css/app.css`、`sw.js`，以及**替换 `catalogue-worker.js`**。
- **目标落点**：`src/engine/lexicon.js`、`src/engine/dict/`、`src/engine/find/`、`src/engine/ui-dicts.js`；字典按钮/输入/拉丁转写（Gothic/日文）挂到现有 `ui-catalogue`/`ui-book` 引擎层，必要时抽 Vue 组件。
- **风险**：与现有 `catalogue.js` 检索能力重叠——先评估合并（避免重复造轮子）；`catalogue-worker.js` 的删除要按新 worker 架构替换；SW 预缓存清单要纳入新增 worker。
- **测试**：字典入口/拉丁转写/独立字典全文检索；检索 worker 的并发/边界；catalogue 搜索回归。

### 包 B —— 书架场景 / 书壳 / 桌面分区与装饰重构（优先级：高，3D 回归重点）
- **commit/文件**：`791256d4` 主体；`bookcase.js`、`casebooks.js`、`casework.js`、`marks.js`、`niche.js`、`places.js`、`table.js`、`haze.js`、`shelf.js`、`binding.js`、`book3d.js`、`bookmats.js`、`roomlight.js`、`stage.js`、`icons.js`、`library.js`、`ui-room.js`、`ui-panel.js`、`ui-pictures.js`，以及**替换 `shelfdeco.js`**、数据资产 `tables.webp`/`boards.webp`。
- **目标落点**：全部 `src/engine/*.js` 新增/修改；`marks.js` 落 `src/engine/marks.js`（不并入 textmarks/markers）。
- **风险**：书架/翻页/高亮/批注 3D 回归最大；`shelfdeco.js` 删除要按新模块替换；`boards.webp`→`tables.webp` 资产替换要核对所有引用。
- **测试**：书架渲染/分组/文件夹保留、免费书库 stamped covers、字典缩放；翻页与高亮/批注不回归。

### 包 C —— 数据/文案/图片资产 + catalogue 搜索增强 + 配套（优先级：中）
- **commit/文件**：`assets/about/{about,headings,people}.txt`、`tables.webp`、`css/app.css`、`sw.js`、`index.html`、`catalogue.js`、`ui-catalogue.js`、`type/*`、`words.js`。
- **目标落点**：`public/assets/about/`、`public/assets/ui/`；`src/styles/app.css`、`public/sw.js`、根 `index.html`。
- **风险**：`about/*.txt` 2.8 MB 与 SW 预缓存膨胀——**需 dolfly 决策是否内置/懒加载**；`index.html`/`sw.js` 是 fork 已改文件，手合。
- **测试**：catalogue 搜索增强；离线缓存不膨胀；资产按需加载。

### 包 D —— desktop 发布说明与桌面测试用例向 mygo/Tauri 线借鉴（优先级：低/可选）
- **commit/文件**：`desktop/releases/1.0.4.md`/`1.0.5.md`、`desktop/test/app.test.cjs`。
- **目标落点**：发布说明**不落仓库**（上游 Electron 与本 fork mygo 无关）；`app.test.cjs` 的新增「搜索」用例转写为 fork vitest/黑盒测试。
- **风险**：低；纯借鉴，无运行时改动。

### 需 dolfly 决策的点（阻塞后续实现）
1. **大资产是否内置**：`assets/about/*.txt`（2.8 MB / 13.1 万行）是进 `public/` 按需懒加载，还是完全不外置（该数据仅字典/「关于」场景用到）？
2. **字典功能优先级**：包 A（字典/全文检索）是否优先于包 B（书架 3D 重构）？
3. **是否同步 desktop 线**：包 D 仅借鉴测试、不移植发布说明，是否认可？
4. **版本号**：首次同步完成后是否随 v0.2.3 或更高版本发布（功能包可分批合入，不要求一次全量）？

---

## 6. GPL-3.0 合规

- 上游 GPL-3.0。fork 保留 `LICENSE`（GPL-3.0 全文）与 `COPYRIGHT`（作者 `proclus381` + 第三方组件许可清单），**同步时不得覆盖或删除**。
- 本 fork 的改动（`server/`、`src/tts/`、SPA 外壳等）同样在 GPL-3.0 下分发；新增第三方依赖需在 `COPYRIGHT` 登记许可。
- `public/assets/catalogue`、`public/assets/type` 等数据资产的来源许可见其各自 `README.txt`/`LICENSES.txt`，移植新数据资产（如 `about/*.txt`）前先核对来源与许可并补登记。
- 经 catalogue 抓取的书不属于 Folio 本体，按书自身文件条款执行（`COPYRIGHT` 已声明）。

---

## 7. 开放 PR 追踪

`main` 纯镜像只覆盖**已合入**上游 `main` 的提交；上游还有一批**开放 PR（未并入 main）**
值得同步团队一起追踪。差异脚本（§4）默认通过 GitHub REST API 抓取 base=`main` 的开放 PR
及其改动文件，在报告末尾列出，并标注哪些 PR 触及 fork 已改文件（`DIVERGED_PATHS`）或
fork 自有高冲突路径。每次同步跑报告时顺带 triage，不因「只追踪已发布功能」而漏掉。

### 7.1 首次梳理快照（2027-01-01，DO-895）

实抓 **17** 个开放 PR（卡描述写「18」，实抓 17，逐条结论与理由见 DO-895 评论）。分三档：

| 档 | PR | 一句话 |
| --- | --- | --- |
| 可采纳（10） | #9 #13 #15 #17 #19 #32 #33 #34 #37 #42 | 引擎层干净改动或小 bugfix，不触及 fork 已改文件，可按 §3 步骤直接迁移/套 diff |
| 待评估（6） | #1 #16 #18 #20 #36 #44 | 触及 fork 已改文件（`main.js`/`sw.js`/`index.html`/`css/app.css`/`pdfdoc.js`）、需 Windows 环境验证、或用户可见行为需 dolfly 拍板 |
| 跳过（1） | #24 | dependabot 对上游 Electron `desktop/` 的依赖升级，与本 fork 的 mygo/Tauri 线无关 |

关键重叠提示：
- **CJK/RTL 集群**（#9 #15 #17 #19 #32 #36 #37）与包 A（CJK 全文检索）强相关——#9 依赖包 A 的检索链路落地，建议随/后包 A 一起收；
- **#20（中文界面）** 与 fork 既有 Vue i18n（`src/i18n/`，已有 `zh-CN.ts`）架构重叠，**不逐字移植**上游 `js/lang.js`/`js/lang/zh.js`，只借鉴其文案覆盖；且它依赖包 A（`lexicon.js`）+ 包 B（`bookcase.js`）先落地；
- **#13（worker 缩略图）/ #44（音效+滚轮缩放）** 涉及 worker/资产/SW，落包 C 的 SW 预缓存评估；
- **#18（侧翻书）/ #42（书壳折角）/ #1（读时收书架）** 属包 B 的书架/3D 阅读行为。

---

## 参考

- 架构与迁移细节：`docs/spa-architecture.md`（js/ → src/engine 的 5 处最小改动即本文 `DIVERGED_PATHS` 的 8 项来源）。
- 桌面线：`docs/desktop-mygo.md`（上游 Electron `desktop/` 已停用，mygo/Tauri 取代）。
- 差异脚本：`scripts/upstream-diff.mjs`；基线状态：`scripts/upstream-sync.state.json`。
