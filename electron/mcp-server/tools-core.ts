/**
 * InkWeaver MCP 核心工具集：
 * - 应用状态与项目管理（list/open/create/overview/core/reset）
 * - 章节蓝图（list/get/upsert/batch/notes/delete/clear）
 * - 角色卡与名册（list/get/upsert/state/delete/save-all/roster read/commit）
 * - 章节草稿与正文（list/get/chapter/create/update/edit/status/delete/finalize/retry/delete-finalized/search/authority）
 */

import { createHash } from 'node:crypto'
import { ProjectCoreRepository, type ProjectCoreData } from '../repositories/project-core-repository'
import { BlueprintRepository, type BlueprintData } from '../repositories/blueprint-repository'
import { CharacterRepository, type CharacterData, type CharacterStateData, type CharacterRenameData } from '../repositories/character-repository'
import { CharacterRosterRepository } from '../repositories/character-roster-repository'
import { DraftRepository } from '../repositories/draft-repository'
import { ContentSearchRepository } from '../repositories/content-search-repository'
import { NarrativeThreadRepository } from '../repositories/narrative-thread-repository'
import { ProjectClearRepository } from '../repositories/project-clear-repository'
import { FinalizationService } from '../services/finalization-service'
import { chapterDeletionService } from '../services/chapter-deletion-service'
import { readWritingStats } from '../services/writing-stats-ledger'
import { countDraftUnits } from '../../src/shared/draft-units'
import { normalizeCharacterRole } from '../../src/shared/character-role'
import type { CharacterRosterCommitRequest } from '../../src/shared/character-roster'
import type { DeleteFinalizedChapterRequest } from '../../src/shared/chapter-deletion'
import type { MCPToolDefinition } from './types'

const finalizationService = new FinalizationService()

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function asString(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback
}

function asOptionalString(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

function asInt(v: unknown, name: string, min = 1): number {
  const num = typeof v === 'number' ? v : Number(v)
  if (!Number.isInteger(num) || num < min) {
    throw new Error(`${name} 必须是 >= ${min} 的整数`)
  }
  return num
}

function asOptionalInt(v: unknown): number | undefined {
  if (v === undefined || v === null) return undefined
  const num = typeof v === 'number' ? v : Number(v)
  return Number.isInteger(num) ? num : undefined
}

function asStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return []
  return v.filter((item): item is string => typeof item === 'string')
}

function normalizeBlueprintInput(raw: Record<string, unknown>, existing?: BlueprintData | null): BlueprintData {
  const chapterNumber = asInt(raw.chapterNumber, 'chapterNumber', 1)
  const notesUpdatedAt = typeof raw.notes === 'string' && raw.notes !== (existing?.notes ?? '')
    ? new Date().toISOString()
    : (existing?.notesUpdatedAt ?? '')
  return {
    chapterNumber,
    title: raw.title !== undefined ? asString(raw.title) : (existing?.title ?? ''),
    role: raw.role !== undefined ? asString(raw.role) : (existing?.role ?? ''),
    purpose: raw.purpose !== undefined ? asString(raw.purpose) : (existing?.purpose ?? ''),
    keyEvents: raw.keyEvents !== undefined ? asString(raw.keyEvents) : (existing?.keyEvents ?? ''),
    characters: raw.characters !== undefined ? asStringArray(raw.characters) : (existing?.characters ?? []),
    suspenseHook: raw.suspenseHook !== undefined ? asString(raw.suspenseHook) : (existing?.suspenseHook ?? ''),
    startState: raw.startState !== undefined ? asString(raw.startState) : (existing?.startState ?? ''),
    endState: raw.endState !== undefined ? asString(raw.endState) : (existing?.endState ?? ''),
    mustAvoid: raw.mustAvoid !== undefined ? asString(raw.mustAvoid) : (existing?.mustAvoid ?? ''),
    povCharacter: raw.povCharacter !== undefined ? asString(raw.povCharacter) : (existing?.povCharacter ?? ''),
    userGuidance: raw.userGuidance !== undefined ? asString(raw.userGuidance) : (existing?.userGuidance ?? ''),
    notes: raw.notes !== undefined ? asString(raw.notes) : (existing?.notes ?? ''),
    notesUpdatedAt,
  }
}

function normalizeCharacterStateInput(
  raw: Record<string, unknown>,
  existing?: CharacterStateData,
): CharacterStateData {
  return {
    location: raw.location !== undefined ? asString(raw.location) : (existing?.location ?? ''),
    powerLevel: raw.powerLevel !== undefined ? asString(raw.powerLevel) : (existing?.powerLevel ?? ''),
    physicalState: raw.physicalState !== undefined ? asString(raw.physicalState) : (existing?.physicalState ?? ''),
    mentalState: raw.mentalState !== undefined ? asString(raw.mentalState) : (existing?.mentalState ?? ''),
    keyItems: raw.keyItems !== undefined ? asString(raw.keyItems) : (existing?.keyItems ?? ''),
    recentEvents: raw.recentEvents !== undefined ? asString(raw.recentEvents) : (existing?.recentEvents ?? ''),
    updatedAtChapter: asOptionalInt(raw.updatedAtChapter) ?? existing?.updatedAtChapter ?? 0,
    ...(existing?.provenance ? { provenance: existing.provenance } : {}),
  }
}

function normalizeCharacterInput(raw: Record<string, unknown>, existing?: CharacterData | null): CharacterData {
  const name = asString(raw.name).trim()
  if (!name) throw new Error('角色 name 不能为空')
  const stateRaw = raw.currentState && typeof raw.currentState === 'object' && !Array.isArray(raw.currentState)
    ? (raw.currentState as Record<string, unknown>)
    : undefined
  const factionEdges = Array.isArray(raw.factionEdges)
    ? (raw.factionEdges as CharacterData['factionEdges'])
    : existing?.factionEdges
  return {
    name,
    role: raw.role !== undefined ? normalizeCharacterRole(raw.role) : (existing?.role ?? normalizeCharacterRole('supporting')),
    gender: raw.gender !== undefined ? asString(raw.gender) : (existing?.gender ?? ''),
    age: raw.age !== undefined ? asString(raw.age) : (existing?.age ?? ''),
    appearance: raw.appearance !== undefined ? asString(raw.appearance) : (existing?.appearance ?? ''),
    personality: raw.personality !== undefined ? asString(raw.personality) : (existing?.personality ?? ''),
    background: raw.background !== undefined ? asString(raw.background) : (existing?.background ?? ''),
    abilities: raw.abilities !== undefined ? asString(raw.abilities) : (existing?.abilities ?? ''),
    motivation: raw.motivation !== undefined ? asString(raw.motivation) : (existing?.motivation ?? ''),
    relationships: raw.relationships !== undefined ? asString(raw.relationships) : (existing?.relationships ?? ''),
    ...(factionEdges !== undefined ? { factionEdges } : {}),
    arc: raw.arc !== undefined ? asString(raw.arc) : (existing?.arc ?? ''),
    notes: raw.notes !== undefined ? asString(raw.notes) : (existing?.notes ?? ''),
    ...(stateRaw ? { currentState: normalizeCharacterStateInput(stateRaw, existing?.currentState) } : existing?.currentState ? { currentState: existing.currentState } : {}),
  }
}

export function createCoreTools(): MCPToolDefinition[] {
  return [
    // ===== 1. 应用与项目管理 =====
    {
      name: 'inkweaver_get_status',
      description: '获取织墨 InkWeaver 运行状态、MCP 端点信息、当前打开的小说项目及进度摘要。',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      handler: (_args, ctx) => {
        const activePath = ctx.getActiveProjectPath()
        const core = activePath ? ProjectCoreRepository.get() : null
        const drafts = activePath ? DraftRepository.listAll() : []
        const threads = activePath ? NarrativeThreadRepository.list() : []
        return {
          mode: ctx.mode,
          version: ctx.appVersion,
          mcp: ctx.getStatusSnapshot(),
          activeProject: activePath ? {
            path: activePath,
            name: core?.projectName ?? '',
            genre: core?.genre ?? '',
            writingLanguage: core?.writingLanguage ?? 'zh-CN',
            totalChapters: core?.totalChapters ?? 0,
            blueprintCount: BlueprintRepository.count(),
            characterCount: CharacterRepository.count(),
            draftCount: drafts.length,
            finalizedCount: drafts.filter((d) => d.status === 'finalized').length,
            maxFinalizedChapter: DraftRepository.getMaxFinalizedChapter(),
            threadCount: threads.length,
            overdueThreadCount: threads.filter((t) => t.overdue).length,
          } : null,
          writingStats: readWritingStats(),
        }
      },
    },
    {
      name: 'inkweaver_list_projects',
      description: '列出最近打开的全部小说项目（含路径是否存在、是否为当前打开项目）。',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      handler: (_args, ctx) => ({
        activeProjectPath: ctx.getActiveProjectPath(),
        projects: ctx.listRecentProjects(),
      }),
    },
    {
      name: 'inkweaver_open_project',
      description: '打开指定路径的小说项目（含 .vela/vela.db 的项目根目录）。桌面端运行中时会同步切换界面。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '项目根目录绝对路径' },
        },
        required: ['path'],
      },
      handler: async (args, ctx) => {
        const target = asString(args.path).trim()
        if (!target) throw new Error('path 不能为空')
        const opened = await ctx.openProject(target)
        ctx.emitDataChange({ scope: 'project', action: 'opened', projectPath: opened.projectPath })
        return opened
      },
    },
    {
      name: 'inkweaver_create_project',
      description: '在指定父目录下创建新的小说项目并立即打开。',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '书名 / 项目名' },
          path: { type: 'string', description: '项目存放的父目录绝对路径' },
          genre: { type: 'string', description: '流派（如：玄幻、都市、悬疑、科幻）' },
          targetAudience: { type: 'string', description: '目标受众' },
          writingLanguage: { type: 'string', description: '写作语言，如 zh-CN 或 en-US' },
        },
        required: ['name', 'path'],
      },
      handler: async (args, ctx) => {
        const created = await ctx.createProject({
          name: asString(args.name),
          path: asString(args.path),
          genre: asOptionalString(args.genre),
          targetAudience: asOptionalString(args.targetAudience),
          writingLanguage: asOptionalString(args.writingLanguage),
        })
        ctx.emitDataChange({ scope: 'project', action: 'created', projectPath: created.projectPath })
        return created
      },
    },
    {
      name: 'inkweaver_get_project_overview',
      description: '一次性读取当前小说全貌：project_core 配置、全部蓝图摘要、全部角色摘要、章节定稿进度、伏笔统计与写作统计。',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      handler: (_args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const core = ProjectCoreRepository.get()
        const blueprints = BlueprintRepository.getAll().map((b) => ({
          chapterNumber: b.chapterNumber,
          title: b.title,
          role: b.role,
          purpose: b.purpose,
          characters: b.characters,
        }))
        const characters = CharacterRepository.getAll().map((c) => ({
          name: c.name,
          role: c.role,
          location: c.currentState?.location ?? '',
          physicalState: c.currentState?.physicalState ?? '',
          updatedAtChapter: c.currentState?.updatedAtChapter ?? 0,
        }))
        const drafts = DraftRepository.listAll()
        const finalizedByChapter = new Map<number, number>()
        const draftCountByChapter = new Map<number, number>()
        for (const d of drafts) {
          draftCountByChapter.set(d.chapterNumber, (draftCountByChapter.get(d.chapterNumber) ?? 0) + 1)
          if (d.status === 'finalized') finalizedByChapter.set(d.chapterNumber, d.id)
        }
        const threads = NarrativeThreadRepository.list()
        return {
          projectPath,
          core,
          blueprints,
          characters,
          chapters: {
            maxFinalizedChapter: DraftRepository.getMaxFinalizedChapter(),
            finalizedChapters: [...finalizedByChapter.keys()].sort((a, b) => a - b),
            totalDrafts: drafts.length,
            draftCountByChapter: Object.fromEntries(draftCountByChapter),
          },
          threads: {
            total: threads.length,
            active: threads.filter((t) => t.status !== 'resolved' && t.status !== 'abandoned').length,
            overdue: threads.filter((t) => t.overdue).length,
          },
          writingStats: readWritingStats(),
        }
      },
    },
    {
      name: 'inkweaver_get_project_core',
      description: '读取当前项目完整的 project_core（基础配置、写作技法、金手指、核心大纲、世界设定、主角档案、架构四大件、角色动态快照）。',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      handler: (_args, ctx) => {
        ctx.requireProjectPath()
        return ProjectCoreRepository.get()
      },
    },
    {
      name: 'inkweaver_update_project_core',
      description: '修改当前项目 project_core 的任意可编辑字段（书名、流派、目标章数、单章字数、写作语言、创作策略、叙事视角、故事结构、文风、参考作品、全局指导、金手指、核心大纲、世界设定、主角档案、premise、worldbuilding、synopsis、characterStates）。注意：charactersArch 由角色名单自动派生，请用角色工具修改。',
      inputSchema: {
        type: 'object',
        properties: {
          projectName: { type: 'string' },
          genre: { type: 'string' },
          subGenre: { type: 'string' },
          targetAudience: { type: 'string' },
          totalChapters: { type: 'integer' },
          wordsPerChapter: { type: 'integer' },
          writingLanguage: { type: 'string' },
          creativeStrategy: { type: 'string' },
          narrativeThreadDormantChapterThreshold: { type: 'integer' },
          plotStructure: { type: 'string' },
          narrativePov: { type: 'string' },
          writingStyle: { type: 'string' },
          referenceWorks: { type: 'string' },
          globalGuidance: { type: 'string' },
          goldenFinger: { type: 'string' },
          coreOutline: { type: 'string' },
          worldSetting: { type: 'string' },
          protagonistProfile: { type: 'string' },
          premise: { type: 'string' },
          worldbuilding: { type: 'string' },
          synopsis: { type: 'string' },
          characterStates: { type: 'string' },
        },
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const allowed: Array<keyof ProjectCoreData> = [
          'projectName', 'genre', 'subGenre', 'targetAudience', 'totalChapters', 'wordsPerChapter',
          'writingLanguage', 'creativeStrategy', 'narrativeThreadDormantChapterThreshold',
          'plotStructure', 'narrativePov', 'writingStyle', 'referenceWorks', 'globalGuidance',
          'goldenFinger', 'coreOutline', 'worldSetting', 'protagonistProfile',
          'premise', 'worldbuilding', 'synopsis', 'characterStates',
        ]
        const patch: Record<string, unknown> = {}
        for (const key of allowed) {
          if (args[key] !== undefined) patch[key] = args[key]
        }
        if (Object.keys(patch).length === 0) throw new Error('至少需要提供一个要更新的字段')
        ProjectCoreRepository.update(patch as Partial<ProjectCoreData>)
        ctx.emitDataChange({ scope: 'project-core', action: 'updated', projectPath })
        return ProjectCoreRepository.get()
      },
    },
    {
      name: 'inkweaver_reset_project_creative_data',
      description: '危险操作：按 scope 清空项目生成数据（creativeFields / blueprints / generatedText）。必须传 confirm: true。建议先调用 inkweaver_create_snapshot 备份。',
      inputSchema: {
        type: 'object',
        properties: {
          scopes: {
            type: 'array',
            items: { type: 'string', enum: ['creativeFields', 'blueprints', 'generatedText'] },
            description: '要清空的范围',
          },
          confirm: { type: 'boolean', description: '确认执行必须为 true' },
        },
        required: ['scopes', 'confirm'],
      },
      annotations: { destructiveHint: true },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        if (args.confirm !== true) throw new Error('必须显式传入 confirm: true 才能清空项目数据')
        const scopes = asStringArray(args.scopes)
        const result = ProjectClearRepository.clearGeneratedData({
          creativeFields: scopes.includes('creativeFields'),
          blueprints: scopes.includes('blueprints'),
          generatedText: scopes.includes('generatedText'),
        })
        ctx.emitDataChange({ scope: 'project', action: 'cleared', projectPath })
        return result
      },
    },

    // ===== 2. 章节蓝图 =====
    {
      name: 'inkweaver_list_blueprints',
      description: '列出章节蓝图，可按章节范围筛选或只返回精简摘要。',
      inputSchema: {
        type: 'object',
        properties: {
          fromChapter: { type: 'integer' },
          toChapter: { type: 'integer' },
          summaryOnly: { type: 'boolean' },
        },
      },
      annotations: { readOnlyHint: true },
      handler: (args, ctx) => {
        ctx.requireProjectPath()
        const from = asOptionalInt(args.fromChapter)
        const to = asOptionalInt(args.toChapter)
        let items = BlueprintRepository.getAll()
        if (from !== undefined) items = items.filter((b) => b.chapterNumber >= from)
        if (to !== undefined) items = items.filter((b) => b.chapterNumber <= to)
        if (args.summaryOnly === true) {
          return {
            count: items.length,
            items: items.map((b) => ({
              chapterNumber: b.chapterNumber,
              title: b.title,
              role: b.role,
              purpose: b.purpose,
              characters: b.characters,
              suspenseHook: b.suspenseHook,
            })),
          }
        }
        return { count: items.length, items }
      },
    },
    {
      name: 'inkweaver_get_blueprint',
      description: '读取指定章节的完整蓝图。',
      inputSchema: {
        type: 'object',
        properties: { chapterNumber: { type: 'integer' } },
        required: ['chapterNumber'],
      },
      annotations: { readOnlyHint: true },
      handler: (args, ctx) => {
        ctx.requireProjectPath()
        const ch = asInt(args.chapterNumber, 'chapterNumber')
        return BlueprintRepository.getByChapter(ch)
      },
    },
    {
      name: 'inkweaver_upsert_blueprint',
      description: '新增或更新单章蓝图；未传入的字段会保留原值（局部合并）。',
      inputSchema: {
        type: 'object',
        properties: {
          chapterNumber: { type: 'integer' },
          title: { type: 'string' },
          role: { type: 'string' },
          purpose: { type: 'string' },
          keyEvents: { type: 'string' },
          characters: { type: 'array', items: { type: 'string' } },
          suspenseHook: { type: 'string' },
          startState: { type: 'string', description: '本章起点状态' },
          endState: { type: 'string', description: '本章终点状态' },
          mustAvoid: { type: 'string', description: '本章不要写' },
          povCharacter: { type: 'string', description: '视角人物' },
          userGuidance: { type: 'string', description: '微操指导' },
          notes: { type: 'string', description: '作者备注' },
        },
        required: ['chapterNumber'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const ch = asInt(args.chapterNumber, 'chapterNumber')
        const existing = BlueprintRepository.getByChapter(ch)
        const data = normalizeBlueprintInput(args, existing)
        BlueprintRepository.upsert(data)
        ctx.emitDataChange({ scope: 'blueprints', action: existing ? 'updated' : 'created', projectPath, chapterNumber: ch })
        return BlueprintRepository.getByChapter(ch)
      },
    },
    {
      name: 'inkweaver_upsert_blueprints_batch',
      description: '批量新增或更新多章蓝图（未传入的字段会保留原值）。',
      inputSchema: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                chapterNumber: { type: 'integer' },
                title: { type: 'string' },
                role: { type: 'string' },
                purpose: { type: 'string' },
                keyEvents: { type: 'string' },
                characters: { type: 'array', items: { type: 'string' } },
                suspenseHook: { type: 'string' },
                startState: { type: 'string' },
                endState: { type: 'string' },
                mustAvoid: { type: 'string' },
                povCharacter: { type: 'string' },
                userGuidance: { type: 'string' },
                notes: { type: 'string' },
              },
              required: ['chapterNumber'],
            },
          },
        },
        required: ['items'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        if (!Array.isArray(args.items) || args.items.length === 0) throw new Error('items 必须是非空数组')
        const normalized = args.items.map((item) => {
          const obj = item as Record<string, unknown>
          const ch = asInt(obj.chapterNumber, 'chapterNumber')
          return normalizeBlueprintInput(obj, BlueprintRepository.getByChapter(ch))
        })
        BlueprintRepository.upsertMany(normalized)
        ctx.emitDataChange({ scope: 'blueprints', action: 'batch-upserted', projectPath })
        return { updated: normalized.length, chapterNumbers: normalized.map((x) => x.chapterNumber) }
      },
    },
    {
      name: 'inkweaver_update_blueprint_notes',
      description: '仅更新指定章节蓝图的作者备注。',
      inputSchema: {
        type: 'object',
        properties: {
          chapterNumber: { type: 'integer' },
          notes: { type: 'string' },
        },
        required: ['chapterNumber', 'notes'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const ch = asInt(args.chapterNumber, 'chapterNumber')
        const ok = BlueprintRepository.updateNotes(ch, asString(args.notes))
        ctx.emitDataChange({ scope: 'blueprints', action: 'notes-updated', projectPath, chapterNumber: ch })
        return { success: ok, chapterNumber: ch }
      },
    },
    {
      name: 'inkweaver_delete_blueprint',
      description: '删除指定章节蓝图。',
      inputSchema: {
        type: 'object',
        properties: { chapterNumber: { type: 'integer' } },
        required: ['chapterNumber'],
      },
      annotations: { destructiveHint: true },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const ch = asInt(args.chapterNumber, 'chapterNumber')
        BlueprintRepository.delete(ch)
        ctx.emitDataChange({ scope: 'blueprints', action: 'deleted', projectPath, chapterNumber: ch })
        return { success: true, deletedChapter: ch }
      },
    },
    {
      name: 'inkweaver_clear_all_blueprints',
      description: '清空全部章节蓝图。必须传入 confirm: true。',
      inputSchema: {
        type: 'object',
        properties: { confirm: { type: 'boolean' } },
        required: ['confirm'],
      },
      annotations: { destructiveHint: true },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        if (args.confirm !== true) throw new Error('必须显式传入 confirm: true 才能清空所有蓝图')
        BlueprintRepository.clearAll()
        ctx.emitDataChange({ scope: 'blueprints', action: 'cleared', projectPath })
        return { success: true }
      },
    },

    // ===== 3. 角色与名册 =====
    {
      name: 'inkweaver_list_characters',
      description: '列出当前小说全部角色卡及其动态状态。',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      handler: (_args, ctx) => {
        ctx.requireProjectPath()
        const items = CharacterRepository.getAll()
        return { count: items.length, items }
      },
    },
    {
      name: 'inkweaver_get_character',
      description: '按姓名读取单个角色卡。',
      inputSchema: {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
      },
      annotations: { readOnlyHint: true },
      handler: (args, ctx) => {
        ctx.requireProjectPath()
        return CharacterRepository.getByName(asString(args.name).trim())
      },
    },
    {
      name: 'inkweaver_upsert_character',
      description: '新增或局部更新单个角色卡（未传入字段保留原值）。',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          role: { type: 'string', description: 'protagonist | supporting | antagonist | minor' },
          gender: { type: 'string' },
          age: { type: 'string' },
          appearance: { type: 'string' },
          personality: { type: 'string' },
          background: { type: 'string' },
          abilities: { type: 'string' },
          motivation: { type: 'string' },
          relationships: { type: 'string' },
          factionEdges: { type: 'array', items: { type: 'object' } },
          arc: { type: 'string' },
          notes: { type: 'string' },
          currentState: { type: 'object' },
        },
        required: ['name'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const name = asString(args.name).trim()
        const existing = CharacterRepository.getByName(name)
        const data = normalizeCharacterInput(args, existing)
        CharacterRepository.upsert(data)
        ctx.emitDataChange({ scope: 'characters', action: existing ? 'updated' : 'created', projectPath, entityId: name })
        return CharacterRepository.getByName(name)
      },
    },
    {
      name: 'inkweaver_update_character_state',
      description: '仅更新指定角色的动态状态（位置、境界、身体状态、心理状态、关键物品、近期事件、更新章节）。',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          location: { type: 'string' },
          powerLevel: { type: 'string' },
          physicalState: { type: 'string' },
          mentalState: { type: 'string' },
          keyItems: { type: 'string' },
          recentEvents: { type: 'string' },
          updatedAtChapter: { type: 'integer' },
        },
        required: ['name'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const name = asString(args.name).trim()
        const existing = CharacterRepository.getByName(name)
        if (!existing) throw new Error(`角色不存在: ${name}`)
        const nextState = normalizeCharacterStateInput(args, existing.currentState)
        CharacterRepository.updateState(name, nextState)
        ctx.emitDataChange({ scope: 'characters', action: 'state-updated', projectPath, entityId: name })
        return CharacterRepository.getByName(name)
      },
    },
    {
      name: 'inkweaver_delete_character',
      description: '删除指定角色。',
      inputSchema: {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
      },
      annotations: { destructiveHint: true },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const name = asString(args.name).trim()
        CharacterRepository.delete(name)
        ctx.emitDataChange({ scope: 'characters', action: 'deleted', projectPath, entityId: name })
        return { success: true, deleted: name }
      },
    },
    {
      name: 'inkweaver_save_all_characters',
      description: '批量保存全部角色卡，并支持通过 renames 数组原子同步角色重命名引用。',
      inputSchema: {
        type: 'object',
        properties: {
          characters: { type: 'array', items: { type: 'object' } },
          renames: {
            type: 'array',
            items: {
              type: 'object',
              properties: { originalName: { type: 'string' }, newName: { type: 'string' } },
              required: ['originalName', 'newName'],
            },
          },
        },
        required: ['characters'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        if (!Array.isArray(args.characters)) throw new Error('characters 必须是数组')
        const chars = args.characters.map((c) => {
          const obj = c as Record<string, unknown>
          return normalizeCharacterInput(obj, CharacterRepository.getByName(asString(obj.name).trim()))
        })
        const renames = Array.isArray(args.renames) ? (args.renames as CharacterRenameData[]) : []
        CharacterRepository.saveAll(chars, renames)
        ctx.emitDataChange({ scope: 'characters', action: 'saved-all', projectPath })
        return { saved: chars.length, renamed: renames.length }
      },
    },
    {
      name: 'inkweaver_get_character_roster',
      description: '读取结构化角色名册快照（含 revision 与势力立场结构）。',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      handler: (_args, ctx) => {
        ctx.requireProjectPath()
        return CharacterRosterRepository.read()
      },
    },
    {
      name: 'inkweaver_commit_character_roster',
      description: '提交结构化角色名册更新（含版本冲突保护与重命名传播）。',
      inputSchema: {
        type: 'object',
        properties: {
          request: { type: 'object', description: 'CharacterRosterCommitRequest 对象' },
        },
        required: ['request'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const receipt = CharacterRosterRepository.commit(args.request as CharacterRosterCommitRequest)
        ctx.emitDataChange({ scope: 'characters', action: 'roster-committed', projectPath })
        return receipt
      },
    },

    // ===== 4. 章节草稿与正文 =====
    {
      name: 'inkweaver_list_drafts',
      description: '列出指定章节的全部草稿版本；不传 chapterNumber 则列出全书所有草稿元数据。',
      inputSchema: {
        type: 'object',
        properties: { chapterNumber: { type: 'integer' } },
      },
      annotations: { readOnlyHint: true },
      handler: (args, ctx) => {
        ctx.requireProjectPath()
        const ch = asOptionalInt(args.chapterNumber)
        const items = ch !== undefined ? DraftRepository.listByChapter(ch) : DraftRepository.listAll()
        return { count: items.length, items }
      },
    },
    {
      name: 'inkweaver_get_draft',
      description: '读取指定 draftId 的完整正文、元数据、字数与 SHA-256 哈希。',
      inputSchema: {
        type: 'object',
        properties: { draftId: { type: 'integer' } },
        required: ['draftId'],
      },
      annotations: { readOnlyHint: true },
      handler: (args, ctx) => {
        ctx.requireProjectPath()
        const id = asInt(args.draftId, 'draftId')
        const full = DraftRepository.getFull(id)
        if (!full) throw new Error(`未找到草稿 draftId=${id}`)
        return { ...full, contentSha256: sha256(full.content) }
      },
    },
    {
      name: 'inkweaver_get_chapter_content',
      description: '按章节号直接读取本章正文。variant 默认 auto（优先定稿，无则最新草稿），可选 finalized / latest。',
      inputSchema: {
        type: 'object',
        properties: {
          chapterNumber: { type: 'integer' },
          variant: { type: 'string', enum: ['auto', 'finalized', 'latest'] },
        },
        required: ['chapterNumber'],
      },
      annotations: { readOnlyHint: true },
      handler: (args, ctx) => {
        ctx.requireProjectPath()
        const ch = asInt(args.chapterNumber, 'chapterNumber')
        const variant = asString(args.variant, 'auto')
        const meta = variant === 'finalized'
          ? DraftRepository.getFinalizedByChapter(ch)
          : variant === 'latest'
            ? DraftRepository.getLatestByChapter(ch)
            : (DraftRepository.getFinalizedByChapter(ch) ?? DraftRepository.getLatestByChapter(ch))
        if (!meta) return { exists: false, chapterNumber: ch, variant, draft: null }
        const full = DraftRepository.getFull(meta.id)
        if (!full) return { exists: false, chapterNumber: ch, variant, draft: null }
        const blueprint = BlueprintRepository.getByChapter(ch)
        return {
          exists: true,
          chapterNumber: ch,
          title: full.chapterTitle ?? blueprint?.title ?? '',
          contentSha256: sha256(full.content),
          draft: full,
        }
      },
    },
    {
      name: 'inkweaver_create_draft',
      description: '为指定章节创建新的草稿版本，自动计算版本号与字数。',
      inputSchema: {
        type: 'object',
        properties: {
          chapterNumber: { type: 'integer' },
          content: { type: 'string', description: '章节完整正文' },
          source: { type: 'string', enum: ['write', 'rewrite'], description: '来源，默认 write' },
          version: { type: 'integer', description: '可选自定义版本号' },
        },
        required: ['chapterNumber', 'content'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const ch = asInt(args.chapterNumber, 'chapterNumber')
        const content = asString(args.content)
        const source = args.source === 'rewrite' ? 'rewrite' : 'write'
        const version = asOptionalInt(args.version)
        const wordCount = countDraftUnits(content)
        const draftId = DraftRepository.create({ chapterNumber: ch, content, source, version, wordCount })
        ctx.emitDataChange({ scope: 'drafts', action: 'created', projectPath, chapterNumber: ch, draftId })
        return DraftRepository.getMeta(draftId)
      },
    },
    {
      name: 'inkweaver_update_draft_content',
      description: '覆盖修改指定草稿的正文并重算字数。若目标已定稿且想基于它生成可编辑新版本，可传 createNewVersionIfFinalized: true。',
      inputSchema: {
        type: 'object',
        properties: {
          draftId: { type: 'integer' },
          content: { type: 'string' },
          createNewVersionIfFinalized: { type: 'boolean' },
        },
        required: ['draftId', 'content'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const id = asInt(args.draftId, 'draftId')
        const meta = DraftRepository.getMeta(id)
        if (!meta) throw new Error(`未找到草稿 draftId=${id}`)
        const content = asString(args.content)
        const wordCount = countDraftUnits(content)
        if (meta.status === 'finalized' && args.createNewVersionIfFinalized === true) {
          const newId = DraftRepository.create({
            chapterNumber: meta.chapterNumber,
            source: 'rewrite',
            content,
            wordCount,
          })
          ctx.emitDataChange({ scope: 'drafts', action: 'created', projectPath, chapterNumber: meta.chapterNumber, draftId: newId })
          return { createdNewDraft: true, draft: DraftRepository.getMeta(newId) }
        }
        DraftRepository.updateContent(id, content, wordCount)
        ctx.emitDataChange({ scope: 'drafts', action: 'updated', projectPath, chapterNumber: meta.chapterNumber, draftId: id })
        return { createdNewDraft: false, draft: DraftRepository.getMeta(id) }
      },
    },
    {
      name: 'inkweaver_edit_draft_text',
      description: '对草稿正文进行精准局部查找替换（无需重写整章，节省 token 且更安全）。若目标已定稿，传 createNewVersionIfFinalized: true 会基于替换结果创建新草稿。',
      inputSchema: {
        type: 'object',
        properties: {
          draftId: { type: 'integer' },
          oldText: { type: 'string', description: '待替换的原文片段' },
          newText: { type: 'string', description: '替换后的文本' },
          replaceAll: { type: 'boolean', description: '是否替换全部匹配项，默认 false（要求唯一匹配）' },
          createNewVersionIfFinalized: { type: 'boolean' },
        },
        required: ['draftId', 'oldText', 'newText'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const id = asInt(args.draftId, 'draftId')
        const full = DraftRepository.getFull(id)
        if (!full) throw new Error(`未找到草稿 draftId=${id}`)
        const oldText = asString(args.oldText)
        const newText = asString(args.newText)
        if (!oldText) throw new Error('oldText 不能为空')
        const parts = full.content.split(oldText)
        const matchCount = parts.length - 1
        if (matchCount === 0) throw new Error('未在正文中找到匹配的 oldText')
        if (matchCount > 1 && args.replaceAll !== true) {
          throw new Error(`oldText 匹配了 ${matchCount} 处；请提供更长的上下文或设置 replaceAll: true`)
        }
        const nextContent = args.replaceAll === true
          ? parts.join(newText)
          : full.content.replace(oldText, () => newText)
        const wordCount = countDraftUnits(nextContent)
        if (full.status === 'finalized' && args.createNewVersionIfFinalized === true) {
          const newId = DraftRepository.create({
            chapterNumber: full.chapterNumber,
            source: 'rewrite',
            content: nextContent,
            wordCount,
          })
          ctx.emitDataChange({ scope: 'drafts', action: 'created', projectPath, chapterNumber: full.chapterNumber, draftId: newId })
          return { createdNewDraft: true, replacements: matchCount, draft: DraftRepository.getMeta(newId) }
        }
        DraftRepository.updateContent(id, nextContent, wordCount)
        ctx.emitDataChange({ scope: 'drafts', action: 'edited', projectPath, chapterNumber: full.chapterNumber, draftId: id })
        return { createdNewDraft: false, replacements: args.replaceAll === true ? matchCount : 1, draft: DraftRepository.getMeta(id) }
      },
    },
    {
      name: 'inkweaver_update_draft_status',
      description: '更新草稿状态（非定稿状态之间切换；定稿请调用 inkweaver_finalize_chapter）。',
      inputSchema: {
        type: 'object',
        properties: {
          draftId: { type: 'integer' },
          status: { type: 'string' },
        },
        required: ['draftId', 'status'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const id = asInt(args.draftId, 'draftId')
        const meta = DraftRepository.getMeta(id)
        if (!meta) throw new Error(`未找到草稿 draftId=${id}`)
        DraftRepository.updateStatus(id, asString(args.status))
        ctx.emitDataChange({ scope: 'drafts', action: 'status-updated', projectPath, chapterNumber: meta.chapterNumber, draftId: id })
        return DraftRepository.getMeta(id)
      },
    },
    {
      name: 'inkweaver_delete_draft',
      description: '删除指定草稿（已定稿草稿受保护不可直接删除，请使用 inkweaver_delete_finalized_chapter）。',
      inputSchema: {
        type: 'object',
        properties: { draftId: { type: 'integer' } },
        required: ['draftId'],
      },
      annotations: { destructiveHint: true },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const id = asInt(args.draftId, 'draftId')
        const meta = DraftRepository.getMeta(id)
        if (!meta) throw new Error(`未找到草稿 draftId=${id}`)
        if (meta.status === 'finalized') {
          throw new Error('已定稿草稿受保护，请使用 inkweaver_delete_finalized_chapter')
        }
        DraftRepository.delete(id)
        ctx.emitDataChange({ scope: 'drafts', action: 'deleted', projectPath, chapterNumber: meta.chapterNumber, draftId: id })
        return { success: true, deletedDraftId: id }
      },
    },
    {
      name: 'inkweaver_finalize_chapter',
      description: '原子定稿发布指定草稿：写入 chapters/ 实体稿、标记草稿为 finalized 并写入 outbox 记录。',
      inputSchema: {
        type: 'object',
        properties: {
          draftId: { type: 'integer' },
          chapterTitle: { type: 'string', description: '可选章节标题，省略时优先使用蓝图标题' },
        },
        required: ['draftId'],
      },
      handler: async (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const draftId = asInt(args.draftId, 'draftId')
        const full = DraftRepository.getFull(draftId)
        if (!full) throw new Error(`未找到草稿 draftId=${draftId}`)
        const bp = BlueprintRepository.getByChapter(full.chapterNumber)
        const chapterTitle = asOptionalString(args.chapterTitle)?.trim() || bp?.title || `第 ${full.chapterNumber} 章`
        const result = await finalizationService.finalize({
          projectRoot: projectPath,
          draftId,
          chapterNumber: full.chapterNumber,
          chapterTitle,
          content: full.content,
          contentRevision: full.version,
        })
        ctx.emitDataChange({ scope: 'drafts', action: 'finalized', projectPath, chapterNumber: full.chapterNumber, draftId })
        return result
      },
    },
    {
      name: 'inkweaver_retry_finalization',
      description: '重试未完成的定稿发布任务。',
      inputSchema: {
        type: 'object',
        properties: { finalizationId: { type: 'string' } },
        required: ['finalizationId'],
      },
      handler: async (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const result = await finalizationService.retry({
          projectRoot: projectPath,
          finalizationId: asString(args.finalizationId),
        })
        ctx.emitDataChange({ scope: 'drafts', action: 'finalization-retried', projectPath })
        return result
      },
    },
    {
      name: 'inkweaver_delete_finalized_chapter',
      description: '安全删除已定稿章节（必须传 confirm: true）。',
      inputSchema: {
        type: 'object',
        properties: {
          chapterNumber: { type: 'integer' },
          draftId: { type: 'integer' },
          confirm: { type: 'boolean' },
        },
        required: ['chapterNumber', 'draftId', 'confirm'],
      },
      annotations: { destructiveHint: true },
      handler: async (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        if (args.confirm !== true) throw new Error('必须显式传入 confirm: true 才能删除已定稿章节')
        const req: DeleteFinalizedChapterRequest = {
          chapterNumber: asInt(args.chapterNumber, 'chapterNumber'),
          draftId: asInt(args.draftId, 'draftId'),
        }
        const result = await chapterDeletionService.delete(projectPath, req)
        ctx.emitDataChange({ scope: 'drafts', action: 'finalized-deleted', projectPath, chapterNumber: req.chapterNumber })
        return result
      },
    },
    {
      name: 'inkweaver_search_content',
      description: '在当前小说全部章节正文中全文搜索关键词，返回命中章节与上下文摘录。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          limit: { type: 'integer', description: '最大返回条数' },
          scope: { type: 'string', enum: ['all', 'finalized', 'drafts'] },
        },
        required: ['query'],
      },
      annotations: { readOnlyHint: true },
      handler: (args, ctx) => {
        ctx.requireProjectPath()
        const scope = args.scope === 'finalized' || args.scope === 'drafts' || args.scope === 'all'
          ? args.scope
          : undefined
        const hits = ContentSearchRepository.search({
          query: asString(args.query),
          limit: asOptionalInt(args.limit),
          ...(scope ? { scope } : {}),
        })
        return { count: hits.length, hits }
      },
    },
    {
      name: 'inkweaver_get_authority_sequence',
      description: '获取最新定稿章节号与全书定稿序列。',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      handler: (_args, ctx) => {
        ctx.requireProjectPath()
        const finalized = DraftRepository.listAll()
          .filter((d) => d.status === 'finalized')
          .sort((a, b) => a.chapterNumber - b.chapterNumber)
        return {
          maxFinalizedChapter: DraftRepository.getMaxFinalizedChapter(),
          chapters: finalized,
        }
      },
    },
  ]
}
