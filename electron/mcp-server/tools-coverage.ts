/**
 * InkWeaver MCP 全域补齐工具集（覆盖剩余全部软件能力）
 *
 * - 项目生命周期：close / delete / forget-recent
 * - 蓝图范围原子提交与角色同步
 * - 定稿批量导入
 * - 角色提取候选
 * - 章节删除中断恢复
 * - 后处理运行状态
 * - 内置助手会话历史
 * - 全局配置（脱敏且隔离 MCP 令牌）
 * - 全局模型配置（API Key 脱敏）
 * - 用户自定义技能（skills）
 * - 知识库清空与无向量计数
 * - 项目内文件存在检查与安全删除
 */

import fs from 'node:fs'
import path from 'node:path'
import { BlueprintRepository, type BlueprintRangeCommitRequest } from '../repositories/blueprint-repository'
import { FinalizedDraftImportRepository } from '../repositories/finalized-draft-import-repository'
import { CharacterExtractionCandidateRepository } from '../repositories/character-extraction-candidate-repository'
import { PostProcessRepository } from '../repositories/post-process-repository'
import { AgentConversationRepository } from '../repositories/agent-conversation-repository'
import { chapterDeletionService } from '../services/chapter-deletion-service'
import { assertProjectFilePath } from '../utils/project-context'
import { DEFAULT_GLOBAL_CONFIG, readJsonFile, writeJsonFile } from '../utils/config-utils'
import type { GlobalConfig, ModelProfile } from '../../src/shared/ipc-channels'
import type { FinalizedDraftImportRequest } from '../../src/shared/finalized-draft-import'
import type { CharacterExtractionCandidateStatus } from '../../src/shared/character-extraction'
import type { MCPToolDefinition } from './types'

function asString(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback
}

function asOptionalString(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

function resolveSafeProjectTarget(projectPath: string, target: string, mode: 'existing' | 'writable'): string {
  const candidate = path.isAbsolute(target) ? path.resolve(target) : path.resolve(projectPath, target)
  assertProjectFilePath(candidate, projectPath, mode)
  return candidate
}

function safeSkillDir(velaHome: string, name: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(name) || name === '.' || name === '..') {
    throw new Error('技能名称无效')
  }
  const root = path.resolve(velaHome, 'skills')
  const target = path.resolve(root, name)
  const rel = path.relative(root, target)
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error('技能路径越界')
  }
  return target
}

function redactModelProfile(model: ModelProfile): Record<string, unknown> {
  return {
    ...model,
    apiKey: model.apiKey ? '***' : '',
    hasApiKey: Boolean(model.apiKey),
  }
}

export function createCoverageTools(): MCPToolDefinition[] {
  return [
    // ===== 项目生命周期补齐 =====
    {
      name: 'inkweaver_close_project',
      description: '关闭当前打开的小说项目并释放数据库连接。',
      inputSchema: { type: 'object', properties: {} },
      handler: async (_args, ctx) => {
        if (!ctx.closeProject) throw new Error('当前模式不支持关闭项目')
        await ctx.closeProject()
        return { success: true }
      },
    },
    {
      name: 'inkweaver_forget_recent_project',
      description: '从最近项目列表中清理已不存在的残留项目记录（仅当目录不存在时允许）。',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
      handler: async (args, ctx) => {
        if (!ctx.forgetRecentProject) throw new Error('当前模式不支持清理最近项目')
        return ctx.forgetRecentProject(asString(args.path))
      },
    },
    {
      name: 'inkweaver_delete_project',
      description: '高危操作：永久删除指定路径的小说项目目录及数据库。必须传入 confirm: true。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          confirm: { type: 'boolean' },
        },
        required: ['path', 'confirm'],
      },
      annotations: { destructiveHint: true },
      handler: async (args, ctx) => {
        if (args.confirm !== true) throw new Error('必须显式传入 confirm: true 才能删除整个项目')
        if (!ctx.deleteProject) throw new Error('当前模式不支持删除项目')
        const result = await ctx.deleteProject(asString(args.path))
        ctx.emitDataChange({ scope: 'project', action: 'deleted', projectPath: result.deletedPath })
        return result
      },
    },

    // ===== 蓝图范围提交与角色同步 =====
    {
      name: 'inkweaver_blueprint_commit_range',
      description: '原子提交指定章节范围的蓝图（BlueprintRangeCommitRequest）。',
      inputSchema: {
        type: 'object',
        properties: { request: { type: 'object' } },
        required: ['request'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const receipt = BlueprintRepository.commitRange(args.request as BlueprintRangeCommitRequest)
        ctx.emitDataChange({ scope: 'blueprints', action: 'range-committed', projectPath })
        return receipt
      },
    },
    {
      name: 'inkweaver_blueprint_list_pending_character_sync',
      description: '列出待执行的蓝图角色同步任务。',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      handler: (_args, ctx) => {
        ctx.requireProjectPath()
        const items = BlueprintRepository.listPendingCharacterSyncOperations()
        return { count: items.length, items }
      },
    },
    {
      name: 'inkweaver_blueprint_complete_character_sync',
      description: '将指定蓝图角色同步任务标记为已完成。',
      inputSchema: {
        type: 'object',
        properties: { operationId: { type: 'string' } },
        required: ['operationId'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const op = BlueprintRepository.completeCharacterSyncOperation(asString(args.operationId))
        ctx.emitDataChange({ scope: 'blueprints', action: 'character-sync-completed', projectPath })
        return op
      },
    },

    // ===== 定稿批量导入 =====
    {
      name: 'inkweaver_import_finalized_batch',
      description: '批量导入已有章节为已定稿正文（preview: true 仅预览，否则提交）。',
      inputSchema: {
        type: 'object',
        properties: {
          request: { type: 'object', description: 'FinalizedDraftImportRequest' },
          preview: { type: 'boolean' },
        },
        required: ['request'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const req = args.request as FinalizedDraftImportRequest
        if (args.preview === true) return FinalizedDraftImportRepository.preview(req.chapters)
        const receipt = FinalizedDraftImportRepository.commit(projectPath, req)
        ctx.emitDataChange({ scope: 'drafts', action: 'batch-imported', projectPath })
        return receipt
      },
    },

    // ===== 角色提取候选 =====
    {
      name: 'inkweaver_list_character_extraction_candidates',
      description: '列出指定来源的角色提取候选记录（可按 status 筛选）。',
      inputSchema: {
        type: 'object',
        properties: {
          sourceId: { type: 'string' },
          sourceHash: { type: 'string' },
          status: { type: 'string' },
        },
        required: ['sourceId', 'sourceHash'],
      },
      annotations: { readOnlyHint: true },
      handler: (args, ctx) => {
        ctx.requireProjectPath()
        const status = asOptionalString(args.status) as CharacterExtractionCandidateStatus | undefined
        const raw = CharacterExtractionCandidateRepository.list(asString(args.sourceId), asString(args.sourceHash))
        const items = status ? raw.filter((item) => item.status === status) : raw
        return { count: items.length, items }
      },
    },
    {
      name: 'inkweaver_set_character_extraction_candidate_status',
      description: '更新角色提取候选状态（pending / accepted / rejected / stale / applied）。',
      inputSchema: {
        type: 'object',
        properties: {
          candidateId: { type: 'string' },
          status: { type: 'string', enum: ['pending', 'accepted', 'rejected', 'stale', 'applied'] },
        },
        required: ['candidateId', 'status'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const out = CharacterExtractionCandidateRepository.setStatus(
          asString(args.candidateId),
          asString(args.status) as CharacterExtractionCandidateStatus,
        )
        ctx.emitDataChange({ scope: 'characters', action: 'candidate-status-updated', projectPath })
        return out
      },
    },

    // ===== 章节删除中断恢复 =====
    {
      name: 'inkweaver_list_incomplete_chapter_deletions',
      description: '列出未完成或待重试的已定稿章节删除操作。',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      handler: (_args, ctx) => {
        ctx.requireProjectPath()
        return { operations: chapterDeletionService.listIncomplete() }
      },
    },
    {
      name: 'inkweaver_retry_chapter_deletion',
      description: '重试中断的章节删除操作。',
      inputSchema: {
        type: 'object',
        properties: { operationId: { type: 'string' } },
        required: ['operationId'],
      },
      handler: async (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const res = await chapterDeletionService.retry(projectPath, asString(args.operationId))
        ctx.emitDataChange({ scope: 'drafts', action: 'deletion-retried', projectPath })
        return res
      },
    },
    {
      name: 'inkweaver_confirm_legacy_knowledge_absent',
      description: '确认旧版知识库条目已不存在，继续完成章节删除恢复。',
      inputSchema: {
        type: 'object',
        properties: { operationId: { type: 'string' } },
        required: ['operationId'],
      },
      handler: async (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const res = await chapterDeletionService.confirmLegacyKnowledgeAbsent(projectPath, asString(args.operationId))
        ctx.emitDataChange({ scope: 'drafts', action: 'deletion-confirmed', projectPath })
        return res
      },
    },

    // ===== 后处理运行状态 =====
    {
      name: 'inkweaver_get_latest_post_process_run',
      description: '读取指定触发源的最新后处理运行记录与步骤状态。',
      inputSchema: {
        type: 'object',
        properties: {
          triggerSourceType: { type: 'string' },
          triggerSourceId: { type: 'string' },
        },
        required: ['triggerSourceType', 'triggerSourceId'],
      },
      annotations: { readOnlyHint: true },
      handler: (args, ctx) => {
        ctx.requireProjectPath()
        const run = PostProcessRepository.getLatestRun(asString(args.triggerSourceType), asString(args.triggerSourceId))
        if (!run) return { run: null, steps: [], allCriticalPassed: false }
        return {
          run,
          steps: PostProcessRepository.getSteps(run.id),
          allCriticalPassed: PostProcessRepository.isAllCriticalPassed(asString(args.triggerSourceType), asString(args.triggerSourceId)),
        }
      },
    },

    // ===== 软件内置助手会话历史 =====
    {
      name: 'inkweaver_list_agent_conversations',
      description: '列出当前项目内置 AI 助手的历史会话列表。',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      handler: (_args, ctx) => {
        ctx.requireProjectPath()
        const items = AgentConversationRepository.list()
        return { count: items.length, items }
      },
    },
    {
      name: 'inkweaver_get_agent_conversation',
      description: '读取指定内置 AI 助手会话的完整消息记录。',
      inputSchema: {
        type: 'object',
        properties: { conversationId: { type: 'string' } },
        required: ['conversationId'],
      },
      annotations: { readOnlyHint: true },
      handler: (args, ctx) => {
        ctx.requireProjectPath()
        return AgentConversationRepository.load(asString(args.conversationId))
      },
    },
    {
      name: 'inkweaver_save_agent_conversation',
      description: '创建或更新内置 AI 助手会话元数据。',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          mode: { type: 'string' },
          modelId: { type: ['string', 'null'] },
        },
        required: ['id', 'title', 'mode'],
      },
      handler: (args, ctx) => {
        ctx.requireProjectPath()
        return AgentConversationRepository.saveMeta({
          id: asString(args.id),
          title: asString(args.title),
          mode: asString(args.mode),
          modelId: typeof args.modelId === 'string' ? args.modelId : null,
        })
      },
    },
    {
      name: 'inkweaver_append_agent_message',
      description: '向指定内置 AI 助手会话追加一条消息。',
      inputSchema: {
        type: 'object',
        properties: {
          conversationId: { type: 'string' },
          message: { type: 'object', description: 'AgentMessageAppendInput' },
        },
        required: ['conversationId', 'message'],
      },
      handler: (args, ctx) => {
        ctx.requireProjectPath()
        return AgentConversationRepository.appendMessage({
          conversationId: asString(args.conversationId),
          message: args.message as Parameters<typeof AgentConversationRepository.appendMessage>[0]['message'],
        })
      },
    },
    {
      name: 'inkweaver_delete_agent_conversation',
      description: '删除指定内置 AI 助手会话。',
      inputSchema: {
        type: 'object',
        properties: { conversationId: { type: 'string' } },
        required: ['conversationId'],
      },
      annotations: { destructiveHint: true },
      handler: (args, ctx) => {
        ctx.requireProjectPath()
        return AgentConversationRepository.deleteConversation(asString(args.conversationId))
      },
    },
    {
      name: 'inkweaver_clear_agent_conversations',
      description: '清空当前项目全部内置 AI 助手会话（须传 confirm: true）。',
      inputSchema: {
        type: 'object',
        properties: { confirm: { type: 'boolean' } },
        required: ['confirm'],
      },
      annotations: { destructiveHint: true },
      handler: (args, ctx) => {
        ctx.requireProjectPath()
        if (args.confirm !== true) throw new Error('必须显式传入 confirm: true')
        return AgentConversationRepository.clearAll()
      },
    },

    // ===== 全局软件配置与模型列表（严格脱敏） =====
    {
      name: 'inkweaver_get_global_config',
      description: '读取软件全局偏好设置（主题、语言、字体、自动保存、默认模型、代理；自动剥离 MCP 访问令牌）。',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      handler: (_args, ctx) => {
        const configPath = path.join(ctx.velaHome, 'config.json')
        const raw = readJsonFile<Partial<GlobalConfig>>(configPath, DEFAULT_GLOBAL_CONFIG)
        const { mcpServer: _omit, ...safe } = raw
        void _omit
        return { ...DEFAULT_GLOBAL_CONFIG, ...safe }
      },
    },
    {
      name: 'inkweaver_update_global_config',
      description: '修改软件全局偏好设置（theme / locale / editorFontSize / editorFontFamily / autoSaveInterval / autoOpenNextChapterAfterFinalize / defaultModelId / defaultEmbeddingModelId / proxy）。',
      inputSchema: {
        type: 'object',
        properties: {
          theme: { type: 'string' },
          locale: { type: 'string' },
          editorFontSize: { type: 'integer' },
          editorFontFamily: { type: 'string' },
          autoSaveInterval: { type: 'integer' },
          autoOpenNextChapterAfterFinalize: { type: 'boolean' },
          defaultModelId: { type: ['string', 'null'] },
          defaultEmbeddingModelId: { type: ['string', 'null'] },
          proxy: { type: 'object' },
        },
      },
      handler: (args, ctx) => {
        const configPath = path.join(ctx.velaHome, 'config.json')
        const existing = readJsonFile<Record<string, unknown>>(configPath, { ...DEFAULT_GLOBAL_CONFIG })
        const allowed = ['theme', 'locale', 'editorFontSize', 'editorFontFamily', 'autoSaveInterval', 'autoOpenNextChapterAfterFinalize', 'defaultModelId', 'defaultEmbeddingModelId', 'proxy'] as const
        const patch: Record<string, unknown> = {}
        for (const key of allowed) {
          if (args[key] !== undefined) patch[key] = args[key]
        }
        if (Object.keys(patch).length === 0) throw new Error('至少提供一个要更新的配置字段')
        const updated = { ...existing, ...patch }
        writeJsonFile(configPath, updated)
        const { mcpServer: _omit, ...safe } = updated
        void _omit
        return safe
      },
    },
    {
      name: 'inkweaver_list_models',
      description: '列出已配置的 LLM / Embedding 模型列表（API Key 自动脱敏为 ***，绝不泄露密钥）及当前默认模型 ID。',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      handler: (_args, ctx) => {
        const modelsPath = path.join(ctx.velaHome, 'models.json')
        const configPath = path.join(ctx.velaHome, 'config.json')
        const models = readJsonFile<ModelProfile[]>(modelsPath, []).map(redactModelProfile)
        const cfg = readJsonFile<Partial<GlobalConfig>>(configPath, {})
        return {
          defaultModelId: cfg.defaultModelId ?? null,
          defaultEmbeddingModelId: cfg.defaultEmbeddingModelId ?? null,
          models,
        }
      },
    },
    {
      name: 'inkweaver_set_default_model',
      description: '切换软件默认生成模型或默认向量模型（modelId 须在已配置模型列表中）。',
      inputSchema: {
        type: 'object',
        properties: {
          modelId: { type: ['string', 'null'] },
          kind: { type: 'string', enum: ['generation', 'embedding'] },
        },
        required: ['modelId'],
      },
      handler: (args, ctx) => {
        const modelsPath = path.join(ctx.velaHome, 'models.json')
        const configPath = path.join(ctx.velaHome, 'config.json')
        const modelId = args.modelId === null ? null : asString(args.modelId)
        if (modelId !== null) {
          const exists = readJsonFile<ModelProfile[]>(modelsPath, []).some((m) => m.id === modelId)
          if (!exists) throw new Error(`未找到模型 ID: ${modelId}`)
        }
        const existing = readJsonFile<Record<string, unknown>>(configPath, { ...DEFAULT_GLOBAL_CONFIG })
        const key = args.kind === 'embedding' ? 'defaultEmbeddingModelId' : 'defaultModelId'
        writeJsonFile(configPath, { ...existing, [key]: modelId })
        return { success: true, [key]: modelId }
      },
    },

    // ===== 用户自定义技能（~/.vela/skills） =====
    {
      name: 'inkweaver_list_user_skills',
      description: '列出软件全局用户技能目录中的技能列表。',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      handler: (_args, ctx) => {
        const skillsDir = path.join(ctx.velaHome, 'skills')
        if (!fs.existsSync(skillsDir)) return { count: 0, items: [] }
        const items = fs.readdirSync(skillsDir, { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .map((e) => ({
            name: e.name,
            hasSkillMd: fs.existsSync(path.join(skillsDir, e.name, 'SKILL.md')),
          }))
        return { count: items.length, items }
      },
    },
    {
      name: 'inkweaver_install_user_skill',
      description: '在 ~/.vela/skills/<name>/SKILL.md 安装或更新一条用户自定义技能。',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['name', 'content'],
      },
      handler: (args, ctx) => {
        const name = asString(args.name)
        const content = asString(args.content)
        if (!content || Buffer.byteLength(content, 'utf8') > 1_000_000) throw new Error('技能内容为空或超过 1MB')
        const dir = safeSkillDir(ctx.velaHome, name)
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(path.join(dir, 'SKILL.md'), content, 'utf-8')
        return { success: true, name }
      },
    },
    {
      name: 'inkweaver_remove_user_skill',
      description: '移除指定的用户自定义技能。',
      inputSchema: {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
      },
      annotations: { destructiveHint: true },
      handler: (args, ctx) => {
        const name = asString(args.name)
        const dir = safeSkillDir(ctx.velaHome, name)
        if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
        return { success: true, name }
      },
    },

    // ===== 知识库补齐 =====
    {
      name: 'inkweaver_kb_get_vectorless_count',
      description: '查询知识库中尚未生成向量的文本块数量。',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      handler: async (_args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        if (!ctx.knowledgeBase?.vectorlessCount) throw new Error('当前模式不支持知识库操作')
        return ctx.knowledgeBase.vectorlessCount(projectPath)
      },
    },
    {
      name: 'inkweaver_kb_clear_all',
      description: '清空当前项目知识库（须传 confirm: true）。',
      inputSchema: {
        type: 'object',
        properties: { confirm: { type: 'boolean' } },
        required: ['confirm'],
      },
      annotations: { destructiveHint: true },
      handler: async (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        if (args.confirm !== true) throw new Error('必须显式传入 confirm: true')
        if (!ctx.knowledgeBase?.clearAll) throw new Error('当前模式不支持知识库操作')
        const res = await ctx.knowledgeBase.clearAll(projectPath)
        ctx.emitDataChange({ scope: 'knowledge-base', action: 'cleared', projectPath })
        return { success: res }
      },
    },

    // ===== 项目文件补齐 =====
    {
      name: 'inkweaver_fs_exists',
      description: '检查当前项目目录内指定路径是否存在及其类型。',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
      annotations: { readOnlyHint: true },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const candidate = resolveSafeProjectTarget(projectPath, asString(args.path), 'writable')
        if (!fs.existsSync(candidate)) return { exists: false }
        const stat = fs.statSync(candidate)
        return { exists: true, type: stat.isDirectory() ? 'directory' : 'file', bytes: stat.size }
      },
    },
    {
      name: 'inkweaver_fs_delete',
      description: '删除当前项目目录内的指定文件或子目录（禁止删除根目录、.vela/vela.db 及 .vela/snapshots；须传 confirm: true）。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          confirm: { type: 'boolean' },
        },
        required: ['path', 'confirm'],
      },
      annotations: { destructiveHint: true },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        if (args.confirm !== true) throw new Error('必须显式传入 confirm: true')
        const target = resolveSafeProjectTarget(projectPath, asString(args.path), 'existing')
        const rel = path.relative(projectPath, target).replaceAll(path.sep, '/')
        if (!rel || rel === '.' || rel === '.vela' || rel.startsWith('.vela/vela.db') || rel.startsWith('.vela/snapshots')) {
          throw new Error('拒绝删除受保护的项目根或核心数据库/快照路径')
        }
        fs.rmSync(target, { recursive: true, force: true })
        ctx.emitDataChange({ scope: 'files', action: 'deleted', projectPath, entityId: rel })
        return { success: true, deleted: rel }
      },
    },
  ]
}
