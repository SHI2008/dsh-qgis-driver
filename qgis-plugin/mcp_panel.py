# SPDX-License-Identifier: GPL-3.0-or-later
# Based on QGIS Live Harness by yamamoto-ryuzo (GPL-3.0); modified.
"""MCP control panel for dsh_qgis_driver.

Opened from Plugins > dsh-qgis-driver > MCP Control Panel (and once on first
enable). It shows the live session status plus copy-ready MCP stdio/HTTP
configurations and the REST example.
"""

import json
import os
import shutil
import subprocess

try:
    from .mcp_tools import TOOLS
except ImportError:  # imported as a standalone module from the plugin dir
    from mcp_tools import TOOLS


def _tr(s):
    try:
        from qgis.PyQt.QtCore import QCoreApplication
        return QCoreApplication.translate("dsh_qgis_driver", s)
    except Exception:
        return s


def _node_exe():
    """Node.js executable for the 10-tool MCP stdio bridge (mcp-server.mjs)."""
    explicit = os.environ.get("QGIS_MCP_NODE", "").strip()
    if explicit:
        return explicit
    for name in ("node", "node.exe"):
        found = shutil.which(name)
        if found:
            return found
    return "node"


def _is_electron_node(exe):
    """True when the executable is an Electron binary that needs Node mode."""
    if os.environ.get("QGIS_MCP_NODE_ELECTRON") == "1":
        return True
    name = os.path.basename(str(exe or "")).lower()
    return "deepseek harness" in name or name in ("electron", "electron.exe")


def _mcp_server_file(plugin_dir):
    """Locate mcp-server.mjs in an installed zip or a repo checkout."""
    explicit = os.environ.get("QGIS_MCP_SERVER", "").strip()
    if explicit and os.path.isfile(explicit):
        return explicit
    for candidate in (
        os.path.join(plugin_dir, "mcp-server.mjs"),
        os.path.join(plugin_dir, "..", "dsh-tools", "mcp-server.mjs"),
    ):
        if os.path.isfile(candidate):
            return os.path.abspath(candidate)
    return os.path.join(plugin_dir, "mcp-server.mjs")


def _node_env(node):
    env = os.environ.copy()
    if _is_electron_node(node):
        env["ELECTRON_RUN_AS_NODE"] = "1"
    return env


def _stdio_config(plugin_dir):
    node = _node_exe()
    server = _mcp_server_file(plugin_dir)
    env = {
        "QGIS_LIVE_PLUGIN": "dsh_qgis_driver",
        "QGIS_MCP_SCOPE": os.environ.get("QGIS_MCP_SCOPE", "write"),
    }
    if _is_electron_node(node):
        # DSH launches QGIS with its own Electron binary as QGIS_MCP_NODE;
        # clients spawning that binary need Electron's Node mode flag.
        env["ELECTRON_RUN_AS_NODE"] = "1"
    if os.environ.get("QGIS_LIVE_REGISTRY"):
        env["QGIS_LIVE_REGISTRY"] = os.environ["QGIS_LIVE_REGISTRY"]
    return json.dumps(
        {"mcpServers": {"qgis-driver": {
            "command": node,
            "args": [server],
            "env": env,
        }}},
        ensure_ascii=False, indent=2)


def _http_config(port, token):
    return json.dumps(
        {"mcpServers": {"qgis-driver": {
            "url": f"http://127.0.0.1:{port}/mcp",
            "headers": {"Authorization": f"Bearer {token}"},
        }}},
        ensure_ascii=False, indent=2)


def _curl_example(port, token):
    return (f'curl.exe -H "Authorization: Bearer {token}" '
            f"http://127.0.0.1:{port}/api/status")


def _plugin_version(plugin_dir):
    try:
        with open(os.path.join(plugin_dir, "metadata.txt"),
                  encoding="utf-8") as f:
            for line in f:
                if line.startswith("version="):
                    return line.split("=", 1)[1].strip()
    except Exception:  # nosec B110  # panel metadata is best-effort
        pass
    return "?"


def _tools_text():
    here = os.path.dirname(os.path.abspath(__file__))
    tools = None
    for candidate in (os.path.join(here, "mcp-tools.json"),
                      os.path.join(here, "..", "dsh-tools", "mcp-tools.json")):
        try:
            with open(candidate, encoding="utf-8") as f:
                tools = json.load(f)
            break
        except Exception:
            tools = None
    if not tools:
        node = _node_exe()
        server = _mcp_server_file(here)
        if os.path.isfile(server):
            try:
                r = subprocess.run(
                    [node, server, "--dump-tools"],
                    capture_output=True, text=True, encoding="utf-8",
                    errors="replace", timeout=20, env=_node_env(node))
                if r.returncode == 0 and r.stdout.strip():
                    loaded = json.loads(r.stdout)
                    if isinstance(loaded, list) and loaded:
                        tools = loaded
            except Exception:
                tools = None
    if not tools:
        tools = TOOLS
    lines = []
    for t in tools:
        props = t.get("inputSchema", {}).get("properties", {}) or {}
        req = t.get("inputSchema", {}).get("required", []) or []
        sig = ", ".join(
            (k + "*" if k in req else k) for k in props) or "(none)"
        lines.append(f"- {t['name']}({sig})\n  {t['description']}")
    return "\n".join(lines)


def build_sections(plugin):
    """Return panel data; no QGIS widgets are created here (easy to test)."""
    plugin_dir = os.path.dirname(os.path.abspath(__file__))
    drv = getattr(plugin, "driver", None)
    reg_dir = os.environ.get(
        "QGIS_LIVE_REGISTRY",
        os.path.join(os.path.expanduser("~"), ".qgis-live"))
    reg_path = getattr(plugin, "_reg_path", None) or os.path.join(
        reg_dir, f"{os.getpid()}-dsh_qgis_driver.json")
    snippets = {"stdio": _stdio_config(plugin_dir), "reg": reg_path}
    fields = {
        "reg": reg_path,
        "livedir": None,
        "token": None,
        "http_port": None,
        "pid": os.getpid(),
        "version": _plugin_version(plugin_dir),
    }
    stdio_block = ("--- " + _tr(
        "MCP client config (Node stdio bridge, same 10 tools as DSH; "
        "auto-discovers this session)")
        + " ---\n" + snippets["stdio"])

    if drv is None:
        status = _tr(
            "The live service is not running. Enable the dsh_qgis_driver "
            "plugin in the QGIS plugin manager, then press Refresh.")
        mcp = status + "\n\n" + stdio_block
        rest = status
    else:
        port = getattr(drv, "http_port", None)
        fields["livedir"] = getattr(drv, "dir", None)
        fields["token"] = getattr(drv, "token", None)
        fields["http_port"] = port
        fields["pid"] = getattr(drv, "pid", os.getpid())
        snippets["livedir"] = fields["livedir"] or ""
        snippets["token"] = fields["token"] or ""
        status = _tr("Live service is running.")
        if port:
            status += f"  http://127.0.0.1:{port}"
            snippets["http"] = _http_config(port, fields["token"])
            snippets["curl"] = _curl_example(port, fields["token"])
            mcp = (
                f"MCP (Streamable HTTP, 10 tools; Node.js 18+ on the QGIS "
                f"host required): http://127.0.0.1:{port}/mcp\n\n"
                + stdio_block + "\n\n--- "
                + _tr("MCP client config (Streamable HTTP)") + " ---\n"
                + snippets["http"])
            rest = (
                f"REST API base: http://127.0.0.1:{port}/api\n"
                f"  GET  /api/status\n"
                f"  GET  /api/tools\n"
                f"  POST /api/pyeval   {{\"code\": \"...\"}}\n"
                f"  POST /api/pyeval_async\n"
                f"  GET  /api/tasks/<id>\n"
                f"  POST /api/screenshot\n"
                f"  POST /api/cmd\n\n--- "
                + _tr("REST example (curl)") + " ---\n"
                + snippets["curl"])
        else:
            mcp = stdio_block
            rest = _tr(
                "(HTTP server is not listening; stdio MCP and the "
                "registry file still work)")
    return {
        "status": status,
        "mcp": mcp,
        "rest": rest,
        "tools": _tools_text(),
        "fields": fields,
        "snippets": snippets,
    }


def show_dialog(plugin):
    """Open (or raise) the non-modal control panel and return it."""
    from qgis.PyQt.QtWidgets import (
        QApplication, QDialog, QHBoxLayout, QLabel, QLineEdit,
        QPlainTextEdit, QPushButton, QTabWidget, QVBoxLayout, QWidget)
    try:
        from qgis.PyQt.QtGui import QFontDatabase
        fixed = QFontDatabase.systemFont(QFontDatabase.SystemFont.FixedFont)
    except Exception:
        fixed = None

    parent = plugin.iface.mainWindow() if getattr(plugin, "iface", None) else None
    dlg = QDialog(parent)
    dlg.setWindowTitle(_tr("dsh-qgis-driver — MCP Control Panel"))
    dlg.resize(760, 620)
    lay = QVBoxLayout(dlg)
    state = {"sections": build_sections(plugin)}

    top = QHBoxLayout()
    top.addWidget(QLabel(_tr("Plugin directory"), dlg))
    dir_edit = QLineEdit(dlg)
    dir_edit.setReadOnly(True)
    dir_edit.setText(os.path.dirname(os.path.abspath(__file__)))
    top.addWidget(dir_edit, 1)
    refresh = QPushButton(_tr("Refresh"), dlg)
    top.addWidget(refresh)
    lay.addLayout(top)

    status_lbl = QLabel(dlg)
    status_lbl.setWordWrap(True)
    lay.addWidget(status_lbl)

    tabs = QTabWidget(dlg)
    lay.addWidget(tabs, 1)
    widgets = {}
    copy_buttons = []

    def _text_tab(key, title, buttons):
        w = QWidget(dlg)
        v = QVBoxLayout(w)
        edit = QPlainTextEdit(w)
        edit.setReadOnly(True)
        if fixed is not None:
            edit.setFont(fixed)
        v.addWidget(edit, 1)
        row = QHBoxLayout()
        row.addStretch(1)
        for label, snippet_key in buttons:
            b = QPushButton(label, w)
            b.clicked.connect(lambda _=False, k=snippet_key: _copy(k))
            row.addWidget(b)
            copy_buttons.append((b, snippet_key))
        v.addLayout(row)
        tabs.addTab(w, title)
        widgets[key] = edit
        return edit

    def _copy(key):
        text = state["sections"].get("snippets", {}).get(key)
        if text:
            QApplication.clipboard().setText(str(text))
            status_lbl.setText(_tr("Copied to clipboard."))
        else:
            status_lbl.setText(_tr(
                "Nothing to copy yet: start the live service, then press Refresh."))

    _text_tab("mcp", "MCP", [
        (_tr("Copy stdio config"), "stdio"),
        (_tr("Copy HTTP config"), "http"),
    ])
    _text_tab("rest", "REST", [
        (_tr("Copy REST example"), "curl"),
        (_tr("Copy token"), "token"),
    ])
    _text_tab("tools", _tr("Tools"), [])
    _text_tab("session", _tr("Session"), [
        (_tr("Copy registry path"), "reg"),
    ])

    def _refresh():
        state["sections"] = build_sections(plugin)
        s = state["sections"]
        status_lbl.setText(s["status"])
        widgets["mcp"].setPlainText(s["mcp"])
        widgets["rest"].setPlainText(s["rest"])
        widgets["tools"].setPlainText(s["tools"])
        f = s["fields"]
        widgets["session"].setPlainText(
            f"version: {f.get('version')}\npid: {f.get('pid')}\n"
            f"http_port: {f.get('http_port')}\n"
            f"live_dir: {f.get('livedir')}\n"
            f"registry: {f.get('reg')}\n"
            f"token: {f.get('token')}\n")
        available = s.get("snippets", {})
        for button, key in copy_buttons:
            button.setEnabled(bool(available.get(key)))

    refresh.clicked.connect(_refresh)
    _refresh()
    plugin._panel = dlg
    try:
        dlg.show()
        dlg.raise_()
        dlg.activateWindow()
    except Exception:
        pass
    return dlg
