# Folio 桌面端（MyGo）— 系统设计文档

> 子卡 DO-786「桌面端迁移：Electron → egoist/mygo，内嵌 SPA，避免两套 UI」（父任务 DO-774）。

## 1. 目标与范围

把 Folio 桌面端从 Electron（`desktop/`，旧管道）迁移到 **egoist/mygo**，采用**内嵌前端（web frontend）模式**：桌面壳把 DO-783 产出的 Vue 3 + Vite SPA 打包进桌面应用，桌面端与 Web 端共用同一套 UI，不再维护第二套原生界面。

本卡交付（同一 PR）：

1. **功能实现**：可安装运行的 mygo 桌面产物，内嵌 SPA；桌面端可登录并接入服务端 API（登录 / 设置同步）。
2. **设计文档**：本文，覆盖 mygo 的打包 / 发布 / 更新机制。
3. **单测**：Go 反向代理、SPA API 客户端、设置同步、自动同步监视器。

范围外（对应依赖卡）：书籍上传 / S3（DO-785）、服务端登录与设置接口本身（DO-784，已合并 `dev`）。

## 2. 关键架构决策

### 2.1 单一 UI：内嵌 SPA + 一层 Go 壳

沿用 DO-783 的双层结构（Vue 外壳 + 命令式引擎）。桌面端不在 Go 侧重建任何 UI，而是：

- `mygo.json` 声明 `buildCommand: npm run build`、`frontendDist: dist`、`devUrl: http://localhost:5173`、`devCommand: npm run dev`、`out: build`——mygo 在打包时先跑 `npm run build` 得到 SPA 的 `dist/`，再把它内嵌进二进制。
- `main.go` 只做三件事：`mygo.SetFrontendScheme("folio")`、注册 `folio://` 处理器（`newFolioHandler`，页面 + `/api` 反向代理）、开一个窗口加载 `/`、`App.Run()`。
- 窗口在 macOS/Linux 上以 `folio://localhost` 为源、Windows 上以 `http://folio.localhost` 为源（WebView2），页面内容就是 `dist/index.html`（DO-792 起页面源也统一到 `folio://`，见 §2.2）。

这样 SPA 的渲染、3D 书架、阅读器、面板全部复用，行为与 Web 版一致（验收标准一）。

### 2.2 服务端接入：`folio://` 单一方案，`/api` 子树反向代理

DO-792 起，页面源与 API 统一到应用自身的 `folio` 方案：页面在 `folio://localhost/`、API 在 `folio://localhost/api`（同一 scheme + host，同源），不再用与 App 身份无关的默认 `mygo://` 或通用 `api://`。服务端仍是独立进程，页面无法直连，因此 Go 壳在 `folio://` 方案下用 `newFolioHandler` 分流：`/api/**` 反向代理到 gin 服务端，其余路径回退到内嵌 SPA（`mygo.FrontendFS()`）。

- `mygo.SetFrontendScheme("folio")` 让窗口 URL `/` 解析为 `folio://localhost/`（DO-792 在 `dolfly/mygo` fork 新增的 API，见 §3）。
- `protocol.Handle("folio", newFolioHandler(proxy))` 把 `folio://localhost/api/**` 转给 gin 服务端、其余交给 `protocol.FileServer(mygo.FrontendFS())`。
- `proxy.go` 的 `newAPIProxy(serverURL)` 把请求路径**原样转发**：`folio://localhost/api/auth/login` → `POST {server}/api/auth/login`（路径已自带 `/api` 前缀），即页面仍使用服务端文档里的路由（`/auth/login`、`/me`、`/settings`），与 Web 版共用同一套 API 客户端。
- 服务端地址来自环境变量 `FOLIO_SERVER_URL`，默认 `http://127.0.0.1:8080`（单机部署时本机服务端）。
- 反向代理透明转发 `Authorization` 等请求头，令牌由页面持有、Go 壳不存任何状态。

自定义协议同时解掉两个问题：跨源（CORS）与服务端地址硬编码（页面只认 `folio://localhost/api`，地址只在 `FOLIO_SERVER_URL` 一处配置）。

### 2.3 API 客户端：一处代码，两种基址

`src/api/client.ts` 的 `apiBase()` 按运行环境选基址：

| 环境 | 页面源 | API 基址 |
|---|---|---|
| mygo 桌面（macOS/Linux） | `folio://localhost` | `folio://localhost/api` |
| mygo 桌面（Windows） | `http://folio.localhost` | `http://folio.localhost/api` |
| Web 端 | 自身源 | `/api`（或 `VITE_API_BASE_URL`） |

判定方式：存在注入的 `window.mygo` 运行时即视为 mygo 内；再按页面协议是否为 `http(s)` 区分 Windows 与自定义协议。Web 开发时 `vite.config.ts` 增加 `/api → 127.0.0.1:8080` 的代理，纯浏览器调试也能连本机服务端。服务端契约（错误信封 `{error:{code,message}}`、`POST /auth/login|register`、`GET/PUT /settings`、`GET /me`）与 DO-784 的 `server/docs/design.md` §5 一致，已实测核对。

### 2.4 登录与设置同步

`src/stores/auth.ts`（Pinia）+ `src/components/AccountButton.vue`（头部账号按钮 + 登录/注册/同步弹窗）。

- **会话**：`login/register` 成功后把 `{token,user}` 存入 `localStorage['auth.session']`（刻意不用 `folio.` 前缀，避免被设置同步扫进云端，令牌绝不上传）。启动时 `restore()` 恢复。
- **同步方向**（`src/api/settings.ts` 的 `syncDecision`）：服务端设置非空 → **拉取**（服务端为准，写入本地并 `reload()` 生效）；服务端为空 → **首次上传**本地设置。与 DO-784「整份文档覆盖、客户端持有全量」的契约一致。
- **自动推送**：`src/api/sync-watch.ts` 包装 `localStorage.setItem/removeItem`，引擎写 `folio.*`（排除 `folio.hint.*`/`folio.test.*`，与备份过滤一致）时防抖调用 `pushSettings()`，以 `lastPushed` 快照去重，登录状态下设置即改即传。
- **登出**：先尽力 `pushSettings()` 再清会话。

「书籍」接入依赖 DO-785 的服务端书籍接口；代理与 API 客户端已具备通用性，接口落地后按同一条路径接入即可（见 §7）。

## 3. 打包机制

配置集中在根目录 `mygo.json`（无需 JS/TS 配置求值，避免 `mygo-cli`/`mygo-runtime` 的 npm 版本依赖）：

```json
{
  "name": "Folio", "slug": "folio", "identifier": "com.dolfly.folio",
  "version": "1.1.0",
  "buildCommand": "npm run build", "frontendDist": "dist",
  "devUrl": "http://localhost:5173", "devCommand": "npm run dev",
  "out": "build"
}
```

- `out: build` 与前端输出 `dist` 分开，避免 mygo 的默认输出目录覆盖 SPA 的 `dist/`。
- 图标 `resources/icon.png`（1024×1024，复用原桌面端 `desktop/build/icon-mac.png` 的品牌图标）。
- 版本 `version` 是唯一版本源；发布 / 更新均按它对齐（见 §4、§5）。

**产物**（实测 `mygo build`）：Linux（amd64/arm64）产出可执行文件、`.deb`、`.rpm`、`.tar.gz`（含 `install.sh`）、`PKGBUILD`、`.desktop`、各尺寸图标；Windows（amd64/arm64）产出 `Folio.exe` 与 NSIS 安装包（`-setup-*.exe`，需装 `makensis`）；macOS 产出 `.app` 与 `.dmg`（需 macOS 构建机）。Go 无 cgo，Windows 可由 Linux runner 交叉编译。

**依赖版本（DO-792）**：`go.mod` 用 `replace github.com/egoist/mygo => github.com/dolfly/mygo v1.0.0-beta.18-fix.1`（fork 的 fix 版本，新增 `SetFrontendScheme` / `FrontendFS`，模块路径仍为 `github.com/egoist/mygo`；fork 的 `main` 只镜像上游、`dev` 为发布线）。构建仍用 `go run github.com/egoist/mygo/cmd/mygo@v1.0.0-beta.18 build`——CLI 只是构建编排器（生成 SPA 内嵌代码并编译本树），真正链接进二进制的是经 `go.mod` replace 后的 fork 库；因 fork 保持上游模块路径，无法以 `github.com/dolfly/mygo/cmd/mygo@<版本>` 直接引用 CLI。模板脚手架（`mygo init`）暂不可用：模板要求 `mygo-runtime@^1.0.0-beta.18`，而 npm 上 `mygo-runtime` 最新仅 `1.0.0-beta.17`，故本项目**不依赖** `mygo-runtime`（基址判定用 `window.mygo` 运行时探测，见 §2.3）。

## 4. 发布机制

`mygo build` 支持 `-upload` 把各平台产物上传到 GitHub Release 草稿（`updates.github`）或 S3（`updates.s3`）。本卡先落地**构建管道**（`.github/workflows/desktop-mygo.yml`）：

- `test` job：`go vet` / `go test`（Go 壳）+ `npm lint` / `npm test`（SPA）。
- `build` job：`npm ci` → 装 NSIS → `mygo build -platform "linux/amd64,windows/amd64"` → xvfb 下冒烟启动 Linux 二进制（本机无 GTK/WebKitGTK，运行时验证交由 CI）→ 上传 `.deb/.rpm/.tar.gz/.exe` 为 workflow artifact。

正式对外发布（tag 触发 + 草稿 Release + `-upload`）与代码签名（macOS 公证、Windows 证书）留待后续（见 §7），沿用 mygo 的 `github-actions` 与 `distribution` 文档模板。

## 5. 更新机制

mygo 内置更新器，签名更新清单（`mygo-update.key` 私钥签、应用内验签）后：

- `updates.github`：`mygo build -upload` 把各平台更新清单与产物上传到对应 Release（`tagPrefix` 默认 `v`），应用检查版本、拉取增量或全量更新。
- `updates.s3`：同样机制上传到 S3 bucket。
- 增量更新（delta）从上一已发布 Release 起算，靠 `GITHUB_TOKEN` 读取历史 Release。

本卡**不开启自动更新**（未配置 `updates.*`、未生成签名私钥），打包 / 发布管道先行打通；开启更新的步骤（`gh secret set MYGO_UPDATER_PRIVATE_KEY`、`updates.github` 配置、tag 工作流）作为后续卡。

## 6. 测试与验证

- **Go**（`proxy_test.go`）：`folio://localhost/api/*` 请求路径原样转发到 `/api/*`、`Authorization` 等头透传、目标 URL 带路径时被忽略（不产生二次前缀）、非法 URL 报错。
- **SPA**（`test/api-client.test.ts`、`test/settings-sync.test.ts`、`test/sync-watch.test.ts`）：客户端 URL/方法/头/体、错误信封解析；设置键过滤 / 收集 / 应用、同步方向决策；auth store 拉 / 推 / 去重 / 会话恢复；监视器防抖 / 过滤 / 卸载。
- **端到端核对**（本地实测）：构建并启动 DO-784 服务端，`curl` 验证 `register/login/me/get/put settings` 与错误信封，与客户端实现逐字段一致。
- **构建**：`npm run build`（126 模块）通过；`mygo build` 产出 Linux + Windows 全量产物；`go test ./...`、`npm test`（83 例）、`npm run lint`、`npm run typecheck` 全绿。

## 7. 遗留与后续

1. **书籍接入**：服务端书籍 / S3 接口在 DO-785，落地后按 `folio://api/` 同路径接入（API 客户端与代理已就绪）。
2. **自动更新与签名**：生成 `mygo-update.key`、配置 `updates.github`、macOS 公证与 Windows 代码签名（§4、§5）。
3. **旧 Electron 桌面端**：`desktop/` 与 `desktop.yml` 仍保留但已停用（本卡未触发其路径过滤）；mygo 方案验收后可整体移除，作为独立清理卡。
4. **GUI 冒烟**：本机无 GTK 4 / WebKitGTK 6.0，桌面窗口的运行时验证依赖 CI 的 xvfb 冒烟步骤；本机只验证到「产物可安装 + 二进制可编译 + SPA 可构建」。
