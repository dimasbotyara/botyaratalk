# DECISIONS

Why botyaratalk is built the way it is. Short entries, no bikeshedding — if a
choice here ever needs revisiting, link the discussion or the AUDIT entry that
forced the change.

## 1. Stack: Flask + Socket.IO + vanilla ES-modules

A LAN messenger must be trivial to run: one `python run.py`, no build step, no
node_modules on the server. Flask-SocketIO covers chat, presence and WebRTC
signaling on a single port; the frontend is plain ES modules loaded by the
browser directly. No bundler means the files in `static/js/` are exactly what
runs in production — debugging is reading the source.

## 2. Storage: SQLite

One file (`instance/botyaratalk.db`), zero administration, and migrations are
idempotent column checks in `app/db.py::migrate_db()` — upgrading an old
deployment must never require manual SQL.

## 3. Transport: self-signed HTTPS by default

Browsers only grant microphone/camera access in secure contexts, so the server
starts with TLS out of the box (cert generated into `instance/`). Plain HTTP is
still available for localhost debugging via `BOTYARATALK_HTTPS=0`.

## 4. WebRTC: full mesh

LAN traffic is cheap and rooms are small (`voice.max_participants`, default 8),
so every participant connects to every other one. Mesh keeps latency minimal and
removes the need for a media server (SFU) to deploy and secure.

## 5. Screen shares are opt-in

Auto-playing someone's screen (with audio) is hostile — tiles show a «Watch
stream» button instead, Discord-style. Multiple tiles can be watched at once via
the «eye+» button; the main button switches exclusively.

## 6. Frontend assets

### 6.1 No npm dependencies

Socket.IO client and the RNNoise worklet live in `static/vendor/` (pinned,
licensed upstream files). The project intentionally has **no** `node_modules`:
`package.json` exists only as a anchor for npm-based tooling (prettier/eslint)
and helper scripts. A LAN tool that must run offline cannot depend on a CDN or
a package registry at install time.

### 6.2 RNNoise in an AudioWorklet

Noise suppression runs locally in an `AudioWorklet` (`static/js/noise.js`) so
the outgoing track is cleaned before it ever hits the network, with no external
service. The SIMD build is picked after `WebAssembly.validate`.

## 7. Activities (YouTube Together / whiteboard)

* **State lives in memory, media on disk.** Activities are ephemeral by design:
  a server restart closing a lobby is an acceptable event for a LAN server, but
  re-downloading a video would not be — files stay in `instance/media/` and a
  janitor removes them `youtube.ttl_hours` after viewing stops.
* **The host controls playback.** One person pastes the link and drives
  play/pause/seek/stop; everyone else follows the host's position (ticks every
  ~2 s, drift above 1.5 s triggers a correction). This avoids distributed
  clock arbitration — the host is the single source of truth.
* **Download format depends on the tooling present.** With `ffmpeg` installed
  yt-dlp may merge the best ≤720p h264 video with m4a audio; without it the
  download falls back to progressive single-file formats so the activity keeps
  working on a yt-dlp-only machine (see AUDIT).
* **Board ops are normalized server-side.** The client sends flat
  `[x1, y1, …]` point lists; the server validates types/ranges and re-broadcasts
  a canonical op. Late joiners receive the full op list once on join instead of
  replaying a log of deltas.
* **Optimistic local drawing with ack reconciliation.** Strokes render locally
  immediately; the `board_op` ack replaces the temporary `op_id` so undo (which
  matches ids) works for the author as well (see AUDIT).

## 8. i18n and themes without a build step

Every UI string is a key in `locales/*.json`, applied via `data-i18n`
attributes or `t()`. Themes are plain CSS files with `[data-theme="…"]` blocks
so onboarding previews render real colours from the same variables.

## 9. Testing

`tests/` is a pytest suite (auth, rooms, chat, activities, assets); real
browser flows live in `tests/e2e_two_peers.py` and `scripts/take_screenshots.py`
(Playwright). Browser-only behaviour — WebRTC, pointer drawing, playback sync —
is covered there rather than mocked in pytest.
