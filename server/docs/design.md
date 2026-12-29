# folio 服务端设计文档（DO-784）

本卡交付 folio 的服务端骨架与首批能力：`gin + sqlc + sqlite` 服务、用户名/密码登录、用户设置云端同步。书籍上传 + S3（DO-785）、桌面端接入（DO-786）在后续子卡基于本骨架扩展。

## 1. 目标与范围

- **模块化、配置化、可测试**的服务端骨架，为后续书籍/S3 能力预留扩展位。
- 用户名 + 密码登录：注册、登录、会话鉴权、密码哈希。
- 用户设置云端同步：前端（SPA）读写设置走本 API，换端/刷新可读回一致数据。

非本卡范围：书籍文件上传与 S3 存储（DO-785）、桌面端内嵌（DO-786）、构建产物与部署（KO）。

## 2. 技术选型

| 项 | 选择 | 说明 |
| --- | --- | --- |
| HTTP 框架 | `github.com/gin-gonic/gin` | 主流、中间件生态成熟 |
| 数据访问 | `github.com/sqlc-dev/sqlc` | SQL 即契约，生成强类型查询代码，避免手写扫描 |
| 数据库 | SQLite（`modernc.org/sqlite`） | 纯 Go 驱动（无 CGO），单文件、零运维；符合"个人阅读应用"的部署形态 |
| 密码哈希 | bcrypt（`golang.org/x/crypto`） | 内置加盐，抗彩虹表 |
| 会话 | JWT HS256（`github.com/golang-jwt/jwt/v5`） | 无状态会话，跨端（Web / 桌面）通用 |

## 3. 模块布局

```
server/
├── cmd/server/main.go          # 入口：读配置 → 开库 → 迁移 → 起服务
├── internal/
│   ├── api/                    # gin 路由与 HTTP handler（register/login/me/settings/books）
│   ├── auth/                   # 密码哈希、JWT 签发/校验、鉴权中间件
│   ├── bookkey/                # 书籍对象键派生（sha256(user:object)）与旧键识别
│   ├── config/                 # 环境变量配置与默认值
│   ├── database/               # SQLite 打开 + 内嵌迁移（schema + 数据迁移）
│   ├── storage/                # ObjectStore 抽象 + rc CLI 实现（S3）
│   └── store/                  # sqlc 生成代码（Queries/Querier/模型），勿手改
├── db 配置见 sqlc.yaml          # sqlc 生成配置
├── docs/design.md              # 本文档
└── sqlc.yaml
```

分层约定：handler 只做 HTTP 编解码与业务编排，数据访问统一走 `store.Querier`（sqlc 生成接口），密码/JWT 走 `auth` 包。handler 依赖注入 `Querier` 接口，测试可直接挂内存库。

## 4. 数据模型

```sql
users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,  -- 大小写不敏感唯一
  password_hash TEXT NOT NULL,                        -- bcrypt
  created_at    TEXT NOT NULL DEFAULT (strftime(...'now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime(...'now'))
);

user_settings (
  user_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  settings   TEXT NOT NULL DEFAULT '{}',              -- JSON 文档
  updated_at TEXT NOT NULL DEFAULT (strftime(...'now'))
);
```

要点：

- **用户名大小写不敏感**（`COLLATE NOCASE`），"Alice" 与 "alice" 是同一账号，登录同样不区分大小写。
- **设置存单 JSON 文档**（每用户一行），形状与前端 `js/backup.js` 导出的 `settings` 一致：`{"folio.<key>": "string", ...}`。所有值为字符串（`localStorage` 只存字符串），整文档读写，保证"写入什么、读回什么"。
- 时间戳统一存 RFC3339 UTC 文本（`strftime('%Y-%m-%dT%H:%M:%fZ','now')`），避免时区歧义。
- 外键 `ON DELETE CASCADE`：删用户时连带清理其设置（当前无删用户端点，为后续预留）。

迁移：`internal/database/migrations/*.sql` 内嵌，`schema_migrations` 表记录已应用版本，启动时幂等执行。新增迁移 = 新增一个递增编号的 `.sql` 文件。

## 5. API 契约

统一错误信封：

```json
{ "error": { "code": "machine_code", "message": "human message" } }
```

### 5.1 注册

`POST /api/auth/register`

请求：`{ "username": "alice", "password": "password123" }`

- `201 Created`：`{ "token": "<jwt>", "user": { "id", "username", "createdAt" } }`
- `400 invalid_request`：缺少字段或 JSON 非法
- `400 invalid_username`：用户名不合法（3–32 字符，仅字母/数字/`-_.`）
- `400 invalid_password`：密码不合法（8–72 字符）
- `409 username_taken`：用户名已占用（含大小写变体）

### 5.2 登录

`POST /api/auth/login`，请求同上。

- `200 OK`：`{ "token", "user" }`
- `401 invalid_credentials`：用户名不存在**或**密码错误（刻意同文案，防账号枚举）

### 5.3 当前用户

`GET /api/me`（需鉴权）→ `200`：`{ "user": { "id", "username", "createdAt" } }`

### 5.4 读取设置

`GET /api/settings`（需鉴权）

- `200 OK`：`{ "settings": { ... }, "updatedAt": "..." }`
- 从未保存过设置 → `{ "settings": {} }`（200 而非 404，无恢复必要）

### 5.5 写入设置

`PUT /api/settings`（需鉴权），请求：`{ "settings": { ... } }`

- `200 OK`：`{ "settings": { ... }, "updatedAt": "..." }`
- `400 invalid_request`：`settings` 非对象，或含非字符串值
- 语义为**整体覆盖**（客户端持有整份文档），非字段级合并

### 5.6 鉴权方式

请求头 `Authorization: Bearer <jwt>`。所有 `/api/settings` 与 `/api/me` 需鉴权，未带或无效令牌返回 `401 unauthorized`。

## 6. 鉴权设计

- **密码**：bcrypt（默认 cost）。哈希随用户落库，明文密码不落库、不落日志、不进响应。
- **令牌**：JWT HS256，claims 含 `uid`（用户 id）、`username`、`exp`/`iat`。TTL 默认 720h（30 天，可配置 `FOLIO_TOKEN_TTL`），签名密钥 `FOLIO_JWT_SECRET`（生产必填，建议 `openssl rand -hex 32`）。
- **中间件**：校验 `Bearer` 令牌 → 解析 claims → 把 `uid` 写入 gin context，handler 通过 `auth.UserID(c)` 取用。任何解析失败（过期、篡改、算法不符）统一返回 401，不泄露具体原因。
- **防枚举**：登录对"用户不存在"与"密码错误"返回同一 `invalid_credentials`。

## 7. 配置

环境变量（`config.Load()`，有默认值）：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `FOLIO_ADDR` | `:8080` | 监听地址 |
| `FOLIO_DB_PATH` | `data/folio.db` | SQLite 文件路径，`":memory:"` 供测试 |
| `FOLIO_JWT_SECRET` | 无（必填） | 会话签名密钥，生产启动时强制要求 |
| `FOLIO_TOKEN_TTL` | `720h` | 令牌有效期 |

## 8. 测试策略

- `internal/auth`：密码哈希（加盐、错密码、畸形哈希）、JWT（往返、错密钥、过期、篡改、`none` 算法、垃圾输入）。
- `internal/api`：以内存 SQLite 起真实 gin 路由做 handler 集成测试，覆盖注册/登录/大小写不敏感/重复注册/校验边界/设置往返/换令牌读取/未鉴权/非法请求体。
- `internal/config`：默认值与覆盖、非法 TTL 回退。

运行：`go test ./...`（含 `-race`）、`go vet ./...`、`go build ./...`。

## 9. 后续扩展位

- **DO-785（书籍 + S3）**：已实现，见 [books.md](./books.md)。新增 `books` 表与上传/下载/描述同步端点，鉴权复用本卡中间件，文件字节落 fnnas `folio` 桶（`rc` alias），元数据落 SQLite。
- **DO-786（桌面端）**：mygo 内嵌 SPA，直接调用本 API 的 `/api/auth/*`、`/api/settings` 与 `/api/books*`。
- 部署（KO）：SPA 静态产物 + 本服务；`FOLIO_JWT_SECRET` 走平台注入，不落代码。
