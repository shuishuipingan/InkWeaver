/**
 * MCP JSON-RPC 2.0 协议分发器（零外部依赖）
 *
 * 支持：initialize / notifications/initialized / ping /
 *       tools/list / tools/call /
 *       resources/list / resources/templates/list / resources/read /
 *       prompts/list / prompts/get
 */

import {
  MCP_DEFAULT_PROTOCOL_VERSION,
  MCP_PROTOCOL_VERSIONS,
  MCP_SERVER_NAME,
  type JSONRPCRequest,
  type JSONRPCResponse,
  type MCPActivityEntry,
  type MCPPromptDefinition,
  type MCPResourceDefinition,
  type MCPResourceTemplateDefinition,
  type MCPServerContext,
  type MCPToolCallResult,
  type MCPToolDefinition,
} from './types'
import { randomUUID } from 'node:crypto'

export interface MCPProtocolRegistry {
  tools: MCPToolDefinition[]
  resources: MCPResourceDefinition[]
  resourceTemplates: MCPResourceTemplateDefinition[]
  prompts: MCPPromptDefinition[]
}

export interface MCPProtocolOptions {
  registry: MCPProtocolRegistry
  context: MCPServerContext
  onActivity?: (entry: MCPActivityEntry) => void
}

export const JSONRPC_ERRORS = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  RESOURCE_NOT_FOUND: -32002,
} as const

function makeError(id: string | number | null, code: number, message: string, data?: unknown): JSONRPCResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: data !== undefined ? { code, message, data } : { code, message },
  }
}

function makeResult(id: string | number | null, result: unknown): JSONRPCResponse {
  return {
    jsonrpc: '2.0',
    id,
    result,
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function formatToolResult(value: unknown): MCPToolCallResult {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  const result: MCPToolCallResult = {
    content: [{ type: 'text', text }],
  }
  if (isPlainObject(value)) {
    result.structuredContent = value
  }
  return result
}

function summarizeArgs(toolName: string, args: Record<string, unknown>): string {
  const parts: string[] = []
  if (typeof args.chapterNumber === 'number') parts.push(`ch=${args.chapterNumber}`)
  if (typeof args.draftId === 'number') parts.push(`draft=${args.draftId}`)
  if (typeof args.name === 'string' && args.name.length <= 40) parts.push(`name=${args.name}`)
  if (typeof args.title === 'string' && args.title.length <= 40) parts.push(`title=${args.title}`)
  if (typeof args.query === 'string' && args.query.length <= 40) parts.push(`query=${args.query}`)
  if (typeof args.path === 'string' && args.path.length <= 60) parts.push(`path=${args.path}`)
  return parts.length > 0 ? `${toolName} (${parts.join(', ')})` : toolName
}

export class MCPProtocolHandler {
  private readonly toolMap: Map<string, MCPToolDefinition>
  private readonly resourceMap: Map<string, MCPResourceDefinition>
  private readonly promptMap: Map<string, MCPPromptDefinition>
  private readonly options: MCPProtocolOptions

  constructor(options: MCPProtocolOptions) {
    this.options = options
    this.toolMap = new Map(options.registry.tools.map((tool) => [tool.name, tool]))
    this.resourceMap = new Map(options.registry.resources.map((resource) => [resource.uri, resource]))
    this.promptMap = new Map(options.registry.prompts.map((prompt) => [prompt.name, prompt]))
  }

  /** 处理单条 JSON-RPC 消息；若为 notification 返回 null（无需响应） */
  async handleMessage(raw: unknown): Promise<JSONRPCResponse | null> {
    if (!isPlainObject(raw) || raw.jsonrpc !== '2.0' || typeof raw.method !== 'string') {
      const id = isPlainObject(raw) && (typeof raw.id === 'string' || typeof raw.id === 'number') ? raw.id : null
      return makeError(id, JSONRPC_ERRORS.INVALID_REQUEST, 'Invalid JSON-RPC 2.0 request')
    }

    const req = raw as unknown as JSONRPCRequest
    const isNotification = !Object.hasOwn(req, 'id')
    const id = isNotification ? null : (req.id ?? null)
    const params = isPlainObject(req.params) ? req.params : {}

    // 通知类消息无需响应
    if (isNotification) {
      if (req.method === 'notifications/initialized' || req.method === 'notifications/cancelled') {
        this.options.onActivity?.({
          id: randomUUID(),
          timestamp: new Date().toISOString(),
          method: req.method,
          summary: req.method,
          durationMs: 0,
          ok: true,
        })
      }
      return null
    }

    const startedAt = Date.now()
    try {
      switch (req.method) {
        case 'initialize': {
          const requestedVersion = typeof params.protocolVersion === 'string'
            ? params.protocolVersion
            : MCP_DEFAULT_PROTOCOL_VERSION
          const protocolVersion = (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requestedVersion)
            ? requestedVersion
            : MCP_DEFAULT_PROTOCOL_VERSION
          const response = makeResult(id, {
            protocolVersion,
            capabilities: {
              tools: { listChanged: true },
              resources: { subscribe: false, listChanged: true },
              prompts: { listChanged: false },
            },
            serverInfo: {
              name: MCP_SERVER_NAME,
              title: 'InkWeaver / 织墨 Novel Studio',
              version: this.options.context.appVersion,
            },
            instructions: [
              '你已连接到织墨 InkWeaver（本地优先长篇小说创作工作台）的官方 MCP 服务器。',
              '你可以直接读取和修改小说的全部内容：项目设定与四大架构件、章节蓝图、角色卡与动态状态、草稿正文（支持全文覆盖与精准局部替换）、正式定稿发布、审稿报告与修订稿、伏笔与叙事线索、连续性事实、章节交接卡、规划素材、知情边界、一致性豁免、全书方向调整、快照备份回滚、知识库检索、项目文件读写、写作统计、全局提示词、导出稿件，以及操控桌面端界面导航。',
              '建议工作流：先调用 inkweaver_get_status 或 inkweaver_get_project_overview 了解当前打开的小说，再执行读写操作；重大批量修改前建议调用 inkweaver_create_snapshot 留备份。',
            ].join('\n'),
          })
          this.recordActivity(req.method, undefined, `initialize (${protocolVersion})`, startedAt, true)
          return response
        }

        case 'ping':
          return makeResult(id, {})

        case 'tools/list': {
          const tools = this.options.registry.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
            ...(tool.annotations ? { annotations: tool.annotations } : {}),
          }))
          return makeResult(id, { tools })
        }

        case 'tools/call': {
          const toolName = typeof params.name === 'string' ? params.name : ''
          const toolArgs = isPlainObject(params.arguments) ? params.arguments : {}
          const tool = this.toolMap.get(toolName)
          if (!tool) {
            this.recordActivity(req.method, toolName, `unknown tool: ${toolName}`, startedAt, false, 'Tool not found')
            return makeError(id, JSONRPC_ERRORS.METHOD_NOT_FOUND, `Unknown tool: ${toolName}`)
          }

          // 校验必填参数
          const missing = (tool.inputSchema.required ?? []).filter((key) => toolArgs[key] === undefined)
          if (missing.length > 0) {
            const msg = `Missing required argument(s) for ${toolName}: ${missing.join(', ')}`
            this.recordActivity(req.method, toolName, summarizeArgs(toolName, toolArgs), startedAt, false, msg)
            const errResult: MCPToolCallResult = {
              content: [{ type: 'text', text: msg }],
              isError: true,
            }
            return makeResult(id, errResult)
          }

          try {
            const value = await this.options.context.withLock(async () => tool.handler(toolArgs, this.options.context))
            this.recordActivity(req.method, toolName, summarizeArgs(toolName, toolArgs), startedAt, true)
            return makeResult(id, formatToolResult(value))
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            this.recordActivity(req.method, toolName, summarizeArgs(toolName, toolArgs), startedAt, false, message)
            const errResult: MCPToolCallResult = {
              content: [{ type: 'text', text: `Error: ${message}` }],
              isError: true,
            }
            return makeResult(id, errResult)
          }
        }

        case 'resources/list': {
          const resources = this.options.registry.resources.map((r) => ({
            uri: r.uri,
            name: r.name,
            description: r.description,
            mimeType: r.mimeType,
          }))
          return makeResult(id, { resources })
        }

        case 'resources/templates/list': {
          const resourceTemplates = this.options.registry.resourceTemplates.map((t) => ({
            uriTemplate: t.uriTemplate,
            name: t.name,
            description: t.description,
            mimeType: t.mimeType,
          }))
          return makeResult(id, { resourceTemplates })
        }

        case 'resources/read': {
          const uri = typeof params.uri === 'string' ? params.uri : ''
          if (!uri) {
            return makeError(id, JSONRPC_ERRORS.INVALID_PARAMS, 'Missing required parameter: uri')
          }
          const direct = this.resourceMap.get(uri)
          if (direct) {
            const text = await this.options.context.withLock(async () => direct.read(this.options.context))
            this.recordActivity(req.method, undefined, `read ${uri}`, startedAt, true)
            return makeResult(id, { contents: [{ uri, mimeType: direct.mimeType, text }] })
          }
          for (const template of this.options.registry.resourceTemplates) {
            const matched = template.match(uri)
            if (!matched) continue
            const text = await this.options.context.withLock(async () => template.read(matched, this.options.context))
            this.recordActivity(req.method, undefined, `read ${uri}`, startedAt, true)
            return makeResult(id, { contents: [{ uri, mimeType: template.mimeType, text }] })
          }
          return makeError(id, JSONRPC_ERRORS.RESOURCE_NOT_FOUND, `Resource not found: ${uri}`)
        }

        case 'prompts/list': {
          const prompts = this.options.registry.prompts.map((p) => ({
            name: p.name,
            description: p.description,
            ...(p.arguments ? { arguments: p.arguments } : {}),
          }))
          return makeResult(id, { prompts })
        }

        case 'prompts/get': {
          const promptName = typeof params.name === 'string' ? params.name : ''
          const prompt = this.promptMap.get(promptName)
          if (!prompt) {
            return makeError(id, JSONRPC_ERRORS.INVALID_PARAMS, `Unknown prompt: ${promptName}`)
          }
          const rawArgs = isPlainObject(params.arguments) ? params.arguments : {}
          const stringArgs: Record<string, string> = {}
          for (const [key, value] of Object.entries(rawArgs)) {
            if (value !== undefined && value !== null) stringArgs[key] = String(value)
          }
          const payload = await this.options.context.withLock(async () => prompt.get(stringArgs, this.options.context))
          this.recordActivity(req.method, undefined, `prompt ${promptName}`, startedAt, true)
          return makeResult(id, payload)
        }

        default:
          return makeError(id, JSONRPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${req.method}`)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.recordActivity(req.method, undefined, req.method, startedAt, false, message)
      return makeError(id, JSONRPC_ERRORS.INTERNAL_ERROR, message)
    }
  }

  /** 支持单条消息或 JSON-RPC 批处理 */
  async handlePayload(payload: unknown): Promise<JSONRPCResponse | JSONRPCResponse[] | null> {
    if (Array.isArray(payload)) {
      if (payload.length === 0) {
        return makeError(null, JSONRPC_ERRORS.INVALID_REQUEST, 'Empty JSON-RPC batch')
      }
      const responses: JSONRPCResponse[] = []
      for (const item of payload) {
        const response = await this.handleMessage(item)
        if (response !== null) responses.push(response)
      }
      return responses.length > 0 ? responses : null
    }
    return this.handleMessage(payload)
  }

  private recordActivity(
    method: string,
    toolName: string | undefined,
    summary: string,
    startedAt: number,
    ok: boolean,
    error?: string,
  ): void {
    this.options.onActivity?.({
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      method,
      ...(toolName ? { toolName } : {}),
      summary,
      durationMs: Date.now() - startedAt,
      ok,
      ...(error ? { error } : {}),
    })
  }
}
