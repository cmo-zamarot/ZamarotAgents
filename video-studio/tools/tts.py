#!/usr/bin/env python3
"""Hebrew TTS for one segment through ElevenLabs, with character timings.

usage: python3 -I tts.py <out_dir> <segment_id> <voice_id> <model_id> <text_file>
The text file holds exactly the text to speak (already niqqud'ed where needed).
Writes <out_dir>/<segment_id>.mp3 and <segment_id>.json (alignment + words + duration),
and prints one JSON line: {"mp3", "json", "chars", "duration"}.
The API key is injected by the network proxy; the header value here is a placeholder.
"""
import base64, json, sys, urllib.request

out_dir, seg_id, voice_id, model_id, text_file = sys.argv[1:6]
text = open(text_file, encoding="utf8").read().strip()
body = {"text": text, "model_id": model_id, "voice_settings": {"stability": 0.5, "similarity_boost": 0.8}}
req = urllib.request.Request(
    f"https://api.elevenlabs.io/v1/text-to-speech/{voice_id}/with-timestamps?output_format=mp3_44100_128",
    data=json.dumps(body).encode(), headers={"xi-api-key": "proxy-injected", "Content-Type": "application/json"})
try:
    with urllib.request.urlopen(req, timeout=120) as r:
        d = json.load(r)
except urllib.error.HTTPError as e:
    print(json.dumps({"error": e.code, "body": e.read().decode()[:400]}))
    sys.exit(1)

mp3 = f"{out_dir}/{seg_id}.mp3"
open(mp3, "wb").write(base64.b64decode(d["audio_base64"]))
al = d.get("alignment") or d.get("normalized_alignment") or {}
chars = al.get("characters", [])
st = al.get("character_start_times_seconds", [])
en = al.get("character_end_times_seconds", [])
words, cur = [], None
for c, s, e in zip(chars, st, en):
    if c.isspace():
        if cur: words.append(cur); cur = None
        continue
    if cur is None: cur = {"w": c, "s": s, "e": e}
    else: cur["w"] += c; cur["e"] = e
if cur: words.append(cur)
duration = max(en) if en else 0
meta = {"text_sent": text, "model": model_id, "voice_id": voice_id, "duration": round(duration, 3), "words": words, "chars": len(text)}
js = f"{out_dir}/{seg_id}.json"
json.dump(meta, open(js, "w", encoding="utf8"), ensure_ascii=False)
print(json.dumps({"mp3": mp3, "json": js, "chars": len(text), "duration": round(duration, 3)}))
