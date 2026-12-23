/**
 * InkWeaver MCP Server 核心类型定义
 *
 * 兼容 MCP 2025-03-26 与 2024-11-05 协议规范（零外部依赖 JSON-RPC 2.0）。
 */

export const MCP_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'] as const
export const MCP_DEFAULT_PROTOCOL_VERSION = '2025-03-26'
export const MCP_SERVER_NAME = 'inkweaver'
export const MCP_DEFAULT_HOST = '127.0.0.1'
export const MCP_DEFAULT_PORT = 38421

export interface MCPServerSettings {
  /** 是否在桌面端启动时自动启用 MCP 服务器 */
  enabled: boolean
  /** 监听端口（仅绑定回环地址 127.0.0.1） */
  port: number
  /** 是否强制校验 Bearer Token */
  requireAuth: boolean
  /** 外部 Agent 访问令牌（32 字节随机十六进制字符串） */
  authToken: string
}

export type MCPServerRunState = 'stopped' | 'starting' | 'running' | 'error'

export interface MCPServerStatus {
  state: MCPServerRunState
  enabled: boolean
  host: string
  port: number
  url: string | null
  sseUrl: string | null
  healthUrl: string | null
  requireAuth: boolean
  activeSessions: number
  toolCount: number
  resourceCount: number
  promptCount: number
  discoveryFile: string
  stdioBridgeScript: string
  activeProjectPath: string | null
  error?: string
  startedAt?: string
}

export interface MCPDiscoveryRecord {
  server: string
  version: string
  protocolVersion: string
  host: string
  port: number
  url: string
  sseUrl: string
  healthUrl: string
  requireAuth: boolean
  authToken?: string
  pid: number
  updatedAt: string
}

export type MCPDataChangeScope =
  | 'project'
  | 'project-core'
  | 'blueprints'
  | 'characters'
  | 'drafts'
  | 'reviews'
  | 'revisions'
  | 'threads'
  | 'continuity'
  | 'handoffs'
  | 'planning-materials'
  | 'knowledge-events'
  | 'exemptions'
  | 'story-direction'
  | 'style-history'
  | 'summaries'
  | 'snapshots'
  | 'knowledge-base'
  | 'files'
  | 'prompts'
  | 'writing-stats'

export interface MCPDataChangeEvent {
  scope: MCPDataChangeScope
  action: string
  projectPath: string | null
  chapterNumber?: number
  draftId?: number
  entityId?: string
  timestamp: string
}

export interface MCPActivityEntry {
  id: string
  timestamp: string
  method: string
  toolName?: string
  summary: string
  durationMs: number
  ok: boolean
  error?: string
}

export type MCPUICommand =
  | { type: 'navigate-sidebar'; view: 'home' | 'project' | 'knowledge' | 'characters' | 'settings' }
  | { type: 'open-settings'; section?: 'appearance' | 'llm' | 'embedding' | 'proxy' | 'editor' | 'prompts' | 'mcp' | 'about' }
  | { type: 'open-chapter'; chapterNumber: number; draftId?: number }
  | { type: 'open-blueprint'; chapterNumber?: number }
  | { type: 'open-character'; name?: string }
  | { type: 'open-panel'; panel: 'ai' | 'bottom' | 'export' | 'new-project'; open?: boolean }
  | { type: 'notify'; level: 'info' | 'success' | 'warning' | 'error'; message: string }
  | { type: 'refresh-all' }
  | { type: 'window-action'; action: 'show' | 'focus' | 'minimize' | 'maximize' }

export interface JSONRPCRequest {
  jsonrpc: '2.0'
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

export interface JSONRPCResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: {
    code: number
    message: string
    data?: unknown
  }
}

export interface MCPToolCallResult {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
  structuredContent?: Record<string, unknown>
}

export interface MCPJSONSchema {
  type: 'object'
  properties: Record<string, Record<string, unknown>>
  required?: string[]
  additionalProperties?: boolean
}

export interface MCPToolDefinition {
  name: string
  description: string
  inputSchema: MCPJSONSchema
  annotations?: {
    title?: string
    readOnlyHint?: boolean
    destructiveHint?: boolean
    idempotentHint?: boolean
    openWorldHint?: boolean
  }
  handler: (args: Record<string, unknown>, ctx: MCPServerContext) => Promise<unknown> | unknown
}

export interface MCPResourceDefinition {
  uri: string
  name: string
  description: string
  mimeType: string
  read: (ctx: MCPServerContext) => Promise<string> | string
}

export interface MCPResourceTemplateDefinition {
  uriTemplate: string
  name: string
  description: string
  mimeType: string
  match: (uri: string) => Record<string, string> | null
  read: (params: Record<string, string>, ctx: MCPServerContext) => Promise<string> | string
}

export interface MCPPromptDefinition {
  name: string
  description: string
  arguments?: Array<{ name: string; description: string; required?: boolean }>
  get: (args: Record<string, string>, ctx: MCPServerContext) => Promise<{
    description?: string
    messages: Array<{ role: 'user' | 'assistant'; content: { type: 'text'; text: string } }>
  }>
}

export interface MCPRecentProjectEntry {
  name: string
  path: string
  updatedAt: string
  exists: boolean
  active: boolean
}

export interface MCPServerContext {
  mode: 'live' | 'headless'
  appVersion: string
  velaHome: string
  getActiveProjectPath: () => string | null
  requireProjectPath: (requestedPath?: string) => string
  listRecentProjects: () => MCPRecentProjectEntry[]
  openProject: (projectPath: string) => Promise<{ projectPath: string; projectName: string; projectId: string }>
  createProject: (params: {
    name: string
    path: string
    genre?: string
    targetAudience?: string
    writingLanguage?: string
  }) => Promise<{ projectPath: string; projectName: string; projectId: string }>
  closeProject?: () => Promise<void>
  forgetRecentProject?: (projectPath: string) => Promise<{ success: boolean; error?: string }>
  deleteProject?: (projectPath: string) => Promise<{ success: boolean; deletedPath: string }>
  emitDataChange: (event: Omit<MCPDataChangeEvent, 'timestamp'>) => void
  dispatchUI?: (command: MCPUICommand) => Promise<{ ok: boolean; note?: string }>
  knowledgeBase?: {
    stats: (projectPath: string) => Promise<unknown>
    listDocuments: (projectPath: string) => Promise<unknown>
    search: (projectPath: string, query: string, topK?: number) => Promise<unknown>
    importText: (projectPath: string, fileName: string, text: string) => Promise<unknown>
    removeDocument: (projectPath: string, docId: string) => Promise<unknown>
    clearAll?: (projectPath: string) => Promise<unknown>
    vectorlessCount?: (projectPath: string) => Promise<unknown>
  }
  withLock: <T>(operation: () => Promise<T>) => Promise<T>
  getStatusSnapshot: () => MCPServerStatus
}

export interface MCPClientConfigSnippets {
  claudeDesktop: Record<string, unknown>
  cursor: Record<string, unknown>
  streamableHttp: Record<string, unknown>
  stdioCommand: string
  curlHealth: string
  curlListTools: string
  /** 可直接复制发给外部 Agent 的完整接入与使用引导提示词（中英双语） */
  agentPromptZh: string
  agentPromptEn: string
}
