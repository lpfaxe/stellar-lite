#!/usr/bin/env python3
"""Isolated loopback media-provider adapter for stellar-lite model selection.

The optional managed worker uses private stdio without a listener. It never
downloads models.  The operator installs pinned assets under an isolated root
and the benchmark runner launches this process with explicit local paths.
Only /health, /transcribe and /ocr are exposed on 127.0.0.1.  Raw text, media
and base64 request bodies are never written to logs or disk by this process.
"""
from __future__ import annotations

import argparse
import hashlib
import base64
import binascii
import io
import json
import os
import re
import sys
import threading
import time
import unicodedata
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib import metadata as importlib_metadata

MAX_BODY_BYTES = 32 * 1024 * 1024
TAG_RE = re.compile(r"<\|([^|]+)\|>")


class RequestError(ValueError):
    pass


def _version(package: str) -> str:
    try:
        return importlib_metadata.version(package)
    except Exception:
        return "unknown"


def _decode_b64(value: object, max_bytes: int) -> bytes:
    if not isinstance(value, str) or not value:
        raise RequestError("missing_base64")
    try:
        raw = base64.b64decode(value, validate=True)
    except (ValueError, binascii.Error):
        raise RequestError("invalid_base64")
    if not raw:
        raise RequestError("empty_payload")
    if len(raw) > max_bytes:
        raise RequestError("payload_too_large")
    return raw


def decode_wav_16k_mono_s16(raw: bytes, max_seconds: float, np_mod):
    try:
        with wave.open(io.BytesIO(raw), "rb") as w:
            if w.getcomptype() != "NONE":
                raise RequestError("wav_not_pcm")
            if w.getnchannels() != 1:
                raise RequestError("wav_not_mono")
            if w.getsampwidth() != 2:
                raise RequestError("wav_not_s16le")
            if w.getframerate() != 16000:
                raise RequestError("wav_not_16khz")
            frames = w.getnframes()
            if frames <= 0:
                raise RequestError("empty_audio")
            duration = frames / 16000.0
            if duration > max_seconds:
                raise RequestError("audio_too_long")
            pcm = w.readframes(frames)
    except RequestError:
        raise
    except Exception:
        raise RequestError("invalid_wav")
    if len(pcm) != frames * 2:
        raise RequestError("truncated_wav")
    samples = np_mod.frombuffer(pcm, dtype="<i2").astype(np_mod.float32) / 32768.0
    return samples, duration


def _alnum_only(text: str) -> str:
    out = []
    for ch in text:
        cat = unicodedata.category(ch)
        if ch.isalnum() or cat.startswith("L") or cat.startswith("N"):
            out.append(ch.lower())
    return "".join(out)


def sensevoice_segments(result, text: str, duration: float):
    """Use native token timestamps only if they reconstruct the full text; otherwise coarse chunk."""
    tokens = list(getattr(result, "tokens", None) or [])
    stamps = list(getattr(result, "timestamps", None) or [])
    if not text:
        return [], "empty"
    if not (tokens and len(tokens) == len(stamps) and len(tokens) > 0):
        return [{"startSec": 0.0, "endSec": round(duration, 3), "text": text}], "chunk_coarse"
    items = []
    try:
        for tok, stamp in zip(tokens, stamps):
            raw_tok = str(tok)
            if TAG_RE.fullmatch(raw_tok.strip()):
                continue
            piece = raw_tok.replace("▁", " ").strip()
            if not piece:
                continue
            items.append((piece, float(stamp)))
    except (TypeError, ValueError):
        items = []
    if not items:
        return [{"startSec": 0.0, "endSec": round(duration, 3), "text": text}], "chunk_coarse"
    joined = "".join(piece for piece, _ in items)
    if _alnum_only(joined) != _alnum_only(text):
        return [{"startSec": 0.0, "endSec": round(duration, 3), "text": text}], "chunk_coarse"
    groups = []
    buf = []
    group_start = None
    last_t = None
    def flush():
        nonlocal buf, group_start
        if buf and group_start is not None:
            groups.append((group_start, "".join(buf).strip()))
        buf = []
        group_start = None
    for piece, stamp in items:
        if group_start is None:
            group_start = max(0.0, stamp)
        if last_t is not None and stamp - last_t > 0.55:
            flush()
            group_start = max(0.0, stamp)
        buf.append(piece)
        last_t = stamp
        if any(mark in piece for mark in "。！？!?；;"):
            flush()
    flush()
    segs = []
    for index, (start, seg_text) in enumerate(groups):
        if not seg_text:
            continue
        if index + 1 < len(groups):
            end = groups[index + 1][0]
        else:
            end = max(start + 0.3, (last_t or start) + 0.3)
        start = max(0.0, min(start, duration))
        end = max(start, min(duration, end))
        if end - start < 0.01:
            end = min(duration, start + 0.01)
        segs.append({"startSec": round(start, 3), "endSec": round(end, 3), "text": seg_text})
    if not segs:
        return [{"startSec": 0.0, "endSec": round(duration, 3), "text": text}], "chunk_coarse"
    return segs, "native_token_timestamps"


class SenseVoiceProvider:
    kind = "asr"
    backend = "sensevoice"

    def __init__(self, args):
        if not os.path.isfile(args.model):
            raise FileNotFoundError("SenseVoice model file is missing")
        if not os.path.isfile(args.tokens):
            raise FileNotFoundError("SenseVoice tokens file is missing")
        import numpy as np
        import sherpa_onnx
        self.np = np
        self.sherpa = sherpa_onnx
        self.model_tag = args.model_tag or "sensevoice-small-int8"
        self.recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
            model=args.model, tokens=args.tokens, num_threads=args.threads,
            sample_rate=16000, language=args.language or "", use_itn=True)
        self.versions = {"sherpa_onnx": _version("sherpa-onnx"), "numpy": np.__version__}

    def health(self):
        return {"ok": True, "provider": "local", "backend": self.backend,
                "model": self.model_tag, "runtime": self.versions, "threads": self.threads}

    def transcribe(self, samples, duration, language):
        # Exact digital zero only. Do not threshold quiet speech.
        if not samples.any():
            return "", [], {"tags": [], "timingPrecision": "digital_silence"}
        stream = self.recognizer.create_stream()
        stream.accept_waveform(16000, samples)
        self.recognizer.decode_stream(stream)
        result = stream.result
        raw = str(getattr(result, "text", "") or "")
        tags = [m.group(1) for m in TAG_RE.finditer(raw)]
        text = TAG_RE.sub("", raw).strip()
        segments, precision = sensevoice_segments(result, text, duration)
        return text, segments, {"tags": tags, "timingPrecision": precision}


class FasterWhisperProvider:
    kind = "asr"
    backend = "faster-whisper"

    def __init__(self, args):
        if not os.path.isdir(args.model_dir):
            raise FileNotFoundError("faster-whisper model directory is missing")
        if not os.path.isfile(os.path.join(args.model_dir, "model.bin")):
            raise FileNotFoundError("faster-whisper model.bin is missing")
        import numpy as np
        from faster_whisper import WhisperModel
        self.np = np
        self.model_tag = args.model_tag or "faster-whisper-base-int8"
        self.model = WhisperModel(args.model_dir, device="cpu", compute_type=args.compute_type,
                                  cpu_threads=args.threads, num_workers=1, local_files_only=True)
        self.versions = {"faster_whisper": _version("faster-whisper"),
                         "ctranslate2": _version("ctranslate2"), "numpy": np.__version__}

    def health(self):
        return {"ok": True, "provider": "local", "backend": self.backend,
                "model": self.model_tag, "runtime": self.versions, "threads": self.threads}

    def transcribe(self, samples, duration, language):
        lang = None if not language or language == "auto" else language
        segments_iter, info = self.model.transcribe(
            samples, language=lang, beam_size=1, best_of=1, temperature=0.0,
            condition_on_previous_text=False, vad_filter=False, word_timestamps=False)
        segments = []
        text_parts = []
        for seg in segments_iter:
            part = str(seg.text or "").strip()
            if part:
                text_parts.append(part)
            segments.append({"startSec": round(max(0.0, float(seg.start)), 3),
                             "endSec": round(min(duration, max(float(seg.start), float(seg.end))), 3),
                             "text": part})
        text = " ".join(text_parts).strip()
        meta = {"language": str(getattr(info, "language", "") or ""),
                "languageProbability": float(getattr(info, "language_probability", 0.0) or 0.0)}
        return text, segments, meta


class RapidOcrProvider:
    kind = "ocr"
    backend = "ppocr-v5"

    def __init__(self, args):
        for label, filename in (("det", args.det_model), ("rec", args.rec_model), ("keys", args.rec_keys)):
            if not os.path.isfile(filename):
                raise FileNotFoundError(f"OCR {label} file is missing")
        import numpy as np
        from rapidocr import EngineType, OCRVersion, RapidOCR
        self.np = np
        self.model_tag = args.model_tag or "ppocr-v5-mobile"
        params = {
            "Global.use_cls": False,
            "Global.log_level": "error",
            "Det.engine_type": EngineType.ONNXRUNTIME,
            "Det.ocr_version": OCRVersion.PPOCRV5,
            "Det.model_path": args.det_model,
            "Det.limit_side_len": args.limit_side_len,
            "Rec.engine_type": EngineType.ONNXRUNTIME,
            "Rec.ocr_version": OCRVersion.PPOCRV5,
            "Rec.model_path": args.rec_model,
            "Rec.rec_keys_path": args.rec_keys,
            "EngineConfig.onnxruntime.intra_op_num_threads": args.threads,
            "EngineConfig.onnxruntime.inter_op_num_threads": 1,
        }
        self.engine = RapidOCR(params=params)
        self.versions = {"rapidocr": _version("rapidocr"), "onnxruntime": _version("onnxruntime"),
                         "numpy": np.__version__, "threads": args.threads, "interOpThreads": 1,
                         "limitSideLen": args.limit_side_len, "useCls": False}

    def health(self):
        return {"ok": True, "provider": "local", "backend": self.backend,
                "model": self.model_tag, "runtime": self.versions, "threads": self.threads}

    def ocr(self, image):
        result = self.engine(image)
        txts = getattr(result, "txts", None)
        scores = getattr(result, "scores", None)
        lines = [str(x).strip() for x in (txts or []) if str(x).strip()]
        vals = []
        for score in (scores or []):
            try:
                vals.append(max(0.0, min(1.0, float(score))))
            except (TypeError, ValueError):
                continue
        conf = round(sum(vals) / len(vals), 6) if vals else 0.0
        return "\n".join(lines), conf


def build_provider(args):
    if args.provider == "sensevoice":
        return SenseVoiceProvider(args)
    if args.provider == "faster-whisper":
        return FasterWhisperProvider(args)
    if args.provider == "ppocr-v5":
        return RapidOcrProvider(args)
    raise ValueError("unsupported_provider")


def infer(provider, limits, route, raw):
    payload = json.loads(raw.decode("utf-8"))
    if not isinstance(payload, dict):
        raise RequestError("json_object_required")
    if route == "/transcribe":
        if provider.kind != "asr":
            raise RequestError("asr_provider_required")
        if str(payload.get("format", "")).lower() != "wav":
            raise RequestError("wav_format_required")
        audio_b64 = payload.get("audioBase64")
        if not isinstance(audio_b64, str):
            raise RequestError("missing_audio_base64")
        wav = _decode_b64(audio_b64, MAX_BODY_BYTES)
        samples, duration = decode_wav_16k_mono_s16(wav, limits.max_audio_sec, provider.np)
        language = str(payload.get("language") or "auto").strip().lower()[:16]
        text, segments, meta = provider.transcribe(samples, duration, language)
        out = {"ok": True, "provider": "local", "model": provider.model_tag,
               "text": text, "segments": segments, "meta": meta}
        return out
    if provider.kind != "ocr":
        raise RequestError("ocr_provider_required")
    image_b64 = payload.get("imageBase64")
    if not isinstance(image_b64, str):
        raise RequestError("missing_image_base64")
    image_raw = _decode_b64(image_b64, 16 * 1024 * 1024)
    from PIL import Image
    with Image.open(io.BytesIO(image_raw)) as im:
        im.load()
        width, height = im.size
        if width <= 0 or height <= 0 or width * height > limits.max_image_pixels:
            raise RequestError("image_dimensions_invalid")
        image = im.convert("RGB")
    text, confidence = provider.ocr(image)
    return {"ok": True, "provider": "local", "model": provider.model_tag,
                            "text": text, "confidence": confidence}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "StellarMediaLab/1"
    provider = None

    def log_message(self, fmt, *args):
        return

    def _host_ok(self):
        host = self.headers.get("Host", "").strip().lower()
        name = host.rsplit(":", 1)[0] if host.count(":") == 1 else host
        return name in ("127.0.0.1", "localhost")

    def _send(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)
        self.close_connection = True

    def _is_loopback_client(self):
        try:
            addr = self.client_address[0]
            return addr in ("127.0.0.1", "::1")
        except Exception:
            return False

    def do_GET(self):
        if not self._is_loopback_client() or not self._host_ok():
            return self._send(403, {"ok": False, "error": "forbidden"})
        if self.path != "/health":
            return self._send(404, {"ok": False, "error": "not_found"})
        payload = self.provider.health()
        payload["fingerprint"] = getattr(self.provider, "fingerprint", "")
        payload["pin"] = {k: bool(os.path.isfile(k)) for k in getattr(self.provider, "pin_paths", [])}
        return self._send(200, payload)

    def do_POST(self):
        if not self._is_loopback_client() or not self._host_ok():
            return self._send(403, {"ok": False, "error": "forbidden"})
        if self.path not in ("/transcribe", "/ocr"):
            return self._send(404, {"ok": False, "error": "not_found"})
        ctype = (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
        if ctype != "application/json":
            return self._send(415, {"ok": False, "error": "application_json_required"})
        try:
            length = int(self.headers.get("Content-Length") or "0")
        except ValueError:
            return self._send(400, {"ok": False, "error": "invalid_content_length"})
        if length <= 0 or length > MAX_BODY_BYTES:
            return self._send(413 if length > MAX_BODY_BYTES else 400, {"ok": False, "error": "body_size_invalid"})
        raw = self.rfile.read(length)
        if len(raw) != length:
            return self._send(400, {"ok": False, "error": "body_incomplete"})
        try:
            return self._send(200, infer(self.provider, self.server, self.path, raw))
        except RequestError as exc:
            return self._send(400, {"ok": False, "error": str(exc)})
        except Exception as exc:
            return self._send(500, {"ok": False, "error": "inference_failed",
                                    "detail": f"{type(exc).__name__}: {str(exc)[:240]}"})


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description="Loopback isolated media model provider (benchmark only)")
    parser.add_argument("--provider", required=True, choices=("sensevoice", "faster-whisper", "ppocr-v5"))
    parser.add_argument("--stdio", action="store_true")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=18861)
    parser.add_argument("--threads", type=int, default=2)
    parser.add_argument("--model-tag", default="")
    parser.add_argument("--language", default="")
    parser.add_argument("--compute-type", default="int8")
    parser.add_argument("--model", default="")
    parser.add_argument("--tokens", default="")
    parser.add_argument("--model-dir", default="")
    parser.add_argument("--det-model", default="")
    parser.add_argument("--rec-model", default="")
    parser.add_argument("--rec-keys", default="")
    parser.add_argument("--limit-side-len", type=int, default=960)
    parser.add_argument("--max-audio-sec", type=float, default=60.0)
    parser.add_argument("--max-image-pixels", type=int, default=24_000_000)
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    if args.host != "127.0.0.1":
        print("refusing_non_loopback_host", file=sys.stderr)
        return 2
    if not (1 <= args.threads <= 32):
        print("invalid_threads", file=sys.stderr)
        return 2
    if not (1 <= args.port <= 65535):
        print("invalid_port", file=sys.stderr)
        return 2
    if not (1.0 <= args.max_audio_sec <= 120.0) or args.max_image_pixels < 1:
        print("invalid_limits", file=sys.stderr)
        return 2
    if args.stdio:
        output = sys.stdout.buffer
        sys.stdout = sys.stderr
    try:
        provider = build_provider(args)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": "provider_start_failed",
                          "detail": f"{type(exc).__name__}: {str(exc)[:300]}"}, ensure_ascii=False),
              file=sys.stderr)
        return 3
    provider.threads = args.threads
    if args.stdio:
        # One request at a time on a private parent pipe. EOF also retires the worker.
        route = "/transcribe" if provider.kind == "asr" else "/ocr"
        while True:
            raw = sys.stdin.buffer.readline(MAX_BODY_BYTES + 1)
            if not raw:
                return 0
            if len(raw) > MAX_BODY_BYTES or not raw.endswith(b"\n"):
                return 2
            try:
                result = infer(provider, args, route, raw)
            except Exception:
                result = {"ok": False, "error": "inference_failed"}
            output.write(json.dumps(result, ensure_ascii=True).encode("ascii") + b"\n")
            output.flush()
            del raw, result
    pins = [p for p in (args.model, args.tokens, os.path.join(args.model_dir, "model.bin") if args.model_dir else "",
                        args.det_model, args.rec_model, args.rec_keys) if p]
    provider.pin_paths = pins
    # Hash once at startup. A changed dictionary or preprocessing setting also invalidates results.
    signature = hashlib.sha256(json.dumps([provider.health(), args.language, args.compute_type,
                                          args.limit_side_len], sort_keys=True).encode())
    for filename in [__file__, *pins]:
        with open(filename, "rb") as data:
            digest = hashlib.sha256()
            for block in iter(lambda: data.read(1024 * 1024), b""):
                digest.update(block)
            signature.update(digest.digest())
    provider.fingerprint = signature.hexdigest()
    try:
        server = Server((args.host, args.port), Handler)
    except OSError as exc:
        print(json.dumps({"ok": False, "error": "bind_failed", "detail": str(exc)[:200]}), file=sys.stderr)
        return 4
    server.provider = provider
    handler_cls = type("BoundHandler", (Handler,), {"provider": provider})
    server.RequestHandlerClass = handler_cls
    server.max_audio_sec = args.max_audio_sec
    server.max_image_pixels = args.max_image_pixels
    print(json.dumps({"event": "ready", "host": args.host, "port": args.port,
                      "provider": provider.backend, "model": provider.model_tag,
                      "threads": args.threads}, ensure_ascii=False), flush=True)
    try:
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
