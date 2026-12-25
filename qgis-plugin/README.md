# dsh-qgis-driver (`dsh_qgis_driver`)

> **Attribution.** 本插件的 QGIS 侧（`qgis-plugin/dsh_qgis_driver`）基于原作者
> [yamamoto-ryuzo](https://github.com/yamamoto-ryuzo) 的
> [QGIS Live Harness](https://github.com/yamamoto-ryuzo/qgis_live_harness) 开发
> （上游基线 v0.16.2），遵循 GPL-3.0 许可。
>
> The QGIS side of this plugin is developed from
> [QGIS Live Harness](https://github.com/yamamoto-ryuzo/qgis_live_harness) by
> [yamamoto-ryuzo](https://github.com/yamamoto-ryuzo) (upstream baseline
> v0.16.2), and is released under the GPL-3.0 license.
>
> This repository is maintained independently; changes here are not intended to
> be merged upstream. Copyright in the original work remains with its author.
> See `LICENSE` and `NOTICE` at the repository root.

> **搭配使用.** 该插件可与 `@local/dsh-qgis-driver`（DeepSeek Harness 侧 bundle）
> 组合使用；也可以通过内置 MCP 服务或 REST/JSONL 接口被其他客户端驱动。
>
> **Use it with DSH or any MCP client.** The bundle supplies the high-level
> `qgis_*` tools; other clients can use the MCP endpoint (/mcp), the stdio shim,
> or the REST/JSONL surface directly.

## What it is

A local execution service inside QGIS: it turns the running process into a
control surface that an agent drives. Enable the plugin and it starts; disable
it and it stops. A small **MCP Control Panel** (Plugins > dsh-qgis-driver,
also opened once on first enable) shows the session status and copy-ready
stdio/HTTP MCP configurations.

- **One local service, several clients.** A file-JSONL channel plus a
  `127.0.0.1` server that speaks both REST and MCP Streamable HTTP (/mcp),
  token-authenticated with a per-session token written to a user-only registry
  file. `mcp_stdio.py` bridges stdio MCP clients (Claude Desktop, Codex, etc.)
  over the same file channel. There is no remote mode and no stable API key.
- **MCP tools:** `qgis_pyeval`, `qgis_pyeval_async`, `qgis_pyeval_group`,
  `qgis_task_status`, `qgis_task_cancel`, `qgis_screenshot`, `qgis_status`,
  `qgis_write_lock`, `qgis_audit`.
- **Commands:** `pyeval` (arbitrary Python on the GUI thread, optional
  `timeout`), `pyeval_group` + `task_status` / `task_cancel` (worker pools),
  `screenshot`, `write_lock` (instance write lease), `audit` (read back the
  audit log) and `status`.
- **Two hardening properties the client relies on:** a hard timeout interrupts a
  runaway `pyeval` instead of freezing QGIS, and a single write lease keeps two
  agents from silently overwriting each other's edits.

`pyeval` executes arbitrary Python inside QGIS — the trust boundary is the local
user account.

## Install

Drop `dsh_qgis_driver` into your QGIS profile's `python/plugins` directory and
enable it in *Plugins → Manage and Install Plugins*. The client finds it through
`~/.qgis-live`.

For an MCP client, open **Plugins → dsh-qgis-driver → MCP Control Panel** and
copy either the stdio configuration (`mcp_stdio.py`) or the HTTP configuration
(`http://127.0.0.1:<port>/mcp` with `Authorization: Bearer <token>`).

## Layout

| file | role |
| --- | --- |
| `__init__.py` | plugin entry: start the driver, publish the registry file |
| `mcp_panel.py` | MCP control panel: status + copyable stdio/HTTP/REST configs |
| `mcp_tools.py` | shared MCP tool catalogue (HTTP endpoint + stdio shim) |
| `mcp_stdio.py` | standalone STDIO MCP bridge over the file channel |
| `live_driver.py` | command loop, task registry, write lease, audit log |
| `http_api.py` | local REST + MCP Streamable HTTP surface over the same command types |
| `profile_store.py` | shared profile-directory resolution |
| `layer_org.py`, `scale_style.py` | layer organization / scale styling services |

## License

GPL-3.0, inherited from the upstream project.
