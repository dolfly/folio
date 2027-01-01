#!/usr/bin/env bash
# DO-848 云端 TTS 端点黑盒集成测试（TO 独立测试代码，与开发实现分离提交）
#
# 针对验收标准（DO-848 描述）：
#   1. 断网 + 开云端兜底：明确提示降级/不可用，不静默失败。
#   2. VoxCPM 端点停掉时，请求自动落到 edge-tts，响应标注兜底来源。
# 及范围红线：同步/异步双调用、VoxCPM→edge-tts 固定降级、同步限重试、
# 云端兜底显式开关（关则 edge-tts 零调用）、按句发送不整章上传、鉴权、边界长度。
#
# 方法：对真实编译的 folio-server 二进制发 HTTP 请求；VoxCPM 用 python3 起的
# 假 HTTP 服务（行为由 mode 文件控制，记录全部请求）；edge-tts 用落盘的 bash
# stub（记录每次调用的 --text，按 mode 文件成功/失败/首次失败）。全链路为真实
# 进程 + 真实 HTTP + 真实子进程，不导入任何内部包。
#
# 用法：
#   cd server && tests/tts-blackbox.sh
# 环境：需 go、curl、python3。
# 副作用：在 $TMPDIR 下建临时目录，结束自动清理；不碰仓库内任何文件。
set -u
cd "$(dirname "$0")/.."

TMP="$(mktemp -d)"
cleanup() { kill ${SRV_PID:-} ${VOX_PID:-} 2>/dev/null; rm -rf "$TMP"; }
trap cleanup EXIT

BIN="$TMP/folio-server"
DB="$TMP/data/folio.db"
PORT=18098
VPORT=18097
DEAD_PORT=18096   # 无任何监听，模拟「VoxCPM 端点停掉」（connection refused）
BASE="http://127.0.0.1:$PORT"
SECRET="to-tts-blackbox-secret-0123456789abcdef0123456789ab"

VOX_LOG="$TMP/vox.log"
VOX_MODE="$TMP/vox.mode"
STUB_LOG="$TMP/edge.log"
STUB_MODE="$TMP/edge.mode"
STUB_COUNT="$TMP/edge.count"
STUB_BIN="$TMP/edge-tts-stub"

PASS=0; FAIL=0
FAILED_NAMES=()

say()  { printf '%s\n' "$*"; }
ok()   { PASS=$((PASS+1)); say "PASS  $1"; }
bad()  { FAIL=$((FAIL+1)); FAILED_NAMES+=("$1"); say "FAIL  $1  -- $2"; }

# jget <json> <python-expr-on-d> → 用 python3 求值
jget() { python3 -c "import sys,json;d=json.loads(sys.argv[1]);print($2)" "$1" 2>/dev/null; }

# req <method> <path> [token|-] [json-body|-]
req() {
  local method="$1" path="$2" token="${3:--}" body="${4:--}" out="$TMP/resp.json"
  local args=(-s --max-time 60 -o "$out" -w '%{http_code}' -X "$method" "$BASE$path" -H 'Content-Type: application/json')
  [ "$token" != "-" ] && args+=(-H "Authorization: Bearer $token")
  [ "$body"  != "-" ] && args+=(-d "$body")
  RESP_CODE="$(curl "${args[@]}")"
  RESP_BODY="$(cat "$out")"
}

expect() {
  local name="$1" want="$2" ecode="${3:--}"
  if [ "$RESP_CODE" != "$want" ]; then bad "$name" "HTTP $RESP_CODE != $want; body=$RESP_BODY"; return; fi
  if [ "$ecode" != "-" ]; then
    local got; got="$(jget "$RESP_BODY" "d['error']['code']")"
    if [ "$got" != "$ecode" ]; then bad "$name" "error.code '$got' != '$ecode'; body=$RESP_BODY"; return; fi
  fi
  ok "$name"
}

# submit_job <token> <text> <allow> → JOB_ID
submit_job() {
  req POST /api/tts/jobs "$1" "{\"text\":\"$2\",\"allowCloudFallback\":$3}"
  JOB_ID="$(jget "$RESP_BODY" "d['job']['id']")"
}

# poll_job <token> <id> <max_tries> → JOB_BODY / JOB_STATUS
poll_job() {
  local i
  for i in $(seq 1 "$3"); do
    req GET "/api/tts/jobs/$2" "$1"
    JOB_BODY="$RESP_BODY"
    JOB_STATUS="$(jget "$JOB_BODY" "d['job']['status']")"
    case "$JOB_STATUS" in done|failed) return;; esac
    sleep 0.3
  done
}

edge_calls() { [ -f "$STUB_LOG" ] && wc -l < "$STUB_LOG" | tr -d ' ' || echo 0; }
vox_posts()  { [ -f "$VOX_LOG" ] && grep -c '^POST /v1/audio/speech ' "$VOX_LOG" || echo 0; }
vox_healths(){ [ -f "$VOX_LOG" ] && grep -c '^GET /health' "$VOX_LOG" || echo 0; }

say "== 构建 =="
go build -o "$BIN" ./cmd/server || { say "FAIL  build"; exit 1; }
ok "go build ./cmd/server"

# ---- 假 VoxCPM HTTP 服务（mode 文件驱动：healthy/health500/oom/hang/sick） ----
cat > "$TMP/voxcpm_fake.py" <<'PYEOF'
import http.server, os, sys, time

LOG = os.environ["VOX_LOG"]
MODE = os.environ["VOX_MODE"]

def mode():
    try:
        with open(MODE) as f:
            return f.read().strip()
    except OSError:
        return "healthy"

class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _log(self, line):
        with open(LOG, "a") as f:
            f.write(line + "\n")

    def do_GET(self):
        m = mode()
        self._log("GET %s" % self.path)
        if self.path == "/health":
            if m in ("healthy", "oom"):
                self.send_response(200); self.end_headers(); self.wfile.write(b"ok")
            elif m == "hang":
                time.sleep(30)  # 客户端 5s 健康超时必先触发
                try:
                    self.send_response(200); self.end_headers()
                except (BrokenPipeError, ConnectionResetError):
                    pass
            else:
                self.send_response(500); self.end_headers()
        else:
            self.send_response(404); self.end_headers()

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n)
        self._log("POST %s %s" % (self.path, body.decode("utf-8", "replace")))
        m = mode()
        if self.path == "/v1/audio/speech":
            if m == "healthy":
                self.send_response(200)
                self.send_header("Content-Type", "audio/wav")
                self.end_headers()
                self.wfile.write(b"VOX-WAV-BYTES")
            elif m == "oom":
                self.send_response(500); self.end_headers()
                self.wfile.write(b"CUDA out of memory")
            else:
                self.send_response(500); self.end_headers()
        else:
            self.send_response(404); self.end_headers()

http.server.ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
PYEOF

# ---- edge-tts stub（mode 文件驱动：ok/fail/flaky） ----
cat > "$STUB_BIN" <<STUBEOF
#!/usr/bin/env bash
text=""
while [ \$# -gt 0 ]; do
  case "\$1" in
    --text) text="\$2"; shift 2;;
    *) shift;;
  esac
done
printf '%s\n' "\$text" >> "$STUB_LOG"
mode="\$(cat "$STUB_MODE" 2>/dev/null || echo ok)"
case "\$mode" in
  ok)   printf 'EDGE-MP3-BYTES';;
  fail) echo "stub synthesis failure" >&2; exit 1;;
  flaky)
    n=\$(cat "$STUB_COUNT" 2>/dev/null || echo 0); n=\$((n+1)); echo "\$n" > "$STUB_COUNT"
    if [ "\$n" -eq 1 ]; then echo "transient network error" >&2; exit 1; fi
    printf 'EDGE-MP3-BYTES';;
esac
STUBEOF
chmod +x "$STUB_BIN"

echo healthy > "$VOX_MODE"; echo ok > "$STUB_MODE"; : > "$STUB_LOG"; : > "$VOX_LOG"
VOX_LOG="$VOX_LOG" VOX_MODE="$VOX_MODE" python3 "$TMP/voxcpm_fake.py" "$VPORT" >"$TMP/vox.err" 2>&1 &
VOX_PID=$!
for _ in $(seq 1 50); do curl -sf -o /dev/null "http://127.0.0.1:$VPORT/health" && break; sleep 0.1; done
curl -sf -o /dev/null "http://127.0.0.1:$VPORT/health" && ok "假 VoxCPM 服务就绪" || { say "FATAL 假 VoxCPM 未就绪"; exit 1; }

# vox_url 参数为 "UNSET" 时不传 FOLIO_VOXCPM_URL（模拟未配置）
start_server() {
  local vox_url="$1"
  [ -n "${SRV_PID:-}" ] && { kill "$SRV_PID" 2>/dev/null; wait "$SRV_PID" 2>/dev/null; }
  if [ "$vox_url" = "UNSET" ]; then
    env -u FOLIO_VOXCPM_URL FOLIO_ADDR="127.0.0.1:$PORT" FOLIO_DB_PATH="$DB" FOLIO_JWT_SECRET="$SECRET" \
      FOLIO_EDGE_TTS_BIN="$STUB_BIN" "$BIN" >"$TMP/server.log" 2>&1 &
  else
    FOLIO_ADDR="127.0.0.1:$PORT" FOLIO_DB_PATH="$DB" FOLIO_JWT_SECRET="$SECRET" \
      FOLIO_VOXCPM_URL="$vox_url" FOLIO_EDGE_TTS_BIN="$STUB_BIN" "$BIN" >"$TMP/server.log" 2>&1 &
  fi
  SRV_PID=$!
  for _ in $(seq 1 50); do curl -s -o /dev/null "$BASE/api/settings" && break; sleep 0.1; done
}

say "== 启动（VoxCPM 指向假服务）=="
start_server "http://127.0.0.1:$VPORT"
[ "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/settings")" = "401" ] && ok "服务启动 + 迁移成功" || { say "FATAL 服务未启动"; cat "$TMP/server.log"; exit 1; }

req POST /api/auth/register - '{"username":"tts_user","password":"password123"}'
expect "注册测试用户 201" 201
TOKEN="$(jget "$RESP_BODY" "d['token']")"

TEXT3='春天来了。花儿开了！鸟儿叫了吗？'

say "== H. 异步档 · VoxCPM 健康（主路，不降级）=="
submit_job "$TOKEN" "$TEXT3" true
[ -n "$JOB_ID" ] && ok "H1 提交任务 202 返回 job id" || bad "H1 提交" "$RESP_CODE $RESP_BODY"
poll_job "$TOKEN" "$JOB_ID" 30
[ "$JOB_STATUS" = "done" ] && ok "H2 任务完成" || bad "H2 任务状态" "$JOB_BODY"
H3="$(jget "$JOB_BODY" "d['job'].get('degraded', None) == False")"
[ "$H3" = "True" ] && ok "H3 job.degraded=false 字段存在（设计文档 §3.3 契约）" || bad "H3 degraded 字段缺失或非 false（契约要求 degraded:bool 恒在）" "$JOB_BODY"
[ "$(jget "$JOB_BODY" "len(d['job']['sentences'])")" = "3" ] && ok "H4 按句切分为 3 句" || bad "H4 句数" "$JOB_BODY"
H5="$(jget "$JOB_BODY" "all(s['source']=='voxcpm' and not s['degraded'] for s in d['job']['sentences'])")"
[ "$H5" = "True" ] && ok "H5 逐句 source=voxcpm 且 degraded=false" || bad "H5 来源标记" "$JOB_BODY"
H6="$(jget "$JOB_BODY" "all(s['format']=='audio/wav' and __import__('base64').b64decode(s['audio'])==b'VOX-WAV-BYTES' for s in d['job']['sentences'])")"
[ "$H6" = "True" ] && ok "H6 音频字节与 Content-Type 映射（audio/wav）正确" || bad "H6 音频" "$JOB_BODY"
[ "$(edge_calls)" = "0" ] && ok "H7 主健康时 edge-tts 零调用" || bad "H7 edge 调用" "$(edge_calls) 次"
[ "$(vox_posts)" = "3" ] && ok "H8 VoxCPM 收到 3 次合成请求（每句一次）" || bad "H8 vox posts" "$(vox_posts)"
[ "$(vox_healths)" -ge 3 ] && ok "H9 每句合成前做健康检查（≥3 次）" || bad "H9 health" "$(vox_healths)"
H10="$(python3 -c "
import json,sys
want=['春天来了。','花儿开了！','鸟儿叫了吗？']
got=[]
for line in open('$VOX_LOG'):
    line=line.rstrip('\n')
    if line.startswith('POST /v1/audio/speech '):
        got.append(json.loads(line[len('POST /v1/audio/speech '):])['input'])
print('OK' if got==want else 'MISMATCH %r' % got)")"
[ "$H10" = "OK" ] && ok "H10 VoxCPM 收到的 input 逐句正确（顺序+标点保留）" || bad "H10 input" "$H10"
H11="$(python3 -c "
import json
line=[l for l in open('$VOX_LOG') if l.startswith('POST ')][0]
b=json.loads(line[len('POST /v1/audio/speech '):])
print('OK' if b.get('model')=='voxcpm' and b.get('voice')=='default' else b)")"
[ "$H11" = "OK" ] && ok "H11 合成请求为 OpenAI 风格（model/voice 字段齐全）" || bad "H11 payload" "$H11"

say "== L. VoxCPM OOM（health 200，合成 500 CUDA out of memory）→ 降级 =="
echo oom > "$VOX_MODE"; : > "$STUB_LOG"; : > "$VOX_LOG"
submit_job "$TOKEN" '显存不够了。' true
poll_job "$TOKEN" "$JOB_ID" 30
[ "$JOB_STATUS" = "done" ] && [ "$(jget "$JOB_BODY" "d['job']['degraded']")" = "True" ] \
  && ok "L1 OOM 自动降级且标注" || bad "L1 OOM 降级" "$JOB_BODY"
[ "$(jget "$JOB_BODY" "d['job']['sentences'][0]['source']")" = "edge-tts" ] \
  && ok "L2 兜底来源 source=edge-tts" || bad "L2 source" "$JOB_BODY"
[ "$(edge_calls)" = "1" ] && ok "L3 edge-tts 恰被兜底调用 1 次" || bad "L3 edge 调用" "$(edge_calls)"

say "== M. VoxCPM 健康检查挂起 → 5s 超时降级（不挂死请求）=="
echo hang > "$VOX_MODE"; : > "$STUB_LOG"; : > "$VOX_LOG"
M_START=$SECONDS
submit_job "$TOKEN" '这句会超时。' true
poll_job "$TOKEN" "$JOB_ID" 100
M_ELAPSED=$((SECONDS-M_START))
[ "$JOB_STATUS" = "done" ] && [ "$(jget "$JOB_BODY" "d['job']['degraded']")" = "True" ] \
  && ok "M1 健康超时后降级 edge-tts" || bad "M1 超时降级" "$JOB_BODY"
[ "$M_ELAPSED" -lt 20 ] && ok "M2 超时降级有界（${M_ELAPSED}s < 20s）" || bad "M2 耗时" "${M_ELAPSED}s"
echo healthy > "$VOX_MODE"

say "== I. VoxCPM 端点停掉（connection refused）→ 自动落 edge-tts【验收标准 2】=="
start_server "http://127.0.0.1:$DEAD_PORT"
echo ok > "$STUB_MODE"; : > "$STUB_LOG"
submit_job "$TOKEN" "$TEXT3" true
poll_job "$TOKEN" "$JOB_ID" 30
[ "$JOB_STATUS" = "done" ] && ok "I1 端点停掉任务仍完成（兜底成功）" || bad "I1 任务状态" "$JOB_BODY"
[ "$(jget "$JOB_BODY" "d['job']['degraded']")" = "True" ] && ok "I2 job.degraded=true（响应标注兜底）" || bad "I2 degraded" "$JOB_BODY"
I3="$(jget "$JOB_BODY" "all(s['source']=='edge-tts' and s['degraded'] for s in d['job']['sentences'])")"
[ "$I3" = "True" ] && ok "I3 逐句 source=edge-tts 且 degraded=true" || bad "I3 来源标记" "$JOB_BODY"
[ "$(edge_calls)" = "3" ] && ok "I4 edge-tts 每句恰调 1 次（共 3 次）" || bad "I4 调用次数" "$(edge_calls)"
I5="$(python3 -c "
want=['春天来了。','花儿开了！','鸟儿叫了吗？']
got=[l.rstrip('\n') for l in open('$STUB_LOG')]
print('OK' if got==want else 'MISMATCH %r' % got)")"
[ "$I5" = "OK" ] && ok "I5 按句发送给 edge-tts，绝无整章上传" || bad "I5 按句发送" "$I5"
I6="$(jget "$JOB_BODY" "all(__import__('base64').b64decode(s['audio'])==b'EDGE-MP3-BYTES' and s['format']=='audio/mpeg' for s in d['job']['sentences'])")"
[ "$I6" = "True" ] && ok "I6 兜底音频来自 stub（真实子进程 stdout 直入内存）" || bad "I6 音频" "$JOB_BODY"
req POST /api/tts/synthesize "$TOKEN" '{"text":"同步短句。","allowCloudFallback":true}'
[ "$RESP_CODE" = "200" ] && [ "$(jget "$RESP_BODY" "d['source']")" = "edge-tts" ] \
  && ok "I7 同步档 edge-tts 为主，200 + source=edge-tts" || bad "I7 同步档" "$RESP_CODE $RESP_BODY"
[ "$(jget "$RESP_BODY" "d['degraded']")" = "False" ] && ok "I8 同步档 degraded=false（edge-tts 即主，非降级语义）" || bad "I8 degraded" "$RESP_BODY"

say "== J. 断网 + 开云端兜底（双引擎俱败）→ 明确失败，不静默【验收标准 1】=="
echo fail > "$STUB_MODE"
submit_job "$TOKEN" '断网时的句子。' true
poll_job "$TOKEN" "$JOB_ID" 30
[ "$JOB_STATUS" = "failed" ] && ok "J1 双引擎俱败任务 failed（非 done）" || bad "J1 状态" "$JOB_BODY"
J2="$(jget "$JOB_BODY" "d['job'].get('error',{}).get('code','')")"
[ "$J2" = "tts_failed" ] && ok "J2 job.error.code=tts_failed（明确原因）" || bad "J2 error.code" "$JOB_BODY"
[ "$(jget "$JOB_BODY" "'sentences' in d['job'] and d['job']['sentences']")" = "False" ] \
  && ok "J3 失败任务不带任何音频（不静默成功）" || bad "J3 静默" "$JOB_BODY"
req POST /api/tts/synthesize "$TOKEN" '{"text":"断网短句。","allowCloudFallback":true}'
expect "J4 同步档双败 502 tts_failed" 502 tts_failed

say "== K. 外发红线 · 未开云端兜底（VoxCPM 停掉）→ edge-tts 零调用 =="
echo ok > "$STUB_MODE"; : > "$STUB_LOG"
submit_job "$TOKEN" '不该发给微软。' false
poll_job "$TOKEN" "$JOB_ID" 30
[ "$JOB_STATUS" = "failed" ] && ok "K1 主失败+开关关：任务 failed" || bad "K1 状态" "$JOB_BODY"
K2="$(jget "$JOB_BODY" "d['job'].get('error',{}).get('code','')")"
[ "$K2" = "cloud_fallback_disabled" ] && ok "K2 error.code=cloud_fallback_disabled（明确提示开开关）" || bad "K2 code" "$JOB_BODY"
[ "$(edge_calls)" = "0" ] && ok "K3 edge-tts 零调用（文本未外发微软）" || bad "K3 外发" "$(edge_calls) 次"
req POST /api/tts/synthesize "$TOKEN" '{"text":"也不该外发。","allowCloudFallback":false}'
expect "K4 同步档开关关 409 cloud_fallback_disabled" 409 cloud_fallback_disabled
[ "$(edge_calls)" = "0" ] && ok "K5 同步档同样零外发" || bad "K5 外发" "$(edge_calls) 次"

say "== N. VoxCPM 未配置（默认部署形态）=="
start_server "UNSET"
: > "$STUB_LOG"
submit_job "$TOKEN" '未配置时的句子。' true
poll_job "$TOKEN" "$JOB_ID" 30
[ "$JOB_STATUS" = "done" ] && [ "$(jget "$JOB_BODY" "d['job']['degraded']")" = "True" ] \
  && ok "N1 未配置恒降级 edge-tts（文档口径）" || bad "N1 降级" "$JOB_BODY"
submit_job "$TOKEN" '未配置且不开兜底。' false
poll_job "$TOKEN" "$JOB_ID" 30
N2="$(jget "$JOB_BODY" "d['job'].get('error',{}).get('code','')")"
[ "$JOB_STATUS" = "failed" ] && [ "$N2" = "cloud_fallback_disabled" ] \
  && ok "N2 未配置+开关关：明确 cloud_fallback_disabled" || bad "N2" "$JOB_BODY"

say "== O. 同步档重试与长度边界（VoxCPM 恢复健康）=="
start_server "http://127.0.0.1:$VPORT"
echo flaky > "$STUB_MODE"; echo 0 > "$STUB_COUNT"; : > "$STUB_LOG"
req POST /api/tts/synthesize "$TOKEN" '{"text":"第一次会失败。","allowCloudFallback":true}'
[ "$RESP_CODE" = "200" ] && ok "O1 首次失败重试成功 200" || bad "O1 重试" "$RESP_CODE $RESP_BODY"
[ "$(edge_calls)" = "2" ] && ok "O2 重试恰调用 2 次（1 败 1 成）" || bad "O2 次数" "$(edge_calls)"
echo fail > "$STUB_MODE"; : > "$STUB_LOG"
req POST /api/tts/synthesize "$TOKEN" '{"text":"一直失败。","allowCloudFallback":true}'
expect "O3 重试耗尽 502 tts_failed" 502 tts_failed
[ "$(edge_calls)" = "2" ] && ok "O4 限重试：恒失败恰调 2 次（maxSyncAttempts=2）" || bad "O4 限重试" "$(edge_calls)"
echo ok > "$STUB_MODE"; : > "$STUB_LOG"
T200="$(python3 -c 'print("字"*200)')"
req POST /api/tts/synthesize "$TOKEN" "{\"text\":\"$T200\",\"allowCloudFallback\":true}"
[ "$RESP_CODE" = "200" ] && ok "O5 同步 200 字边界通过" || bad "O5 200字" "$RESP_CODE $RESP_BODY"
[ "$(python3 -c "print(len(open('$STUB_LOG').read().rstrip(chr(10))))")" = "200" ] \
  && ok "O6 stub 收到的 --text 恰 200 字（不截断不添字）" || bad "O6 text" "$(cat "$STUB_LOG" | wc -m)"
T201="$(python3 -c 'print("字"*201)')"
req POST /api/tts/synthesize "$TOKEN" "{\"text\":\"$T201\",\"allowCloudFallback\":true}"
expect "O7 同步 201 字拒绝 400 text_too_long" 400 text_too_long
T20000="$(python3 -c 'print("字"*20000)')"
req POST /api/tts/jobs "$TOKEN" "{\"text\":\"$T20000\",\"allowCloudFallback\":true}"
[ "$RESP_CODE" = "202" ] && ok "O8 异步 20000 字边界接受 202" || bad "O8 20000字" "$RESP_CODE $RESP_BODY"
T20001="$(python3 -c 'print("字"*20001)')"
req POST /api/tts/jobs "$TOKEN" "{\"text\":\"$T20001\",\"allowCloudFallback\":true}"
expect "O9 异步 20001 字拒绝 400 text_too_long" 400 text_too_long
req POST /api/tts/synthesize "$TOKEN" '{"text":"","allowCloudFallback":true}'
expect "O10 空文本 400 invalid_request" 400 invalid_request

say "== P. 鉴权 =="
req POST /api/tts/synthesize - '{"text":"x。","allowCloudFallback":true}'
expect "P1 同步无 token 401" 401
req POST /api/tts/jobs - '{"text":"x。","allowCloudFallback":true}'
expect "P2 异步提交无 token 401" 401
req GET /api/tts/jobs/tts-1 -
expect "P3 轮询无 token 401" 401
req POST /api/tts/synthesize "garbage.token.here" '{"text":"x。","allowCloudFallback":true}'
expect "P4 垃圾 token 401" 401

say ""
say "== 汇总: PASS=$PASS FAIL=$FAIL =="
if [ "$FAIL" -gt 0 ]; then printf 'FAILED: %s\n' "${FAILED_NAMES[@]}"; exit 1; fi
