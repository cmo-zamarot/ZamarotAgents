#!/usr/bin/env python3
"""Check a timeline against the review rules the user keeps repeating (see `rules` in the studio, source "הערות חוזרות").
Run on every timeline before writing it:  python3 -I tools/lint_timeline.py timeline.json
The file may be {data: timeline} or the timeline itself. Prints one line per problem; exit code 1 when there are any.
"""
import json
import sys

SCENES = {"dial", "steps", "compare", "checklist", "trend", "island", "field", "map", "world", "market", "ambient", "cards", "gap", "shore", "scarcity", "rawmaterial", "nohassle", "checks3", "site3d", "coastmap", "coastbuild", "deal", "centermap", "opener3d",
          "rhopener", "rhgrow", "rhraw", "rhpop", "rhchecks", "rhjourney", "rhcity", "rhcity2", "rhresults", "rhfuture", "rhchat", "rhvalue",
          "vslcliche", "vslcoast", "vslgap", "vslrealpage", "vslrealpage2", "vslprice", "vslend", "vslfinale",
          "flstock", "flswap", "flplan", "fljump", "flfolder", "flcta", "flend", "fwlive", "fwcta", "kitfs"}
TEXT_MIN = 2.0          # any text on screen at least this long
SCENE_STILL_MAX = 6.0   # a scene longer than this needs a new beat at least every 3.5 s
BEAT_GAP_MAX = 3.5
SCENE_REPEAT_MAX = 2    # the same scene template at most this many times in one video


def spans(g):
    """(start, end, label) of every piece of text a graphic puts on screen."""
    s, e, p = g["start"], g["end"], g.get("props") or {}
    t = g["template"]
    out = []
    if t == "kinetic":
        for l in p.get("lines", []):
            out.append((s + l.get("at", 0), e, l.get("text", "")))
    elif t == "floaters":
        for it in p.get("items", []):
            out.append((s + it.get("at", 0), e, it.get("text", "")))
    elif t == "world":
        chips = sorted(p.get("chips", []), key=lambda c: c["at"])
        for i, c in enumerate(chips):
            nxt = s + chips[i + 1]["at"] if i + 1 < len(chips) else e
            out.append((s + c["at"], nxt, c.get("text", "")))
    elif t == "kitfs":
        for h in p.get("heads", []):
            out.append((h["at"], h["end"], (h.get("l1") or "") + " / " + (h.get("l2") or "")))
    elif t in ("tag", "title", "cta", "stat", "bullets"):
        out.append((s, e, p.get("text") or p.get("bold") or p.get("headline") or p.get("value") or t))
    return out


def beats(g):
    """Seconds (from the scene start) where something new happens in a scene."""
    p, t = g.get("props") or {}, g["template"]
    xs = [0.0]
    xs += [x for x in (p.get("marks") or []) if isinstance(x, (int, float))]   # scenes list their beats in props.marks
    for k in ("at",):
        v = p.get(k)
        if isinstance(v, list):
            xs += [x for x in v if isinstance(x, (int, float)) and x < 90]
    if t == "world":
        xs += [v for v in (p.get("beats") or {}).values() if isinstance(v, (int, float))]
        xs += [c["at"] for c in p.get("chips", [])] + [d["at"] for d in p.get("docs", [])] + [c["at"] for c in p.get("cam", [])]
        if p.get("meter"):
            xs += p["meter"].get("at", [])
        if p.get("stamp"):
            xs.append(p["stamp"]["at"])
    if t == "map":
        xs += [pin["at"] for pin in p.get("pins", [])]
    if t == "compare":
        xs += [0.4, 1.0, p.get("gap_at", 2.0)]
    for k in ("title_at", "sub_at"):
        if isinstance(p.get(k), (int, float)):
            xs.append(p[k])
    if t == "cards":
        xs += [it["at"] for it in p.get("items", [])]
    if t in ("steps", "checklist", "trend"):
        xs += [x for x in (p.get("at") or []) if x < 90]
    return sorted(x for x in xs if 0 <= x <= g["end"] - g["start"])


def lint(tl):
    probs = []
    gfx = sorted(tl.get("graphics", []), key=lambda g: g["start"])
    dur = tl.get("duration", 0)
    # 1. text shorter than 2 s
    for g in gfx:
        for a, b, txt in spans(g):
            if b - a < TEXT_MIN - 0.05:
                probs.append(f"{a:6.1f}s  טקסט על המסך רק {b - a:.1f} שנ׳: \"{txt}\" ({g['template']})")
    # 2. scenes that barely change
    for g in gfx:
        if g["template"] not in SCENES:
            continue
        L = g["end"] - g["start"]
        # overlays that start inside the scene (floaters, queue, kinetic) are beats too
        inner = [o for o in gfx if o is not g and o["template"] not in SCENES and g["start"] - 0.05 <= o["start"] < g["end"]]
        xs = sorted(beats(g) + [a - g["start"] for o in inner for a, _, _ in (spans(o) or [(o["start"], o["end"], "")])] + [o["start"] - g["start"] for o in inner] + [L])
        gaps = [xs[i + 1] - xs[i] for i in range(len(xs) - 1)]
        if L > SCENE_STILL_MAX and max(gaps or [L]) > BEAT_GAP_MAX:
            probs.append(f"{g['start']:6.1f}s  סצנה {g['template']} של {L:.1f} שנ׳ עם {max(gaps):.1f} שנ׳ בלי שינוי")
        first = next((x for x in beats(g) if x > 0), L)
        if g["template"] == "map" and first > 1.0:
            probs.append(f"{g['start']:6.1f}s  המפה מחכה {first:.1f} שנ׳ עד שמשהו זז")
    # 3. the same scene again and again / back to back
    count = {}
    for g in gfx:
        if g["template"] in SCENES:
            count[g["template"]] = count.get(g["template"], 0) + 1
    for k, n in count.items():
        if n > SCENE_REPEAT_MAX:
            probs.append(f"        הסצנה {k} מופיעה {n} פעמים (מקסימום {SCENE_REPEAT_MAX})")
    sc = [g for g in gfx if g["template"] in SCENES]
    for a, b in zip(sc, sc[1:]):
        if a["template"] == b["template"] and b["start"] - a["end"] < 0.5 and (b["end"] - a["start"]) > 9:
            probs.append(f"{a['start']:6.1f}s  אותה סצנה ({a['template']}) ברצף {b['end'] - a['start']:.1f} שנ׳")
    # 4. captions together with other text
    texts = [(a, b, txt) for g in gfx if g["template"] not in ("wordmark", "tag") for a, b, txt in spans(g)]
    for c in tl.get("captions", []):
        for a, b, txt in texts:
            if a < c["end"] - 0.1 and b > c["start"] + 0.1:
                probs.append(f"{c['start']:6.1f}s  כתובית \"{c['text']}\" יחד עם טקסט אחר \"{txt}\"")
                break
    # 5. big text over the presenter's face (full-frame presenter shots)
    pres = [c for c in tl.get("clips", []) if c.get("track") == "main" and c.get("punch") and min(p.get("fy", 0.33) for p in c["punch"]) < 0.4]   # fy < 0.4: the face sits low, text below would hit it
    for g in gfx:
        if g["template"] not in ("kinetic", "title", "stat"):
            continue
        for c in pres:
            fr = c.get("frame")
            a, b = g["start"], g["end"]
            if fr:
                b = min(b, c["start"] + fr["at"])
            if a < min(b, c["end"]) - 0.1 and b > c["start"] + 0.1:
                probs.append(f"{max(a, c['start']):6.1f}s  {g['template']} על הפנים של המציג (קטע {c.get('label', c['id'])})")
    # 6. nothing on screen past the end
    if gfx and max(g["end"] for g in gfx) < dur - 0.2 and not any(c["end"] >= dur - 0.2 for c in tl.get("clips", [])):
        probs.append(f"{dur:6.1f}s  הסוף ריק")
    return probs


if __name__ == "__main__":
    d = json.load(open(sys.argv[1]))
    tl = d["data"] if isinstance(d, dict) and "data" in d and isinstance(d["data"], dict) else d
    probs = lint(tl)
    for p in probs:
        print(p)
    print(f"{len(probs)} בעיות" if probs else "תקין")
    sys.exit(1 if probs else 0)
