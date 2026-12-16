import { $, fmtTime, toast } from '../ui.js';
import { fitsVideo } from './skip-segments.js';

export function initSkipDialog({ video, title, read, save }) {
  const dialog = $('#skipDialog'), form = $('#skipForm');
  const intro = $('#skipIntro'), outro = $('#skipOutro');
  const error = $('#skipError');

  function bindTime(button, input, seconds) {
    const label = button.querySelector('span');
    let value;
    button.addEventListener('click', () => {
      input.value = value;
      error.textContent = '';
      input.focus();
    });
    return () => {
      const time = seconds();
      const next = Number.isFinite(time) && time >= 0 ? Math.round(time) : null;
      if (value === next) return;
      value = next;
      label.textContent = value === null ? '--:--' : fmtTime(value);
      button.disabled = value === null || value > Number(input.max);
      button.title = value === null ? '暂时无法获取播放时间' : button.disabled ? '超过 600 秒，请手动填写' : '';
    };
  }
  const updateIntro = bindTime($('#useSkipIntro'), intro, () => video.currentTime);
  const updateOutro = bindTime($('#useSkipOutro'), outro, () => video.duration - video.currentTime);
  function updateTimes() { updateIntro(); updateOutro(); }

  $('#btnSkipSegments').addEventListener('click', () => {
    if (dialog.open) return;
    const values = read();
    intro.value = values.skipIntro;
    outro.value = values.skipOutro;
    const name = $('#skipTitle');
    name.textContent = name.title = title() || '当前影片';
    error.textContent = '';
    updateTimes();
    video.addEventListener('timeupdate', updateTimes);
    video.addEventListener('durationchange', updateTimes);
    dialog.showModal();
    intro.select();
  });
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    video.removeEventListener('timeupdate', updateTimes);
    video.removeEventListener('durationchange', updateTimes);
  });
  // 保留表单的 Enter、Tab 和原生对话框的 Esc，不触发窗口级播放快捷键。
  dialog.addEventListener('keydown', event => event.stopPropagation());
  $('#cancelSkipSegments').addEventListener('click', () => dialog.close());
  form.addEventListener('input', () => { error.textContent = ''; });

  function commit(skipIntro, skipOutro) {
    const values = { skipIntro, skipOutro };
    const duration = video.duration;
    if (Number.isFinite(duration) && duration > 0 && !fitsVideo(values, duration)) {
      error.textContent = '片头和片尾的合计时间应小于视频总时长。';
      return;
    }
    if (!save(values)) {
      error.textContent = '未能保存本片设置，请重试。';
      return;
    }
    dialog.close();
    toast(skipIntro || skipOutro ? '已保存本片的片头片尾设置' : '已清除本片的片头片尾设置', 'ok');
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    commit(intro.valueAsNumber, outro.valueAsNumber);
  });
  $('#resetSkipSegments').addEventListener('click', () => commit(0, 0));
}
