# folio 书籍上传 + 描述同步 + S3 设计文档（DO-785）

本卡在「服务端」子卡（DO-784，gin + sqlc + sqlite 骨架）之上新增书籍能力：书籍文件上传/下载、书籍描述信息（title/author 元数据）云端同步、文件落 S3。鉴权复用 DO-784 的 JWT Bearer 中间件。

## 1. 目标与范围

- 书籍文件上传 → 落 fnnas `folio` 桶（S3），下载可回读且内容一致。
- 书籍描述信息（`title` / `author`）修改后云端同步，换端/刷新可恢复。
- 权限隔离：未登录不可上传/读取；任何用户只能读写自己的书籍。

非本卡范围：前端 SPA 接入（DO-783 已完成前端，具体 API 对接随 DO-786 或后续联调）、桌面端（DO-786）、部署与构建产物（KO）。

## 2. 上传流程

```
客户端                     folio server                         S3 (fnnas/folio)
  │  POST /api/books (multipart: file + title? + author?)          │
  │ ─────────────────────────────►                                 │
  │                              1. 鉴权（Bearer JWT → userID）     │
  │                              2. 打开 file，嗅探 Content-Type    │
  │                              3. 生成对象键 books/<sha256(uid:objectID)>   │
  │                              4. ── rc pipe <alias>/<bucket>/<key> ──► 落桶
  │                              5. INSERT books 行（元数据）        │
  │ ◄──── 201 { book } ──────────                                  │
```

要点：

- 上传为 **multipart/form-data**，`file` 必填，`title`/`author` 可选（未填默认空串）。
- **Content-Type 以服务端嗅探为准**：读取前 512 字节用 `http.DetectContentType`（PDF→`application/pdf`、EPUB→`application/zip`、TXT→`text/plain`）；嗅探不出时回退到客户端声明的 `Content-Type`，再不行回退 `application/octet-stream`。嗅探后 `Seek(0)` 复位再流式上传，不重复读。
- **先落 S3、再写 DB**；若 DB 写入失败，尽力删除刚上传的对象（避免孤儿），客户端可安全重试。

## 3. S3 键布局

对象键（bucket 相对路径）：`books/<64 hex sha256>`，即 `sha256("<user_id>:<object_id>")` 的十六进制，例如 `books/7f2a…`（64 字符）。`object_id` 是上传时生成的 32 hex 随机标识。

- 键只含 `books/` + 一个 sha256 摘要，**不暴露顺序递增的书籍 id，也不暴露 user_id**（原先 `books/<uid>/<rand>` 会明文带出 user_id）。
- `object_id` 随机、sha256 单向：即使知道某本书的 id，也无法枚举出对象键（在权限校验与 CDN 不缓存之外再加一层纵深防御）。
- 凭据只走 `rc` alias（`fnnas`，endpoint `https://s3.cofire.cn`），服务端只持有 alias 名 + bucket 名，**密钥不落命令行、不落代码、不落日志**。
- 元数据（title/author/filename/mime/size）存 SQLite `books` 表，S3 只存原始文件字节；`s3_key` 是二者之间的外键。

### 3.1 存量键迁移

从旧版 `books/<uid>/<rand>` 升级时，服务启动会跑一次**幂等、尽力而为**的键迁移（`database.RekeyBooks`）：对每条仍为旧格式的 `s3_key`，把对象先复制到新键 `books/<sha256(uid:rand)>`，再改写 DB 行，最后删旧对象。

- **不丢书**：复制成功并改写 DB 之前绝不删除旧对象；对象缺失或复制失败则保留原键原对象并记录日志，不中断启动。
- **幂等**：已在新格式的键不会再被当作旧键处理，重复启动无副作用。

## 4. 鉴权与权限隔离

- 全部 `/api/books*` 挂在鉴权组下，复用 DO-784 的 `auth.TokenManager.Middleware()`。
- 每个 handler 从 gin context 取 `auth.UserID(c)`，查询永远带 `user_id` 条件。
- `:id` 路由用 `WHERE id = ? AND user_id = ?`，不存在/非本人/非法 id 一律返回 **404**（而非 403），避免探测他人书架。
- 下载同样先做所有权校验，再按 `book.s3_key` 取对象，绝不信任客户端提供的键。

## 5. 数据模型

```sql
books (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title      TEXT NOT NULL DEFAULT '',
  author     TEXT NOT NULL DEFAULT '',
  filename   TEXT NOT NULL DEFAULT '',   -- 原始文件名（下载 Content-Disposition）
  mime_type  TEXT NOT NULL DEFAULT '',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  s3_key     TEXT NOT NULL,              -- books/<sha256(uid:object_id)>
  created_at / updated_at  -- RFC3339 UTC 文本
);
CREATE INDEX idx_books_user_id ON books(user_id);
```

迁移为 `internal/database/migrations/0002_books.sql`，随服务启动幂等执行（复用 DO-784 的迁移机制）。

## 6. API 契约

统一错误信封沿用 `{ "error": { "code", "message" } }`。以下均需 `Authorization: Bearer <jwt>`。

| 方法 | 路径 | 说明 | 成功 |
| --- | --- | --- | --- |
| POST | `/api/books` | multipart 上传（`file` 必填，`title`/`author` 可选） | `201 { book }` |
| GET | `/api/books` | 本人书籍列表（新→旧） | `200 { books: [...] }` |
| GET | `/api/books/:id` | 单本书元数据 | `200 { book }` |
| PATCH | `/api/books/:id` | 更新描述信息 `{ title?, author? }`，未提供字段保持原值 | `200 { book }` |
| DELETE | `/api/books/:id` | 删对象 + 删行 | `204` |
| GET | `/api/books/:id/content` | 下载文件字节 | `200`（bytes） |

`book` 对象（对外不含 `s3_key`/`user_id`）：

```json
{ "id": 1, "title": "...", "author": "...", "filename": "x.pdf",
  "mimeType": "application/pdf", "sizeBytes": 123, "createdAt": "...", "updatedAt": "..." }
```

错误路径：

- `401 unauthorized`：未带/无效令牌。
- `400 invalid_request`：缺 `file`、PATCH 无有效字段、title/author 超长（≤2000 字符）等。
- `404 not_found`：书籍不存在（含他人书籍、非法 id）。
- `500 internal`：S3 或 DB 失败。

## 7. 配置

新增环境变量（均有默认值，见 `config.go`）：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `FOLIO_RC_BIN` | `rc` | `rc` 可执行文件路径/名（经 PATH 查找） |
| `FOLIO_S3_ALIAS` | `fnnas` | `rc` alias 名 |
| `FOLIO_S3_BUCKET` | `folio` | 目标桶 |

## 8. 测试策略

- `internal/storage`：用假 `rc` 脚本（shell stub）验证 Put/Get/Delete 的参数拼接、stdin 转发、`Not found → ErrNotFound` 映射；`remote(key)` 键拼接。
- `internal/bookkey`：键形状（前缀 + 64 hex）、随机唯一性、确定性、`LegacyObjectID` 对旧/新/畸形键的识别与幂等。
- `internal/database`：`RekeyBooks` 用内存 SQLite + 内存 ObjectStore 验证迁移（旧键→新键、对象复制、旧对象删除）、幂等、缺对象跳过不丢书、已哈希键跳过、nil store 报错。
- `internal/api`：内存 SQLite + 内存 fake ObjectStore 起真实 gin 路由，覆盖上传往返（上传→下载字节一致）、未鉴权、缺 file、列表按用户隔离、跨用户 404 权限隔离、PATCH 部分更新 + 换令牌读回、DELETE、空 PATCH 拒绝。
- `internal/config`：默认值与覆盖（含三个 S3 变量）。

运行：`go test -race ./...`、`go vet ./...`、`go build ./...`。

## 9. 权衡与后续

- **下载走临时文件**：先把对象写入本地临时文件再 `http.ServeContent`，换取正确的 `Content-Length` + Range 支持（阅读器在 PDF 内跳页需要）与干净的 404 处理。代价是整文件落盘、首字节前有一次完整下载。书籍体积下可接受；后续若要流式 + Range，可改为 `rc` 支持的分段读取。
- **单对象键无版本**：`rc` 桶当前带版本化（软删除留 delete marker），`Delete` 幂等；未来如需「误删找回」可直接用桶的版本能力。
- **删除顺序**：先删 S3 对象、再删 DB 行，保证 DB 行永不指向已删对象。
