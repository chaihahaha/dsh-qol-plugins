"""Report the files a Python process writes, for the `bash-history` plugin.

`site` imports this module during interpreter startup when its directory is on
`sys.path`, so every `python` the harness runs reports its writes without the
script being modified and without the command text being parsed. Recording is
active only while `DSH_TRACE_FILE` names an output file; without it this module
installs nothing.

Writes are observed at the Python file API: `open`, `io.open`, `os.open`,
`os.mkdir`, `os.makedirs`, `os.rename`, `os.replace`, `os.link`, `os.symlink`,
and `shutil.copyfile`/`copy`/`copy2`/`move`. A write performed inside a C
extension never reaches Python, so the plugin's directory watcher reports those
instead.

The module must never disturb the process it observes: every hook swallows its
own failures, and the reporter writes through a file descriptor opened before
any wrapping, so it cannot re-enter a hooked function.
"""

import builtins
import importlib.util
import io
import json
import os
import os.path
import sys
import threading

_TRACE = os.environ.get("DSH_TRACE_FILE")

#: Most paths one process may report, bounding the trace file.
_MAX_PATHS = 512

#: Modes that can create or truncate a file.
_WRITE_MODE_CHARS = frozenset("wax+")

#: `os.open` flags that can create or modify a file.
_WRITE_FLAGS = os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_APPEND | os.O_TRUNC

_fd = None
_emitted = set()
_MISSING = object()
#: Reentrancy guard for the reporting path, per thread so concurrent writes in
#: different threads are not silently dropped while another thread reports.
_local = threading.local()


def _restore_shadowed():
    """Run a `sitecustomize` this module shadows, so a user copy still applies."""
    here = os.path.dirname(os.path.realpath(__file__))
    target = None
    for entry in list(sys.path):
        directory = os.path.realpath(entry or os.curdir)
        if directory == here:
            continue
        candidate = os.path.join(directory, "sitecustomize.py")
        if os.path.isfile(candidate):
            target = candidate
            break
    if target is None:
        return
    saved = sys.modules.pop("sitecustomize", None)
    try:
        # Loading the file directly, instead of importing the name again, avoids
        # finding this module a second time while the hook directory is still
        # first on sys.path. A plain `__import__("sitecustomize")` would recurse
        # until the recursion limit and leave one trace descriptor open per
        # level.
        spec = importlib.util.spec_from_file_location("sitecustomize", target)
        if spec is None or spec.loader is None:
            if saved is not None:
                sys.modules["sitecustomize"] = saved
            return
        module = importlib.util.module_from_spec(spec)
        sys.modules["sitecustomize"] = module
        spec.loader.exec_module(module)
    except Exception:
        if saved is not None:
            sys.modules["sitecustomize"] = saved
        else:
            sys.modules.pop("sitecustomize", None)


def _as_path(value):
    """Return a text path for a file argument, or `None` for a descriptor."""
    try:
        if isinstance(value, int):
            return None
        if isinstance(value, bytes):
            return value.decode("utf-8", "replace")
        path = os.fspath(value)
        if isinstance(path, bytes):
            return path.decode("utf-8", "replace")
        return path if isinstance(path, str) else None
    except Exception:
        return None


def _emit(path):
    """Append one absolute path to the trace file, ignoring every failure."""
    if getattr(_local, "inside", False) or _fd is None or len(_emitted) >= _MAX_PATHS:
        return
    _local.inside = True
    try:
        absolute = os.path.abspath(path)
        if absolute in _emitted:
            return
        _emitted.add(absolute)
        line = json.dumps({"p": absolute}, ensure_ascii=False) + "\n"
        os.write(_fd, line.encode("utf-8", "replace"))
    except Exception:
        pass
    finally:
        _local.inside = False


class _TracedCallable:
    """A reporting wrapper that never binds as a method on a class.

    The standard library copies these builtins onto classes, e.g.
    `pathlib._NormalAccessor.open = io.open` on Python <= 3.10. A plain
    function assigned there becomes a descriptor: accessing it through an
    instance binds the accessor as an extra leading argument, turning `mode`
    into a `PosixPath` and raising `TypeError` inside `torch`/`pathlib`.
    Builtin functions do not bind; this callable keeps that property.
    """

    def __init__(self, original, report, name):
        self._original = original
        self._report = report
        self._dsh_traced = True
        self.__wrapped__ = original
        self.__name__ = getattr(original, "__name__", name)
        self.__doc__ = getattr(original, "__doc__", None)
        self.__qualname__ = getattr(original, "__qualname__", self.__name__)
        self.__module__ = getattr(original, "__module__", None)

    def __call__(self, *args, **kwargs):
        result = self._original(*args, **kwargs)
        try:
            for path in self._report(args, kwargs):
                _emit(path)
        except Exception:
            pass
        return result

    def __get__(self, instance, owner=None):
        # Kept for callers that inspect the descriptor protocol directly.
        return self


def _install(module, name, report):
    """Replace one module attribute with a reporting wrapper."""
    original = getattr(module, name, None)
    if original is None or getattr(original, "_dsh_traced", False):
        return None
    wrapper = _TracedCallable(original, report, name)
    setattr(module, name, wrapper)
    return wrapper


def _argument(args, kwargs, index, *names):
    """Read a positional or keyword argument, returning `_MISSING` when absent."""
    if len(args) > index:
        return args[index]
    for name in names:
        if name in kwargs:
            return kwargs[name]
    return _MISSING


def _fd_directory(fd):
    """Resolve an open directory descriptor to its absolute path when possible."""
    if not isinstance(fd, int) or isinstance(fd, bool) or fd < 0:
        return None
    try:
        if sys.platform == "darwin":
            import fcntl
            buffer = bytearray(1024)
            result = fcntl.fcntl(fd, fcntl.F_GETPATH, buffer)
            raw = result if isinstance(result, bytes) else bytes(buffer)
            text = raw.split(b"\0", 1)[0].decode("utf-8", "replace")
            if text:
                return text
        else:
            target = os.readlink(f"/proc/self/fd/{fd}")
            if target.startswith("/"):
                return target
    except Exception:
        pass
    return None


def _path_at(args, kwargs, index, names, dir_fd_names=()):
    """Resolve one path argument, honoring a keyword `dir_fd` when given."""
    value = _argument(args, kwargs, index, *names)
    if value is _MISSING:
        return None
    path = _as_path(value)
    if path is None:
        return None
    if not os.path.isabs(path) and dir_fd_names:
        for name in dir_fd_names:
            if name in kwargs:
                dir_fd = kwargs[name]
                if dir_fd is not None:
                    base = _fd_directory(dir_fd)
                    if base is not None:
                        path = os.path.join(base, path)
                break
    return path


def _open_report(args, kwargs):
    """Report the target of `open`/`io.open` when the mode can write."""
    path = _path_at(args, kwargs, 0, ("file",))
    if path is None:
        return ()
    mode = _argument(args, kwargs, 1, "mode")
    if mode is _MISSING:
        mode = "r"
    if not isinstance(mode, str) or not (_WRITE_MODE_CHARS & set(mode)):
        return ()
    return (path,)


def _os_open_report(args, kwargs):
    """Report the target of `os.open` when the flags can create or modify."""
    path = _path_at(args, kwargs, 0, ("path",), ("dir_fd",))
    if path is None:
        return ()
    flags = _argument(args, kwargs, 1, "flags")
    if flags is _MISSING:
        flags = 0
    if not isinstance(flags, int) or not (flags & _WRITE_FLAGS):
        return ()
    return (path,)


def _mkdir_report(args, kwargs):
    """Report the directory argument of `os.mkdir`."""
    path = _path_at(args, kwargs, 0, ("path",), ("dir_fd",))
    return () if path is None else (path,)


def _makedirs_report(args, kwargs):
    """Report the directory argument of `os.makedirs`."""
    path = _path_at(args, kwargs, 0, ("name",))
    return () if path is None else (path,)


def _rename_report(args, kwargs):
    """Report the destination argument of `os.rename`/`os.replace`."""
    path = _path_at(args, kwargs, 1, ("dst",), ("dst_dir_fd",))
    return () if path is None else (path,)


def _link_report(args, kwargs):
    """Report the destination argument of `os.link`."""
    path = _path_at(args, kwargs, 1, ("dst",), ("dst_dir_fd",))
    return () if path is None else (path,)


def _symlink_report(args, kwargs):
    """Report the link path argument of `os.symlink`."""
    path = _path_at(args, kwargs, 1, ("dst",), ("dir_fd",))
    return () if path is None else (path,)


def _copy_report(args, kwargs):
    """Report the destination argument of a `shutil` copy/move call."""
    path = _path_at(args, kwargs, 1, ("dst",))
    return () if path is None else (path,)


def _activate():
    """Open the trace file and install every hook, or do nothing."""
    global _fd
    if not _TRACE:
        return
    try:
        # The harness pre-creates the trace file for each command. Opening
        # without O_CREAT keeps a long-lived child (such as a tmux pane) that
        # inherited a stale DSH_TRACE_FILE from recreating an orphan after the
        # parent removed it.
        _fd = os.open(_TRACE, os.O_WRONLY | os.O_APPEND)
    except Exception:
        _fd = None
        return
    original_open = builtins.open
    open_wrapper = _install(builtins, "open", _open_report)
    if open_wrapper is not None and getattr(io, "open", None) is original_open:
        # `io.open is open` before wrapping; keep them the same object so an
        # alias copied onto a class (pathlib) sees the non-binding wrapper.
        io.open = open_wrapper
    else:
        _install(io, "open", _open_report)
    _install(os, "open", _os_open_report)
    _install(os, "mkdir", _mkdir_report)
    _install(os, "makedirs", _makedirs_report)
    _install(os, "rename", _rename_report)
    _install(os, "replace", _rename_report)
    _install(os, "link", _link_report)
    _install(os, "symlink", _symlink_report)
    try:
        import shutil
    except Exception:
        return
    for name in ("copyfile", "copy", "copy2", "move"):
        _install(shutil, name, _copy_report)


_restore_shadowed()
_activate()
