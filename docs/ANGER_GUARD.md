# 家庭发火检测与温和语音提示（Anger Guard）

本功能在豆梨现有语音后台（`server/gateway.mjs`、`server/speech-detector.mjs`、`server/providers.mjs`）和 ESP32 协议基础上，增加「本地初筛 → 情绪与语义双重判定 → 防抖与冷却状态机 → 温和幽默语音提醒」四步闭环。**默认关闭**，不落盘录音，不 24 小时上传音频，不污染个人对话历史和长期记忆。

## 1. 四步隐私优先架构

```mermaid
flowchart LR
  Mic[ESP32 / 电脑麦克风 16kHz PCM] --> S1["1. 本地轻量初筛 (RAM)<br/>WebRTC VAD + 音量/分贝 + 持续 3-5s 窗口"]
  S1 -->|安静 / 正常说话 / 短促呼喊| Drop[直接丢弃 · 0 上游调用]
  S1 -->|持续高能量人声短片段| S2["2. 情绪 + 语义双重判定<br/>asr_llm / multimodal / sensevoice"]
  S2 -->|电视吵架 / 笑声 / 看球呐喊 / 低置信度| Filter[误报过滤]
  S2 -->|高置信度发火命中| S3["3. 防抖与冷却状态机<br/>滑动窗二次确认 + 冷却静默 + 静音时段"]
  S3 -->|仅单次命中 / 冷却期 / 静音时段| Silent[保持静默]
  S3 -->|连续命中确认| S4["4. 温和幽默提示 + 协议下发<br/>llm emotion + alert + TTS/Opus 播报"]
```

### 各阶段职责

1. **本地轻量初筛（`AcousticPreScreener`）**
   - 复用 `server/speech-detector.mjs` 的嵌入式 WebRTC VAD 和 `server/audio.mjs` 的 `rms()` 计算。
   - 仅在内存中保留短时环形缓冲（默认持续 `3500 ms` 高能量人声，可调 `2000–10000 ms`），安静、普通交谈和短于阈值的单声呼喊直接丢弃，不写入磁盘，不上传任何云服务。
2. **情绪 + 语义双重判定（`classifyAngerWindow`）**
   - 输出统一结构：`{ is_angry, confidence, category, reason, source }`。
   - 支持三种可插拔模式：
     - `asr_llm`（默认）：直接复用豆梨已配置的语音识别（`models.asr`）和对话模型（`models.daily`），结合声学摘要与短文本判断是否真发火，自动过滤 `media`（电视/视频吵架）、`laughter`（大笑打闹）、`cheering`（看球/游戏呐喊）、`call_out`（喊吃饭/隔屋叫人）。不携带个人记忆或历史记录。
     - `multimodal`：通过 OpenAI 兼容 `input_audio` 接口，将短时 WAV 片段直传多模态音频模型，由模型同时感知语气和语义。
     - `sensevoice`：对接本地或局域网 SenseVoice HTTP 接口（默认 `http://127.0.0.1:50000/api/v1/asr`），先按 `<|ANGRY|>` / `<|BGM|>` / `<|Laughter|>` 声学标签过滤，再按需结合语义复核。
3. **防抖与冷却状态机（`AngerGuard`）**
   - **二次确认防抖**：默认在 `45` 秒滑动窗口内连续命中 `2` 次高置信度才触发，拦住单句“吃饭啦！”或偶发大嗓门。
   - **冷却静默**：触发一次提醒后默认冷却 `240` 秒（4 分钟，可设 `60–3600` 秒），期间不再重复插嘴，也不发起上游判定调用。
   - **开关与静音时段**：`enabled: false` 时零上游调用、零播报；支持配置跨夜静音时段（如 `23:00–07:00`）。
   - **异步竞争保护**：若判定请求返回前功能被关闭、连接断开或进入冷却，晚到结果直接丢弃。
4. **温和幽默语音提示与 ESP32 协议联动**
   - 内置 5 条温和、不评判、不火上浇油的中文提示语（支持自定义与无连续重复随机轮换）。
   - 复用现有豆梨 / 小智 WebSocket 下行协议，无需更改现有固件即可工作：
     - `{"type":"llm","emotion":"relaxed","text":"..."}`（屏幕柔和表情）
     - `{"type":"alert","status":"降温小提醒","message":"...","emotion":"relaxed"}`（屏幕柔和降温卡片）
     - `{"type":"anger_guard","state":"triggered",...}`（管理端与扩展事件）
     - `tts/start` → `tts/sentence_start` → 20 ms Opus 音频帧（经 `AudioPacer` 平滑下发）→ `tts/sentence_end` → `tts/stop`（遵循设备音量与夜间音量）。

## 2. 无硬件本地模拟与自动化测试

在 ESP32 尚未到手时，无需实体硬件与外部 API Key，即可完整跑通检测、判定、防抖、冷却、WebSocket 与 Opus 音频下发链路：

```sh
# 运行 6 大核心场景 + 模拟 ESP32 WebSocket/Opus 端到端链路
npm run simulate:anger-guard

# 查看 JSON 报告或单跑指定场景
node scripts/simulate-anger-guard.mjs --json
node scripts/simulate-anger-guard.mjs --scenario cooldown

# 运行发火检测专项自动化测试
node --test tests/anger-guard.test.mjs

# 运行全量回归与前端构建
npm test
npm run build
```

管理后台也提供只读状态接口 `GET /api/anger-guard/status`，可随时查看配置与在线连接的监护状态（不含任何录音或转写原文）。

## 3. 配置参数说明

通过管理页 **「设置 → 声音与语音 → 家庭情绪降温提醒（防发火）」** 或 `PUT /api/settings`（`angerGuard` 字段）配置：

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `false` | 功能总开关；关闭时零判定、零播报 |
| `sensitivity` | `"medium"` | 灵敏度预设：`low`（RMS 0.14 / 4.5s / 0.82）、`medium`（0.09 / 3.5s / 0.75）、`high`（0.06 / 3.0s / 0.68） |
| `classifier` | `"asr_llm"` | 判定模式：`asr_llm` / `multimodal` / `sensevoice` |
| `sustainMs` | `3500` | 本地初筛持续高能量时长（2000–10000 ms） |
| `confirmCount` | `2` | 滑动窗口内二次确认命中次数（1–5） |
| `confirmWindowSeconds` | `45` | 二次确认滑动时间窗（10–300 秒） |
| `cooldownSeconds` | `240` | 触发后冷却静默时长（60–3600 秒） |
| `quietHours` | `{ enabled: false, start: "23:00", end: "07:00" }` | 静音免打扰时段（支持跨夜） |
| `prompts` | 5 条默认温和话术 | 自定义轮换提示语（1–20 条，每条 ≤200 字） |

## 4. ESP32 到手后的接线、烧录与启用步骤

1. **硬件核对与供电**
   - 确认开发板为兼容板型（仓库已验证板型为 **微雪 ESP32-S3-AUDIO-Board**，带板载麦克风、ES8311/ES7210 音频链路与扬声器接口）。
   - 连接扬声器与 USB-C 供电线，勿改动板载音频引脚定义；详见证件与原理图参考 [固件说明](FIRMWARE.md)。
2. **固件构建与烧录（如需刷写豆梨长连接固件）**
   - 本仓库固件补丁位于 `firmware/douli-persistent-connection.patch`（基于 `xiaozhi-esp32 v2.5.2`）。
   - 在已安装 **ESP-IDF v6.1** 的开发机上按 [固件说明](FIRMWARE.md#构建与刷写边界) 先完整备份 16 MB Flash，再运行 `scripts/build-firmware.ps1` 构建并仅刷写核对后的应用分区（不覆盖 NVS 与唤醒资源）。
   - 若板子已预装兼容小智协议固件（支持自定义 OTA 地址），可直接跳到第 3 步配对。
3. **启动后台与配对**
   - 电脑与 ESP32 接入同一私人 Wi-Fi，运行 `npm run build && npm start`，打开 `http://127.0.0.1:8788`。
   - 先在「设置 → 模型连接」配置对话、ASR、TTS 服务（或本地 SenseVoice 地址）。
   - 在设备页开启配对，填入局域网 OTA 地址并核对配对码完成授权。
4. **启用「家庭发火提醒」并实机校准**
   - 打开 **「设置 → 声音与语音 → 家庭情绪降温提醒（防发火）」**，勾选「开启家庭发火温和提醒」，点击保存。
   - 支持两种运行方式：
     - **伴随对话模式**：ESP32 唤醒处于监听状态时自动并行监测，无需额外指令。
     - **专属环境监护模式（`mode: "ambient"`）**：客户端发送 `{"type":"listen","state":"start","mode":"ambient"}` 进入纯监护监听，普通说话不进入聊天历史与记忆，仅在发火确认时播报温和提醒。
   - **实机验证建议**：先用正常音量聊天确认不误触发；再测试单次大声喊话确认被防抖拦截；最后模拟连续大声争执，根据客厅距离与环境底噪微调「灵敏度」与「初筛持续时长」。

## 5. 当前验证边界说明

- 本次开发在无实体 ESP32、无本机 ESP-IDF 工具链环境下完成：所有后端逻辑、状态机、设置校验、WebSocket / Opus v3 下行协议均已通过离线自动化测试与本地模拟脚本验证。
- 现有豆梨固件（`2.5.2.11`）在深度待机（`standby`）期间遵循隐私设计不上传音频；如需在「未唤醒深度待机」下也由板端本地检测高分贝再唤醒上传，待实机与 ESP-IDF 工具链就绪后再基于板端 AFE 电平诊断（`WakeAudio`）追加固件侧可选开关并做真机烧录验收。
- 真人声学收音距离、客厅混响、多人口音与真实云端模型误报率需在 ESP32 到手后结合实际环境进一步调优。
