# folio server

folio 服务端：`gin + sqlc + sqlite`。提供用户名/密码登录与用户设置云端同步（DO-784）。设计见 [`docs/design.md`](docs/design.md)。

## 快速开始

```bash
# 生成 sqlc 代码（需先安装 sqlc：go install github.com/sqlc-dev/sqlc/cmd/sqlc@latest）
sqlc generate

# 运行（开发默认端口 :8080）
FOLIO_JWT_SECRET="$(openssl rand -hex 32)" go run ./cmd/server

# 或构建
go build -o folio-server ./cmd/server
```

## 测试

```bash
go test ./...
go vet ./...
```

## 配置

见 [`docs/design.md`](docs/design.md) 第 7 节；核心环境变量：`FOLIO_ADDR`、`FOLIO_DB_PATH`、`FOLIO_JWT_SECRET`（必填）、`FOLIO_TOKEN_TTL`。
