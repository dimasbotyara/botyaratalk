/**
 * Публичный фасад десктопных возможностей для веб-кода.
 *
 * Импортируется из `notifications.js`, `main.js` и `voice-bridge.js`.
 * В обычном браузере (веб-версия) все функции честно говорят «не умею»
 * и вызывающий код остаётся на прежнем поведении — поэтому файл безопасно
 * держать в общем репозитории.
 *
 *   import { desktop, isDesktop } from './desktop.js';
 *   if (isDesktop) await desktop.notify({ title, body });
 */

import { invoke, isDesktop, listen, tauriVersion } from './tauri-core.js';
import { EVENTS } from './events.js';

/** Стабильный код ошибки из Rust (`AppError::code`). */
function errorCode(error) {
  if (!error) return 'unknown';
  if (typeof error === 'string') return error;
  return error.code || error.message || 'unknown';
}

/**
 * Показать системный тост ОС.
 *
 * @param {{ title: string, body: string, room?: string }} payload
 *        `room` нужен, чтобы клик по уведомлению открыл нужную комнату.
 */
export async function notify({ title, body, room }) {
  if (!isDesktop) return { ok: false, reason: 'not_in_tauri' };
  try {
    await invoke('notify', { title, body, room: room ?? null });
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: errorCode(error), error };
  }
}

/** Умеет ли ОС уведомления и выдано ли разрешение. */
export async function notificationSupport() {
  if (!isDesktop) return { supported: false, permissionGranted: false };
  try {
    const reply = await invoke('notification_support');
    return {
      supported: Boolean(reply?.supported),
      permissionGranted: Boolean(reply?.permission_granted),
    };
  } catch {
    return { supported: false, permissionGranted: false };
  }
}

/** Версия приложения, путь к конфигу, активный хоткей. */
export async function appInfo() {
  if (!isDesktop) return null;
  try {
    return await invoke('app_info');
  } catch {
    return null;
  }
}

/** Открыть ссылку в системном браузере (только http/https). */
export async function openExternal(url) {
  if (!isDesktop) {
    window.open(url, '_blank', 'noopener');
    return { ok: true, reason: 'browser_window' };
  }
  try {
    await invoke('open_external', { url });
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: errorCode(error) };
  }
}

/**
 * Системный список микрофонов (Tauri).
 *
 * WebKitGTK часто не отдаёт enumerateDevices() — список пустой или без
 * меток, и выбрать микрофон нельзя. Возвращаем список от `pactl`
 * (PulseAudio/PipeWire); в обычном браузере — null.
 */
export async function listAudioInputs() {
  if (!isDesktop) return null;
  try {
    return await invoke('audio_inputs') || [];
  } catch {
    return null;
  }
}

/** Сделать микрофон системным по умолчанию (WebKitGTK захватывает именно его). */
export async function setDefaultAudioInput(id) {
  if (!isDesktop) return false;
  try {
    await invoke('set_default_audio_input', { id });
    return true;
  } catch (error) {
    console.warn('[botyaratalk] не удалось сменить микрофон', error);
    return false;
  }
}

/** Сообщить Rust о состоянии микрофона (иконка трея). */
export async function syncMicState(on) {
  if (!isDesktop) return null;
  try {
    return await invoke('mic_state', { on });
  } catch (error) {
    console.warn('[botyaratalk] не удалось синхронизировать микрофон с треем', error);
    return null;
  }
}

/** Подписка на события Rust. В браузере — no-op. */
export function on(event, handler) {
  if (!isDesktop) return () => {};
  let dispose = () => {};
  listen(event, handler).then((unlisten) => {
    dispose = unlisten;
  });
  return () => dispose();
}

/**
 * Инициализация: сообщает Rust, что мост жив, и просит разрешение на
 * уведомления (на macOS/Windows это системный диалог).
 */
export async function initDesktop() {
  if (!isDesktop) return { active: false };
  const [info, support] = await Promise.all([appInfo(), notificationSupport()]);
  document.documentElement.dataset.desktop = 'true';
  document.documentElement.dataset.desktopPlatform = info?.platform || 'unknown';
  console.info(
    `[botyaratalk] десктопный режим: ${info?.platform || '?'}, хоткей ${info?.shortcut || '?'}`,
  );
  return { active: true, info, notifications: support, tauriVersion };
}

export { EVENTS, isDesktop, tauriVersion };

// ------------------------------------------------------------------ WebRTC

/**
 * Есть ли в этом WebView рабочий WebRTC.
 *
 * Проверять нужно именно конструктор: `getUserMedia` и даже настройка
 * `enable-webrtc` в WebKitGTK могут «говорить, что всё хорошо», а
 * `RTCPeerConnection` при этом не существовать — дистрибутивы собирают
 * WebKitGTK с `ENABLE_WEB_RTC=OFF`. Без этого конструктора голос, камера
 * в звонке и демонстрация экрана не работают в принципе.
 *
 * @returns {Promise<{
 *   supported: boolean,
 *   reason: string,
 *   version: string | null,
 *   advice: string,
 *   inBrowserFallback: boolean
 * }>}
 */
export async function probeWebRtc() {
  const supported = typeof RTCPeerConnection === 'function';

  // Браузер: десктопных данных нет, и это нормально — там WebRTC есть.
  if (!isDesktop) {
    return {
      supported,
      reason: supported ? 'ok' : 'no_rtc',
      version: null,
      advice: '',
      inBrowserFallback: false,
    };
  }

  let native = null;
  try {
    native = await invoke('webrtc_report');
  } catch {
    native = null;
  }

  return {
    supported,
    reason: supported ? 'ok' : native?.gst_webrtc_present ? 'webkit_built_without_webrtc' : 'no_webrtc',
    version: native?.webkit_version ?? null,
    advice: native?.advice ?? '',
    inBrowserFallback: !supported,
  };
}

/**
 * Понятный текст для пользователя, если голоса нет.
 *
 * Возвращает `null`, когда всё в порядке: вызывающему коду не нужно
 * разбираться в причинах.
 */
export function describeWebRtcProblem(probe) {
  if (!probe || probe.supported) return null;

  if (!isDesktop) {
    return 'Ваш браузер не поддерживает WebRTC — голос недоступен. Попробуйте Chrome, Firefox или Safari.';
  }

  const version = probe.version ? ` (WebKitGTK ${probe.version})` : '';
  return (
    `В этой сборке Linux-клиента нет WebRTC${version}, поэтому голос и демонстрация экрана ` +
    'не работают. Это ограничение WebKitGTK в вашем дистрибутиве, а не приложения. ' +
    'Откройте тот же адрес в браузере — там голос работает полностью.'
  );
}
