#!/usr/bin/env python3
"""Stellar Lite audio workbench optional model bridge (independent implementation).

Subcommands: yamnet, clap, separate, diarize. Reads/writes local files only.
Outputs a single JSON object on stdout; diagnostics go to stderr.
"""
import argparse, csv, json, math, os, subprocess, sys, wave
from pathlib import Path
import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer
try:
    sys.stdout.reconfigure(encoding='utf-8'); sys.stderr.reconfigure(encoding='utf-8')
except Exception:
    pass

ROOT = Path(os.environ["STELLAR_AW_MODEL_ROOT"]) if os.environ.get("STELLAR_AW_MODEL_ROOT") else None
FFMPEG = os.environ.get("STELLAR_AW_FFMPEG", "ffmpeg")


def session(model, threads=2):
    so = ort.SessionOptions()
    so.intra_op_num_threads = max(1, int(threads or 2))
    so.inter_op_num_threads = 1
    return ort.InferenceSession(str(model), so, providers=["CPUExecutionProvider"])


def read_wave16(path):
    with wave.open(str(path), "rb") as w:
        sr = w.getframerate(); ch = w.getnchannels(); sw = w.getsampwidth(); n = w.getnframes()
        raw = w.readframes(n)
    if sw != 2:
        raise ValueError("expected 16-bit PCM wav")
    x = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    if ch > 1:
        x = x.reshape(-1, ch).mean(axis=1)
    return x.astype(np.float32), sr


def decode_float(path, sr, channels):
    p = subprocess.run([FFMPEG, "-v", "error", "-i", str(path), "-vn", "-ac", str(channels),
                        "-ar", str(sr), "-f", "f32le", "-"], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if p.returncode != 0:
        raise RuntimeError("ffmpeg decode failed: " + p.stderr.decode("utf-8", "replace")[-500:])
    return np.frombuffer(p.stdout, dtype="<f4").reshape(-1, channels).astype(np.float32)


def norm_rows(x):
    x = np.asarray(x, dtype=np.float32)
    return x / np.maximum(np.linalg.norm(x, axis=-1, keepdims=True), 1e-8)


def yamnet(args):
    x, sr = read_wave16(args.audio)
    if sr != 16000:
        raise ValueError("yamnet needs 16 kHz audio")
    if x.size == 0:
        raise ValueError("empty audio")
    model = ROOT / "yamnet.onnx"
    sess = session(model, args.threads)
    win = 15360; hop = 7680
    starts = list(range(0, max(1, len(x)), hop))
    embs = []; scores_all = []; labels = []
    rows = []
    with open(ROOT / "yamnet_class_map.csv", "r", encoding="utf-8-sig", newline="") as f:
        rows = list(csv.DictReader(f))
    def label_of(idx):
        if 0 <= idx < len(rows):
            r = rows[idx]
            return r.get("display_name") or next(iter(r.values()))
        return "class-" + str(idx)
    for st in starts:
        frame = x[st:st + win]
        if len(frame) < win:
            frame = np.pad(frame, (0, win - len(frame)))
        out = sess.run(None, {"waveform": frame.astype(np.float32)})
        sc = np.asarray(out[0], dtype=np.float32).mean(axis=0)
        em = np.asarray(out[1], dtype=np.float32).mean(axis=0)
        nrm = float(np.linalg.norm(em))
        if not np.isfinite(nrm) or nrm < 1e-8:
            em = np.zeros_like(em)
        else:
            em = em / nrm
        embs.append(em); scores_all.append(sc)
        labels.append(label_of(int(np.argmax(sc))))
    embs = np.stack(embs, axis=0)
    duration = len(x) / 16000.0
    centers = np.array([(s + win / 2) / 16000.0 for s in starts], dtype=np.float32)
    rs = float(args.ref_start); re = float(args.ref_end)
    if not (np.isfinite(rs) and np.isfinite(re) and re > rs and rs >= 0 and re <= duration + 1e-3):
        raise ValueError("invalid reference interval")
    inref = (centers >= rs) & (centers <= re)
    if not np.any(inref):
        inref[int(np.argmin(np.abs(centers - (rs + re) / 2)))] = True
    ref = embs[inref].mean(axis=0); nr = float(np.linalg.norm(ref))
    if nr < 1e-8:
        raise ValueError("reference is empty or non-informative")
    ref = ref / nr
    sims = (embs @ ref).astype(np.float64)
    order = np.argsort(-sims)
    selected = []
    for i in order:
        if inref[i]:
            continue
        if any(abs(int(i) - j) < 1 for j in selected):
            continue
        # avoid duplicated adjacent windows covering essentially the same moment
        if any(abs(starts[int(i)] - starts[j]) < hop for j in selected):
            continue
        selected.append(int(i))
        if len(selected) >= max(1, min(30, args.top_k)):
            break
    results = []
    for i in selected:
        st = starts[i] / 16000.0; ed = min(duration, (starts[i] + win) / 16000.0)
        results.append({"startSec": round(st, 3), "endSec": round(ed, 3), "score": round(float(sims[i]), 4), "label": labels[i]})
    print(json.dumps({"ok": True, "method": "yamnet", "model": "YAMNet (yamnet.onnx)", "windowSec": 0.96,
                      "hopSec": 0.48, "reference": {"startSec": round(rs, 3), "endSec": round(re, 3)},
                      "scannedWindows": len(starts), "results": results,
                      "note": "按 YAMNet 嵌入余弦相似度排序；类别为模型标签，不保证事实。"}, ensure_ascii=False))


def hertz_to_mel_slaney(f):
    f = np.asarray(f, dtype=np.float64)
    m = np.zeros_like(f)
    lin = f < 1000.0
    m[lin] = 3.0 * f[lin] / 200.0
    m[~lin] = 15.0 + np.log(f[~lin] / 1000.0) * (27.0 / np.log(6.4))
    return m


def mel_to_hertz_slaney(m):
    m = np.asarray(m, dtype=np.float64)
    f = np.zeros_like(m)
    lin = m < 15.0
    f[lin] = m[lin] * 200.0 / 3.0
    f[~lin] = 1000.0 * np.exp((m[~lin] - 15.0) * np.log(6.4) / 27.0)
    return f


def clap_mel_filters():
    n_bins = 513; n_mel = 64; sr = 48000; fmin = 50.0; fmax = 14000.0
    mel_freqs = np.linspace(hertz_to_mel_slaney(fmin), hertz_to_mel_slaney(fmax), n_mel + 2)
    filter_freqs = mel_to_hertz_slaney(mel_freqs)
    fft_freqs = np.linspace(0.0, sr // 2.0, n_bins)
    diff = np.diff(filter_freqs)
    slopes = filter_freqs[None, :] - fft_freqs[:, None]
    down = -slopes[:, :-2] / diff[:-1]
    up = slopes[:, 2:] / diff[1:]
    fb = np.maximum(0.0, np.minimum(down, up))
    enorm = 2.0 / (filter_freqs[2:n_mel + 2] - filter_freqs[:n_mel])
    fb *= enorm[None, :]
    return fb.astype(np.float64)


def clap_features(wave, fb):
    # CLAPFeatureExtractor(truncation='rand_trunc', padding='repeatpad')
    target = 480000
    wave = np.asarray(wave, dtype=np.float64)
    if wave.size == 0:
        raise ValueError("empty audio")
    if wave.size < target:
        n_rep = int(target / wave.size)
        wave = np.tile(wave, n_rep)
        wave = np.pad(wave, (0, target - wave.size), mode="constant")
    else:
        wave = wave[:target]
    padded = np.pad(wave, (512, 512), mode="reflect")
    frames = np.lib.stride_tricks.sliding_window_view(padded, 1024)[::480]
    window = np.hanning(1025)[:-1]
    spec = np.fft.rfft(frames * window, n=1024, axis=1)
    power = np.abs(spec) ** 2
    mel = np.maximum(1e-10, power @ fb)
    return (10.0 * np.log10(mel)).astype(np.float32)


def clap(args):
    tokenizer = Tokenizer.from_file(str(ROOT / "clap" / "tokenizer.json"))
    tokenizer.enable_truncation(max_length=512)
    enc = tokenizer.encode(args.query or "")
    if not enc.ids:
        raise ValueError("empty query")
    text_sess = session(ROOT / "clap" / "text.onnx", args.threads)
    audio_sess = session(ROOT / "clap" / "audio.onnx", args.threads)
    text_emb = np.asarray(text_sess.run(None, {"input_ids": np.array([enc.ids], dtype=np.int64)})[0], dtype=np.float32)[0]
    text_emb = text_emb / max(float(np.linalg.norm(text_emb)), 1e-8)
    fb = clap_mel_filters()
    audio = decode_float(args.audio, 48000, 1).reshape(-1).astype(np.float32)
    total = len(audio); duration = total / 48000.0
    max_sec = int(args.max_seconds or 1800)
    scanned = min(total, max_sec * 48000)
    hop = 240000
    starts = list(range(0, max(1, scanned), hop))
    if starts and starts[-1] >= scanned and len(starts) > 1:
        starts = starts[:-1]
    feats = []; spans = []
    for st in starts:
        if st >= total: break
        ed = min(total, st + 480000)
        seg = audio[st:ed]
        if len(seg) < 1000: continue
        feats.append(clap_features(seg, fb))
        spans.append((st / 48000.0, ed / 48000.0))
    if feats:
        all_em = []
        for i in range(0, len(feats), 4):
            b = np.stack(feats[i:i + 4], axis=0)[:, None, :, :]
            out = audio_sess.run(None, {"input_features": b})[0]
            all_em.append(np.asarray(out, dtype=np.float32))
        embs = np.concatenate(all_em, axis=0)
        embs = embs / np.maximum(np.linalg.norm(embs, axis=1, keepdims=True), 1e-8)
        scores = embs @ text_emb
        order = np.argsort(-scores)[:max(1, min(30, args.top_k))]
        results = [{"startSec": round(spans[int(i)][0], 3), "endSec": round(spans[int(i)][1], 3), "score": round(float(scores[int(i)]), 4), "label": "CLAP 文本相似"} for i in order]
    else:
        results = []
    print(json.dumps({"ok": True, "method": "clap", "model": "CLAP HTSAT-unfused (ONNX quantized)", "query": args.query,
                      "windowSec": 10, "hopSec": 5, "scannedSec": round(scanned / 48000.0, 3), "truncated": total > scanned,
                      "results": results, "note": "按 CLAP 音文嵌入余弦相似度排序；粗粒度窗口，不作事实断言。"}, ensure_ascii=False))


def write_stereo_wav(path, arr, sr=44100):
    arr = np.asarray(arr, dtype=np.float32).T
    pcm = (np.clip(arr, -1.0, 1.0) * 32767.0).round().astype("<i2")
    with wave.open(str(path), "wb") as w:
        w.setnchannels(2); w.setsampwidth(2); w.setframerate(sr); w.writeframes(pcm.tobytes())


def separate(args):
    total_start = __import__("time").time()
    outdir = Path(args.out_dir); outdir.mkdir(parents=True, exist_ok=True)
    mix = decode_float(args.audio, 44100, 2).T  # (2,N)
    total = int(mix.shape[1])
    if total == 0:
        raise ValueError("empty audio")
    sess = session(ROOT / "htdemucs.onnx", args.threads)
    N = 343980; overlap = N // 4; stride = N - overlap
    n_chunks = max(1, (total + stride - 1) // stride)
    w = np.ones(N, dtype=np.float32)
    fade = np.linspace(0.0, 1.0, overlap, dtype=np.float32)
    w[:overlap] = fade; w[-overlap:] = fade[::-1]
    vocals = np.zeros((2, total), dtype=np.float32)
    accomp = np.zeros((2, total), dtype=np.float32)
    weight = np.zeros(total, dtype=np.float32)
    for i in range(n_chunks):
        st = i * stride; ed = min(st + N, total)
        chunk = mix[:, st:ed]
        if chunk.shape[1] < N:
            chunk = np.pad(chunk, ((0, 0), (0, N - chunk.shape[1])))
        x = chunk[None, :, :].astype(np.float32)
        stems = sess.run(["stems"], {"mix": x})[0][0]
        clen = ed - st; ww = w[:clen]
        v = stems[3, :, :clen].astype(np.float32)
        a = (stems[0, :, :clen] + stems[1, :, :clen] + stems[2, :, :clen]).astype(np.float32)
        vocals[:, st:ed] += v * ww
        accomp[:, st:ed] += a * ww
        weight[st:ed] += ww
        if i == 0 or (i + 1) % 2 == 0 or i + 1 == n_chunks:
            print("separate progress " + str(i + 1) + "/" + str(n_chunks), file=sys.stderr)
    denom = np.maximum(weight, 1e-8)
    vocals /= denom; accomp /= denom
    write_stereo_wav(outdir / "vocals.wav", vocals)
    write_stereo_wav(outdir / "accompaniment.wav", accomp)
    print(json.dumps({"ok": True, "method": "htdemucs", "model": "HTDemucs ONNX fp16 weights", "durationSec": round(total / 44100.0, 3),
                      "sampleRate": 44100, "version": os.environ.get("STELLAR_AW_SEPARATION_VERSION", "1"),
                      "stems": [{"key": "vocals", "label": "人声", "file": "vocals.wav"}, {"key": "accompaniment", "label": "伴奏（鼓+贝斯+其他）", "file": "accompaniment.wav"}],
                      "note": "模型分离结果是估计，可能有串音；并非源轨真值。"}, ensure_ascii=False))


def diarize(args):
    import sherpa_onnx
    x, sr = read_wave16(args.audio)
    if sr != 16000:
        raise ValueError("diarization needs 16 kHz audio")
    seg_model = ROOT / "speakers" / "segmentation.onnx"
    emb_model = ROOT / "speakers" / "embedding.onnx"
    cfg = sherpa_onnx.OfflineSpeakerDiarizationConfig(
        segmentation=sherpa_onnx.OfflineSpeakerSegmentationModelConfig(
            pyannote=sherpa_onnx.OfflineSpeakerSegmentationPyannoteModelConfig(model=str(seg_model)),
            num_threads=int(args.threads or 2), debug=False, provider="cpu"),
        embedding=sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=str(emb_model), num_threads=int(args.threads or 2), debug=False, provider="cpu"),
        clustering=sherpa_onnx.FastClusteringConfig(num_clusters=-1, threshold=float(args.threshold or 0.5)),
        min_duration_on=0.3, min_duration_off=0.5)
    sd = sherpa_onnx.OfflineSpeakerDiarization(cfg)
    if int(sd.sample_rate) != 16000:
        raise ValueError("unexpected diarization sample rate: " + str(sd.sample_rate))
    result = sd.process(x.astype(np.float32))
    segs = result.sort_by_start_time()
    ids = sorted(set(int(s.speaker) for s in segs))
    labelmap = {sid: (chr(ord("A") + i) if i < 26 else ("S" + str(i + 1))) for i, sid in enumerate(ids)}
    out_segments = []
    for s in segs:
        conf = float(getattr(s, "confidence", 0.0) or 0.0)
        out_segments.append({"startSec": round(float(s.start), 3), "endSec": round(float(s.end), 3), "speaker": labelmap[int(s.speaker)],
                             "confidence": round(conf, 3) if math.isfinite(conf) else None, "uncertain": True})
    print(json.dumps({"ok": True, "method": "sherpa-onnx-diarization", "status": "ready",
                      "model": "pyannote segmentation-3.0 + 3D-Speaker ERes2Net", "speakerCount": len(ids),
                      "segments": out_segments,
                      "note": "匿名声纹分段（模型估计，可能受噪声/重叠影响）；字母不代表真实身份，置信度不是身份认证。"}, ensure_ascii=False))


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    y = sub.add_parser("yamnet"); y.add_argument("--audio", required=True); y.add_argument("--ref-start", type=float, required=True); y.add_argument("--ref-end", type=float, required=True); y.add_argument("--top-k", type=int, default=8); y.add_argument("--threads", type=int, default=2)
    c = sub.add_parser("clap"); c.add_argument("--audio", required=True); c.add_argument("--query", required=True); c.add_argument("--top-k", type=int, default=8); c.add_argument("--threads", type=int, default=2); c.add_argument("--max-seconds", type=int, default=1800)
    sep = sub.add_parser("separate"); sep.add_argument("--audio", required=True); sep.add_argument("--out-dir", required=True); sep.add_argument("--threads", type=int, default=2)
    d = sub.add_parser("diarize"); d.add_argument("--audio", required=True); d.add_argument("--threads", type=int, default=2); d.add_argument("--threshold", type=float, default=0.5)
    args = p.parse_args()
    if ROOT is None or not ROOT.is_absolute():
        p.error("STELLAR_AW_MODEL_ROOT must point to an absolute local model directory")
    {"yamnet": yamnet, "clap": clap, "separate": separate, "diarize": diarize}[args.cmd](args)

if __name__ == "__main__":
    main()
