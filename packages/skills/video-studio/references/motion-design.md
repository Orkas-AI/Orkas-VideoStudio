# Motion design

Keep `SPEC.md` in the production. Record the canvas, safe area, focal layers,
type sizes, contrast, composition and camera scale. For each phrase list the
time, target, change, duration and easing. Hold the result long enough to read.
Keep positioning transforms on the parent when animating the child.

For interface demonstrations, measure the window and reading size. Show a
real initial state, focus the actual control, move the pointer to it, show the
press and then reveal the resulting state. Keep the pointer on that target
during camera movement. Check the picture at the action and after it settles.

Use depth when it explains an object or space. Keep labels as page text.
For the offline Three.js r181 kit, place this before the module script:

```html
<script type="importmap">
{"imports":{"three":"./assets/vendor/three/three.module.min.js","three/addons/":"./assets/vendor/three/addons/"}}
</script>
```

Size the WebGL canvas to the output with pixel ratio 1. Load local models,
lights and textures before capture. Draw the initial pose, then drive pose and
rendering from the scene's paused timeline. Derive each pose from its absolute
progress so seeking back gives the same frame. Avoid wall-clock loops. Inspect
the initial pose, movement, joins and final frame in HyperFrames.
