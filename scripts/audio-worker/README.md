# Audio Events & Scene Worker (`scripts/audio-worker/`)

为无独显笔记本（如 Ryzen 5 5600U / 16GB RAM）设计的**零常驻内存**音频事件与声景识别本地 Worker：
- **引擎 1（时间戳音效雷达）**：`mispeech/ced-base` ONNX（527 类 AudioSet，2.0s 窗 / 0.5s 步长滑窗检测；前景音效与 `Speech`/`Music` 分池，避免人声/配乐掩盖敲门、脚步等瞬态音效）。
- **引擎 2（听感与声景描述）**：`mispeech/midashenglm-0.6b-fp32`（通用音频理解，重点识别非人声音效、氛围与细节）。
- **零常驻 + RVC 互斥**：`server.mjs` 仅监听回环 `127.0.0.1:8792`；每次请求先查 `http://127.0.0.1:8791/health`（若 RVC 正在合成则等待其空闲），再启动短命 Python 子进程，跑完即退出并释放全部模型内存。

## 启动命令

```powershell
# 1. 启动本地 Audio Events Worker（仅监听 127.0.0.1:8792）
node scripts/audio-worker/server.mjs --config data/state/audio-worker/config.json --port 8792 --host 127.0.0.1

# 2. 启动独立的 8792 反向隧道映射至 ECS 127.0.0.1:8792
node scripts/tunnel.mjs --forwards 8792 --consoles 0 --console 0
```

## 接口说明
- `GET /health`：返回服务状态、队列长度、引擎配置与最近一次运行耗时/峰值内存。
- `POST /analyze`：接收 `{ jobId?, audioBase64, format?, prompt?, maxDurationSec?, includeSed?, includeCaption? }`，经本机 `ffmpeg` 转成 16kHz 单声道 WAV（硬限 ≤60s）后分析并返回 `{ ok, durationSec, events, background, caption, summaryText, stages, peakRssMb }`。
