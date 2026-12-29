# Folio 前端书籍同步 — 设计文档

> 子卡 DO-788「前端书籍同步 UI：上传/描述修改 + 云端同步接入」（父任务 DO-774）。

本卡在 SPA 前端接入 DO-785 服务端的 `/api/books` 契约：书籍上传 UI、描述信息（title/author）修改 UI、云端列表与下载。Web 端走服务端 URL，桌面端复用 DO-786 的 `folio://api/` 管道。服务端（gin + sqlc + sqlite + S3，DO-785）与桌面 mygo 管道（DO-786）不在本卡。

## 1. 目标与范围

- 登录后上传书籍文件（multipart → S3 + 元数据），上传成功即在云端列表可见。
- 修改书籍描述（title/author）后同步到云端，刷新/换端读回一致。
- 列出云端书籍，可下载回本机（换端可恢复）。
- 未登录不可上传/读取：UI 门控 + 每次请求带 Bearer token，服务端按用户隔离。

非本卡范围：本地 3D 书架与引擎导入管线（DO-783）、服务端 `/api/books` 实现（DO-785）、桌面 `folio://api/` 代理（DO-786）、部署产物（KO）。

## 2. 与既有架构的关系

本卡完全沿用 DO-786 在 SPA 上建立的「API 客户端 + Pinia store + 命令式引擎」分层：

- `src/api/client.ts`（DO-786 建立）——单一 `Client` 接口 + `createClient(base, fetchFn)` + `apiBase()`。本卡在该接口上**新增 books 方法**，不新开第二套客户端。
- `src/api/books.ts`——与 `settings.ts` 对偶的**纯函数**（元数据校验、字节格式化、下载文件名），可脱离 DOM/网络单测。
- `src/stores/books.ts`——Pinia store，云端书籍列表 + 上传/改描述/删除/下载动作。
- `src/components/BooksPanel.vue`——Vue 外壳组件（与 `AccountButton.vue` 同层），提供按钮 + 弹层 UI。

`apiBase()` 无需改动即覆盖双端：浏览器内返回 `VITE_API_BASE_URL ?? '/api'`（走 Vite 开发代理或反向代理）；mygo 壳内检测 `window.mygo` 返回 `folio://localhost/api`（或 Windows 的 `http://folio.localhost/api`）。书籍请求与登录/设置请求共用同一 base，因此**桌面端自动复用 `folio://api/` 管道，Web 端自动走服务端 URL**，无需分支代码。

## 3. 模块划分

### 3.1 `client.ts` 新增 books 方法

`Client` 接口新增（与 DO-785 契约一一对应）：

| 方法 | HTTP | 说明 |
| --- | --- | --- |
| `uploadBook(token, file, meta?)` | `POST /books` | multipart：`file` 必填，`title`/`author` 非空才附上 |
| `listBooks(token)` | `GET /books` | 列表（服务端已按用户隔离、新→旧） |
| `getBook(token, id)` | `GET /books/:id` | 单本元数据 |
| `updateBook(token, id, meta)` | `PATCH /books/:id` | 描述更新（`{ title?, author? }`） |
| `deleteBook(token, id)` | `DELETE /books/:id` | 删对象 + 删行（204） |
| `downloadBook(token, id)` | `GET /books/:id/content` | 返回字节 `Blob` |

实现要点：

- 通用 JSON 请求走既有的 `request()`（统一 `Authorization: Bearer`、错误信封 → `ApiError`）。
- **上传不能走 `request()`**（multipart 而非 JSON）：单独构造 `FormData`，`title`/`author` 仅在非空时 `append`（服务端对空串默认空、对缺字段也默认空，二者等价）。
- **下载不能走 `request()`**（返回字节而非 JSON）：单独 `fetch`，非 2xx 时解析错误信封抛 `ApiError`，成功时 `res.blob()`。
- 路径用 `encodeURIComponent` 编码 id，防止注入。

### 3.2 `api/books.ts` 纯函数

- `trimMeta(v)`：与 `server/internal/api/books.go: metaField` 一致的 trim。
- `bookMetaError(v)`：镜像服务端「trim 后 ≤ 2000 字符」的唯一边界，前端先校验、避免发出注定被 400 的请求。
- `formatBytes(n)`：字节数 → 可读大小，供列表展示。
- `downloadFilename(book)`：下载文件名，取 `book.filename`，空则回退 `book`。

### 3.3 `stores/books.ts`

state：`books[]`、`loaded`、`busy`、`error`；getter：`count`。

- `refresh()`：拉取列表（登录态）。
- `upload(file, title, author)`：上传并**头插**新书（服务端列表新→旧，本地保持一致）。
- `updateMeta(id, title, author)`：PATCH 后**替换**列表对应项。
- `remove(id)`：DELETE 后从列表过滤。
- `download(id)`：取字节 + 文件名，返回 `{ blob, filename }`；**DOM 下载副作用留在组件**，store 保持无 DOM、可在 Node 单测。

所有动作先 `_requireToken()`（从 `auth` store 取 token），未登录抛错；失败时把 `ApiError.message` 写入 `error` 并 rethrow（与 `auth` store 一致）。

### 3.4 `BooksPanel.vue`

- 头栏新增一个 `#books-btn`（与 `AccountButton` 同层、同 `.ib` 样式、内联 SVG 图标）。
- 弹层 `Teleport` 到 body，样式复用 `--panel/--lift/--fg/--fill2` 变量：
  - 未登录：只显示「登录后可用」提示（UI 门控）。
  - 已登录：上传按钮（隐藏 `input[type=file]`）+ 云端书籍列表（每行 title/author 输入框 + 保存/下载/删除）。
- 描述编辑用 **draft 机制**：`drafts[id]` 本地副本随列表 `watch` 同步，输入只改 draft，点「保存」才 PATCH，避免改到 store 里的权威状态；保存前用 `trimMeta` + `bookMetaError` 前端校验。
- 下载：`store.download()` 拿到 blob → `URL.createObjectURL` + 临时 `<a download>` 触发保存 → `revokeObjectURL`。

## 4. 鉴权与前端约束

- **UI 门控**：未登录时 `BooksPanel` 不渲染上传/列表（只给提示），从入口上阻断。
- **请求门控**：每个 books 方法都带 `Authorization: Bearer <token>`；`_requireToken()` 保证没有 token 不发请求。
- **服务端兜底**：DO-785 已按 `user_id` 隔离、他人/不存在一律 404，前端不做（也做不了）跨用户读取；前端只负责「不越权访问」的体验层与「不裸发请求」的纪律层。

## 5. 关键决策与权衡

- **下载回本机，而非自动并入本地书架**：引擎的本地库（IndexedDB，`src/engine/store.js`）与导入管线（`importFiles`）是命令式引擎的内部实现，`boot()` 未暴露「把 File 导入书架」的公共入口。本卡让下载落到磁盘，用户沿用既有「Add books」导入；「下载后自动上书架」需在引擎暴露导入接口后另卡实现（见 §7）。
- **上传标题/作者后置编辑**：上传只传文件，title/author 在列表行内补填（PATCH），符合服务端「上传可选元数据、之后可改」的契约，也简化上传 UI。
- **draft 而非直接绑 store**：编辑期间不污染权威列表，刷新/换端一致性由「保存才 PATCH、PATCH 成功才回写」保证。
- **Service Worker 不缓存 `/api/*`**：`public/sw.js` 的 cache-first fetch 处理器对同源 GET 一律缓存，首次（上传前）空 `/api/books` 列表会被永久缓存，刷新即读到陈旧空列表（`rd_test` 实测定标）。修复：`pathname.startsWith('/api')` 直接放行（network-only），并 bump `VERSION` 到 `folio-spa-2` 清掉旧缓存；`/api/settings`、`/api/books/:id/content` 一并受益。
- **桌面 API 统一到 `folio://api/`**（dolfly 2026-12-29 指示，随本 PR 落地）：DO-786 的桌面壳原以独立 `api://` 协议供 API，改为挂在应用自身 `folio` 协议下——`protocol.Handle("folio", proxy)` + `apiBase()` 返回 `folio://localhost/api`（Windows 为 `http://folio.localhost/api`）；`proxy.go` 因请求路径已自带 `/api` 前缀而改为**原样转发**。详见 `docs/desktop-mygo.md`。

## 6. 测试策略

Vitest（Node 环境）新增 31 例，共 114 例：

- `test/books-api.test.ts`（8）：客户端 books 方法——列表带 token、multipart 上传（字段、空 title/author 不附）、PATCH 编码 id、DELETE 204、下载返回 Blob、下载/上传错误信封 → `ApiError`。
- `test/books-store.test.ts`（6）：未登录拒绝、refresh 载入、upload 头插、updateMeta 替换、remove 过滤、download 返回字节 + 文件名。
- `test/books-meta.test.ts`（7）：trim、2000 字符边界（含 trim 后测量）、`formatBytes`（B/KB/MB/GB、非有限值钳 0）、`downloadFilename` 回退。
- `test/sw-api-bypass.test.ts`（6）：在最小沙箱里加载真实的 `public/sw.js`，验证 `/api/*` GET 不被 cache-first 应答、非 API 资产仍缓存、非 GET/跨域放行、`VERSION` 已 bump。
- `test/api-base.test.ts`（4）：`apiBase()` 双端基址——纯浏览器 `/api`、自定义协议壳 `folio://localhost/api`、Windows 回环 HTTP `http://folio.localhost/api`、`__mygo` 探测。

Go 侧（`proxy_test.go`、`proxy_blackbox_test.go`）：`folio://localhost/api/*` 原样转发到 `/api/*`、头透传、目标 URL 带路径被忽略、真实 gin 服务端 register/login/me/settings/books 契约、非法 URL 报错。

同时 `test/settings-sync.test.ts` 的假 `Client` 补齐新增 books 方法的 stub（保持类型完备）。

## 7. 遗留与后续

- **下载后自动上书架**：需引擎在 `main.d.ts` 暴露「导入 File」公共方法后，在 `BooksPanel` 的下载流程里直接喂给引擎。
- **上传进度**：当前大文件上传无进度条（fetch 流式进度后续可加）。
- **列表分页/排序**：沿用服务端「新→旧」全量返回；书籍量增大后可加分页。
- **真实浏览器端到端**（上传→S3 可见、换端恢复、鉴权拦截）由 `rd_test`（TO）与 `rd_verify`（PO）执行。

## 8. 验收对照

- 登录后上传书籍文件，成功后云端（S3 + 元数据）可见、换端可恢复：`BooksPanel` 上传 → `POST /books` 落 S3 + 元数据 → 列表 `GET /books` 可见 → 下载 `GET /books/:id/content` 落回本机。✓
- 描述信息修改后同步云端，刷新/换端读回一致：行内 title/author 编辑 → `PATCH /books/:id` → 列表回写；服务端为唯一事实源，刷新重新 `GET` 读回；SW 不再缓存 `/api/*`，刷新不会被陈旧缓存遮蔽。✓
- 未登录不可上传/读取他人书籍：UI 门控 + `_requireToken()` + Bearer token + 服务端按用户隔离。✓
