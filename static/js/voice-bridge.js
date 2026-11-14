/**
 * Связка «глобальный хоткей / трей» ↔ голосовой модуль веб-версии.
 *
 * Философия: Rust ничего не знает про WebRTC, а `voice.js` ничего не знает
 * про Tauri. Между ними — этот файл. Он:
 *
 *  1. подписывается на события `voice:*` шины веб-версии
 *     (`voice:joined`, `voice:left`, `voice:mute-changed`);
 *  2. при включении/выключении микрофона отправляет `mic-state` в Rust —
 *     тот меняет иконку в трее;
 *  3. слушает горячую клавишу из Rust и вызывает `toggleMute()` из voice.js;
 *  4. дублирует микросостояние в DOM-атрибут (`documentElement.dataset.mic`),
 *     чтобы любые другие модули могли на него среагировать без импортов.
 *
 * Тонкость с «активным микрофоном»: в `voice.js` трек глушится флагом
 * `track.enabled`, а не остановкой. Поэтому «включён» = `joined && !muted`
 * (при self-monitor трек остаётся живым локально, но для собеседников
 * по-прежнему выключен — это и есть `muted`).
 */

import { isDesktop, syncMicState, on, probeWebRtc, describeWebRtcProblem } from './desktop.js';
import { EVENTS } from './events.js';

/** Флаги и ссылки, которые заполняет `attach()` при инициализации voice.js. */
const state = {
  joined: false,
  muted: true,
  /** @type {null | (() => boolean)} переключатель микрофона из voice.js */
  toggleMute: null,
  /** @type {null | (muted: boolean) => void} принудительная установка ppm */
  setMuted: null,
  /** Последнее отправленное в Rust значение (null — ещё не отправляли). */
  lastSent: null,
  /** Push-to-talk: запомнили, что микрофон был выключен до нажатия. */
  pttRestore: null,
  /** @type {null | {supported: boolean, version: string|null}} результат проверки WebRTC */
  webrtc: null,
};

/** «Микрофон реально передаёт звук» — это и есть зелёная иконка в трее. */
function isMicLive() {
  return state.joined && !state.muted;
}

function publish() {
  const live = isMicLive();
  document.documentElement.dataset.mic = live ? 'on' : 'off';
  document.documentElement.dataset.voice = state.joined ? 'joined' : 'idle';

  // В Rust уходит ровно одно поле — «микрофон передаёт звук». Отдельный
  // флаг `joined` в дедупликации не нужен и даже вреден: вход в канал с уже
  // выключенным микрофоном не меняет иконку (она и так красная), и лишний
  // invoke только дёргает трей.
  if (state.lastSent === live) return;
  state.lastSent = live;
  if (isDesktop) syncMicState(live);
}

/**
 * Подключить мост к voice.js.
 *
 * @param {object} api
 * @param {import('./bus.js').Bus} api.bus           шина событий веб-версии (utils.js)
 * @param {() => boolean} api.toggleMute             voice.js#toggleMute
 * @param {(muted: boolean) => void} [api.setMuted]  жёсткая установка (для PTT)
 * @param {() => boolean} [api.inVoice]              voice.js#isInVoice
 * @param {(message: string) => void} [api.toast]    показ тоста в UI
 */
export function attachVoiceBridge({ bus, toggleMute, setMuted, inVoice, toast }) {
  state.toggleMute = toggleMute;
  state.setMuted = setMuted || null;

  // --- WebRTC --------------------------------------------------------------
  // Проверяем сразу: если конструктора нет, голос не заработает, и лучше
  // сказать это до того, как человек зашёл в канал и решил, что «сломался звук».
  // Причина на Linux — сборка WebKitGTK без `ENABLE_WEB_RTC`: там даже
  // `enable-webrtc = true` ничего не меняет (см. `webrtc.rs`).
  const offRtc = on(EVENTS.WEBRTC_UNSUPPORTED, (message) => toast?.(String(message)));

  probeWebRtc().then((probe) => {
    state.webrtc = probe;
    document.documentElement.dataset.rtc = probe.supported ? 'on' : 'off';
    if (probe.supported) return;

    const message = describeWebRtcProblem(probe);
    if (message) {
      toast?.(message);
      // Плюс событие для страницы: она может показать баннер у кнопки «войти».
      bus.emit('ui:webrtc-unsupported', {
        message,
        advice: probe.advice,
        version: probe.version,
      });
    }
  });

  // Вход в голосовой канал блокируем заранее — иначе voice.js упадёт
  // на `new RTCPeerConnection(null)` с невнятной ошибкой в консоли.
  bus.on('voice:before-join', (event) => {
    if (!state.webrtc || state.webrtc.supported) return;
    const message = describeWebRtcProblem(state.webrtc);
    if (message) toast?.(message);
    event?.preventDefault?.();
  });

  // --- события веб-версии -------------------------------------------------
  bus.on('voice:joined', () => {
    state.joined = true;
    state.muted = false; // joinVoice() включает микрофон
    publish();
  });

  bus.on('voice:left', () => {
    state.joined = false;
    state.muted = true;
    state.pttRestore = null;
    publish();
  });

  bus.on('voice:mute-changed', ({ muted }) => {
    state.muted = Boolean(muted);
    publish();
  });

  // Страховка: если состояние микрофона поменяли не мы (например, отключили
  // устройство), DOM-атрибут и трей всё равно обновятся.
  bus.on('voice:device-lost', ({ kind }) => {
    if (kind === 'audio' && state.joined) {
      toast?.('Микрофон отключился — проверьте устройство');
    }
  });

  // --- события Rust -------------------------------------------------------
  if (!isDesktop) {
    return { detach: () => {}, getState: () => ({ ...state }) };
  }

  const offToggle = on(EVENTS.HOTKEY_TOGGLE, () => handleToggle('hotkey'));

  const offPttPress = on(EVENTS.PTT_PRESSED, () => {
    if (!state.joined) return;
    // Запоминаем исходное состояние, чтобы вернуть его на отпускании.
    state.pttRestore = state.muted;
    if (state.muted) applyMuted(false);
  });

  const offPttRelease = on(EVENTS.PTT_RELEASED, () => {
    if (state.pttRestore === null) return;
    const shouldMute = state.pttRestore;
    state.pttRestore = null;
    if (shouldMute !== state.muted) applyMuted(shouldMute);
  });

  const offError = on(EVENTS.HOTKEY_ERROR, (message) => {
    toast?.(String(message || 'Не удалось зарегистрировать горячую клавишу'));
  });

  const offRoom = on(EVENTS.NOTIFY_OPEN_ROOM, (room) => {
    // Клик по тосту: открываем нужную комнату тем же путём, что и веб-версия
    // (событие `notify:open-room` уже слушает main.js).
    if (room) bus.emit('notify:open-room', { room });
  });

  const offServer = on(EVENTS.SERVER_CHANGING, () => {
    toast?.('Смена сервера: подключение будет перезапущено');
  });

  return {
    detach() {
      offToggle();
      offRtc();
      offPttPress();
      offPttRelease();
      offError();
      offRoom();
      offServer();
    },
    getState: () => ({ ...state, live: isMicLive() }),
  };
}

/** Принудительно установить состояние микрофона (нужно для PTT). */
function applyMuted(muted) {
  if (state.setMuted) {
    state.setMuted(muted);
    return;
  }
  // Если жёсткого сеттера нет — докручиваем тумблером (toggleMute
  // идемпотентен только по факту, поэтому вызываем лишь при расхождении).
  if (state.muted !== muted && state.toggleMute) state.toggleMute();
}

/**
 * Обработка горячей клавиши.
 * @param {'hotkey'|'tray'} source
 */
function handleToggle(source) {
  if (!state.joined) {
    // Не в голосовом канале: хоткей не должен «включать» микрофон вслепую —
    // сообщаем в UI, что сначала нужно зайти в канал.
    document.dispatchEvent(
      new CustomEvent('botyaratalk:mic-unavailable', {
        detail: { source, reason: 'not_in_voice' },
      }),
    );
    return;
  }
  state.toggleMute?.();
  // `voice.js` сам сгенерирует `voice:mute-changed`, который обновит трей.
}

/**
 * Вспомогательное: доступ к состоянию из консоли/тестов.
 * `window.botyaratalkDesktop` полезно для отладки в DevTools.
 */
export function exposeDebug(bridge) {
  if (!isDesktop) return;
  window.botyaratalkDesktop = {
    state: bridge?.getState?.() || { ...state },
    isMicLive,
    toggle: () => handleToggle('debug'),
  };
}
