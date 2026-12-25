#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Based on QGIS Live Harness by yamamoto-ryuzo (GPL-3.0); modified.
"""MCP stdio bridge for dsh_qgis_driver (standard library only).

Point an MCP client at this script and it discovers a running QGIS session
through the registry in ~/.qgis-live (or QGIS_LIVE_REGISTRY) and forwards
tools/call over the plugin's file channel.

    python .../plugins/dsh_qgis_driver/mcp_stdio.py

QGIS_LIVE_PLUGIN overrides the target plugin id (default: dsh_qgis_driver).
QGIS_LIVE_REGISTRY overrides the registry directory.
"""

import base64
import json
import os
import sys
import tempfile
import time

try:
    from mcp_tools import (
        PROTOCOL_VERSION, SERVER_NAME, SERVER_VERSION, TOOLS,
        negotiate_protocol,
    )
except ImportError:  # imported as part of the plugin package
    from .mcp_tools import (
        PROTOCOL_VERSION, SERVER_NAME, SERVER_VERSION, TOOLS,
        negotiate_protocol,
    )

REG_DIR = os.environ.get(
    "QGIS_LIVE_REGISTRY",
    os.path.join(os.path.expanduser("~"), ".qgis-live"),
)
TARGET_PLUGIN = os.environ.get("QGIS_LIVE_PLUGIN", "dsh_qgis_driver")
TIMEOUT = float(os.environ.get("QGIS_LIVE_STDIO_TIMEOUT", "180"))
POLL = 0.05

_session = f"mcp{os.getpid()}"
_seq = 0
_live_dir = None
_token = None
_tool_names = {t["name"] for t in TOOLS}


def _pid_alive(pid):
    """Best-effort liveness check for a registry entry's QGIS process."""
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return True
    if pid <= 0:
        return True
    if os.name == "nt":
        try:
            import ctypes
            from ctypes import wintypes
            # Query only; unlike os.kill(pid, 0) on Windows this cannot signal
            # the target. A live process still has STILL_ACTIVE (259).
            handle = ctypes.windll.kernel32.OpenProcess(
                0x1000, False, pid)
            if not handle:
                return False
            try:
                code = wintypes.DWORD()
                if not ctypes.windll.kernel32.GetExitCodeProcess(
                        handle, ctypes.byref(code)):
                    return False
                return code.value == 259
            finally:
                ctypes.windll.kernel32.CloseHandle(handle)
        except Exception:
            return True
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def _err(msg):
    sys.stderr.write(f"[mcp_stdio] {msg}\n")
    sys.stderr.flush()


def _entry_token(entry, live_dir):
    t = entry.get("token")
    if t:
        return t
    try:
        with open(os.path.join(live_dir, "token"), encoding="ascii") as f:
            return f.read().strip() or None
    except Exception:
        return None


def _send(live_dir, cmd, token=None, timeout=TIMEOUT):
    cmd_path = os.path.join(live_dir, "commands.jsonl")
    res_path = os.path.join(live_dir, "results.jsonl")
    if token:
        cmd["token"] = token
    os.makedirs(live_dir, exist_ok=True)
    with open(cmd_path, "a", encoding="utf-8") as f:
        f.write(json.dumps(cmd, ensure_ascii=False) + "\n")
    deadline = time.time() + timeout
    while time.time() < deadline:
        if os.path.exists(res_path):
            try:
                with open(res_path, encoding="utf-8") as f:
                    for line in f:
                        try:
                            obj = json.loads(line)
                        except Exception:
                            continue
                        if obj.get("id") == cmd["id"]:
                            return obj
            except OSError:
                pass
        time.sleep(POLL)
    return {"id": cmd["id"], "error": f"timeout ({timeout}s)"}


def _probe(live_dir, token):
    try:
        return _send(live_dir, {"id": f"{_session}-{_next_id()}",
                                "type": "pyeval", "code": "1"},
                     token=token, timeout=5.0).get("result") == 1
    except Exception:
        return False


def _find_live_dir():
    if not os.path.isdir(REG_DIR):
        return None
    cands = []
    for name in os.listdir(REG_DIR):
        if not name.endswith(".json"):
            continue
        try:
            with open(os.path.join(REG_DIR, name), encoding="utf-8") as f:
                e = json.load(f)
            if e.get("live_dir") and e.get("plugin_id") == TARGET_PLUGIN:
                if e.get("pid") and not _pid_alive(e.get("pid")):
                    continue
                cands.append(e)
        except Exception:  # nosec B110  # a broken registry file is skipped
            pass
    cands.sort(key=lambda e: (
        e.get("plugin_id") != TARGET_PLUGIN, -e.get("started", 0)))
    for e in cands:
        d = e["live_dir"]
        tok = _entry_token(e, d)
        if _probe(d, tok):
            return d, tok
    return None


def _resolve():
    global _live_dir, _token
    if _live_dir is None:
        found = _find_live_dir()
        if found:
            _live_dir, _token = found
    return _live_dir is not None


def _next_id():
    global _seq
    _seq += 1
    return f"{_session}-{_seq}"


def _tool_call(name, args):
    global _live_dir, _token
    if not _resolve():
        return {"content": [{"type": "text", "text":
                             "no live dsh_qgis_driver "
                             f"(registry: {REG_DIR})"}],
                "isError": True}
    if not (isinstance(name, str) and name.startswith("qgis_")):
        return {"content": [{"type": "text", "text": f"unknown tool: {name}"}],
                "isError": True}
    if name not in _tool_names:
        return {"content": [{"type": "text", "text": f"unknown tool: {name}"}],
                "isError": True}
    if not isinstance(args, dict):
        return {"content": [{"type": "text",
                             "text": "arguments must be an object"}],
                "isError": True}
    cmd = {"id": _next_id(), "type": name[len("qgis_"):]}
    cmd.update({k: v for k, v in args.items() if v is not None})
    if name == "qgis_screenshot" and not cmd.get("path"):
        cmd["path"] = os.path.join(
            tempfile.gettempdir(), f"qgis-shot-{_seq}.png")
    rep = _send(_live_dir, cmd, token=_token)
    if rep.get("error") == "unauthorized":
        _live_dir = _token = None
        if _resolve():
            rep = _send(_live_dir, cmd, token=_token)
    if name == "qgis_screenshot" and "error" not in rep:
        try:
            with open(rep["result"], "rb") as f:
                return {"content": [{
                    "type": "image",
                    "data": base64.b64encode(f.read()).decode("ascii"),
                    "mimeType": "image/png",
                }]}
        except Exception as e:
            rep = {"error": repr(e)}
    if "error" in rep:
        return {"content": [{"type": "text", "text": str(rep["error"])}],
                "isError": True}
    v = rep.get("result")
    text = v if isinstance(v, str) else json.dumps(v, ensure_ascii=False,
                                                    indent=2)
    return {"content": [{"type": "text", "text": text}]}


def _handle(msg):
    method = msg.get("method", "")
    mid = msg.get("id")
    if method == "initialize":
        return {
            "jsonrpc": "2.0", "id": mid,
            "result": {
                "protocolVersion": negotiate_protocol(
                    (msg.get("params") or {}).get("protocolVersion")),
                "capabilities": {"tools": {}},
                "serverInfo": {"name": SERVER_NAME,
                               "version": SERVER_VERSION},
                "instructions": (
                    "Live QGIS on this machine. Call qgis_status first. "
                    "qgis_pyeval runs PyQGIS on the GUI thread; "
                    "qgis_screenshot needs a visible QGIS window."),
            },
        }
    if method == "ping":
        return {"jsonrpc": "2.0", "id": mid, "result": {}}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": mid,
                "result": {"tools": TOOLS}}
    if method == "tools/call":
        p = msg.get("params") or {}
        return {"jsonrpc": "2.0", "id": mid,
                "result": _tool_call(p.get("name"),
                                     p.get("arguments") or {})}
    return {"jsonrpc": "2.0", "id": mid,
            "error": {"code": -32601,
                      "message": f"method not found: {method}"}}


def main():
    _err(f"started. registry={REG_DIR} target={TARGET_PLUGIN}")
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except Exception:
            continue
        if not isinstance(msg, dict):
            continue
        if msg.get("method", "").startswith("notifications/") or "id" not in msg:
            continue
        try:
            resp = _handle(msg)
        except Exception as e:
            resp = {"jsonrpc": "2.0", "id": msg.get("id"),
                    "error": {"code": -32603, "message": repr(e)}}
        sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
