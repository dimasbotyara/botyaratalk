"""Серверные настройки botyaratalk: instance/server.json поверх значений по умолчанию.

Зачем: у проекта давно есть config.py с «магией» в коде, и поменять поведение
сервера можно было только правкой исходников. Теперь самое живое собрано в
JSON-файл рядом с БД: лимиты чата, размер голосовой комнаты, активности
(например, YouTube можно выключить целиком) и срок хранения скачанных видео.

Принципы:
* файл читается лениво и перечитывается, если его mtime изменился — правку
  можно вносить руками, без рестарта;
* всё, что сохраняет клиент, проходит валидацию (тип + разумные границы);
* значения по умолчанию живут в ``DEFAULTS`` — их и видит админка, и тесты.
"""

from __future__ import annotations

import json
import os
import threading
from pathlib import Path
from typing import Any

from config import INSTANCE_DIR

# Файл можно переопределить окружением (нужно тестам, чтобы не трогать
# настоящий instance/).
CONFIG_FILE = Path(
    os.environ.get("BOTYARATALK_SERVER_CONFIG", str(INSTANCE_DIR / "server.json"))
)

DEFAULTS: dict[str, dict[str, Any]] = {
    # Секция «server» — читается при старте: менять host/port без рестарта
    # бессмысленно, поэтому в админке они показываются как read-only.
    "server": {
        "host": "0.0.0.0",
        "port": 14098,
        "https": True,
    },
    "chat": {
        "message_max_len": 2000,
        "history_limit": 100,
        "rate_limit_count": 5,
        "rate_limit_window": 2.0,
    },
    "voice": {
        "max_participants": 8,
    },
    "registration": {
        "enabled": True,
    },
    # Активности: общие выключатели и параметры YouTube/доски.
    "activities": {
        "enabled": True,
    },
    "youtube": {
        "enabled": True,
        "max_height": 720,
        "ttl_hours": 3,          # через сколько часов после остановки просмотра удалять видео
        "max_file_mb": 2048,     # предохранитель: гигантские видео не качаем
        "download_timeout": 900,  # сек на скачивание одного видео
    },
    "board": {
        "enabled": True,
        "max_ops": 4000,   # сколько операций рисунка храним (для новых участников)
        "max_text_len": 300,
    },
    # Пустой список = настраивать сервер может любой залогиненный (LAN-режим).
    "admins": [],
}

# Схема валидации: путь -> (тип, минимум, максимум). Для bool тип bool.
_SCHEMA: dict[str, tuple[type, float | None, float | None]] = {
    "server.host": (str, 1, 253),
    "server.port": (int, 1, 65535),
    "server.https": (bool, None, None),
    "chat.message_max_len": (int, 1, 10000),
    "chat.history_limit": (int, 1, 500),
    "chat.rate_limit_count": (int, 1, 1000),
    "chat.rate_limit_window": (float, 0.1, 600),
    "voice.max_participants": (int, 2, 16),
    "registration.enabled": (bool, None, None),
    "activities.enabled": (bool, None, None),
    "youtube.enabled": (bool, None, None),
    "youtube.max_height": (int, 144, 2160),
    "youtube.ttl_hours": (int, 0, 168),
    "youtube.max_file_mb": (int, 1, 65536),
    "youtube.download_timeout": (int, 10, 7200),
    "board.enabled": (bool, None, None),
    "board.max_ops": (int, 10, 100000),
    "board.max_text_len": (int, 1, 2000),
}

# Админский список не часть схемы-чисел, но валидируется отдельно.
_ADMIN_MAX = 50

_lock = threading.RLock()
_cache: dict[str, Any] | None = None
_cache_mtime: float = -1.0


class SettingsError(ValueError):
    """Некорректное значение настроек (текст — человекочитаемый, для админки)."""


def _validate(path: str, value: Any) -> Any:
    """Приводит и проверяет одно значение по схеме. Бросает SettingsError."""
    if path not in _SCHEMA:
        raise SettingsError(f"неизвестная настройка: {path}")
    expected, low, high = _SCHEMA[path]

    if expected is bool:
        if not isinstance(value, bool):
            raise SettingsError(f"{path}: ожидается true/false")
        return value

    if expected is int:
        if isinstance(value, bool) or not isinstance(value, int):
            # Числа из JSON могут прийти float — округляем, если это целое
            if isinstance(value, float) and value.is_integer():
                value = int(value)
            else:
                raise SettingsError(f"{path}: ожидается целое число")
    elif expected is float:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise SettingsError(f"{path}: ожидается число")
        value = float(value)
    elif expected is str:
        if not isinstance(value, str):
            raise SettingsError(f"{path}: ожидается строка")

    if low is not None and value < low:
        raise SettingsError(f"{path}: минимум {low}")
    if high is not None and value > high:
        raise SettingsError(f"{path}: максимум {high}")
    return value


def _flatten(patch: dict[str, Any], prefix: str = "") -> dict[str, Any]:
    """``{"chat": {"history_limit": 50}}`` → ``{"chat.history_limit": 50}``."""
    flat: dict[str, Any] = {}
    for key, value in (patch or {}).items():
        path = f"{prefix}{key}"
        if isinstance(value, dict):
            flat.update(_flatten(value, prefix=path + "."))
        else:
            flat[path] = value
    return flat


def _merge_defaults(stored: dict[str, Any]) -> dict[str, Any]:
    """Дефолты, поверх которых лежит то, что нашлось в файле (глубоко)."""
    merged = json.loads(json.dumps(DEFAULTS))  # глубокая копия без сюрпризов
    for section, values in (stored or {}).items():
        if isinstance(values, dict) and isinstance(merged.get(section), dict):
            merged[section].update(values)
        else:
            merged[section] = values
    return merged


def load(*, force: bool = False) -> dict[str, Any]:
    """Читает настройки (с кешем по mtime). Всегда возвращает полную конфигурацию.

    Битый/частично записанный файл не должен ронять сервер: логируем и
    продолжаем на дефолтах.
    """
    global _cache, _cache_mtime

    with _lock:
        try:
            mtime = CONFIG_FILE.stat().st_mtime
        except OSError:
            mtime = -1.0

        if not force and _cache is not None and mtime == _cache_mtime:
            return _cache

        stored: dict[str, Any] = {}
        if mtime >= 0:
            try:
                stored = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
                if not isinstance(stored, dict):
                    stored = {}
            except (OSError, json.JSONDecodeError) as error:
                print(f"botyaratalk: не удалось прочитать {CONFIG_FILE}: {error}")

        _cache = _merge_defaults(stored)
        _cache_mtime = mtime
        return _cache


def save(patch: dict[str, Any]) -> dict[str, Any]:
    """Валидирует патч, сохраняет его в файл и возвращает полную конфигурацию.

    В файл попадает только сам патч (не вся конфигурация): после добавления
    новых настроек в DEFAULTS старый файл не «замораживает» старые значения.
    """
    global _cache, _cache_mtime

    flat = _flatten(patch)
    if not flat:
        raise SettingsError("пустой патч настроек")

    # admins — отдельная история: список ников, а не значение из схемы-чисел
    admins = flat.pop("admins", None)

    validated = {path: _validate(path, value) for path, value in flat.items()}

    if admins is not None:
        if not isinstance(admins, list) or len(admins) > _ADMIN_MAX:
            raise SettingsError("admins: ожидается список (до 50 ников)")
        if any(not isinstance(item, str) or not item.strip() for item in admins):
            raise SettingsError("admins: элементы — непустые строки")
        validated["admins"] = [item.strip() for item in admins]

    with _lock:
        stored = _read_stored()
        for path, value in validated.items():
            section, _, key = path.rpartition(".")
            if not section:
                # Настройка верхнего уровня (пока это только admins)
                stored[path] = value
            else:
                stored.setdefault(section, {})[key] = value

        try:
            CONFIG_FILE.parent.mkdir(parents=True, exist_ok=True)
            tmp = CONFIG_FILE.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(stored, ensure_ascii=False, indent=2), encoding="utf-8")
            tmp.replace(CONFIG_FILE)
        except OSError as error:
            raise SettingsError(f"не удалось записать {CONFIG_FILE}: {error}") from error

        _cache = None
        _cache_mtime = -1.0
        return load(force=True)


def _read_stored() -> dict[str, Any]:
    try:
        stored = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
        return stored if isinstance(stored, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def get(path: str, default: Any = None) -> Any:
    """Точка доступа для рантайма: ``get("youtube.ttl_hours")``."""
    node: Any = load()
    for part in path.split("."):
        if not isinstance(node, dict) or part not in node:
            return default
        node = node[part]
    return node


def is_admin(username: str | None) -> bool:
    """Правка серверных настроек: список admins пуст → любой залогиненный."""
    admins = get("admins", [])
    if not admins:
        return True
    return bool(username) and username in admins


def public_flags() -> dict[str, bool]:
    """Флаги, которые видны всем клиентам (спрятать недоступное в UI)."""
    activities = get("activities.enabled", True)
    return {
        "activities": bool(activities),
        "youtube": bool(activities and get("youtube.enabled", True)),
        "board": bool(activities and get("board.enabled", True)),
    }


def apply_to_app(app) -> None:
    """Применяет настройки к живому приложению (при старте и после правки).

    Часть настроек приложению нужна через app.config (чат, голос), часть —
    напрямую через get() (активности). Здесь синхронизируем первое.
    """
    app.config["MESSAGE_MAX_LEN"] = int(get("chat.message_max_len"))
    app.config["HISTORY_LIMIT"] = int(get("chat.history_limit"))
    app.config["MESSAGE_RATE_LIMIT"] = (
        int(get("chat.rate_limit_count")),
        float(get("chat.rate_limit_window")),
    )

    # Голосовой лимит живёт в реестре signaling; импортируем лениво,
    # чтобы settings не зависел от sockets.
    try:
        from .sockets import registry

        registry.max_participants = int(get("voice.max_participants"))
    except ImportError:  # pragma: no cover — вне фабрики приложения
        pass


def init_settings(app) -> dict[str, Any]:
    """Загружает настройки и накладывает их на приложение. Возвращает их же."""
    settings = load()
    apply_to_app(app)
    return settings


def reset_cache() -> None:
    """Сброс кеша между тестами."""
    global _cache, _cache_mtime
    with _lock:
        _cache = None
        _cache_mtime = -1.0
