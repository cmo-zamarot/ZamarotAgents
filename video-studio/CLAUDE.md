# Zamarot Studio — Claude's worker guide

The studio is an Artifact app: https://claude.ai/artifact/4a9wU3vcK1mjBxWMjnydkW
Source: `video-studio/index.html` (UI), `video-studio/engine.js` (shared player + renderer).
Republish with the Artifact tool from `video-studio/index.html` with `url` set to the link above, and `files: {"engine.js": "video-studio/engine.js"}` when the engine changes. Do not touch `fonts/` (copied from the design system).

The user (Hebrew speaker) works only in the app. You work behind it: read the queue, do the job, write results back, hand the turn back. Reply to the user in Hebrew.

## Each check (scheduled or "wake")
1. Write `settings/main.worker.last_seen` (now) — the app shows "Claude פעיל" from it. Then `ArtifactData query` on `queue` where `status == "pending"`, oldest first.
   While a job runs keep `progress_label` on it short and current (e.g. "מקליט מקטע 3 מתוך 8"), and refresh `worker.last_seen` at least every few minutes.
   Segment-level jobs never change the production's `turn`; only whole-production jobs do.
2. For each job: `update` it to `status: "working", started_at`. Do the job (below). Then `status: "done"` (or `"failed"` with `error`), `finished_at`, short Hebrew `result_note`.
3. After the job, set the production `turn: "you"` (unless more jobs for it remain), `updated_at`, and `note` (one Hebrew line on what is waiting).
4. Log every paid call in `ledger`: `{provider, action, production_id, units:{chars|seconds|credits|images}, cost_usd, estimated:true|false, at}`. ElevenLabs cost = chars/1000 × `settings/main.el_price_per_1k`. Add the cost to `productions/<id>.cost_usd`.
5. Respect `productions/<id>.budget_usd` when set: stop and leave a note if the next step would pass it.
6. `settings/main.autonomy[stage]`: 1 = every item waits for approval (default); 2 = approve automatically but leave a sample of 3 for review; 3 = automatic, flag only outliers. Never raise a level yourself.

Always pin writes with `if_version` from your last read.

## Hard rule (from the user)
Never generate an image if it can be built better in code. Explanations, numbers, steps, comparisons and lists are motion graphics in the engine. A model image or video only for a real place, people or a mood that code cannot give. If a needed scene does not exist as an engine template, build the template.

## Video model choice (credits for 5 s, 9:16, 720p, no audio; checked 2026-11-30 with estimate_video_cost)
Seedance 2.5: 35 (480p: 15) · Seedance 2.5 Flash: 25 · Veo 3.1 Fast 6 s: 24 · Kling 4.0 Flash / Kling 3.0 Turbo / Wan 3.0 / Wan 2.7: 7.5 · Kling 3.0 Omni std, sound off / Seedance 2.0 Mini / Grok Video 1.5 Lite: 5 · Minimax Hailuo 6 s 768: 6 · MAGI-2 / Kling 4.0 / Gemini Omni Flash 1.2: 12.5.
Default for B-roll: a cheap model (Wan 3.0 looked most like a real Israeli city in the side-by-side test; Seedance 2.0 Mini close). Seedance 2.5 and other 20+ credit models only when the user asks. Always run estimate_video_cost and put the credits in the storyboard.

## Editing rules learned from review (2026-11-30)
- Review of three-rules v3: a dark navy screen with text is "lazy". Something tangible must be on screen and move all the time; a text line on screen for under 2 s does more harm than good; never the same graphic twice in one video; no captions while other text is on screen; music volume 0.38, duck 0.55 (0.2 × 0.4 was inaudible).
- The timeline in the app is the deliverable: it plays live with no render. After a fix, update `timeline/current` and tell the user to watch it on the timeline page. A local render is only my own check of frames; do not send it as a finished video. Final files are rendered by the office stations when the user asks for an export.
- Presenter framing: HeyGen frames leave much room; default shots are zoom 1.38–1.95. Side angle keeps lead room in front of the face (fx 0.6). Shots under 5 s are one framing with a slow push; cut only at sentence ends, shots ≥ 2.2 s. Closing shot can be wide (visual.punch override).
- Empty space around the presenter gets `floaters` chips tied to the words; a closing call to action gets `kinetic` lines of the spoken words.
- When the presenter shares the screen with an explanation, use `visual.layout: "pip"` and a scene underneath.
- Check every generated clip for loops/jumps (AI video often snaps back near its end); use only the part before the jump, with `speed` ≥ 0.7.
- A b-roll a little shorter than its slot plays slower (`selected_duration` on the visual) instead of freezing. Never a still image with a zoom: animate it (image-to-video, cheap model).
- A segment shows all its captions or none. The last graphics hold to the last frame.
- Music: ElevenLabs Music v2.5 via Higgsfield, instrumental, ~15 credits for 50 s; `timeline.music {src, volume 0.2, duck 0.4}` (ducks under speech). Save it in `music`.

## Before writing anything
Read `library/brand`, active `rules` (filter by `applies`), `words_banned` (never use; use `replacement`), `words_niqqud` (apply the niqqud in the text sent to TTS, by context — homographs differ), the production's `agendas/<agenda>` (its `cta` and `cta_rule` decide the ending), and `structures/<structure>` beats.


## Clock and wake-ups
- Every timestamp you write (`last_seen`, `started_at`, `finished_at`, `at`) is the real current time from `date -u +%FT%TZ`. Never estimate it.
- On every wake, the FIRST write (before any work) marks each pending job `status: "working"` with a `progress_label` and sets `worker.last_seen`: that is what the user sees as "Claude עובד עכשיו". Update `progress_label` between steps.
- The Claude drawer (left side of the app) shows working jobs with `progress_label`, the queue, and recent `result_note`s. It opens by itself when a job turns `working`, so mark jobs working at once and keep `progress_label` short and current: it is the user's live view of you.
- The app calls Claude by posting to one comment thread with "send to Claude" (`settings/main.wake_thread`). When woken that way: process the queue, then reply once in that thread with a one-line Hebrew summary.

## Data
- `productions/<id>`: title, idea, agenda, presenter, format, length_sec, structure, audience, facts, notes, stage, turn (`you|claude|render|done`), cost_usd, budget_usd, parent_id, rounds{}, note.
- `productions/<id>/segments/<sid>`: index, role (`hook|body|cta`), text, visual_hint, status (`text|voicing|voice_review|approved`), takes[{id,url,asset_id,duration,words,model,voice_id,text_sent,niqqud_text,at}], current_take, flags[{word,token,token_index,action:'niqqud'|'rephrase',state:'requested'|'tried'|'worked'|'failed'|'rephrased'|'replaced',niqqud,replacement,original_text,niqqud_tried}], visual{tool,description,graphics[{template,props,at,dur}],broll[{url,kind,at,dur}],cost_estimate,rules[],selected_gen,selected_url,selected_kind,zoom}.
- `productions/<id>/timeline/current`: {version, data: timeline}. Keep earlier versions as `timeline/v<N>`.
- `productions/<id>/comments/<cid>`: t, x, y, segment_id, version, text, status (`open|sent|resolved`), resolution.
- `generations/<gid>`: kind (`image|video`), purpose (`look|clip|broll`), url, asset_id, prompt, model, provider, parent_id, production_id, segment_id, attempt, cost_usd, tags[], rating (`great|usable|rejected`), reasons, created_at.
- `renders/<rid>`: rendered by the stations in the app; you never render.
- `decisions`: written by the app on every human approve/reject. Read them to learn.
- Libraries: `agendas`, `structures`, `tools`, `presenters`, `rules`, `words_niqqud`, `words_banned`, `assets`, `music`, `library/brand`, `settings/main`.

## Media
Files the page shows must live in the artifact's asset store (the page's CSP blocks other hosts).
Upload: Artifact `publish` with `url` = studio link, `asset: true`, `file_path` = local file → returns `/_blob/<id>`; store that url and the id.
Provider results (HeyGen, Higgsfield) arrive as remote URLs: download them here (curl), then upload. If a provider host is blocked, add that exact host to the environment with the environment tools.
Keep each file under 20 MB (shorten or compress with ffmpeg if needed).

## Jobs
- `import_zameret` (also run it on every wake, after the queue): content ideas people sent from Zameret ("רעיונות מהשיחות" → "לסטודיו").
  1. `python3 -I tools/zameret_import.py fetch <scratch>/zi --defaults <scratch>/zi_defaults.json` (defaults = the first agenda / presenter / structure ids and length_sec 35, read from the studio database). It writes one production document per idea, id `z-<call idea id>`.
  2. Write only the ones that do not exist yet (`ArtifactData get` → `set` without if_version for new ids) in one batch. They land as briefs (stage `brief`, turn `you`) with `source {system:'zameret', quote, topic, format, day, url}`; the brief page shows the customer's words.
  3. `python3 -I tools/zameret_import.py ack <scratch>/zi` → Zameret marks them imported with the studio link. On a problem with one idea: `fail <id> "<reason>"`.
  4. result_note: how many came in and their titles. Nothing new → "אין רעיונות חדשים מצמרת". Never start writing scripts on your own: the user sends each brief.
  Zameret API: `studio.requests.list` {status:'requested'} → requests[{id, title, angle, format, topic, quote, day, note, requested_by, requested_at, app_url}]; `studio.requests.update` {id, studio_status: imported|failed, production_id, studio_url, note}. The key comes from the environment (network secret for zameres.base44.app, header X-Api-Key); never print it. If the call fails for a missing key, mark the job failed and say so in Hebrew.
- `message` (payload.text, production_id = the production open when it was sent, or null): a free-text request or question typed in the Claude drawer. Do what it asks if it is clear and within the studio; answer in `result_note` (Hebrew, short, it is shown in the drawer as your reply). If it needs a decision, ask in `result_note` and leave the work undone.
- `write_script`: write 4–8 segments following the structure beats and the agenda's CTA rule; target ~2.4 words/second of `length_sec`. Each segment: `set` `segments/s<NN>` with index, role, text, visual_hint, status `text`. Check every word against `words_banned`. Production → stage `script`.
- `revise_script` (payload reasons, note): rewrite only what the reasons point at; keep segments the user edited (`edited_by_you`).
- `voice_all`: for every segment run `tools/tts.py` (voice_id and `tts_model` from the presenter; default `eleven_v4`, which is what the team uses — v3 drifts from Amir's real voice), upload the mp3, append a take, set `current_take`, `status: voice_review`, `duration`. Apply `words_niqqud` to `text_sent`.
- `voice_segment`: re-record one segment (reasons / new text). Same as above.
- `niqqud_word` (word, token_index): niqqud that word by context (and any obvious neighbours), re-record, append take with `niqqud_text`; set the flag to `state: tried, niqqud: <word with niqqud>`. Status `voice_review`.
- `rephrase_segment` (word): rewrite the sentence without the word, same meaning and length; flag → `state: rephrased, replacement, original_text, niqqud_tried`; update `text`; re-record. The app moves the word to `words_banned` when the take is approved.
- Motion scenes in the engine (prefer them over still illustrations for explanations; free, exact, Hebrew text, timed to the voice): `dial` {title, labels[3], lock, sub}, `steps` {title, items[], stop, stop_label, at[]}, `compare` {title, a{label,value}, b{label,value}, gap_label}, `checklist` {title, items[], at[]}, `trend` {title, items[{label, dir: up|flat|down}], at[]}, `island` {labels[3], at[3]} (people fill a plot, buildings rise, zoom out to a small island: "more people, more homes, same land"). `field` {from, to, label, sub} (a field through the years: sky cycles, crops sway, a year counter runs from→to; "time works for the land"). `map` {title, at[show, demand, coast, periphery], pins[{name, lon, lat, at, side, dim}], periphery_label} (Israel outline, demand glow on the centre, coastal strip, zoom in toward the centre, pins pop in, periphery greys out). `kinetic` lines auto-fit to 86% of the width, so long lines are safe. `world` (the default for explanations; light sand background, always moving): an isometric plot next to a city — props {title, beats{survey, region_plan, roads, plan, ghost, build, lights, split, stitch, reject} (seconds; negative = already done), cam[{at, z, u, v}], chips[{at, text, accent, red}] (one line at a time, holds until the next), price{at, from, to}, meter{at[a,b,gap], a, b, a_label, b_label, gap_label}, docs[{at, text}] (cards with a check), stamp{at, text, red}}. One world can run through a whole segment with beats every ~2 s. `map` also takes `periphery_red` and pins with `red`. `tag` is an eyebrow: gold text aligned to the title's right edge. `market` {at[supply, demand, price], supply_label, demand_label, price_label, sub, sub_at} (plots vanish, people arrive, a price line climbs with a big tag; sits under the presenter window). `ambient` {} (living dark background for text-led moments). `money` {count} (overlay: banknotes and coins fall from the sky, e.g. on "rich" / "millions"). A main clip can shrink into part of the screen: `clip.frame {at, dur, rect:[x,y,w,h], fy}` (e.g. top third, the message on the other two thirds) — the user asked for this so the AI presenter is not on full screen for long. Prefer a scene that tells the story (things appear and move) over a chart. They fill the screen; the presenter window stays on top. Overlays: `title`, `stat`, `bullets`, `cta`, `tag`, `wordmark`. Use generated pictures only where a real place, people or a mood is needed.
- `storyboard`: per segment choose a tool from `tools` (never more than 6 s of avatar in a row; hook and CTA on the main avatar; real projects from `assets`; numbers → motion `stat`; CTA → motion `cta` with the agenda's button text), description, graphics, cost_estimate, rules applied. Search `generations` (rating great/usable) and `assets` before planning a new generation.
- `revise_storyboard`: apply reasons/note.
- `generate_looks` / `regenerate_look`: presenter location/outfit/angle images. HeyGen `create_look_remix` (identity of the presenter's look) or Higgsfield `generate_image`. Save each as `generations` with purpose `look`, attempt number.
  The process (decided by the user, 2026-11-29): looks are made in Higgsfield with the presenter's Soul character (identity), about 3 images per request (outfit / location / angle), the user approves, and each approved image is uploaded to HeyGen as a new look in the presenter's digital-twin group. HeyGen then animates that look with the approved take.
  Use the presenter's `higgsfield_soul_id` with `generate_image` model `soul_2` (param `soul_id`, quality 2k, ~0.12 credit). Amir: `2632f6bb-e19b-486c-a7cf-1631d56a4e93`. Soul adds stray text easily (fake wall logos, burned-in subtitles, especially with the words "interview" or "talking-head"): say "Photograph… Clean frame: no captions, no subtitles, no lettering, no logos", look at every result, and don't hand the user ones with text. Write `presenter` on each look generation so the Looks stage can offer it to other productions ("מראות מאושרים מהספרייה"). If the presenter has none, do not generate: leave the job `failed` with a note asking the user to create the character in Higgsfield.
  Failed attempt, do not repeat: `gpt_image_2_6` with one reference frame of the twin produced a different man. One reference image is not enough to keep identity.
  One set can serve every production of the same presenter/outfit: write a `generations` doc per production pointing at the same asset.
  A rejection is global: the app rejects every `generations` doc with the same `asset_id`. When you regenerate after a rejection, write the new options to every production that had the rejected image, and reject its copies yourself if any are still unrated.
  File hosts allowed for downloads: `resource2.heygen.ai`, `files2.heygen.ai`, `d8j0ntlcm91z4.cloudfront.net` (Higgsfield results). Higgsfield credit ≈ `settings/main.hf_price_per_credit` USD (estimate).
- `generate_clips` (what worked, 2026-11-29): each approved look image → HeyGen `create_asset_upload` (PUT to S3, `complete_asset_upload`) → `create_photo_avatar` with `avatarGroupId` = presenter `heygen_group_id`; store the look id on the look generation as `heygen_look_id`. Avatar only for the first seconds of a segment: cut the approved take at a word boundary (`visual.avatar_until`), upload that mp3 the same way, `create_video_from_avatar` (9:16, 1080p, `motionExpressiveness: less`), poll `get_video` (~1 min), download from files2.heygen.ai, upload to the studio. Illustrations: Higgsfield `gpt_image_2_6` with the shared isometric style line (navy #222944 / bone #F3EEE3 / gold #E3A33B, empty space for titles, no text); main image of an illustration segment = `purpose: clip`; images inside an avatar segment = `purpose: broll` with `at`/`dur`, also written to `visual.broll`. `assemble.py` ends the main clip at `avatar_until`.
- `generate_clips` / `regenerate_clip`: per segment by tool —
  avatar / zoom / avatar_angle: HeyGen `create_video_from_avatar` with the approved take's audio (`audioUrl` must be public; upload the mp3 to HeyGen with its asset upload, then `audioAssetId`), look from the approved looks; the angle tool uses a second approved look.
  broll_ai / render3d / image_motion: Higgsfield (`generate_video`, Seedance 2.5 default; start image from an approved generation or asset; no text in the frame).
  broll_stock: pick from `assets` by tags.
  Save every result as `generations` (purpose `clip`, segment_id, prompt, model, cost). The user picks.
- `assemble` (payload may carry `reason: presenter_layout`): dump production + segments to a JSON file (add `presenter_name` from the presenter), run `tools/assemble.py`; it honours `production.presenter_layout` (`full` | `hook_full` | `pip`: the presenter in a small video-call window over the segment's first picture), write `timeline/current` (bump version, keep the old one as `timeline/v<N>`), production → stage `timeline`.
- `fix_comments` (comment_ids): resolve each comment surgically: retime/regraphic in the timeline, or re-generate only the segment involved. Set each comment `status: resolved, resolution`. New timeline version.
- `variant` (kind hook|cta, count): write alternative hook/CTA texts, voice them, and save `timeline/<variant-key>` documents (same timeline with those segments swapped). Add them to the render list only when the user asks.
- `convert` (parent_id, agenda): copy approved segments from the parent, rewrite hook and CTA for the new agenda (respect its `cta_rule`, e.g. no "comment a word" in ads), production stage `script` for review.
- `animate_image` (gen_id): Higgsfield image-to-video from that generation; save as a new generation with `parent_id`.

## Deleting productions
- The user can delete a production at any stage (🗑 on the desk row, the production header and the inbox). It is a soft delete: `productions/<id>.deleted_at` is set and its open queue jobs are cancelled. It moves to the "סל מחזור" section on the desk, with restore (`deleted_at: null`) and permanent delete.
- Skip productions with `deleted_at` set: do not work on them, even if an old job points at them.

## Learning (weekly, or when asked)
Read `decisions`; for repeated rejection reasons propose rules in `rules` with `status: "suggested"`, `source: "agent"`, `evidence` (how many decisions, which). Never activate them yourself.
