# Folio

3D 书架与阅读器：把你自己书柜里的 PDF / EPUB / TXT / Markdown 摆进三维书架，翻页、手写批注、高亮、离线阅读。纯前端静态 PWA（`index.html` + `js/` / `css/` / `sw.js` / `manifest.webmanifest`）+ Electron 桌面壳（`desktop/`），**无服务端**。

- 上游：[proclus381/folio](https://github.com/proclus381/folio)（GPL-3.0）
- 本仓库：`dolfly/folio`，上游的协作 fork

## 分支策略

| 分支 | 用途 | 约定 |
| --- | --- | --- |
| `main` | 上游镜像同步 | 跟踪上游 `proclus381/folio` 的 `main`，只做镜像同步，不直接提交 fork 自有改动 |
| `dev` | fix 开发与发布 | fork 自有功能开发与 fix 发布，发版、打 tag 均在此分支 |

## 资源与入口

- 静态资源 / 用户上传资源：经 `rc` 在 fnnas 上管理 `folio` bucket，外网域名 `folio.s3.cofire.cn`（配 CORS）
- 公开访问入口：`folio.n.cofire.cn`（ngxmcp 代理 + 跨域；纯前端静态站点，不启用服务端 / docker compose 部署）

## 版本号规范

沿用 multica 项目的版本号规范：`vX.Y.Z-fix.N`

- 基础版本号跟随上游 `vX.Y.Z`（如 `v1.0.3`）
- fork 的 fix / patch 发布使用 `vX.Y.Z-fix.N`（如 `v1.0.3-fix.1`），标记为 prerelease，不占 Latest

## 上游同步机制

`main` 只做上游镜像同步；fork 自有改动一律进 `dev`，经 PR 合并。

```bash
git remote add upstream https://github.com/proclus381/folio.git
git fetch upstream
git checkout main
git merge --no-ff upstream/main   # 保留分叉历史，便于回溯
git push origin main
```

## 桌面发布

桌面端（`desktop/`）为 Electron 壳，沿用上游发布机制：新增版本说明 `desktop/releases/<version>.md`（如 `1.0.3-fix.1.md`）后，由 GitHub Actions（`.github/workflows/desktop.yml`）构建 win / mac / linux 安装包并发布 GitHub Release；版本号由发布流程注入（`package.json` 内 `version` 为占位 `0.0.0`）。

## License

GPL-3.0，见 [LICENSE](LICENSE) 与 [COPYRIGHT](COPYRIGHT)。
