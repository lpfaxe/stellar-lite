# Stellar Lite local Voice Worker (extracted from dsh-plugin-tts)

A standalone local Node worker for the two synthesis paths Stellar Lite needs:
**Edge TTS** and **Edge TTS → local RVC**. It does not load DSH, does not register
Agent tools, does not send QQ messages and does not open a listening port.

## Provenance

Extracted from **@memef1f1y/dsh-plugin-tts 0.12.1** (MIT, github.com/1624318455/dsh-plugin-tts).
Original install inspected: upstream installed worker package (local installation path omitted).

| File | Origin/change |
|---|---|
| edge-worker-source.mjs | Verbatim EDGE TTS worker string (WORKER_SRC constant) from lib/index.mjs |
| rvc-server.py | Same HTTP API as the plugin server, using the local rvc-portable variant with the 2026-12-07 newer RVC layout patch (infer/vc + infer/module); still needs the external RVC runtime + model |
| index.mjs | Minimal extraction/adaptation of the plugin's Edge spawn + RVC config/load/convert host logic; added CLI and JSONL stdin/stdout; removed DSH routes, UI, other providers |
| LICENSE-upstream.txt | MIT license copied from the plugin |
| NOTICE.md | Attribution and modification notice |

This is an isolated prototype, not a production service. It is meant to be invoked
by a trusted local supervisor only. It has no authentication, listening socket,
queue, retry scheduler or QQ logic.

## Requirements

- Node.js >= 22 (tested on v24.22.3).
- Internet access for Edge TTS (text is sent to Microsoft's online TTS endpoint).
- Only for the RVC path: a running local RVC inference server compatible with the
  plugin protocol (GET /health, POST /load, POST /convert), plus an .pth model,
  optional .index, the RVC runtime and its Python environment.
- ffprobe is optional for validating the produced file; it is not required by the worker.

## CLI

    node scripts/voice-worker/index.mjs --text "你好，这是语音合成测试。"
    node scripts/voice-worker/index.mjs --text "hello" --voice zh-CN-XiaoyiNeural --out-dir ./voice-output
    node scripts/voice-worker/index.mjs --text "hello" --provider rvc --config ./voice-config.json
    node scripts/voice-worker/index.mjs --jsonl --config ./voice-config.json
    node scripts/voice-worker/index.mjs --help

Default output directory is the OS temp dir under stellar-voice-worker. Files older
than the newest 40 audio files are pruned by the worker. The JSON result contains
ok, provider, file, bytes, elapsedMs (and retries for Edge, stages for RVC).
Errors are JSON on stderr with ok=false, code and error; exit code is 1.

## Config example

See config.example.json. Top-level: provider, voice, outDir, rvc object. CLI flags
override top-level provider/voice/outDir and the main RVC fields. Relative paths
for model/index are passed to the local RVC server as given; absolute paths are
recommended. Keep model paths and credentials out of logs and prompts.

RVC defaults mirror the upstream host: baseUrl http://127.0.0.1:4892, baseVoice
zh-CN-YunyangNeural, f0Method rmvpe, indexRate 0.75, f0UpKey 0, resampleSr 40000,
rmsMixRate 0.25, protect 0.33, filterRadius 3, spkId 0. The old Stellar config used
the local voice guanguanV1 and baseVoice zh-CN-XiaoyiNeural; these are deployment
settings, not hard-coded here.

## JSONL worker mode

Send one JSON object per line on stdin; the worker replies one JSON object per line
on stdout. Example request:

    {"id":"job-1","text":"你好","provider":"edge-tts","voice":"zh-CN-XiaoyiNeural"}

The request can override provider, voice, outDir and rvc fields. The worker is
intentionally local-only: do not expose it on a network or accept requests from
untrusted callers. It enforces: non-empty text, max 300 characters, Edge spawn
timeout 45s, RVC /load and /convert timeouts 180s. It does not split long text;
the caller must split after punctuation and merge if needed.

## What was deliberately not extracted

- DSH webServer routes / session-event listener / settings UI / client.js.
- Other providers: Google Cloud, Index-TTS2, Breeze, CosyVoice, GPT-SoVITS, Piper, etc.
- DSH's auto-reading UI, approval alert playback and chunked player.
- Any auth, persistence queue, job scheduler or message delivery. Those belong to
  the future Lite adapter. The worker only synthesizes a file and returns its path.

## Verified

- node --check passed for index.mjs, edge-worker-source.mjs and smoke.mjs.
- Real Edge synthesis: text "你好，这是一条本地语音合成测试。" produced an MP3
  of 21456 bytes in ~1.3s; ffprobe reported mp3, 3.576s, 48kb/s. A second smoke
  produced 19440 bytes in 1.141s; JSONL mode produced 20304 bytes in 1.25s.
- RVC on CPU: first run 22.076s total (Edge 1.310s + load 0.579s + convert
  20.184s), 249138-byte WAV, ffprobe 3.113675s; warm smoke 7.822s (convert 5.8s),
  222164-byte WAV. The local RVC server reported cuda_available=false, device=cpu.
  It was started temporarily for the test and stopped afterward (health endpoint failed).
- Quality/listening, GPU performance and QQ record delivery were not tested.

## Minimal smoke test

    node scripts/voice-worker/smoke.mjs
    node scripts/voice-worker/smoke.mjs --rvc-config ./voice-config.json

The smoke test uses the non-sensitive text "你好，这是一条语音合成测试。" and writes
to a temporary directory, verifying the output file exists and has audio header bytes.

## HTTP server and ECS integration (Vela, 2026-12-16)

ECS 的 VoiceService 调用 loopback HTTP worker：`/synthesize` 返回 base64 音频；不负责 QQ 发送。

    node scripts/voice-worker/server.mjs --config ./voice-config.json

再用本机 SSH 身份开独立反穿隧道，仅把 8791 映射到 ECS 的 127.0.0.1，不开放公网端口：

    node scripts/tunnel.mjs --forwards 8791 --consoles 0 --console 0

ECS 侧 core/voice + tools/voice 负责队列、状态、TTL 和 OneBot record 发送。Vela 已启用，Cetus 未启用。完整变动见 docs/changes/2026-12-16-voice-send-end-to-end.md。当前本地 RVC/HTTP/tunnel 进程是用托管后台任务启动的，重启电脑后需要按上面命令重新启动（尚未安装开机自启）。

## On-demand RVC lifecycle (v9, 2026-12-16)

RVC 不再需要常驻。在 config 的 rvcLifecycle 中设 autoStart:true、launch.command/args/cwd、idleShutdownMs（默认 120000）。第一次 /synthesize 会启动 rvc-server.py 并轮询 rvc.baseUrl + /health；并发请求共享同一次启动；最后一个请求结束后空闲 idleShutdownMs 自动发送 SIGTERM 停止，超时再 SIGKILL。只停自己启动的进程（owned），手工启动的外部 RVC 不会被误杀。

/health 的 rvc 字段显示 owned、running、starting、activeRequests、spawnCount、idleShutdownMs、lastError。当前本机配置 data/state/voice-worker/config.json 已设 autoStart:true、idleShutdownMs:120000、launch 指向 rvc-portable 的 venv + scripts/voice-worker/rvc-server.py + guanguanV1 路径；config.example.json 给出占位示例（默认 autoStart:false）。

注意：若 Voice HTTP 进程被强制杀死（未走 close/SIGTERM），它启动的 RVC 子进程可能残留；正常退出/空闲会清理。仍需按上面独立隧道命令把 8791 暴露给 ECS。

## Optional Edge provider configuration

The public release does not bundle provider or client token literals. If you independently have authorized access to the optional Edge provider, set STELLAR_EDGE_CLIENT_TOKEN in your private worker environment. Otherwise the Edge worker fails closed; it does not supply a token or call the provider. Never commit this environment value.
