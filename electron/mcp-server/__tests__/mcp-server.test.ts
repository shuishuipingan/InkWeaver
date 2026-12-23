import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeProjectDatabase, getCurrentProjectPath, initProjectDatabase } from '../../database'
import { ProjectCoreRepository } from '../../repositories/project-core-repository'
import { MCPHttpServer } from '../http-server'
import { MCPProtocolHandler } from '../protocol'
import { createAllMCPTools } from '../tools'
import { createMCPPrompts, createMCPResources, createMCPResourceTemplates } from '../resources-prompts'
import { normalizeMCPPort, resolveMCPServerSettings, writeMCPDiscoveryFile, removeMCPDiscoveryFile } from '../config'
import type { MCPDataChangeEvent, MCPServerContext, MCPUICommand } from '../types'

describe('InkWeaver MCP Server', () => {
  let tempRoot: string
  let projectDir: string
  let velaHome: string
  let server: MCPHttpServer
  let baseUrl: string
  let authToken: string
  let emittedChanges: Array<Omit<MCPDataChangeEvent, 'timestamp'>>
  let dispatchedUI: MCPUICommand[]

  async function rpc(method: string, params?: Record<string, unknown>, id: number | string = 1, headers?: Record<string, string>) {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authToken}`,
        ...(headers ?? {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }),
    })
    const body = await res.json() as Record<string, unknown>
    return { status: res.status, headers: res.headers, body }
  }

  async function callTool(name: string, args: Record<string, unknown> = {}) {
    const res = await rpc('tools/call', { name, arguments: args })
    expect(res.status).toBe(200)
    const result = res.body.result as { content: Array<{ type: string; text: string }>; isError?: boolean; structuredContent?: Record<string, unknown> }
    return result
  }

  function parseToolJson<T = Record<string, unknown>>(result: { content: Array<{ text: string }>; isError?: boolean }): T {
    expect(result.isError).not.toBe(true)
    return JSON.parse(result.content[0]!.text) as T
  }

  beforeEach(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'inkweaver-mcp-test-'))
    projectDir = path.join(tempRoot, 'demo-novel')
    velaHome = path.join(tempRoot, 'vela-home')
    fs.mkdirSync(projectDir, { recursive: true })
    fs.mkdirSync(path.join(velaHome, 'prompts'), { recursive: true })
    initProjectDatabase(projectDir, randomBytes(32))
    ProjectCoreRepository.init('测试长篇', 'zh-CN')

    emittedChanges = []
    dispatchedUI = []
    authToken = 'test-token-' + randomBytes(16).toString('hex')
    let queue: Promise<void> = Promise.resolve()

    const context: MCPServerContext = {
      mode: 'live',
      appVersion: '1.5.1',
      velaHome,
      getActiveProjectPath: () => getCurrentProjectPath(),
      requireProjectPath: () => {
        const p = getCurrentProjectPath()
        if (!p) throw new Error('No project open')
        return p
      },
      listRecentProjects: () => [{ name: '测试长篇', path: projectDir, updatedAt: new Date().toISOString(), exists: true, active: true }],
      openProject: async (p) => ({ projectPath: p, projectName: '测试长篇', projectId: 'demo' }),
      createProject: async (params) => ({ projectPath: path.join(params.path, params.name), projectName: params.name, projectId: 'created' }),
      emitDataChange: (ev) => { emittedChanges.push(ev) },
      dispatchUI: async (cmd) => { dispatchedUI.push(cmd); return { ok: true } },
      withLock: (op) => {
        const next = queue.then(op, op)
        queue = next.then(() => undefined, () => undefined)
        return next
      },
      getStatusSnapshot: () => ({
        state: 'running',
        enabled: true,
        host: '127.0.0.1',
        port: server.port,
        url: `${baseUrl}/mcp`,
        sseUrl: `${baseUrl}/sse`,
        healthUrl: `${baseUrl}/health`,
        requireAuth: true,
        activeSessions: server.sessionCount,
        toolCount: createAllMCPTools().length,
        resourceCount: 10,
        promptCount: 3,
        discoveryFile: path.join(velaHome, 'mcp-server.json'),
        stdioBridgeScript: path.resolve('scripts/inkweaver-mcp.mjs'),
        activeProjectPath: projectDir,
      }),
    }

    const handler = new MCPProtocolHandler({
      registry: {
        tools: createAllMCPTools(),
        resources: createMCPResources(),
        resourceTemplates: createMCPResourceTemplates(),
        prompts: createMCPPrompts(),
      },
      context,
    })

    server = new MCPHttpServer({
      port: 0,
      requireAuth: true,
      authToken,
      appVersion: '1.5.1',
      handler,
      getActiveProjectName: () => ProjectCoreRepository.get()?.projectName ?? null,
    })
    const bound = await server.start()
    baseUrl = `http://${bound.host}:${bound.port}`
  })

  afterEach(async () => {
    removeMCPDiscoveryFile(velaHome)
    await server.stop()
    closeProjectDatabase()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  it('enforces loopback security, auth token, and exposes secret-free /health', async () => {
    const health = await fetch(`${baseUrl}/health`)
    expect(health.status).toBe(200)
    const healthJson = await health.json() as Record<string, unknown>
    expect(healthJson.ok).toBe(true)
    expect(healthJson.server).toBe('inkweaver')
    expect(healthJson.activeProjectName).toBe('测试长篇')
    expect(JSON.stringify(healthJson)).not.toContain(authToken)

    const noAuth = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    })
    expect(noAuth.status).toBe(401)

    const badOrigin = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authToken}`,
        Origin: 'https://evil.example.com',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    })
    expect(badOrigin.status).toBe(403)
  })

  it('completes MCP initialize handshake, lists tools/resources/prompts, and tracks session cleanup', async () => {
    const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } })
    expect(init.status).toBe(200)
    const sessionId = init.headers.get('mcp-session-id')
    expect(sessionId).toBeTruthy()
    expect((init.body.result as { protocolVersion: string }).protocolVersion).toBe('2025-03-26')
    expect(server.sessionCount).toBe(1)

    const list = await rpc('tools/list')
    const tools = (list.body.result as { tools: Array<{ name: string }> }).tools
    expect(tools.length).toBeGreaterThanOrEqual(50)
    expect(tools.some((t) => t.name === 'inkweaver_edit_draft_text')).toBe(true)
    expect(tools.some((t) => t.name === 'inkweaver_ui_control')).toBe(true)

    const del = await fetch(`${baseUrl}/mcp`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${authToken}`, 'Mcp-Session-Id': sessionId! },
    })
    expect(del.status).toBe(204)
    expect(server.sessionCount).toBe(0)
  })

  it('performs full novel read/write lifecycle across core, blueprints, characters, drafts, reviews, revisions, threads, snapshots, export, and UI control', async () => {
    // 1. Project core
    const updatedCore = parseToolJson(await callTool('inkweaver_update_project_core', {
      genre: '仙侠',
      premise: '凡人执笔改写天命',
      writingStyle: '冷峻克制，短句留白',
      globalGuidance: '避免现代网络用语',
    }))
    expect(updatedCore.genre).toBe('仙侠')
    expect(updatedCore.premise).toBe('凡人执笔改写天命')

    // 2. Blueprint
    const bp = parseToolJson(await callTool('inkweaver_upsert_blueprint', {
      chapterNumber: 1,
      title: '雪夜执笔',
      purpose: '建立主角处境与悬念',
      characters: ['沈砚'],
      mustAvoid: '不要提前揭示幕后黑手',
    }))
    expect(bp.title).toBe('雪夜执笔')

    // 3. Character & dynamic state
    const char = parseToolJson(await callTool('inkweaver_upsert_character', {
      name: '沈砚',
      role: 'protagonist',
      personality: '沉静寡言',
    }))
    expect(char.name).toBe('沈砚')
    const charState = parseToolJson(await callTool('inkweaver_update_character_state', {
      name: '沈砚',
      location: '北境驿站',
      updatedAtChapter: 1,
    }))
    expect((charState.currentState as { location: string }).location).toBe('北境驿站')

    // 4. Draft create, surgical edit, search
    const draft = parseToolJson<{ id: number; wordCount: number }>(await callTool('inkweaver_create_draft', {
      chapterNumber: 1,
      content: '雪落满檐。沈砚推开木窗，看见远山灯火微明。灯火忽明忽暗。',
    }))
    expect(draft.id).toBeGreaterThan(0)

    // Ambiguous edit should fail closed
    const ambiguous = await callTool('inkweaver_edit_draft_text', {
      draftId: draft.id,
      oldText: '灯火',
      newText: '烛光',
    })
    expect(ambiguous.isError).toBe(true)

    // Unique surgical edit succeeds
    const edited = parseToolJson<{ replacements: number }>(await callTool('inkweaver_edit_draft_text', {
      draftId: draft.id,
      oldText: '推开木窗',
      newText: '缓缓推开木窗',
    }))
    expect(edited.replacements).toBe(1)

    const ch = parseToolJson<{ draft: { content: string } }>(await callTool('inkweaver_get_chapter_content', { chapterNumber: 1 }))
    expect(ch.draft.content).toContain('缓缓推开木窗')

    const search = parseToolJson<{ count: number }>(await callTool('inkweaver_search_content', { query: '木窗' }))
    expect(search.count).toBeGreaterThanOrEqual(1)

    // 5. Review + revision + merge
    const review = parseToolJson<{ id: number }>(await callTool('inkweaver_create_review', {
      draftId: draft.id,
      content: '开篇意象克制，可再强化风雪声。',
    }))
    expect(review.id).toBeGreaterThan(0)
    const rev = parseToolJson<{ id: number }>(await callTool('inkweaver_create_revision', {
      draftId: draft.id,
      revisionType: 'review-fix',
      reviewSourceId: review.id,
      content: '雪落满檐，风声紧逼。沈砚缓缓推开木窗，看见远山灯火微明。',
    }))
    parseToolJson(await callTool('inkweaver_apply_revision_merge', { revisionId: rev.id, targetDraftId: draft.id }))
    const merged = parseToolJson<{ draft: { content: string } }>(await callTool('inkweaver_get_chapter_content', { chapterNumber: 1 }))
    expect(merged.draft.content).toContain('风声紧逼')

    // 6. Narrative threads & exemptions
    const thread = parseToolJson<{ id: number }>(await callTool('inkweaver_create_narrative_thread', {
      title: '断笔来源',
      type: '伏笔',
      targetStartChapter: 1,
      targetEndChapter: 12,
      authorIntent: '揭示主角祖父旧案',
      lane: 'main',
    }))
    expect(thread.id).toBeGreaterThan(0)
    parseToolJson(await callTool('inkweaver_save_consistency_exemption', { stableFactKey: 'k1', reason: '刻意安排' }))
    expect(parseToolJson<{ count: number }>(await callTool('inkweaver_list_consistency_exemptions')).count).toBe(1)

    // 7. Snapshot create + verify
    const snap = parseToolJson<{ snapshotId: string }>(await callTool('inkweaver_create_snapshot', { label: 'pre-ch2' }))
    expect(snap.snapshotId).toBeTruthy()
    const verify = parseToolJson<{ valid: boolean }>(await callTool('inkweaver_verify_snapshot', { snapshotId: snap.snapshotId }))
    expect(verify.valid).toBe(true)

    // 8. Export manuscript to project dir
    const exp = parseToolJson<{ savedPath: string; chapterCount: number }>(await callTool('inkweaver_export_manuscript', {
      format: 'markdown',
      saveToProjectPath: 'exports/book.md',
    }))
    expect(exp.chapterCount).toBe(1)
    expect(fs.readFileSync(path.join(projectDir, 'exports/book.md'), 'utf-8')).toContain('风声紧逼')

    // 9. Safe filesystem boundaries
    const badPath = await callTool('inkweaver_fs_read', { path: '../../outside.txt' })
    expect(badPath.isError).toBe(true)
    const badDb = await callTool('inkweaver_fs_write', { path: '.vela/vela.db', content: 'corrupt' })
    expect(badDb.isError).toBe(true)

    // 10. UI control & destructive confirm guard
    parseToolJson(await callTool('inkweaver_ui_control', { type: 'open-chapter', chapterNumber: 1 }))
    expect(dispatchedUI).toEqual([{ type: 'open-chapter', chapterNumber: 1, draftId: undefined }])
    const unsafeClear = await callTool('inkweaver_reset_project_creative_data', { scopes: ['generatedText'], confirm: false })
    expect(unsafeClear.isError).toBe(true)
    expect(emittedChanges.length).toBeGreaterThanOrEqual(8)
  })

  it('serves MCP resources, resource templates, and prompts', async () => {
    await callTool('inkweaver_upsert_blueprint', { chapterNumber: 1, title: '第一章' })
    await callTool('inkweaver_create_draft', { chapterNumber: 1, content: '正文内容测试' })
    const resList = await rpc('resources/list')
    expect((resList.body.result as { resources: unknown[] }).resources.length).toBeGreaterThanOrEqual(5)
    const chRead = await rpc('resources/read', { uri: 'inkweaver://chapters/1' })
    expect(((chRead.body.result as { contents: Array<{ text: string }> }).contents[0]!.text)).toContain('正文内容测试')
    const promptGet = await rpc('prompts/get', { name: 'inkweaver_draft_chapter', arguments: { chapterNumber: '1' } })
    expect(((promptGet.body.result as { messages: Array<{ content: { text: string } }> }).messages[0]!.content.text)).toContain('第一章')
  })

  it('bridges stdio JSON-RPC through scripts/inkweaver-mcp.mjs using discovery file', async () => {
    writeMCPDiscoveryFile({
      server: 'inkweaver',
      version: '1.5.1',
      protocolVersion: '2025-03-26',
      host: '127.0.0.1',
      port: server.port,
      url: `${baseUrl}/mcp`,
      sseUrl: `${baseUrl}/sse`,
      healthUrl: `${baseUrl}/health`,
      requireAuth: true,
      authToken,
      pid: process.pid,
      updatedAt: new Date().toISOString(),
    }, velaHome)

    const bridgeScript = path.resolve('scripts/inkweaver-mcp.mjs')
    const child = spawn(process.execPath, [bridgeScript], {
      env: { ...process.env, AI_NOVEL_VELA_HOME: velaHome },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const stdoutLines: string[] = []
    child.stdout.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf-8').split(/\r?\n/u)) {
        if (line.trim()) stdoutLines.push(line.trim())
      }
    })

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'inkweaver_get_status', arguments: {} } }) + '\n')
    await vi.waitFor(() => {
      expect(stdoutLines.length).toBeGreaterThanOrEqual(1)
    }, { timeout: 10_000 })
    child.stdin.end()
    await new Promise<void>((resolve) => child.once('close', () => resolve()))

    const parsed = JSON.parse(stdoutLines[0]!) as { id: number; result: { content: Array<{ text: string }> } }
    expect(parsed.id).toBe(10)
    const statusPayload = JSON.parse(parsed.result.content[0]!.text) as { activeProject: { name: string } }
    expect(statusPayload.activeProject.name).toBe('测试长篇')
  })

  it('validates MCP server port and auto-generates strong auth tokens', () => {
    expect(normalizeMCPPort(38421)).toBe(38421)
    expect(() => normalizeMCPPort(80)).toThrow()
    expect(() => normalizeMCPPort(99999)).toThrow()
    const resolved = resolveMCPServerSettings()
    expect(resolved.enabled).toBe(true)
    expect(resolved.requireAuth).toBe(true)
    expect(resolved.authToken.length).toBe(64)
  })

  it('covers global config/model redaction, agent conversations, user skills, and safe fs delete', async () => {
    // Redacts MCP token from global config and API keys from models
    fs.writeFileSync(path.join(velaHome, 'config.json'), JSON.stringify({
      theme: 'dark',
      mcpServer: { enabled: true, port: 38421, requireAuth: true, authToken: 'super-secret-mcp-token' },
    }))
    fs.writeFileSync(path.join(velaHome, 'models.json'), JSON.stringify([
      { id: 'm1', name: 'Test Model', apiKey: 'sk-super-secret-key', baseUrl: 'https://example.com', modelName: 'test' },
    ]))
    const cfg = parseToolJson(await callTool('inkweaver_get_global_config'))
    expect(JSON.stringify(cfg)).not.toContain('super-secret-mcp-token')
    const models = parseToolJson<{ models: Array<{ apiKey: string; hasApiKey: boolean }> }>(await callTool('inkweaver_list_models'))
    expect(models.models[0]!.apiKey).toBe('***')
    expect(models.models[0]!.hasApiKey).toBe(true)
    expect(JSON.stringify(models)).not.toContain('sk-super-secret-key')

    // Agent conversations CRUD
    parseToolJson(await callTool('inkweaver_save_agent_conversation', { id: 'conv-1', title: '测试会话', mode: 'chat' }))
    const convs = parseToolJson<{ count: number }>(await callTool('inkweaver_list_agent_conversations'))
    expect(convs.count).toBe(1)
    parseToolJson(await callTool('inkweaver_delete_agent_conversation', { conversationId: 'conv-1' }))

    // User skills lifecycle
    parseToolJson(await callTool('inkweaver_install_user_skill', { name: 'my-skill', content: '# My Skill\nInstructions' }))
    const skills = parseToolJson<{ count: number; items: Array<{ name: string; hasSkillMd: boolean }> }>(await callTool('inkweaver_list_user_skills'))
    expect(skills.count).toBe(1)
    expect(skills.items[0]!.hasSkillMd).toBe(true)
    parseToolJson(await callTool('inkweaver_remove_user_skill', { name: 'my-skill' }))

    // Safe fs_exists and fs_delete protect core DB
    parseToolJson(await callTool('inkweaver_fs_write', { path: 'notes/temp.md', content: 'hi' }))
    expect(parseToolJson<{ exists: boolean }>(await callTool('inkweaver_fs_exists', { path: 'notes/temp.md' })).exists).toBe(true)
    expect((await callTool('inkweaver_fs_delete', { path: '.vela/vela.db', confirm: true })).isError).toBe(true)
    parseToolJson(await callTool('inkweaver_fs_delete', { path: 'notes/temp.md', confirm: true }))
    expect(parseToolJson<{ exists: boolean }>(await callTool('inkweaver_fs_exists', { path: 'notes/temp.md' })).exists).toBe(false)

    // Confirm tool count covers full suite with zero duplicate names
    const list = await rpc('tools/list')
    const tools = (list.body.result as { tools: Array<{ name: string }> }).tools
    expect(tools.length).toBeGreaterThanOrEqual(120)
    expect(new Set(tools.map((t) => t.name)).size).toBe(tools.length)
  })
})
