'use strict';

// The dialog holds a draft against the displayed revision. Background refresh
// can update the underlying cards but must never rebase an open form.
function studioOpenBoard(card) {
  if (!card?.board) return;
  const dialog = document.getElementById('board-dialog');
  const { board, scenes } = card;
  const revision = studioRevision;
  let saving = false;
  const shots = scenes.map(s => s.design);
  const fields = ['action', 'camera', 'screen', 'line', 'sound', 'feedback', 'frames', 'locked'];
  const button = (label, primary = false) => {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'btn' + (primary ? ' btn-primary' : '');
    el.textContent = label;
    return el;
  };
  const title = document.createElement('h2');
  title.id = 'board-title';
  title.textContent = studioT('board') + ' · ' + card.label;
  const hint = document.createElement('p');
  hint.textContent = (board.approved ? studioT('approved_board') + ' · ' : '') +
    t('video_canvas.scene_count', { n: shots.length }) + ' · ' + board.fps + ' fps · ' + studioT('board_hint');
  const list = document.createElement('div');
  list.className = 'board-list';
  const rows = shots.map((shot, i) => {
    const row = document.createElement('fieldset');
    const legend = document.createElement('legend');
    legend.textContent = String(i + 1).padStart(2, '0') + ' · ' + shot.id + ' · ' +
      t('video_canvas.seconds', { seconds: Number(scenes[i].duration_sec.toFixed(2)) }) +
      (shot.pending ? ' · ' + studioT('pending') : '');
    row.append(legend);
    const src = scenes[i].frame_path || (scenes[i].media_kind === 'image' && scenes[i].media_path);
    if (src) {
      const image = document.createElement('img');
      image.alt = shot.id;
      image.loading = 'lazy';
      image.src = '/media?file=' + encodeURIComponent(src);
      row.append(image);
    }
    const controls = [];
    for (const key of fields) {
      const label = document.createElement('label');
      label.textContent = studioT(key);
      const el = document.createElement(key === 'frames' || key === 'locked' ? 'input' : 'textarea');
      if (key === 'locked') { el.type = 'checkbox'; el.checked = !!shot.locked; }
      else {
        if (key === 'frames') { el.type = 'number'; el.min = 1; el.max = 36000; el.required = true; }
        else { el.maxLength = 1600; el.rows = 2; }
        el.value = shot[key] ?? '';
      }
      el.disabled = studioBusy || (shot.locked && key !== 'locked');
      el.name = key;
      label.append(el);
      row.append(label);
      controls.push(el);
    }
    list.append(row);
    return controls;
  });
  function changes() {
    return shots.flatMap((shot, i) => {
      const edit = { id: shot.id };
      for (const el of rows[i]) {
        if (el.type === 'checkbox') {
          if (el.checked !== !!shot.locked) edit.locked = el.checked;
        } else if (el.value !== String(shot[el.name] ?? '')) {
          edit[el.name] = el.type === 'number' ? el.valueAsNumber : el.value;
        }
      }
      return Object.keys(edit).length > 1 ? [edit] : [];
    });
  }
  const footer = document.createElement('div');
  footer.className = 'dialog-actions';
  const close = button(t('common.close')), download = button(studioT('download_board'));
  const send = button(t('video_canvas.say_to_agent')), save = button(studioT('save_board'), true);
  const confirm = button(studioT('accept_board'), true);
  const feedback = document.createElement('div');
  feedback.setAttribute('role', 'status');
  function update() {
    const dirty = changes().length > 0;
    save.disabled = saving || studioBusy || !dirty;
    send.disabled = download.disabled = saving || dirty;
    confirm.hidden = !board.required;
    confirm.disabled = saving || studioBusy || dirty;
    close.disabled = saving;
  }
  async function commit(approve) {
    if (saving || studioBusy) return;
    if (!approve && rows.flat().some(el => !el.reportValidity())) return;
    saving = true;
    update();
    list.inert = true;
    try {
      const result = approve
        ? await studioInvoke('videoCanvas.confirmBoard', { video: card.id, revision, base: board.revision })
        : await studioInvoke('videoCanvas.edit', { revision, edit: { kind: 'storyboard', video: card.id, changes: changes() } });
      if (!result.ok) {
        feedback.textContent = studioT(result.code === 'changed' ? 'board_stale' : result.code === 'busy' ? 'busy' : 'board_error');
        return;
      }
      dialog.close();
      await window.VideoCanvas.refresh();
      if (approve) uiToast(studioT('approved_board'));
    } catch { feedback.textContent = studioT('board_error'); }
    finally { saving = false; list.inert = false; update(); }
  }
  close.onclick = async () => {
    if (!saving && (!changes().length || await uiConfirm({ message: studioT('discard_board') }))) dialog.close();
  };
  dialog.oncancel = event => { event.preventDefault(); close.click(); };
  send.onclick = () => {
    dialog.close();
    studioPrepareHandoff(studioT('board_request') + card.id + ' · ' + board.revision);
  };
  download.onclick = () => {
    const link = document.createElement('a');
    const data = { video: card.id, title: card.label, revision: board.revision, fps: board.fps, shots };
    link.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    link.download = card.id + '-' + board.revision.slice(0, 12) + '.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };
  save.onclick = () => commit(false);
  confirm.onclick = () => commit(true);
  list.oninput = update;
  footer.append(download, send, close, save, confirm);
  dialog.replaceChildren(title, hint, list, feedback, footer);
  update();
  dialog.showModal();
}
