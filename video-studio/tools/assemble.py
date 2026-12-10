#!/usr/bin/env python3
"""Build the timeline document for one production from its approved segments.

usage: python3 -I assemble.py <input.json> <output.json> <version>
input.json: {"production": {...}, "segments": [...], "music": {"src", "volume"} | null, "accent": "#hex", "presenter_name": "אמיר"}
Presenter layout: production.presenter_layout ("full" default | "pip" | "hook_full": first avatar segment full screen, the rest in a window),
or visual.layout per segment ("full" | "pip"). In "pip" the avatar clip goes on the 'pip' track (a small video-call window) and the
segment's first b-roll/illustration fills the screen from second 0.
Each segment carries: index, duration, takes/current_take (audio url + words), visual
{tool, selected_url, selected_kind, zoom, graphics:[{template, props, at, dur}]}.
Output: {"version": N, "data": timeline} ready for ArtifactData set on productions/<id>/timeline/current.
"""
import json, sys

FORMATS = {"9:16": (1080, 1920), "3:4": (1080, 1440), "4:5": (1080, 1350), "1:1": (1080, 1080), "16:9": (1920, 1080)}
GAP = 0.12

def take_of(seg):
    takes = seg.get("takes") or []
    return next((t for t in takes if t.get("id") == seg.get("current_take")), takes[-1] if takes else {})

SHOTS = [(1.6, 0.31), (1.95, 0.30), (1.38, 0.33)]   # medium, close, wide: (zoom, face height in the source frame). HeyGen frames leave a lot of room around the presenter.

def punches(words, until, tool, seed):
    """Cut between framings at natural breaks (punctuation, or every ~1.6 s), like a two-camera edit."""
    # side angle looks toward the frame edge: keep room in front of the face (face on the far third)
    fx = 0.6 if tool == "avatar_angle" else 0.5
    cuts, last = [0.0], 0.0
    if until >= 5.0:   # short shots stay one framing with a slow push; cut only at sentence ends, shots of 2.2 s or more
        for w in words:
            if w["e"] >= until - 1.2:
                break
            if w["w"].endswith((".", "?", "!")) and w["e"] - last >= 2.2:
                last = round(w["e"] + 0.04, 3)
                cuts.append(last)
    out = []
    for i, at in enumerate(cuts):
        z, fy = SHOTS[(i + seed) % len(SHOTS)]
        if tool == "zoom":
            z *= 1.08
        out.append({"at": at, "z": z, "fx": fx, "fy": fy})
    return out

def caption_groups(words, offset, max_chars=22, max_words=4):
    out, cur = [], []
    for w in words:
        cur.append(w)
        text = " ".join(x["w"] for x in cur)
        if len(cur) >= max_words or len(text) >= max_chars or w["w"].endswith((".", ",", "?", "!", ":")):
            out.append({"start": round(offset + cur[0]["s"], 3), "end": round(offset + cur[-1]["e"] + 0.08, 3), "text": text})
            cur = []
    if cur:
        out.append({"start": round(offset + cur[0]["s"], 3), "end": round(offset + cur[-1]["e"] + 0.08, 3), "text": " ".join(x["w"] for x in cur)})
    return out

def main():
    inp, outp, version = sys.argv[1], sys.argv[2], int(sys.argv[3])
    d = json.load(open(inp, encoding="utf8"))
    p, segs = d["production"], sorted(d["segments"], key=lambda s: s["index"])
    w, h = FORMATS.get(p.get("format", "9:16"), FORMATS["9:16"])
    tl = {"fps": 30, "width": w, "height": h, "clips": [], "graphics": [], "captions": [], "audio": [], "music": d.get("music"),
          "brand": {"accent": d.get("accent", "#E3A33B")}}
    t = 0.0
    layout_all = p.get("presenter_layout") or "full"
    AVATAR = ("avatar", "avatar_angle", "zoom")
    first_avatar = next((x["id"] for x in segs if (x.get("visual") or {}).get("tool") in AVATAR), None)
    for s in segs:
        tk = take_of(s)
        dur = float(tk.get("duration") or s.get("duration") or 2.0)
        start, end = round(t, 3), round(t + dur + GAP, 3)
        if tk.get("url"):
            tl["audio"].append({"src": tk["url"], "start": start, "duration": dur, "segment_id": s["id"]})
        v = s.get("visual") or {}
        tool = v.get("tool", "motion")
        src, kind = v.get("selected_url"), v.get("selected_kind") or "video"
        layout = v.get("layout") or ("full" if layout_all == "full" or (layout_all == "hook_full" and s["id"] == first_avatar) else "pip")
        brolls = [b for b in (v.get("broll") or []) if b.get("url")]
        if src and tool in AVATAR and layout == "pip":
            until = float(v.get("avatar_until") or dur + GAP)
            tl["clips"].append({"id": "p" + s["id"], "track": "pip", "start": start, "end": round(min(end, start + until + 0.05), 3), "src": src,
                                "type": "image" if kind == "image" else "video", "in": float(v.get("in") or 0), "segment_id": s["id"], "label": d.get("presenter_name") or "",
                                **(v.get("pip") or {})})   # shape, size, pos, zoom, fy
            if brolls:   # the first picture covers the screen from the start of the segment
                b0 = dict(brolls[0]); b0["dur"] = float(b0.get("dur", dur)) + float(b0.get("at", 0)); b0["at"] = 0; brolls[0] = b0
            src = None
        if src and tool != "motion":
            zoom = v.get("zoom") or ({"from": 1.18, "to": 1.22} if tool == "zoom" else {"from": 1.0, "to": 1.08} if kind == "image" else {"from": 1, "to": 1})
            main_end = round(start + float(v["avatar_until"]) + 0.05, 3) if v.get("avatar_until") else end
            clip = {"id": "c" + s["id"], "track": "main", "start": start, "end": min(end, main_end), "src": src, "type": "image" if kind == "image" else "video",
                    "in": float(v.get("in") or 0), "zoom": zoom, "segment_id": s["id"], "label": str(s["index"] + 1)}
            if tool in AVATAR and v.get("punch") is not False:
                clip["punch"] = v.get("punch") or punches(tk.get("words") or [], float(v.get("avatar_until") or dur), tool, s["index"])
            elif kind != "image" and v.get("selected_duration"):   # a b-roll a little shorter than its slot plays a little slower instead of freezing
                slot = clip["end"] - clip["start"]; have = float(v["selected_duration"]) - clip["in"]
                if have < slot:
                    clip["speed"] = round(max(0.7, have / slot), 3)
            tl["clips"].append(clip)
        for i, b in enumerate(brolls):
            if b.get("url"):
                bs = round(start + float(b.get("at", 0)), 3)
                tl["clips"].append({"id": f"b{s['id']}{i}", "track": "broll", "start": bs, "end": round(min(end, bs + float(b.get("dur", dur))), 3), "src": b["url"],
                                    "type": "image" if b.get("kind") == "image" else "video", "in": 0, "zoom": {"from": 1.0, "to": 1.06}, "segment_id": s["id"]})
        blocked = []   # captions step aside while a big number, a full-screen scene or the closing screen is up
        for i, g in enumerate(v.get("graphics") or []):
            gs = round(start + float(g.get("at", 0)), 3)
            ge = round(min(end, gs + float(g.get("dur", dur))), 3) if g.get("dur") else end
            tl["graphics"].append({"id": f"g{s['id']}{i}", "template": g["template"], "start": gs, "end": ge, "props": g.get("props", {}), "segment_id": s["id"]})
            if g["template"] in ("cta", "stat", "dial", "steps", "compare", "checklist", "trend", "island", "field", "map", "bullets", "title", "kinetic"):
                blocked.append((gs, ge))
        caps = caption_groups(tk.get("words") or [], start)
        # captions run from the start of the segment until the first big graphic, then stop for the segment:
        # never half a sentence popping up after a graphic
        first_block = min([gs for gs, ge in blocked], default=None)
        tl["captions"] += [c for c in caps if first_block is None or c["end"] <= first_block + 0.05]
        t = end
    tl["duration"] = round(t, 3)
    # the last pictures and graphics hold to the very end: no empty frame after the closing screen
    for coll in (tl["clips"], tl["graphics"]):
        for it in coll:
            if it["end"] >= t - 0.3:
                # graphics run past the end so their fade-out never starts on screen
                it["end"] = round(tl["duration"] + (1.0 if coll is tl["graphics"] else 0), 3)
    json.dump({"version": version, "data": tl}, open(outp, "w", encoding="utf8"), ensure_ascii=False)
    print(json.dumps({"duration": tl["duration"], "clips": len(tl["clips"]), "graphics": len(tl["graphics"]), "captions": len(tl["captions"])}))

if __name__ == "__main__":
    main()
