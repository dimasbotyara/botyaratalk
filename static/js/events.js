/**
 * Имена событий Rust → WebView.
 *
 * ВАЖНО: это зеркало `src-tauri/src/events.rs`. Меняете строку там —
 * меняйте здесь, иначе хоткей «перестанет работать» без единой ошибки в логе.
 *
 * Префикс `botyaratalk://` — не конфликтует с `tauri://` и `plugin:*`.
 */
export const EVENTS = {
  /** Глобальный хоткей/меню трея: переключить микрофон. */
  HOTKEY_TOGGLE: 'botyaratalk://hotkey/mic-toggle',
  /** Push-to-talk: клавишу нажали. */
  PTT_PRESSED: 'botyaratalk://hotkey/ptt-pressed',
  /** Push-to-talk: клавишу отпустили. */
  PTT_RELEASED: 'botyaratalk://hotkey/ptt-released',
  /** Просьба переключить режим toggle ↔ PTT (из меню трея). */
  PTT_TOGGLED: 'botyaratalk://hotkey/ptt-toggled',
  /** Не удалось зарегистрировать хоткей (комбинация занята). */
  HOTKEY_ERROR: 'botyaratalk://hotkey/error',
  /** Клик по системному уведомлению — открыть комнату. */
  NOTIFY_OPEN_ROOM: 'botyaratalk://notify/open-room',
  /** Голосовой стек недоступен в этом WebView (нет RTCPeerConnection). */
  WEBRTC_UNSUPPORTED: 'botyaratalk://system/webrtc-unsupported',
  /** Сервер меняется из трея — сохраните сессию. */
  SERVER_CHANGING: 'botyaratalk://system/server-changing',
};
