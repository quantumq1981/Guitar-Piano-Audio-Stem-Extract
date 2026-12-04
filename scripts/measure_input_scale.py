"""What a scalar applied before inference changes, and why: the measurement behind Finding 1 of
docs/REVIEW-STEMDECK-2026-12-04.md.

The Stage IV graph normalises every segment itself (verified on the pinned file, sha256
a343b853...1110):

    mean  = ReduceMean(mix)                               over channels x 343,980 samples
    std   = sqrt(mean((mix - mean)^2) * N/(N-1))          the unbiased estimator, as torch.std
    x     = (mix - mean) / (std + 1e-5)
    ...
    stems = time_branch * std + mean + spectral_branch

So a scalar g applied before the model cancels on the way out, with one exception: epsilon does
not scale. Dividing the input by g is algebraically the same as running with epsilon/g,

    (g*x - g*m) / (g*sigma + eps)  ==  (x - m) / (sigma + eps/g)

and that is the entire mechanism. This pipeline feeds raw audio, where sigma is about 0.1, so
epsilon acts at 1e-4 of the signal; upstream demucs scales the track to unit std first, where it
acts at 1e-5, which is where the weights were trained.

Three paths are run through one session, so the only difference is the input scale:

  raw      what this pipeline ships
  scaled   the input divided by the track's std, multiplied back afterwards - a pure gain
  demucs   upstream's exact outer step, which also subtracts and re-adds the track's DC offset

raw-vs-scaled isolates epsilon. scaled-vs-demucs isolates the DC, which upstream adds to every
one of the six stems, so the stem sum gains five extra copies of it - do not copy that part.
--sweep runs a range of gains to show the effect is linear in epsilon (20 dB per decade).

Needs onnxruntime and the pinned pair in models/ (npm run models:fetch); ffmpeg decodes the song.

Usage: python scripts/measure_input_scale.py <graph.onnx> <song> [more songs...] [--sweep] [--json out.json]
"""
import argparse
import json
import subprocess

import numpy as np

SR = 44100
SEGMENT = 343980
STEMS = ("drums", "bass", "other", "vocals", "guitar", "piano")
EPSILON = 1e-5
# Where in each track to take a window. Avoids the intro and the fade, which are not
# representative of the level the model sees for most of a song.
FRACTIONS = (0.25, 0.5, 0.75)


def decode(path: str) -> np.ndarray:
    """The whole song as float32 [2, frames] at the model's rate."""
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", path, "-f", "f32le", "-ac", "2", "-ar", str(SR), "-"],
        stdout=subprocess.PIPE, check=True).stdout
    return np.frombuffer(raw, dtype="<f4").reshape(-1, 2).T.copy()


def db(power: float) -> float:
    return 10.0 * np.log10(max(float(power), 1e-300))


def snr_db(reference: np.ndarray, other: np.ndarray) -> tuple[float, float]:
    """(SNR of `other` against `reference`, power of their difference) in dB."""
    diff = float(np.mean(np.square(reference - other)))
    return db(float(np.mean(np.square(reference)))) - db(diff), db(diff)


def session(model: str):
    import onnxruntime as ort

    opts = ort.SessionOptions()
    # The same session settings the server runner uses, so the numbers transfer.
    opts.enable_cpu_mem_arena = False
    opts.enable_mem_pattern = False
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    return ort.InferenceSession(model, opts, providers=["CPUExecutionProvider"])


def run(sess, window: np.ndarray, gain: float, dc: float) -> np.ndarray:
    """One window through the model at `gain`, with `dc` removed first, both undone after."""
    fed = ((window - dc) * gain).astype(np.float32)
    out = sess.run(None, {sess.get_inputs()[0].name: fed[None]})[0][0].astype(np.float64)
    return out / gain + dc


def report_window(sess, window: np.ndarray, mean: float, std: float) -> dict:
    mix_power = float(np.mean(np.square(window.astype(np.float64))))
    paths = {
        "raw": run(sess, window, 1.0, 0.0),
        "scaled": run(sess, window, 1.0 / std, 0.0),
        "demucs": run(sess, window, 1.0 / std, mean),
    }
    rows = {}
    print(f"    {'stem':8s} {'raw vs scaled':>22s} {'scaled vs demucs':>22s}")
    for i, stem in enumerate(STEMS):
        eps_snr, eps_err = snr_db(paths["raw"][i], paths["scaled"][i])
        dc_snr, dc_err = snr_db(paths["scaled"][i], paths["demucs"][i])
        rows[stem] = {
            "epsilon": {"snrDb": round(eps_snr, 2), "errReMixDb": round(eps_err - db(mix_power), 2)},
            "dc": {"snrDb": round(dc_snr, 2), "errReMixDb": round(dc_err - db(mix_power), 2)},
        }
        print(f"    {stem:8s} {eps_snr:10.1f} dB /{eps_err - db(mix_power):7.1f}"
              f" {dc_snr:13.1f} dB /{dc_err - db(mix_power):7.1f}")
    # Upstream's DC lands on every stem, so the sum drifts by five more copies of it.
    for name, out in paths.items():
        residual = out.sum(0) - window.astype(np.float64)
        rows.setdefault("_sum", {})[name] = {
            "residualReMixDb": round(db(float(np.mean(np.square(residual)))) - db(mix_power), 2),
            "meanResidual": float(residual.mean()),
        }
    return rows


def sweep(sess, window: np.ndarray, std: float) -> None:
    """Agreement with the epsilon -> 0 limit, per decade of epsilon/sigma."""
    gains = {"1 (shipped)": 1.0, "1/std (demucs)": 1.0 / std, "10/std": 10.0 / std, "100/std": 100.0 / std}
    outs = {label: run(sess, window, g, 0.0) for label, g in gains.items()}
    limit = outs.pop("100/std")
    segment_std = float(window.mean(0).std(ddof=1))
    print(f"\n    gain sweep, against the epsilon -> 0 limit (g = 100/std):")
    print(f"    {'gain':16s} {'eps/sigma_seg':>14s}  " + "".join(f"{s:>12s}" for s in STEMS))
    for label, out in outs.items():
        cells = "".join(f"{snr_db(limit[i], out[i])[0]:9.1f} dB" for i in range(len(STEMS)))
        print(f"    {label:16s} {EPSILON / (segment_std * gains[label]):14.2e}  {cells}")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("model")
    ap.add_argument("songs", nargs="+")
    ap.add_argument("--sweep", action="store_true", help="also show that the effect is linear in epsilon")
    ap.add_argument("--json", help="write the measurements here")
    args = ap.parse_args()

    sess = session(args.model)
    report = []
    for song in args.songs:
        wav = decode(song)
        mono = wav.mean(0)
        mean, std = float(mono.mean()), float(mono.std(ddof=1))
        print(f"\n=== {song.rsplit('/', 1)[-1]} ===")
        print(f"  {wav.shape[1] / SR:.1f} s   track mean {mean:+.3e}   track std {std:.5f}"
              f"   eps/sigma {EPSILON / std:.2e} ({db((EPSILON / std) ** 2):.1f} dB)")
        for fraction in FRACTIONS:
            start = int(wav.shape[1] * fraction)
            if start + SEGMENT > wav.shape[1]:
                continue
            window = wav[:, start:start + SEGMENT].astype(np.float32)
            print(f"  window at {start / SR:.1f} s   (SNR / error re mix)")
            rows = report_window(sess, window, mean, std)
            report.append({"song": song.rsplit("/", 1)[-1], "startSec": round(start / SR, 1), "stems": rows})
            if args.sweep and fraction == 0.5:
                sweep(sess, window, std)

    if args.json:
        with open(args.json, "w", encoding="utf-8") as fh:
            json.dump(report, fh, indent=2)
        print(f"\nwrote {args.json}")


if __name__ == "__main__":
    main()
