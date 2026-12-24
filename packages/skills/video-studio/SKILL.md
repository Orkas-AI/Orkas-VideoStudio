---
name: video-studio
description: Make a whole video from one request: gather material, produce, check and deliver. Read first for a new video or script request.
---

# video-studio

Resolve the requested endpoint before making anything.

## Script or storyboard only

Read the supplied material and [video-craft](../video-craft/SKILL.md), choosing the matching reference: [marketing](../video-craft/references/marketing.md), [ecommerce](../video-craft/references/ecommerce.md), [short film](../video-craft/references/short-film.md), [presenter](../video-craft/references/presenter.md), [music cut](../video-craft/references/music-cut.md), [clips](../stage-decide/references/clips.md), [explainer](../video-craft/references/explainer.md) or [commentary](../video-craft/references/commentary.md). Check exact spoken lines with [script timing](references/script-timing.md), source facts and the brief. Deliver the requested document. Do not generate media or render for a document-only request.

## Finished video

Work through to one finished, postable file. For a new video, save the [editable storyboard](references/direction.md) and run `ovs timeline storyboard --production <folder>` before making media or rendering. For a new cut over 60 seconds or 15 shots, or whenever the user asks to review first (`--user-review`), show the current web storyboard and wait for approval there or in chat. Do not present a plan or preview for approval for shorter cuts within both limits unless requested. An edit to an approved or delivered video, or a local edit using only existing footage, needs no repeat review unless requested. Storyboard acceptance never authorizes spending.

A local change to an existing long cut needs no new sample. A finished video over about 2 minutes is the exception, whether you make it or edit the user's footage: first finish one representative part of 30 to 60 seconds with everything the whole will have (look, captions, music, inserted pictures, pace), ship it, explain what the sample leaves out, why you are showing one part and how to continue, and make the whole once the user agrees. If it must follow a script you write word for word, show that script first instead. A script the user gave is theirs: make it as written, without showing it back. Internal checks and sampled frames still apply.

For a recording, use one continuous stretch and keep the same editorial cuts as the full version. Do not omit speech to squeeze more into the sample.

Before shipping the representative part, retain its editable production: the
manifest and page for a timeline, or the [direct-edit recipe](../stage-edit/SKILL.md#long-video-sample-continuation).
Before asking for approval, review the exported sample for requested effects,
including cutaways timed to the spoken lines, readable captions inside the safe
area, and pace. Use the delivered frames and audio evidence, extracting only
missing frames with `ovs edit extract-frame`. Repair concrete omissions within
existing authority. Once the user agrees, reopen the same production and extend
it to the rest. Preserve the approved look, captions, music, inserted pictures
and pace unless requested otherwise. Check both the approved part and the new
material in the completed file.

Find what can be found before asking. Choose length (15–30 seconds for an ad), shape (9:16 for short social video), look, pacing and the user's language when unspecified. Ask only for user-owned missing facts: at most four questions together, with recommended answers. The words spoken in a recording are not such a fact: caption them from the transcript, which is not inventing them, and name in your reply any you were unsure of. Otherwise proceed and disclose material assumptions.

## Choose the production route

For a long video with multiple timed supporting pictures and synchronized sound
or captions, prefer the editable timeline. Retain the primary footage's speech
and place the supporting clips silently at their intended times. Keep simple
cuts and suitable existing edits on the direct edit route.

- **Direct edit:** Open [stage-edit](../stage-edit/SKILL.md) before choosing a command for captions, cuts, reframing or sound on existing footage. For fixed-picture localization, use its [dubbing procedure](../stage-edit/references/transcript-and-screen-grounded-editing.md). Deliver the edited file directly.
- **Page render:** Use the timeline for designed text, price cards and motion. A direct edit may supply clips for a page, and a rendered title card may be joined to a direct edit.

Read [audio](references/audio.md) before choosing sound on either route.

## Material

Choose a short production folder, such as `lamp-ad`. Import attachments first with `ovs timeline import --production lamp-ad --inputs '<JSON array of paths>'`; use its local copies and asset ids. Keep `assets.json`, sourced facts in `product.json`, and `media/` there. The page route also uses `videos/main/{manifest.json,index.html}`. For reference-led work load [design-system-importer](../design-system-importer/SKILL.md). Use the host browser to capture real product pages; never fabricate UI or claims.

When the request works on the user's own footage, such as a video they say they uploaded to cut, adapt or subtitle, and no video came with it, ask for it before doing anything else: say in one sentence that the footage did not arrive and ask them to add it again. Do not write the script, record narration or test the edit on stand-in footage while you wait.

For recurring people or places in generated shots, record one visual look line
per subject in `cast.md` before pricing, reusing saved lines. Include missing key
images with the shots in the same approval and make them from their look lines.
Use each visible subject's look line verbatim in the shot prompt and pass the
matching key images through the selected model's supported media arguments, such
as `--image-urls` on the CLI or `reference_image_urls` in MCP. Use approved,
provider-readable URLs. Follow [short-film guidance](../video-craft/references/short-film.md)
for deliberate appearance changes or shots animated from a first frame.

For every product shot, decide whether existing material actually shows the required action. Reuse suitable footage. Missing product action may need 1–2 generated shots under [generation authority](references/generation.md). A zoom on a still does not replace required motion. Use [product fidelity](references/product-fidelity.md) and [image preparation](references/image-preparation.md) for stills.

After declined, unavailable or exhausted generation, continue only if existing material satisfies the shots or the user accepts a specific alternative. Otherwise explain the missing action, retained work and alternatives before making a substitute. Keep declined spending authority revoked for that request.

## Make

Use [stage-decide](../stage-decide/SKILL.md) for selecting what to keep. For the page route read [timeline and page](references/timeline.md), with [frontend-design](../frontend-design/SKILL.md) for the look. Put editable words in `data-slot` elements and keep scene motion independent.

An ad needs sound unless the user chose silence; use available licensed music or authorized narration. Caption text alone is not recorded speech. Never synthesize music from test tones.

## Check and deliver

These checks read a page timeline; a video made only with `ovs edit` or ffmpeg skips them and goes straight to delivery. Run `ovs timeline check` and `ovs timeline snapshot` for the current production. Inspect the complete returned frame set against the brief and the relevant craft review; a contact sheet is an index. Fix confirmed problems in a batch before `ovs timeline render`. Missing or stale visual evidence remains unknown. HyperFrames owns capture and rendering; do not introduce another renderer or imperative media playback.

Ship the exact path that `ovs timeline render` or `ovs edit` returned (when resuming, the verified path of the existing file): `ovs timeline ship --production lamp-ad --video-id main --input lamp-ad/render/main.mp4` for a timeline. For a standalone edited file omit `--video-id` and supply `--expect` with `aspect` and `audio`. Inspect frames from the actual final MP4 with `ovs edit extract-frame`, including opening, every scene, joins and ending. Technical success does not certify visual quality. Ship keeps immutable versions and rejects stale timeline renders.

Pass the user's requested length if known for either path, as `durationSec` in `--expect`; a difference is a warning, not a blocker. Use the brief and revisions to decide whether to keep or recut an off-target version. If you keep it, explain the length choice.

Review the delivered file against the request. Repair concrete unmet requirements or actionable defects within available authority, verify the changed output and ship again. Advisory findings alone do not require rework. End a turn only on a delivered video that meets the request, a question this skill tells you to ask, or a blocker: missing user input or authority, or a runtime blocker. For a blocker, report incomplete work: the specific unmet requirement, the blocker, retained files and what enables continuation. Do not present a broken output as finished or convert findings into an unsolicited enhancement list. An error from your own call is not a blocker: a path that does not exist, JSON that does not parse, an unknown command or option, or a page-timeline command on a video made only with ffmpeg. Read the message, correct the call and carry on. Neither is work still to do, such as captions, cutting more footage, fitting or voicing the narration, or writing the timeline: take it now. A reply that the video is not finished, or that you will do it next, stops without doing it.

Lead the final reply in the user's language with the video link. Briefly state consequential choices, assumptions, findings that affect use or require a decision, and known provider costs. Routine checks stay with the tool results unless requested. Name only changes the final frames show; a change you cannot see there did not reach the video. Keep command names and internal codes out of ordinary delivery prose.

## Revise

Change only what was asked at the cheapest level: edit words/cuts/order/music/captions locally; re-voice only a changed spoken line; regenerate only a wrong shot under existing spending authority. Changing caption text does not change spoken audio. Preserve prior delivered versions. Give parallel ratio/language/test variants distinct video ids sharing assets. Reuse current evidence for unchanged bytes, and never repeat an unknown paid request automatically.
