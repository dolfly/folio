# Folio SPA — 朗读（TTS）集成设计文档

> 子卡 DO-849「SPA TTS 集成」（父任务 DO-843），依赖 DO-847（本地 mili-tts 引擎）与 DO-848（服务端 TTS 接口）。

## 1. 目标与范围

在阅读器里加入整本书「朗读」：按句流式合成与播放、逐字高亮（卡拉 OK），本地 mili-tts 引擎为默认，云端仅作为**显式开启**的可用性兜底，并做文本预处理纠正 mili 的已知误读。范围限于 SPA 前端；服务端 TTS（DO-848）只作为兜底被调用。

## 2. 关键架构决策

### 2.1 纯 `src/tts/` 核心 + 薄 Vue UI

沿用 DO-783 的「Vue 外壳 + 命令式引擎」双层架构。所有 TTS 逻辑放进可单测的 TypeScript 模块 `src/tts/`，Vue 组件 `ReadAloud.vue` 只做三件事：绑定 localStorage、把引擎适配器接进来、渲染播放条与高亮。

```
src/tts/
  preprocess.ts   文本预处理（数字/金额/百分比/年份/电话、英文音译），带 mapBack
  split.ts        分句（与服务端 split.go 同口径）
  timeline.ts     逐字时间轴（timingSpans / spanIndexAt / restSeconds / rested）
  mili.ts         本地 wasm 引擎加载与逐句合成
  cloud.ts        服务端 TTS 客户端（同步 ≤200 字 / 异步 job）
  decode.ts       云端音频解码（AudioContext.decodeAudioData）
  resample.ts     线性重采样（mili 24 kHz → AudioContext 采样率）
  sink.ts         WebAudio 输出
  player.ts       流式播放器（暂停/恢复/停止、逐帧 tick、finished 状态）
  settings.ts     云端兜底开关（folio.tts.cloudFallback，默认关）
  text-source.ts  取书页文本（复用 textstore）
  readaloud.ts    编排：预处理 → 分句 → 逐句合成 → 入队
```

### 2.2 本地优先、云端兜底默认关闭

- 默认只走本地 mili-tts，全程离线，音频只在设备上播放与缓存。
- 云端兜底由 `folio.tts.cloudFallback` 开关控制，默认 `false`；用户开启时 UI 明确提示「文字将离开设备」。
- 兜底是**逐句**的：本地引擎缺失或某句合成失败时，该句交给服务端；服务端在响应里带 `source`（`voxcpm` / `edgetts`）与 `degraded`，阅读器据此标出「云端朗读 / 降级」。

### 2.3 文本预处理：先规范化，再分句

服务端 `SplitSentences` 以 `.` 分句，而 `￥1,299.00` 这类金额里的 `.` 会被误断。因此预处理**必须在分句之前**完成：

- 金额（`￥1,299.00` → `一千二百九十九元`）、百分比（`3.5%～7.8%` → `百分之三点五至百分之七点八`）、年份区间（`1998—2002年` → 逐位读）、电话号码（`010-12345678` 逐位读）、普通小数/整数，全部改写成无 `.` 的中文读法。
- 英文连续串音译为读音（如 `Web` → `万维网`），避免字母逐个拼读。
- 分词扫描器产出 `Segment`，`mapBack(engineIndex)` 把改写后的引擎文本 UTF-16 下标映射回**原书文本**，供高亮定位。

### 2.4 流式播放、背压与 finished 状态

- mili 引擎逐句（≤60 字）合成，`readaloud` 逐句 `enqueue`，播放器边合成边放，不整章驻留内存。
- **生产者背压**：`readaloud` 在合成下一句前先 `await player.whenBufferedBelow(12s)`，本地引擎合成 8–15× 实时也最多只缓冲 ~12s 音频（约 3–4 句），内存不随书长线性增长；播放器在 `tick()` 排空时唤醒等待中的生产者。
- `Player.finished` 区分「异步合成仍在入队」与「队列排空、真正结束」：生产者 `finish()` 只标记结束，只有 tick 发现队列空且 finished 才进入 `ended`。
- 本地合成失败且未开云端兜底时，`speak()` 上报错误并中止（不再静默跳句），UI 提示可开启云端兜底。

### 2.5 逐字高亮：引擎时间轴 + 原文字符映射

mili 每个 token 的时长与文本 span 精确对齐，`timingSpans` 把引擎输出转成 UTF-16 span + 毫秒时间轴；`spanIndexAt` 用二分回答「t 时刻在读哪个字」。`readaloud` 把引擎文本 span 经 `mapBack` 映射回原书字符，高亮落在读者看到的字上。云端句没有 token 级时长，退化为整句一条 span。

### 2.6 采样率：mili 24 kHz 重采样播放

mili 输出 24 kHz / hop 256，播放需与 `AudioContext.sampleRate` 一致；本地句入队前 `resample`（线性插值）到 sink 采样率。高亮时间轴保持毫秒，不受重采样影响。

### 2.7 句间停顿：按 reading.js 口径自拼

每句结尾的停顿时长由 `restSeconds`（上一句末尾标点 + 下一句开头是否换行）决定，`rested` 以整帧追加静音，复刻上游 demo 的 `rest()` / `rested()` 行为。

### 2.8 资产：锁定 dolfly/mili-tts release，不拷贝 wasm

wasm 与胶水代码锁定 `dolfly/mili-tts` 的 `v0.2.0-dolfly.1`，权重锁定上游 `kevinzhow/mili-tts` 修订 `71f78eee...`；经 Cache API 下载并缓存，首次下载后离线可用。

## 3. 数据流

```
原书文本 textstore
  → planReadAloud：preprocessForMili（mapBack 记录）→ splitSentences
  → 逐句 speak：
       本地可用 → mili.synthesize（restSeconds/rested 加停顿）
                  → 重采样 → player.enqueue（本地 span）
       本地失败且云端兜底开 → cloud.synthesize（>200 字先 chunkForSync）
                  → decodeAudio → player.enqueue（整句 span，source=cloud）
  → Player.tick（requestAnimationFrame）→ onHighlight → 高亮条
```

## 4. 服务端契约（DO-848）

- `POST /api/tts/synthesize`（同步，≤200 字）→ `{ audio, format, source, degraded }`。
- `POST /api/tts/jobs` + `GET /api/tts/jobs/:id`（异步，≤20000 字）→ `{ job: { id, status, degraded, sentences[] } }`。
- 每句响应的 `source`/`degraded` 直接透传到 UI；job 级 `degraded` 不再 `omitempty`（本次修复）。

## 5. 测试

- `test/tts-preprocess.test.ts`：三个已知误读（金额、年份区间、百分比区间、电话）与英文音译、mapBack。
- `test/tts-timeline.test.ts`：时间轴构建、二分定位、句间停顿、静音追加。
- `test/tts-split.test.ts`：分句与服务端 `split.go` 同口径。
- `test/tts-player.test.ts`：流式状态机（finished/暂停/恢复/高亮/内存释放）与背压水位查询（`bufferedSec` / `whenBufferedBelow`）。
- `test/tts-readaloud.test.ts`：编排路由（本地默认、云端仅开关开启时兜底、双引擎缺失报错）、本地失败上报中止（B2）、生产者背压（B1）。
- `test/tts-cloud.test.ts`：同步/异步端点、base64、长句分块。
- `test/tts-settings.test.ts`：云端兜底开关默认关。

## 6. 遗留与后续

- 云端异步 job 返回结构已按 DO-848 对齐，但真实端到端联调需在有服务端与 mili 权重的环境验证。
- 逐字高亮依赖 mili token 时长；若上游 token 与字符非一一对应，需要按 pinyin/音素再做一次聚合。
