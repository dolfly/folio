# 云端 TTS 端点设计文档（DO-848）

本卡交付 folio 服务端的云端 TTS 端点：同步（短句）+ 异步（长文）双调用，固定降级链 **VoxCPM → edge-tts**，降级在响应里带标记。调用方是 folio 服务端（浏览器不直连 VoxCPM / edge-tts），线上发布属父卡 DO-843 的 `rd_deploy`，本卡只交代码与测试结论。

依据（结论段已由 dolfly 拍板）：

- **DO-829**：两档并存——默认档 mili（端侧 WASM、书稿不出机）、高质量/多语档 VoxCPM 离线预生成；云端与 edge-tts 不进主线，只当兜底。
- **DO-827**：VoxCPM 实测 CPU RTF 18.2、GPU 需独占约 5 GiB、同句换 seed 时长波动 41%——**实时档只有 edge-tts 与 mili 能兑现**。

## 1. 目标与范围

- 一个服务端端点，同时提供**同步**（短句，实时反馈）与**异步**（长文，任务式）两种调用。
- 降级顺序固定：**VoxCPM → edge-tts**；VoxCPM 健康检查失败 / 超时 / OOM 一律自动降级，响应带 `degraded` + `source` 标记。
- 同步档以 **edge-tts 为主**（短句限重试）；VoxCPM 只做异步批量。
- **外发红线**：edge-tts 文本外发微软 → 仅当用户显式开启「云端兜底」时启用；按句发送，不整章上传；不落第三方可查的持久日志。
- 不产生费用（VoxCPM 自有算力、edge-tts 免费）。

非本卡范围：mili-tts WASM（DO-847）、SPA 朗读/高亮/预处理集成（DO-849）、生产部署（父卡 KO `rd_deploy`）。

## 2. 引擎与降级链状态机

### 2.1 两个引擎

| 引擎 | 实现 | 输出 | 外发 | 角色 |
| --- | --- | --- | --- | --- |
| VoxCPM | HTTP 适配器（`internal/tts/voxcpm.go`），`GET /health` 健康检查 + `POST /v1/audio/speech`（OpenAI 风格，vLLM-Omni 口径） | wav/mp3 | 否（自有算力） | 异步主 |
| edge-tts | `edge-tts` CLI 子进程（`internal/tts/edgetts.go`），文本走 `--text` 瞬时参数、MP3 走 stdout 直入内存 | mp3 | 是（微软） | 异步兜底 + 同步主 |

`Engine` 接口只有一个方法（`Name()` + `Synthesize(ctx, text)`）。健康检查、超时、OOM 全部归一为 `Synthesize` 返回 error，链上统一当作降级触发。

### 2.2 状态机

**异步档（长文，逐句）——`Chain.SynthesizeAsync`：**

```
          ┌──────────────────────────┐
          │  VoxCPM.Synthesize(sent) │
          └───────────┬──────────────┘
                      │
        ┌── 成功 ─────┤ 失败（健康检查失败 / 超时 / OOM / 响应异常）
        ▼             ▼
  Result{voxcpm,     allowCloudFallback?
  degraded=false}         │
                   ┌──────┴──────┐
                   │ false       │ true
                   ▼             ▼
        ErrFallbackDisabled  EdgeTTS.Synthesize(sent)
        （明确报错，不静默）        │
                          ┌── 成功 ───┤ 失败
                          ▼           ▼
                Result{edge-tts,    error（job failed）
                degraded=true}
```

**同步档（短句）——`Chain.SynthesizeSync`：**

```
  allowCloudFallback?
     │
  ┌──┴── false ──────────────► ErrFallbackDisabled（明确报错）
  │ true
  ▼
  EdgeTTS.Synthesize(sent)  ── 失败 ──► 重试（最多 maxSyncAttempts=2 次）
     │ 成功
     ▼
  Result{edge-tts, degraded=false}
```

要点：

- 同步档**只走 edge-tts**（VoxCPM 不承诺实时），短句**限重试 2 次**后快速失败。
- 降级只发生在**异步档**：VoxCPM 任何失败 → edge-tts（若开关允许），`degraded=true` + `source=edge-tts`。
- `allowCloudFallback=false` 时 edge-tts 绝不被调用；主引擎也失败时返回类型化错误 `ErrFallbackDisabled`，HTTP 层映射为 `409 cloud_fallback_disabled`，前端据此提示「内容会离开本机，需开启云端兜底」。

## 3. API 契约

统一错误信封沿用 `{"error":{"code","message"}}`。TTS 端点均需鉴权（`Authorization: Bearer <jwt>`）。

### 3.1 同步合成

`POST /api/tts/synthesize`

请求：`{"text": "一句短句。", "allowCloudFallback": true}`

- `200 OK`：`{"audio": "<base64>", "format": "audio/mpeg", "source": "edge-tts", "degraded": false}`
- `400 invalid_request`：空文本 / JSON 非法
- `400 text_too_long`：超过 200 字符（同步档限短句）
- `409 cloud_fallback_disabled`：未开「云端兜底」（edge-tts 是同步档唯一引擎）
- `502 tts_failed`：edge-tts 重试耗尽仍失败
- `503 tts_unavailable`：服务未配置 TTS 链

### 3.2 异步提交

`POST /api/tts/jobs`

请求：`{"text": "长文……", "allowCloudFallback": false}`

- `202 Accepted`：`{"job": {"id": "tts-1", "status": "pending"}}`
- `400 invalid_request` / `400 text_too_long`（超过 20000 字符）

### 3.3 异步轮询

`GET /api/tts/jobs/:id`

- `200 OK`：
  - 进行中：`{"job": {"id", "status": "pending|running"}}`
  - 完成：`{"job": {"id", "status": "done", "degraded": bool, "sentences": [{"index","text","source","degraded","format","audio"}]}}`
  - 失败：`{"job": {"id", "status": "failed", "error": {"code","message"}}}`
- `404 not_found`：未知任务

每句独立携带 `source`/`degraded`，前端可逐句标注兜底来源；整任务 `degraded` 是「任一句发生过降级」的聚合标记。

## 4. 外发红线落地

- **按句发送**：异步档先把长文 `tts.SplitSentences` 切成句，逐句调用引擎；绝不把整章一次性交给 edge-tts。
- **开关硬门**：`allowCloudFallback=false` 时 edge-tts 在任何路径都不被构造/调用（链上短路），有单测锁定。
- **不落持久日志**：edge-tts 文本走 `--text` 瞬时 argv、音频走 stdout 直入内存，服务端不写文本到磁盘、不进日志；VoxCPM 文本只发自有算力。
- **免费**：VoxCPM 自有算力、edge-tts 免费，无付费云 TTS（付费需另行授权 R6）。

## 5. 配置

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `FOLIO_VOXCPM_URL` | 空 | VoxCPM 服务 origin；空 = 未配置 → 异步档恒降级到 edge-tts |
| `FOLIO_VOXCPM_MODEL` | `voxcpm` | 语音请求里的 model 名 |
| `FOLIO_VOXCPM_VOICE` | `default` | VoxCPM 音色 id |
| `FOLIO_EDGE_TTS_BIN` | `edge-tts` | `edge-tts` 可执行文件（bare name 走 PATH） |
| `FOLIO_EDGE_TTS_VOICE` | `zh-CN-XiaoxiaoNeural` | edge-tts 音色 |

超时为包内常量：VoxCPM 单请求 10 分钟（GPU 慢推理）、edge-tts 单请求 30 秒。

## 6. 测试策略

- `internal/tts/chain_test.go`：用脚本化假引擎锁死状态机——主成功不降级 / 主失败降级并带标记 / 主失败且开关关→`ErrFallbackDisabled` / 双失败→error / 同步重试成功与重试耗尽 / 同步开关关。
- `internal/tts/split_test.go`：中文标点、英文标点、换行、空行、无结尾标点、空输入。
- `internal/api/tts_test.go`：真实 gin 路由 + 内存库 + 假引擎，覆盖同步成功/开关关/校验/未鉴权/未配置 503、异步主成功/降级/开关关失败/轮询 404。
- `internal/config/config_test.go`：新增 TTS 配置项默认值与覆盖。

运行：`go test -race -count=1 ./...`、`go vet ./...`、`go build ./...`。

## 7. 已知限制（留待后续）

- 异步任务在内存（`ttsJobManager`），**服务重启即丢**；首版定位是「批量预生成 + 轮询取回」，产物本机缓存不对外分发（等上游 mili-tts #24），后续可换 SQLite 任务表 + S3 音频对象 URL 承载长音频。
- 任务并发未限流（每任务一个 goroutine）；VoxCPM 单卡独占，正式接 GPU 时需加单飞/队列（DO-827 排队策略未批，属后续 rd_deploy 部署侧）。
- VoxCPM 端点按 vLLM-Omni OpenAI 兼容口径实现；实际部署端点形态（llama-tts-server 是否 OpenAI 兼容未测）由 KO 在 `rd_deploy` 对接时确认，适配只动 `internal/tts/voxcpm.go` 一处。
