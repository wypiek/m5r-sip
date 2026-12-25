"""Records everything in server/src/clips.ts with Kokoro, an open (Apache 2.0) voice.

    pip install kokoro-onnx soundfile
    python scripts/voice.py kokoro.onnx af_heart.bin

The model is onnx-community/Kokoro-82M-v1.0-ONNX, the voice one of its voices/*.bin.
Needs Node and ffmpeg as well.
"""
import json, re, subprocess, sys, tempfile
from pathlib import Path

import numpy as np
import soundfile
from kokoro_onnx import Kokoro

root = Path(__file__).resolve().parent.parent
model, voice = sys.argv[1:3]
clips = json.loads(subprocess.check_output(
    ["node", "-e", "import('./server/src/clips.ts').then((m) => console.log(JSON.stringify(m.CLIPS)))"], cwd=root, stderr=subprocess.DEVNULL))
style = np.fromfile(voice, dtype=np.float32).reshape(-1, 1, 256)

with tempfile.TemporaryDirectory() as tmp:
    np.savez(f"{tmp}/voices.npz", voice=style)
    kokoro = Kokoro(model, f"{tmp}/voices.npz")
    out = root / "web/src/voice"
    out.mkdir(exist_ok=True)
    for name, text in clips.items():
        parts = []
        # Sentence by sentence, so that the pauses in between are long enough to follow.
        for sentence in re.findall(r"[^.]+\.", text.replace("M5R", "M 5 R")):
            samples, rate = kokoro.create(sentence.strip(), voice="voice", speed=0.95, lang="en-us")
            parts += [samples, np.zeros(int(rate * 0.22), dtype=np.float32)]
        soundfile.write(f"{tmp}/clip.wav", np.concatenate(parts), rate)
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", f"{tmp}/clip.wav",
                        "-af", "loudnorm=I=-18:TP=-2", "-ar", "24000", "-ac", "1", "-b:a", "48k", out / f"{name}.mp3"], check=True)
        print(name)
