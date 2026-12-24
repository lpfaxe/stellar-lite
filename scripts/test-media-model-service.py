#!/usr/bin/env python3
"""Protocol tests for media-model-service.py using stub providers only.
NOT real model inference and not a model-quality measurement."""
import base64, http.client, importlib.util, io, json, socket, subprocess, sys, tempfile, threading, wave
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("media_model_service_test_target", ROOT / "media-model-service.py")
svc = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(svc)
results = []
def check(name, cond):
    results.append((name, bool(cond)))
    print(("PASS " if cond else "FAIL ") + name)
def wav_bytes(rate=16000, channels=1, width=2, frames=16000):
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setnchannels(channels); w.setsampwidth(width); w.setframerate(rate)
        w.writeframes(b"\x00\x00" * frames * channels)
    return out.getvalue()
def free_port():
    s = socket.socket(); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close(); return p

import numpy as np
samples, duration = svc.decode_wav_16k_mono_s16(wav_bytes(frames=8000), 60.0, np)
check("wav_16k_mono_s16_decoded", len(samples) == 8000 and abs(duration - 0.5) < 1e-6)
for name, args in [("wav_rejects_stereo", dict(channels=2)), ("wav_rejects_44k", dict(rate=44100)), ("wav_rejects_float_width", dict(width=3))]:
    try:
        svc.decode_wav_16k_mono_s16(wav_bytes(**args), 60.0, np); check(name, False)
    except svc.RequestError as e: check(name, str(e) != "")

silent_provider = object.__new__(svc.SenseVoiceProvider)
check("sensevoice_exact_digital_silence", silent_provider.transcribe(np.zeros(80000), 5, "auto")[:2] == ("", []))

class FakeAsr:
    kind = "asr"; backend = "fake"; np = np; model_tag = "STUB-asr"; threads = 1; pin_paths = []
    def health(self): return {"ok": True, "provider": "local", "model": self.model_tag}
    def transcribe(self, samples, duration, language):
        return "不是399元", [{"startSec": 0.4, "endSec": 1.9, "text": "不是399元"}], {"timingPrecision": "stub"}
class FakeOcr:
    kind = "ocr"; backend = "fake"; np = np; model_tag = "STUB-ocr"; threads = 1; pin_paths = []
    def health(self): return {"ok": True, "provider": "local", "model": self.model_tag}
    def ocr(self, image): return "第3章", 0.96

def start(fake, max_pixels=100):
    srv = svc.Server(("127.0.0.1", 0), svc.Handler)
    srv.provider = fake; srv.max_audio_sec = 60.0; srv.max_image_pixels = max_pixels
    srv.RequestHandlerClass = type("BoundTestHandler", (svc.Handler,), {"provider": fake})
    threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()
    return srv
def request(port, method, path, body=None, headers=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    h = {"Content-Type": "application/json"} if body is not None else {}
    if headers: h.update(headers)
    data = json.dumps(body).encode("utf-8") if body is not None else None
    conn.request(method, path, body=data, headers=h)
    res = conn.getresponse(); raw = res.read(); conn.close()
    try: parsed = json.loads(raw.decode("utf-8"))
    except Exception: parsed = raw.decode("utf-8", "replace")
    return res.status, parsed
a = start(FakeAsr()); b = start(FakeOcr(), max_pixels=16)
try:
    pa, pb = a.server_address[1], b.server_address[1]
    st, j = request(pa, "GET", "/health"); check("health_model_identified", st == 200 and j.get("ok") is True and j.get("model") == "STUB-asr")
    body = {"format": "wav", "language": "zh", "audioBase64": base64.b64encode(wav_bytes(frames=16000)).decode()}
    st, j = request(pa, "POST", "/transcribe", body)
    check("transcribe_contract", st == 200 and j.get("ok") is True and j.get("provider") == "local" and j.get("model") == "STUB-asr" and j.get("text") == "不是399元" and j["segments"][0]["startSec"] == 0.4)
    st, j = request(pa, "POST", "/transcribe", dict(body, format="mp3")); check("reject_non_wav", st == 400 and j.get("error") == "wav_format_required")
    st, j = request(pa, "POST", "/transcribe", dict(body, audioBase64="not-base64")); check("reject_bad_base64", st == 400 and j.get("error") == "invalid_base64")
    st, j = request(pa, "POST", "/transcribe", body, {"Content-Type": "text/plain"}); check("reject_content_type", st == 415)
    from PIL import Image
    buf = io.BytesIO(); Image.new("RGB", (4, 4), "white").save(buf, format="PNG"); png = base64.b64encode(buf.getvalue()).decode()
    st, j = request(pb, "POST", "/ocr", {"frame": {"frameId": "f1", "timeSec": 1}, "imageSha256": "fixture-hash", "imagePath": "Z:\\must-not-be-read.png", "imageBase64": png})
    if st != 200: print("OCR_DEBUG", st, j)
    check("ocr_contract_ignores_imagePath", st == 200 and j.get("ok") is True and j.get("text") == "第3章" and abs(j.get("confidence", 0) - 0.96) < 1e-9)
    st, j = request(pb, "POST", "/ocr", {"imageBase64": png}); check("ocr_reject_blank_frame_optional", st == 200)
    buf = io.BytesIO(); Image.new("RGB", (5, 5), "white").save(buf, format="PNG")
    st, j = request(pb, "POST", "/ocr", {"imageBase64": base64.b64encode(buf.getvalue()).decode()}); check("reject_image_pixel_limit", st == 400 and j.get("error") == "image_dimensions_invalid")
    st, j = request(pa, "POST", "/ocr", {"imageBase64": png}); check("reject_wrong_provider_kind", st == 400 and j.get("error") == "ocr_provider_required")
    st, j = request(pa, "GET", "/health", headers={"Host": "evil.example"}); check("reject_non_loopback_host", st == 403)
    st, j = request(pa, "GET", "/nope"); check("unknown_route_404", st == 404)
finally:
    a.shutdown(); a.server_close(); b.shutdown(); b.server_close()

def missing_provider(provider, extra):
    p = subprocess.run([sys.executable, str(ROOT / "media-model-service.py"), "--provider", provider, "--port", str(free_port())] + extra, capture_output=True, text=True, timeout=15)
    return p.returncode, p.stderr
rc, err = missing_provider("sensevoice", ["--model", str(ROOT / "absent-model.onnx"), "--tokens", str(ROOT / "absent-tokens.txt")])
check("missing_sensevoice_fails_closed", rc == 3 and "provider_start_failed" in err)
rc, err = missing_provider("faster-whisper", ["--model-dir", str(ROOT / "absent-dir")])
check("missing_fasterwhisper_fails_closed", rc == 3 and "provider_start_failed" in err)
rc, err = missing_provider("ppocr-v5", ["--det-model", str(ROOT / "absent-det.onnx"), "--rec-model", str(ROOT / "absent-rec.onnx"), "--rec-keys", str(ROOT / "absent-dict.txt")])
check("missing_ocr_fails_closed", rc == 3 and "provider_start_failed" in err)
passed = sum(1 for _, ok in results if ok); print(f"Summary {passed}/{len(results)} passed; stub/protocol tests only, NOT real inference")
sys.exit(0 if passed == len(results) else 1)
