#!/usr/bin/env bash
# DO-784 黑盒集成测试（TO 独立测试代码，与开发实现分离提交）
#
# 针对验收标准：
#   1. 用户名密码注册/登录可用；错误路径（错误密码、不存在用户）可判定。
#   2. 设置云端同步：写入后换端/刷新可读回一致数据（含服务重启持久化）。
#   3. sqlc 生成代码可编译；单测覆盖核心逻辑与边界（本脚本补黑盒维度）。
#
# 用法：
#   cd server && tests/blackbox.sh
# 环境：需 go、curl、python3（仅用于 JSON 断言，不依赖 jq）。
# 副作用：在 $TMPDIR 下建临时目录，测试结束自动清理；二进制编译到临时目录。
set -u
cd "$(dirname "$0")/.."

TMP="$(mktemp -d)"
trap 'kill ${SRV_PID:-} 2>/dev/null; rm -rf "$TMP"' EXIT

BIN="$TMP/folio-server"
DB="$TMP/data/folio.db"
PORT=18099
BASE="http://127.0.0.1:$PORT"
SECRET="to-blackbox-secret-0123456789abcdef0123456789abcdef"

PASS=0; FAIL=0
FAILED_NAMES=()

say()  { printf '%s\n' "$*"; }
ok()   { PASS=$((PASS+1)); say "PASS  $1"; }
bad()  { FAIL=$((FAIL+1)); FAILED_NAMES+=("$1"); say "FAIL  $1  -- $2"; }

# jget <json> <python-expr-on-d> → 用 python3 求值
jget() { python3 -c "import sys,json;d=json.loads(sys.argv[1]);print($2)" "$1" 2>/dev/null; }

# req <method> <path> [token|-] [json-body|-] [outfile] → 全局 RESP_BODY / RESP_CODE
req() {
  local method="$1" path="$2" token="${3:--}" body="${4:--}" out="${5:-$TMP/resp.json}"
  local args=(-s --max-time 30 -o "$out" -w '%{http_code}' -X "$method" "$BASE$path" -H 'Content-Type: application/json')
  [ "$token" != "-" ] && args+=(-H "Authorization: Bearer $token")
  [ "$body"  != "-" ] && args+=(-d "$body")
  RESP_CODE="$(curl "${args[@]}")"
  RESP_BODY="$(cat "$out")"
}

# expect <name> <want_code> [want_error_code|-]
expect() {
  local name="$1" want="$2" ecode="${3:--}"
  if [ "$RESP_CODE" != "$want" ]; then bad "$name" "HTTP $RESP_CODE != $want; body=$RESP_BODY"; return; fi
  if [ "$ecode" != "-" ]; then
    local got; got="$(jget "$RESP_BODY" "d['error']['code']")"
    if [ "$got" != "$ecode" ]; then bad "$name" "error.code '$got' != '$ecode'; body=$RESP_BODY"; return; fi
  fi
  ok "$name"
}

say "== 构建 =="
go build -o "$BIN" ./cmd/server || { say "FAIL  build"; exit 1; }
ok "go build ./cmd/server（含 sqlc 生成代码可编译）"

start_server() {
  FOLIO_ADDR="127.0.0.1:$PORT" FOLIO_DB_PATH="$DB" FOLIO_JWT_SECRET="$SECRET" "$BIN" >"$TMP/server.log" 2>&1 &
  SRV_PID=$!
  for _ in $(seq 1 50); do curl -sf -o /dev/null "$BASE/api/settings" && break; sleep 0.1; done
}
stop_server() { kill "$SRV_PID" 2>/dev/null; wait "$SRV_PID" 2>/dev/null; }

say "== 启动（文件库 $DB）=="
start_server
# /api/settings 未鉴权应 401，但服务可达即说明启动+迁移成功
[ "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/settings")" = "401" ] && ok "服务启动 + 内嵌迁移执行成功" || bad "服务启动" "see $TMP/server.log"

say "== A. 注册 =="
req POST /api/auth/register - '{"username":"alice","password":"password123"}'
expect "A1 注册成功 201" 201
TOKEN_A="$(jget "$RESP_BODY" "d['token']")"
[ -n "$TOKEN_A" ] && ok "A1a 注册返回 token+user" || bad "A1a token" "$RESP_BODY"
[ "$(jget "$RESP_BODY" "d['user']['username']")" = "alice" ] && ok "A1b 返回用户名" || bad "A1b username" "$RESP_BODY"

req POST /api/auth/register - '{"username":"ALICE","password":"password123"}'
expect "A2 大小写变体重复注册 409 username_taken" 409 username_taken
req POST /api/auth/register - '{"username":"alice","password":"password123"}'
expect "A3 同名重复注册 409" 409 username_taken
req POST /api/auth/register - '{"username":"ab","password":"password123"}'
expect "A4 用户名过短 400 invalid_username" 400 invalid_username
req POST /api/auth/register - '{"username":"bad name!","password":"password123"}'
expect "A5 非法字符用户名 400 invalid_username" 400 invalid_username
req POST /api/auth/register - '{"username":"bob_01","password":"short"}'
expect "A6 密码过短 400 invalid_password" 400 invalid_password
P72="$(python3 -c 'print("x"*72)')"
req POST /api/auth/register - "{\"username\":\"user_p72\",\"password\":\"$P72\"}"
expect "A7 密码 72 字节边界可注册 201" 201
P73="$(python3 -c 'print("x"*73)')"
req POST /api/auth/register - "{\"username\":\"user_p73\",\"password\":\"$P73\"}"
expect "A8 密码 73 字节拒 400 invalid_password" 400 invalid_password
req POST /api/auth/register - 'not-json'
expect "A9 非法 JSON 400 invalid_request" 400 invalid_request
req POST /api/auth/register - '{"username":"  spaced  ","password":"password123"}'
expect "A10 用户名两端空格被 trim 后可注册 201" 201
[ "$(jget "$RESP_BODY" "d['user']['username']")" = "spaced" ] && ok "A10a trim 落库为 'spaced'" || bad "A10a trim" "$RESP_BODY"

say "== B. 登录 / 错误路径 =="
req POST /api/auth/login - '{"username":"alice","password":"password123"}'
expect "B1 正确凭据登录 200" 200
TOKEN_A2="$(jget "$RESP_BODY" "d['token']")"
req POST /api/auth/login - '{"username":"ALICE","password":"password123"}'
expect "B2 大小写不敏感登录 200" 200
req POST /api/auth/login - '{"username":"alice","password":"wrongpass1"}'
expect "B3 错误密码 401 invalid_credentials" 401 invalid_credentials
BODY_WRONGPW="$RESP_BODY"
req POST /api/auth/login - '{"username":"nosuchuser","password":"whatever1"}'
expect "B4 不存在用户 401 invalid_credentials" 401 invalid_credentials
[ "$RESP_BODY" = "$BODY_WRONGPW" ] && ok "B5 防枚举：错误密码与不存在用户响应逐字节一致" || bad "B5 防枚举" "$RESP_BODY vs $BODY_WRONGPW"
req POST /api/auth/login - '{"username":"alice"}'
expect "B6 缺密码按凭据错误处理 401（与契约 5.2 一致，不区分缺省/错误）" 401 invalid_credentials

say "== C. 鉴权中间件 =="
req GET /api/me "$TOKEN_A"
expect "C1 有效 token /me 200" 200
req GET /api/me
expect "C2 无 token 401 unauthorized" 401 unauthorized
req GET /api/me "garbage.token.here"
expect "C3 垃圾 token 401" 401 unauthorized
TAMPERED="$(python3 -c "t='$TOKEN_A';h,p,s=t.split('.');print(h+'.'+p+'.'+('A' if s[0]!='A' else 'B')+s[1:])")"
req GET /api/me "$TAMPERED"
expect "C4 篡改签名首字符 401" 401 unauthorized
NONE_TOK="$(python3 -c "
import base64,json
b=lambda o: base64.urlsafe_b64encode(json.dumps(o,separators=(',',':')).encode()).rstrip(b'=').decode()
print(b({'alg':'none','typ':'JWT'})+'.'+b({'uid':1,'username':'alice','exp':9999999999})+'.')")"
req GET /api/me "$NONE_TOK"
expect "C5 alg=none 令牌 401" 401 unauthorized
req GET /api/settings "$TOKEN_A" 
expect "C6 /api/settings 有效 token 可达" 200
req GET /api/me "Bearer $TOKEN_A"
expect "C7 双重 Bearer 前缀 401" 401 unauthorized

say "== D. 设置云端同步 =="
req GET /api/settings "$TOKEN_A"
expect "D1 新用户初始设置为空对象 200" 200
[ "$(jget "$RESP_BODY" "d['settings'] == {}")" = "True" ] && ok "D1a 初始 settings == {}" || bad "D1a" "$RESP_BODY"
SETTINGS='{"folio.theme":"dark","folio.font.size":"18","folio.路径.中文":"值 with spaces & \"quotes\""}'
req PUT /api/settings "$TOKEN_A" "{\"settings\":$SETTINGS}"
expect "D2 写入设置 200" 200
req GET /api/settings "$TOKEN_A2"
expect "D3 换令牌（换端）读回 200" 200
GOT="$(jget "$RESP_BODY" "json.dumps(d['settings'],sort_keys=True,ensure_ascii=False)")"
WANT="$(jget "$SETTINGS" "json.dumps(d,sort_keys=True,ensure_ascii=False)")"
[ "$GOT" = "$WANT" ] && ok "D3a 换端读回逐键一致（含 unicode/空格/引号）" || bad "D3a 一致性" "got=$GOT want=$WANT"
[ -n "$(jget "$RESP_BODY" "d.get('updatedAt','')")" ] && ok "D3b 返回 updatedAt" || bad "D3b" "$RESP_BODY"
SETTINGS2='{"folio.theme":"light"}'
req PUT /api/settings "$TOKEN_A" "{\"settings\":$SETTINGS2}"
expect "D4 整体覆盖写 200" 200
req GET /api/settings "$TOKEN_A"
[ "$(jget "$RESP_BODY" "'folio.font.size' in d['settings']")" = "False" ] && ok "D4a 覆盖语义：旧键消失（非合并）" || bad "D4a 覆盖语义" "$RESP_BODY"
req PUT /api/settings "$TOKEN_A" '{"settings":"not-an-object"}'
expect "D5 settings 非对象 400 invalid_request" 400 invalid_request
req PUT /api/settings "$TOKEN_A" '{"settings":{"k":123}}'
expect "D6 非字符串值 400 invalid_request" 400 invalid_request
req PUT /api/settings "$TOKEN_A" '{}'
expect "D7 缺 settings 字段 400 invalid_request" 400 invalid_request

say "== E. 用户隔离 =="
req POST /api/auth/register - '{"username":"bob_02","password":"password456"}'
TOKEN_B="$(jget "$RESP_BODY" "d['token']")"
req GET /api/settings "$TOKEN_B"
[ "$(jget "$RESP_BODY" "d['settings'] == {}")" = "True" ] && ok "E1 他人设置不可见（bob 读到空）" || bad "E1 隔离" "$RESP_BODY"
req PUT /api/settings "$TOKEN_B" '{"settings":{"folio.theme":"bob"}}'
expect "E2 bob 写自己的设置 200" 200
req GET /api/settings "$TOKEN_A"
[ "$(jget "$RESP_BODY" "d['settings']['folio.theme']")" = "light" ] && ok "E3 alice 设置未被他人写入污染" || bad "E3 隔离" "$RESP_BODY"

say "== F. 持久化（重启 = 刷新/换端） =="
stop_server; start_server
req GET /api/settings "$TOKEN_A"
expect "F1 重启后 token 仍有效（无状态 JWT）200" 200
[ "$(jget "$RESP_BODY" "d['settings']['folio.theme']")" = "light" ] && ok "F2 重启后设置读回一致（SQLite 落盘）" || bad "F2 持久化" "$RESP_BODY"
req POST /api/auth/login - '{"username":"alice","password":"password123"}'
expect "F3 重启后可再登录 200" 200

say "== G. 并发 =="
RACE_PIDS=()
for i in 1 2 3 4 5; do
  req POST /api/auth/register - '{"username":"race_user","password":"password123"}' "$TMP/race$i.json" &
  RACE_PIDS+=($!)
done
wait "${RACE_PIDS[@]}"   # 不能裸 wait：会把后台 server 进程也等进去
C201=0; C409=0; COTHER=0
for i in 1 2 3 4 5; do
  # 并发下 RESP_CODE 全局变量会互相覆盖，改为按各自响应文件内容推断结果
  if grep -q '"token"' "$TMP/race$i.json"; then C201=$((C201+1));
  elif grep -q 'username_taken' "$TMP/race$i.json"; then C409=$((C409+1));
  else COTHER=$((COTHER+1)); fi
done
[ "$C201" = "1" ] && [ "$C409" = "4" ] && [ "$COTHER" = "0" ] \
  && ok "G1 5 并发同名注册：恰 1 个 201 + 4 个 409（唯一约束兜底）" \
  || bad "G1 并发注册" "201=$C201 409=$C409 other=$COTHER"
req POST /api/auth/login - '{"username":"race_user","password":"password123"}'
expect "G2 并发胜出账号可登录" 200

say ""
say "== 汇总: PASS=$PASS FAIL=$FAIL =="
if [ "$FAIL" -gt 0 ]; then printf 'FAILED: %s\n' "${FAILED_NAMES[@]}"; exit 1; fi
