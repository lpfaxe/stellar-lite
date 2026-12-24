#!/usr/bin/env python3
"""
Local Audio Events & Scene Analyzer (CED-Base ONNX + MiDashengLM-0.6B).
Runs as a short-lived subprocess so 100% of model RAM is reclaimed on exit.
Outputs a single JSON object to stdout; diagnostics go to stderr.
"""
import argparse
import ctypes
import gc
import json
import os
import re
import sys
import time
from pathlib import Path

import numpy as np
import soundfile as sf


def get_peak_rss_mb() -> int:
    try:
        if os.name == "nt":
            from ctypes import wintypes

            class PROCESS_MEMORY_COUNTERS(ctypes.Structure):
                _fields_ = [
                    ("cb", wintypes.DWORD),
                    ("PageFaultCount", wintypes.DWORD),
                    ("PeakWorkingSetSize", ctypes.c_size_t),
                    ("WorkingSetSize", ctypes.c_size_t),
                    ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                    ("PagefileUsage", ctypes.c_size_t),
                    ("PeakPagefileUsage", ctypes.c_size_t),
                ]

            k32 = ctypes.windll.kernel32
            k32.GetCurrentProcess.restype = wintypes.HANDLE
            psapi = ctypes.windll.psapi
            psapi.GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESS_MEMORY_COUNTERS), wintypes.DWORD]
            psapi.GetProcessMemoryInfo.restype = wintypes.BOOL
            pmc = PROCESS_MEMORY_COUNTERS()
            pmc.cb = ctypes.sizeof(PROCESS_MEMORY_COUNTERS)
            handle = k32.GetCurrentProcess()
            if psapi.GetProcessMemoryInfo(handle, ctypes.byref(pmc), pmc.cb):
                return int(round(pmc.PeakWorkingSetSize / (1024 * 1024)))
        else:
            import resource
            ru = resource.getrusage(resource.RUSAGE_SELF)
            val = ru.ru_maxrss
            if sys.platform == "darwin":
                return int(round(val / (1024 * 1024)))
            return int(round(val / 1024))
    except Exception:
        pass
    return 0


def fmt_mmss(sec: float) -> str:
    s = max(0, int(round(sec)))
    return f"{s // 60:02d}:{s % 60:02d}"


def resolve_path(raw: str, repo_root: Path) -> Path:
    p = Path(raw)
    return p if p.is_absolute() else (repo_root / p).resolve()


def load_wav_16k_mono(wav_path: Path, max_duration_sec: float):
    import torch
    import torchaudio

    data, sr = sf.read(str(wav_path), dtype="float32", always_2d=True)
    mono = data.mean(axis=1)
    if sr != 16000:
        t = torch.from_numpy(mono).unsqueeze(0)
        mono = torchaudio.functional.resample(t, sr, 16000).squeeze(0).numpy()
        sr = 16000
    orig_sec = len(mono) / float(sr)
    max_samples = int(max_duration_sec * sr)
    clipped = False
    if max_samples > 0 and len(mono) > max_samples:
        mono = mono[:max_samples]
        clipped = True
    return mono.astype(np.float32), sr, round(orig_sec, 2), round(len(mono) / float(sr), 2), clipped


def run_ced_sed(mono: np.ndarray, sr: int, cfg: dict, labels_meta: dict, repo_root: Path):
    import onnxruntime as ort

    t0 = time.time()
    sed_cfg = cfg.get("sed") or {}
    model_dir = resolve_path(cfg.get("cedModelDir", "data/state/audio-worker/models/ced-base"), repo_root)
    onnx_path = model_dir / "model.onnx"
    cfg_path = model_dir / "config.json"
    if not onnx_path.exists() or not cfg_path.exists():
        raise FileNotFoundError(f"CED-Base model files missing in {model_dir}")

    with open(cfg_path, "r", encoding="utf-8-sig") as f:
        model_cfg = json.load(f)
    id2label = {int(k): str(v) for k, v in (model_cfg.get("id2label") or {}).items()}

    threads = max(1, int(cfg.get("torchThreads", 6)))
    so = ort.SessionOptions()
    so.intra_op_num_threads = threads
    so.inter_op_num_threads = 1
    sess = ort.InferenceSession(str(onnx_path), so, providers=["CPUExecutionProvider"])
    input_name = sess.get_inputs()[0].name

    win_sec = max(0.5, float(sed_cfg.get("windowSec", 2.0)))
    step_sec = max(0.25, float(sed_cfg.get("stepSec", 0.5)))
    batch_size = max(1, int(sed_cfg.get("batchSize", 8)))
    suspected_th = float(sed_cfg.get("suspectedThreshold", 0.15))
    medium_th = float(sed_cfg.get("mediumThreshold", 0.25))
    high_th = float(sed_cfg.get("highThreshold", 0.35))
    max_events = max(1, int(sed_cfg.get("maxEvents", 15)))

    win_samples = int(round(win_sec * sr))
    step_samples = int(round(step_sec * sr))

    windows = []
    win_times = []
    n_samples = len(mono)
    if n_samples <= win_samples:
        chunk = mono
        if len(chunk) < win_samples:
            chunk = np.pad(chunk, (0, win_samples - len(chunk)), mode="constant")
        windows.append(chunk)
        win_times.append((0.0, round(max(0.5, n_samples / float(sr)), 2)))
    else:
        pos = 0
        while pos < n_samples:
            end = min(n_samples, pos + win_samples)
            chunk = mono[pos:end]
            if len(chunk) < win_samples:
                chunk = np.pad(chunk, (0, win_samples - len(chunk)), mode="constant")
            windows.append(chunk)
            win_times.append((round(pos / float(sr), 2), round(end / float(sr), 2)))
            if end >= n_samples:
                break
            pos += step_samples

    all_probs = []
    for i in range(0, len(windows), batch_size):
        batch_np = np.stack(windows[i : i + batch_size], axis=0).astype(np.float32)
        out = sess.run(None, {input_name: batch_np})[0]
        if out.min() < 0.0 or out.max() > 1.0:
            out = 1.0 / (1.0 + np.exp(-np.clip(out, -30.0, 30.0)))
        all_probs.append(out)

    probs = np.concatenate(all_probs, axis=0)  # (num_windows, num_classes)

    del sess, all_probs, windows
    gc.collect()

    bg_set = set(labels_meta.get("backgroundLabels") or [])
    ignored_set = set(labels_meta.get("ignoredLabels") or [])
    labels_zh = labels_meta.get("labelsZh") or {}

    bg_summary = []
    for cid, cname in id2label.items():
        if cname in bg_set:
            col = probs[:, cid]
            mx = float(col.max())
            if mx >= 0.25:
                cov = float((col >= 0.30).mean())
                bg_summary.append({
                    "label": cname,
                    "labelZh": labels_zh.get(cname, cname),
                    "maxScore": round(mx, 3),
                    "coverageRatio": round(cov, 2),
                })
    bg_summary.sort(key=lambda x: x["maxScore"], reverse=True)
    bg_summary = bg_summary[:5]

    fg_events = []
    num_win = len(win_times)
    for cid, cname in id2label.items():
        if cname in bg_set or cname in ignored_set:
            continue
        col = probs[:, cid]
        if float(col.max()) < suspected_th:
            continue

        # Merge active adjacent windows (gap <= 1 skipped window)
        active_indices = [idx for idx in range(num_win) if float(col[idx]) >= suspected_th]
        groups = []
        for idx in active_indices:
            if not groups or idx - groups[-1][-1] > 2:
                groups.append([idx])
            else:
                groups[-1].append(idx)

        for grp in groups:
            scores = [float(col[idx]) for idx in grp]
            mx = max(scores)
            avg = sum(scores) / len(scores)
            best_idx = grp[int(np.argmax(scores))]
            s_sec = win_times[grp[0]][0]
            e_sec = win_times[grp[-1]][1]
            peak_sec = round((win_times[best_idx][0] + win_times[best_idx][1]) / 2.0, 2)
            conf = "high" if mx >= high_th else ("medium" if mx >= medium_th else "suspected")
            fg_events.append({
                "startSec": s_sec,
                "endSec": e_sec,
                "peakSec": peak_sec,
                "timeRange": f"{fmt_mmss(s_sec)}-{fmt_mmss(e_sec)}",
                "label": cname,
                "labelZh": labels_zh.get(cname, cname),
                "maxScore": round(mx, 3),
                "avgScore": round(avg, 3),
                "confidence": conf,
            })

    fg_events.sort(key=lambda x: (x["maxScore"], x["avgScore"]), reverse=True)
    fg_events = fg_events[:max_events]

    return {
        "events": fg_events,
        "background": bg_summary,
        "windows": num_win,
        "elapsedMs": int(round((time.time() - t0) * 1000)),
    }


def clean_caption_text(raw: str) -> str:
    txt = re.sub(r"<think>[\s\S]*?</think>", "", raw or "", flags=re.IGNORECASE)
    return txt.strip()


def run_midasheng_caption(mono: np.ndarray, sr: int, cfg: dict, prompt: str, repo_root: Path):
    import torch
    from transformers import AutoModelForCausalLM, AutoProcessor, AutoTokenizer, logging as hf_logging

    hf_logging.set_verbosity_error()
    t0 = time.time()
    model_dir = resolve_path(cfg.get("captionModelDir", "data/state/audio-worker/models/midashenglm-0.6b-fp32"), repo_root)
    if not (model_dir / "config.json").exists():
        raise FileNotFoundError(f"MiDashengLM model files missing in {model_dir}")

    dtype_name = str(cfg.get("captionDtype", "float32")).lower()
    dtype = torch.bfloat16 if dtype_name in ("bf16", "bfloat16") else torch.float32

    tokenizer = AutoTokenizer.from_pretrained(str(model_dir), local_files_only=True)
    processor = AutoProcessor.from_pretrained(str(model_dir), trust_remote_code=True, local_files_only=True)
    model = AutoModelForCausalLM.from_pretrained(
        str(model_dir),
        trust_remote_code=True,
        local_files_only=True,
        low_cpu_mem_usage=True,
        dtype=dtype,
    )
    model.eval()

    default_prompt = "Write the detailed caption about this audio within 1-2 sentences."
    user_prompt = (prompt or "").strip() or default_prompt

    chunk_sec = max(5.0, min(15.0, float(cfg.get("captionChunkSec", 10.0))))
    chunk_samples = int(chunk_sec * sr)
    chunks = []
    if len(mono) <= chunk_samples:
        chunks.append((0.0, len(mono) / float(sr), mono))
    else:
        pos = 0
        while pos < len(mono):
            end = min(len(mono), pos + chunk_samples)
            if end - pos >= int(0.8 * sr) or not chunks:
                chunks.append((pos / float(sr), end / float(sr), mono[pos:end]))
            pos = end

    outputs = []
    with torch.no_grad():
        for s_sec, e_sec, seg in chunks:
            messages = [
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": user_prompt},
                        {"type": "audio", "audio": seg},
                    ],
                }
            ]
            inputs = processor.apply_chat_template(
                messages,
                tokenize=True,
                add_generation_prompt=True,
                add_special_tokens=True,
                return_dict=True,
            ).to(device=model.device, dtype=model.dtype)

            gen = model.generate(
                **inputs,
                do_sample=False,
                max_new_tokens=96,
                repetition_penalty=1.05,
            )
            text = clean_caption_text(tokenizer.batch_decode(gen, skip_special_tokens=True)[0])
            if len(chunks) > 1:
                outputs.append(f"[{fmt_mmss(s_sec)}-{fmt_mmss(e_sec)}] {text}")
            else:
                outputs.append(text)

    del model, processor, tokenizer
    gc.collect()

    return {
        "caption": "\n".join([o for o in outputs if o]).strip(),
        "dtype": dtype_name,
        "chunks": len(chunks),
        "elapsedMs": int(round((time.time() - t0) * 1000)),
    }


def build_summary_text(events: list, background: list, caption: str) -> str:
    lines = []
    if events:
        lines.append("【音效时间轴(CED-Base)】")
        for ev in events:
            tag = "高置信" if ev["confidence"] == "high" else ("中置信" if ev["confidence"] == "medium" else "疑似")
            lines.append(f"- {ev['timeRange']} (峰值 {ev['peakSec']}s) {ev['labelZh']} [{ev['label']}] ({tag} {ev['maxScore']:.2f})")
    else:
        lines.append("【音效时间轴(CED-Base)】未检出明显前景非人声音效（阈值以上）")

    if background:
        bg_parts = [f"{b['labelZh']}({b['maxScore']:.2f}, 覆盖{int(b['coverageRatio']*100)}%)" for b in background]
        lines.append("【背景声】" + "、".join(bg_parts))

    if caption:
        lines.append("【声景听感(MiDashengLM-0.6B)】" + caption)

    return "\n".join(lines)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--wav", required=True)
    parser.add_argument("--config", required=True)
    parser.add_argument("--prompt", default="")
    parser.add_argument("--sed", type=int, default=1)
    parser.add_argument("--caption", type=int, default=1)
    parser.add_argument("--max-duration", type=float, default=0.0)
    args = parser.parse_args()

    repo_root = Path(__file__).resolve().parents[2]
    cfg_path = Path(args.config)
    with open(cfg_path, "r", encoding="utf-8-sig") as f:
        cfg = json.load(f)

    hf_cache = resolve_path(cfg.get("hfCacheDir", "data/state/audio-worker/hf-cache"), repo_root)
    hf_cache.mkdir(parents=True, exist_ok=True)
    os.environ["HF_HOME"] = str(hf_cache)
    os.environ.setdefault("HF_HUB_OFFLINE", "1")
    os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

    import torch
    torch.set_num_threads(max(1, int(cfg.get("torchThreads", 6))))

    labels_path = Path(__file__).resolve().parent / "labels-zh.json"
    with open(labels_path, "r", encoding="utf-8-sig") as f:
        labels_meta = json.load(f)

    max_dur = args.max_duration if args.max_duration > 0 else float(cfg.get("maxDurationSec", 60.0))
    max_dur = min(60.0, max(1.0, max_dur))
    mono, sr, orig_sec, used_sec, clipped = load_wav_16k_mono(Path(args.wav), max_dur)

    stages = {}
    events = []
    background = []
    caption_text = ""
    caption_meta = {}

    if args.sed:
        sed_res = run_ced_sed(mono, sr, cfg, labels_meta, repo_root)
        events = sed_res["events"]
        background = sed_res["background"]
        stages["sedMs"] = sed_res["elapsedMs"]
        stages["sedWindows"] = sed_res["windows"]

    if args.caption:
        cap_res = run_midasheng_caption(mono, sr, cfg, args.prompt, repo_root)
        caption_text = cap_res["caption"]
        stages["captionMs"] = cap_res["elapsedMs"]
        caption_meta = {"dtype": cap_res["dtype"], "chunks": cap_res["chunks"]}

    result = {
        "ok": True,
        "durationSec": used_sec,
        "originalDurationSec": orig_sec,
        "clipped": clipped,
        "events": events,
        "background": background,
        "caption": caption_text,
        "summaryText": build_summary_text(events, background, caption_text),
        "stages": stages,
        "engines": {
            "sed": "mispeech/ced-base (ONNX)" if args.sed else None,
            "caption": f"mispeech/midashenglm-0.6b ({caption_meta.get('dtype', 'disabled')})" if args.caption else None,
        },
        "peakRssMb": get_peak_rss_mb(),
    }
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(json.dumps({"ok": False, "code": "analyze_error", "error": str(exc)}, ensure_ascii=False))
        sys.exit(1)
