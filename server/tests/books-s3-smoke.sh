#!/usr/bin/env bash
# DO-785 真实 S3 冒烟（TO 独立测试代码）：真二进制 + 真 `rc` + 真桶 fnnas/folio。
#
# 验收 1 的最终证据：上传 → 对象真实落桶（用 rc 独立核验，不经被测服务）→
# 下载 md5 一致 → 删除 → 桶内无残留。凭据只走 rc alias 自身配置，
# 本脚本不读取、不输出任何密钥。
#
# 用法：cd server && tests/books-s3-smoke.sh
# 环境：go、curl、python3、md5sum，以及已配置 fnnas alias 的 rc。
# 副作用：在真桶 books/<临时uid>/ 下短暂写对象，结束（含失败兜底）清理；
#         SQLite 用临时库，不留用户数据。
set -u
cd "$(dirname "$0")/.."

command -v rc >/dev/null || { echo "SKIP: rc 不可用"; exit 0; }

TMP="$(mktemp -d)"
BIN="$TMP/folio-server"
DB="$TMP/data/folio.db"
PORT=18101
BASE="http://127.0.0.1:$PORT"
SECRET="to-s3-smoke-secret-0123456789abcdef0123456789abcdef"
SUFFIX="$(python3 -c 'import uuid;print(uuid.uuid4().hex[:8])')"
USER_A="tosmoke_$SUFFIX"
USER_B="tosmokeb_$SUFFIX"
BOOK_IDS=""

PASS=0; FAIL=0
say() { printf '%s\n' "$*"; }
ok()  { PASS=$((PASS+1)); say "PASS  $1"; }
bad() { FAIL=$((FAIL+1)); say "FAIL  $1  -- $2"; }

jget() { python3 -c "import sys,json;d=json.loads(sys.argv[1]);print($2)" "$1" 2>/dev/null; }
req() {
  local method="$1" path="$2" token="${3:--}" body="${4:--}"
  local args=(-s --max-time 60 -o "$TMP/resp.json" -w '%{http_code}' -X "$method" "$BASE$path" -H 'Content-Type: application/json')
  [ "$token" != "-" ] && args+=(-H "Authorization: Bearer $token")
  [ "$body" != "-" ] && args+=(-d "$body")
  RESP_CODE="$(curl "${args[@]}")"
  RESP_BODY="$(cat "$TMP/resp.json")"
}

cleanup() {
  kill ${SRV_PID:-} 2>/dev/null
  # 兜底：把本用户目录下可能残留的对象清掉（只动 books/<uid>/ 这一层）
  if [ -n "${UID_A:-}" ]; then
    for k in $(rc object list "fnnas/folio/books/$UID_A/" 2>/dev/null | awk '{print $NF}'); do
      base="$(basename "$k")"  # 列出的对象名是桶内全键 books/<uid>/<hex>
      case "$base" in
        *[!0-9a-f]*) : ;;  # 只碰 32hex 键，别的绝不删
        *) [ "${#base}" = "32" ] && rc object remove "fnnas/folio/$k" --force --no-progress >/dev/null 2>&1 ;;
      esac
    done
  fi
  rm -rf "$TMP"
}
trap cleanup EXIT

say "== 构建 + 启动（真 rc / fnnas/folio）=="
go build -o "$BIN" ./cmd/server || { say "FAIL  build"; exit 1; }
FOLIO_ADDR="127.0.0.1:$PORT" FOLIO_DB_PATH="$DB" FOLIO_JWT_SECRET="$SECRET" \
  "$BIN" >"$TMP/server.log" 2>&1 &
SRV_PID=$!
UP=0
for _ in $(seq 1 50); do
  [ "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/settings" 2>/dev/null)" = "401" ] && { UP=1; break; }
  sleep 0.1
done
[ "$UP" = "1" ] && ok "服务启动" || { bad "服务启动" "see server.log"; exit 1; }

req POST /api/auth/register - "{\"username\":\"$USER_A\",\"password\":\"password123\"}"
TOKEN_A="$(jget "$RESP_BODY" "d['token']")"; UID_A="$(jget "$RESP_BODY" "d['user']['id']")"
req POST /api/auth/register - "{\"username\":\"$USER_B\",\"password\":\"password123\"}"
TOKEN_B="$(jget "$RESP_BODY" "d['token']")"
[ -n "$TOKEN_A" ] && ok "两个冒烟用户注册" || { bad "注册" "$RESP_BODY"; exit 1; }

say "== S1. 上传 → rc 独立核验落桶 → 下载一致 =="
python3 -c "
import hashlib
data = b'%PDF-1.4\n' + hashlib.sha256(b'$SUFFIX').hexdigest().encode()*30 + b'\n%%EOF\n'
open('$TMP/smoke.pdf','wb').write(data)"
MD5_LOCAL="$(md5sum "$TMP/smoke.pdf" | cut -d' ' -f1)"

args=(-s --max-time 120 -o "$TMP/resp.json" -w '%{http_code}' -X POST "$BASE/api/books"
  -H "Authorization: Bearer $TOKEN_A" -F "file=@$TMP/smoke.pdf;filename=smoke.pdf" -F "title=冒烟书")
CODE="$(curl "${args[@]}")"
RESP_BODY="$(cat "$TMP/resp.json")"
[ "$CODE" = "201" ] && ok "S1 上传 201" || { bad "S1 上传" "HTTP $CODE $RESP_BODY"; exit 1; }
BOOK_ID="$(jget "$RESP_BODY" "d['book']['id']")"
BOOK_IDS="$BOOK_ID"

# 不经被测服务，直接用 rc 核验对象真实存在于桶中
sleep 1
KEYS="$(rc object list "fnnas/folio/books/$UID_A/" 2>/dev/null | awk '{print $NF}')"
NKEYS="$(printf '%s' "$KEYS" | grep -c .)"
[ "$NKEYS" = "1" ] && ok "S1a rc 核验：books/$UID_A/ 下恰 1 个对象" || { bad "S1a 落桶" "$KEYS"; exit 1; }
KEY_FULL="$(printf '%s' "$KEYS" | head -1)"   # rc 列出的对象名是桶内全键
KEY="$(basename "$KEY_FULL")"
case "$KEY" in *[!0-9a-f]*) bad "S1b 键布局" "$KEY_FULL" ;; *)
  [ "${#KEY}" = "32" ] && ok "S1b 键为 books/<uid>/<32hex>" || bad "S1b 键布局" "$KEY_FULL" ;; esac
MD5_REMOTE="$(rc object show "fnnas/folio/$KEY_FULL" --no-progress 2>/dev/null | md5sum | cut -d' ' -f1)"
[ "$MD5_REMOTE" = "$MD5_LOCAL" ] && ok "S1c rc 直读桶内对象 md5 与本地一致" || bad "S1c md5" "local=$MD5_LOCAL remote=$MD5_REMOTE"

code="$(curl -s -o "$TMP/dl.bin" -w '%{http_code}' -H "Authorization: Bearer $TOKEN_A" "$BASE/api/books/$BOOK_ID/content")"
[ "$code" = "200" ] && [ "$(md5sum "$TMP/dl.bin" | cut -d' ' -f1)" = "$MD5_LOCAL" ] \
  && ok "S2 经 API 下载 md5 一致" || bad "S2 下载" "$code"

say "== S3. 描述同步 + 权限隔离（真桶路径）=="
req PATCH "/api/books/$BOOK_ID" "$TOKEN_A" '{"title":"冒烟书·改","author":"TO"}'
[ "$RESP_CODE" = "200" ] && ok "S3 PATCH 200" || bad "S3 PATCH" "$RESP_CODE $RESP_BODY"
req POST /api/auth/login - "{\"username\":\"$USER_A\",\"password\":\"password123\"}"
TOKEN_A2="$(jget "$RESP_BODY" "d['token']")"
req GET "/api/books/$BOOK_ID" "$TOKEN_A2"
[ "$(jget "$RESP_BODY" "d['book']['title']")" = "冒烟书·改" ] && ok "S3a 换令牌读回新描述" || bad "S3a" "$RESP_BODY"
req GET "/api/books/$BOOK_ID" "$TOKEN_B"
[ "$RESP_CODE" = "404" ] && ok "S3b 他人读取 404" || bad "S3b" "$RESP_CODE"
req GET "/api/books/$BOOK_ID/content"
[ "$RESP_CODE" = "401" ] && ok "S3c 未登录下载 401" || bad "S3c" "$RESP_CODE"

say "== S4. 删除 → 桶内无残留 =="
req DELETE "/api/books/$BOOK_ID" "$TOKEN_A"
[ "$RESP_CODE" = "204" ] && ok "S4 DELETE 204" || bad "S4 DELETE" "$RESP_CODE"
sleep 1
LEFT="$(rc object list "fnnas/folio/books/$UID_A/" 2>/dev/null | awk '{print $NF}' | grep -c .)"
[ "$LEFT" = "0" ] && ok "S4a rc 核验：books/$UID_A/ 已无对象（无残留）" || bad "S4a 残留" "$LEFT"
BOOK_IDS=""

say ""
say "== 汇总: PASS=$PASS FAIL=$FAIL =="
[ "$FAIL" -gt 0 ] && exit 1
