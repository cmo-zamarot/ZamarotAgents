#!/usr/bin/env python3
"""Build the segment update after a new recording.

usage: python3 -I take_update.py <segment.json from ArtifactData get> <tts meta .json> <asset_id> <out.json> [niqqud_word niqqud]
Appends a take, makes it current, sets status voice_review. With niqqud_word/niqqud, the matching
'requested' flag becomes 'tried' with that niqqud. Flags left at 'tried' from an older text become
'replaced' so they do not block approval. Prints the new take id and the real UTC time it used.
"""
import json, sys, datetime

seg_path, meta_path, asset_id, out = sys.argv[1:5]
nq_word = sys.argv[5] if len(sys.argv) > 5 else None
nq = sys.argv[6] if len(sys.argv) > 6 else None
now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
raw = json.load(open(seg_path, encoding="utf8")); cur = raw.get("data", raw)
m = json.load(open(meta_path, encoding="utf8"))
takes = cur.get("takes") or []
tid = "t%d" % (len(takes) + 1)
take = {"id": tid, "url": "/_blob/" + asset_id, "asset_id": asset_id, "duration": m["duration"], "words": m["words"],
        "model": m["model"], "voice_id": m["voice_id"], "text_sent": m["text_sent"], "at": now}
if m["text_sent"] != cur.get("text"):
    take["niqqud_text"] = m["text_sent"]
flags = []
for f in cur.get("flags") or []:
    if nq_word and f.get("word") == nq_word and f.get("state") == "requested":
        f = dict(f, state="tried", niqqud=nq, attempts=int(f.get("attempts") or 0) + 1)
    elif not nq_word and f.get("state") == "tried":
        f = dict(f, state="replaced", note="המשפט הוקלט מחדש")
    flags.append(f)
json.dump({"takes": takes + [take], "current_take": tid, "status": "voice_review", "duration": m["duration"], "flags": flags},
          open(out, "w", encoding="utf8"), ensure_ascii=False)
print(json.dumps({"take": tid, "now": now, "version": raw.get("version")}))
