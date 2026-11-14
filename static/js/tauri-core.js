/**
 * Минимальный клиент Tauri IPC без сборщика и без node_modules.
 *
 * Зачем свой, а не `@tauri-apps/api`: веб-версия botyaratalk принципиально
 * живёт без npm (см. package.json веб-репозитория), и десктопный мост не
 * должен ломать это правило. Нам нужны две функции — `invoke` и `listen`,
 * они занимают 40 строк.
 *
 * Контракт `window.__TAURI_INTERNALS__` — внутренний, но стабильный с
 * Tauri 2.0 (тот же, что использует официальный пакет @tauri-apps/api).
 * Если Tauri когда-нибудь его сменит, сломается ровно этот файл и
 * `desktop.js` уйдёт в безопасный no-op режим — веб-версия продолжит жить.
 */

/**
 * Есть ли мы внутри Tauri (а не в обычном браузере)?
 * Именно эта проверка позволяет одним и тем же файлам работать и в вебе:
 * в браузере `isDesktop === false` и все вызовы превращаются в no-op.
 */
export const isDesktop = Boolean(
  typeof window !== 'undefined' && window.__TAURI_INTERNALS__,
);

/** Стабильный ли это Tauri (2.x) — для `appInfo().tauriVersion`. */
export const tauriVersion = isDesktop
  ? window.__TAURI_INTERNALS__.metadata?.version ?? null
  : null;

/**
 * Вызов Rust-команды.
 *
 * @param {string} command имя из `#[tauri::command]` + build.rs
 * @param {Record<string, unknown>} [args] аргументы (camelCase → snake_case Tauri делает сам)
 * @returns {Promise<unknown>}
 */
export async function invoke(command, args = {}) {
  if (!isDesktop) {
    throw Object.assign(new Error('not_in_tauri'), { code: 'not_in_tauri' });
  }
  return window.__TAURI_INTERNALS__.invoke(command, args);
}

/**
 * Подписка на событие из Rust. Возвращает функцию отписки (или no-op).
 *
 * `transformCallback` — часть внутреннего API Tauri: она регистрирует
 * JS-функцию в таблице колбэков и отдаёт числовой id, который Rust потом
 * дёргает. Именно так работает официальный `listen()`.
 *
 * @param {string} event
 * @param {(payload: unknown) => void} handler
 * @returns {Promise<() => void>}
 */
export async function listen(event, handler) {
  if (!isDesktop) return () => {};

  const id = window.__TAURI_INTERNALS__.transformCallback((eventPayload) => {
    handler(eventPayload?.payload ?? eventPayload);
  });

  try {
    // `target: { kind: 'Any' }` — слушаем события, отправленные и в webview,
    // и в окно, и всем сразу. Иначе часть событий «теряется».
    const eventId = await window.__TAURI_INTERNALS__.invoke('plugin:event|listen', {
      event,
      target: { kind: 'Any' },
      handler: id,
    });

    return () => {
      window.__TAURI_INTERNALS__.invoke('plugin:event|unlisten', {
        event,
        eventId,
      }).catch(() => {});
    };
  } catch (error) {
    console.warn(`[botyaratalk] не удалось подписаться на «${event}»`, error);
    return () => {};
  }
}

/** Отправить событие в Rust (обратное направление). */
export async function emit(event, payload = null) {
  if (!isDesktop) return;
  await window.__TAURI_INTERNALS__.invoke('plugin:event|emit', { event, payload });
}
