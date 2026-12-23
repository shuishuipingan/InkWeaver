/**
 * InkWeaver MCP 高级工具集：
 * - 审稿与修订（reviews / revisions）
 * - 伏笔与叙事线索（narrative threads）
 * - 连续性 / 交接卡 / 规划素材 / 知情边界 / 一致性豁免 / 方向调整 / 文风历史 / 摘要快照
 * - 项目快照备份与回滚
 * - 知识库检索与导入
 * - 项目目录内安全文件读写
 * - 写作统计 / 全局提示词 / 导出稿件 / LLM 统计 / 桌面 UI 操控
 */

import fs from 'node:fs'
import path from 'node:path'
import { ReviewRepository } from '../repositories/review-repository'
import { RevisionRepository } from '../repositories/revision-repository'
import { NarrativeThreadRepository } from '../repositories/narrative-thread-repository'
import { StoryContinuityRepository, type SaveStoryContinuityRequest } from '../repositories/story-continuity-repository'
import { SummaryRepository } from '../repositories/summary-repository'
import { ChapterHandoffRepository } from '../repositories/chapter-handoff-repository'
import { PlanningMaterialRepository } from '../repositories/planning-material-repository'
import { KnowledgeEventRepository } from '../repositories/knowledge-event-repository'
import { ConsistencyExemptionRepository } from '../repositories/consistency-exemption-repository'
import { StoryDirectionRepository } from '../repositories/story-direction-repository'
import { StyleHistoryRepository } from '../repositories/style-history-repository'
import { LLMHistoryRepository } from '../repositories/llm-repository'
import { DraftRepository } from '../repositories/draft-repository'
import { BlueprintRepository } from '../repositories/blueprint-repository'
import { ProjectCoreRepository } from '../repositories/project-core-repository'
import { ProjectSnapshotService } from '../services/project-snapshot-service'
import { readWritingStats, setWritingDailyGoal } from '../services/writing-stats-ledger'
import { assertProjectFilePath } from '../utils/project-context'
import { writeJsonFile } from '../utils/config-utils'
import { countDraftUnits } from '../../src/shared/draft-units'
import { textFingerprint } from '../../src/shared/character-extraction'
import type { NarrativeThreadEventInput, NarrativeThreadLane, NarrativeThreadPlanInput } from '../../src/shared/narrative-thread'
import type { SaveFinalizedContinuityRequest } from '../../src/shared/finalized-continuity'
import type { SaveChapterHandoffRequest } from '../../src/shared/chapter-handoff'
import type { PlanningMaterialInput, PlanningMaterialStatus } from '../../src/shared/planning-material'
import type { KnowledgeEvent } from '../../src/shared/knowledge-event'
import type { StoryDirectionApplyRequest } from '../../src/shared/story-direction'
import type { MCPToolDefinition, MCPUICommand } from './types'

function asString(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback
}

function asOptionalString(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

function asInt(v: unknown, name: string, min = 1): number {
  const num = typeof v === 'number' ? v : Number(v)
  if (!Number.isInteger(num) || num < min) throw new Error(`${name} 必须是 >= ${min} 的整数`)
  return num
}

function asOptionalInt(v: unknown): number | undefined {
  if (v === undefined || v === null) return undefined
  const num = typeof v === 'number' ? v : Number(v)
  return Number.isInteger(num) ? num : undefined
}

function asStringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}

function safePromptFilePath(velaHome: string, key: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(key) || key === '.' || key === '..') {
    throw new Error('提示词 key 无效（仅允许字母、数字、._-）')
  }
  const promptsDir = path.join(velaHome, 'prompts')
  const target = path.resolve(promptsDir, `${key}.json`)
  const rel = path.relative(promptsDir, target)
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error('提示词路径越界')
  }
  return target
}

function resolveSafeProjectTarget(projectPath: string, relativeOrAbs: string, mode: 'existing' | 'writable'): string {
  const candidate = path.isAbsolute(relativeOrAbs)
    ? path.resolve(relativeOrAbs)
    : path.resolve(projectPath, relativeOrAbs)
  assertProjectFilePath(candidate, projectPath, mode)
  return candidate
}

export function createAdvancedTools(): MCPToolDefinition[] {
  return [
    // ===== 5. 审稿与修订 =====
    {
      name: 'inkweaver_list_reviews',
      description: '列出指定草稿的全部审稿报告元数据。',
      inputSchema: {
        type: 'object',
        properties: { draftId: { type: 'integer' } },
        required: ['draftId'],
      },
      annotations: { readOnlyHint: true },
      handler: (args, ctx) => {
        ctx.requireProjectPath()
        const items = ReviewRepository.listByDraft(asInt(args.draftId, 'draftId'))
        return { count: items.length, items }
      },
    },
    {
      name: 'inkweaver_get_review',
      description: '读取审稿报告完整内容（传 reviewId 读指定报告，或传 draftId 读最新报告）。',
      inputSchema: {
        type: 'object',
        properties: {
          reviewId: { type: 'integer' },
          draftId: { type: 'integer' },
        },
      },
      annotations: { readOnlyHint: true },
      handler: (args, ctx) => {
        ctx.requireProjectPath()
        const reviewId = asOptionalInt(args.reviewId)
        if (reviewId !== undefined) return ReviewRepository.getFull(reviewId)
        const draftId = asOptionalInt(args.draftId)
        if (draftId !== undefined) return ReviewRepository.getLatestByDraft(draftId)
        throw new Error('请传入 reviewId 或 draftId')
      },
    },
    {
      name: 'inkweaver_create_review',
      description: '为指定草稿写入新的审稿报告。',
      inputSchema: {
        type: 'object',
        properties: {
          draftId: { type: 'integer' },
          content: { type: 'string' },
          reviewIndex: { type: 'integer' },
        },
        required: ['draftId', 'content'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const baseDraftId = asInt(args.draftId, 'draftId')
        const id = ReviewRepository.create({
          baseDraftId,
          reviewIndex: asOptionalInt(args.reviewIndex),
          content: asString(args.content),
        })
        ctx.emitDataChange({ scope: 'reviews', action: 'created', projectPath, draftId: baseDraftId })
        return ReviewRepository.getFull(id)
      },
    },
    {
      name: 'inkweaver_list_revisions',
      description: '列出指定草稿的修订稿（可选 pendingOnly 只看待处理）。',
      inputSchema: {
        type: 'object',
        properties: {
          draftId: { type: 'integer' },
          pendingOnly: { type: 'boolean' },
        },
        required: ['draftId'],
      },
      annotations: { readOnlyHint: true },
      handler: (args, ctx) => {
        ctx.requireProjectPath()
        const draftId = asInt(args.draftId, 'draftId')
        const items = args.pendingOnly === true
          ? RevisionRepository.getPending(draftId)
          : RevisionRepository.listByDraft(draftId)
        return { count: items.length, items }
      },
    },
    {
      name: 'inkweaver_get_revision',
      description: '读取指定修订稿完整正文。',
      inputSchema: {
        type: 'object',
        properties: { revisionId: { type: 'integer' } },
        required: ['revisionId'],
      },
      annotations: { readOnlyHint: true },
      handler: (args, ctx) => {
        ctx.requireProjectPath()
        return RevisionRepository.getFull(asInt(args.revisionId, 'revisionId'))
      },
    },
    {
      name: 'inkweaver_create_revision',
      description: '为指定草稿创建修订稿（refine 润色 / review-fix 审稿修复），可选 replacePending 替换已有待处理修订。',
      inputSchema: {
        type: 'object',
        properties: {
          draftId: { type: 'integer' },
          revisionType: { type: 'string', enum: ['refine', 'review-fix'] },
          content: { type: 'string' },
          userPrompt: { type: 'string' },
          reviewSourceId: { type: 'integer' },
          replacePending: { type: 'boolean' },
        },
        required: ['draftId', 'content'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const baseDraftId = asInt(args.draftId, 'draftId')
        const baseDraft = DraftRepository.getFull(baseDraftId)
        if (!baseDraft) throw new Error(`未找到草稿 draftId=${baseDraftId}`)
        const content = asString(args.content)
        const payload = {
          baseDraftId,
          revisionType: (args.revisionType === 'review-fix' ? 'review-fix' : 'refine') as 'refine' | 'review-fix',
          userPrompt: asOptionalString(args.userPrompt),
          reviewSourceId: asOptionalInt(args.reviewSourceId),
          content,
          wordCount: countDraftUnits(content),
          baseContentHash: textFingerprint(baseDraft.content),
        }
        const result = args.replacePending === true
          ? RevisionRepository.replacePending(payload)
          : RevisionRepository.create(payload)
        ctx.emitDataChange({ scope: 'revisions', action: 'created', projectPath, draftId: baseDraftId })
        return RevisionRepository.getFull(result.id)
      },
    },
    {
      name: 'inkweaver_apply_revision_merge',
      description: '将修订稿合并到目标草稿（自动重算字数并标记已合并）。',
      inputSchema: {
        type: 'object',
        properties: {
          revisionId: { type: 'integer' },
          targetDraftId: { type: 'integer' },
          mergedContent: { type: 'string', description: '可选自定义合并正文，省略时使用修订稿正文' },
        },
        required: ['revisionId', 'targetDraftId'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const revisionId = asInt(args.revisionId, 'revisionId')
        const targetDraftId = asInt(args.targetDraftId, 'targetDraftId')
        const rev = RevisionRepository.getFull(revisionId)
        if (!rev) throw new Error(`未找到修订稿 revisionId=${revisionId}`)
        const mergedContent = args.mergedContent !== undefined ? asString(args.mergedContent) : rev.content
        RevisionRepository.applyMerge(revisionId, targetDraftId, mergedContent, countDraftUnits(mergedContent))
        ctx.emitDataChange({ scope: 'revisions', action: 'merged', projectPath, draftId: targetDraftId })
        ctx.emitDataChange({ scope: 'drafts', action: 'updated', projectPath, draftId: targetDraftId })
        return { success: true, revisionId, targetDraftId }
      },
    },
    {
      name: 'inkweaver_discard_revision',
      description: '丢弃待处理修订稿。',
      inputSchema: {
        type: 'object',
        properties: { revisionId: { type: 'integer' } },
        required: ['revisionId'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const revisionId = asInt(args.revisionId, 'revisionId')
        RevisionRepository.markDiscarded(revisionId)
        ctx.emitDataChange({ scope: 'revisions', action: 'discarded', projectPath })
        return { success: true, revisionId }
      },
    },

    // ===== 6. 伏笔与叙事线索 =====
    {
      name: 'inkweaver_list_narrative_threads',
      description: '列出全书伏笔/叙事线索；传入 chapterNumber 时仅返回与该章相关的活跃线索。',
      inputSchema: {
        type: 'object',
        properties: { chapterNumber: { type: 'integer' } },
      },
      annotations: { readOnlyHint: true },
      handler: (args, ctx) => {
        ctx.requireProjectPath()
        const ch = asOptionalInt(args.chapterNumber)
        if (ch !== undefined) {
          const bp = BlueprintRepository.getByChapter(ch)
          const items = NarrativeThreadRepository.listRelevantActive({
            chapterNumber: ch,
            title: bp?.title ?? '',
            keyEvents: bp?.keyEvents ?? '',
            characters: bp?.characters ?? [],
          })
          return { count: items.length, items }
        }
        const items = NarrativeThreadRepository.list()
        return { count: items.length, items }
      },
    },
    {
      name: 'inkweaver_create_narrative_thread',
      description: '创建新的伏笔/叙事线索计划。',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          type: { type: 'string', description: '线索类型，如：伏笔 / 悬念 / 人物弧 / 主线' },
          targetStartChapter: { type: 'integer' },
          targetEndChapter: { type: 'integer' },
          authorIntent: { type: 'string' },
          lane: { type: 'string', enum: ['main', 'sub'] },
          parentId: { type: 'integer' },
        },
        required: ['title', 'type', 'targetStartChapter', 'targetEndChapter', 'authorIntent'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const input: NarrativeThreadPlanInput = {
          title: asString(args.title),
          type: asString(args.type),
          targetStartChapter: asInt(args.targetStartChapter, 'targetStartChapter'),
          targetEndChapter: asInt(args.targetEndChapter, 'targetEndChapter'),
          authorIntent: asString(args.authorIntent),
          ...(args.lane === 'main' || args.lane === 'sub' ? { lane: args.lane as NarrativeThreadLane } : {}),
          ...(asOptionalInt(args.parentId) !== undefined ? { parentId: asOptionalInt(args.parentId) } : {}),
        }
        const created = NarrativeThreadRepository.createPlan(input)
        ctx.emitDataChange({ scope: 'threads', action: 'created', projectPath, entityId: String(created.id) })
        return created
      },
    },
    {
      name: 'inkweaver_update_narrative_thread',
      description: '更新指定叙事线索计划。',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          title: { type: 'string' },
          type: { type: 'string' },
          targetStartChapter: { type: 'integer' },
          targetEndChapter: { type: 'integer' },
          authorIntent: { type: 'string' },
          lane: { type: 'string', enum: ['main', 'sub'] },
          parentId: { type: 'integer' },
        },
        required: ['id'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const id = asInt(args.id, 'id')
        const existing = NarrativeThreadRepository.getPlan(id)
        if (!existing) throw new Error(`未找到叙事线索 id=${id}`)
        const input: NarrativeThreadPlanInput = {
          title: args.title !== undefined ? asString(args.title) : existing.title,
          type: args.type !== undefined ? asString(args.type) : existing.type,
          targetStartChapter: args.targetStartChapter !== undefined ? asInt(args.targetStartChapter, 'targetStartChapter') : existing.targetStartChapter,
          targetEndChapter: args.targetEndChapter !== undefined ? asInt(args.targetEndChapter, 'targetEndChapter') : existing.targetEndChapter,
          authorIntent: args.authorIntent !== undefined ? asString(args.authorIntent) : existing.authorIntent,
          lane: args.lane === 'main' || args.lane === 'sub' ? args.lane : existing.lane,
          parentId: asOptionalInt(args.parentId) ?? existing.parentId,
        }
        const updated = NarrativeThreadRepository.updatePlan(id, input)
        ctx.emitDataChange({ scope: 'threads', action: 'updated', projectPath, entityId: String(id) })
        return updated
      },
    },
    {
      name: 'inkweaver_delete_narrative_thread',
      description: '删除指定叙事线索计划。',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'integer' } },
        required: ['id'],
      },
      annotations: { destructiveHint: true },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const id = asInt(args.id, 'id')
        NarrativeThreadRepository.deletePlan(id)
        ctx.emitDataChange({ scope: 'threads', action: 'deleted', projectPath, entityId: String(id) })
        return { success: true, id }
      },
    },
    {
      name: 'inkweaver_confirm_narrative_thread_event',
      description: '确认某章对指定伏笔线索的推进/埋设/回收/放弃事件。',
      inputSchema: {
        type: 'object',
        properties: {
          planId: { type: 'integer' },
          draftId: { type: 'integer' },
          type: { type: 'string', enum: ['planted', 'progressing', 'resolved', 'abandoned'] },
          evidence: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['planId', 'draftId', 'type', 'evidence', 'reason'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const input: NarrativeThreadEventInput = {
          planId: asInt(args.planId, 'planId'),
          draftId: asInt(args.draftId, 'draftId'),
          type: asString(args.type) as NarrativeThreadEventInput['type'],
          evidence: asString(args.evidence),
          reason: asString(args.reason),
        }
        const event = NarrativeThreadRepository.confirmEvent(input)
        ctx.emitDataChange({ scope: 'threads', action: 'event-confirmed', projectPath, entityId: String(input.planId) })
        return event
      },
    },

    // ===== 7. 连续性、交接、素材、知情边界、豁免、方向、文风、摘要 =====
    {
      name: 'inkweaver_get_continuity',
      description: '读取连续性文档（story_continuity）及已定稿连续性事实投影；可指定 chapterNumber。',
      inputSchema: {
        type: 'object',
        properties: { chapterNumber: { type: 'integer' } },
      },
      annotations: { readOnlyHint: true },
      handler: (args, ctx) => {
        ctx.requireProjectPath()
        const ch = asOptionalInt(args.chapterNumber)
        if (ch !== undefined) {
          return {
            chapterNumber: ch,
            storyContinuity: StoryContinuityRepository.read(ch),
            priorFinalizedContinuity: SummaryRepository.listFinalizedContinuityBefore(ch),
          }
        }
        return {
          storyContinuity: StoryContinuityRepository.listAll(),
          finalizedContinuity: SummaryRepository.listAllFinalizedContinuity(),
        }
      },
    },
    {
      name: 'inkweaver_save_continuity',
      description: '保存章节连续性文档（request）或已定稿连续性事实投影（finalizedContinuity）。',
      inputSchema: {
        type: 'object',
        properties: {
          request: { type: 'object', description: 'SaveStoryContinuityRequest: { document, expectedRevision }' },
          finalizedContinuity: { type: 'object', description: 'SaveFinalizedContinuityRequest: { draftId, chapterNumber, chapterNotes, facts? }' },
        },
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        let savedDoc: unknown = null
        if (args.request && typeof args.request === 'object') {
          savedDoc = StoryContinuityRepository.save(args.request as SaveStoryContinuityRequest)
        }
        if (args.finalizedContinuity && typeof args.finalizedContinuity === 'object') {
          SummaryRepository.saveFinalizedContinuity(args.finalizedContinuity as SaveFinalizedContinuityRequest)
        }
        if (!args.request && !args.finalizedContinuity) {
          throw new Error('请传入 request 或 finalizedContinuity')
        }
        ctx.emitDataChange({ scope: 'continuity', action: 'saved', projectPath })
        return { success: true, savedDoc }
      },
    },
    {
      name: 'inkweaver_list_handoffs',
      description: '列出章节交接卡；传入 chapterNumber 可筛选该章。',
      inputSchema: {
        type: 'object',
        properties: { chapterNumber: { type: 'integer' } },
      },
      annotations: { readOnlyHint: true },
      handler: (args, ctx) => {
        ctx.requireProjectPath()
        const ch = asOptionalInt(args.chapterNumber)
        const items = ch !== undefined ? ChapterHandoffRepository.listForChapter(ch) : ChapterHandoffRepository.listAll()
        return { count: items.length, items }
      },
    },
    {
      name: 'inkweaver_save_handoff',
      description: '保存章节交接卡候选；传 confirm: true 可立即确认生效。',
      inputSchema: {
        type: 'object',
        properties: {
          handoff: { type: 'object', description: 'SaveChapterHandoffRequest' },
          confirm: { type: 'boolean' },
        },
        required: ['handoff'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const record = ChapterHandoffRepository.saveCandidate(args.handoff as SaveChapterHandoffRequest)
        const finalRecord = args.confirm === true ? ChapterHandoffRepository.confirm(record.handoffId) : record
        ctx.emitDataChange({ scope: 'handoffs', action: 'saved', projectPath, chapterNumber: finalRecord.chapterNumber })
        return finalRecord
      },
    },
    {
      name: 'inkweaver_confirm_handoff',
      description: '确认指定章节交接卡。',
      inputSchema: {
        type: 'object',
        properties: { handoffId: { type: 'string' } },
        required: ['handoffId'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const record = ChapterHandoffRepository.confirm(asString(args.handoffId))
        ctx.emitDataChange({ scope: 'handoffs', action: 'confirmed', projectPath, chapterNumber: record.chapterNumber })
        return record
      },
    },
    {
      name: 'inkweaver_list_planning_materials',
      description: '列出规划素材（可按状态筛选）。',
      inputSchema: {
        type: 'object',
        properties: { status: { type: 'string' } },
      },
      annotations: { readOnlyHint: true },
      handler: (args, ctx) => {
        ctx.requireProjectPath()
        const status = asOptionalString(args.status) as PlanningMaterialStatus | undefined
        const items = PlanningMaterialRepository.list(status)
        return { count: items.length, items }
      },
    },
    {
      name: 'inkweaver_upsert_planning_material',
      description: '新增或更新规划素材候选（可传 confirm: true 立即确认）。',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          kind: { type: 'string' },
          content: { type: 'string' },
          sourceDisplayName: { type: 'string' },
          confirm: { type: 'boolean' },
        },
        required: ['name', 'kind', 'content'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const record = PlanningMaterialRepository.upsertCandidate({
          name: asString(args.name),
          kind: asString(args.kind) as PlanningMaterialInput['kind'],
          content: asString(args.content),
          ...(asOptionalString(args.sourceDisplayName) ? { sourceDisplayName: asOptionalString(args.sourceDisplayName) } : {}),
        })
        const out = args.confirm === true ? PlanningMaterialRepository.confirm(record.id, record.contentHash) : record
        ctx.emitDataChange({ scope: 'planning-materials', action: 'upserted', projectPath, entityId: out.id })
        return out
      },
    },
    {
      name: 'inkweaver_confirm_planning_material',
      description: '确认指定规划素材。',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' }, expectedContentHash: { type: 'string' } },
        required: ['id'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const out = PlanningMaterialRepository.confirm(asString(args.id), asOptionalString(args.expectedContentHash))
        ctx.emitDataChange({ scope: 'planning-materials', action: 'confirmed', projectPath, entityId: out.id })
        return out
      },
    },
    {
      name: 'inkweaver_reject_planning_material',
      description: '驳回指定规划素材。',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const out = PlanningMaterialRepository.reject(asString(args.id))
        ctx.emitDataChange({ scope: 'planning-materials', action: 'rejected', projectPath, entityId: out.id })
        return out
      },
    },
    {
      name: 'inkweaver_list_knowledge_events',
      description: '列出指定章节与角色相关的知情边界事件。',
      inputSchema: {
        type: 'object',
        properties: {
          characters: { type: 'array', items: { type: 'string' } },
          chapterNumber: { type: 'integer' },
          forReview: { type: 'boolean' },
        },
        required: ['characters', 'chapterNumber'],
      },
      annotations: { readOnlyHint: true },
      handler: (args, ctx) => {
        ctx.requireProjectPath()
        const chars = asStringArray(args.characters)
        const ch = asInt(args.chapterNumber, 'chapterNumber')
        const items = args.forReview === true
          ? KnowledgeEventRepository.listForReview(chars, ch)
          : KnowledgeEventRepository.listForChapter(chars, ch)
        return { count: items.length, items }
      },
    },
    {
      name: 'inkweaver_save_knowledge_event',
      description: '保存角色知情边界事件候选。',
      inputSchema: {
        type: 'object',
        properties: { event: { type: 'object', description: 'KnowledgeEvent 对象' } },
        required: ['event'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const out = KnowledgeEventRepository.saveCandidate(args.event as KnowledgeEvent)
        ctx.emitDataChange({ scope: 'knowledge-events', action: 'saved', projectPath, entityId: out.eventId })
        return out
      },
    },
    {
      name: 'inkweaver_set_knowledge_event_status',
      description: '更新知情边界事件状态。',
      inputSchema: {
        type: 'object',
        properties: {
          eventId: { type: 'string' },
          status: { type: 'string' },
        },
        required: ['eventId', 'status'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const out = KnowledgeEventRepository.setStatus(asString(args.eventId), asString(args.status) as KnowledgeEvent['status'])
        ctx.emitDataChange({ scope: 'knowledge-events', action: 'status-updated', projectPath, entityId: out.eventId })
        return out
      },
    },
    {
      name: 'inkweaver_list_consistency_exemptions',
      description: '列出一致性预检已保存的豁免/安排。',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      handler: (_args, ctx) => {
        ctx.requireProjectPath()
        const items = ConsistencyExemptionRepository.list()
        return { count: items.length, items }
      },
    },
    {
      name: 'inkweaver_save_consistency_exemption',
      description: '保存一致性预检豁免/安排。',
      inputSchema: {
        type: 'object',
        properties: {
          stableFactKey: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['stableFactKey', 'reason'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        ConsistencyExemptionRepository.save(asString(args.stableFactKey), asString(args.reason))
        ctx.emitDataChange({ scope: 'exemptions', action: 'saved', projectPath })
        return { success: true }
      },
    },
    {
      name: 'inkweaver_revoke_consistency_exemption',
      description: '撤销指定一致性预检豁免。',
      inputSchema: {
        type: 'object',
        properties: { stableFactKey: { type: 'string' } },
        required: ['stableFactKey'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        ConsistencyExemptionRepository.revoke(asString(args.stableFactKey))
        ctx.emitDataChange({ scope: 'exemptions', action: 'revoked', projectPath })
        return { success: true }
      },
    },
    {
      name: 'inkweaver_get_story_direction',
      description: '获取全书方向调整快照与最新运行状态。',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      handler: (_args, ctx) => {
        ctx.requireProjectPath()
        return {
          snapshot: StoryDirectionRepository.snapshot(),
          latestRun: StoryDirectionRepository.latestRun(),
        }
      },
    },
    {
      name: 'inkweaver_apply_story_direction',
      description: '应用全书方向调整（包括术语替换与设定变更）。',
      inputSchema: {
        type: 'object',
        properties: { request: { type: 'object', description: 'StoryDirectionApplyRequest' } },
        required: ['request'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const out = StoryDirectionRepository.apply(args.request as StoryDirectionApplyRequest)
        ctx.emitDataChange({ scope: 'story-direction', action: 'applied', projectPath })
        return out
      },
    },
    {
      name: 'inkweaver_get_style_history',
      description: '读取 AI 文风档案变更历史。',
      inputSchema: {
        type: 'object',
        properties: { limit: { type: 'integer' } },
      },
      annotations: { readOnlyHint: true },
      handler: (args, ctx) => {
        ctx.requireProjectPath()
        const items = StyleHistoryRepository.list(asOptionalInt(args.limit) ?? 30)
        return { count: items.length, items }
      },
    },
    {
      name: 'inkweaver_record_style_change',
      description: '记录一次文风变更历史。',
      inputSchema: {
        type: 'object',
        properties: {
          previousStyle: { type: 'string' },
          nextStyle: { type: 'string' },
          sourceFingerprint: { type: 'string' },
        },
        required: ['previousStyle', 'nextStyle'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const record = StyleHistoryRepository.record(
          asString(args.previousStyle),
          asString(args.nextStyle),
          asString(args.sourceFingerprint, 'mcp'),
        )
        ctx.emitDataChange({ scope: 'style-history', action: 'recorded', projectPath })
        return record
      },
    },
    {
      name: 'inkweaver_get_latest_summary',
      description: '读取最新全书角色状态快照摘要。',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      handler: (_args, ctx) => {
        ctx.requireProjectPath()
        return SummaryRepository.getLatestSnapshot()
      },
    },
    {
      name: 'inkweaver_save_summary_snapshot',
      description: '保存全书角色状态快照摘要。',
      inputSchema: {
        type: 'object',
        properties: {
          chapterNumber: { type: 'integer' },
          characterStates: { type: 'string' },
        },
        required: ['chapterNumber', 'characterStates'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const ch = asInt(args.chapterNumber, 'chapterNumber', 0)
        SummaryRepository.saveSnapshot(ch, asString(args.characterStates))
        ctx.emitDataChange({ scope: 'summaries', action: 'saved', projectPath, chapterNumber: ch })
        return { success: true, chapterNumber: ch }
      },
    },

    // ===== 8. 项目快照备份与回滚 =====
    {
      name: 'inkweaver_create_snapshot',
      description: '为当前小说项目创建完整数据库与稿件快照（建议在重大批量修改前调用）。',
      inputSchema: {
        type: 'object',
        properties: { label: { type: 'string', description: '快照备注名' } },
      },
      handler: async (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const result = await ProjectSnapshotService.create(projectPath)
        ctx.emitDataChange({ scope: 'snapshots', action: 'created', projectPath })
        return { ...result, label: asOptionalString(args.label) ?? 'mcp-backup' }
      },
    },
    {
      name: 'inkweaver_list_snapshots',
      description: '列出当前项目的全部快照。',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      handler: async (_args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const items = await ProjectSnapshotService.list(projectPath)
        return { count: items.length, items }
      },
    },
    {
      name: 'inkweaver_verify_snapshot',
      description: '校验指定快照文件完整性。',
      inputSchema: {
        type: 'object',
        properties: { snapshotId: { type: 'string' } },
        required: ['snapshotId'],
      },
      annotations: { readOnlyHint: true },
      handler: async (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        return ProjectSnapshotService.verify(asString(args.snapshotId), projectPath)
      },
    },
    {
      name: 'inkweaver_restore_snapshot',
      description: '将快照恢复到独立目标目录（preview: true 仅预览；实际恢复须传 confirm: true 且 destinationPath 不能在源项目目录内）。',
      inputSchema: {
        type: 'object',
        properties: {
          snapshotId: { type: 'string' },
          destinationPath: { type: 'string' },
          preview: { type: 'boolean' },
          confirm: { type: 'boolean' },
        },
        required: ['snapshotId', 'destinationPath'],
      },
      handler: async (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const id = asString(args.snapshotId)
        const dest = asString(args.destinationPath)
        if (args.preview === true) return ProjectSnapshotService.previewRestore(id, dest, projectPath)
        if (args.confirm !== true) throw new Error('实际恢复请显式传入 confirm: true，或先传 preview: true 预览')
        const result = await ProjectSnapshotService.restore(id, dest, projectPath)
        ctx.emitDataChange({ scope: 'snapshots', action: 'restored', projectPath, entityId: id })
        return result
      },
    },
    {
      name: 'inkweaver_prune_snapshots',
      description: '按保留数量清理旧快照。',
      inputSchema: {
        type: 'object',
        properties: {
          maxSnapshots: { type: 'integer' },
        },
      },
      handler: async (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const maxSnapshots = asOptionalInt(args.maxSnapshots) ?? 20
        const result = await ProjectSnapshotService.prune(projectPath, { maxSnapshots })
        ctx.emitDataChange({ scope: 'snapshots', action: 'pruned', projectPath })
        return result
      },
    },

    // ===== 9. 知识库 / RAG =====
    {
      name: 'inkweaver_kb_stats',
      description: '查询项目知识库统计（文档数、分块数、向量索引状态）。',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      handler: async (_args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        if (!ctx.knowledgeBase) throw new Error('当前模式不支持知识库操作')
        return ctx.knowledgeBase.stats(projectPath)
      },
    },
    {
      name: 'inkweaver_kb_list_documents',
      description: '列出知识库中的全部文档。',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      handler: async (_args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        if (!ctx.knowledgeBase) throw new Error('当前模式不支持知识库操作')
        return ctx.knowledgeBase.listDocuments(projectPath)
      },
    },
    {
      name: 'inkweaver_kb_search',
      description: '检索项目知识库（优先语义向量检索，无向量模型时自动退回全文检索）。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          topK: { type: 'integer' },
        },
        required: ['query'],
      },
      annotations: { readOnlyHint: true },
      handler: async (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        if (!ctx.knowledgeBase) throw new Error('当前模式不支持知识库操作')
        return ctx.knowledgeBase.search(projectPath, asString(args.query), asOptionalInt(args.topK))
      },
    },
    {
      name: 'inkweaver_kb_import_text',
      description: '向项目知识库写入文本参考资料。',
      inputSchema: {
        type: 'object',
        properties: {
          fileName: { type: 'string' },
          text: { type: 'string' },
        },
        required: ['fileName', 'text'],
      },
      handler: async (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        if (!ctx.knowledgeBase) throw new Error('当前模式不支持知识库操作')
        const res = await ctx.knowledgeBase.importText(projectPath, asString(args.fileName), asString(args.text))
        ctx.emitDataChange({ scope: 'knowledge-base', action: 'imported', projectPath })
        return res
      },
    },
    {
      name: 'inkweaver_kb_remove_document',
      description: '从项目知识库删除指定文档。',
      inputSchema: {
        type: 'object',
        properties: { docId: { type: 'string' } },
        required: ['docId'],
      },
      annotations: { destructiveHint: true },
      handler: async (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        if (!ctx.knowledgeBase) throw new Error('当前模式不支持知识库操作')
        const res = await ctx.knowledgeBase.removeDocument(projectPath, asString(args.docId))
        ctx.emitDataChange({ scope: 'knowledge-base', action: 'removed', projectPath, entityId: asString(args.docId) })
        return res
      },
    },

    // ===== 10. 项目内安全文件读写 =====
    {
      name: 'inkweaver_fs_list',
      description: '列出当前项目目录（或其子目录）内的文件与文件夹。',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', description: '相对项目根目录的路径，默认根目录' } },
      },
      annotations: { readOnlyHint: true },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const target = resolveSafeProjectTarget(projectPath, asString(args.path, '.'), 'existing')
        const entries = fs.readdirSync(target, { withFileTypes: true }).map((entry) => ({
          name: entry.name,
          type: entry.isDirectory() ? 'directory' : 'file',
          relativePath: path.relative(projectPath, path.join(target, entry.name)).replaceAll(path.sep, '/'),
        }))
        return { directory: path.relative(projectPath, target).replaceAll(path.sep, '/') || '.', entries }
      },
    },
    {
      name: 'inkweaver_fs_read',
      description: '读取当前项目目录内的 UTF-8 文本文件（严格限制在项目目录内）。',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
      annotations: { readOnlyHint: true },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const target = resolveSafeProjectTarget(projectPath, asString(args.path), 'existing')
        const content = fs.readFileSync(target, 'utf-8')
        return { path: path.relative(projectPath, target).replaceAll(path.sep, '/'), content }
      },
    },
    {
      name: 'inkweaver_fs_write',
      description: '写入当前项目目录内的 UTF-8 文本文件（严格限制在项目目录内，禁止直接覆盖 .vela/vela.db）。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['path', 'content'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const target = resolveSafeProjectTarget(projectPath, asString(args.path), 'writable')
        const rel = path.relative(projectPath, target).replaceAll(path.sep, '/')
        if (rel === '.vela/vela.db' || rel.startsWith('.vela/vela.db-')) {
          throw new Error('禁止直接覆盖 SQLite 数据库文件，请使用结构化 MCP 工具修改小说数据')
        }
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, asString(args.content), 'utf-8')
        ctx.emitDataChange({ scope: 'files', action: 'written', projectPath, entityId: rel })
        return { success: true, path: rel, bytes: Buffer.byteLength(asString(args.content), 'utf-8') }
      },
    },
    {
      name: 'inkweaver_fs_mkdir',
      description: '在当前项目目录内创建子目录。',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const target = resolveSafeProjectTarget(projectPath, asString(args.path), 'writable')
        fs.mkdirSync(target, { recursive: true })
        ctx.emitDataChange({ scope: 'files', action: 'mkdir', projectPath })
        return { success: true, path: path.relative(projectPath, target).replaceAll(path.sep, '/') }
      },
    },

    // ===== 11. 写作统计、全局提示词、导出、LLM 统计与 UI 操控 =====
    {
      name: 'inkweaver_get_writing_stats',
      description: '读取今日手写/AI 字数、每日目标及最近 14 天趋势。',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      handler: () => readWritingStats(),
    },
    {
      name: 'inkweaver_set_writing_goal',
      description: '设置每日字数目标（传 null 清除目标）。',
      inputSchema: {
        type: 'object',
        properties: { goal: { type: ['integer', 'null'] } },
        required: ['goal'],
      },
      handler: (args, ctx) => {
        const goal = args.goal === null ? null : asInt(args.goal, 'goal', 1)
        const snapshot = setWritingDailyGoal(goal)
        ctx.emitDataChange({ scope: 'writing-stats', action: 'goal-updated', projectPath: ctx.getActiveProjectPath() })
        return snapshot
      },
    },
    {
      name: 'inkweaver_list_global_prompts',
      description: '列出 ~/.vela/prompts 中保存的全部全局提示词模板。',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      handler: (_args, ctx) => {
        const promptsDir = path.join(ctx.velaHome, 'prompts')
        if (!fs.existsSync(promptsDir)) return { count: 0, items: [] }
        const items = fs.readdirSync(promptsDir)
          .filter((f) => f.endsWith('.json'))
          .map((f) => {
            try { return JSON.parse(fs.readFileSync(path.join(promptsDir, f), 'utf-8')) as Record<string, unknown> } catch { return null }
          })
          .filter((x): x is Record<string, unknown> => x !== null)
        return { count: items.length, items }
      },
    },
    {
      name: 'inkweaver_save_global_prompt',
      description: '新增或更新一条全局提示词模板。',
      inputSchema: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          template: { type: 'object' },
        },
        required: ['key', 'template'],
      },
      handler: (args, ctx) => {
        const key = asString(args.key)
        const target = safePromptFilePath(ctx.velaHome, key)
        const template = (args.template && typeof args.template === 'object' ? args.template : {}) as Record<string, unknown>
        writeJsonFile(target, { ...template, key })
        ctx.emitDataChange({ scope: 'prompts', action: 'saved', projectPath: ctx.getActiveProjectPath(), entityId: key })
        return { success: true, key }
      },
    },
    {
      name: 'inkweaver_delete_global_prompt',
      description: '删除指定全局提示词模板。',
      inputSchema: {
        type: 'object',
        properties: { key: { type: 'string' } },
        required: ['key'],
      },
      annotations: { destructiveHint: true },
      handler: (args, ctx) => {
        const key = asString(args.key)
        const target = safePromptFilePath(ctx.velaHome, key)
        if (fs.existsSync(target)) fs.unlinkSync(target)
        ctx.emitDataChange({ scope: 'prompts', action: 'deleted', projectPath: ctx.getActiveProjectPath(), entityId: key })
        return { success: true, key }
      },
    },
    {
      name: 'inkweaver_export_manuscript',
      description: '导出全书或指定章节范围（markdown / txt / json）。默认直接返回导出内容；传 saveToProjectPath 可同时写入项目目录内文件。',
      inputSchema: {
        type: 'object',
        properties: {
          format: { type: 'string', enum: ['markdown', 'txt', 'json'] },
          fromChapter: { type: 'integer' },
          toChapter: { type: 'integer' },
          variant: { type: 'string', enum: ['auto', 'finalized', 'latest'] },
          saveToProjectPath: { type: 'string', description: '可选：项目根目录内的相对保存路径，如 exports/book.md' },
        },
      },
      handler: (args, ctx) => {
        const projectPath = ctx.requireProjectPath()
        const format = asString(args.format, 'markdown')
        const variant = asString(args.variant, 'auto')
        const from = asOptionalInt(args.fromChapter) ?? 1
        const to = asOptionalInt(args.toChapter) ?? Number.MAX_SAFE_INTEGER
        const core = ProjectCoreRepository.get()
        const allDrafts = DraftRepository.listAll()
        const chapterNumbers = [...new Set([
          ...BlueprintRepository.getAll().map((b) => b.chapterNumber),
          ...allDrafts.map((d) => d.chapterNumber),
        ])].filter((n) => n >= from && n <= to).sort((a, b) => a - b)

        const chapters: Array<{ chapterNumber: number; title: string; status: string; wordCount: number; content: string }> = []
        for (const ch of chapterNumbers) {
          const meta = variant === 'finalized'
            ? DraftRepository.getFinalizedByChapter(ch)
            : variant === 'latest'
              ? DraftRepository.getLatestByChapter(ch)
              : (DraftRepository.getFinalizedByChapter(ch) ?? DraftRepository.getLatestByChapter(ch))
          if (!meta) continue
          const full = DraftRepository.getFull(meta.id)
          if (!full) continue
          const bp = BlueprintRepository.getByChapter(ch)
          chapters.push({
            chapterNumber: ch,
            title: full.chapterTitle ?? bp?.title ?? `第 ${ch} 章`,
            status: full.status,
            wordCount: full.wordCount,
            content: full.content,
          })
        }

        let output: string
        if (format === 'json') {
          output = JSON.stringify({ projectName: core?.projectName ?? '', chapters }, null, 2)
        } else if (format === 'txt') {
          output = [
            core?.projectName ?? '',
            '',
            ...chapters.flatMap((c) => [`第 ${c.chapterNumber} 章 ${c.title}`, '', c.content, '', '---', '']),
          ].join('\n')
        } else {
          output = [
            `# ${core?.projectName ?? 'Untitled'}`,
            '',
            ...chapters.flatMap((c) => [`## 第 ${c.chapterNumber} 章 ${c.title}`, '', c.content, '']),
          ].join('\n')
        }

        const saveTo = asOptionalString(args.saveToProjectPath)
        if (saveTo) {
          const target = resolveSafeProjectTarget(projectPath, saveTo, 'writable')
          fs.mkdirSync(path.dirname(target), { recursive: true })
          fs.writeFileSync(target, output, 'utf-8')
          ctx.emitDataChange({ scope: 'files', action: 'exported', projectPath, entityId: saveTo })
          return {
            savedPath: path.relative(projectPath, target).replaceAll(path.sep, '/'),
            chapterCount: chapters.length,
            totalWords: chapters.reduce((sum, c) => sum + c.wordCount, 0),
            bytes: Buffer.byteLength(output, 'utf-8'),
          }
        }
        return {
          chapterCount: chapters.length,
          totalWords: chapters.reduce((sum, c) => sum + c.wordCount, 0),
          format,
          content: output,
        }
      },
    },
    {
      name: 'inkweaver_get_llm_stats',
      description: '读取当前项目的 LLM 调用统计与最近调用记录。',
      inputSchema: {
        type: 'object',
        properties: { historyLimit: { type: 'integer' } },
      },
      annotations: { readOnlyHint: true },
      handler: (args, ctx) => {
        ctx.requireProjectPath()
        const limit = asOptionalInt(args.historyLimit) ?? 20
        return {
          stats: LLMHistoryRepository.getStats(),
          history: LLMHistoryRepository.getHistory(limit),
        }
      },
    },
    {
      name: 'inkweaver_ui_control',
      description: '直接操控 InkWeaver 桌面端窗口与界面导航（仅 live 桌面模式可用）。支持：切换侧边栏视图、打开设置页、跳转打开指定章节/蓝图/角色、开关 AI/底部/导出面板、弹出通知、强制刷新界面、显示/聚焦/最小化/最大化窗口。',
      inputSchema: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            enum: ['navigate-sidebar', 'open-settings', 'open-chapter', 'open-blueprint', 'open-character', 'open-panel', 'notify', 'refresh-all', 'window-action'],
          },
          view: { type: 'string', enum: ['home', 'project', 'knowledge', 'characters', 'settings'] },
          section: { type: 'string', enum: ['appearance', 'llm', 'embedding', 'proxy', 'editor', 'prompts', 'mcp', 'about'] },
          chapterNumber: { type: 'integer' },
          draftId: { type: 'integer' },
          name: { type: 'string' },
          panel: { type: 'string', enum: ['ai', 'bottom', 'export', 'new-project'] },
          open: { type: 'boolean' },
          level: { type: 'string', enum: ['info', 'success', 'warning', 'error'] },
          message: { type: 'string' },
          action: { type: 'string', enum: ['show', 'focus', 'minimize', 'maximize'] },
        },
        required: ['type'],
      },
      handler: async (args, ctx) => {
        if (!ctx.dispatchUI) {
          throw new Error('当前处于无头模式，无法操控桌面端窗口')
        }
        const type = asString(args.type) as MCPUICommand['type']
        let command: MCPUICommand
        switch (type) {
          case 'navigate-sidebar':
            command = { type, view: asString(args.view, 'project') as Extract<MCPUICommand, { type: 'navigate-sidebar' }>['view'] }
            break
          case 'open-settings':
            command = { type, section: asOptionalString(args.section) as Extract<MCPUICommand, { type: 'open-settings' }>['section'] }
            break
          case 'open-chapter':
            command = { type, chapterNumber: asInt(args.chapterNumber, 'chapterNumber'), draftId: asOptionalInt(args.draftId) }
            break
          case 'open-blueprint':
            command = { type, chapterNumber: asOptionalInt(args.chapterNumber) }
            break
          case 'open-character':
            command = { type, name: asOptionalString(args.name) }
            break
          case 'open-panel':
            command = { type, panel: asString(args.panel, 'ai') as Extract<MCPUICommand, { type: 'open-panel' }>['panel'], open: typeof args.open === 'boolean' ? args.open : undefined }
            break
          case 'notify':
            command = { type, level: asString(args.level, 'info') as Extract<MCPUICommand, { type: 'notify' }>['level'], message: asString(args.message) }
            break
          case 'window-action':
            command = { type, action: asString(args.action, 'focus') as Extract<MCPUICommand, { type: 'window-action' }>['action'] }
            break
          case 'refresh-all':
          default:
            command = { type: 'refresh-all' }
            break
        }
        return ctx.dispatchUI(command)
      },
    },
  ]
}
