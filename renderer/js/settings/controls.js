import { $, $$, el, toast } from '../ui.js';
import * as store from '../store.js';
import { barControls, titleControls, controlOptions } from '../player/control-options.js';

export function initControlPreferences() {
  const modes = $$('input[name="barMode"]');
  const delay = $('#barDelay'), paused = $('#keepPaused');
  const osd = $('#showOsd'), osdDelay = $('#osdDelay');
  const playlist = $('#showPlaylist');
  const items = new Map();
  let options = controlOptions(store.getSettings().playerControls);

  function render() {
    for (const radio of modes) radio.checked = radio.value === options.mode;
    delay.value = options.delay;
    paused.checked = options.keepPaused;
    delay.disabled = paused.disabled = options.mode !== 'auto';
    osd.checked = options.osd;
    osdDelay.disabled = !options.osd;
    osdDelay.value = options.osdDelay;
    playlist.checked = options.showPlaylist;
    for (const [id, input] of items) input.checked = !options.hidden.includes(id);
    const progressOff = !items.get('progressWrap').checked;
    items.get('pgBuffer').disabled = items.get('pgTip').disabled = progressOff;
  }

  function save(patch) {
    const next = controlOptions({ ...options, ...patch });
    const saved = store.saveSettings({ playerControls: next });
    if (saved) {
      options = next;
      store.broadcast('player-controls-changed', {});
    }
    render();
    return saved;
  }

  for (const [container, controls] of [['#barItems', barControls], ['#titleItems', titleControls]]) {
    for (const [id, name, key] of controls) {
      const input = el('input', { type: 'checkbox', role: 'switch', id: 'show-' + id, 'aria-label': name });
      items.set(id, input);
      input.onchange = () => save({ hidden: [...items].filter(([, item]) => !item.checked).map(([id]) => id) });
      $(container).append(el('label', {}, name, key && el('kbd', { class: 'muted' }, key), el('span', { class: 'grow' }), input));
    }
  }
  for (const radio of modes) radio.onchange = () => save({ mode: radio.value });
  for (const [input, key] of [[delay, 'delay'], [osdDelay, 'osdDelay']]) {
    input.onchange = () => {
      if (!Number.isFinite(input.valueAsNumber)) return render();
      save({ [key]: input.valueAsNumber });
    };
  }
  paused.onchange = () => save({ keepPaused: paused.checked });
  osd.onchange = () => save({ osd: osd.checked });
  playlist.onchange = () => save({ showPlaylist: playlist.checked });
  $('#resetControls').onclick = () => {
    if (save(controlOptions())) toast('已恢复播放控制默认设置', 'ok');
  };
  render();
}
