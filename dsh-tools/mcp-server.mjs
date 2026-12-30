#!/usr/bin/env node
// MCP stdio server that exposes the same ten tools as the DSH bundle.
//
// The tool definitions and PyQGIS bodies come from tools.js unchanged, so an
// MCP client gets the same actions, aliases, validation, write lease, scopes,
// plans and output format as DSH. Only the transport and the MCP JSON-RPC
// envelope live here.
//
// Works both from dsh-tools/ (imports ./tools.js) and from a copy shipped in
// the QGIS plugin zip (imports ./tools.mjs).

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TOOLS_FILE = fs.existsSync(path.join(HERE, 'tools.mjs'))
  ? path.join(HERE, 'tools.mjs')
  : path.join(HERE, 'tools.js')
const toolsUrl = pathToFileURL(TOOLS_FILE).href

const SERVER_NAME = 'dsh-qgis-driver'
const SERVER_VERSION = '0.2.0'
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26']
const DEFAULT_PROTOCOL = '2025-03-26'

const toolDefs = new Map()
const execContext = { agent: { name: 'mcp' } }

function readPackageVersion() {
  for (const candidate of [
    path.join(HERE, 'package.json'),
    path.join(HERE, '..', 'dsh-tools', 'package.json'),
  ]) {
    try {
      const version = JSON.parse(fs.readFileSync(candidate, 'utf8')).version
      if (typeof version === 'string' && version) return version
    } catch {}
  }
  try {
    const meta = fs.readFileSync(path.join(HERE, 'metadata.txt'), 'utf8')
    const match = meta.match(/^version\s*=\s*(\S+)/m)
    if (match) return match[1]
  } catch {}
  return SERVER_VERSION
}

const implementation = await import(toolsUrl)
const { registerConsolidatedTools, SCOPES } = implementation

function envScope() {
  const raw = String(process.env.QGIS_MCP_SCOPE || 'write').trim().toLowerCase()
  return SCOPES.includes(raw) ? raw : 'write'
}

function envList(name) {
  const value = process.env[name]
  if (value !== undefined) return value
  const legacy = name.replace('QGIS_MCP_', 'QGIS_LIVE_')
  return process.env[legacy] || ''
}

const registryDir = () => process.env.QGIS_LIVE_REGISTRY
  || path.join(os.homedir(), '.qgis-live')
const pluginId = () => String(process.env.QGIS_LIVE_PLUGIN || 'dsh_qgis_driver').trim()
const timeoutMs = () => Math.max(1000, Number(process.env.QGIS_MCP_TIMEOUT_MS || process.env.QGIS_LIVE_CALL_TIMEOUT_MS) || 180000)

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e && e.code === 'EPERM'
  }
}

function registryCandidates() {
  const dir = registryDir()
  const suffix = `-${pluginId()}.json`
  const out = []
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(suffix)) continue
      const file = path.join(dir, name)
      try {
        const stat = fs.statSync(file)
        const reg = JSON.parse(fs.readFileSync(file, 'utf8'))
        if (reg && reg.plugin_id && reg.plugin_id !== pluginId()) continue
        if (!reg || !reg.http_port || !reg.token) continue
        if (reg.pid !== undefined && !pidAlive(Number(reg.pid))) continue
        out.push({ file, mtime: stat.mtimeMs, reg })
      } catch {}
    }
  } catch {}
  out.sort((a, b) => b.mtime - a.mtime)
  return out
}

function makeTarget(entry) {
  const reg = entry.reg
  const host = reg.host && reg.host !== '0.0.0.0' ? reg.host : '127.0.0.1'
  const port = Number(reg.http_port)
  return {
    ...reg,
    pid: Number(reg.pid),
    host,
    http_port: port,
    liveDir: reg.live_dir,
    live_dir: reg.live_dir,
    base: `http://${host}:${port}`,
    channel: 'http',
    targetFile: entry.file,
  }
}

function findTarget() {
  const candidates = registryCandidates()
  if (!candidates.length) {
    throw new Error(`no live ${pluginId()} QGIS instance found in ${registryDir()}. `
      + 'Start QGIS with the dsh-qgis-driver plugin enabled (it publishes a registry file on load), '
      + 'or set QGIS_LIVE_REGISTRY / QGIS_LIVE_PLUGIN.')
  }
  return makeTarget(candidates[0])
}

function tidyError(raw) {
  let text
  if (typeof raw === 'string') text = raw
  else if (raw && typeof raw === 'object') {
    text = typeof raw.message === 'string' ? raw.message : JSON.stringify(raw)
  } else text = String(raw)
  // A raw PyQGIS traceback is many lines; keep the final exception line plus
  // the innermost meaningful location, like the DSH bridge does.
  if (text.includes('Traceback (most recent call last):')) {
    const lines = text.trim().split(/\r?\n/).filter((l) => l.trim())
    const last = lines[lines.length - 1] || text
    const frames = lines.filter((l) => /File "/.test(l))
    const frame = frames[frames.length - 1] || frames[0]
    const where = frame ? (frame.match(/File "([^"]+)", line (\d+)/) || []).slice(1).join(':') : ''
    text = (last + (where ? ` (${where})` : ''))
  }
  return text.trim().slice(0, 4000)
}

function httpCall(target, route, method, body, signal, budgetMs) {
  const timeout = Number(budgetMs) > 0 ? Number(budgetMs) : timeoutMs()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  const onAbort = () => controller.abort()
  if (signal) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  const headers = { Authorization: `Bearer ${target.token}` }
  const sendBody = body !== undefined && method !== 'GET' && method !== 'HEAD'
  if (sendBody) headers['Content-Type'] = 'application/json'
  return fetch(`${target.base}${route}`, {
    method,
    headers,
    signal: controller.signal,
    ...(sendBody ? { body: JSON.stringify(body) } : {}),
  }).then(async (resp) => {
    const text = await resp.text()
    if (resp.status === 401) {
      throw new Error('QGIS rejected the bearer token; the plugin was restarted or the registry is stale - retry after QGIS reloads')
    }
    let data
    try { data = JSON.parse(text) } catch { data = { error: text || `HTTP ${resp.status}` } }
    if (data && data.error) {
      const e = new Error(tidyError(data.error))
      e.__qgis_error = true
      throw e
    }
    if (!resp.ok) {
      const e = new Error(tidyError(text || `HTTP ${resp.status}`))
      e.__qgis_error = true
      throw e
    }
    return data ? data.result : undefined
  }).catch((e) => {
    if (e && e.__qgis_error) throw e
    const msg = String((e && e.message) || e)
    if (e && e.name === 'AbortError') {
      throw new Error(`QGIS did not answer within ${Math.round(timeout / 1000)} s; the main thread may be busy. Reads are never blocked; retry or increase QGIS_MCP_TIMEOUT_MS.`)
    }
    if (msg.startsWith('QGIS rejected')) throw e
    throw new Error(`cannot reach QGIS at ${target.base}: ${msg}`)
  }).finally(() => {
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', onAbort)
  })
}

async function callRaw(route, method, body, signal, target, budgetMs) {
  const first = target || findTarget()
  try {
    return await httpCall(first, route, method, body, signal, budgetMs)
  } catch (e) {
    // The registry can be stale after a QGIS restart; retry once with the
    // newest live instance if the target was implicitly discovered.
    if (target) throw e
    const candidates = registryCandidates()
    if (candidates.length && candidates[0].file !== first.targetFile) {
      return await httpCall(makeTarget(candidates[0]), route, method, body, signal, budgetMs)
    }
    throw e
  }
}

function lockLess(options) {
  return options || {}
}

async function runQgisSync(code, signal, opts) {
  const target = findTarget()
  const budget = Number(opts && opts.budget) > 0 ? Number(opts.budget) : undefined
  const lock = opts && opts.lock
  return callRaw('/api/pyeval', 'POST',
    { code, timeout: budget, lock: lock || undefined }, signal, target,
    budget ? budget * 1000 + 8000 : undefined)
}

async function runQgisCmd(type, args, signal) {
  const target = findTarget()
  const payload = { type }
  if (args && typeof args === 'object') {
    for (const [k, v] of Object.entries(args)) {
      if (v !== undefined) payload[k] = v
    }
  }
  return callRaw('/api/cmd', 'POST', payload, signal, target)
}

function restartInstance() {
  const target = findTarget()
  const pid = target.pid
  let stopped = false
  let note = ''
  if (process.platform === 'win32') {
    try {
      const r = spawnSync('taskkill', ['/PID', String(pid), '/F'], { windowsHide: true, encoding: 'utf8' })
      stopped = r.status === 0
      if (!stopped) note = String(`${r.stderr || r.stdout || ''}`).trim().slice(0, 200)
    } catch (e) { note = e?.message || String(e) }
  } else {
    try { process.kill(pid, 'SIGKILL'); stopped = true } catch (e) { note = e?.message || String(e) }
  }
  return {
    pid,
    stopped,
    note: note || (stopped
      ? 'QGIS was stopped. The standalone MCP server does not auto-start QGIS: reopen QGIS (with the plugin enabled) and retry.'
      : 'could not stop QGIS'),
  }
}

function asText(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  const max = Math.max(4000, Number(process.env.QGIS_MCP_MAX_RESULT_CHARS || process.env.QGIS_LIVE_MAX_RESULT_CHARS) || 60000)
  if (text.length <= max) return text
  let note
  try {
    const dir = path.join(os.tmpdir(), 'dsh-qgis-driver')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, `result_${Date.now()}_${Math.random().toString(16).slice(2, 8)}.txt`)
    fs.writeFileSync(file, text, 'utf8')
    note = `\n… output truncated: ${text.length} characters total, the first ${max} are shown; the full result is in ${file} (read it with limit/fields, or inspect the file).`
  } catch {
    note = `\n… output truncated: ${text.length} characters total, the first ${max} are shown.`
  }
  return text.slice(0, max) + note
}

const stringOutput = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }

registerConsolidatedTools({
  registerTool(def) { toolDefs.set(def.name, def) },
  run: runQgisSync,
  runCmd: runQgisCmd,
  callRaw,
  resolve: async () => findTarget(),
  restartInstance,
  scope: envScope,
  allowPaths: () => envList('QGIS_MCP_ALLOW_PATHS'),
  allowAlgorithms: () => envList('QGIS_MCP_ALLOW_ALGORITHMS'),
  stringOutput,
  asText,
})

function nearestName(input, names) {
  let best = ''
  let bestScore = Infinity
  for (const name of names) {
    const a = String(input), b = String(name)
    const dp = Array.from({ length: a.length + 1 }, (_, i) => [i])
    for (let j = 1; j <= b.length; j++) dp[0][j] = j
    for (let i = 1; i <= a.length; i++) {
      for (let j = 1; j <= b.length; j++) {
        dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1,
          dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      }
    }
    const score = dp[a.length][b.length]
    if (score < bestScore) { bestScore = score; best = name }
  }
  return bestScore <= Math.max(2, Math.floor(String(input).length / 3)) ? best : ''
}

function prepareArgs(def, raw) {
  if (raw === undefined || raw === null) raw = {}
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('arguments must be an object')
  const schema = def.parameters || { type: 'object', properties: {} }
  const props = schema.properties || {}
  const known = Object.keys(props)
  const norm = { ...raw }
  // Same forgiving aliases as the DSH guard: a model's first guess should not
  // cost a round trip just because it said `out` or `bbox`.
  const PARAM_ALIASES = {
    alg: 'algorithm', algorithm_id: 'algorithm',
    parameters: 'params', algorithm_params: 'params',
    geometryType: 'geometry_type', geom_type: 'geometry_type',
    type: 'geometry_type',
    item_type: 'kind',
    item: 'items',
    bbox: 'extent', bounds: 'extent',
    fill_color: 'color', line_color: 'outline_color',
    label: 'label_field',
    file: ['path', 'output'], out: ['output', 'path'],
    output_path: ['output', 'path'],
    name: ['layout_name', 'name'],
  }
  for (const [from, targets] of Object.entries(PARAM_ALIASES)) {
    if (norm[from] === undefined || known.includes(from)) continue
    const list = Array.isArray(targets) ? targets : [targets]
    const to = list.find((t) => known.includes(t) && norm[t] === undefined)
    if (!to) continue
    norm[to] = norm[from]
    delete norm[from]
  }
  const actionProp = props.action
  if (actionProp && Array.isArray(actionProp.enum)) {
    const action = norm.action
    if (action == null || action === '') {
      throw new Error(`${def.name}: action is required - one of ${actionProp.enum.join(', ')}`)
    }
    if (!actionProp.enum.includes(action)) {
      const near = nearestName(action, actionProp.enum)
      throw new Error(`${def.name}: unknown action "${action}"`
        + (near ? ` - did you mean "${near}"?` : '')
        + `; valid actions: ${actionProp.enum.join(', ')}`)
    }
  }
  const out = {}
  for (const [key, value] of Object.entries(norm)) {
    if (!(key in props)) {
      const near = nearestName(key, Object.keys(props))
      throw new Error(`${def.name}: unknown parameter "${key}"`
        + (near ? ` - did you mean "${near}"?` : `; valid parameters: ${Object.keys(props).join(', ')}`))
    }
    out[key] = value
  }
  for (const [key, prop] of Object.entries(props)) {
    if (out[key] === undefined) continue
    const value = out[key]
    if (prop.type === 'array' && !Array.isArray(value)) {
      if (typeof value === 'string' && value.trim().startsWith('[')) {
        try { out[key] = JSON.parse(value) } catch {}
      }
      if (!Array.isArray(out[key])) out[key] = [value]
    }
    if (prop.type === 'object' && typeof out[key] === 'string' && out[key].trim().startsWith('{')) {
      try { out[key] = JSON.parse(out[key]) } catch {}
    }
    if (key !== 'action') {
      const allowed = Array.isArray(prop.enum) ? prop.enum
        : (prop.type === 'array' && prop.items && Array.isArray(prop.items.enum) ? prop.items.enum : null)
      if (allowed) {
        const values = Array.isArray(out[key]) ? out[key] : [out[key]]
        for (const v of values) {
          if (typeof v !== 'string' || allowed.includes(v)) continue
          const near = nearestName(v, allowed)
          throw new Error(`${def.name} ${out.action || ''}: invalid ${key} "${v}"`
            + (near ? ` - did you mean "${near}"?` : `; valid: ${allowed.join(', ')}`))
        }
      }
    }
  }
  for (const key of schema.required || []) {
    if (out[key] === undefined) throw new Error(`${def.name}: missing required parameter "${key}"`)
  }
  return out
}

function findImagePath(value, depth = 0) {
  if (depth > 6) return undefined
  if (typeof value === 'string') return /\.(?:png|jpe?g|webp|gif)$/i.test(value.trim()) ? value.trim() : undefined
  if (value === null || typeof value !== 'object') return undefined
  if (!Array.isArray(value) && typeof value.image_path === 'string' && /\.(?:png|jpe?g|webp|gif)$/i.test(value.image_path)) {
    return value.image_path
  }
  const items = Array.isArray(value) ? value : Object.values(value)
  for (const item of items) {
    const hit = findImagePath(item, depth + 1)
    if (hit) return hit
  }
  return undefined
}

function findImagePathInText(text) {
  const t = typeof text === 'string' ? text.trim() : ''
  if (!t) return undefined
  try {
    const parsed = JSON.parse(t)
    if (typeof parsed === 'string') return /\.(?:png|jpe?g|webp|gif)$/i.test(parsed) ? parsed : undefined
    return findImagePath(parsed)
  } catch {
    return /\.(?:png|jpe?g|webp|gif)$/i.test(t) ? t : undefined
  }
}

async function callTool(name, rawArgs) {
  const def = toolDefs.get(name)
  if (!def) return { content: [{ type: 'text', text: `unknown tool: ${name}` }], isError: true }
  let args
  try {
    args = prepareArgs(def, rawArgs)
  } catch (e) {
    return { content: [{ type: 'text', text: tidyError(e) }], isError: true }
  }
  try {
    const value = await def.execute(args, execContext)
    const text = asText(value)
    const content = [{ type: 'text', text }]
    if (args.inline === true && def.inlineImages === true) {
      const imagePath = findImagePathInText(text)
      if (imagePath && fs.existsSync(imagePath)) {
        try {
          const data = fs.readFileSync(imagePath).toString('base64')
          const mimeType = /\.jpe?g$/i.test(imagePath) ? 'image/jpeg'
            : /\.webp$/i.test(imagePath) ? 'image/webp'
              : /\.gif$/i.test(imagePath) ? 'image/gif' : 'image/png'
          content.push({ type: 'image', data, mimeType })
        } catch (e) {
          content[0].text += `\nnote: could not inline image: ${e?.message || e}`
        }
      } else {
        content[0].text += '\nnote: inline=true had no effect: this result carries no image_path'
      }
    }
    return { content }
  } catch (e) {
    return { content: [{ type: 'text', text: tidyError(e) }], isError: true }
  }
}

function negotiate(protocol) {
  return typeof protocol === 'string' && SUPPORTED_PROTOCOLS.includes(protocol) ? protocol : DEFAULT_PROTOCOL
}

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result }
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

async function handleRpc(msg) {
  if (!msg || typeof msg !== 'object') return rpcError(null, -32600, 'invalid request')
  const { id, method, params } = msg
  if (method === 'initialize') {
    return rpcResult(id, {
      protocolVersion: negotiate(params?.protocolVersion),
      capabilities: { tools: {} },
      serverInfo: { name: SERVER_NAME, version: readPackageVersion() },
      instructions: 'Drive the running QGIS through the same ten qgis_* tools as DeepSeek Harness. '
        + 'Set QGIS_MCP_SCOPE=read|write|danger; default is write (danger unlocks execute_qgis_sync, submit_qgis_async and destructive actions).',
    })
  }
  if (method === 'ping') return rpcResult(id, {})
  if (method === 'tools/list') {
    return rpcResult(id, { tools: [...toolDefs.values()].map((def) => ({
      name: def.name,
      description: def.description,
      inputSchema: def.parameters || { type: 'object', properties: {} },
    })) })
  }
  if (method === 'tools/call') {
    const name = params?.name
    return rpcResult(id, await callTool(name, params?.arguments ?? {}))
  }
  if (method === 'resources/list') return rpcResult(id, { resources: [] })
  if (method === 'prompts/list') return rpcResult(id, { prompts: [] })
  if (method && method.startsWith('notifications/')) return null
  return rpcError(id, -32601, `Method not found: ${method}`)
}

function send(message) {
  const payload = JSON.stringify(message)
  if (framing === 'lsp') {
    process.stdout.write(`Content-Length: ${Buffer.byteLength(payload, 'utf8')}\r\n\r\n${payload}`)
  } else {
    process.stdout.write(payload + '\n')
  }
}

let buffer = ''
let contentLength = null
let framing = 'line'
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  for (;;) {
    if (contentLength !== null) {
      if (Buffer.byteLength(buffer, 'utf8') < contentLength) break
      // Content-Length framing is rare for stdio MCP; decode by bytes.
      const bytes = Buffer.from(buffer, 'utf8')
      const body = bytes.subarray(0, contentLength).toString('utf8')
      buffer = bytes.subarray(contentLength).toString('utf8')
      contentLength = null
      framing = 'lsp'
      dispatch(body)
      continue
    }
    const header = buffer.match(/^Content-Length:\s*(\d+)\r?\n\r?\n/i)
    if (header) {
      contentLength = Number(header[1])
      framing = 'lsp'
      buffer = buffer.slice(header[0].length)
      continue
    }
    const nl = buffer.indexOf('\n')
    if (nl < 0) break
    const line = buffer.slice(0, nl).replace(/\r$/, '')
    buffer = buffer.slice(nl + 1)
    if (line.trim()) {
      framing = 'line'
      dispatch(line)
    }
  }
})

let pending = 0
let stdinEnded = false

function maybeExit() {
  if (stdinEnded && pending === 0) process.exit(0)
}

function dispatch(raw) {
  let msg
  try { msg = JSON.parse(raw) } catch { send(rpcError(null, -32700, 'Parse error')); return }
  pending++
  handleRpc(msg).then((res) => {
    if (res && res.id !== undefined && res.id !== null) send(res)
  }).catch((e) => {
    if (msg && msg.id !== undefined && msg.id !== null) send(rpcError(msg.id, -32603, e?.message || String(e)))
  }).finally(() => {
    pending--
    maybeExit()
  })
}

process.stdin.on('end', () => {
  stdinEnded = true
  maybeExit()
})
process.on('SIGTERM', () => process.exit(0))
process.on('SIGINT', () => process.exit(0))

if (process.argv.includes('--dump-tools')) {
  process.stdout.write(JSON.stringify([...toolDefs.values()].map((def) => ({
    name: def.name,
    description: def.description,
    inputSchema: def.parameters || { type: 'object', properties: {} },
  }))) + '\n')
  process.exit(0)
}
