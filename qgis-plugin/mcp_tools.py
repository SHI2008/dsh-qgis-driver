# SPDX-License-Identifier: GPL-3.0-or-later
# Based on QGIS Live Harness by yamamoto-ryuzo (GPL-3.0); modified.
"""MCP tool catalogue shared by the HTTP endpoint and the stdio shim.

The tool names mirror the plugin's command kinds (``qgis_<type>``), so a new
command kind can be exposed without a second schema table. Keep this module
free of QGIS imports: it is also imported by the standalone stdio shim.
"""

PROTOCOL_VERSION = "2025-03-26"
SUPPORTED_PROTOCOLS = ("2025-06-18", "2025-03-26")
SERVER_NAME = "dsh-qgis-driver"
SERVER_VERSION = "0.2.0"


def negotiate_protocol(requested):
    """Pick the MCP protocol revision we can speak for this client.

    Newer clients send 2025-06-18, older ones 2025-03-26. Both use the same
    JSON-RPC tool surface here; unknown future revisions fall back to our own
    revision so the client can decide whether to continue.
    """
    if requested in SUPPORTED_PROTOCOLS:
        return requested
    return PROTOCOL_VERSION

_LOCK_SCHEMA = {
    "type": "object",
    "description": (
        "Optional instance write-lease tag: {owner, ttl, reason}. The call "
        "is refused before dispatch when another owner holds the lease."),
    "properties": {
        "owner": {"type": "string"},
        "ttl": {"type": "number"},
        "reason": {"type": "string"},
    },
    "required": ["owner"],
    "additionalProperties": False,
}

TOOLS = [
    {
        "name": "qgis_pyeval",
        "description": (
            "Run Python inside the running QGIS process on the GUI thread. "
            "The namespace has iface, QgsProject, QgsApplication, driver. "
            "Expressions return their value; statements set `result`. "
            "timeout is a per-call hard limit in seconds; lock optionally "
            "takes the instance write lease."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "code": {"type": "string"},
                "timeout": {"type": "number"},
                "lock": _LOCK_SCHEMA,
            },
            "required": ["code"],
        },
    },
    {
        "name": "qgis_pyeval_async",
        "description": (
            "Submit Python to a worker thread and return a task_id "
            "immediately. Poll it with qgis_task_status or stop it with "
            "qgis_task_cancel."),
        "inputSchema": {
            "type": "object",
            "properties": {"code": {"type": "string"}},
            "required": ["code"],
        },
    },
    {
        "name": "qgis_pyeval_group",
        "description": (
            "Run shards in parallel on the QGIS worker pool. Each task has "
            "{name, code}; max_workers defaults to 4. Returns task ids for "
            "polling with qgis_task_status."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "tasks": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "name": {"type": "string"},
                            "code": {"type": "string"},
                        },
                        "required": ["code"],
                    },
                },
                "max_workers": {"type": "integer"},
            },
            "required": ["tasks"],
        },
    },
    {
        "name": "qgis_task_status",
        "description": (
            "Read an async task's state (queued, running, completed, failed, "
            "killed), result or error, and whether cancel_requested was set."),
        "inputSchema": {
            "type": "object",
            "properties": {"task_id": {"type": "string"}},
            "required": ["task_id"],
        },
    },
    {
        "name": "qgis_task_cancel",
        "description": (
            "Request cancellation of one task or a list. Queued tasks are "
            "dropped immediately; running ones stop at the next checkpoint "
            "or are marked uninterruptible inside C++ Processing."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "task_id": {"type": "string"},
                "task_ids": {
                    "type": "array",
                    "items": {"type": "string"},
                },
            },
        },
    },
    {
        "name": "qgis_screenshot",
        "description": (
            "Capture a PNG of the live map canvas (target=canvas) or the "
            "QGIS main window (target=mainwindow). Requires a visible QGIS "
            "window; returns the image."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": {"type": "string"},
                "target": {
                    "type": "string",
                    "enum": ["canvas", "mainwindow"],
                },
            },
        },
    },
    {
        "name": "qgis_status",
        "description": (
            "Driver diagnostics: pid, http port, calls/errors, busy state, "
            "font count and the current QGIS/project/layer/provider summary."),
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "qgis_write_lock",
        "description": (
            "Inspect or manage the instance write lease. op=status is "
            "read-only; acquire takes owner/reason/ttl; release drops the "
            "owner's lease."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "op": {
                    "type": "string",
                    "enum": ["status", "acquire", "release"],
                },
                "owner": {"type": "string"},
                "reason": {"type": "string"},
                "ttl": {"type": "number"},
            },
            "required": ["op"],
        },
    },
    {
        "name": "qgis_audit",
        "description": (
            "Read the local audit log. op=tail lists recent calls, op=error "
            "lists failures, op=slow lists slow calls; limit and day (YYYY-"
            "MM-DD) filter the result."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "op": {
                    "type": "string",
                    "enum": ["tail", "error", "slow"],
                },
                "limit": {"type": "integer"},
                "day": {"type": "string"},
            },
        },
    },
]

_COMMAND_TYPES = {t["name"]: t["name"][len("qgis_"):] for t in TOOLS}


def tool_command_type(name):
    """MCP tool name -> advertised plugin command kind (None when unknown)."""
    return _COMMAND_TYPES.get(name)


def tools_for(allowed=None):
    """Tool specs filtered by an allowed command-kind set (None = all)."""
    if allowed is None:
        return list(TOOLS)
    return [t for t in TOOLS if tool_command_type(t["name"]) in allowed]
