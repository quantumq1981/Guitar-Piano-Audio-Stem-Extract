#!/usr/bin/env python3
"""
Exports the Beat This! beat/downbeat tracker (Foscarin, Schlueter, Widmer, ISMIR 2024;
MIT code AND MIT weights, https://github.com/CPJKU/beat_this) to ONNX, and measures
the export against PyTorch on real audio.

What the browser then runs is: log-mel spectrogram in TypeScript (packages/core
dsp/log-mel.ts) -> this graph on 1500-frame chunks -> peak picking in TypeScript
(packages/core dsp/beats.ts). This script also writes the fixtures that pin the
TypeScript halves to upstream:

  --fixtures DIR   writes logmel-fixture.json (torchaudio's log-mel of 1 s of the
                   licence-free synthetic song, for the TS log-mel test) and
                   beats-fixture.json (upstream's framewise logits and beat and
                   downbeat times for the whole synthetic song).

The checkpoint is downloaded from the authors' cloud space and refused unless its
sha256 matches the pin, so a silently replaced checkpoint cannot become a new
model here.

  pip install torch torchaudio onnx onnxruntime onnxscript einops rotary-embedding-torch soxr beat_this==1.1.0
  python scripts/beat_this_onnx.py --model small0 --out models/beat_this-small0.onnx \
      --audio "<song.mp3>" [...] [--fixtures packages/core/test/fixtures] [--reference-out ref.json]
"""
from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import numpy as np

CHECKPOINT_URL = "https://cloud.cp.jku.at/public.php/dav/files/7ik4RrBKTS273gp/{name}.ckpt"
CHECKPOINT_SHA256 = {
    "small0": "6074be2c4d490c5f6101fcc374a1ec72ae93456e23bb6019783b849f5dc7d47b",
    "final0": "8c328b45f59d8dd3dff219253ff6a8d6482be57d0133a29140e2febbf8eb8331",
}
CHUNK = 1500
BORDER = 6
SR = 22050


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def fetch_checkpoint(name: str, cache: Path) -> Path:
    cache.mkdir(parents=True, exist_ok=True)
    path = cache / f"beat_this-{name}.ckpt"
    if not path.exists():
        print(f"downloading {name} ...", file=sys.stderr)
        urllib.request.urlretrieve(CHECKPOINT_URL.format(name=name), path)
    got = sha256(path)
    if got != CHECKPOINT_SHA256[name]:
        path.unlink()
        raise SystemExit(f"checkpoint {name} sha256 {got} != pinned {CHECKPOINT_SHA256[name]}")
    return path


def decode(path: str, rate: int) -> np.ndarray:
    """Mono float32 at `rate`, decoded by ffmpeg exactly as a browser would hand us PCM."""
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", path, "-f", "f32le", "-ac", "2", "-ar", str(rate), "-"],
        check=True,
        capture_output=True,
    ).stdout
    stereo = np.frombuffer(raw, dtype=np.float32).reshape(-1, 2)
    return stereo.mean(axis=1)


class Wrapped:
    """beat_this returns a dict; ONNX wants tensors. Output: (1, T, 2) logits, beat then downbeat."""

    @staticmethod
    def build(model):
        import torch

        class W(torch.nn.Module):
            def __init__(self, m):
                super().__init__()
                self.m = m

            def forward(self, spect):
                out = self.m(spect)
                return torch.stack([out["beat"], out["downbeat"]], dim=-1)

        return W(model).eval()


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", choices=sorted(CHECKPOINT_SHA256), default="small0")
    ap.add_argument("--out", required=True)
    ap.add_argument(
        "--audio",
        nargs="*",
        default=[],
        help="real songs, for parity; without any, parity runs on the licence-free synthetic song (CI)",
    )
    ap.add_argument("--cache", default=str(Path.home() / ".cache" / "beat_this"))
    ap.add_argument("--fixtures", help="directory to write the TS fixtures into")
    ap.add_argument(
        "--reference-out",
        help="write upstream's beats, downbeats and beat logits per song here, for "
        "packages/server/scripts/beats-parity.ts (keep it outside the repo: it is derived from the songs)",
    )
    args = ap.parse_args()

    import onnxruntime as ort
    import soxr
    import torch
    from beat_this.inference import load_model, split_predict_aggregate
    from beat_this.model.postprocessor import Postprocessor
    from beat_this.preprocessing import LogMelSpect

    torch.manual_seed(0)
    ckpt = fetch_checkpoint(args.model, Path(args.cache))
    model = load_model(str(ckpt), "cpu")
    wrapped = Wrapped.build(model)

    # ---- export, dynamic time axis (a song shorter than one chunk is one shorter chunk)
    dummy = torch.randn(1, CHUNK, 128)
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    # The TorchScript exporter: torch 2.15's dynamo exporter fails to decompose
    # this graph ("expected compiled_fn to be GraphModule"). Time is dynamic, so a
    # song shorter than one chunk runs as one shorter chunk, as upstream does.
    torch.onnx.export(
        wrapped,
        (dummy,),
        str(out),
        dynamo=False,
        input_names=["spect"],
        output_names=["logits"],
        dynamic_axes={"spect": {1: "frames"}, "logits": {1: "frames"}},
        opset_version=17,
        do_constant_folding=True,
    )
    print(f"wrote {out} ({out.stat().st_size / 1e6:.2f} MB) sha256 {sha256(out)}")

    # ---- parity on real audio: whole song, upstream's own chunking, both runtimes
    sess = ort.InferenceSession(str(out), providers=["CPUExecutionProvider"])

    class OrtModel:
        def __call__(self, chunk):
            logits = sess.run(None, {"spect": chunk.numpy().astype(np.float32)})[0]
            return {"beat": torch.from_numpy(logits[..., 0]), "downbeat": torch.from_numpy(logits[..., 1])}

    post = Postprocessor("minimal")
    reference = {}
    if args.audio:
        songs = [(song, lambda song=song: decode(song, 44100)) for song in args.audio]
    else:
        sys.path.insert(0, str(Path(__file__).parent))
        from mobile_fixture import render

        songs = [("synthetic fixture", lambda: render()[0][0].mean(axis=0).astype(np.float32))]
    for song, load in songs:
        # Upstream path: mean to mono, soxr to 22050, torchaudio log-mel.
        mono44 = load()
        mono22 = soxr.resample(mono44.astype(np.float64), in_rate=44100, out_rate=SR)
        spect = LogMelSpect()(torch.tensor(mono22, dtype=torch.float32))
        with torch.inference_mode():
            t0 = time.perf_counter()
            ref = split_predict_aggregate(spect, CHUNK, BORDER, "keep_first", model)
            t_torch = time.perf_counter() - t0
            t0 = time.perf_counter()
            got = split_predict_aggregate(spect, CHUNK, BORDER, "keep_first", OrtModel())
            t_ort = time.perf_counter() - t0
        rb, rd = post(ref["beat"], ref["downbeat"])
        gb, gd = post(got["beat"], got["downbeat"])
        err = max(float((ref[k] - got[k]).abs().max()) for k in ("beat", "downbeat"))
        same = len(rb) == len(gb) and len(rd) == len(gd) and np.allclose(rb, gb) and np.allclose(rd, gd)
        print(
            json.dumps(
                {
                    "model": args.model,
                    "song_seconds": round(len(mono44) / 44100, 1),
                    "frames": int(spect.shape[0]),
                    "max_abs_logit_error": err,
                    "beats": len(rb),
                    "downbeats": len(rd),
                    "identical_beat_times": bool(same),
                    "torch_seconds": round(t_torch, 2),
                    "ort_seconds": round(t_ort, 2),
                }
            )
        )
        if not same:
            raise SystemExit(f"ONNX beat times differ from PyTorch on {song}")
        reference[song] = {
            "beats": [float(v) for v in rb],
            "downbeats": [float(v) for v in rd],
            "beatLogits": [round(float(v), 5) for v in ref["beat"].numpy()],
        }
    if args.reference_out:
        Path(args.reference_out).write_text(json.dumps(reference))

    if args.fixtures:
        write_fixtures(Path(args.fixtures), model, args.model)


def write_fixtures(fx: Path, model, model_name: str) -> None:
    """
    Fixtures from the licence-free synthetic song (scripts/mobile_fixture.py: 120 BPM,
    7.8 s, all six stems), never from the owner's recordings, so they can be committed.
    """
    import soxr
    import torch
    from beat_this.inference import split_predict_aggregate
    from beat_this.model.postprocessor import Postprocessor
    from beat_this.preprocessing import LogMelSpect

    sys.path.insert(0, str(Path(__file__).parent))
    from mobile_fixture import render

    mix, _ = render()
    mono44 = mix[0].mean(axis=0).astype(np.float64)
    mono22 = soxr.resample(mono44, in_rate=44100, out_rate=SR)
    lm = LogMelSpect()
    fx.mkdir(parents=True, exist_ok=True)

    # Log-mel: 1 s of the fixture already at 22050 Hz, and torchaudio's log-mel of it.
    excerpt = mono22[SR : 2 * SR].astype(np.float32)
    spect = lm(torch.tensor(excerpt)).numpy()
    (fx / "logmel-fixture.json").write_text(
        json.dumps(
            {
                "source": "scripts/mobile_fixture.py render(), 1-2 s, mono mean, soxr 44100->22050, torchaudio LogMelSpect",
                "samples": [round(float(v), 8) for v in excerpt],
                "frames": int(spect.shape[0]),
                "mels": int(spect.shape[1]),
                "logmel": [round(float(v), 6) for v in spect.reshape(-1)],
            }
        )
    )
    # Whole fixture: upstream's logits and beat/downbeat times from the same input.
    full = lm(torch.tensor(mono22, dtype=torch.float32))
    with torch.inference_mode():
        pred = split_predict_aggregate(full, CHUNK, BORDER, "keep_first", model)
    beats, downbeats = Postprocessor("minimal")(pred["beat"], pred["downbeat"])
    (fx / "beats-fixture.json").write_text(
        json.dumps(
            {
                "source": f"scripts/mobile_fixture.py render() (120 BPM), model {model_name}, upstream split_predict_aggregate + minimal",
                "beatLogits": [float(v) for v in pred["beat"].numpy()],
                "downbeatLogits": [float(v) for v in pred["downbeat"].numpy()],
                "beats": [float(v) for v in beats],
                "downbeats": [float(v) for v in downbeats],
            }
        )
    )
    print(f"fixtures written to {fx}: {len(beats)} beats, {len(downbeats)} downbeats")

if __name__ == "__main__":
    main()
