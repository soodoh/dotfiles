"""Safe filesystem traversal, symlink guards, and unreadable-path warnings."""

from __future__ import annotations

import errno
import os
import stat
from collections.abc import Callable, Iterator
from pathlib import Path

IGNORED_DIR_NAMES = {"_Index", "Original Downloads"}

WarningRecorder = Callable[[Path, OSError], None]


class ErrorTracker:
    """Wrap an optional WarningRecorder while recording whether any error occurred."""

    def __init__(self, on_error: WarningRecorder | None = None) -> None:
        self._on_error = on_error
        self.had_error = False

    def __call__(self, target: Path, exc: OSError) -> None:
        self.had_error = True
        if self._on_error is not None:
            self._on_error(target, exc)


def format_warning(
    base: Path,
    target: Path,
    exc: OSError,
    *,
    prefix: str | None = None,
) -> str:
    try:
        rel = target.relative_to(base).as_posix()
        if rel == ".":
            label = prefix or base.name or str(base)
        else:
            label = f"{prefix}/{rel}" if prefix else rel
    except ValueError:
        label = str(target)
    detail = exc.strerror or str(exc)
    return f"unreadable path '{label}': {detail}"


def make_warning_recorder(
    base: Path,
    warnings: set[str],
    *,
    prefix: str | None = None,
) -> WarningRecorder:
    def _record(target: Path, exc: OSError) -> None:
        warnings.add(format_warning(base, target, exc, prefix=prefix))

    return _record


def is_dir_entry(
    path: Path,
    *,
    allow_symlink: bool = False,
    on_error: WarningRecorder | None = None,
) -> bool:
    try:
        st = path.stat() if allow_symlink else path.lstat()
    except OSError as exc:
        if on_error is not None and exc.errno not in (errno.ENOENT, errno.ENOTDIR):
            on_error(path, exc)
        return False
    return stat.S_ISDIR(st.st_mode)


def stat_regular_file(
    path: Path,
    on_error: WarningRecorder | None = None,
) -> os.stat_result | None:
    try:
        st = path.lstat()
    except OSError as exc:
        if on_error is not None and exc.errno not in (errno.ENOENT, errno.ENOTDIR):
            on_error(path, exc)
        return None
    return st if stat.S_ISREG(st.st_mode) else None


def is_regular_file(
    path: Path,
    on_error: WarningRecorder | None = None,
) -> bool:
    return stat_regular_file(path, on_error=on_error) is not None


def make_walk_error_handler(
    fallback_dir: Path,
    on_error: WarningRecorder | None,
) -> Callable[[OSError], None]:
    def _handle_walk_error(exc: OSError) -> None:
        if on_error is not None:
            target = Path(exc.filename) if exc.filename else fallback_dir
            on_error(target, exc)

    return _handle_walk_error


def visible_subdirs(
    current: Path,
    dirnames: list[str],
    on_error: WarningRecorder | None = None,
) -> list[str]:
    return sorted(
        d
        for d in dirnames
        if not d.startswith(".")
        and d not in IGNORED_DIR_NAMES
        and is_dir_entry(current / d, on_error=on_error)
    )


def walk_visible_paths(
    directory: Path,
    on_error: WarningRecorder | None = None,
) -> Iterator[Path]:
    for dirpath, dirnames, filenames in os.walk(
        directory, onerror=make_walk_error_handler(directory, on_error)
    ):
        current_dir = Path(dirpath)
        dirnames[:] = visible_subdirs(current_dir, dirnames, on_error=on_error)
        for fname in sorted(filenames):
            if fname.startswith("."):
                continue
            yield current_dir / fname


def walk_regular_files(
    directory: Path,
    on_error: WarningRecorder | None = None,
) -> Iterator[Path]:
    for full in walk_visible_paths(directory, on_error=on_error):
        if is_regular_file(full, on_error=on_error):
            yield full


def iter_files(
    directory: Path,
    root: Path,
    on_error: WarningRecorder | None = None,
) -> list[str]:
    return [
        full.relative_to(root).as_posix()
        for full in walk_regular_files(directory, on_error=on_error)
    ]


def has_any_file_or_error(
    directory: Path,
    on_error: WarningRecorder | None = None,
) -> tuple[bool, bool]:
    tracker = ErrorTracker(on_error)
    found = any(walk_regular_files(directory, on_error=tracker))
    return found, tracker.had_error
