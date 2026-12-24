# Direct a new cut

Save `videos/main/manifest.json` using the [timeline](timeline.md). Give every
shot a stable ID, duration, a visible action and a reason to cut. For example:

```json
{"id":"turn","duration":3,"design":{"need":"motion","action":"Hand turns the dial","camera":"Close side view","start":"Dial at zero","end":"Light on","sound":"Switch click","pending":true}}
```

Describe the first and last frame, subject continuity and what carries across
a cut. Keep actual on-screen words in `text`. Put spoken narration in
`narration.text`, or character dialogue in `design.dialogue_line` with
`dialogue:true`. A sound note does not mix audio. Inspect source frames before
choosing crops. Preserve locked shots and their timing. For an animated
presenter request a moving take. Never quietly substitute a still.

1. Run `ovs timeline storyboard --production <folder> --video-id main`
   (MCP `timeline_storyboard`). Add `--user-review` when the user asked to
   see the cut first. Show the browser storyboard, or the returned shots if
   headless. The user can edit and download the board in the browser. Sending
   a request back to the original conversation requires an explicit Send.
2. If `board.required` is true, stop before generation or production. A request
   made before the board was displayed cannot approve it. After browser
   confirmation, read status again. For explicit acceptance in chat only,
   rerun the command with `--confirm <displayed-revision>`. If the revision
   changed, show the current one. Reload saved edits before acting. A prior
   approval or delivery covers local edits unless review was requested again.
3. Check actual provider, scope, count and cost separately before any paid
   work. Respect refusals and spending limits. Ask before replacing a required
   shot with a cheaper alternative. A failed order is not permission to retry.
4. Register selected takes, bind the clips, set `audio: "keep"` for wanted
   original sound and clear `design.pending` only when fulfilled. Apply the
   direction to the page, check the timeline and inspect the actual export.
   Pending shots block export. Long-video sample review remains separate.
