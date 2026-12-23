#!/usr/bin/env node
/**
 * InkWeaver MCP stdio 桥接器（零外部依赖）
 *
 * 用法：
 *   node scripts/inkweaver-mcp.mjs
 *   node scripts/inkweaver-mcp.mjs --url http://127.0.0.1:38421/mcp --token <TOKEN>
 *
 * 默认自动从 ~/.vela/mcp-server.json（或 $AI_NOVEL_VELA_HOME/mcp-server.json）
 * 发现正在运行的织墨 InkWeaver 桌面端地址与令牌，并将 stdin/stdout 的
 * MCP JSON-RPC 2.0 消息无损转发到桌面端内置的 Streamable HTTP /mcp 端点。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import process from 'node:process'

function parseArgs(argv) {
  const opts = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--url' && argv[i + 1]) { opts.url = argv[i + 1]; i += 1 }
    else if (arg === '--token' && argv[i + 1]) { opts.token = argv[i + 1]; i += 1 }
    else if (arg === '--discovery' && argv[i + 1]) { opts.discovery = argv[i + 1]; i += 1 }
    else if (arg === '--help' || arg === '-h') { opts.help = true }
  }
  return opts
}

const opts = parseArgs(process.argv.slice(2))
if (opts.help) {
  process.stdout.write([
    'InkWeaver MCP stdio bridge',
    '',
    'Options:',
    '  --url <http://127.0.0.1:PORT/mcp>  Override target MCP HTTP endpoint',
    '  --token <TOKEN>                    Override Bearer auth token',
    '  --discovery <path>                 Override mcp-server.json discovery path',
    '',
    'Env vars: INKWEAVER_MCP_URL, INKWEAVER_MCP_TOKEN, AI_NOVEL_VELA_HOME',
    '',
  ].join('\n'))
  process.exit(0)
}

const velaHome = process.env.AI_NOVEL_VELA_HOME?.trim() || path.join(os.homedir(), '.vela')
const discoveryPath = opts.discovery || path.join(velaHome, 'mcp-server.json')

function resolveEndpoint() {
  const envUrl = opts.url || process.env.INKWEAVER_MCP_URL?.trim()
  const envToken = opts.token || process.env.INKWEAVER_MCP_TOKEN?.trim()
  if (envUrl) {
    return { url: envUrl, token: envToken || '' }
  }
  if (!fs.existsSync(discoveryPath)) {
    throw new Error(`未找到运行中的 InkWeaver MCP 服务发现文件: ${discoveryPath}。请先启动织墨 InkWeaver 桌面端并在 设置 -> MCP 服务器 中确认服务已开启。`)
  }
  const raw = fs.readFileSync(discoveryPath, 'utf-8').replace(/^\uFEFF/u, '')
  const info = JSON.parse(raw)
  if (!info || typeof info.url !== 'string') {
    throw new Error(`MCP 发现文件格式无效: ${discoveryPath}`)
  }
  return { url: info.url, token: envToken || (typeof info.authToken === 'string' ? info.authToken : '') }
}

let sessionId = ''

function writeJsonLine(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

async function forwardPayload(payload) {
  const { url, token } = resolveEndpoint()
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  }
  if (token) headers.Authorization = `Bearer ${token}`
  if (sessionId) headers['Mcp-Session-Id'] = sessionId

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  })

  const newSession = res.headers.get('mcp-session-id')
  if (newSession) sessionId = newSession

  if (res.status === 202 || res.status === 204) {
    return null
  }

  const text = await res.text()
  if (!res.ok) {
    throw new Error(`InkWeaver MCP HTTP ${res.status}: ${text.slice(0, 500)}`)
  }
  return text ? JSON.parse(text) : null
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
})

let queue = Promise.resolve()

rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  queue = queue.then(async () => {
    let parsed
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      writeJsonLine({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      return
    }
    const hasId = !Array.isArray(parsed) && parsed && typeof parsed === 'object' && Object.prototype.hasOwnProperty.call(parsed, 'id')
    const reqId = hasId ? parsed.id : null
    try {
      const response = await forwardPayload(parsed)
      if (response !== null) {
        writeJsonLine(response)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      process.stderr.write(`[inkweaver-mcp] ${message}\n`)
      if (hasId || Array.isArray(parsed)) {
        writeJsonLine({ jsonrpc: '2.0', id: reqId, error: { code: -32000, message } })
      }
    }
  })
})

rl.on('close', () => {
  void queue.finally(async () => {
    if (sessionId) {
      try {
        const { url, token } = resolveEndpoint()
        const headers = { 'Mcp-Session-Id': sessionId }
        if (token) headers.Authorization = `Bearer ${token}`
        await fetch(url, { method: 'DELETE', headers })
      } catch { /* ignore */ }
    }
  })
})
