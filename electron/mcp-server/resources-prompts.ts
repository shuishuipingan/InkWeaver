/**
 * InkWeaver MCP Resources & Prompts 定义
 */

import { ProjectCoreRepository } from '../repositories/project-core-repository'
import { BlueprintRepository } from '../repositories/blueprint-repository'
import { CharacterRepository } from '../repositories/character-repository'
import { DraftRepository } from '../repositories/draft-repository'
import { NarrativeThreadRepository } from '../repositories/narrative-thread-repository'
import { SummaryRepository } from '../repositories/summary-repository'
import { ChapterHandoffRepository } from '../repositories/chapter-handoff-repository'
import { StoryContinuityRepository } from '../repositories/story-continuity-repository'
import { readWritingStats } from '../services/writing-stats-ledger'
import type {
  MCPPromptDefinition,
  MCPResourceDefinition,
  MCPResourceTemplateDefinition,
} from './types'

export function createMCPResources(): MCPResourceDefinition[] {
  return [
    {
      uri: 'inkweaver://status',
      name: 'InkWeaver Status',
      description: '当前桌面端/MCP 服务器运行状态与已打开项目信息',
      mimeType: 'application/json',
      read: (ctx) => {
        const activePath = ctx.getActiveProjectPath()
        const core = activePath ? ProjectCoreRepository.get() : null
        return JSON.stringify({
          status: ctx.getStatusSnapshot(),
          activeProject: activePath ? {
            path: activePath,
            name: core?.projectName ?? '',
            genre: core?.genre ?? '',
            totalChapters: core?.totalChapters ?? 0,
            blueprintCount: BlueprintRepository.count(),
            characterCount: CharacterRepository.count(),
            maxFinalizedChapter: DraftRepository.getMaxFinalizedChapter(),
          } : null,
        }, null, 2)
      },
    },
    {
      uri: 'inkweaver://project/core',
      name: 'Project Core',
      description: '当前小说的完整主台账（基础设定、文风、全球指导、四大架构件）',
      mimeType: 'application/json',
      read: (ctx) => {
        ctx.requireProjectPath()
        return JSON.stringify(ProjectCoreRepository.get(), null, 2)
      },
    },
    {
      uri: 'inkweaver://blueprints',
      name: 'Chapter Blueprints',
      description: '全部章节蓝图',
      mimeType: 'application/json',
      read: (ctx) => {
        ctx.requireProjectPath()
        return JSON.stringify(BlueprintRepository.getAll(), null, 2)
      },
    },
    {
      uri: 'inkweaver://characters',
      name: 'Characters',
      description: '全部角色卡及当前动态状态',
      mimeType: 'application/json',
      read: (ctx) => {
        ctx.requireProjectPath()
        return JSON.stringify(CharacterRepository.getAll(), null, 2)
      },
    },
    {
      uri: 'inkweaver://chapters',
      name: 'Chapters & Drafts Index',
      description: '全部草稿元数据与章节定稿状态索引',
      mimeType: 'application/json',
      read: (ctx) => {
        ctx.requireProjectPath()
        return JSON.stringify({
          maxFinalizedChapter: DraftRepository.getMaxFinalizedChapter(),
          drafts: DraftRepository.listAll(),
        }, null, 2)
      },
    },
    {
      uri: 'inkweaver://threads',
      name: 'Narrative Threads',
      description: '全部伏笔与叙事线索',
      mimeType: 'application/json',
      read: (ctx) => {
        ctx.requireProjectPath()
        return JSON.stringify(NarrativeThreadRepository.list(), null, 2)
      },
    },
    {
      uri: 'inkweaver://stats',
      name: 'Writing Stats',
      description: '今日字数、每日目标与最近 14 天写作统计',
      mimeType: 'application/json',
      read: () => JSON.stringify(readWritingStats(), null, 2),
    },
  ]
}

export function createMCPResourceTemplates(): MCPResourceTemplateDefinition[] {
  return [
    {
      uriTemplate: 'inkweaver://chapters/{chapterNumber}',
      name: 'Chapter Content',
      description: '按章节号读取正文（优先定稿，无则最新草稿）',
      mimeType: 'text/markdown',
      match: (uri) => {
        const m = /^inkweaver:\/\/chapters\/(\d+)$/u.exec(uri)
        return m ? { chapterNumber: m[1]! } : null
      },
      read: (params, ctx) => {
        ctx.requireProjectPath()
        const ch = Number(params.chapterNumber)
        const finalized = DraftRepository.getFinalizedByChapter(ch)
        const latest = finalized ?? DraftRepository.getLatestByChapter(ch)
        if (!latest) throw new Error(`第 ${ch} 章暂无草稿`)
        const full = DraftRepository.getFull(latest.id)
        if (!full) throw new Error(`无法读取第 ${ch} 章草稿正文`)
        const bp = BlueprintRepository.getByChapter(ch)
        const header = `# 第 ${ch} 章${bp?.title ? ' ' + bp.title : ''}\n\n<!-- draftId=${full.id} version=${full.version} status=${full.status} wordCount=${full.wordCount} -->\n\n`
        return header + full.content
      },
    },
    {
      uriTemplate: 'inkweaver://blueprints/{chapterNumber}',
      name: 'Single Chapter Blueprint',
      description: '按章节号读取单章蓝图 JSON',
      mimeType: 'application/json',
      match: (uri) => {
        const m = /^inkweaver:\/\/blueprints\/(\d+)$/u.exec(uri)
        return m ? { chapterNumber: m[1]! } : null
      },
      read: (params, ctx) => {
        ctx.requireProjectPath()
        const ch = Number(params.chapterNumber)
        const bp = BlueprintRepository.getByChapter(ch)
        if (!bp) throw new Error(`未找到第 ${ch} 章蓝图`)
        return JSON.stringify(bp, null, 2)
      },
    },
    {
      uriTemplate: 'inkweaver://characters/{name}',
      name: 'Single Character Card',
      description: '按姓名读取单个角色卡 JSON',
      mimeType: 'application/json',
      match: (uri) => {
        const m = /^inkweaver:\/\/characters\/(.+)$/u.exec(uri)
        return m ? { name: decodeURIComponent(m[1]!) } : null
      },
      read: (params, ctx) => {
        ctx.requireProjectPath()
        const char = CharacterRepository.getByName(params.name ?? '')
        if (!char) throw new Error(`未找到角色: ${params.name}`)
        return JSON.stringify(char, null, 2)
      },
    },
  ]
}

export function createMCPPrompts(): MCPPromptDefinition[] {
  return [
    {
      name: 'inkweaver_draft_chapter',
      description: '为指定章节组装完整写稿上下文（设定、文风、前章衔接、蓝图、出场角色、活跃伏笔）',
      arguments: [
        { name: 'chapterNumber', description: '目标章节号', required: true },
        { name: 'instructions', description: '额外写作要求（可选）', required: false },
      ],
      get: async (args, ctx) => {
        ctx.requireProjectPath()
        const ch = Number(args.chapterNumber)
        if (!Number.isInteger(ch) || ch < 1) throw new Error('chapterNumber 必须是正整数')
        const core = ProjectCoreRepository.get()
        const bp = BlueprintRepository.getByChapter(ch)
        const prevHandoff = ChapterHandoffRepository.getLatestConfirmedBefore(ch)
        const prevContinuity = SummaryRepository.listFinalizedContinuityBefore(ch).slice(-2)
        const allChars = CharacterRepository.getAll()
        const castNames = new Set(bp?.characters ?? [])
        const cast = castNames.size > 0 ? allChars.filter((c) => castNames.has(c.name)) : allChars.slice(0, 8)
        const threads = bp ? NarrativeThreadRepository.listRelevantActive({
          chapterNumber: ch,
          title: bp.title,
          keyEvents: bp.keyEvents,
          characters: bp.characters,
        }) : NarrativeThreadRepository.list().filter((t) => t.status !== 'resolved' && t.status !== 'abandoned')

        const text = [
          `请根据以下织墨项目资料创作第 ${ch} 章${bp?.title ? `《${bp.title}》` : ''}的正文，完成后可调用 inkweaver_create_draft 写回软件。`,
          '',
          '## 项目设定',
          `- 书名：${core?.projectName ?? ''}`,
          `- 流派：${core?.genre ?? ''} / ${core?.subGenre ?? ''}`,
          `- 视角：${core?.narrativePov ?? ''} | 目标字数：${core?.wordsPerChapter ?? 3000}`,
          core?.writingStyle ? `- 文风：${core.writingStyle}` : '',
          core?.globalGuidance ? `- 全局指导：${core.globalGuidance}` : '',
          '',
          '## 本章蓝图',
          JSON.stringify(bp ?? null, null, 2),
          '',
          '## 前章交接与连续性',
          JSON.stringify({ prevHandoff, prevContinuity }, null, 2),
          '',
          '## 相关角色',
          JSON.stringify(cast, null, 2),
          '',
          '## 相关活跃伏笔',
          JSON.stringify(threads, null, 2),
          args.instructions ? `\n## 额外要求\n${args.instructions}` : '',
        ].filter(Boolean).join('\n')

        return {
          description: `第 ${ch} 章写稿上下文`,
          messages: [{ role: 'user', content: { type: 'text', text } }],
        }
      },
    },
    {
      name: 'inkweaver_review_chapter',
      description: '为指定章节组装证据化审稿上下文（正文、蓝图、mustAvoid、连续性文档）',
      arguments: [
        { name: 'chapterNumber', description: '目标章节号', required: true },
      ],
      get: async (args, ctx) => {
        ctx.requireProjectPath()
        const ch = Number(args.chapterNumber)
        if (!Number.isInteger(ch) || ch < 1) throw new Error('chapterNumber 必须是正整数')
        const bp = BlueprintRepository.getByChapter(ch)
        const target = DraftRepository.getFinalizedByChapter(ch) ?? DraftRepository.getLatestByChapter(ch)
        const full = target ? DraftRepository.getFull(target.id) : null
        let continuity: unknown = null
        try { continuity = StoryContinuityRepository.read(ch) } catch { continuity = null }
        const text = [
          `请审阅第 ${ch} 章（draftId=${full?.id ?? 'none'}），重点核对蓝图目标、mustAvoid 禁忌、角色一致性与前后衔接。完成后可调用 inkweaver_create_review 保存审稿报告。`,
          '',
          '## 蓝图',
          JSON.stringify(bp ?? null, null, 2),
          '',
          '## 连续性文档',
          JSON.stringify(continuity, null, 2),
          '',
          '## 正文',
          full?.content ?? '(本章尚无草稿)',
        ].join('\n')
        return {
          description: `第 ${ch} 章审稿上下文`,
          messages: [{ role: 'user', content: { type: 'text', text } }],
        }
      },
    },
    {
      name: 'inkweaver_novel_brief',
      description: '生成当前小说全书进度与设定简报',
      get: async (_args, ctx) => {
        ctx.requireProjectPath()
        const core = ProjectCoreRepository.get()
        const bps = BlueprintRepository.getAll()
        const chars = CharacterRepository.getAll()
        const threads = NarrativeThreadRepository.list()
        const maxFinal = DraftRepository.getMaxFinalizedChapter()
        const text = [
          `请基于以下数据总结《${core?.projectName ?? ''}》的当前进度与下一步创作建议：`,
          `- 流派：${core?.genre ?? ''} | 计划章数：${core?.totalChapters ?? 0} | 已蓝图：${bps.length} | 已定稿至第 ${maxFinal} 章`,
          `- 角色数：${chars.length} | 伏笔数：${threads.length}（逾期：${threads.filter((t) => t.overdue).length}）`,
          `- 故事前提：${core?.premise ?? ''}`,
          `- 总大纲：${core?.synopsis ?? ''}`,
        ].join('\n')
        return {
          description: '小说全书进度简报',
          messages: [{ role: 'user', content: { type: 'text', text } }],
        }
      },
    },
  ]
}
