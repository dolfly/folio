# Folio 书籍资产/转换内容/书级设置/索引后台云同步 — 设计文档

> 子卡 DO-888（父任务 DO-886）。本卡建立可恢复、可去重、可增量的书籍云同步领域模型与后台同步链路：原始文档、转换内容、书级设置/阅读位置/书签批注/封面，以及稳定索引标识。服务端数据模型 + API 与客户端同步引擎并行交付；多设备集成验证归 TO，生产迁移与发布归 KO。

## 1. 目标与范围

- 开启云同步后，书籍元数据、书级设置、阅读位置、书签、批注、原始/转换资产在后台自动同步，换端登录同账号可恢复。
- 云端用稳定 `client_book_id` + `fingerprint` 识别同一本书，不重复创建无映射副本；软删除墓碑防止旧设备「复活」。
- 用户级设置继续走 `/api/settings`；书级设置跟随书籍，不与全局扁平文档混在一起造成覆盖。
- 所有 book/state/asset 接口按用户隔离；跨用户访问返回 404，不泄露存在性。
- 大文件按需上传/下载，串行队列 + 有界退避重试，不阻塞阅读主流程，不产生无限重试风暴。

非本卡范围：云端多人协作/共享书库、DRM/端到端加密、服务端全文语义检索、生产迁移与 S3 旧对象清理（KO）、UI 入口与云同步开关（DO-887）。

## 2. 身份与匹配

- **`client_book_id`**：本地书的稳定标识，直接复用现有本地书 ID（`b<timestamp><random>`，即 `meta.id`）。设备内稳定、跨端由用户登录同一账号关联；服务端以 `(user_id, client_book_id)` 幂等 upsert。
- **`fingerprint`**：内容指纹 `sha256:<size>`（字节级 SHA-256 + 长度），用于去重和「同一内容」判断；不参与盲合并——用户显式导入的不同书即使指纹相同也保持各自 `client_book_id` 独立。
- 旧上传路径（`POST /api/books`）创建的行 `client_book_id` 为空，**不自动关联设备**；同步路径（manifest upsert）只认带 `client_book_id` 的行。二者共存、互不干扰。

### 2.1 幂等与复活防护

- 同一 `(user_id, client_book_id)` upsert 幂等：只更新元数据，不新建行。
- 软删除墓碑终态化：一旦 `deleted_at` 非空，后续来自旧设备的普通 upsert **不清除墓碑**（`ON CONFLICT ... DO UPDATE` 不触碰 `deleted_at`），因此被删除的书不会复活。
- 用户删除后重新导入会生成**新的**本地书 ID（新 `client_book_id`）→ 新行，天然不冲突。
- 墓碑清理策略不在本卡，另卡处理。

## 3. 数据模型

迁移 `server/internal/database/migrations/0003_booksync.sql`：

```sql
ALTER TABLE books ADD COLUMN client_book_id TEXT NOT NULL DEFAULT '';
ALTER TABLE books ADD COLUMN fingerprint     TEXT NOT NULL DEFAULT '';
ALTER TABLE books ADD COLUMN source          TEXT NOT NULL DEFAULT '';
ALTER TABLE books ADD COLUMN sync_state      TEXT NOT NULL DEFAULT 'synced';
ALTER TABLE books ADD COLUMN deleted_at      TEXT;  -- 软删除墓碑

-- 部分唯一索引：只有真实 client_book_id 才要求每用户唯一，旧行空 id 不冲突
CREATE UNIQUE INDEX idx_books_user_client
  ON books(user_id, client_book_id) WHERE client_book_id != '';
CREATE INDEX idx_books_user_fingerprint ON books(user_id, fingerprint);

-- 每本书一行，三个 JSON 文档，客户端字段级合并
CREATE TABLE book_state (
  book_id       INTEGER PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
  settings      TEXT NOT NULL DEFAULT '{}',
  reading_state TEXT NOT NULL DEFAULT '{}',
  annotations   TEXT NOT NULL DEFAULT '{}',
  updated_at    TEXT NOT NULL DEFAULT (strftime(...))
);

-- 资产修订：服务端生成 s3_key 与 revision，客户端不得选路径
CREATE TABLE book_assets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
  mime_type TEXT, size_bytes INTEGER, sha256 TEXT, s3_key TEXT,
  created_at / updated_at ...
);
CREATE UNIQUE INDEX idx_book_assets_kind_rev ON book_assets(book_id, kind, revision);
```

要点：

- **资产分层**（`kind` 白名单）：`original`（原始文档）、`converted_pdf`（排版后 PDF）、`source`（TXT/EPUB 输入，若与 original 等价不重复）、`typeset_map`（排版 map）、`cover` / `own_cover`、`full_text`（分页全文，供检索与朗读冷启动）。`thumbnails` 第一阶段不同步（体积/成本待评估）。
- **索引与检索**：数据库保存 `title/author/filename/fingerprint/client_book_id/page_count(经 size/asset 间接)/size/updated_at/deleted_at` 轻量可查字段；第一阶段**不引入 FTS5**（生产 SQLite 编译选项不确定），客户端检索仍在本地，服务端只存/查轻量字段。`full_text` 作为资产同步，不塞进 `user_settings`。
- **时间戳**统一 RFC3339 UTC 文本，`updated_at` 即版本号。

## 4. S3 键布局

资产键由服务端派生，客户端永不指定键：

```
books/<sha256(user_id:book_id)>/assets/<kind>/<revision>
```

- 与现有原始文件键 `books/<sha256(user_id:object_id)>` 同属 `books/` 前缀，但通过 `sha256(user_id:book_id)` 绑定归属，**不暴露顺序自增 id 与 user_id**（沿用 DO-785 的纵深防御）。
- `revision` 服务端自动递增（同 kind 再传 → 新修订），客户端凭 `sha256`/`sizeBytes` 判重，避免重复上传产生无谓修订。
- 静态发布资产与用户书籍对象严格区分，`books/` 前缀对象不得当临时 hash 资产批量删除（与验收「明确不做」一致）。

## 5. API 契约

统一错误信封 `{ "error": { "code", "message" } }`，全部需 `Authorization: Bearer <jwt>`，跨用户一律 404。

| 方法 | 路径 | 说明 | 成功 |
| --- | --- | --- | --- |
| GET | `/api/books/sync/manifest` | 拉取同步清单（含墓碑），供增量匹配 | `200 { books: [...] }` |
| PUT | `/api/books/sync/manifest` | 批量幂等 upsert / 软删除 | `200 { books: [...] }` |
| GET | `/api/books/:id/state` | 读三份书级状态文档 | `200 { settings, readingState, annotations, updatedAt }` |
| PUT | `/api/books/:id/state` | 全量替换三份文档 | `200` |
| PATCH | `/api/books/:id/state` | 顶层字段级合并（只改提供项） | `200` |
| GET | `/api/books/:id/assets` | 列出资产修订（含 sha256） | `200 { assets: [...] }` |
| PUT | `/api/books/:id/assets/:kind` | multipart 上传，服务端算 sha256/revision/key | `201 { asset }` |
| GET | `/api/books/:id/assets/:kind[?revision=N]` | 下载资产字节 | `200`（bytes） |

manifest 输入：

```json
{ "books": [
  { "clientBookId": "b123", "fingerprint": "sha256:size", "title": "…",
    "author": "…", "filename": "…", "mimeType": "…", "sizeBytes": 123, "source": "pdf" },
  { "clientBookId": "b456", "deleted": true }
] }
```

- `deleted: true` → 软删除墓碑；`client_book_id` 必填，`sizeBytes ≥ 0`，各文本字段有上限（manifest ≤ 500 条/次，asset ≤ 250MB，state 文档 ≤ 2MB）。
- 旧 `/api/books`（上传/列表/PATCH/DELETE/content）与 `/api/settings` 保持兼容；同步创建的书的 `s3_key` 为空，`GET /api/books/:id/content` 回退到最新 `original` 资产。

## 6. 同步协议与冲突

客户端引擎 `src/sync/`（纯函数 + 注入依赖，Node 可单测）：

1. **变更检测**：本地 `listLocalBooks()` 产出 `LocalBookManifest`（含 `updatedAt` 本地修改时间），与服务端 manifest 做 `diffManifests()`。
2. **先清单后资产**：先 `PUT /sync/manifest`（幂等），再按需上传/下载大 blob；资产用 `Outbox` 串行队列，避免并发打爆浏览器/服务端/S3。
3. **增量与判重**：`fingerprint(sha256:size)` 与已有资产 `sha256`/`sizeBytes` 一致则跳过上传，避免每次同步都新建修订。
4. **重试与退避**：`Outbox` 串行 drain，失败按 `baseDelay * 2^n` 退避、封顶 `maxDelay`、最多 `maxRetries` 次后放弃并上报状态事件——不会无限重试。

### 6.1 合并规则（写死在 `src/sync/merge.ts`）

| 数据 | 规则 |
| --- | --- |
| 书级设置 | 整文档 last-write-wins（第一阶段可接受，UI/文档明示） |
| 阅读位置 | 整文档 last-write-wins |
| 书签 | 按书签 `id` 集合合并，同一 id 取 `updatedAt` 较新者 |
| 批注 | 按 mark key（`<page>` / stroke id）集合合并；同 key 冲突取本地值（第一阶段简化，完整 per-mark 时间戳另卡） |

- 删除用软删除墓碑，旧设备同步后被要求本地删除，不复活（见 §2.1）。

## 7. 安全与隔离

- 每个 handler 从 JWT 取 `uid`，查询恒带 `user_id`；`:id` 路由 `WHERE id=? AND user_id=?`，不存在/他人/非法 id 一律 404。
- 资产键服务端生成，客户端不能传任意 S3 key；下载同样先校验所有权再按 `s3_key` 取对象。
- 凭据只走 `rc` alias（密钥不落代码/命令行/日志）。

## 8. 迁移与回滚

- 迁移为**增量 ALTER/CREATE**，随服务启动幂等执行（`schema_migrations` 记录版本）。
- 新列带默认值、新表独立，**不改写旧数据**；回滚 = 回退代码版本即可（新列/新表留在库中无害），或手动 `DROP` 三张新对象并删除 `0003` 记录。
- 生产迁移前备份 SQLite（KO 执行，本卡不授权生产写）。

## 9. 测试

- 服务端 `internal/api`：manifest 幂等 upsert、墓碑不复活、state 往返与 PATCH 合并、asset 修订/下载/内容回退、跨用户 404 隔离、非法输入。
- 客户端 `test/sync-*.test.ts`：fingerprint、manifest diff（推/拉/墓碑/时间戳）、merge 规则、outbox 串行/退避/封顶/放弃、引擎推拉与资产判重。
- 命令：`go test ./...`、`go vet ./...`、`npm run typecheck`、`npm test`、`npm run build`、`npm run lint`。

## 10. 已知限制

- 无 FTS5 服务端全文检索（见 §3）；`full_text` 仅作为资产同步，检索仍在客户端。
- 批注同 key 冲突取本地值（无 per-mark 时间戳）；书级设置/阅读位置为整文档 LWW。
- 墓碑清理、`thumbnails` 同步、与 DO-887 的 UI 开关/状态面板联调不在本卡。
- 同步引擎为可注入接口的库形态；IndexedDB 实配器与设置面板「云端同步」分区的接线随 DO-887 联调完成。
