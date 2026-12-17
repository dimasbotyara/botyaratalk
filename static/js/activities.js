/**
 * Активности в голосовом канале: «Смотрим YouTube вместе» и общая доска.
 *
 * YouTube Together:
 *  - участник создаёт лобби и вставляет ссылку; сервер скачивает видео через
 *    yt-dlp (720p mp4), остальные видят статус скачивания;
 *  - управление (play / ±5 сек / полоса / стоп) — только у того, кто добавил
 *    видео (хост); позиция хоста считается эталонной, остальные дотягиваются;
 *  - после остановки просмотра сервер через TTL удалит файл сам.
 *
 * Доска:
 *  - рисование кистью и ластиком, вставка текста, цвет, размер, отмена;
 *  - операции живут на сервере, новые участники получают полный снимок.
 *
 * Из активностей можно выйти кнопкой «Выйти» — звонок при этом не прерывается.
 */

import { $, CONFIG, bus, el, fetchJSON, icon, toast } from './utils.js';
import { t } from './i18n.js';
import { emit, on, request } from './socket.js';
import { isInVoice, getVoiceRoom } from './voice.js';

const state = {
  features: { activities: true, youtube: true, board: true },
  rooms: new Map(), // slug -> { youtube: snapshot | null, board: snapshot | null }
  active: null,     // открытая активность: 'youtube' | 'board' | null
  timer: 0,         // интервал синхронизации плеера
  board: null,      // контекст открытой доски
  yt: null,         // контекст открытого плеера
};

const els = {};

// Черновик ссылки в форме хоста: переживает перерисовки activity_state,
// иначе ввод стирается, когда кто-то заходит/выходит из лобби.
let urlDraft = null;

// ---------------------------------------------------------------- утилиты
function currentRoom() {
  return getVoiceRoom();
}

function roomActivities(slug = currentRoom()) {
  if (!slug) return {};
  return state.rooms.get(slug) || {};
}

/** Пара «мм:сс». */
function formatTime(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

function isMyActivity(activity, userId = CONFIG.userId) {
  return Boolean(activity) && Number(activity.host_id) === Number(userId);
}

// ----------------------------------------------------------------------- init
export function initActivities() {
  els.section = $('#voice-activities');
  els.root = $('#activity-root');
  els.exit = $('#activity-exit');
  els.panel = $('#voice-panel');
  if (!els.section) return;

  els.exit?.addEventListener('click', () => leaveActivity());
  on('activity_state', handleActivityState);
  on('youtube_position', handleYoutubePosition);
  on('board_op', handleBoardOp);
  on('board_undo', handleBoardUndo);
  on('server_config', (payload) => {
    if (payload?.features) state.features = { ...state.features, ...payload.features };
    render();
  });
  bus.on('voice:joined', () => {
    render();
  });
  bus.on('voice:left', () => {
    state.rooms.clear();
    teardownActive();
    render();
  });
  bus.on('room:voice-select', () => render());

  fetchJSON(CONFIG.urls.config).then((result) => {
    if (result.ok && result.features) state.features = { ...state.features, ...result.features };
    render();
  });

  render();
  exposeDebugApi();
}

/** Отладочный снапшот активностей (для E2E и поддержки). */
function exposeDebugApi() {
  window.botyaratalk = window.botyaratalk || {};
  window.botyaratalk.activities = {
    state,
    features: () => ({ ...state.features }),
  };
}

// ----------------------------------------------------------- socket events
function handleActivityState(payload) {
  if (!payload?.room) return;
  const activities = payload.activities || {};
  // Часы сервера и клиента могут разойтись — метку времени плеера пересчитываем
  // на свои часы в момент получения, иначе зритель «улетает» вперёд/назад.
  const yt = activities.youtube;
  if (yt && typeof yt.ts === 'number') yt.ts = Date.now() / 1000;
  state.rooms.set(payload.room, activities);
  if (payload.room === currentRoom()) render();
}

function handleYoutubePosition(payload) {
  if (payload.room !== currentRoom() || state.active !== 'youtube') return;
  const activities = roomActivities();
  const activity = activities.youtube;
  if (!activity || payload.activity_id !== activity.id) return;
  activity.position = payload.position;
  // Свои часы вместо серверных: отсчёт идёт от момента получения тика.
  activity.ts = Date.now() / 1000;
  syncViewerVideo(activity, false);
}

function handleBoardOp(payload) {
  if (payload.room !== currentRoom() || state.active !== 'board') return;
  const context = state.board;
  if (!context || payload.activity_id !== context.activityId) return;
  context.ops.push(payload.op);
  drawOp(context.ctx, payload.op);
}

function handleBoardUndo(payload) {
  if (payload.room !== currentRoom() || state.active !== 'board') return;
  const context = state.board;
  if (!context || !payload.op_id) return;
  context.ops = context.ops.filter((op) => op.op_id !== payload.op_id);
  redrawBoard(context);
}

// ------------------------------------------------------------------ render
function teardownActive() {
  if (state.timer) clearInterval(state.timer);
  state.timer = 0;
  state.active = null;
  state.board = null;
  state.yt = null;
  if (els.root) els.root.innerHTML = '';
  els.panel?.setAttribute('data-activity-open', 'false');
}

function render() {
  if (!els.section) return;

  const joined = isInVoice();
  const available = joined && state.features.activities;
  els.section.hidden = !available;
  if (!available) {
    if (state.active) teardownActive();
    return;
  }

  const activities = roomActivities();
  if (state.active === 'youtube' && !activities.youtube) teardownActive();
  if (state.active === 'board' && !activities.board) teardownActive();

  if (state.active === 'youtube' && activities.youtube) {
    renderYoutube(activities.youtube);
  } else if (state.active === 'board' && activities.board) {
    renderBoard(activities.board);
  } else {
    if (state.active) teardownActive();
    renderLobby(activities);
  }
}

/** Список лобби: что открыто в канале и кнопки «создать/зайти». */
function renderLobby(activities) {
  els.panel.setAttribute('data-activity-open', 'false');
  els.root.innerHTML = '';
  els.exit.hidden = true;

  const types = [
    { type: 'youtube', enabled: state.features.youtube, icon: 'youtube', key: 'activity.youtube' },
    { type: 'board', enabled: state.features.board, icon: 'board', key: 'activity.board' },
  ];

  types.forEach(({ type, enabled, icon: iconName, key }) => {
    if (!enabled) return;
    const activity = activities[type] || null;
    const row = el('div', { class: 'activity-lobby__row' });
    row.append(el('span', { class: 'activity-lobby__icon' }, icon(iconName)));
    const text = el('div', { class: 'activity-lobby__text' });
    text.append(el('span', { class: 'activity-lobby__name' }, t(key)));
    if (activity) {
      const names = activity.participants.map((p) => p.username).join(', ');
      text.append(el('span', { class: 'activity-lobby__hint' }, t('activity.lobby_open', {
        count: activity.participants.length,
      })));
      text.title = names;
    }
    row.append(text);

    const button = el('button', { type: 'button', class: 'btn btn--primary btn--sm' });
    button.append(el('span', {}, t(activity ? 'activity.join_lobby' : 'activity.create_lobby')));
    button.addEventListener('click', () => joinActivity(type));
    row.append(button);
    els.root.append(row);
  });

  if (!els.root.childElementCount) {
    els.root.append(el('div', { class: 'activity-lobby__empty' }, t('activity.all_disabled')));
  }
}

async function joinActivity(type) {
  const slug = currentRoom();
  if (!slug || !isInVoice()) {
    toast(t('voice.join'), { variant: 'danger' });
    return;
  }
  const response = await request('activity_join', { room: slug, type });
  if (!response?.ok) {
    toast(t(`activity.err_${response?.error || 'failed'}`), { variant: 'danger' });
    return;
  }
  teardownActive();
  state.active = type;
  // Доска: в ответе приходит полный снимок с операциями — сохраним для отрисовки
  if (type === 'board' && response.activity?.ops) {
    state.board = {
      activityId: response.activity.id,
      ops: response.activity.ops,
      ctx: null, // появится после монтирования канвы
      pending: null,
      tool: 'brush',
      color: '#f38ba8',
      size: 4,
    };
  }
  render();
}

async function leaveActivity() {
  const slug = currentRoom();
  const type = state.active;
  teardownActive();
  if (slug && type) {
    await request('activity_leave', { room: slug, type });
  }
  render();
}

// =========================================================================
//  YouTube Together
// =========================================================================
function renderYoutube(activity) {
  els.panel.setAttribute('data-activity-open', 'true');
  els.exit.hidden = false;
  const host = isMyActivity(activity);

  // Уже смонтированный плеер не пересоздаём на каждое activity_state:
  // иначе каждое нажатие play/pause/seek (и каждый вход участника) перезагружает
  // <video> с сети, а старый таймер синхронизации никуда не девается.
  const mounted = state.yt && state.yt.activityId === activity.id && state.yt.video;
  if (mounted && state.yt.host === host && activity.status === 'ready' && activity.media_url) {
    if (!host) syncViewerVideo(activity, false);
    return;
  }

  // Пересоздание плеера: гасим прошлый таймер и само видео — отсоединённый
  // <video> продолжает звучать, а интервал накапливаются.
  if (state.timer) {
    clearInterval(state.timer);
    state.timer = 0;
  }
  if (state.yt?.video) {
    try { state.yt.video.pause(); } catch { /* элемент уже отсоединён */ }
  }
  state.yt = { activityId: activity.id, host, video: null };
  els.root.innerHTML = '';

  const wrap = el('div', { class: 'activity-youtube' });

  // --- шапка: название/статус ------------------------------------------
  const statusLine = el('div', { class: 'activity-youtube__status' });
  wrap.append(statusLine);

  // --- зона плеера ------------------------------------------------------
  const shell = el('div', { class: 'activity-youtube__player' });
  wrap.append(shell);

  // --- панель управления ------------------------------------------------
  const controls = el('div', { class: 'activity-youtube__controls' });
  wrap.append(controls);

  els.root.append(wrap);

  if (activity.status === 'ready' && activity.media_url) {
    mountPlayer(shell, controls, activity);
  } else if (activity.status === 'downloading') {
    paintStatus(statusLine, shell, {
      icon: 'download',
      text: t('activity.yt_downloading', { progress: Math.round(activity.progress || 0) }),
      hint: activity.url || '',
      progress: activity.progress || 0,
    });
  } else if (activity.status === 'error') {
    paintStatus(statusLine, shell, {
      icon: 'warning',
      text: t(`activity.err_${activity.error || 'download_failed'}`),
      hint: activity.error === 'no_yt_dlp' ? t('activity.yt_no_tool') : (activity.url || ''),
    });
  } else if (activity.status === 'expired') {
    paintStatus(statusLine, shell, {
      icon: 'trash',
      text: t('activity.yt_expired'),
      hint: '',
    });
  } else {
    paintStatus(statusLine, shell, {
      icon: 'youtube',
      text: t('activity.yt_waiting_url'),
      hint: host ? '' : t('activity.yt_waiting_host', { host: activity.host_username }),
    });
  }

  // Форма ссылки — только у хоста (и пока не играет готовое видео у хоста)
  if (host) {
    wrap.append(buildUrlForm(activity));
  }
}

function paintStatus(statusLine, shell, { icon: iconName, text, hint, progress = null }) {
  statusLine.innerHTML = '';
  shell.innerHTML = '';

  const badge = el('div', { class: 'activity-youtube__badge' });
  badge.append(icon(iconName), el('span', {}, text));
  statusLine.append(badge);
  if (hint) statusLine.append(el('span', { class: 'activity-youtube__hint' }, hint));

  const box = el('div', { class: 'activity-youtube__placeholder' });
  box.append(icon(iconName, 'activity-youtube__placeholder-icon'));
  if (progress !== null) {
    const bar = el('div', { class: 'activity-youtube__progress' });
    const fill = el('div', { class: 'activity-youtube__progress-fill' });
    fill.style.width = `${Math.min(100, Math.max(0, progress))}%`;
    bar.append(fill);
    box.append(bar);
  }
  shell.append(box);
}

function buildUrlForm(activity) {
  const form = el('form', { class: 'activity-youtube__form' });
  const input = el('input', {
    class: 'input',
    type: 'url',
    placeholder: t('activity.yt_url_placeholder'),
    'aria-label': t('activity.yt_url_label'),
  });
  // Черновик важнее снимка: пока пользователь правит ссылку, перерисовки
  // activity_state (вход участника, прогресс) не должны стирать ввод.
  const saved = urlDraft ?? ((activity.url && activity.status !== 'ready') ? activity.url : '');
  input.value = saved;
  input.addEventListener('input', () => { urlDraft = input.value; });
  const submit = el('button', { type: 'submit', class: 'btn btn--primary btn--sm' }, t('activity.yt_add'));
  form.append(input, submit);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const url = input.value.trim();
    if (!url) return;
    submit.disabled = true;
    const response = await request('youtube_set_url', { room: currentRoom(), url });
    submit.disabled = false;
    if (!response?.ok) {
      toast(t(`activity.err_${response?.error || 'bad_url'}`), { variant: 'danger' });
    } else {
      urlDraft = null;
    }
  });
  return form;
}

/** Плеер: <video> + панель. Управление — у хоста, у остальных синхронизация. */
function mountPlayer(shell, controls, activity) {
  const video = el('video', {
    class: 'activity-youtube__video',
    src: activity.media_url,
    playsinline: '',
  });
  video.controls = false;
  video.preload = 'auto';
  shell.append(video);
  state.yt.video = video;

  const host = state.yt.host;
  const playBtn = el('button', { type: 'button', class: 'ctrl-btn', disabled: host ? null : '' });
  playBtn.append(icon('play'));
  const backBtn = el('button', { type: 'button', class: 'ctrl-btn', disabled: host ? null : '' });
  backBtn.append(icon('skip-back'));
  const fwdBtn = el('button', { type: 'button', class: 'ctrl-btn', disabled: host ? null : '' });
  fwdBtn.append(icon('skip-forward'));
  const stopBtn = el('button', {
    type: 'button',
    class: 'ctrl-btn ctrl-btn--danger',
    disabled: host ? null : '',
    title: t('activity.yt_stop'),
    'aria-label': t('activity.yt_stop'),
  });
  stopBtn.append(icon('hangup'));

  const seek = el('input', {
    class: 'activity-youtube__seek',
    type: 'range',
    min: '0',
    max: String(Math.max(1, Math.round(activity.duration || 0))),
    step: '1',
    value: '0',
    disabled: host ? null : '',
    'aria-label': t('activity.yt_seek'),
  });
  const timeLabel = el('span', { class: 'activity-youtube__time' }, '0:00 / 0:00');
  const hostLabel = el('span', { class: 'activity-youtube__host' },
    host ? t('activity.yt_you_host') : t('activity.yt_host_is', { host: activity.host_username }));

  controls.append(backBtn, playBtn, fwdBtn, seek, timeLabel, stopBtn, hostLabel);

  const duration = () => Number(video.duration) || Number(activity.duration) || 0;

  const paintTime = () => {
    timeLabel.textContent = `${formatTime(video.currentTime)} / ${formatTime(duration())}`;
  };
  const paintPlaying = () => {
    playBtn.innerHTML = '';
    playBtn.append(icon(video.paused ? 'play' : 'pause'));
  };

  // --- действия хоста ---------------------------------------------------
  let seeking = false;
  const sendControl = (action) => {
    emit('youtube_control', { room: currentRoom(), action, position: video.currentTime });
  };

  playBtn.addEventListener('click', () => {
    if (!host) return;
    sendControl(video.paused ? 'play' : 'pause');
    if (video.paused) video.play().catch(() => {});
    else video.pause();
    paintPlaying();
  });
  backBtn.addEventListener('click', () => {
    if (!host) return;
    video.currentTime = Math.max(0, video.currentTime - 5);
    sendControl('seek');
  });
  fwdBtn.addEventListener('click', () => {
    if (!host) return;
    video.currentTime = Math.min(duration(), video.currentTime + 5);
    sendControl('seek');
  });
  stopBtn.addEventListener('click', () => {
    if (!host) return;
    sendControl('stop');
    video.pause();
    paintPlaying();
  });
  seek.addEventListener('input', () => {
    seeking = true;
    timeLabel.textContent = `${formatTime(Number(seek.value))} / ${formatTime(duration())}`;
  });
  seek.addEventListener('change', () => {
    seeking = false;
    if (!host) return;
    video.currentTime = Number(seek.value);
    sendControl('seek');
  });
  video.addEventListener('timeupdate', () => {
    paintTime();
    if (!seeking) seek.value = String(Math.floor(video.currentTime));
  });
  video.addEventListener('loadedmetadata', () => {
    paintTime();
    // Длительность из метаданных надёжнее снимка (ffprobe на сервере может
    // отсутствовать) — иначе ползунок перемотки остаётся с max=1 секунда.
    const total = Number(video.duration);
    if (Number.isFinite(total) && total > 0) {
      seek.max = String(Math.max(1, Math.round(total)));
    }
  });
  video.addEventListener('play', paintPlaying);
  video.addEventListener('pause', paintPlaying);

  // Хост раз в 2 секунды сообщает позицию — остальные дотягиваются
  if (host) {
    if (state.timer) clearInterval(state.timer);
    state.timer = setInterval(() => {
      if (!video.paused && isInVoice()) {
        emit('youtube_tick', { room: currentRoom(), position: video.currentTime });
      }
    }, 2000);
    // Хост стартует по снимку (например, после перезагрузки страницы)
    if (activity.playing) {
      video.currentTime = Number(activity.position) || 0;
      video.play().catch(() => {});
    } else {
      video.currentTime = Number(activity.position) || 0;
    }
  } else {
    syncViewerVideo(activity, true);
  }
  paintPlaying();
  paintTime();
}

/**
 * Зритель: держим свою позицию близко к позиции хоста.
 * Стартовое выравнивание — резкое (jump), дальше — только при дрейфе > 1.5 c.
 */
function syncViewerVideo(activity, jump = false) {
  const context = state.yt;
  if (!context?.video) return;
  const video = context.video;
  const target = Number(activity.position) + (activity.playing ? Math.max(0, Date.now() / 1000 - Number(activity.ts)) : 0);
  const duration = Number(video.duration) || 0;
  const clamped = duration ? Math.min(target, duration) : target;

  if (jump || Math.abs(video.currentTime - clamped) > 1.5) {
    video.currentTime = clamped;
  }
  if (activity.playing && video.paused) video.play().catch(() => {});
  if (!activity.playing && !video.paused) video.pause();
}

// =========================================================================
//  Общая доска
// =========================================================================
const BOARD_W = 1600;
const BOARD_H = 1000;
const COLORS = ['#f38ba8', '#fab387', '#f9e2af', '#a6e3a1', '#89dceb', '#89b4fa', '#cba6f7', '#ffffff', '#11111b'];

function renderBoard(activity) {
  els.panel.setAttribute('data-activity-open', 'true');
  els.exit.hidden = false;

  const previous = state.board && state.board.activityId === activity.id ? state.board : null;
  const context = previous || {
    activityId: activity.id,
    ops: activity.ops || [],
    tool: 'brush',
    color: COLORS[0],
    size: 4,
    drawing: null,
  };
  state.board = context;
  els.root.innerHTML = '';

  const wrap = el('div', { class: 'activity-board' });

  // --- панель инструментов ---------------------------------------------
  const toolbar = el('div', { class: 'activity-board__toolbar' });

  const tools = el('div', { class: 'activity-board__tools' });
  const toolButtons = {
    brush: { icon: 'brush', title: 'activity.tool_brush' },
    eraser: { icon: 'eraser', title: 'activity.tool_eraser' },
    text: { icon: 'type', title: 'activity.tool_text' },
  };
  context.toolButtons = {};
  Object.entries(toolButtons).forEach(([name, meta]) => {
    const btn = el('button', {
      type: 'button',
      class: 'ctrl-btn ctrl-btn--sm activity-board__tool',
      title: t(meta.title),
      'aria-label': t(meta.title),
      'aria-pressed': String(context.tool === name),
    });
    btn.append(icon(meta.icon));
    btn.addEventListener('click', () => {
      context.tool = name;
      Object.entries(context.toolButtons).forEach(([key, node]) => {
        node.setAttribute('aria-pressed', String(key === name));
      });
    });
    context.toolButtons[name] = btn;
    tools.append(btn);
  });
  toolbar.append(tools);

  // Цвет: пресеты + свой
  const palette = el('div', { class: 'activity-board__palette' });
  context.swatches = [];
  COLORS.forEach((color) => {
    const swatch = el('button', {
      type: 'button',
      class: 'activity-board__swatch',
      title: color,
      'aria-label': color,
      style: { background: color },
    });
    swatch.addEventListener('click', () => setColor(color));
    palette.append(swatch);
    context.swatches.push({ color, node: swatch });
  });
  const custom = el('input', { type: 'color', class: 'activity-board__custom', title: t('activity.color_custom') });
  custom.value = context.color;
  custom.addEventListener('input', () => setColor(custom.value));
  palette.append(custom);
  toolbar.append(palette);

  // Размер кисти
  const sizeWrap = el('label', { class: 'activity-board__size' });
  const sizeValue = el('span', {}, String(context.size));
  const sizeRange = el('input', { type: 'range', min: '1', max: '32', step: '1', value: String(context.size) });
  sizeRange.addEventListener('input', () => {
    context.size = Number(sizeRange.value);
    sizeValue.textContent = String(context.size);
  });
  sizeWrap.append(icon('brush'), sizeRange, sizeValue);
  toolbar.append(sizeWrap);

  // Действия: отмена + очистить
  const actions = el('div', { class: 'activity-board__actions' });
  const undoBtn = el('button', {
    type: 'button', class: 'ctrl-btn ctrl-btn--sm',
    title: t('activity.undo'), 'aria-label': t('activity.undo'),
  });
  undoBtn.append(icon('undo'));
  undoBtn.addEventListener('click', async () => {
    const response = await request('board_undo', { room: currentRoom() });
    if (!response?.ok) {
      if (response?.error && response.error !== 'not_connected' && response.error !== 'timeout') {
        toast(t(`activity.err_${response.error}`), { variant: 'danger' });
      }
      return;
    }
    if (!response.op_id) return; // отменять нечего
    const before = context.ops.length;
    context.ops = context.ops.filter((op) => op.op_id !== response.op_id);
    if (context.ops.length === before) {
      // Операция ушла под временным id (ack не успел) — откатываем свою последнюю.
      for (let i = context.ops.length - 1; i >= 0; i -= 1) {
        if (Number(context.ops[i].user_id) === Number(CONFIG.userId)) {
          context.ops.splice(i, 1);
          break;
        }
      }
    }
    redrawBoard(context);
  });
  actions.append(undoBtn);

  const host = isMyActivity(activity);
  if (host) {
    const clearBtn = el('button', {
      type: 'button', class: 'ctrl-btn ctrl-btn--sm ctrl-btn--danger',
      title: t('activity.clear'), 'aria-label': t('activity.clear'),
    });
    clearBtn.append(icon('trash'));
    clearBtn.addEventListener('click', () => {
      sendBoardOp({ type: 'clear' });
    });
    actions.append(clearBtn);
  }
  toolbar.append(actions);

  wrap.append(toolbar);

  // --- канва ------------------------------------------------------------
  const canvasBox = el('div', { class: 'activity-board__canvas-box' });
  const canvas = el('canvas', { class: 'activity-board__canvas', width: String(BOARD_W), height: String(BOARD_H) });
  canvasBox.append(canvas);
  wrap.append(canvasBox);
  els.root.append(wrap);

  context.ctx = canvas.getContext('2d');
  context.canvas = canvas;
  redrawBoard(context);
  bindBoardPointer(context, canvasBox);

  // Подсказка про участников
  const footer = el('div', { class: 'activity-board__footer' }, t('activity.board_hint'));
  wrap.append(footer);

  function setColor(color) {
    context.color = color;
    custom.value = color;
    context.swatches.forEach(({ color: preset, node }) => {
      node.classList.toggle('activity-board__swatch--active', preset.toLowerCase() === color.toLowerCase());
    });
    if (context.tool === 'eraser') {
      // Выбрать цвет = перейти кистью
      context.tool = 'brush';
      Object.entries(context.toolButtons).forEach(([key, node]) => {
        node.setAttribute('aria-pressed', String(key === 'brush'));
      });
    }
  }
  setColor(context.color);
}

/** Перерисовывает доску с нуля из списка операций (после undo/clear/sync). */
function redrawBoard(context) {
  const { ctx } = context;
  if (!ctx) return;
  ctx.clearRect(0, 0, BOARD_W, BOARD_H);
  context.ops.forEach((op) => drawOp(ctx, op));
}

/** Рисует одну операцию (кисть/ластик/текст/очистка). */
function drawOp(ctx, op) {
  if (!ctx || !op) return;
  if (op.type === 'clear') {
    ctx.clearRect(0, 0, BOARD_W, BOARD_H);
    return;
  }
  if (op.type === 'text') {
    ctx.save();
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = op.color;
    ctx.font = `600 ${Math.round(op.size)}px system-ui, sans-serif`;
    ctx.textBaseline = 'top';
    ctx.fillText(op.text, op.x, op.y);
    ctx.restore();
    return;
  }
  if (op.type === 'stroke') {
    const points = op.points || [];
    if (points.length < 2) return;
    ctx.save();
    if (op.mode === 'eraser') ctx.globalCompositeOperation = 'destination-out';
    ctx.strokeStyle = op.color;
    ctx.fillStyle = op.color;
    ctx.lineWidth = op.size;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    // «Нулевой» штрих (клик или совпадающие точки): moveTo+stroke без
    // сегмента в Chrome не даёт ни пикселя — рисуем кружок через arc.
    const isDot = points.length === 2
      || (points.length === 4 && points[0] === points[2] && points[1] === points[3]);
    if (isDot) {
      ctx.beginPath();
      ctx.arc(points[0], points[1], Math.max(0.5, op.size / 2), 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      return;
    }
    ctx.beginPath();
    ctx.moveTo(points[0], points[1]);
    for (let i = 2; i < points.length; i += 2) {
      ctx.lineTo(points[i], points[i + 1]);
    }
    ctx.stroke();
    ctx.restore();
  }
}

/** Координаты события → логические координаты канвы. */
function boardPoint(context, event, box) {
  const rect = context.canvas.getBoundingClientRect();
  const x = ((event.clientX - rect.left) / rect.width) * BOARD_W;
  const y = ((event.clientY - rect.top) / rect.height) * BOARD_H;
  return [Math.max(0, Math.min(BOARD_W, x)), Math.max(0, Math.min(BOARD_H, y))];
}

async function sendBoardOp(op) {
  const context = state.board;
  if (!context) return;
  // Локально рисуем сразу; настоящий op_id придёт в ack — подменяем им
  // временный, иначе отмена своих штрихов (board_undo) никогда не совпадёт.
  const localId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  drawOp(context.ctx, op);
  context.ops.push({ ...op, op_id: localId });

  const response = await request('board_op', { room: currentRoom(), op });
  if (!response?.ok) {
    // Сервер отклонил операцию — убираем локальную копию, чтобы она не
    // «пропала» только у остальных (и не выстрелила при следующем undo).
    context.ops = context.ops.filter((item) => item.op_id !== localId);
    if (state.board === context) redrawBoard(context);
    if (response?.error && response.error !== 'not_connected' && response.error !== 'timeout') {
      toast(t(`activity.err_${response.error}`), { variant: 'danger' });
    }
    return;
  }
  const mine = context.ops.find((item) => item.op_id === localId);
  if (mine && response.op_id) mine.op_id = response.op_id;
}

function bindBoardPointer(context, box) {
  const canvas = context.canvas;

  // Текст: редактор открывается ПОСЛЕ полного клика (click), а не на
  // pointerdown — иначе mousedown того же клика уводит фокус и blur мгновенно
  // закрывает поле, не дав ничего ввести.
  canvas.addEventListener('click', (event) => {
    if (event.button !== 0 || context.tool !== 'text') return;
    event.stopPropagation();
    openTextInput(context, box, event);
  });

  // Кисть/ластик
  canvas.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    const point = boardPoint(context, event);
    if (context.tool === 'text') {
      return; // текст обрабатывает click выше
    }
    context.drawing = {
      type: 'stroke',
      mode: context.tool === 'eraser' ? 'eraser' : 'brush',
      color: context.color,
      size: context.tool === 'eraser' ? context.size * 3 : context.size,
      points: [point[0], point[1]],
    };
    canvas.setPointerCapture(event.pointerId);
    drawOp(context.ctx, { ...context.drawing, points: [...context.drawing.points] });
  });
  canvas.addEventListener('pointermove', (event) => {
    if (!context.drawing) return;
    const point = boardPoint(context, event);
    context.drawing.points.push(point[0], point[1]);
    // Живая линия: последний сегмент поверх уже нарисованного
    const points = context.drawing.points;
    if (points.length >= 4) {
      const ctx = context.ctx;
      ctx.save();
      if (context.drawing.mode === 'eraser') ctx.globalCompositeOperation = 'destination-out';
      ctx.strokeStyle = context.drawing.color;
      ctx.lineWidth = context.drawing.size;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(points[points.length - 4], points[points.length - 3]);
      ctx.lineTo(points[points.length - 2], points[points.length - 1]);
      ctx.stroke();
      ctx.restore();
    }
  });
  const finishStroke = () => {
    if (!context.drawing) return;
    const op = context.drawing;
    context.drawing = null;
    // Достаточно одной точки (клик): такой штрих сервер тоже принимает,
    // и без него «тычок» кистью вообще не оставляет следа.
    if (op.points.length >= 2) sendBoardOp(op);
  };
  canvas.addEventListener('pointerup', finishStroke);
  canvas.addEventListener('pointercancel', finishStroke);
  canvas.addEventListener('pointerleave', () => {
    // Ушёл за пределы канвы — завершаем штрих
    finishStroke();
  });
}

/** Ввод текста на доске: плавающее поле в точке клика. */
function openTextInput(context, box, event) {
  const [x, y] = boardPoint(context, event);
  const editor = el('input', {
    class: 'activity-board__text-input',
    type: 'text',
    maxlength: '300',
    placeholder: t('activity.text_placeholder'),
  });
  editor.style.left = `${(x / BOARD_W) * 100}%`;
  editor.style.top = `${(y / BOARD_H) * 100}%`;
  editor.style.fontSize = `${Math.max(10, Math.round((context.size + 8) * 0.9))}px`;
  editor.style.color = context.color;
  box.append(editor);
  editor.focus();

  // Один вход: Enter/клик мимо отправляют, Escape отменяет. Флаг защищает
  // от двойного срабатывания (remove() вызывает blur → commit второй раз).
  let settled = false;
  const commit = () => {
    if (settled) return;
    settled = true;
    const text = editor.value.trim();
    editor.remove();
    if (!text) return;
    sendBoardOp({
      type: 'text',
      x,
      y,
      text,
      color: context.color,
      size: (context.size + 8) * 1.6,
    });
  };
  editor.addEventListener('keydown', (keyEvent) => {
    if (keyEvent.key === 'Enter') {
      keyEvent.preventDefault();
      commit();
    } else if (keyEvent.key === 'Escape') {
      settled = true; // отмена: blur после remove() не должен отправлять текст
      editor.remove();
    }
  });
  editor.addEventListener('blur', commit);
}
