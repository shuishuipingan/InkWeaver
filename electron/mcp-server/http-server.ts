/**
 * InkWeaver Loopback MCP HTTP Server
 *
 * 仅绑定 127.0.0.1，支持：
 * - Streamable HTTP: POST /mcp, GET /mcp (SSE 事件流), DELETE /mcp
 * - Legacy SSE:      GET /sse, POST /messages?sessionId=...
 * - Health check:    GET /health（不泄露 authToken）
 */

import http from 'node:http'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { URL } from 'node:url'
import type { MCPProtocolHandler } from './protocol'
import {
  MCP_DEFAULT_HOST,
  MCP_DEFAULT_PROTOCOL_VERSION,
  MCP_SERVER_NAME,
} from './types'

const MAX_BODY_BYTES = 32 * 1024 * 1024 // 32 MB，支持整本小说或大章节正文传输

export interface MCPHttpServerOptions {
  host?: string
  port: number
  requireAuth: boolean
  authToken: string
  appVersion: string
  handler: MCPProtocolHandler
  getActiveProjectName?: () => string | null
  onSessionCountChange?: (count: number) => void
}

interface SSESession {
  id: string
  res: http.ServerResponse
  keepAliveTimer: NodeJS.Timeout
}

function safeTokenEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf-8')
  const b = Buffer.from(expected, 'utf-8')
  if (a.byteLength !== b.byteLength) return false
  return timingSafeEqual(a, b)
}

function isAllowedLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true
  const host = hostHeader.replace(/:\d+$/u, '').toLowerCase()
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]'
}

function isAllowedOrigin(origin: string | undefined): boolean {
  // 非浏览器客户端（curl / Claude Desktop / Cursor / Node stdio 桥）通常不带 Origin
  if (!origin) return true
  try {
    const parsed = new URL(origin)
    const host = parsed.hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  } catch {
    return false
  }
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength
      if (total > MAX_BODY_BYTES) {
        req.destroy()
        reject(new Error('Request body too large (max 32 MB)'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')))
    req.on('error', reject)
  })
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown, extraHeaders?: Record<string, string>): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body, 'utf-8')),
    'Cache-Control': 'no-store',
    ...(extraHeaders ?? {}),
  })
  res.end(body)
}

export class MCPHttpServer {
  private server: http.Server | null = null
  private readonly streamableSessions = new Set<string>()
  private readonly sseSessions = new Map<string, SSESession>()
  private boundPort: number
  private readonly host: string
  private readonly options: MCPHttpServerOptions

  constructor(options: MCPHttpServerOptions) {
    this.options = options
    this.host = options.host ?? MCP_DEFAULT_HOST
    this.boundPort = options.port
  }

  get port(): number {
    return this.boundPort
  }

  get sessionCount(): number {
    return this.streamableSessions.size + this.sseSessions.size
  }

  async start(): Promise<{ host: string; port: number }> {
    if (this.server) return { host: this.host, port: this.boundPort }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res)
    })

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.options.port, this.host, () => {
        server.removeListener('error', reject)
        const address = server.address()
        if (address && typeof address === 'object') {
          this.boundPort = address.port
        }
        resolve()
      })
    })

    this.server = server
    return { host: this.host, port: this.boundPort }
  }

  async stop(): Promise<void> {
    for (const session of this.sseSessions.values()) {
      clearInterval(session.keepAliveTimer)
      try { session.res.end() } catch { /* ignore */ }
    }
    this.sseSessions.clear()
    this.streamableSessions.clear()
    this.options.onSessionCountChange?.(0)

    const current = this.server
    this.server = null
    if (!current) return
    await new Promise<void>((resolve) => {
      current.close(() => resolve())
    })
  }

  private isAuthorized(req: http.IncomingMessage, url: URL): boolean {
    if (!this.options.requireAuth) return true
    const expected = this.options.authToken
    const authHeader = req.headers.authorization
    if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
      const token = authHeader.slice(7).trim()
      return safeTokenEqual(token, expected)
    }
    const customHeader = req.headers['x-inkweaver-token']
    if (typeof customHeader === 'string' && customHeader.trim()) {
      return safeTokenEqual(customHeader.trim(), expected)
    }
    const queryToken = url.searchParams.get('token')
    if (queryToken) {
      return safeTokenEqual(queryToken.trim(), expected)
    }
    return false
  }

  private notifySessionCount(): void {
    this.options.onSessionCountChange?.(this.sessionCount)
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!isAllowedLoopbackHost(req.headers.host)) {
      sendJson(res, 403, { error: 'Forbidden host header (loopback only)' })
      return
    }
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined
    if (!isAllowedOrigin(origin)) {
      sendJson(res, 403, { error: 'Forbidden origin (loopback only)' })
      return
    }

    const corsHeaders: Record<string, string> = origin
      ? {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-InkWeaver-Token, Mcp-Session-Id, MCP-Protocol-Version',
        'Access-Control-Expose-Headers': 'Mcp-Session-Id',
      }
      : {}

    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders)
      res.end()
      return
    }

    const url = new URL(req.url ?? '/', `http://${this.host}:${this.boundPort}`)

    // 公开健康检查（不暴露令牌）
    if (req.method === 'GET' && url.pathname === '/health') {
      sendJson(res, 200, {
        ok: true,
        server: MCP_SERVER_NAME,
        version: this.options.appVersion,
        protocolVersion: MCP_DEFAULT_PROTOCOL_VERSION,
        activeSessions: this.sessionCount,
        activeProjectName: this.options.getActiveProjectName?.() ?? null,
      }, corsHeaders)
      return
    }

    // 其余端点均需鉴权
    if (!this.isAuthorized(req, url)) {
      sendJson(res, 401, { error: 'Unauthorized: missing or invalid InkWeaver MCP token' }, corsHeaders)
      return
    }

    // Streamable HTTP: /mcp
    if (url.pathname === '/mcp') {
      await this.handleStreamableHttp(req, res, corsHeaders)
      return
    }

    // Legacy SSE: GET /sse
    if (req.method === 'GET' && url.pathname === '/sse') {
      this.handleLegacySseConnect(req, res, url, corsHeaders)
      return
    }

    // Legacy SSE: POST /messages?sessionId=...
    if (req.method === 'POST' && url.pathname === '/messages') {
      await this.handleLegacySseMessage(req, res, url, corsHeaders)
      return
    }

    sendJson(res, 404, { error: 'Not found' }, corsHeaders)
  }

  private async handleStreamableHttp(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    corsHeaders: Record<string, string>,
  ): Promise<void> {
    if (req.method === 'DELETE') {
      const sessionId = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : ''
      if (sessionId) {
        this.streamableSessions.delete(sessionId)
        this.notifySessionCount()
      }
      res.writeHead(204, corsHeaders)
      res.end()
      return
    }

    if (req.method === 'GET') {
      // 可选的 Streamable HTTP 长连接事件流
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        ...corsHeaders,
      })
      res.write(': connected\n\n')
      const timer = setInterval(() => {
        try { res.write(': ping\n\n') } catch { clearInterval(timer) }
      }, 20_000)
      req.on('close', () => clearInterval(timer))
      return
    }

    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' }, corsHeaders)
      return
    }

    let rawBody: string
    try {
      rawBody = await readBody(req)
    } catch (error) {
      sendJson(res, 413, { jsonrpc: '2.0', id: null, error: { code: -32600, message: String(error) } }, corsHeaders)
      return
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(rawBody)
    } catch {
      sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, corsHeaders)
      return
    }

    let sessionId = typeof req.headers['mcp-session-id'] === 'string' && req.headers['mcp-session-id'].trim()
      ? req.headers['mcp-session-id'].trim()
      : ''
    const isInit = !Array.isArray(parsed) && !!parsed && typeof parsed === 'object' && (parsed as { method?: unknown }).method === 'initialize'
    if (!sessionId && isInit) {
      sessionId = randomUUID()
      this.streamableSessions.add(sessionId)
      this.notifySessionCount()
    }

    const extraHeaders: Record<string, string> = {
      ...corsHeaders,
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    }

    const response = await this.options.handler.handlePayload(parsed)
    if (response === null) {
      res.writeHead(202, extraHeaders)
      res.end()
      return
    }
    sendJson(res, 200, response, extraHeaders)
  }

  private handleLegacySseConnect(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    corsHeaders: Record<string, string>,
  ): void {
    const sessionId = randomUUID()
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      ...corsHeaders,
    })
    const tokenSuffix = url.searchParams.get('token') ? `&token=${encodeURIComponent(url.searchParams.get('token')!)}` : ''
    res.write(`event: endpoint\ndata: /messages?sessionId=${encodeURIComponent(sessionId)}${tokenSuffix}\n\n`)

    const keepAliveTimer = setInterval(() => {
      try { res.write(': ping\n\n') } catch { clearInterval(keepAliveTimer) }
    }, 20_000)

    this.sseSessions.set(sessionId, { id: sessionId, res, keepAliveTimer })
    this.notifySessionCount()

    req.on('close', () => {
      clearInterval(keepAliveTimer)
      this.sseSessions.delete(sessionId)
      this.notifySessionCount()
    })
  }

  private async handleLegacySseMessage(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    corsHeaders: Record<string, string>,
  ): Promise<void> {
    const sessionId = url.searchParams.get('sessionId') ?? ''
    const session = this.sseSessions.get(sessionId)
    if (!session) {
      sendJson(res, 404, { error: 'Unknown SSE sessionId' }, corsHeaders)
      return
    }
    let rawBody: string
    try {
      rawBody = await readBody(req)
    } catch (error) {
      sendJson(res, 413, { error: String(error) }, corsHeaders)
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(rawBody)
    } catch {
      sendJson(res, 400, { error: 'Parse error' }, corsHeaders)
      return
    }
    const response = await this.options.handler.handlePayload(parsed)
    if (response !== null) {
      session.res.write(`event: message\ndata: ${JSON.stringify(response)}\n\n`)
    }
    res.writeHead(202, corsHeaders)
    res.end()
  }
}
