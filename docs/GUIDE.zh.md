# dsh-qgis-driver 软件说明

**一句话**：让 DeepSeek Harness（下称 DSH）里运行的智能体直接操作这台机器上真实运行的
QGIS——建图层、配符号、跑 Processing、拼版式、导出 PNG/PDF——用十个 `qgis_*` 工具，
把"写一段 PyQGIS 再跑一遍"的循环压缩成一次工具调用。

---

## 1. 为什么会有这个软件

### 1.1 DSH 没有 GIS 驱动

DSH 自带文件、命令、网页这类通用工具和广泛的插件生态，但没有一个能直接驱动GIS 项目的工具。对 GIS 任务而言，
这一点是致命的：项目里的图层、坐标系、符号、版式都是**进程内的状态**，不是磁盘上的文件。
通用工具只能看到文件，看不到"现在这个 QGIS 里正在发生什么"。

### 1.2 现成的插件为什么不够

GitHub 上能搜到一些 QGIS 与 AI/智能体配合的项目，大致三类：

| 形态 | 它做什么 | 用起来的问题 |
| --- | --- | --- |
| 通用 MCP / JSON-RPC 封装 | 把若干 QGIS 操作包装成一次请求 | 一次调用一个动作，建一张图要几十个来回；每次请求都要重新定位、鉴权、序列化 |
| `qgis_process` 命令行 | 无界面跑一个 Processing 算法 | 只能跑算法，不能建图层、改符号、拼版式；拿不到当前项目 |
| 手写 PyQGIS 脚本 | 自己写 Python 塞进 QGIS | 每改一步就要重写、重跑、重读；一次失误要把整个脚本重来 |

共同点是**协议开销与状态不可见**：模型永远在"猜现在是什么状态"，然后"赌一次写操作"。

### 1.3 结论：做一条专用协议

既然通用协议不合适，就为这件事做一条专用通道：

- **在 QGIS 进程内执行**，所以看到的是真实项目状态，不是文件快照；
- **一条命令一次往返，一个响应带回足够多的状态**（`count/total/truncated`、`extent`、`uuid`、`written_outputs`），让模型不必再补一次"现在呢"；
- **写入有租约、有快照、能回退**，因为 GIS 写操作不可重放；
- **主线程只做必须主线程做的事**，重活丢给工作线程与分片池。

这条协议就是本软件的内核：插件侧一个 HTTP + 文件双通道的执行服务，DSH 侧十个工具 +
三份技能 + 一套护栏。

---

## 2. 它由什么组成

| 产物 | 是什么 | 目录 | 版本线 |
| --- | --- | --- | --- |
| `dsh_qgis_driver` | QGIS 插件：无停靠面板、无菜单、无设置；启用即在后台起服务 | `qgis-plugin/`（约 2.4k 行 Python） | `0.18.x` |
| `dsh-qgis-driver` | DSH bundle：`qgis_*` 工具、权限开关、状态徽标、三份技能 | `dsh-tools/` | `0.1.x-rc` |

两者缺一不可：插件负责"在 QGIS 里干活"，bundle 负责"让模型以正确的方式发起调用"。
安装、发布、版本的完整流程见 [`RELEASING.md`](RELEASING.md) 与 [`PUBLISHING.md`](PUBLISHING.md)。

---

## 3. 工作方式

### 3.1 两层、双通道

```
DSH 智能体
   │  qgis_* 工具调用
   ▼
DSH bundle（tools.js / index.js）
   │  commands.jsonl           ← 文件通道（同机共享目录，最稳）
   │  POST 127.0.0.1:<port>    ← HTTP 通道（带每会话 token）
   ▼
QGIS 插件（live_driver.py，主线程执行）
   │  QgsProject / QgsLayout / processing.run
   ▼
真实的 QGIS 项目
```

- **发现是零配置的**：插件把 `<pid>-dsh_qgis_driver.json`（`host`、`http_port`、
  `token`、`live_dir`、心跳时间）写进 `~/.qgis-live/`；bundle 取最新且心跳在 15 s 内的
  那一条。没有端口、地址、密钥需要填。
- **两条通道互为备份**：文件通道在 HTTP 端口不可用时仍能工作；HTTP 通道带 token，
  且 `pyeval` 这类大参数走 HTTP 更省事。
- **只监听 `127.0.0.1`**，每个 HTTP 请求都带 per-session token。

### 3.2 一次调用的生命周期

1. bundle 校验参数（缺失、非法动作、未知 kind 在**发出去之前**就拒绝）；
2. 变更类动作先取**实例写租约**（租约与命令合并进同一个请求，省掉两次往返）；
3. 插件收到命令后，用 `pyqtSignal` 的队列连接把执行权交回主线程（事件驱动，不等轮询 tick）；
4. 主线程执行 PyQGIS，结果转成 JSON-safe 值（NaN/Inf → `null`），写入 `results.jsonl` 或 HTTP 响应；
5. 执行期间有心跳线程持续写 `heartbeat.json`，让"忙"与"死"可以区分；
6. 超预算时看门狗在主线程注入异常中断，实例保持可用。

### 3.3 单写者与写租约

一个 QGIS 实例同一时刻只能有一个写者。变更类工具自动取租约，读和渲染从不等待：

- 抢不到时**排队**（默认等 15 s，`QGIS_LIVE_LOCK_WAIT_MS` 可调），超时才报错；
- 报错文案会点名是谁持有、持有多久，并提示可以 `qgis_plugin action=lock op=status` 查看；
- 同一 owner 重入不会误释放外层的租约（已修）。

### 3.4 忙、停、死

客户端把失败分成几类，措辞不同、处置不同：

| 词 | 含义 | 该怎么办 |
| --- | --- | --- |
| `BUSY` | 在跑，只是慢 | 等，或 `check_qgis_task` 轮询 |
| `STALLED` | 主线程卡住（通常在 C++ 算法里） | 等它跑完，或 `qgis_plugin action=restart` |
| `TIMEOUT` | 超过本次预算 | 拆小，或改用异步分片 |
| `DEAD` | 进程没了 | 下一次调用会自动拉起新实例 |

### 3.5 状态快照与 `undo`

变更类动作执行前，插件把"项目骨架"记一份快照（图层清单、布局与版式元素的矩形/取景范围，
环形保留 10 条）。`qgis_project action=undo` 可以回退到上一次写入之前：

- **能回退**：新增的图层/布局/版式元素、被移动或缩放的版式元素、地图框的取景范围；
- **不能回退**：要素、属性、符号、坐标系、可见性，以及任何写到磁盘上的文件。
  返回体的 `not_undone` 会把这条边界原文说清楚。

### 3.6 批量与异步

- **批量**：一个动作里可以带 `items[]`、`layers[]`、`updates[]`、`runs[]`、`specs[]`、
  `layouts[]`、`formats[]`，一次往返做 N 件事；预检失败时**一件都不做**（`nothing was changed — item N: …`）。
- **异步**：`submit_qgis_async` 把纯 Python 分片丢给工作线程池（`max_workers` 默认 4，最大 32），
  立刻返回 id；`check_qgis_task` 轮询（可 `wait:true`）、取消（回 `stopped_by`）、或把终态写回 plan 文件。
- **断点续跑**：`plan=<json>` + `resume:true` 会跳过 plan 里已 `completed` 的分片。

---

## 4. 协议参考（二次开发者）

命令与响应都是**一行 JSON**（`commands.jsonl` / `results.jsonl`），HTTP 端点接受同样的对象。

```json
{"id":"c7f1","type":"pyeval","args":{"code":"result = prj.fileName()"}}
{"id":"c7f1","result":"C:/data/demo.qgz"}
{"id":"c7f1","error":"TypeError: ... (live_driver.py:812)"}
```

| `type` | 用途 | `args` 关键字段 |
| --- | --- | --- |
| `status` | 存活与计数 | — |
| `pyeval` | 主线程跑一段 Python，`prj`、`P` 已就绪 | `code`、可选 `lock{owner,ttl,reason}` |
| `pyeval_group` | 工作线程池跑分片 | `tasks[{name,code}]`、`max_workers` |
| `write_lock` | 租约查询/获取/释放 | `op: status\|acquire\|release`、`owner`、`ttl` |

- 错误响应带可读的类型与位置，客户端会压成 `Type: body (file:line)`。
- 看门狗会中断超预算的主线程调用；中断只影响那一次调用（已修：不会污染后续调用）。
- 每次调用都进审计：`qgis_plugin action=log op=tail|error|slow [limit] [date]`。

---

## 5. 工具与动作

| 工具 | 动作 |
| --- | --- |
| `qgis_project` | `info` / `open` / `save` / `save_as` / `set_crs` / `undo` |
| `qgis_layer` | `list` / `info` / `fields` / `add` / `create` / `remove` / `visibility` / `crs` / `style` / `symbol` / `classify` / `style_multi` / `style_rule` / `labels` / `annotate` / `reproject` / `raster_style` / `export` / `export_table` |
| `qgis_feature` | `query` / `table` / `select` / `select_by_location` / `selected` / `add` / `update` / `delete` / `field_add` / `field_calc` / `field_delete` / `field_rename` |
| `qgis_layout` | `list` / `create` / `info` / `add_item` / `update_item` / `legend_edit` / `align` / `export` / `export_atlas` |
| `qgis_analysis` | `list` / `help` / `run` / `zonal_stats` / `reclassify` |
| `qgis_map` | `render` / `screenshot` / `set_extent` / `zoom_to_layer` |
| `qgis_plugin` | `status` / `lock` / `log` / `restart` |
| `execute_qgis_sync` | 主线程任意 PyQGIS（`danger`） |
| `submit_qgis_async` / `check_qgis_task` | 工作线程分片、轮询、取消、plan |

约定：`inline:true` 会把图片随结果返回；`limit` 控制列表/查询行数；写操作要 `confirm:true`。
完整描述以工具 schema 为准，`qgis-driver` 技能里有逐步用法。

---

## 6. 安装与配置

**QGIS 侧**

1. QGIS 4.x（实测 4.2.3 与 4.4.0）→ *插件 → 管理并安装插件 → 从 ZIP 安装* → `dsh_qgis_driver-0.18.x.zip`；
2. 启用插件，服务即启动（没有面板、没有对话框，这是设计使然）；
3. 有头模式只在需要画布截图/缩放时自动使用；纯服务模式不弹窗。

**DSH 侧**

1. 解包 `dsh-qgis-driver-0.1.x-rc.tgz`，或 `link:` 一个 `dsh-tools/` 检出；
2. 作为 bundle 加载，重载 DSH；
3. 输入框右侧出现连接徽标，旁边是权限档开关。

**设置项**（都不必填）

| 字段 | 作用 |
| --- | --- |
| `qgisRoot` | QGIS 安装根；留空则按 env → 注册表 → 默认目录 → 盘符扫描发现 |
| `scope` | `read` / `write` / `danger`，下一次调用立即生效 |
| `allowPaths` | 只允许写这些目录（分号/换行分隔）；空=不限制 |
| `allowAlgorithms` | 只允许这些算法 id（空格/逗号分隔，支持 `native:*`）；空=不限制 |
| `headless` | 是否优先无界面启动（默认是；需要画布的动作会自动起有头实例） |
| `dock` | 是否显示停靠面板（默认否，纯服务形态） |

自管启动命令用环境变量 `QGIS_LIVE_AUTOSTART_CMD`（例如自建 conda 环境），它优先于内置启动器。

---

## 7. 典型工作流

**A. 从零做一张分幅专题图**

```text
qgis_layer create → qgis_feature add ×N → qgis_layer classify → qgis_layer labels
→ qgis_layout create → qgis_layout add_item kind=map fit_layer=… extent=…
→ qgis_layout add_item items=[legend, scalebar, north_arrow, text]
→ qgis_layout export formats=[png,pdf] path=…
```

**B. 跑 Processing 并把结果留在项目里**

`qgis_analysis run algorithm=native:buffer params={…}` —— 矢量结果以 `memory:` 留在项目，
栅格/文件结果写到临时文件并在 `written_outputs` 里点名。

**C. 长任务**

`submit_qgis_async tasks=[{name,code},…] plan=…` → `check_qgis_task wait:true plan=…` →
失败后 `submit_qgis_async resume:true` 只跑没完成的分片。

**D. 改错了**

`qgis_project action=undo`（结构）；要素/属性/样式请用工具的 `confirm` 与查询先看清楚。

---

## 8. 性能

| 指标 | 数值 | 说明 |
| --- | --- | --- |
| 单次 `status`（中位） | **7.7 ms** | 事件唤醒替代 50 ms 轮询 |
| 一次写操作（含取/放租约） | **6.7 ms** | 租约合并进同一请求（原 194.3 ms） |
| 300 次连续调用 | p50 8.5 ms，p95 31.1 ms，0 错 | 直连插件端点 |
| 并发 `pyeval` | **210.9 rps**，0 错 | 12 线程 × 25 次 |
| 版式导出 PNG | p50 81.9 ms | 10 个布局 |
| 返回体大小 | −40.8% | 结果改为紧凑 JSON |
| 异步分片 | 3.59× | 4 分片 × 1.5 s：6.11 s → 1.70 s |

完整方法与"被否掉的优化"见 [`MEASUREMENTS.md`](MEASUREMENTS.md)。

---

## 9. 边界（明确做不到的）

- **C++ 算法内部不可中断**：`native:*`、`grass:*` 等在 C++ 里跑，只能等它跑完，
  或 `qgis_plugin action=restart` 放弃这次结果；
- **单实例单写者**：多个智能体串行写；没有多实例调度；
- **没有单次 Processing 内的断点**：要么在预算内跑完，要么自己切片 + `plan/resume`；
- **自动拉起只保证 Windows**：其它平台需要自己先启动 QGIS（bundle 仍能找到它）；
- **`undo` 只回退项目结构**，不回退数据与磁盘文件。

---

## 10. 安全

- 只绑定 `127.0.0.1`，每个请求带 per-session token；
- 三档权限：`read` 只看、`write` 改图层与样式、`danger` 才能删数据/开项目/跑任意 Python；
- `allowPaths` / `allowAlgorithms` 可把"能写哪里、能跑哪些算法"再收窄；
- 审计可查（`qgis_plugin action=log`），慢调用与错误单列；
- 不上传任何数据：所有执行都发生在本机 QGIS 进程内。

---

## 11. 排障

| 现象 | 处置 |
| --- | --- |
| `no active QGIS instance` | 启一个 QGIS 并启用插件；或让 bundle 自动拉起 |
| `BUSY` / `STALLED` | 等；或 `qgis_plugin action=status` 看 `busy_s`，必要时 `restart` |
| `needs a GUI session` | 该动作要画布（截图/缩放），用 `qgis_map action=render` 代替 |
| `outside the directories this session may write` | 改写到允许目录，或让用户放宽 `allowPaths` |
| `algorithm not found` | 文案会给出最接近的 id，或先 `qgis_analysis help` |
| 工具不可见（`unknown tool`） | bundle 未加载或刚被禁用，重新启用并刷新 |

---

## 12. 版本、产物、许可

- 版本线：bundle `0.1.x-rc`、插件 `0.18.x`；`scripts/bump.mjs` 同时写
  `dsh-tools/package.json`、根 `package.json`、`qgis-plugin/metadata.txt`。
- 产物：`dist/dsh-qgis-driver-<ver>.tgz`（DSH bundle，npm 布局）与
  `dist/dsh_qgis_driver-<ver>.zip`（QGIS 插件），校验和见 `dist/SHA256SUMS.txt`。
- 许可：GPL-3.0-or-later。插件侧派生自
  [QGIS Live Harness](https://github.com/yamamoto-ryuzo/QGIS-Live-Harness)（© 2025 yamamoto-ryuzo），
  本仓库 © 2026 SHI2008；双归属见 [`NOTICE`](../NOTICE)。
- AI 辅助：代码在 AI 辅助下完成，作者复核并负责；`metadata.txt` 与 README 均披露。
