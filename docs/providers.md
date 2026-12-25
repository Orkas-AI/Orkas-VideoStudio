# Provider details

Settings for the MuAPI, OpenRouter and ImagineArt providers. For the full provider list, the config file
and environment variables, see [BYO generation providers](../README.md#byo-generation-providers).

## MuAPI (video)

**[MuAPI](https://muapi.ai)** must be selected explicitly with `video.provider: "muapi"`. When
it is selected, `MUAPI_API_KEY` takes precedence over `OVS_VIDEO_API_KEY`; the key never
selects MuAPI by itself. `video.model` / `OVS_VIDEO_MODEL` supports the validated Kling v2.1
endpoints `kling-v2.1-master-t2v`, `kling-v2.1-master-i2v`, `kling-v2.1-standard-i2v` and
`kling-v2.1-pro-i2v`. Other slugs are rejected rather than sent with a mismatched body.
Text-to-video defaults to `kling-v2.1-master-t2v`, and a first-frame `image_url` defaults to
`kling-v2.1-master-i2v`. Duration is 5 or 10 seconds and ratio is `16:9`, `9:16` or `1:1`.
Provider-neutral `resolution`, `generate_audio` and `quality` inputs stay compatible with
signed plans: Kling ignores resolution and audio, and quality is validated but not sent. Edit
and additional-reference controls are rejected until a matching MuAPI schema is supported. The
default base URL includes `/api/v1`, and a custom one must include it too. See the
[MuAPI API reference](https://muapi.ai/docs/api-reference) for the submit-and-poll contract and
model-specific parameters.

## OpenRouter (image and video)

**[OpenRouter](https://openrouter.ai)** must be selected explicitly with
`image.provider: "openrouter"` and/or `video.provider: "openrouter"`. When selected,
`OPENROUTER_API_KEY` takes precedence over `OVS_IMAGE_API_KEY` / `OVS_VIDEO_API_KEY`; the key
never selects OpenRouter by itself. Images go to `POST {base}/images` (default model
`black-forest-labs/flux.2-klein-4b`, with `input_references` for local data-URI and remote
reference images) and video to `POST {base}/videos` (default model
`x-ai/grok-imagine-video-1.5-lite`, duration 1–15s, `frame_images`, `input_references`,
`generate_audio`, `seed`). Video creation returns a regional `polling_url` (falling back to
`{base}/videos/{id}`); signed result URLs download without auth and `unsigned_urls` download
with Bearer auth. Every request sends `HTTP-Referer` / `X-Title` attribution so OpenRouter can
report usage back to this project. The default base URL is `https://openrouter.ai/api/v1`.

## ImagineArt (image and video)

**[ImagineArt](https://platform.imagine.art)** must be selected explicitly with
`image.provider: "imagineart"` and/or `video.provider: "imagineart"`. When selected,
`IMAGINE_API_KEY` takes precedence over `OVS_IMAGE_API_KEY` / `OVS_VIDEO_API_KEY`; the
key never selects ImagineArt by itself. Generation is asynchronous: images go to
`POST {base}/image/generate` (default model `imagineart-2.0`, or `imagineart-2.0-edit`
with reference images) and video to `POST {base}/video/generate` (default
`seedance-2.0`, with its `-frames` / `-references` variants picked when you pass frames
or references), then poll `GET {base}/generations/{id}/status`. Requests are built from
the live `GET {base}/models` catalog, so each model only receives the inputs it
declares. Local reference images are uploaded as ImagineArt assets first, because its
URL inputs must be public https. The base URL is `https://api.imagine.art/v1`.

Provider model catalogs describe each provider's API contract. They don't guarantee live
availability or pricing.
