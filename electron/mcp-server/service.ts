/**
 * InkWeaver MCP Server 主进程服务与 IPC 控制器
 *
 * 负责：
 * - 随桌面端自动启动/停止 Loopback MCP HTTP Server
 * - 维护 ~/.vela/mcp-server.json 供外部 stdio 桥接自动发现
 * - 串行化外部 Agent 对当前打开项目 SQLite 的全部操作
 * - 将数据变更、项目切换、UI 控制指令实时推送到渲染进程
 * - 向设置界面暴露状态/启停/令牌管理/活动日志/客户端配置片段
 */

import fs from 'node:fs'
import path from 'node:path'
import { app, BrowserWindow, ipcMain } from 'electron'
import { closeProjectDatabase, getCurrentProjectPath, initProjectDatabase } from '../database'
import { ProjectCoreRepository } from '../repositories/project-core-repository'
import { projectAccess } from '../services/project-access'
import { sanitizeProjectName } from '../controllers/project-path'
import { DIR_PROMPTS } from '../../src/shared/project-paths'
import { resolveWritingLanguage } from '../../src/shared/writing-language'
import { RECENT_PROJECTS_PATH, VELA_HOME, readJsonFile, writeJsonFile } from '../utils/config-utils'
import { removeDirectoryWithWindowsRetry } from '../utils/remove-directory'
import { sameProjectPathKey } from '../../src/shared/project-session-context'
import { runtimeLogger } from '../services/runtime-logger'
import { clearKnowledgeBase, getKnowledgeStats, getVectorlessCount, importText, listDocuments, removeDocument, searchKnowledgeFTS } from '../knowledge-base'
import {
  buildMCPUrls,
  generateMCPAuthToken,
  getMCPDiscoveryPath,
  loadMCPServerSettings,
  removeMCPDiscoveryFile,
  resolveStdioBridgeScript,
  saveMCPServerSettings,
  writeMCPDiscoveryFile,
} from './config'
import { MCPHttpServer } from './http-server'
import { MCPProtocolHandler } from './protocol'
import { createAllMCPTools } from './tools'
import { createMCPPrompts, createMCPResources, createMCPResourceTemplates } from './resources-prompts'
import {
  MCP_DEFAULT_HOST,
  MCP_DEFAULT_PROTOCOL_VERSION,
  MCP_SERVER_NAME,
  type MCPActivityEntry,
  type MCPClientConfigSnippets,
  type MCPDataChangeEvent,
  type MCPRecentProjectEntry,
  type MCPServerContext,
  type MCPServerRunState,
  type MCPServerSettings,
  type MCPServerStatus,
  type MCPUICommand,
} from './types'

const MAX_ACTIVITY_ENTRIES = 100

interface RecentProjectRow {
  name: string
  path: string
  updatedAt: string
}

function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue
    win.webContents.send(channel, payload)
  }
}

function loadRecent(): RecentProjectRow[] {
  return readJsonFile<RecentProjectRow[]>(RECENT_PROJECTS_PATH, [])
}

function upsertRecent(entry: RecentProjectRow): void {
  const filtered = loadRecent().filter((row) => !sameProjectPathKey(row.path, entry.path))
  filtered.unshift(entry)
  writeJsonFile(RECENT_PROJECTS_PATH, filtered.slice(0, 20))
}

function removeRecent(projectPath: string): void {
  const filtered = loadRecent().filter((row) => !sameProjectPathKey(row.path, projectPath))
  writeJsonFile(RECENT_PROJECTS_PATH, filtered)
}

export class InkWeaverMCPServerService {
  private settings: MCPServerSettings | null = null
  private httpServer: MCPHttpServer | null = null
  private state: MCPServerRunState = 'stopped'
  private lastError: string | undefined
  private startedAt: string | undefined
  private activeSessions = 0
  private readonly activity: MCPActivityEntry[] = []
  private queue: Promise<void> = Promise.resolve()

  private readonly tools = createAllMCPTools()
  private readonly resources = createMCPResources()
  private readonly resourceTemplates = createMCPResourceTemplates()
  private readonly prompts = createMCPPrompts()

  private ensureSettings(): MCPServerSettings {
    if (!this.settings) {
      this.settings = loadMCPServerSettings()
    }
    return this.settings
  }

  getSettings(): MCPServerSettings {
    return { ...this.ensureSettings() }
  }

  getStatus(): MCPServerStatus {
    const settings = this.ensureSettings()
    const actualPort = this.httpServer?.port ?? settings.port
    const running = this.state === 'running' && this.httpServer !== null
    const urls = buildMCPUrls(actualPort, MCP_DEFAULT_HOST)
    return {
      state: this.state,
      enabled: settings.enabled,
      host: MCP_DEFAULT_HOST,
      port: actualPort,
      url: running ? urls.url : null,
      sseUrl: running ? urls.sseUrl : null,
      healthUrl: running ? urls.healthUrl : null,
      requireAuth: settings.requireAuth,
      activeSessions: this.activeSessions,
      toolCount: this.tools.length,
      resourceCount: this.resources.length + this.resourceTemplates.length,
      promptCount: this.prompts.length,
      discoveryFile: getMCPDiscoveryPath(),
      stdioBridgeScript: resolveStdioBridgeScript(),
      activeProjectPath: getCurrentProjectPath(),
      ...(this.lastError ? { error: this.lastError } : {}),
      ...(this.startedAt ? { startedAt: this.startedAt } : {}),
    }
  }

  getActivity(): MCPActivityEntry[] {
    return [...this.activity]
  }

  clearActivity(): void {
    this.activity.length = 0
  }

  getClientConfigSnippets(): MCPClientConfigSnippets {
    const settings = this.ensureSettings()
    const port = this.httpServer?.port ?? settings.port
    const urls = buildMCPUrls(port, MCP_DEFAULT_HOST)
    const bridgeScript = resolveStdioBridgeScript()
    const headers = settings.requireAuth ? { Authorization: `Bearer ${settings.authToken}` } : {}
    const activePath = getCurrentProjectPath()
    const activeName = (() => {
      try { return activePath ? (ProjectCoreRepository.get()?.projectName ?? '') : '' } catch { return '' }
    })()
    const authLineZh = settings.requireAuth
      ? `- 鉴权请求头：\`Authorization: Bearer ${settings.authToken}\``
      : '- 鉴权：当前已关闭 Bearer Token（仅限本机 127.0.0.1 访问）'
    const authLineEn = settings.requireAuth
      ? `- Auth header: \`Authorization: Bearer ${settings.authToken}\``
      : '- Auth: Bearer Token disabled (loopback 127.0.0.1 only)'
    const projectLineZh = activePath
      ? `- 当前打开作品：《${activeName || '未命名'}》（路径：\`${activePath}\`）`
      : '- 当前打开作品：尚未打开，请先调用 \`inkweaver_list_projects\` 查看或 \`inkweaver_open_project\` / \`inkweaver_create_project\`'
    const projectLineEn = activePath
      ? `- Currently open novel: "${activeName || 'Untitled'}" (path: \`${activePath}\`)`
      : '- Currently open novel: none yet — call \`inkweaver_list_projects\`, \`inkweaver_open_project\`, or \`inkweaver_create_project\` first'

    const agentPromptZh = [
      '你现在可以接入我本机正在运行的「织墨 InkWeaver」小说创作软件，通过官方 MCP 服务器直接读取并修改我的小说全部内容，还可以操控桌面端界面。',
      '',
      '## 连接信息（仅本机 127.0.0.1）',
      `- Streamable HTTP 端点：\`${urls.url}\``,
      `- Legacy SSE 端点：\`${urls.sseUrl}\``,
      `- 健康检查：\`${urls.healthUrl}\``,
      authLineZh,
      `- stdio 桥接命令（支持 Claude Desktop / Codex / DSH 等）：\`node "${bridgeScript}"\``,
      `- 自动发现文件：\`${getMCPDiscoveryPath()}\``,
      `- 已暴露能力：${this.tools.length} 个 MCP Tools、${this.resources.length + this.resourceTemplates.length} 个 Resources、${this.prompts.length} 个 Prompts`,
      projectLineZh,
      '',
      '## 接入方式（任选其一）',
      '1. 如果你支持 HTTP MCP，直接连接 Streamable HTTP 端点并带上上面的 Authorization 请求头。',
      `2. 如果你只支持 stdio MCP，请以命令 \`node "${bridgeScript}"\` 启动桥接器（它会自动读取发现文件完成连接与鉴权）。`,
      '',
      '## 推荐工作流',
      '1. 先调用 \`inkweaver_get_status\` 和 \`inkweaver_get_project_overview\` 确认当前打开的小说、蓝图、角色、定稿进度与伏笔情况。',
      '2. 在做批量或破坏性修改前，先调用 \`inkweaver_create_snapshot\` 创建一个安全备份。',
      '3. 读取内容：\`inkweaver_get_project_core\`、\`inkweaver_list_blueprints\`、\`inkweaver_list_characters\`、\`inkweaver_get_chapter_content\`、\`inkweaver_search_content\`。',
      '4. 修改内容：',
      '   - 改设定与大纲：\`inkweaver_update_project_core\`',
      '   - 改章节蓝图：\`inkweaver_upsert_blueprint\` / \`inkweaver_upsert_blueprints_batch\`',
      '   - 改角色卡与动态状态：\`inkweaver_upsert_character\` / \`inkweaver_update_character_state\` / \`inkweaver_save_all_characters\`',
      '   - 写新草稿或改正文：\`inkweaver_create_draft\`、\`inkweaver_update_draft_content\`、\`inkweaver_edit_draft_text\`（推荐局部精确替换，节省 token）',
      '   - 正式定稿发布：\`inkweaver_finalize_chapter\`',
      '   - 审稿/修订/伏笔/交接/连续性：对应的 \`inkweaver_create_review\`、\`inkweaver_create_revision\`、\`inkweaver_create_narrative_thread\`、\`inkweaver_save_handoff\`、\`inkweaver_save_continuity\` 等工具。',
      '5. 修改后桌面端界面会自动实时刷新；如需帮我跳到指定页面或章节，调用 \`inkweaver_ui_control\`。',
      '',
      '请先连接并调用 \`inkweaver_get_status\`，然后告诉我你看到的作品状态。',
    ].join('\n')

    const agentPromptEn = [
      'You can now connect directly to my running local "InkWeaver" novel studio via its built-in MCP server to read/edit the entire novel and control the desktop UI.',
      '',
      '## Connection Details (loopback 127.0.0.1 only)',
      `- Streamable HTTP endpoint: \`${urls.url}\``,
      `- Legacy SSE endpoint: \`${urls.sseUrl}\``,
      `- Health check: \`${urls.healthUrl}\``,
      authLineEn,
      `- stdio bridge command (Claude Desktop / Codex / DSH): \`node "${bridgeScript}"\``,
      `- Discovery file: \`${getMCPDiscoveryPath()}\``,
      `- Surface: ${this.tools.length} tools, ${this.resources.length + this.resourceTemplates.length} resources, ${this.prompts.length} prompts`,
      projectLineEn,
      '',
      '## How to Connect',
      '1. If you support HTTP MCP, connect to the Streamable HTTP URL with the Authorization header above.',
      `2. If you support stdio MCP, launch \`node "${bridgeScript}"\` (it auto-discovers the live app and token).`,
      '',
      '## Recommended Workflow',
      '1. Start with \`inkweaver_get_status\` and \`inkweaver_get_project_overview\`.',
      '2. Call \`inkweaver_create_snapshot\` before large or destructive edits.',
      '3. Read with \`inkweaver_get_project_core\`, \`inkweaver_list_blueprints\`, \`inkweaver_list_characters\`, \`inkweaver_get_chapter_content\`, \`inkweaver_search_content\`.',
      '4. Edit with \`inkweaver_update_project_core\`, \`inkweaver_upsert_blueprint\`, \`inkweaver_upsert_character\`, \`inkweaver_create_draft\`, \`inkweaver_edit_draft_text\` (preferred surgical edit), \`inkweaver_update_draft_content\`, and finalize with \`inkweaver_finalize_chapter\`.',
      '5. Use \`inkweaver_ui_control\` to navigate the live desktop UI or notify me.',
      '',
      'Connect now, call \`inkweaver_get_status\`, and summarize what you see.',
    ].join('\n')

    return {
      claudeDesktop: {
        mcpServers: {
          inkweaver: {
            command: 'node',
            args: [bridgeScript],
          },
        },
      },
      cursor: {
        mcpServers: {
          inkweaver: {
            url: urls.url,
            ...(settings.requireAuth ? { headers } : {}),
          },
        },
      },
      streamableHttp: {
        type: 'http',
        url: urls.url,
        ...(settings.requireAuth ? { headers } : {}),
      },
      stdioCommand: `node "${bridgeScript}"`,
      curlHealth: `curl -s ${urls.healthUrl}`,
      curlListTools: settings.requireAuth
        ? `curl -s -X POST ${urls.url} -H "Content-Type: application/json" -H "Authorization: Bearer ${settings.authToken}" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`
        : `curl -s -X POST ${urls.url} -H "Content-Type: application/json" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`,
      agentPromptZh,
      agentPromptEn,
    }
  }

  private withLock<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(operation, operation)
    this.queue = next.then(() => undefined, () => undefined)
    return next
  }

  private createContext(): MCPServerContext {
    return {
      mode: 'live',
      appVersion: app.getVersion(),
      velaHome: VELA_HOME,
      getActiveProjectPath: () => getCurrentProjectPath(),
      requireProjectPath: () => {
        const current = getCurrentProjectPath()
        if (!current) {
          throw new Error('当前没有打开任何小说项目。请先调用 inkweaver_list_projects 查看项目，再用 inkweaver_open_project 打开，或调用 inkweaver_create_project 新建。')
        }
        return current
      },
      listRecentProjects: (): MCPRecentProjectEntry[] => {
        const active = getCurrentProjectPath()
        return loadRecent().map((row) => ({
          name: row.name,
          path: row.path,
          updatedAt: row.updatedAt,
          exists: fs.existsSync(row.path),
          active: active !== null && sameProjectPathKey(active, row.path),
        }))
      },
      openProject: async (projectPath: string) => {
        const trusted = projectAccess.adoptLegacyProject(projectAccess.probeExistingProject(projectPath))
        const resolvedPath = trusted.rootPath
        initProjectDatabase(resolvedPath)
        const core = ProjectCoreRepository.get()
        const name = core?.projectName || path.basename(resolvedPath)
        upsertRecent({ name, path: resolvedPath, updatedAt: new Date().toISOString() })
        broadcast('mcp-server:project-opened', { projectPath: resolvedPath, projectName: name })
        return { projectPath: resolvedPath, projectName: name, projectId: trusted.projectId }
      },
      createProject: async (params) => {
        const projectName = sanitizeProjectName(params.name)
        const created = projectAccess.createProject(params.path, projectName)
        const projectDir = created.rootPath
        fs.mkdirSync(path.join(projectDir, DIR_PROMPTS), { recursive: true })
        initProjectDatabase(projectDir)
        ProjectCoreRepository.init(projectName, resolveWritingLanguage(params.writingLanguage))
        ProjectCoreRepository.update({
          genre: params.genre ?? '',
          targetAudience: params.targetAudience ?? '',
        })
        upsertRecent({ name: projectName, path: projectDir, updatedAt: new Date().toISOString() })
        broadcast('mcp-server:project-opened', { projectPath: projectDir, projectName })
        return { projectPath: projectDir, projectName, projectId: created.projectId }
      },
      closeProject: async () => {
        closeProjectDatabase()
        broadcast('mcp-server:data-changed', { scope: 'project', action: 'closed', projectPath: null, timestamp: new Date().toISOString() })
      },
      forgetRecentProject: async (projectPath: string) => {
        if (fs.existsSync(projectPath)) {
          return { success: false, error: '项目目录仍存在，请使用 inkweaver_delete_project 或保留记录' }
        }
        removeRecent(projectPath)
        return { success: true }
      },
      deleteProject: async (projectPath: string) => {
        const trusted = projectAccess.probeExistingProject(projectPath)
        const resolvedPath = trusted.rootPath
        const active = getCurrentProjectPath()
        if (active && sameProjectPathKey(active, resolvedPath)) {
          closeProjectDatabase()
        }
        await removeDirectoryWithWindowsRetry(resolvedPath)
        removeRecent(resolvedPath)
        return { success: true, deletedPath: resolvedPath }
      },
      emitDataChange: (event) => {
        const full: MCPDataChangeEvent = {
          ...event,
          timestamp: new Date().toISOString(),
        }
        broadcast('mcp-server:data-changed', full)
      },
      dispatchUI: async (command: MCPUICommand) => {
        if (command.type === 'window-action') {
          const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed())
          if (!win) return { ok: false, note: '没有活跃窗口' }
          if (command.action === 'show') win.show()
          else if (command.action === 'focus') { if (win.isMinimized()) win.restore(); win.show(); win.focus() }
          else if (command.action === 'minimize') win.minimize()
          else if (command.action === 'maximize') { if (win.isMaximized()) win.unmaximize(); else win.maximize() }
          return { ok: true }
        }
        broadcast('mcp-server:ui-command', command)
        return { ok: true }
      },
      knowledgeBase: {
        stats: async (projectPath: string) => getKnowledgeStats(projectPath),
        listDocuments: async (projectPath: string) => listDocuments(projectPath),
        search: async (projectPath: string, query: string, topK = 10) => searchKnowledgeFTS(query, projectPath, topK),
        importText: async (projectPath: string, fileName: string, text: string) => importText(
          text,
          fileName,
          projectPath,
          'local',
          { baseUrl: '', apiKey: '' },
        ),
        removeDocument: async (projectPath: string, docId: string) => removeDocument(docId, projectPath),
        clearAll: async (projectPath: string) => clearKnowledgeBase(projectPath),
        vectorlessCount: async (projectPath: string) => getVectorlessCount(projectPath),
      },
      withLock: (op) => this.withLock(op),
      getStatusSnapshot: () => this.getStatus(),
    }
  }

  private pushActivity(entry: MCPActivityEntry): void {
    this.activity.unshift(entry)
    if (this.activity.length > MAX_ACTIVITY_ENTRIES) {
      this.activity.length = MAX_ACTIVITY_ENTRIES
    }
    broadcast('mcp-server:activity', entry)
  }

  private emitStatus(): void {
    broadcast('mcp-server:status-changed', this.getStatus())
  }

  async startIfEnabled(): Promise<MCPServerStatus> {
    const settings = this.ensureSettings()
    if (!settings.enabled) {
      this.state = 'stopped'
      this.emitStatus()
      return this.getStatus()
    }
    return this.start()
  }

  async start(): Promise<MCPServerStatus> {
    if (this.httpServer && this.state === 'running') return this.getStatus()
    await this.stop()

    const settings = this.ensureSettings()
    this.state = 'starting'
    this.lastError = undefined
    this.emitStatus()

    const protocolHandler = new MCPProtocolHandler({
      registry: {
        tools: this.tools,
        resources: this.resources,
        resourceTemplates: this.resourceTemplates,
        prompts: this.prompts,
      },
      context: this.createContext(),
      onActivity: (entry) => this.pushActivity(entry),
    })

    const server = new MCPHttpServer({
      host: MCP_DEFAULT_HOST,
      port: settings.port,
      requireAuth: settings.requireAuth,
      authToken: settings.authToken,
      appVersion: app.getVersion(),
      handler: protocolHandler,
      getActiveProjectName: () => {
        try { return getCurrentProjectPath() ? (ProjectCoreRepository.get()?.projectName ?? null) : null } catch { return null }
      },
      onSessionCountChange: (count) => {
        this.activeSessions = count
        this.emitStatus()
      },
    })

    try {
      const { host, port } = await server.start()
      this.httpServer = server
      this.state = 'running'
      this.startedAt = new Date().toISOString()
      const urls = buildMCPUrls(port, host)
      writeMCPDiscoveryFile({
        server: MCP_SERVER_NAME,
        version: app.getVersion(),
        protocolVersion: MCP_DEFAULT_PROTOCOL_VERSION,
        host,
        port,
        url: urls.url,
        sseUrl: urls.sseUrl,
        healthUrl: urls.healthUrl,
        requireAuth: settings.requireAuth,
        ...(settings.requireAuth ? { authToken: settings.authToken } : {}),
        pid: process.pid,
        updatedAt: new Date().toISOString(),
      })
      runtimeLogger.info('mcp-server', `InkWeaver MCP 服务器已启动: ${urls.url}`, {
        port,
        tools: this.tools.length,
        requireAuth: settings.requireAuth,
      })
    } catch (error) {
      this.httpServer = null
      this.state = 'error'
      this.lastError = error instanceof Error ? error.message : String(error)
      runtimeLogger.error('mcp-server', 'InkWeaver MCP 服务器启动失败', { error: this.lastError })
    }
    this.emitStatus()
    return this.getStatus()
  }

  async stop(): Promise<MCPServerStatus> {
    const current = this.httpServer
    this.httpServer = null
    if (current) {
      await current.stop()
    }
    removeMCPDiscoveryFile(VELA_HOME, process.pid)
    this.activeSessions = 0
    this.state = 'stopped'
    this.startedAt = undefined
    this.emitStatus()
    return this.getStatus()
  }

  async updateSettings(patch: Partial<MCPServerSettings>): Promise<{ settings: MCPServerSettings; status: MCPServerStatus }> {
    const next = saveMCPServerSettings(patch)
    this.settings = next
    const status = next.enabled ? await this.start() : await this.stop()
    return { settings: next, status }
  }

  async regenerateToken(): Promise<{ settings: MCPServerSettings; status: MCPServerStatus }> {
    return this.updateSettings({ authToken: generateMCPAuthToken() })
  }
}

export const mcpServerService = new InkWeaverMCPServerService()

export function registerMCPServerHandlers(): void {
  ipcMain.handle('mcp-server:get-status', async () => mcpServerService.getStatus())
  ipcMain.handle('mcp-server:get-settings', async () => mcpServerService.getSettings())
  ipcMain.handle('mcp-server:update-settings', async (_event, patch: Partial<MCPServerSettings>) => {
    try {
      const result = await mcpServerService.updateSettings(patch)
      return { success: true, ...result }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle('mcp-server:start', async () => mcpServerService.start())
  ipcMain.handle('mcp-server:stop', async () => mcpServerService.stop())
  ipcMain.handle('mcp-server:restart', async () => mcpServerService.start())
  ipcMain.handle('mcp-server:regenerate-token', async () => mcpServerService.regenerateToken())
  ipcMain.handle('mcp-server:get-activity', async () => mcpServerService.getActivity())
  ipcMain.handle('mcp-server:clear-activity', async () => {
    mcpServerService.clearActivity()
    return { success: true }
  })
  ipcMain.handle('mcp-server:get-client-config', async () => mcpServerService.getClientConfigSnippets())
}
