/**
 * InkWeaver MCP 完整工具注册表
 */

import { createCoreTools } from './tools-core'
import { createAdvancedTools } from './tools-advanced'
import { createCoverageTools } from './tools-coverage'
import type { MCPToolDefinition } from './types'

export function createAllMCPTools(): MCPToolDefinition[] {
  return [...createCoreTools(), ...createAdvancedTools(), ...createCoverageTools()]
}
