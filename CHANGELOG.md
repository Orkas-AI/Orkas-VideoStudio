# Changelog

## Unreleased

### Highlights

- Generate images and asynchronous videos through your own ImagineArt API key with `image.provider: "imagineart"` and `video.provider: "imagineart"`. ImagineArt is opt-in: `IMAGINE_API_KEY` (falling back to `OVS_IMAGE_API_KEY` / `OVS_VIDEO_API_KEY`) applies only when the provider is explicitly selected. Image generation defaults to `imagineart-2.0` (`imagineart-2.0-edit` with reference images, uploaded as assets first) and video generation to `seedance-2.0` with its `-frames` / `-references` variants; requests are built from the live model catalog so each model only receives the inputs it declares, and accepted tasks keep the usual recoverable receipts.

## 2026.12.24

### Highlights

- Install the CLI, MCP server, and production skills together with `npm install -g @orkas-ai/video-studio`.
- Edit individual shots in your browser, lock the ones you want to keep, and download or send the storyboard back to your conversation.
- Review the current storyboard before production when a new video runs over 60 seconds or has more than 15 shots. Local edits to a finished video keep the existing approval.
- Schedule cutaways on the timeline and keep captions clear of important on-screen content.
- Generate images and videos with your own Orkas or OpenRouter credentials.
- Resume an accepted video job using its task ID without submitting the same request again.

- Generate images and asynchronous videos through your own OpenRouter API key with `image.provider: "openrouter"` and `video.provider: "openrouter"`. OpenRouter is opt-in: `OPENROUTER_API_KEY` (falling back to `OVS_IMAGE_API_KEY` / `OVS_VIDEO_API_KEY`) applies only when the provider is explicitly selected, and every request sends `HTTP-Referer` / `X-Title` attribution. Image generation defaults to `black-forest-labs/flux.2-klein-4b` and supports reference images; video generation defaults to `x-ai/grok-imagine-video-1.5-lite` (1–15s) and polls the regional `polling_url`, downloading signed result URLs without auth and unsigned URLs with Bearer auth.

## 2026.12.10

### Highlights

- Generate word-timed captions from a transcript, highlight key words, and add timed headings to a finished video.
- Make a sample of a long video, then continue from the same editable project to finish the full production.
- Follow the workflow guide for product demos to show the object, the action, and the visible result, and reuse people and locations across scenes.
- Generate images with your own MiniMax API key and choose between H3 Image and H3 Image Highspeed.

### Fixes

- Keep literal arrows in SRT caption text and report missing cue timings before exporting the video.

## 2026.11.27

### Highlights

- Preview the first and last frames of each scene before rendering the full video, to check the picture and caption placement on both sides of every cut.
- Re-voice an existing video while reusing recordings that still fit, with captions aligned to where each line actually plays.
- Check the assets and the previous delivery before the canvas exports a new version, and keep earlier versions available to play and download.
- Read the project overview and installation guide in 17 more languages.

### Fixes

- Improve word-level timestamps for Chinese transcription, so speech before and after a pause can be selected separately.
- Send Seedance video edits made with your own API key as explicit edit requests for the selected model.

## 2026.11.17

### Highlights

- Make and revise videos in a browser canvas that opens automatically from your coding agent.
- Import footage, arrange cards and edit scene text, order and images in the same production.
- Render updated videos with visible progress, while keeping earlier deliveries available to play and download.

### Fixes

- Keep image clips visible in later scenes without disturbing their animation and caption timing.

## 2026.11.15

### Highlights

- Create and revise videos through an editable scene timeline, with local assets, HTML motion graphics and independently editable captions and narration.
- Keep delivered versions intact and reject stale renders after project changes, with checks for duration, audio, captions and source media identity.
- Prepare images, select measured clips and edit footage with precise timing, preserved audio, dynamic reframing and narration-aware mixing.

### Improvements

- Use more speech and video providers with your own credentials, recoverable generation receipts and protection against duplicate paid requests.
- Access matching video tools through the CLI and MCP, with updated skills for scripts, production, product fidelity and reference-led videos.

### Fixes

- Correct scene registration and media playback timing so source footage, animations, audio and burned captions appear in the intended scenes.

## 2026.9.10 — prepared, unreleased

- Adopt independent calendar versions across all packages.
- Sync generation-spec and source-preservation contracts, narration window and
  voiced-span checks, and route-independent finished-video verification.
- Preserve explicitly silent composition scenes, caption intent, scene-relative
  animation timing and actual rendered frame-rate sampling.
- Reuse speech only with matching request and audio receipts; preserve BYO video
  provider additions and the pinned HyperFrames renderer.
- Update routing, canonical composition planning, advisory design review and
  current-user revision guidance for the public CLI/MCP workflow.
- Require a real CLI production before Git commits and PRs: three scenes, animation, audio, burned subtitles, full decoding and delivery checks; retain optional review artifacts.
