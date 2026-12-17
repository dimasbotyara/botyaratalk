"""Активности в голосовых каналах: «Смотрим YouTube вместе» и общая доска.

Активности живут в памяти процесса (LAN-сервер, рестарт — это нормальное
событие), а вот скачанное видео — на диске (instance/media), чтобы его не
перекачивать при перезапуске. Очисткой занимается джанитор: видео удаляется
через ``youtube.ttl_hours`` (по умолчанию 3 часа) после того, как просмотр
остановился — неважно, досмотрели его или выключили посередине.

Хост активности — тот, кто её создал; у YouTube он же единственный, кто
выбирает ссылку и управляет воспроизведением. Если хост ушёл из канала,
роль переезжает на следующего участника, чтобы лобби не превращалось в тыкву.
"""

from __future__ import annotations

import re
import shutil
import subprocess
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from config import INSTANCE_DIR

# Каталог для скачанных видео (создаётся лениво).
MEDIA_DIR = INSTANCE_DIR / "media"

# Что понимаем под youtube-ссылкой: watch/youtu.be/shorts/embed. Всё прочее —
# «не ссылка YouTube», чтобы не запускать скачивание чего попало по клику.
_YT_URL_RE = re.compile(
    r"^https?://(?:www\.|m\.)?"
    r"(?:youtube\.com/(?:watch\?v=[\w-]{5,}|shorts/[\w-]{5,}|embed/[\w-]{5,})"
    r"|youtu\.be/[\w-]{5,})"
    r"(?:[?&#][^\s]*)?$",
    re.IGNORECASE,
)

# Прогресс из stdout yt-dlp (--newline): строка вида "[download]  42.3% of ..."
_PROGRESS_RE = re.compile(r"\[download\]\s+(\d+(?:\.\d+)?)%")


class ActivityError(Exception):
    """Ошибочный запрос к активности; текст — код для клиента."""


def is_youtube_url(url: str) -> bool:
    return bool(_YT_URL_RE.match(str(url or "").strip()))


def _video_id(url: str) -> str | None:
    """Вытащить id видео для показа обложки в лобби."""
    match = re.search(r"(?:v=|youtu\.be/|shorts/|embed/)([\w-]{5,})", url)
    return match.group(1) if match else None


@dataclass
class Activity:
    """Одна активность в одном голосовом канале."""

    id: str
    type: str  # 'youtube' | 'board'
    room: str  # голосовой канал (slug)
    host_id: int
    host_username: str
    created_at: float = field(default_factory=time.time)

    # user_id -> {"user_id", "username"}
    participants: dict[int, dict] = field(default_factory=dict)

    # --- youtube ---------------------------------------------------------
    youtube: dict[str, Any] | None = None

    # --- board -----------------------------------------------------------
    ops: list[dict] | None = None

    # Когда просмотр остановился (для джанитора); None — пока не остановился.
    stopped_at: float | None = None

    # ------------------------------------------------------------------ public
    def public(self, *, include_ops: bool = False) -> dict:
        """Плоский публичный снимок: поля активности лежат на верхнем уровне.

        Клиенту неудобно распаковывать двойную вложенность ``{youtube:
        {youtube: {...}}}``, поэтому youtube-поля кладутся прямо в объект.
        """
        data: dict[str, Any] = {
            "id": self.id,
            "type": self.type,
            "room": self.room,
            "host_id": self.host_id,
            "host_username": self.host_username,
            "participants": sorted(self.participants.values(), key=lambda p: p["username"].lower()),
        }
        if self.type == "youtube":
            yt = self.youtube or {}
            data.update(
                url=yt.get("url"),
                video_id=yt.get("video_id"),
                title=yt.get("title"),
                duration=yt.get("duration"),
                status=yt.get("status", "idle"),
                progress=yt.get("progress", 0),
                error=yt.get("error"),
                position=yt.get("position", 0.0),
                playing=bool(yt.get("playing")),
                ts=yt.get("ts", time.time()),
                media_url=f"/api/media/{self.id}.mp4" if yt.get("file") else None,
                stopped=self.stopped_at is not None,
            )
        if self.type == "board":
            data.update(
                ops=self.ops if include_ops else None,
                ops_count=len(self.ops or []),
            )
        return data


class ActivityManager:
    """Реестр активностей. Потокобезопасен: скачивание живёт в своих потоках."""

    def __init__(self, max_ops: int = 4000):
        # slug -> {"youtube": Activity, "board": Activity}
        self._rooms: dict[str, dict[str, Activity]] = {}
        self._lock = threading.RLock()
        self.max_ops = max_ops
        # Рассылку событий Socket.IO injects sockets.py — Activities не знает про транспорт.
        self.broadcast: Callable[[str, dict], None] = lambda event, payload: None

    # ------------------------------------------------------------------ join/leave
    def join(self, room: str, type_: str, user_id: int, username: str) -> dict:
        """Войти в лобби (создать, если его нет). Возвращает публичный снимок."""
        self._check_enabled(type_)
        with self._lock:
            activity = self._get_or_create(room, type_, user_id, username)
            was = user_id in activity.participants
            activity.participants[user_id] = {"user_id": user_id, "username": username}
            if was:
                return activity.public()
            # Перезапуск просмотра: видео, помеченное на удаление, ещё живо —
            # снимаем метку, пока файл не удалён джанитором.
            if activity.type == "youtube" and activity.stopped_at is not None:
                if (activity.youtube or {}).get("file"):
                    activity.stopped_at = None
            return activity.public(include_ops=(activity.type == "board"))

    def leave(self, room: str, type_: str, user_id: int) -> dict | None:
        """Выйти из лобби. Возвращает снимок активности (или None, если её закрыли)."""
        with self._lock:
            activity = self._rooms.get(room, {}).get(type_)
            if not activity or user_id not in activity.participants:
                return None
            activity.participants.pop(user_id, None)
            return self._maybe_close(activity)

    def leave_user_everywhere(self, user_id: int, keep_room: str | None = None) -> list[str]:
        """Убирает пользователя из всех активностей (уход из голоса / смена канала)."""
        touched: list[str] = []
        with self._lock:
            for room, activities in list(self._rooms.items()):
                if keep_room is not None and room == keep_room:
                    continue
                for type_, activity in list(activities.items()):
                    if user_id in activity.participants:
                        activity.participants.pop(user_id, None)
                        self._maybe_close(activity)
                        if room not in touched:
                            touched.append(room)
            if not self._rooms.get(keep_room):
                self._rooms.pop(keep_room, None)
        return touched

    def promote_host_if_needed(self, activity: Activity) -> None:
        """Хост ушёл — роль переезжает на следующего участника (по алфавиту)."""
        if activity.host_id in activity.participants or not activity.participants:
            return
        next_user = sorted(activity.participants.values(), key=lambda p: p["username"].lower())[0]
        activity.host_id = next_user["user_id"]
        activity.host_username = next_user["username"]

    def _maybe_close(self, activity: Activity) -> dict | None:
        """Пустое лобби → закрываем активность, видео получает метку времени."""
        self.promote_host_if_needed(activity)
        if activity.participants:
            return activity.public()
        room_activities = self._rooms.get(activity.room)
        if room_activities:
            room_activities.pop(activity.type, None)
            if not room_activities:
                self._rooms.pop(activity.room, None)
        if activity.type == "youtube" and (activity.youtube or {}).get("file"):
            activity.stopped_at = activity.stopped_at or time.time()
        return None

    # ------------------------------------------------------------------ youtube
    def set_url(self, room: str, url: str, user_id: int, username: str,
                *, max_height: int, max_file_mb: int, download_timeout: int) -> dict:
        """Задаёт видео (только хост) и запускает скачивание в фоне."""
        self._check_enabled("youtube")
        url = str(url or "").strip()
        if not is_youtube_url(url):
            raise ActivityError("bad_url")
        with self._lock:
            activity = self._get_or_create(room, "youtube", user_id, username)
            if user_id != activity.host_id:
                raise ActivityError("not_host")
            yt = activity.youtube or {}
            if yt.get("status") == "downloading":
                raise ActivityError("busy")

            file_path = MEDIA_DIR / f"{activity.id}.mp4"
            activity.stopped_at = None
            activity.youtube = {
                "url": url,
                "video_id": _video_id(url),
                "status": "downloading",
                "progress": 0.0,
                "position": 0.0,
                "playing": False,
                "ts": time.time(),
                "file": None,
                "error": None,
            }
            # Прежнее видео (если было) больше не нужно — удаляем сразу
            self._delete_file(file_path)
            snapshot = activity.public()

        thread = threading.Thread(
            target=self._download,
            args=(activity, file_path, max_height, max_file_mb, download_timeout),
            daemon=True,
            name=f"yt-dlp-{activity.id[:8]}",
        )
        thread.start()
        return snapshot

    def _download(self, activity: Activity, target: Path, max_height: int,
                  max_file_mb: int, timeout: int) -> None:
        """Скачивание через yt-dlp: 720p (или меньше, если нет больше), mp4/h264.

        Кодек сознательно жёсткий: vp9/av1 в контейнере webm некоторые
        браузеры/WebView тянут хуже, а нам нужен простой <video src>.
        """
        def update(**kwargs: Any) -> None:
            with self._lock:
                if activity.youtube is not None:
                    activity.youtube.update(kwargs)

        def emit_state() -> None:
            self.broadcast("activity_state", {"room": activity.room})

        update(status="downloading", progress=0.0, error=None)
        emit_state()

        def fail(code: str) -> None:
            update(status="error", error=code)
            emit_state()

        # Склейка отдельных потоков (bv*+ba) невозможна без ffmpeg — тогда
        # берём готовый progressive-файл: для 720p h264 качество то же.
        if shutil.which("ffmpeg"):
            fmt = (
                f"bv*[height<={max_height}][vcodec^=avc1]+ba[ext=m4a]"
                f"/b[height<={max_height}][vcodec^=avc1]"
                f"/bv*[height<={max_height}]+ba/b[height<={max_height}]/b"
            )
        else:
            fmt = (
                f"b[height<={max_height}][vcodec^=avc1]"
                f"/b[height<={max_height}]"
                f"/b"
            )
        cmd = [
            "yt-dlp",
            "-f", fmt,
            "--merge-output-format", "mp4",
            "--no-playlist", "--no-warnings", "--newline",
            "--socket-timeout", "15",
            "--max-filesize", f"{max_file_mb}M",
            "-o", str(target),
            activity.youtube.get("url") if activity.youtube else "",
        ]

        title, duration = self._probe_title(activity.youtube.get("url") if activity.youtube else "")
        if title:
            update(title=title, duration=duration)

        try:
            process = subprocess.Popen(  # noqa: S603 — фиксированный argv, URL проверен
                cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                errors="replace",
            )
        except FileNotFoundError:
            fail("no_yt_dlp")
            return

        try:
            assert process.stdout is not None
            last_emit = time.monotonic()
            for line in process.stdout:
                match = _PROGRESS_RE.search(line)
                if match:
                    update(progress=float(match.group(1)))
                    # Прогресс шлём не чаще пары раз в секунду — иначе флуд
                    # activity_state перерисовывает UI участникам десятки раз
                    # в секунду (ввод ссылки и рисование на доске не переживают).
                    now = time.monotonic()
                    if now - last_emit >= 0.5:
                        last_emit = now
                        emit_state()
            code = process.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            process.kill()
            fail("timeout")
            return
        except Exception:  # noqa: BLE001 — сеть/диск не должны ронять сервер
            fail("download_failed")
            return

        if code != 0 or not target.exists():
            fail("download_failed")
            return

        probe = _probe_duration(target)
        with self._lock:
            if activity.youtube is not None:
                activity.youtube.update(
                    status="ready",
                    progress=100.0,
                    file=str(target),
                    duration=probe or activity.youtube.get("duration"),
                    position=0.0,
                    playing=False,
                    ts=time.time(),
                )
        emit_state()

    @staticmethod
    def _probe_title(url: str | None) -> tuple[str | None, float | None]:
        if not url:
            return None, None
        try:
            out = subprocess.run(  # noqa: S603
                ["yt-dlp", "--no-playlist", "--no-warnings", "--skip-download",
                 "--print", "%(title)s|%(duration)s", url],
                capture_output=True, text=True, timeout=45, check=False,
            )
        except (OSError, subprocess.SubprocessError):
            return None, None
        line = (out.stdout or "").strip().splitlines()
        if not line:
            return None, None
        title, _, duration = line[0].partition("|")
        try:
            duration_value = float(duration) if duration else None
        except ValueError:
            duration_value = None
        return (title or None), duration_value

    def control(self, room: str, action: str, user_id: int, position: float | None) -> dict:
        """Управление воспроизведением — только хост.

        ``play``/``pause``/``seek`` двигают позицию, ``stop`` завершает просмотр:
        лобби остаётся, видео помечается на удаление (джанитор сотрёт через TTL).
        """
        self._check_enabled("youtube")
        with self._lock:
            activity = self._rooms.get(room, {}).get("youtube")
            if not activity:
                raise ActivityError("not_found")
            if user_id != activity.host_id:
                raise ActivityError("not_host")
            yt = activity.youtube or {}
            if yt.get("status") != "ready":
                raise ActivityError("not_ready")

            duration = float(yt.get("duration") or 0)
            position = max(0.0, min(float(position or 0), duration)) if duration else max(0.0, float(position or 0))

            if action == "stop":
                yt["playing"] = False
                yt["ts"] = time.time()
                activity.stopped_at = time.time()
            elif action == "play":
                yt["playing"] = True
                yt["ts"] = time.time()
                activity.stopped_at = None
                if position is not None:
                    yt["position"] = position
            elif action == "pause":
                yt["playing"] = False
                if position is not None:
                    yt["position"] = position
                yt["ts"] = time.time()
            elif action == "seek":
                yt["position"] = position
                yt["ts"] = time.time()
            else:
                raise ActivityError("bad_action")
            return activity.public()

    def tick(self, room: str, user_id: int, position: float) -> dict | None:
        """Хост раз в пару секунд сообщает точную позицию — остальные дотягивают."""
        with self._lock:
            activity = self._rooms.get(room, {}).get("youtube")
            if not activity or user_id != activity.host_id:
                return None
            yt = activity.youtube or {}
            if not yt.get("playing"):
                return None
            yt["position"] = max(0.0, float(position))
            yt["ts"] = time.time()
            return {"activity_id": activity.id, "position": yt["position"], "ts": yt["ts"]}

    # ------------------------------------------------------------------ board
    def board_op(self, room: str, op: dict, user_id: int, username: str,
                 *, max_text_len: int) -> dict:
        """Добавляет операцию рисования и возвращает её (нормализованную)."""
        self._check_enabled("board")
        normalized = _normalize_op(op, user_id, max_text_len=max_text_len)
        with self._lock:
            activity = self._get_or_create(room, "board", user_id, username)
            assert activity.ops is not None
            activity.ops.append(normalized)
            if len(activity.ops) > self.max_ops:
                del activity.ops[: len(activity.ops) - self.max_ops]
            return normalized

    def board_undo(self, room: str, user_id: int, username: str) -> dict:
        """Отменяет последнюю операцию пользователя.

        Активность здесь только читается: вызов без открытой доски не должен
        создавать фантомное лобби с новым «хостом».
        """
        self._check_enabled("board")
        with self._lock:
            activity = self._rooms.get(room, {}).get("board")
            if activity is None:
                return {"activity_id": None, "op_id": None}
            assert activity.ops is not None
            for index in range(len(activity.ops) - 1, -1, -1):
                if activity.ops[index].get("user_id") == user_id:
                    removed = activity.ops.pop(index)
                    return {"activity_id": activity.id, "op_id": removed.get("op_id")}
        return {"activity_id": None, "op_id": None}

    # ------------------------------------------------------------------ queries
    def snapshot(self, room: str) -> dict[str, dict]:
        """Все активности канала (без тяжёлых списков операций)."""
        with self._lock:
            activities = self._rooms.get(room, {})
            return {type_: a.public() for type_, a in activities.items()}

    def activity(self, room: str, type_: str) -> Activity | None:
        with self._lock:
            return self._rooms.get(room, {}).get(type_)

    def find(self, activity_id: str) -> Activity | None:
        with self._lock:
            for activities in self._rooms.values():
                for activity in activities.values():
                    if activity.id == activity_id:
                        return activity
        return None

    # ------------------------------------------------------------------ cleanup
    def collect_garbage(self, ttl_hours: float) -> list[str]:
        """Удаляет видео, чей просмотр остановлен дольше TTL назад.

        Возвращает идентификаторы каналов, у которых изменились активности
        (клиентам нужен свежий снимок).
        """
        deadline = time.time() - ttl_hours * 3600
        touched: list[str] = []
        with self._lock:
            for room, activities in list(self._rooms.items()):
                for type_, activity in list(activities.items()):
                    if (
                        type_ == "youtube"
                        and activity.stopped_at is not None
                        and activity.stopped_at <= deadline
                        and (activity.youtube or {}).get("file")
                    ):
                        self._delete_file(Path(activity.youtube["file"]))
                        activity.youtube["file"] = None
                        activity.youtube["status"] = "expired"
                        touched.append(room)
        return touched

    def cleanup_orphan_media(self, ttl_hours: float) -> None:
        """На старте: стираем файлы, которые не принадлежат живым активностям.

        Рестарт сервера теряет список участников, поэтому смотрим на mtime
        файла: если он старше TTL — это мусор от прошлого запуска.
        """
        deadline = time.time() - ttl_hours * 3600
        live_ids = set()
        with self._lock:
            for activities in self._rooms.values():
                for activity in activities.values():
                    live_ids.add(activity.id)
        if not MEDIA_DIR.exists():
            return
        for path in MEDIA_DIR.glob("*.mp4"):
            if path.stem in live_ids:
                continue
            try:
                if path.stat().st_mtime <= deadline:
                    path.unlink()
            except OSError:
                pass

    # ------------------------------------------------------------------ inner
    def _get_or_create(self, room: str, type_: str, user_id: int, username: str) -> Activity:
        room_activities = self._rooms.setdefault(room, {})
        activity = room_activities.get(type_)
        if activity:
            return activity
        activity = Activity(
            id=uuid.uuid4().hex,
            type=type_,
            room=room,
            host_id=user_id,
            host_username=username,
        )
        if type_ == "board":
            activity.ops = []
        room_activities[type_] = activity
        return activity

    @staticmethod
    def _delete_file(path: Path) -> None:
        try:
            if path.exists():
                path.unlink()
        except OSError:
            pass

    def _check_enabled(self, type_: str) -> None:
        # Выключенные активности проверяем через settings, чтобы отключение
        # в админке работало без перезапуска.
        from . import settings as server_settings

        if not server_settings.get("activities.enabled", True):
            raise ActivityError("activities_disabled")
        if type_ == "youtube" and not server_settings.get("youtube.enabled", True):
            raise ActivityError("youtube_disabled")
        if type_ == "board" and not server_settings.get("board.enabled", True):
            raise ActivityError("board_disabled")


def _normalize_op(op: dict, user_id: int, *, max_text_len: int) -> dict:
    """Приводит операцию доски к безопасному виду (без произвольных полей)."""
    op_type = str(op.get("type", ""))
    if op_type not in {"stroke", "text", "clear"}:
        raise ActivityError("bad_op")

    normalized: dict[str, Any] = {"type": op_type, "user_id": user_id, "op_id": uuid.uuid4().hex}

    if op_type == "stroke":
        # Клиент присылает «плоский» список координат [x1, y1, x2, y2, …] —
        # ровно в том виде, в каком рисует canvas
        points = op.get("points")
        if (
            not isinstance(points, list)
            or not points
            or len(points) > 8000
            or len(points) % 2 != 0
        ):
            raise ActivityError("bad_op")
        clean_points: list[float] = []
        for value in points:
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                raise ActivityError("bad_op")
            clean_points.append(round(float(value), 1))
        color = str(op.get("color", "#000000"))
        if not re.match(r"^#[0-9a-fA-F]{3,8}$", color):
            raise ActivityError("bad_op")
        try:
            size = max(1.0, min(float(op.get("size", 4)), 64))
        except (TypeError, ValueError):
            raise ActivityError("bad_op") from None
        mode = "eraser" if op.get("mode") == "eraser" else "brush"
        normalized.update(points=clean_points, color=color, size=size, mode=mode)

    elif op_type == "text":
        text = str(op.get("text", "")).strip()[:max_text_len]
        if not text:
            raise ActivityError("bad_op")
        try:
            x, y = float(op.get("x", 0)), float(op.get("y", 0))
            size = max(8, min(float(op.get("size", 20)), 96))
        except (TypeError, ValueError):
            raise ActivityError("bad_op") from None
        color = str(op.get("color", "#000000"))
        if not re.match(r"^#[0-9a-fA-F]{3,8}$", color):
            raise ActivityError("bad_op")
        normalized.update(x=round(x, 1), y=round(y, 1), text=text, color=color, size=size)

    # clear полей не требует
    return normalized


def _probe_duration(path: Path) -> float | None:
    """Длительность готового файла: ffprobe, если он есть — необязательно."""
    try:
        out = subprocess.run(  # noqa: S603
            ["ffprobe", "-v", "error", "-show_entries", "format=duration",
             "-of", "default=noprint_wrappers=1:nokey=1", str(path)],
            capture_output=True, text=True, timeout=20, check=False,
        )
        return float((out.stdout or "").strip())
    except (OSError, subprocess.SubprocessError, ValueError):
        return None


def start_janitor(manager: ActivityManager, *, interval: float = 60.0) -> None:
    """Фоновая уборка скачанных видео (TTL из настроек)."""

    def loop() -> None:
        from . import settings as server_settings

        while True:
            time.sleep(interval)
            try:
                ttl = float(server_settings.get("youtube.ttl_hours", 3))
                touched = manager.collect_garbage(ttl)
                for room in touched:
                    manager.broadcast("activity_state", {"room": room})
            except Exception:  # noqa: BLE001 — фон не должен падать
                pass

    thread = threading.Thread(target=loop, daemon=True, name="activity-janitor")
    thread.start()


manager = ActivityManager()


def get_manager() -> ActivityManager:
    return manager


def reset_manager() -> None:
    """Чистое состояние между тестами.

    Важно: sockets.py держит ссылку на тот же объект, поэтому реестр
    очищается на месте, а не заменой объекта.
    """
    with manager._lock:  # noqa: SLF001 — то же самое ядро, но для тестов
        manager._rooms.clear()  # noqa: SLF001
