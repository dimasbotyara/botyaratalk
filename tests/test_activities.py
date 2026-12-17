"""Активности: лобби, права хоста, доска, медиа-эндпоинт, конфиги, уборка."""

from __future__ import annotations

import time
from unittest import mock

import pytest

from app import settings as server_settings
from app.activities import ActivityError, manager
from app.sockets import get_registry


def _voice_join(sio_client, slug="channel-1", room_slug="channel-1"):
    sio_client.emit("voice_join", {"room": room_slug})


def _get_events(sio_client, event):
    return [e["args"][0] for e in sio_client.get_received() if e.get("name") == event]


# -------------------------------------------------------------------- лобби
def test_activity_join_requires_voice(socket_authed, app):
    sio, user = socket_authed("alice1")
    sio.emit("activity_join", {"room": "channel-1", "type": "board"})
    _get_events(sio, "activity_join")
    # Ответ ошибкой проверить через get_received сложно, поэтому просто
    # удостоверяемся: активность не создалась
    assert manager.snapshot("channel-1") == {}

    _voice_join(sio)
    sio.get_received()  # вычистим room_state и прочее
    sio.emit("activity_join", {"room": "channel-1", "type": "board"})
    snapshot = manager.snapshot("channel-1")
    assert "board" in snapshot
    assert snapshot["board"]["host_id"] == user["id"]
    assert snapshot["board"]["participants"][0]["username"] == "alice1"


def test_activity_leave_closes_empty_lobby(socket_authed):
    sio, _ = socket_authed("bob")
    _voice_join(sio)
    sio.get_received()
    sio.emit("activity_join", {"room": "channel-1", "type": "board"})
    assert "board" in manager.snapshot("channel-1")
    sio.emit("activity_leave", {"room": "channel-1", "type": "board"})
    assert manager.snapshot("channel-1") == {}


def test_disconnected_user_leaves_activity(socket_authed, app):
    sio, user = socket_authed("carol")
    _voice_join(sio)
    sio.get_received()
    sio.emit("activity_join", {"room": "channel-1", "type": "board"})
    assert "board" in manager.snapshot("channel-1")
    sio.disconnect()
    assert manager.snapshot("channel-1") == {}


# -------------------------------------------------------------------- youtube
def test_youtube_url_validation(socket_authed):
    sio, _ = socket_authed("dave")
    _voice_join(sio)
    sio.get_received()

    with mock.patch.object(manager, "_download"):
        sio.emit("youtube_set_url", {"room": "channel-1", "url": "https://evil.example.com/x"})
        assert manager.snapshot("channel-1") == {}  # не youtube — лобби не создаём

        sio.emit("youtube_set_url", {"room": "channel-1", "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ"})
        snapshot = manager.snapshot("channel-1")
        assert "youtube" in snapshot
        assert snapshot["youtube"]["status"] == "downloading"


def test_youtube_host_only(socket_authed):
    sio1, host = socket_authed("host1")
    sio2, guest = socket_authed("guest1")
    for sio in (sio1, sio2):
        _voice_join(sio)
        sio.get_received()

    with mock.patch.object(manager, "_download"):
        sio1.emit("youtube_set_url", {"room": "channel-1", "url": "https://youtu.be/abcdefghi"})
        sio1.get_received()
        # Гость не хост: и ссылку менять, и управлять нельзя
        sio2.emit("youtube_set_url", {"room": "channel-1", "url": "https://youtu.be/xxxxxxxxx"})
        activity = manager.activity("channel-1", "youtube")
        assert activity.youtube["url"] == "https://youtu.be/abcdefghi"
        sio2.emit("youtube_control", {"room": "channel-1", "action": "play"})
        assert not activity.youtube["playing"]

        # Хост управляет
        activity.youtube["status"] = "ready"
        activity.youtube["duration"] = 100
        sio1.emit("youtube_control", {"room": "channel-1", "action": "play", "position": 10})
        assert activity.youtube["playing"] is True
        assert activity.youtube["position"] == 10


def test_youtube_control_stop_sets_stopped_at(socket_authed):
    sio, user = socket_authed("edward")
    _voice_join(sio)
    sio.get_received()
    manager.join("channel-1", "youtube", user["id"], "edward")
    activity = manager.activity("channel-1", "youtube")
    activity.youtube = {"url": "u", "status": "ready", "file": "/tmp/fake.mp4", "playing": True, "duration": 50}
    assert activity.stopped_at is None
    manager.control("channel-1", "stop", user["id"], None)
    assert activity.stopped_at is not None
    assert activity.youtube["playing"] is False


# -------------------------------------------------------------------- доска
def test_board_ops_normalize_and_broadcast(socket_authed):
    sio1, _ = socket_authed("frank1")
    sio2, _ = socket_authed("frank2")
    for sio in (sio1, sio2):
        _voice_join(sio)
        sio.get_received()
        sio.emit("activity_join", {"room": "channel-1", "type": "board"})
        sio.get_received()

    sio1.emit("board_op", {"room": "channel-1", "op": {
        "type": "stroke", "points": [1, 2, 3, 4], "color": "#ff0000", "size": 3,
    }})
    activity = manager.activity("channel-1", "board")
    assert len(activity.ops) == 1
    op = activity.ops[0]
    assert op["mode"] == "brush"
    assert op["points"] == [1.0, 2.0, 3.0, 4.0]

    # Кривые операции отбрасываются (в том числе «плоский» список нечётной длины)
    for bad in (
        {"type": "hack"},
        {"type": "stroke", "points": "no"},
        {"type": "stroke", "points": [1, 2, 3]},
        {"type": "stroke", "points": [[1, 2], [3, 4]]},  # вложенные пары — не формат клиента
        {"type": "text", "text": ""},
        {"type": "stroke", "points": [1, 2], "color": "javascript:alert(1)"},
    ):
        sio1.emit("board_op", {"room": "channel-1", "op": bad})
    assert len(activity.ops) == 1


def test_board_undo_removes_own_last_op(socket_authed):
    sio1, u1 = socket_authed("user1")
    sio2, u2 = socket_authed("user2")
    for sio in (sio1, sio2):
        _voice_join(sio)
        sio.get_received()
    manager.join("channel-1", "board", u1["id"], "u1")
    manager.join("channel-1", "board", u2["id"], "u2")

    op1 = manager.board_op("channel-1", {"type": "stroke", "points": [0, 0, 1, 1], "color": "#123456", "size": 2}, u1["id"], "u1", max_text_len=100)
    op2 = manager.board_op("channel-1", {"type": "stroke", "points": [2, 2, 3, 3], "color": "#123456", "size": 2}, u2["id"], "u2", max_text_len=100)
    assert len(manager.activity("channel-1", "board").ops) == 2

    result = manager.board_undo("channel-1", u2["id"], "u2")
    assert result["op_id"] == op2["op_id"]
    assert [op["op_id"] for op in manager.activity("channel-1", "board").ops] == [op1["op_id"]]


def test_board_undo_without_lobby_creates_nothing(socket_authed):
    """Undo по несуществующей доске не должен создавать фантомное лобби."""
    sio, _ = socket_authed("undo1")
    _voice_join(sio)
    sio.get_received()
    sio.emit("board_undo", {"room": "channel-1"})
    assert manager.snapshot("channel-1") == {}


def test_board_op_requires_voice(socket_authed):
    """board_op без входа в голосовой канал отклоняется и ничего не пишет."""
    sio, _ = socket_authed("novoice1")
    sio.emit("board_op", {"room": "channel-1", "op": {"type": "stroke", "points": [1, 2]}})
    assert manager.snapshot("channel-1") == {}


def test_board_dot_stroke_accepted(socket_authed):
    """Одна точка (клик кистью) — валидный штрих: клиент шлёт 2 координаты."""
    sio, user = socket_authed("dot1")
    _voice_join(sio)
    sio.get_received()
    manager.join("channel-1", "board", user["id"], "dot1")
    op = manager.board_op(
        "channel-1",
        {"type": "stroke", "points": [10, 20], "color": "#ff0000", "size": 4},
        user["id"], "dot1", max_text_len=300,
    )
    assert op["points"] == [10.0, 20.0]


def test_download_progress_broadcast_is_throttled(monkeypatch, tmp_path):
    """Прогресс скачивания шлётся не чаще пары раз в секунду (антифлуд)."""
    from app import activities as activities_module

    mgr = activities_module.ActivityManager()
    events: list[str] = []
    mgr.broadcast = lambda event, payload: events.append(event)

    mgr.join("channel-thr", "youtube", 1, "thr")
    activity = mgr.activity("channel-thr", "youtube")
    activity.youtube = {"url": "https://youtu.be/abcdefghi", "status": "downloading"}
    target = tmp_path / "thr.mp4"

    class FakeProcess:
        def __init__(self):
            self.stdout = iter(f"[download]  {i}.0% of 10MB\n" for i in range(1, 101))

        def wait(self, timeout=None):
            target.write_bytes(b"\x00" * 16)
            return 0

        def kill(self):
            pass

    monkeypatch.setattr(activities_module.subprocess, "Popen", lambda *a, **k: FakeProcess())
    monkeypatch.setattr(
        activities_module.ActivityManager, "_probe_title",
        staticmethod(lambda url: ("title", 12.0)),
    )
    monkeypatch.setattr(activities_module, "_probe_duration", lambda path: None)

    mgr._download(activity, target, max_height=720, max_file_mb=100, timeout=60)

    # старт + финал ready и лишь единичные прогресс-шлюзы между ними
    assert activity.youtube["status"] == "ready"
    assert events.count("activity_state") <= 4, events


# -------------------------------------------------------------------- конфиги
def test_server_config_requires_auth(client):
    assert client.get("/api/server-config").status_code == 401


def test_server_config_admins_list(client, auth_helper, server_settings_file):
    auth_helper("admin1")
    auth_helper("plain1")

    server_settings.save({"admins": ["admin1"]})

    client.get("/logout")
    from app.auth import login_user
    # plain1 не админ
    with client.session_transaction() as session:
        session.clear()
    client.post("/api/auth/login", json={"username": "plain1", "password": "secret123"})
    assert client.get("/api/server-config").status_code == 403

    client.post("/api/auth/login", json={"username": "admin1", "password": "secret123"})
    response = client.get("/api/server-config")
    assert response.status_code == 200
    assert response.get_json()["settings"]["youtube"]["max_height"] == 720


def test_server_config_patch_validates(client, auth_helper, server_settings_file):
    auth_helper("admin2")
    client.post("/api/auth/login", json={"username": "admin2", "password": "secret123"})

    response = client.patch("/api/server-config", json={"youtube": {"max_height": 99999}})
    assert response.status_code == 400
    assert response.get_json()["error"] == "invalid_setting"

    response = client.patch("/api/server-config", json={"youtube": {"enabled": False}})
    assert response.status_code == 200
    flags = server_settings.public_flags()
    assert flags["youtube"] is False
    # activities.enabled ещё true, но youtube выключен
    assert flags["activities"] is True


def test_disabled_activity_rejected(socket_authed, server_settings_file):
    sio, _ = socket_authed("greta")
    _voice_join(sio)
    sio.get_received()
    server_settings.save({"activities": {"enabled": False}})
    with pytest.raises(ActivityError):
        manager.join("channel-1", "board", 1, "g1")


# -------------------------------------------------------------------- медиа
def test_media_endpoint_auth_and_range(client, auth_helper, tmp_path):
    from app import activities as activities_module

    # Без авторизации — 401 (регистрация сама логинит, поэтому проверяем до неё)
    assert client.get("/api/media/abc123.mp4").status_code == 401
    auth_helper("marta")
    client.post("/api/auth/login", json={"username": "marta", "password": "secret123"})
    video = tmp_path / "abc123.mp4"
    video.write_bytes(b"\x00" * 2048)

    with mock.patch.object(activities_module, "MEDIA_DIR", tmp_path):

        # Чужой файл не выдаём: только *.mp4 из каталога медиа
        assert client.get("/api/media/../secret.key").status_code == 404
        assert client.get("/api/media/nope.mp4").status_code == 404

        response = client.get("/api/media/abc123.mp4")
        assert response.status_code == 200

        # Range-запрос (перемотка в <video>)
        ranged = client.get("/api/media/abc123.mp4", headers={"Range": "bytes=100-199"})
        assert ranged.status_code == 206
        assert len(ranged.data) == 100


# -------------------------------------------------------------------- уборка
def test_collect_garbage_deletes_expired_video(tmp_path):
    from app import activities as activities_module

    manager.join("channel-9", "youtube", 7, "jan")
    activity = manager.activity("channel-9", "youtube")
    fake_file = tmp_path / "x.mp4"
    fake_file.write_bytes(b"data")
    activity.youtube = {"url": "u", "status": "ready", "file": str(fake_file), "playing": False}
    activity.stopped_at = time.time() - 4 * 3600  # 4 часа назад при TTL 3

    with mock.patch.object(activities_module, "MEDIA_DIR", tmp_path):
        touched = manager.collect_garbage(ttl_hours=3)
    assert touched == ["channel-9"]
    assert not fake_file.exists()
    assert activity.youtube["status"] == "expired"


def test_collect_garbage_keeps_recent(tmp_path):
    from app import activities as activities_module

    manager.join("channel-10", "youtube", 8, "jan2")
    activity = manager.activity("channel-10", "youtube")
    fake_file = tmp_path / "y.mp4"
    fake_file.write_bytes(b"data")
    activity.youtube = {"url": "u", "status": "ready", "file": str(fake_file), "playing": False}
    activity.stopped_at = time.time() - 30 * 60  # полчаса назад

    with mock.patch.object(activities_module, "MEDIA_DIR", tmp_path):
        touched = manager.collect_garbage(ttl_hours=3)
    assert touched == []
    assert fake_file.exists()


def test_cleanup_orphan_media(tmp_path):
    from app import activities as activities_module

    old = tmp_path / "old.mp4"
    old.write_bytes(b"data")
    import os

    ancient = time.time() - 5 * 3600
    os.utime(old, (ancient, ancient))

    fresh = tmp_path / "fresh.mp4"
    fresh.write_bytes(b"data")

    with mock.patch.object(activities_module, "MEDIA_DIR", tmp_path):
        manager.cleanup_orphan_media(ttl_hours=3)
    assert not old.exists()
    assert fresh.exists()  # свежий файл не трогаем, вдруг это активная активность


# -------------------------------------------------------------------- джанитор
def test_public_flags_reflect_settings(server_settings_file):
    server_settings.save({"youtube": {"enabled": False}})
    flags = server_settings.public_flags()
    assert flags == {"activities": True, "youtube": False, "board": True}

    server_settings.save({"activities": {"enabled": False}})
    flags = server_settings.public_flags()
    assert flags == {"activities": False, "youtube": False, "board": False}


def test_voice_registry_settings_applied(app, server_settings_file):
    server_settings.save({"voice": {"max_participants": 4}})
    server_settings.apply_to_app(app)
    assert get_registry().max_participants == 4
