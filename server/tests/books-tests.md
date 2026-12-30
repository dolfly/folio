# DO-785 书籍上传 + 描述同步 + S3 — TO 黑盒测试

独立于开发单测（`internal/api/books_test.go`、`internal/storage/rc_test.go`）的黑盒集成测试，由 TO 在 PR #6 验证后提交，与开发实现分离。DO-784 的注册/登录/设置黑盒套件见 `blackbox.sh`（PR #4）。

## 套件

### 1. `books-blackbox.sh` — 全量黑盒（78 断言，CI 可跑）

对真实编译的二进制发 HTTP 请求；`rc` 用落盘 stub 替身（`FOLIO_RC_BIN` 指向 stub），把 S3 桶镜像到临时目录，因此**不需要真实凭据**即可断言「对象确实落桶/删桶/无孤儿」。

```bash
cd server && tests/books-blackbox.sh
```

| 组 | 内容 | 对应验收 |
| --- | --- | --- |
| A | 上传 PDF/EPUB/TXT（魔数嗅探 mimeType）→ 对象落 `books/<uid>/<32hex>`、桶内 md5 与上传一致、content-type 透传；下载 md5 一致 + Content-Type/Content-Disposition；Range 206 字节精确；缺省元数据；空文件 0 字节往返 | 验收 1 |
| B | PATCH 部分更新（title/author 互不干扰）、updatedAt 推进、换令牌（换端）读回、列表反映、trim、2000/2001 长度边界（ASCII）、空 PATCH 400、非法 JSON 400；**服务重启后**元数据与文件字节仍可读回 | 验收 2 |
| C | 未登录六条路由全 401、垃圾 token 401；跨用户读/改/删/下载全 404（不泄露存在性）、列表隔离、非法 id（abc/-1/0/1.5/编码）一律 404；两用户键空间分目录 | 验收 3 |
| D | 非 multipart 400；超长元数据上传被拒且**桶内无孤儿对象**；DELETE 204→GET 404→重复 DELETE 404；桶/库漂移（对象外删）下载 404 而非 500、DELETE 仍幂等 204；3 并发上传 id 互异；桶对象数与两用户列表总数一致 | 交叉验证 |

### 2. `books-s3-smoke.sh` — 真实 S3 冒烟（13 断言）

真二进制 + 真 `rc` + 真桶 `fnnas/folio`。上传后用 **rc 独立核验**（不经被测服务）对象存在、键布局、md5 一致；PATCH/换端/跨用户/未登录走真路径；删除后 rc 核验 `books/<uid>/` 无残留。失败兜底清理只碰本测试用户的 32hex 键。凭据只走 rc alias 自身配置，脚本不读取不输出。

```bash
cd server && tests/books-s3-smoke.sh   # 需要已配置 fnnas alias 的 rc
```

## 与开发单测的分工

单测管包内逻辑（内存库 + 内存 fake store）；本套件管二进制级端到端：真实 gin 路由、真实 SQLite 迁移与落盘、真实 `rc` 进程调用与桶内证据、重启持久化、并发。
