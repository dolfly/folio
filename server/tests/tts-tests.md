# server/tests/tts-blackbox.sh — DO-848 云端 TTS 端点黑盒测试（TO）

独立于开发单测（`internal/tts/*_test.go`、`internal/api/tts_test.go`，均用脚本化假引擎）的**全真实链路**黑盒：真实编译的 `folio-server` 二进制 + python3 假 VoxCPM HTTP 服务（mode 文件切换行为，记录全部请求）+ 落盘 bash `edge-tts` stub（记录每次 `--text`，按 mode 成功/失败/首次失败）。覆盖开发假引擎到不了的维度：真实 HTTP 适配器、真实子进程、真实超时与 connection refused。

## 运行

```bash
cd server && tests/tts-blackbox.sh
```

依赖：`go`、`curl`、`python3`。在 `$TMPDIR` 建临时目录，结束自动清理；不碰仓库文件，不访问外网（假 VoxCPM 与 stub 替代真实服务）。

## 覆盖（53 断言，当前 52 PASS / 1 FAIL）

| 组 | 内容 | 对应验收/红线 |
| --- | --- | --- |
| H | VoxCPM 健康主路：不降级、逐句 source=voxcpm、edge 零调用、wire 契约（`/health` + `POST /v1/audio/speech` OpenAI 风格、input 逐句） | 范围：异步主路 |
| L | health 200 但合成 500（CUDA OOM）→ 降级 edge-tts 并标注 | 范围：OOM 降级 |
| M | health 挂起 → 5s 超时降级，总耗时有界（<20s） | 范围：超时降级 |
| I | VoxCPM 端点停掉（connection refused）→ 自动落 edge-tts，job/逐句 `degraded=true`、`source=edge-tts`，按句发送无整章 | **验收标准 2** |
| J | 断网 + 开云端兜底（双引擎俱败）→ job failed `tts_failed`、同步 502，不带音频不静默 | **验收标准 1** |
| K | 未开云端兜底 + VoxCPM 停 → `cloud_fallback_disabled`，edge-tts **零调用**（同步 409 同样零调用） | 外发红线 |
| N | VoxCPM 未配置（空 URL）→ 恒降级；不开兜底则 `cloud_fallback_disabled` | 默认部署形态 |
| O | 同步限重试（首次失败重试成功恰 2 次调用；恒失败恰 2 次后 502）、200/201 字与 20000/20001 字边界、空文本 400 | 同步限重试 + 边界 |
| P | 三端点无 token / 垃圾 token 均 401 | 鉴权 |

## 已知 FAIL（1 条，退回 GO 跟进，不阻断本卡验收）

- **H3**：`GET /api/tts/jobs/:id` 完成态的 job 级 `degraded` 字段在 false 时**缺失**（`api/tts.go` 用了 `json:"degraded,omitempty"`），与设计文档 §3.3 契约（完成态携带 `degraded: bool`）不一致；逐句 `sentences[].degraded` 恒在不受影响。修法：去掉 `omitempty`（或改文档）。DO-849 联调若以 job 级字段为准需先落地此修复；逐句标注（验收标准 2 所要求）不受影响。

## 与开发单测的分工

开发单测锁包内状态机（假引擎脚本化）；本套件锁二进制级端到端：真实 VoxCPM HTTP 契约、真实 edge-tts 子进程 argv/stdout、真实超时/拒连、按句发送的 wire 级证据。
