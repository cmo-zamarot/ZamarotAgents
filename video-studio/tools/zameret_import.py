#!/usr/bin/env python3
"""Pull content ideas that people sent from Zameret ("רעיונות מהשיחות") into the studio.

  python3 -I tools/zameret_import.py fetch OUT_DIR [--defaults defaults.json]
      Reads `studio.requests.list` (status requested) and writes, per idea, a production document
      OUT_DIR/<production_id>.json (production_id = "z-<call idea id>", so a second import of the same
      idea finds the same document) plus OUT_DIR/index.json. The worker writes those documents to the
      studio database (ArtifactData batch, `set` only for ids that do not exist yet).
  python3 -I tools/zameret_import.py ack OUT_DIR
      After the documents are written: `studio.requests.update` → imported, with the production id and link.
  python3 -I tools/zameret_import.py fail ID "reason"

The key: ZAMERET_STUDIO_KEY or ZAMERET_API_KEY; when neither is set a placeholder is sent and the
environment's network proxy puts the real key in the X-Api-Key header. Never print or store the key.
"""
import json
import os
import subprocess
import sys

URL = "https://zameres.base44.app/api/apps/6ad66dc9b84e0b844217b719/functions/agent-api"
STUDIO = "https://claude.ai/artifact/4a9wU3vcK1mjBxWMjnydkW"
FORMAT_LABEL = {"short_video": "וידאו קצר", "post": "פוסט", "carousel": "קרוסלה", "webinar": "וובינר", "guide": "מדריך", "faq": "שאלות נפוצות"}


def api(body):
    key = os.environ.get("ZAMERET_STUDIO_KEY") or os.environ.get("ZAMERET_API_KEY") or "injected-by-proxy"
    out = subprocess.run(["curl", "-sS", "-X", "POST", URL, "-H", "Content-Type: application/json",
                          "-H", "X-Api-Key: " + key, "--data-binary", json.dumps(body, ensure_ascii=False)],
                         capture_output=True, text=True, timeout=60)
    try:
        data = json.loads(out.stdout)
    except ValueError:
        sys.exit("Zameret did not answer with JSON: " + (out.stdout or out.stderr)[:300])
    if isinstance(data, dict) and data.get("error"):
        sys.exit("Zameret error: " + str(data["error"])[:300])
    return data


def production_doc(r, d, now):
    quote = (r.get("quote") or "").strip()
    fmt = r.get("format") or ""
    idea = (r.get("angle") or r.get("title") or "").strip()
    if r.get("note"):
        idea += "\n\nהערה ממי ששלח: " + r["note"].strip()
    return {
        "title": (r.get("title") or "רעיון מצמרת")[:200],
        "idea": idea,
        "agenda": d.get("agenda", ""), "presenter": d.get("presenter", ""), "structure": d.get("structure", ""),
        "format": "9:16", "length_sec": int(d.get("length_sec", 35)),
        "audience": "", "facts": "",
        "notes": ("רעיון מתוך שיחת מכירה. כך הלקוח אמר את זה: \"" + quote + "\"") if quote else "רעיון מתוך שיחת מכירה.",
        "source": {"system": "zameret", "kind": "call_idea", "id": r["id"], "label": "רעיון מהשיחות בצמרת",
                   "quote": quote, "topic": r.get("topic") or "", "format": fmt, "format_label": FORMAT_LABEL.get(fmt, fmt),
                   "day": r.get("day") or "", "url": r.get("app_url") or "", "requested_by": r.get("requested_by") or "",
                   "requested_at": r.get("requested_at") or "", "note": r.get("note") or ""},
        "stage": "brief", "turn": "you", "cost_usd": 0, "created_at": now, "updated_at": now,
        "note": "נכנס מצמרת. לבדוק את הבריף ולשלוח לכתיבת תסריט.",
    }


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    cmd = sys.argv[1]
    if cmd == "fetch":
        out = sys.argv[2]
        os.makedirs(out, exist_ok=True)
        d = {}
        if "--defaults" in sys.argv:
            d = json.load(open(sys.argv[sys.argv.index("--defaults") + 1]))
        now = subprocess.run(["date", "-u", "+%FT%TZ"], capture_output=True, text=True).stdout.strip()
        reqs = api({"action": "studio.requests.list", "status": "requested", "limit": 50}).get("requests", [])
        index = []
        for r in reqs:
            pid = "z-" + str(r["id"])
            json.dump(production_doc(r, d, now), open(os.path.join(out, pid + ".json"), "w"), ensure_ascii=False, indent=1)
            index.append({"request_id": r["id"], "production_id": pid, "title": r.get("title", "")})
        json.dump(index, open(os.path.join(out, "index.json"), "w"), ensure_ascii=False, indent=1)
        print(json.dumps({"requests": len(index), "items": index}, ensure_ascii=False))
    elif cmd == "ack":
        index = json.load(open(os.path.join(sys.argv[2], "index.json")))
        for it in index:
            api({"action": "studio.requests.update", "id": it["request_id"], "studio_status": "imported",
                 "production_id": it["production_id"], "studio_url": STUDIO + "#p-" + it["production_id"]})
        print(json.dumps({"acknowledged": len(index)}))
    elif cmd == "fail":
        api({"action": "studio.requests.update", "id": sys.argv[2], "studio_status": "failed",
             "note": (sys.argv[3] if len(sys.argv) > 3 else "")[:300]})
        print("ok")
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main()
