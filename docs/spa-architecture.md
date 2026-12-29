# Folio SPA — 系统设计文档

> 子卡 DO-783「SPA 前端重构：Vue3+Vite 1:1 复刻 + 构建压缩」（父任务 DO-774）。

## 1. 目标与范围

把 Folio 的网页前端从「无构建的原生 ES 模块 + 手写 index.html」重构为 **Vue 3 + Vite + Pinia + Vue Router + TypeScript** 的单页应用，现有功能 1:1 复刻，生产构建产出压缩静态资源。范围覆盖：书架、EPUB/TXT/PDF 导入、阅读器、3D 翻页（three.js）、排版/字体、UI 面板、备份。服务端（DO-784）、S3 上传（DO-785）、桌面端 mygo（DO-786）不在此卡。

## 2. 关键架构决策

### 2.1 双层架构：Vue 外壳 + 命令式引擎

Folio 的核心是一个共享 WebGL canvas 的场景（书架与阅读器在同一 3D 舞台里过渡、翻页有逐帧动画）。把 40k 行引擎硬改成 Vue 响应式组件既无收益也破坏逐帧渲染，因此采用「双层」：

- **命令式引擎（`src/engine/`）**：原 `js/` 目录的 105 个 ES 模块**逐文件迁移**，只做最小改动。它拥有 WebGL 场景、动画循环、DOM 事件绑定与 IndexedDB 存储，是唯一的事实来源。
- **Vue 外壳（`src/`）**：`App.vue` → `LibraryView.vue` 渲染静态 DOM 骨架（与原 index.html 的 body 完全一致，保留所有 `id`/`data-*` 契约），`onMounted` 里调用引擎的 `boot()` 完成启动。

这样引擎里所有的 `document.getElementById('stage')` 等 DOM 锚点仍然命中 Vue 渲染出的元素；Vue 只在挂载时渲染一次、不再触碰这些元素，不会打断引擎的运行时 DOM 操作。

### 2.2 路由：单组件双路由

书架与阅读器共享同一 canvas，不能靠切换组件来路由（会销毁 WebGL 上下文）。因此：

- `#/`（`shelf`）与 `#/book/:id`（`reader`）**指向同一个 `LibraryView` 组件**，Vue Router 复用组件实例、不重挂载。
- 引擎启动后，`MutationObserver` 监听 `<body data-mode>` 把模式镜像进 Pinia 并回写 URL（`/book/:id`）；反过来，URL 里的书 id 在库加载完成后通过 `app.openBookById(id)` 深链打开。

### 2.3 Pinia：只读镜像

`stores/app.ts` 保存 `mode` / `theme` / `currentBookId` / `currentBookTitle` 的响应式快照，由外壳的桥接函数从引擎同步。引擎仍是权威，Store 供组件消费、避免命令式 DOM 与响应式状态互相踩踏。

### 2.4 TypeScript 边界

- 外壳（`main.ts`、`App.vue`、`LibraryView.vue`、router、stores）为 TypeScript，`vue-tsc` 全量检查。
- 引擎保持 JavaScript（`allowJs: true, checkJs: false`），靠 `src/engine/main.d.ts` 对外壳暴露最小类型面（`boot()`、`FolioApp`）。

## 3. 构建与资源管线

| 资源 | 迁移后位置 | 处理方式 |
| --- | --- | --- |
| `three`（裸导入） | `src/vendor/three/three.module.min.js` | Vite `resolve.alias` 指向 vendored 版本（保持与上游一致，不换 registry 版本） |
| PDF.js `pdf.min.mjs` | `src/vendor/pdfjs/` | 作为 ES 模块打包进主 chunk |
| PDF.js worker / cmaps / 标准字体 | `public/vendor/pdfjs/` | 运行时按 URL 加载（`GlobalWorkerOptions.workerSrc`、`cMapUrl`、`standardFontDataUrl`） |
| pdf-lib | `src/vendor/pdf-lib/` | 动态 `import()`，单独分包 |
| 字体 / 图标 / 纹理 / 排版数据 | `public/` | 静态拷贝，`fetch()` / `TextureLoader` / CSS `url()` 按 `/assets/...`、`/fonts/...` 访问 |
| 引擎 worker（painter / catalogue / type） | `src/engine/*-worker.js`、`type/worker.js` | Vite 原生 `new Worker(new URL(..., import.meta.url))` 打包 |
| `app.css` | `src/styles/app.css` | 由 `main.ts` 引入，`url()` 改为绝对 `/fonts/`、`/assets/` |

## 4. 引擎迁移时的最小改动（共 5 处）

原代码已全部是 ES 模块（非全局脚本），因此迁移是「搬文件 + 少量修正」而非重写：

1. `main.js`：模块级的 `new App()` 收进导出的 `boot()`，service worker 注册移到 `src/main.ts`。
2. `pdfdoc.js`：`new URL('../vendor/pdfjs/', import.meta.url)` → `import.meta.env.BASE_URL + 'vendor/pdfjs/'`（worker/cmaps/字体改为 public 静态资源）。
3. `ui-pictures.js`、`catalogue-worker.js`：动态模板串的 `new URL('../assets/...', import.meta.url)` → `BASE_URL + 'assets/...'`（Vite 无法静态分析动态路径，改为运行时公共路径）。
4. `type/worker.js`：排版字体数据 `assets/type/` 同理改为 `BASE_URL`。

其余约 100 个模块、约 3.9k 行 CSS、全部素材**逐字节保留**。

## 5. 单元测试

Vitest（Node 环境）覆盖引擎里可脱离 DOM/WebGL 的纯逻辑，共 63 例：

- `anim.js`：clamp/lerp/smoothstep/easing/seg/smoothDamp/hash01/rng（边界、收敛、确定性）。
- `leaves.js`：页码↔叶面映射（LTR/RTL/turned 书、书签 relay、阅读进度）。
- `arrange.js`：标题/作者排序键、阅读状态、排序与逆序、不改动输入。
- `zip.js`：备份 ZIP 的打包/解包往返与「非 ZIP」错误路径。

## 6. 验收对照

- `npm run build` → `dist/`（index.html + 压缩 JS/CSS chunk + 静态资源），gzip 后主 chunk ~369KB，构建可复现（无随机、无时间戳）。✓
- 书架/导入/阅读/翻页/排版/备份：引擎逐模块保留，DOM 契约（id/data-*）原样保留。✓
- 不直接引用旧 `js/` 全局实现：引擎移入 `src/engine/` 作为模块，未引用旧目录。✓

## 7. 遗留与后续

- 服务端登录/云同步（DO-784）、S3 书籍上传（DO-785）、桌面 mygo 内嵌本 SPA（DO-786）在本 SPA 之上叠加。
- 真实浏览器的端到端验收（加载速度、翻页流畅度、上传/下载）由 `rd_verify`（PO）执行。
- service worker 采用「安装预缓存壳 + 首次访问运行时缓存」；首次加载需在线，之后完全离线可用。
