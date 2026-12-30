# Folio 发布流水线 — 系统设计文档

> 子卡 DO-798「以 SPA 分支发布第一个 release 版本 v0.1.0」。范围定稿：从 `dev` 集成分支发版；统一版本号 `0.1.0`；二进制 release 产物 = server 二进制 + 桌面安装包（deb / rpm / tar.gz / exe）；镜像 = server 镜像（gin，含 SPA 静态托管），推 GHCR `ghcr.io/dolfly/folio`。

## 1. 目标与范围

为 folio 建立第一条 release 发布流水线：一条 tag / 手动触发的 GitHub Actions 工作流，产出

1. git tag `v0.1.0` + GitHub Release（server 二进制 + 桌面安装包 + `SHA256SUMS.txt`）；
2. Docker 镜像 `ghcr.io/dolfly/folio:0.1.0`（同时打 `v0.1.0` 与 `latest`）；
3. 全组件版本号一致：`package.json` / `mygo.json` / 镜像 tag / Release 标题 / server `--version` 均为 `0.1.0`。

本卡交付（同一 PR）：`release.yml` + `Dockerfile` + 版本注入 + 设计文档（本文）+ 单测。

范围外（后续卡）：自动更新与代码签名（沿用 `docs/desktop-mygo.md` §7）、旧 Electron 桌面端的清理、macOS 产物（mygo 需 macOS 构建机）。

## 2. 版本模型：单一事实源

版本号是发布链路里最容易漂移的点。本设计把**git tag（或手动输入的版本）定为唯一事实源**，并让工作流在跑任何构建前，先用 `scripts/release-version.mjs` 把它与仓库里已提交的组件版本逐一对齐：

| 组件 | 版本来源 | 注入方式 |
| --- | --- | --- |
| SPA | `package.json` `version` | 提交时写死 `0.1.0`，`version` job 校验 |
| 桌面 | `mygo.json` `version` | 提交时写死 `0.1.0`，mygo 构建时读取，产物名随之对齐 |
| server 二进制 | `main.version`（`server/cmd/server/main.go`） | 构建时 `-ldflags "-X main.version=$VERSION"` |
| 镜像 tag | 工作流变量 `$VERSION` | `ghcr.io/dolfly/folio:${VERSION}` 等 |
| Release 标题 / tag | 工作流变量 `$VERSION` | `gh release create "v${VERSION}" --title "Folio ${VERSION}"` |

`scripts/release-version.mjs` 的 `check` 子命令：规范化版本（去 `v` 前缀、校验 semver）→ 比对 `package.json`、`mygo.json` → 任一不一致即非零退出，让发布在构建前失败，而不是发出一套号不对的产物。

## 3. 发布工作流（`.github/workflows/release.yml`）

触发：`push` 到 `v*` tag（常规路径），或 `workflow_dispatch` 手动给版本号。

```
version ──┬── server  ──┐
          ├── desktop ──┼── release
          └── image  ───┘
```

- **version**：解析 tag / 输入 → 校验 semver → 比对 `package.json`、`mygo.json` → 输出 `version`。
- **server**：`go vet` + `go test -race` → `go build -ldflags "-X main.version=$VERSION"` → 跑 `folio-server --version` 断言输出等于 `$VERSION` → 传 artifact `folio-server-linux-amd64`。
- **desktop**：`npm ci` → 装 NSIS → `mygo build -platform "linux/amd64,windows/amd64"`（版本读 `mygo.json`）→ 传 `folio-desktop-linux-amd64`（deb/rpm/tar.gz）与 `folio-desktop-windows-amd64`（exe）。
- **image**：`docker buildx` 多阶段构建（见 §4）→ push GHCR 三个 tag（`${VERSION}` / `v${VERSION}` / `latest`）。
- **release**：下载全部 artifact → `sha256sum` 生成 `SHA256SUMS.txt` → `gh release create "v${VERSION}" --target $GITHUB_SHA`（tag 触发时 tag 已存在；手动触发时由 `gh release create` 在目标 commit 上补建 tag）。

权限按最小化拆分：顶层 `contents: read`；`image` 加 `packages: write`；`release` 加 `contents: write`。

## 4. Docker 镜像（`Dockerfile`）

三阶段构建，最终镜像只含一个静态二进制 + SPA 静态资源：

1. **spa**（`node:24-alpine`）：`npm ci` → `npm run build` → 产出 `dist/`。
2. **server**（`golang:1.27-alpine`）：`go mod download` → `CGO_ENABLED=0 go build -ldflags "-s -w -X main.version=$VERSION"`（`modernc.org/sqlite` 纯 Go，无 CGO，产出静态二进制）。
3. **runtime**（`alpine:3.21`）：`ca-certificates` + 二进制 + `dist/` 拷入 `/app/static`，设 `FOLIO_STATIC_DIR=/app/static`、`FOLIO_ADDR=:8080`，以 `USER 65534` 非特权运行。

一个容器即完整 Web 部署：gin 在 `/api/*` 服务 API，`/` 服务 SPA（见 §5）。`.dockerignore` 排除 `.git`/`node_modules`/`dist`/`build`/`desktop`/`docs` 等，构建上下文只含必要源码。

## 5. server 的 SPA 静态托管

server 此前只挂 `/api` 路由（桌面壳自己内嵌 SPA，Web 端靠外部静态托管）。本卡给 gin 增加**可选**静态托管，空配置时行为不变：

- `config.Load()` 新增 `FOLIO_STATIC_DIR`（默认空）。为空 = 纯 API 模式（桌面壳路径，不改行为）。
- `api.NewServer(...).WithStaticDir(dir)` 设置目录；`Router()` 在目录非空时 `mountStatic`。
- `mountStatic` 挂 `NoRoute`：命中真实文件（asset/font/icon）→ 直接返回；否则回退 `index.html`（history 模式深链由前端路由解析）；`/api/**` 未命中路由**始终**返回 JSON 404，绝不给 HTML，避免误调的 API 拿到页面。
- `server/cmd/server/main.go` 增加 `--version`：打印 `main.version`（默认 `dev`，`-ldflags` 注入 `0.1.0`）后退出。

## 6. 测试与验证

- **Go**（`server/internal/api/static_test.go`）：`/` 返回 `index.html`；深链 `/shelf`、`/books/abc` 回退 `index.html`；真实文件 `/assets/app.js` 原样返回；`/api/does-not-exist` 保持 JSON 404 且非 HTML。
- **Go**（`server/cmd/server/main_test.go`）：钉住 `version` 变量名与默认值 `dev`，防止 `-ldflags -X main.version` 与符号名漂移。
- **TS**（`test/release-version.test.ts`）：版本规范化（去 `v`、去空白、prerelease、非法值、前导零、裸 `v`）与漂移检测（单边/双边不一致）。
- **CI 内联自检**：`server` job 的「Verify the injected version」步跑 `folio-server --version` 断言输出 == 期望版本。
- **本地自测**：`go vet` / `go test`（server）+ `npm run lint` / `npm run typecheck` / `npm test` / `npm run build`（SPA）。

## 7. 验收标准对照

| 验收项 | 落地位置 |
| --- | --- |
| 触发 release 产出 tag `v0.1.0` + Release + 镜像 tag `v0.1.0` | `release.yml` 的 `release` / `image` job |
| `package.json` / `mygo.json` / 镜像 tag / Release 标题 / 二进制 `--version` 全为 `0.1.0` | §2 版本模型 + `version` job 校验 + `server` job `--version` 断言 |
| 镜像可 `docker run` 启动并响应 | `Dockerfile` 多阶段构建 + 单进程托管 SPA 与 API（运行时验证交 `rd_test` / `rd_deploy`） |
| 二进制可启动（server）/ 可安装启动（desktop） | server 静态二进制；desktop 沿用 `desktop-mygo.yml` 已验证的 mygo 打包路径 |

## 8. 遗留与后续

1. **自动更新与签名**：`mygo-update.key`、`updates.github`、macOS 公证 / Windows 代码签名，见 `docs/desktop-mygo.md` §4/§5。
2. **macOS 产物**：需 macOS 构建机；本卡只出 Linux + Windows 桌面产物（与既有 `desktop-mygo.yml` 一致）。
3. **镜像运行验证**：构建与 push 在本卡落地；`docker run` 起服（含 `FOLIO_JWT_SECRET`）由 TO / KO 在 `rd_test` / `rd_deploy` 验证。
4. **旧 Electron 管道**（`desktop/` 与 `desktop.yml`）：仍停用保留，独立清理卡处理。
