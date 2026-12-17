# AUDIT

Audit log: what was found and fixed. Newest entries first.

## 2026-12-17 — activities bug hunt (board + YouTube Together)

Reported symptoms: «can't draw on the whiteboard, only text works» and
«yt-dlp watch-together player doesn't work». Audited `app/activities.py`,
`app/sockets.py`, `static/js/activities.js`, `static/css/activities.css` with
an automated two-browser Playwright harness; every fix below was re-verified in
a real browser after the change.

### Whiteboard

| # | Found | Fixed |
|---|---|---|
| 1 | A click / zero-length stroke painted **nothing**: `drawOp` did `moveTo` + `stroke` without any segment — Chromium renders zero such strokes (0 px measured), so «dot» gestures left no trace locally or remotely | Single-point strokes are drawn with `arc()` + `fill()`; degenerate 2-point segments get the same treatment |
| 2 | Strokes shorter than 4 point-values (down→up with no `pointermove`) were never sent to the server (`points.length >= 4` guard) | Threshold lowered to `>= 2` (one point is a valid op the server already accepts) |
| 3 | **Undo of your own stroke never worked** (README documents it): the client pushed ops with a `local-…` id while `board_undo` returns the server id, and the undo broadcast skips the author — ids could never match | `sendBoardOp` now awaits the `board_op` ack and swaps the temp id for the real one; undo falls back to removing the author's last local op if the id is still unmatched |
| 4 | Server-rejected strokes stayed on the author's canvas (and later «resurrected» on redraw) while everyone else never got them | On `!ok` ack the local copy is removed, the board is redrawn, and a toast shows the reason |
| 5 | Text tool: `Enter` → `commit()` → `editor.remove()` fired `blur` → second `commit()` threw `InvalidStateError` ("node to be removed is no longer a child"); `Escape` fired the same `blur` and **sent the text instead of cancelling** | Single `settled` flag: Enter commits once, Escape cancels without sending, blur commits only if not settled |
| 6 | `board_undo`/`board_op` skipped the `_require_voice` check every other activity handler has; `board_undo` on an unknown room **created a phantom board lobby** with the caller as host (`_get_or_create`) | Both handlers require voice membership; `board_undo` only looks up an existing activity |

### YouTube Together

| # | Found | Fixed |
|---|---|---|
| 7 | Every `activity_state` (each play/pause/seek, each participant join, every download progress line) destroyed and rebuilt the `<video>` element — playback reloaded from the network each time, and the host's 2 s sync interval was overwritten **without clearing the old one** (measured: 1 → 2 → 5 leaked intervals; detached videos kept references) | Player is updated in place when only transport state changes; on real re-mount the previous interval is cleared and the old video paused |
| 8 | Progress broadcast was unthrottled although the code comment promises «not more than twice a second» — measured **26 `activity_state` events in 2 s** during a download, i.e. a full UI re-render storm for everyone in the room (URL input and board strokes don't survive that) | Emitter throttled to ≥0.5 s between progress broadcasts, matching the comment; final `ready` state still emitted immediately |
| 9 | Primary download format (`bv*+ba`) requires `ffmpeg` to merge streams; on a yt-dlp-only machine every download died with `download_failed` and the README never mentions ffmpeg | `shutil.which("ffmpeg")` picks the merge chain when available, otherwise a progressive single-file chain (720p h264 quality unchanged) |
| 10 | Viewer sync mixed **server** `ts` with the **browser** clock (`Date.now()/1000 - activity.ts`) — any clock skew between server and client teleported viewers to `position + skew` (clamped to the end of the video on the next tick) | Timestamps are re-based onto the client clock at receipt in `handleActivityState`/`handleYoutubePosition`; elapsed time is now purely local |
| 11 | Seek bar `max` was fixed at mount from the snapshot duration; when `ffprobe`/title probe failed the bar stayed at `max=1` forever (only the time label updated on `loadedmetadata`) | `loadedmetadata` now also updates `seek.max` from `video.duration` |
| 12 | Host URL input lost its value on any re-render (participant join while editing a link after a failed download) | Draft value kept in module state across re-renders, cleared on successful submit |

### General

| # | Found | Fixed |
|---|---|---|
| 13 | Logged-in user without the `botyaratalk_onboarded` cookie hit an **infinite redirect loop** `/app → /onboarding → /app` (cookie expires/lost while the session lives; reproducible via the register API) | `_is_onboarded()` treats a signed-in user as onboarded |
| 14 | `activity.err_not_in_voice` / `activity.err_not_connected` missing from both locales — error toasts showed raw keys | Added (ru + en) |
| 15 | `DECISIONS.md` and `AUDIT.md` referenced by README/`package.json`/`test_all_project_files_present` did not exist — test suite failed | Files created |

## Earlier entries

* **RNNoise toggle mid-call** — flipping *Settings → Audio → Enhanced (RNNoise)*
  during a call rebuilds the audio graph and swaps the outgoing track with
  `replaceTrack()`; verified the peer connection stays alive (no renegotiation,
  no audio dropout beyond the swap instant).
* **Board text tool lost focus to the same click** — opening the text editor on
  `pointerdown` immediately blurred it (the same gesture's mousedown stole
  focus), so nothing could be typed; the editor now opens on `click`.
* **Board op validation** accepts the client's flat `[x1, y1, …]` point lists
  (earlier only nested pairs passed) and rejects everything else: odd-length or
  over-long lists, non-numeric values, non-hex colours, out-of-range sizes.
* **Voice panel can be closed during a call** (restored via the header pill),
  **deafen gates both mic tracks** (including after a mic device restart),
  **mute survives channel switching**, and a **duplicate click listener on
  voice channels** (double-join race) was removed.
