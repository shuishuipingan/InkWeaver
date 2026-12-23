/**
 * InkWeaver MCP Server 配置与自动发现文件管理
 */

import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  GLOBAL_CONFIG_PATH,
  VELA_HOME,
  readJsonFile,
  writeJsonFile,
} from '../utils/config-utils'
import type { GlobalConfig } from '../../src/shared/ipc-channels'
import {
  MCP_DEFAULT_HOST,
  MCP_DEFAULT_PORT,
  type MCPDiscoveryRecord,
  type MCPServerSettings,
} from './types'

export const MCP_DISCOVERY_FILENAME = 'mcp-server.json'

export function getMCPDiscoveryPath(velaHome: string = VELA_HOME): string {
  return path.join(velaHome, MCP_DISCOVERY_FILENAME)
}

export function generateMCPAuthToken(): string {
  return randomBytes(32).toString('hex')
}

export function normalizeMCPPort(port: unknown): number {
  const num = typeof port === 'number' ? port : Number(port)
  if (!Number.isInteger(num) || num < 1024 || num > 65535) {
    throw new Error('MCP 服务器端口必须是 1024 到 65535 之间的整数')
  }
  return num
}

export function resolveMCPServerSettings(raw?: Partial<MCPServerSettings>): MCPServerSettings {
  const validPort = (() => {
    try {
      return raw?.port !== undefined ? normalizeMCPPort(raw.port) : MCP_DEFAULT_PORT
    } catch {
      return MCP_DEFAULT_PORT
    }
  })()
  const token = typeof raw?.authToken === 'string' && raw.authToken.trim().length >= 16
    ? raw.authToken.trim()
    : generateMCPAuthToken()
  return {
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : true,
    port: validPort,
    requireAuth: typeof raw?.requireAuth === 'boolean' ? raw.requireAuth : true,
    authToken: token,
  }
}

export function loadMCPServerSettings(configPath: string = GLOBAL_CONFIG_PATH): MCPServerSettings {
  const globalConfig = readJsonFile<Partial<GlobalConfig> & { mcpServer?: Partial<MCPServerSettings> }>(
    configPath,
    {},
  )
  const resolved = resolveMCPServerSettings(globalConfig.mcpServer)
  // 首次运行自动落盘默认令牌，确保跨重启与外部 stdio 桥接令牌一致
  if (!globalConfig.mcpServer?.authToken || globalConfig.mcpServer.authToken.trim().length < 16) {
    saveMCPServerSettings(resolved, configPath)
  }
  return resolved
}

export function saveMCPServerSettings(
  patch: Partial<MCPServerSettings>,
  configPath: string = GLOBAL_CONFIG_PATH,
): MCPServerSettings {
  const existing = readJsonFile<Record<string, unknown>>(configPath, {})
  const current = resolveMCPServerSettings(existing.mcpServer as Partial<MCPServerSettings> | undefined)
  const next: MCPServerSettings = {
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled,
    port: patch.port !== undefined ? normalizeMCPPort(patch.port) : current.port,
    requireAuth: typeof patch.requireAuth === 'boolean' ? patch.requireAuth : current.requireAuth,
    authToken: typeof patch.authToken === 'string' && patch.authToken.trim().length >= 16
      ? patch.authToken.trim()
      : current.authToken,
  }
  writeJsonFile(configPath, {
    ...existing,
    mcpServer: next,
  })
  return next
}

export function writeMCPDiscoveryFile(
  record: MCPDiscoveryRecord,
  velaHome: string = VELA_HOME,
): string {
  const filePath = getMCPDiscoveryPath(velaHome)
  writeJsonFile(filePath, record)
  try {
    fs.chmodSync(filePath, 0o600)
  } catch {
    // Windows 等平台不支持 POSIX chmod，忽略
  }
  return filePath
}

export function removeMCPDiscoveryFile(velaHome: string = VELA_HOME, onlyIfPidMatches?: number): void {
  const filePath = getMCPDiscoveryPath(velaHome)
  try {
    if (!fs.existsSync(filePath)) return
    if (onlyIfPidMatches !== undefined) {
      const existing = readJsonFile<Partial<MCPDiscoveryRecord>>(filePath, {})
      if (existing.pid !== undefined && existing.pid !== onlyIfPidMatches) return
    }
    fs.unlinkSync(filePath)
  } catch {
    // 退出清理失败不应阻断关闭
  }
}

export function buildMCPUrls(port: number, host: string = MCP_DEFAULT_HOST) {
  const origin = `http://${host}:${port}`
  return {
    origin,
    url: `${origin}/mcp`,
    sseUrl: `${origin}/sse`,
    healthUrl: `${origin}/health`,
  }
}

export function resolveStdioBridgeScript(): string {
  const candidates = [
    path.join(process.resourcesPath ?? '', 'mcp', 'inkweaver-mcp.mjs'),
    path.join(process.env.APP_ROOT ?? process.cwd(), 'scripts', 'inkweaver-mcp.mjs'),
    path.resolve(process.cwd(), 'scripts', 'inkweaver-mcp.mjs'),
  ].filter(Boolean)
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate
    } catch {
      // ignore
    }
  }
  return path.join(process.env.APP_ROOT ?? process.cwd(), 'scripts', 'inkweaver-mcp.mjs')
}
