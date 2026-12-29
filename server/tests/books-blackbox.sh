#!/usr/bin/env bash
# DO-785 黑盒集成测试（TO 独立测试代码，与开发实现分离提交）
#
# 针对验收标准：
#   1. 上传书籍文件成功落 S3 桶，下载可回读且内容一致。
#   2. 描述信息修改后云端同步，刷新/换端可恢复。
#   3. 未登录不可上传/读取他人书籍（权限隔离）。
#
# 方法：对真实编译的二进制发 HTTP 请求；用落盘 stub 代替真实 `rc`，
# 把「S3 桶」映射到临时目录，因此无需真实凭据即可断言对象确实落桶/删桶。
# 真实桶（fnnas/folio）端到端冒烟见 tests/books-s3-smoke.sh。
#
# 用法：cd server && tests/books-blackbox.sh
# 环境：go、curl、python3（仅 JSON/字节断言）、md5sum。
# 副作用：$TMPDIR 下临时目录，结束自动清理；不碰仓库文件，不碰真实桶。
set -u
cd "$(dirname "$0")/.."

TMP="$(mktemp -d)"
trap 'kill ${SRV_PID:-} 2>/dev/null; rm -rf "$TMP"' EXIT

BIN="$TMP/folio-server"
DB="$TMP/data/folio.db"
STUB_ROOT="$TMP/s3"          # stub 的「S3 存储根」
BUCKET="$STUB_ROOT/fnnas/folio"  # 远端 alias/bucket 在此目录下的镜像
PORT=18100
BASE="http://127.0.0.1:$PORT"
SECRET="to-books-blackbox-secret-0123456789abcdef0123456789abcdef"

PASS=0; FAIL=0
FAILED_NAMES=()

say()  { printf '%s\n' "$*"; }
ok()   { PASS=$((PASS+1)); say "PASS  $1"; }
bad()  { FAIL=$((FAIL+1)); FAILED_NAMES+=("$1"); say "FAIL  $1  -- $2"; }

jget() { python3 -c "import sys,json;d=json.loads(sys.argv[1]);print($2)" "$1" 2>/dev/null; }

# req <method> <path> [token|-] [json-body|-] → RESP_CODE / RESP_BODY
req() {
  local method="$1" path="$2" token="${3:--}" body="${4:--}"
  local args=(-s --max-time 30 -o "$TMP/resp.json" -w '%{http_code}' -X "$method" "$BASE$path" -H 'Content-Type: application/json')
  [ "$token" != "-" ] && args+=(-H "Authorization: Bearer $token")
  [ "$body"  != "-" ] && args+=(-d "$body")
  RESP_CODE="$(curl "${args[@]}")"
  RESP_BODY="$(cat "$TMP/resp.json")"
}

# upload <token|- > <file-path> <filename> [title|-] [author|-] [out-file] → RESP_CODE / RESP_BODY
upload() {
  local token="$1" fpath="$2" fname="$3" title="${4:--}" author="${5:--}" out="${6:-$TMP/resp.json}"
  local args=(-s --max-time 60 -o "$out" -w '%{http_code}' -X POST "$BASE/api/books" -F "file=@$fpath;filename=$fname")
  [ "$token" != "-" ] && args+=(-H "Authorization: Bearer $token")
  [ "$title" != "-" ] && args+=(-F "title=$title")
  [ "$author" != "-" ] && args+=(-F "author=$author")
  RESP_CODE="$(curl "${args[@]}")"
  RESP_BODY="$(cat "$out")"
}

expect() { # <name> <want_code> [want_error_code|-]
  local name="$1" want="$2" ecode="${3:--}"
  if [ "$RESP_CODE" != "$want" ]; then bad "$name" "HTTP $RESP_CODE != $want; body=$RESP_BODY"; return; fi
  if [ "$ecode" != "-" ]; then
    local got; got="$(jget "$RESP_BODY" "d['error']['code']")"
    if [ "$got" != "$ecode" ]; then bad "$name" "error.code '$got' != '$ecode'; body=$RESP_BODY"; return; fi
  fi
  ok "$name"
}

obj_count() { find "$BUCKET" -type f ! -name '*.ct' 2>/dev/null | wc -l; }

say "== 构建 =="
go build -o "$BIN" ./cmd/server || { say "FAIL  build"; exit 1; }
ok "go build ./cmd/server 通过"

say "== 准备 stub rc（落盘假 S3）=="
STUB_BIN="$TMP/rc"
cat > "$STUB_BIN" <<'STUB'
#!/bin/sh
# 最小 rc 替身：pipe 读 stdin 落盘并记录 content-type；object show 读回；
# object remove 幂等删除。对象按 <root>/<alias>/<bucket>/<key> 存放。
set -u
log() { printf '%s\n' "$*" >> "$STUB_LOG"; }
case "$1" in
  pipe)
    remote="$2"; ct=""
    shift 2
    while [ $# -gt 0 ]; do [ "$1" = "--content-type" ] && { ct="$2"; shift 2; continue; }; shift; done
    log "pipe $remote $ct"
    dest="$STUB_ROOT/$remote"
    mkdir -p "$(dirname "$dest")"
    cat > "$dest"
    [ -n "$ct" ] && printf '%s' "$ct" > "$dest.ct"
    exit 0
    ;;
  object)
    case "$2" in
      show)
        src="$STUB_ROOT/$3"
        if [ -f "$src" ]; then cat "$src"; else echo "Not found: $3" >&2; exit 5; fi
        ;;
      remove) rm -f "$STUB_ROOT/$3" "$STUB_ROOT/$3.ct" ;;
      *) exit 1 ;;
    esac
    ;;
  *) exit 1 ;;
esac
STUB
chmod +x "$STUB_BIN"
mkdir -p "$BUCKET"
ok "stub rc 就绪（桶镜像 $BUCKET）"

start_server() {
  STUB_ROOT="$STUB_ROOT" STUB_LOG="$TMP/stub.log" \
  FOLIO_ADDR="127.0.0.1:$PORT" FOLIO_DB_PATH="$DB" FOLIO_JWT_SECRET="$SECRET" \
  FOLIO_RC_BIN="$STUB_BIN" FOLIO_S3_ALIAS=fnnas FOLIO_S3_BUCKET=folio \
    "$BIN" >"$TMP/server.log" 2>&1 &
  SRV_PID=$!
  for _ in $(seq 1 50); do
    code="$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/settings" 2>/dev/null)"
    [ "$code" = "401" ] && return 0
    sleep 0.1
  done
  return 1
}
stop_server() { kill "$SRV_PID" 2>/dev/null; wait "$SRV_PID" 2>/dev/null; }

say "== 启动 =="
start_server || { bad "服务启动" "see server.log"; cat "$TMP/server.log"; exit 1; }
ok "服务启动 + 0002_books 迁移执行成功"

say "== 准备用户 =="
req POST /api/auth/register - '{"username":"alice","password":"password123"}'
expect "U1 alice 注册 201" 201
TOKEN_A="$(jget "$RESP_BODY" "d['token']")"
UID_A="$(jget "$RESP_BODY" "d['user']['id']")"
req POST /api/auth/register - '{"username":"bob","password":"password123"}'
expect "U2 bob 注册 201" 201
TOKEN_B="$(jget "$RESP_BODY" "d['token']")"
UID_B="$(jget "$RESP_BODY" "d['user']['id']")"

say "== A. 上传 → 落桶 → 下载一致（验收 1）=="
python3 -c "
open('$TMP/book.pdf','wb').write(b'%PDF-1.4\n' + bytes(range(256))*4 + b'%%EOF\n')"
MD5_PDF="$(md5sum "$TMP/book.pdf" | cut -d' ' -f1)"
SIZE_PDF="$(stat -c %s "$TMP/book.pdf")"

upload "$TOKEN_A" "$TMP/book.pdf" "report.pdf" "年度报告" "张三"
expect "A1 上传 PDF 201" 201
BOOK1="$(jget "$RESP_BODY" "d['book']['id']")"
[ -n "$BOOK1" ] && ok "A1a 返回 book.id" || bad "A1a id" "$RESP_BODY"
[ "$(jget "$RESP_BODY" "d['book']['title']")" = "年度报告" ] && [ "$(jget "$RESP_BODY" "d['book']['author']")" = "张三" ] \
  && ok "A1b 中文 title/author 落库" || bad "A1b meta" "$RESP_BODY"
[ "$(jget "$RESP_BODY" "d['book']['mimeType']")" = "application/pdf" ] \
  && ok "A1c 服务端嗅探 mimeType=application/pdf" || bad "A1c mime" "$RESP_BODY"
[ "$(jget "$RESP_BODY" "d['book']['sizeBytes']")" = "$SIZE_PDF" ] \
  && ok "A1d sizeBytes 一致" || bad "A1d size" "$RESP_BODY"
[ "$(jget "$RESP_BODY" "d['book']['filename']")" = "report.pdf" ] \
  && ok "A1e filename 记录" || bad "A1e filename" "$RESP_BODY"
case "$RESP_BODY" in *s3_key*|*user_id*|*userId*) bad "A2 响应不泄露内部字段" "$RESP_BODY" ;; *) ok "A2 响应不含 s3_key / user_id" ;; esac

# 对象确实落在「桶」里：books/<uid>/<32hex>，且字节一致（验收 1 核心证据）
OBJS_A="$(find "$BUCKET/books/$UID_A" -type f ! -name '*.ct' 2>/dev/null)"
N_OBJS_A="$(printf '%s' "$OBJS_A" | grep -c . )"
[ "$N_OBJS_A" = "1" ] && ok "A3 对象落桶 books/$UID_A/ 恰 1 个" || bad "A3 落桶数量" "$OBJS_A"
KEY1="$(basename "$OBJS_A")"
case "$KEY1" in *[!0-9a-f]* ) bad "A3a 键为 32 位小写 hex" "got $KEY1" ;; *)
  [ "${#KEY1}" = "32" ] && ok "A3a 键 books/<uid>/<32hex> 布局" || bad "A3a 键长度" "$KEY1" ;; esac
[ "$(md5sum "$OBJS_A" | cut -d' ' -f1)" = "$MD5_PDF" ] \
  && ok "A3b 桶内对象 md5 与上传文件一致" || bad "A3b md5" "want $MD5_PDF"
[ -f "$OBJS_A.ct" ] && [ "$(cat "$OBJS_A.ct")" = "application/pdf" ] \
  && ok "A3c content-type 透传到对象存储" || bad "A3c ct" "$(cat "$OBJS_A.ct" 2>/dev/null)"

curl -s -o "$TMP/dl1.bin" -D "$TMP/dl1.h" -w '%{http_code}' -H "Authorization: Bearer $TOKEN_A" \
  "$BASE/api/books/$BOOK1/content" > "$TMP/dl1.code"
[ "$(cat "$TMP/dl1.code")" = "200" ] && ok "A4 下载 200" || bad "A4 下载" "$(cat "$TMP/dl1.code")"
[ "$(md5sum "$TMP/dl1.bin" | cut -d' ' -f1)" = "$MD5_PDF" ] \
  && ok "A4a 下载字节 md5 与上传一致" || bad "A4a 下载 md5" ""
grep -qi '^Content-Type: application/pdf' "$TMP/dl1.h" \
  && ok "A4b 下载 Content-Type=application/pdf" || bad "A4b CT" "$(cat "$TMP/dl1.h")"
grep -qi 'Content-Disposition: attachment; filename="report.pdf"' "$TMP/dl1.h" \
  && ok "A4c Content-Disposition 带原文件名" || bad "A4c CD" "$(grep -i disposition "$TMP/dl1.h")"

# Range 请求（阅读器跳页依赖）
code="$(curl -s -o "$TMP/range.bin" -D "$TMP/range.h" -w '%{http_code}' \
  -H "Authorization: Bearer $TOKEN_A" -H 'Range: bytes=10-19' "$BASE/api/books/$BOOK1/content")"
if [ "$code" = "206" ]; then
  python3 -c "
data=open('$TMP/book.pdf','rb').read()
got=open('$TMP/range.bin','rb').read()
assert got==data[10:20], 'range body mismatch'"
  [ $? -eq 0 ] && ok "A5 Range bytes=10-19 → 206 且字节精确" || bad "A5 Range 字节" "mismatch"
  grep -qi '^Content-Range: bytes 10-19/' "$TMP/range.h" && ok "A5a Content-Range 正确" || bad "A5a CR" "$(cat "$TMP/range.h")"
else
  bad "A5 Range 206" "HTTP $code"
fi

# EPUB（zip 魔数）与 TXT 嗅探
python3 -c "open('$TMP/book.epub','wb').write(b'PK\x03\x04' + b'\x00'*100)"
upload "$TOKEN_A" "$TMP/book.epub" "novel.epub" - -
expect "A6 上传 EPUB 201" 201
[ "$(jget "$RESP_BODY" "d['book']['mimeType']")" = "application/zip" ] \
  && ok "A6a EPUB 嗅探为 application/zip" || bad "A6a mime" "$RESP_BODY"
printf 'hello plain text book\n' > "$TMP/book.txt"
upload "$TOKEN_A" "$TMP/book.txt" "note.txt" - -
expect "A7 上传 TXT 201" 201
case "$(jget "$RESP_BODY" "d['book']['mimeType']")" in text/plain*) ok "A7a TXT 嗅探为 text/plain*" ;; *) bad "A7a mime" "$RESP_BODY" ;; esac

# 缺省元数据 + 空文件边界
upload "$TOKEN_A" "$TMP/book.pdf" "bare.pdf" - -
expect "A8 不传 title/author 201" 201
[ "$(jget "$RESP_BODY" "d['book']['title']")" = "" ] && [ "$(jget "$RESP_BODY" "d['book']['author']")" = "" ] \
  && ok "A8a title/author 默认空串" || bad "A8a defaults" "$RESP_BODY"
BOOK_BARE="$(jget "$RESP_BODY" "d['book']['id']")"
: > "$TMP/empty.bin"
upload "$TOKEN_A" "$TMP/empty.bin" "empty.bin" - -
expect "A9 空文件（0 字节）上传 201" 201
BOOK_EMPTY="$(jget "$RESP_BODY" "d['book']['id']")"
[ "$(jget "$RESP_BODY" "d['book']['sizeBytes']")" = "0" ] && ok "A9a sizeBytes=0" || bad "A9a size" "$RESP_BODY"
code="$(curl -s -o "$TMP/dl_empty.bin" -w '%{http_code}' -H "Authorization: Bearer $TOKEN_A" "$BASE/api/books/$BOOK_EMPTY/content")"
[ "$code" = "200" ] && [ ! -s "$TMP/dl_empty.bin" ] && ok "A9b 空文件下载 200 且 0 字节" || bad "A9b 空下载" "$code"

say "== B. 描述同步（验收 2）=="
CREATED_AT="$(req GET "/api/books/$BOOK1" "$TOKEN_A"; jget "$RESP_BODY" "d['book']['createdAt']")"
sleep 0.05
req PATCH "/api/books/$BOOK1" "$TOKEN_A" '{"title":"年度报告·修订版"}'
expect "B1 PATCH 仅 title 200" 200
[ "$(jget "$RESP_BODY" "d['book']['title']")" = "年度报告·修订版" ] && ok "B1a title 已改" || bad "B1a title" "$RESP_BODY"
[ "$(jget "$RESP_BODY" "d['book']['author']")" = "张三" ] && ok "B1b author 保持不变（部分更新）" || bad "B1b author" "$RESP_BODY"
UPDATED_AT="$(jget "$RESP_BODY" "d['book']['updatedAt']")"
[ "$UPDATED_AT" != "$CREATED_AT" ] && ok "B1c updatedAt 已推进" || bad "B1c updatedAt" "$UPDATED_AT"

req POST /api/auth/login - '{"username":"alice","password":"password123"}'
TOKEN_A2="$(jget "$RESP_BODY" "d['token']")"
req GET "/api/books/$BOOK1" "$TOKEN_A2"
expect "B2 换新令牌（换端）读回 200" 200
[ "$(jget "$RESP_BODY" "d['book']['title']")" = "年度报告·修订版" ] \
  && ok "B2a 换端读回新 title（云端同步）" || bad "B2a 同步" "$RESP_BODY"
req GET /api/books "$TOKEN_A2"
[ "$(jget "$RESP_BODY" "any(b['title']=='年度报告·修订版' for b in d['books'])")" = "True" ] \
  && ok "B3 列表反映新 title" || bad "B3 list" "$RESP_BODY"

req PATCH "/api/books/$BOOK1" "$TOKEN_A" '{"author":"李四"}'
expect "B4 PATCH 仅 author 200" 200
[ "$(jget "$RESP_BODY" "d['book']['title']")" = "年度报告·修订版" ] && ok "B4a title 保持不变" || bad "B4a title" "$RESP_BODY"
req PATCH "/api/books/$BOOK1" "$TOKEN_A" '{"title":"  带空格标题  "}'
[ "$(jget "$RESP_BODY" "d['book']['title']")" = "带空格标题" ] && ok "B5 title 两端空格被 trim" || bad "B5 trim" "$RESP_BODY"
req PATCH "/api/books/$BOOK1" "$TOKEN_A" '{"title":"带空格标题","author":"李四"}'

# 长度边界用 ASCII 断言：实现对多字节字符按字节计数（见测试报告发现 F-1）
T2000="$(python3 -c 'print("x"*2000)')"
req PATCH "/api/books/$BOOK1" "$TOKEN_A" "{\"title\":\"$T2000\"}"
expect "B6 title 2000 字符边界通过 200" 200
T2001="$(python3 -c 'print("x"*2001)')"
req PATCH "/api/books/$BOOK1" "$TOKEN_A" "{\"title\":\"$T2001\"}"
expect "B7 title 2001 字符拒 400 invalid_request" 400 invalid_request
req PATCH "/api/books/$BOOK1" "$TOKEN_A" "{\"author\":\"$T2001\"}"
expect "B8 author 2001 字符拒 400" 400 invalid_request
req PATCH "/api/books/$BOOK1" "$TOKEN_A" '{}'
expect "B9 空 PATCH（无字段）400 invalid_request" 400 invalid_request
req PATCH "/api/books/$BOOK1" "$TOKEN_A" 'not-json'
expect "B10 非法 JSON PATCH 400" 400 invalid_request

say "== B-R. 重启（刷新/换端恢复）=="
stop_server; start_server || { bad "重启" ""; exit 1; }
req GET "/api/books/$BOOK1" "$TOKEN_A2"
expect "B-R1 重启后元数据读回 200" 200
[ "$(jget "$RESP_BODY" "d['book']['author']")" = "李四" ] && ok "B-R1a 重启后 author=李四（SQLite 落盘）" || bad "B-R1a" "$RESP_BODY"
code="$(curl -s -o "$TMP/dl2.bin" -w '%{http_code}' -H "Authorization: Bearer $TOKEN_A2" "$BASE/api/books/$BOOK1/content")"
[ "$code" = "200" ] && [ "$(md5sum "$TMP/dl2.bin" | cut -d' ' -f1)" = "$MD5_PDF" ] \
  && ok "B-R2 重启后下载仍字节一致" || bad "B-R2 下载" "$code"

say "== C. 权限隔离（验收 3）=="
upload - "$TMP/book.pdf" "x.pdf" - -
expect "C1 未登录上传 401 unauthorized" 401 unauthorized
req GET /api/books
expect "C1a 未登录列表 401" 401 unauthorized
req GET "/api/books/$BOOK1"
expect "C1b 未登录读元数据 401" 401 unauthorized
req PATCH "/api/books/$BOOK1" - '{"title":"x"}'
expect "C1c 未登录 PATCH 401" 401 unauthorized
req DELETE "/api/books/$BOOK1"
expect "C1d 未登录 DELETE 401" 401 unauthorized
req GET "/api/books/$BOOK1/content"
expect "C1e 未登录下载 401" 401 unauthorized
req GET /api/books "garbage.token.here"
expect "C1f 垃圾 token 401" 401 unauthorized

req GET "/api/books/$BOOK1" "$TOKEN_B"
expect "C2 bob 读 alice 书元数据 404 not_found" 404 not_found
req GET "/api/books/$BOOK1/content" "$TOKEN_B"
expect "C2a bob 下载 alice 书 404" 404 not_found
req PATCH "/api/books/$BOOK1" "$TOKEN_B" '{"title":"hijack"}'
expect "C2b bob 改 alice 书 404" 404 not_found
req DELETE "/api/books/$BOOK1" "$TOKEN_B"
expect "C2c bob 删 alice 书 404" 404 not_found
req GET "/api/books/$BOOK1" "$TOKEN_A"
[ "$(jget "$RESP_BODY" "d['book']['author']")" = "李四" ] && ok "C2d alice 的书未被他人操作影响" || bad "C2d" "$RESP_BODY"

req GET /api/books "$TOKEN_B"
[ "$(jget "$RESP_BODY" "all(b['id']!=$BOOK1 for b in d['books'])")" = "True" ] \
  && ok "C3 bob 列表看不到 alice 的书" || bad "C3 list" "$RESP_BODY"

for BADID in abc -1 0 1.5 "1%2f.."; do
  req GET "/api/books/$BADID" "$TOKEN_A"
  if [ "$RESP_CODE" != "404" ]; then bad "C4 非法 id '$BADID' → 404" "HTTP $RESP_CODE"; fi
done
ok "C4 非法 id（abc/-1/0/1.5/编码）一律 404，不泄露存在性"

upload "$TOKEN_B" "$TMP/book.txt" "bob.txt" "bob的书" -
expect "C5 bob 上传自己的书 201" 201
BOOK_BOB="$(jget "$RESP_BODY" "d['book']['id']")"
[ -d "$BUCKET/books/$UID_B" ] && ok "C5a bob 对象落在自己的 books/$UID_B/ 目录" || bad "C5a 目录隔离" ""
! find "$BUCKET/books/$UID_B" -type f ! -name '*.ct' | grep -q "$KEY1" \
  && ok "C5b 两用户键空间互不相同" || bad "C5b 键冲突" ""

say "== D. 错误路径与资源清理 =="
req POST /api/books "$TOKEN_A"
expect "D1 非 multipart 上传 400 invalid_request" 400 invalid_request
BEFORE="$(obj_count)"
upload "$TOKEN_A" "$TMP/book.pdf" "x.pdf" "$T2001" -
expect "D2 上传带 2001 字符 title 400" 400 invalid_request
[ "$(obj_count)" = "$BEFORE" ] && ok "D2a 拒绝后桶内无孤儿对象（尽力清理）" || bad "D2a 孤儿对象" "before=$BEFORE after=$(obj_count)"
upload "$TOKEN_A" "$TMP/book.pdf" "x.pdf" - "$T2001"
expect "D3 上传带 2001 字符 author 400" 400 invalid_request
[ "$(obj_count)" = "$BEFORE" ] && ok "D3a 仍无孤儿对象" || bad "D3a 孤儿对象" ""

req DELETE "/api/books/$BOOK_BARE" "$TOKEN_A"
expect "D4 DELETE 204" 204
req GET "/api/books/$BOOK_BARE" "$TOKEN_A"
expect "D4a 删后 GET 404" 404 not_found
req DELETE "/api/books/$BOOK_BARE" "$TOKEN_A"
expect "D4b 重复 DELETE 404" 404 not_found

# 桶与库漂移：对象被外部删掉后，下载应 404 而非 500；DELETE 仍可幂等成行
rm -f "$BUCKET/books/$UID_A/$KEY1" "$BUCKET/books/$UID_A/$KEY1.ct"
req GET "/api/books/$BOOK1/content" "$TOKEN_A"
expect "D5 对象缺失时下载 404 not_found（非 500）" 404 not_found
req DELETE "/api/books/$BOOK1" "$TOKEN_A"
expect "D5a 对象缺失时 DELETE 仍 204（删除幂等）" 204

# 并发上传：键唯一、不串用户
PIDS=()
for i in 1 2 3; do
  cp "$TMP/book.txt" "$TMP/race$i.txt"
  ( upload "$TOKEN_A" "$TMP/race$i.txt" "race$i.txt" - - "$TMP/race$i.json"; printf '%s' "$RESP_CODE" > "$TMP/race$i.code" ) &
  PIDS+=($!)
done
wait "${PIDS[@]}"
C201=0; IDS=""
for i in 1 2 3; do
  [ "$(cat "$TMP/race$i.code")" = "201" ] && C201=$((C201+1))
  IDS="$IDS $(jget "$(cat "$TMP/race$i.json")" "d['book']['id']")"
done
UNIQ="$(printf '%s\n' $IDS | sort -u | grep -c .)"
[ "$C201" = "3" ] && [ "$UNIQ" = "3" ] && ok "D6 3 并发上传全 201 且 id 互异" || bad "D6 并发" "201=$C201 uniq=$UNIQ"
req GET /api/books "$TOKEN_A"
LIST_A="$(jget "$RESP_BODY" "len(d['books'])")"
req GET /api/books "$TOKEN_B"
LIST_B="$(jget "$RESP_BODY" "len(d['books'])")"
LIST_N=$((LIST_A + LIST_B))
[ "$(obj_count)" = "$LIST_N" ] && ok "D7 桶内对象数与两用户列表总数一致（无孤儿/无丢失）" || bad "D7 一致性" "objects=$(obj_count) list=$LIST_N"

say ""
say "== 汇总: PASS=$PASS FAIL=$FAIL =="
if [ "$FAIL" -gt 0 ]; then printf 'FAILED: %s\n' "${FAILED_NAMES[@]}"; exit 1; fi
