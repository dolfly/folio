# Folio 账号与云同步入口迁入设置 — 设计文档

> 子卡 DO-887「登录注册与云同步入口迁入设置」（父任务 DO-886）。
>
> 落地顺序按父卡 DO-886 确认方案执行：DO-890（i18n，PR #31）已先行合并进 `spa`；本卡基于 `spa`+i18n 实现，所有用户可见文案走 `src/i18n` 的 `t()`/`useI18n()` 词条，不硬编码中文。

本卡把账号与云同步从顶栏常驻能力收敛到「设置 → 云端同步」分区：顶栏不再有账户按钮，新增默认关闭的「启用云端同步」开关；未开启时不登录打扰、不发起任何 `/api/auth`、`/api/settings`、`/api/books` 请求。书籍资产/转换内容的完整云同步数据面归 DO-888，页内朗读归 DO-889，不在本卡。

## 1. 目标与范围

1. 顶栏移除 `AccountButton`；账户、登录/注册、云同步开关、同步状态、立即同步、退出登录全部进入设置的「云端同步」分区。
2. 新增「启用云端同步」开关，默认关闭。
   - 关闭：只显示能力说明和开关，不弹登录框，不发账户/云端请求。
   - 启用：未登录先出现登录/注册；登录成功后 auth store 内部执行首次 pull/merge/push（`auth._auth` → `syncNow`）。
   - 已登录但开关关闭：不自动同步。
3. 设置面板内可见：开关、当前用户、最后同步时间、错误状态；提供「立即同步」与「退出登录」。
4. 关闭云同步或退出登录后本地能力（书籍/设置/朗读/备份）不受影响，`sync-watch` 不再触发网络同步。

非本卡范围：书籍资产云同步（DO-888）、页内朗读（DO-889）、i18n 全量替换（DO-890）、服务端改动与生产部署。

## 2. 状态模型

两个相互独立的本地状态，避免把开关本身当普通同步设置造成循环：

| 键 | 含义 | 是否被同步 |
| --- | --- | --- |
| `cloudSync.enabled`（`'1'` / 缺失） | 用户是否开启云端同步 | **否**（不在 `folio.*` 前缀下，`collectSettings` 永远扫不到） |
| `auth.session` | 登录 token + 用户 | 否（沿用既有约定，token 永不进设置同步） |

`src/stores/cloudSync.ts` 用独立的 `StorageLike` 依赖注入（`__setCloudSyncDepsForTesting`），与 `auth.ts` 同构，Node 单测无需 DOM。`canSync(enabled, loggedIn)` 是唯一网络同步准入点，`main.ts` 的冷启动同步与防抖推送都经它判断。

## 3. 同步准入与生命周期

`main.ts` 启动顺序：

```
auth.restore()        // 从 auth.session 恢复 token，无网络
cloud.restore()       // 从 cloudSync.enabled 恢复开关，默认关
if (canSync(cloud.enabled, auth.isLoggedIn)) auth.syncNow()  // 冷启动唯一网络点
watchSettings(localStorage, () => { if (canSync(...)) auth.pushSettings() })
```

- 默认关闭：冷启动零请求，`watchSettings` 回调直接返回（改设置不推）。
- 关闭开关但仍有 token：保留会话、不推送、不拉取。
- 退出登录：`auth.logout()` 尽力 flush 后清除 `token/user/lastPushed/lastSyncedAt` 与 `auth.session`。

**会话保留策略**：关闭开关保留会话但不同步；退出登录清除会话。`auth.lastSyncedAt` 在 `syncNow`/`pushSettings` 成功后置为 `Date.now()`，退出时清空，供面板展示「上次同步」。

## 4. 设置面板接入（挂载点桥）

引擎 `openSettings()` 的 `data-pane="app"` 内新增一节：

```html
<section><h3>${t('cloudSync.title')}</h3><div id="cloud-sync-mount"></div></section>
```

引擎在 `openPanel(mode)` / `closePanel()` 末尾回调 `this.app.onPanelModeChange(mode | null)`；`LibraryView` 挂上钩子，把 `store.settingsOpen = mode === 'settings'` 写入 app store，再用 Vue `<Teleport v-if="store.settingsOpen" :key="store.settingsMount" to="#cloud-sync-mount">` 把 `CloudSyncPanel` 装入占位点。这样：

- 面板打开/关闭、切换到其他面板都会正确挂载/卸载 Vue 组件（清理监听器，无泄漏）。
- 不破坏 `#settings-btn` 的开合逻辑与 `data-i` 图标体系。
- 引擎保持纯 JS，不反向依赖 Vue 运行时。
- **重挂载 key**：`app.store` 的 `setSettingsOpen(true)` 每次递增 `settingsMount`，作为 `<Teleport>` 的 `:key`。引擎在切换语言等场景下用 `innerHTML` 重建面板 body（`panelRebuild()` → `openSettings()`），会替换旧的 `#cloud-sync-mount` 节点；重复的 `'settings'` 事件携带相同的 `true`，若不递增 key，Teleport 会复用旧的（已脱离文档的）目标节点导致分区内容消失（TO 实测缺陷）。递增 key 强制 Teleport 重挂载、重新 `querySelector` 解析新节点。

`BooksPanel` 云端入口改为 `v-if="cloud.enabled"`，未开启时隐藏（满足「未启用时隐藏云端入口」），登录态缺失时提示去「设置 → 云端同步」登录；其 `books.refresh()` 仍只在打开弹层且已登录时触发，冷启动不请求云书库。

## 5. 模块划分

| 文件 | 变更 |
| --- | --- |
| `src/stores/cloudSync.ts` | 新增：开关 store + `canSync` 准入 + 测试注入 |
| `src/components/CloudSyncPanel.vue` | 新增：设置内的账户/同步 UI（i18n 文案 `t()`、`role="switch"`、`aria-*`） |
| `src/stores/auth.ts` | `lastSyncedAt` 状态，登录/同步置位、退出清空 |
| `src/stores/app.ts` | `settingsOpen` + `settingsMount` 状态（重挂载 key） |
| `src/main.ts` | 冷启动与 watcher 按 `canSync` 门控 |
| `src/engine/ui-panel.js` | 设置内云端同步占位节 + `onPanelModeChange` 回调 |
| `src/engine/main.d.ts` | `FolioApp.onPanelModeChange` 可选声明 |
| `src/views/LibraryView.vue` | 移除 `AccountButton`，接钩子 + Teleport |
| `src/components/BooksPanel.vue` | 入口按开关隐藏 + 未登录引导文案 |
| `src/components/AccountButton.vue` | 删除（被 CloudSyncPanel 取代） |

所有网络请求仍经 `src/api/client.ts`（`ApiError`），组件内不散落 `fetch`。

## 6. 测试

`test/cloud-sync.test.ts` 覆盖：开关默认关/恢复/持久化/不被设置同步扫到、`canSync` 四象限、登录后才首次同步、`lastSyncedAt` 置位与退出清空、退出登录清除会话。组件交互（设置面板开合、登录表单、开关切换）依赖真实 DOM，由浏览器手测 + PR 录屏证据覆盖（测试环境为 Node，未引入 jsdom/happy-dom）。

## 7. i18n 接入

- 本卡文案全部走 DO-890 提供的 `src/i18n`：`CloudSyncPanel.vue` 与 `BooksPanel.vue` 用 `useI18n()`/`t()`，引擎设置面板用 `tf()`（`t('cloudSync.title')`）。
- 新增 `cloudSync` 命名空间（`title`/`enable`/`disabledHint`/`signInHint`/`currentUser`/`lastSync`/`neverSynced`/`synced` 等）落在 `src/i18n/locales/{zh-CN,en-US}.ts`，由 `test/i18n-locales.test.ts` 的 parity 校验保证两语言词条齐全。
- 登录/注册/同步等动作复用既有 `account.*` 词条（`signIn`/`createAccount`/`name`/`password`/`syncNow`/`signOut`/`syncFailed` 等），不重复造词条。
- `cloudSync.enabled` 仍作为独立本地键（非 `folio.*`，不被 `collectSettings` 扫描），不受 i18n 的 `LANGUAGE_KEY = 'folio.language'` 影响，二者无冲突。

## 8. 已知限制与后续

- 书籍资产/转换内容云同步不在此卡，`BooksPanel` 仅保留既有上传/描述/下载能力。
- 未做真实浏览器 E2E；由 TO/PO 在 `rd_test` 后续按验收清单验证。
