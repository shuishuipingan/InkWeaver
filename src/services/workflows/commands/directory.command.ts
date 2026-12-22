import { withSettledBridge } from '../../../shared/blueprint-bridge-fields'
import { BaseWorkflowCommand, CommandExecuteParams } from './base-command'
import type { BlueprintRangeCommitReceipt } from '../../../../electron/repositories/blueprint-repository'
import { resolvePromptTemplate } from '../../prompt-templates'
import { DirectoryPromptBuilder } from '../../prompts/prompt-builder'
import { createGenerationRuntime, type GenerationRuntime } from '../../generation/generation-runtime'
import { ipc } from '../../ipc-client'
import type { GenerationTask } from '../../generation/generation-harness'
import {
  createStructuredBatchExecutor,
  type StructuredBatchContract,
} from '../structured-batch-executor'
import {
  DirectoryWorkflowParams,
  ChapterBlueprint,
  commitDirectoryBlueprintRange,
  parseTextBlueprintsStrict,
  type DirectoryWorkflowProjectSnapshot,
} from '../directory-workflow'
import {
  BLUEPRINT_SEMANTIC_CONTRACT_MANIFEST,
  blueprintSemanticGenerationContract,
  pruneDanglingBlueprintRelationships,
  validateBlueprintSemanticItem,
} from '../../../shared/blueprint-semantic-contract'
import { buildMissingSuspenseHookRepairPlan } from '../blueprint-semantic-repair'
import {
  MAX_ENRICHMENT_CHARACTERS,
  MAX_ENRICHMENT_TOTAL_CHARACTERS,
  enrichBlueprintCharacterProfiles,
} from '../blueprint-character-enrichment'
import { stripThinkingTags } from '../workflow-utils'
import {
  UNKNOWN_CONTEXT_INPUT_LIMIT,
} from '../../../shared/adaptive-prompt-budget'
import { requireWorkflowProjectSession, workflowUiText, workflowWritingLanguage } from '../workflow-project-session'
import { promptLanguageText } from '../../prompt-language'
import {
  listPendingDirectoryCharacterSyncs,
  retryDirectoryCharacterSync,
} from '../directory-character-sync-recovery'
export {
  retryDirectoryCharacterSync,
  type DirectoryCharacterSyncReceipt,
} from '../directory-character-sync-recovery'
import {
  BLUEPRINT_BATCH_CONTRACT_FLAGS,
  MAX_BLUEPRINT_ITEMS_PER_BATCH,
  MAX_BLUEPRINT_CHAPTERS_PER_TASK,
  planBlueprintGenerationCost,
} from '../blueprint-batch-policy'
import { readAuthoritativeNextChapter } from '../../authoritative-chapter-sequence'
import { formatPromptBudgetCompactionNotice } from '../../generation/prompt-budget-failure'

type CreateDirectoryGenerationRuntime = typeof createGenerationRuntime

export interface GenerateDirectoryCommandDependencies {
  createRuntime?: CreateDirectoryGenerationRuntime
}

export class DirectoryPostCommitSyncError extends Error {
  readonly retryOperationId: string

  constructor(readonly commitReceipt: BlueprintRangeCommitReceipt) {
    super(
      `章节蓝图已提交（第 ${commitReceipt.startChapter}–${commitReceipt.endChapter} 章），`
      + '但角色候选同步失败；可安全重试角色同步。',
    )
    this.name = 'DirectoryPostCommitSyncError'
    this.retryOperationId = commitReceipt.characterSyncOperation.operationId
  }
}

export class DirectoryPostCommitCancellationError extends Error {
  readonly retryOperationId: string

  constructor(readonly commitReceipt: BlueprintRangeCommitReceipt) {
    super(
      `章节蓝图已提交（第 ${commitReceipt.startChapter}–${commitReceipt.endChapter} 章），`
      + '随后任务被取消；角色候选同步尚未确认完成。',
    )
    this.name = 'DirectoryPostCommitCancellationError'
    this.retryOperationId = commitReceipt.characterSyncOperation.operationId
  }
}

export class DirectoryCostLimitError extends Error {
  readonly code = 'DIRECTORY_TASK_COST_LIMIT' as const

  constructor(readonly chapterCount: number) {
    super(
      `本次目录范围共 ${chapterCount} 章，超过单次任务 ${MAX_BLUEPRINT_CHAPTERS_PER_TASK} 章的安全成本上限；`
      + `请拆成每段不超过 ${MAX_BLUEPRINT_CHAPTERS_PER_TASK} 章的范围分别生成。`,
    )
    this.name = 'DirectoryCostLimitError'
  }
}

export class DirectoryCharacterSyncPendingError extends Error {
  readonly code = 'DIRECTORY_CHARACTER_SYNC_PENDING' as const

  constructor(readonly operationIds: readonly string[]) {
    super(
      `仍有 ${operationIds.length} 次已提交蓝图的角色同步待修复；`
      + '请先在蓝图生成窗口点击“重试角色同步”，无需重新生成蓝图。',
    )
    this.name = 'DirectoryCharacterSyncPendingError'
  }
}

export class DirectoryBlueprintContractError extends Error {
  constructor(
    readonly diagnostic: { code: string; path: string; field: string },
    readonly generationSummary?: string,
  ) {
    super(
      `结构化合同诊断 code=${diagnostic.code} path=${diagnostic.path} field=${diagnostic.field}`
      + (generationSummary ? `；${generationSummary}` : ''),
    )
    this.name = 'DirectoryBlueprintContractError'
  }
}

function directoryGenerationFailureSummary(
  attempts: readonly { purpose?: string; finishReason: string; budget: { requestedOutputTokens: number } }[],
): string {
  if (attempts.length === 0) return 'generationAttempts=none'
  return attempts.map((attempt, index) => (
    `attempt=${index + 1} purpose=${attempt.purpose ?? 'unknown'} `
    + `finishReason=${attempt.finishReason} requestedTokens=${attempt.budget.requestedOutputTokens}`
  )).join('; ')
}

/**
 * 紧凑蓝图提示词的 **legacy 回退上限**（UTF-8 字节）。
 *
 * 只在没有自适应策略时生效；真实上限由 resolveAdaptivePromptBudget 按模型
 * contextWindowTokens 与输出预留动态计算（见下方 promptBudget.adaptive）。
 * sections 里的 architecture / previous-blueprints / global-guidance 都随篇幅增长，
 * 16 KB（约 5,400 汉字）对多章目录并不够，不要把它当硬约束。
 */
const COMPACT_BLUEPRINT_PROMPT_MAX_UTF8_BYTES = 16_384
const COMPACT_ARCHITECTURE_MAX_UTF8_BYTES = 4_800
const COMPACT_SYSTEM_ROLE_MAX_UTF8_BYTES = 600
const COMPACT_RECENT_BLUEPRINTS = 3

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength
}

function boundedFactText(value: string, maxBytes: number): string {
  if (utf8Bytes(value) <= maxBytes) return value.trim()
  let bytes = 0
  let bounded = ''
  for (const character of value) {
    const characterBytes = utf8Bytes(character)
    if (bytes + characterBytes > maxBytes) break
    bounded += character
    bytes += characterBytes
  }
  const boundary = Math.max(
    bounded.lastIndexOf('\n'),
    bounded.lastIndexOf('。'),
    bounded.lastIndexOf('！'),
    bounded.lastIndexOf('？'),
  )
  return (boundary >= Math.floor(bounded.length * 0.6)
    ? bounded.slice(0, boundary + 1)
    : bounded).trim()
}

function buildCompactBlueprintTask(input: {
  chapterNumber: number
  architecture: string
  previous: readonly ChapterBlueprint[]
  totalChapters: number
  genre: string
  globalGuidance: string
  pacingGuidance: string
  systemRole: string
  writingLanguage: NonNullable<CommandExecuteParams['context']['writingLanguage']>
}): GenerationTask {
  const facts = {
    targetChapterNumber: input.chapterNumber,
    totalChapters: input.totalChapters,
    genre: boundedFactText(input.genre, 240),
    architectureExcerpt: boundedFactText(input.architecture, COMPACT_ARCHITECTURE_MAX_UTF8_BYTES),
    recentBlueprints: input.previous.slice(-COMPACT_RECENT_BLUEPRINTS).map(chapter => ({
      chapterNumber: chapter.chapterNumber,
      title: boundedFactText(chapter.title, 240),
      keyEvents: boundedFactText(chapter.keyEvents, 1_200),
      suspenseHook: boundedFactText(chapter.suspenseHook, 480),
    })),
    globalGuidance: input.globalGuidance,
    pacingGuidance: input.pacingGuidance,
  }
  const prompt = [
    promptLanguageText(input.writingLanguage, '上一次单章蓝图达到输出上限，其内容已丢弃。仅根据下列有界事实重建该章完整蓝图。', 'The previous single-chapter blueprint reached the output limit and was discarded. Rebuild the complete chapter blueprint from only the bounded facts below.'),
    promptLanguageText(input.writingLanguage, '【有界事实】', '[Bounded facts]'),
    JSON.stringify(facts),
    promptLanguageText(input.writingLanguage, '【输出合同】', '[Output contract]'),
    blueprintSemanticGenerationContract(input.writingLanguage),
    promptLanguageText(input.writingLanguage, `必须且只能返回 chapterNumber=${input.chapterNumber} 的一项。`, `Return exactly one item whose chapterNumber is ${input.chapterNumber}.`),
    promptLanguageText(input.writingLanguage, `严格执行字段和列表上限：${JSON.stringify(BLUEPRINT_SEMANTIC_CONTRACT_MANIFEST.outputLimits)}。`, `Enforce these field and list limits exactly: ${JSON.stringify(BLUEPRINT_SEMANTIC_CONTRACT_MANIFEST.outputLimits)}.`),
  ].join('\n')
  const systemRole = boundedFactText(input.systemRole, COMPACT_SYSTEM_ROLE_MAX_UTF8_BYTES)
    || promptLanguageText(input.writingLanguage, '你是一位经验丰富的网文架构师。', 'You are an experienced web-fiction architect.')
  const factSection = (sectionName: string, key: keyof typeof facts) => ({
    sectionName,
    messageIndex: 1,
    finalText: JSON.stringify({ [key]: facts[key] }).slice(1, -1),
  })
  return {
    purpose: `chapter-blueprint-directory:compact-single:chapter-${input.chapterNumber}`,
    output: 'structured-data',
    messages: [
      { role: 'system', content: systemRole },
      { role: 'user', content: prompt },
    ],
    promptBudget: {
      limitUtf8Bytes: COMPACT_BLUEPRINT_PROMPT_MAX_UTF8_BYTES,
      // 不设意图上限：输入上限由模型上下文推导（见 adaptive-prompt-budget）。
        adaptive: { unknownInputTokens: UNKNOWN_CONTEXT_INPUT_LIMIT },
      sections: [
        { sectionName: 'system-instructions', messageIndex: 0, finalText: systemRole },
        factSection('target-chapter', 'targetChapterNumber'),
        factSection('project-chapter-count', 'totalChapters'),
        factSection('genre', 'genre'),
        factSection('architecture', 'architectureExcerpt'),
        factSection('previous-blueprints', 'recentBlueprints'),
        factSection('global-guidance', 'globalGuidance'),
        factSection('step-guidance', 'pacingGuidance'),
      ],
    },
  }
}

function observeWorkflowCancellation(context: CommandExecuteParams['context']): {
  signal: AbortSignal
  dispose(): void
} {
  const controller = new AbortController()
  if (context.cancelled) controller.abort()
  const interval = setInterval(() => {
    if (context.cancelled) controller.abort()
  }, 25)
  return {
    signal: controller.signal,
    dispose: () => clearInterval(interval),
  }
}

export class GenerateDirectoryCommand extends BaseWorkflowCommand<ChapterBlueprint[]> {
  private readonly createRuntime: CreateDirectoryGenerationRuntime

  constructor(
    private params: DirectoryWorkflowParams,
    private projectSnapshot: DirectoryWorkflowProjectSnapshot,
    dependencies: GenerateDirectoryCommandDependencies = {},
  ) {
    super()
    this.createRuntime = dependencies.createRuntime ?? createGenerationRuntime
  }

  async execute({ context, callbacks }: CommandExecuteParams): Promise<ChapterBlueprint[]> {
    const projectSession = requireWorkflowProjectSession(context)
    const writingLanguage = workflowWritingLanguage(context)
    const architecture = context.data.architecture as string
    const existingBlueprints = (context.data.existingBlueprints || []) as ChapterBlueprint[]
    const { expectedProjectPath, novelConfig } = this.projectSnapshot
    const totalChapters = novelConfig.totalChapters
    const authoritativeNextChapter = await readAuthoritativeNextChapter(
      projectSession,
      writingLanguage,
    )
    const pendingCharacterSyncs = await listPendingDirectoryCharacterSyncs(
      expectedProjectPath,
      projectSession,
    )
    if (pendingCharacterSyncs.length > 0) {
      throw new DirectoryCharacterSyncPendingError(
        pendingCharacterSyncs.map(operation => operation.operationId),
      )
    }

    let confirmedPlanningMaterials = ''
    try {
      const materials = await ipc.invokeWithProjectSession(
        projectSession,
        'db:planning-material-list',
        'confirmed',
        expectedProjectPath,
      )
      confirmedPlanningMaterials = materials
        .filter(material => material.status === 'confirmed' && material.content.trim())
        .slice(0, 12)
        .map(material => `【已确认规划资料：${material.name}】\n${material.content.slice(0, 4_000)}`)
        .join('\n\n')
      context.data.planningMaterialCount = materials.length
    } catch { /* old projects without planning-material migration remain usable */ }

    let startChapter = 1
    let endChapter = totalChapters
    if (this.params.mode === 'append') {
      startChapter = this.params.startChapter || authoritativeNextChapter
      if (this.params.count && this.params.count > 0) {
        endChapter = Math.min(totalChapters, startChapter + this.params.count - 1)
      }
    } else if (this.params.count && this.params.count > 0) {
      endChapter = Math.min(this.params.count, totalChapters)
    }
    if (
      !Number.isInteger(startChapter)
      || !Number.isInteger(endChapter)
      || startChapter < 1
      || startChapter > totalChapters
      || endChapter < startChapter
    ) {
      throw new Error(`章节范围无效：第 ${startChapter}–${endChapter} 章`)
    }

    this.assertNotCancelled(context)
    callbacks.log(`生成第 ${startChapter}–${endChapter} 章蓝图...`)
    const chapterCount = endChapter - startChapter + 1
    const costPlan = planBlueprintGenerationCost(chapterCount)
    if (costPlan.exceedsHardLimit) {
      throw new DirectoryCostLimitError(chapterCount)
    }
    const chapterNumbers = Array.from(
      { length: chapterCount },
      (_, index) => startChapter + index,
    )
    const template = await resolvePromptTemplate('chapter_blueprint_chunk', projectSession, writingLanguage)
    if (!template) throw new Error('模板丢失')

    let activeRange = { startChapter, endChapter }
    const batchStartedAt = Date.now()
    let deadlineWarningLogged = false
    const droppedRelationshipCountByChapter = new Map<number, number>()
    const contract: StructuredBatchContract<number, ChapterBlueprint> = {
      // 恢复类开关统一来自具名常量：测试断言的是同一份，杜绝"测试通过而生产没开"。
      ...BLUEPRINT_BATCH_CONTRACT_FLAGS,
      buildTask: ({ items, validatedPrefix }) => {
        const batchStart = items[0]
        const batchEnd = items.at(-1)
        if (batchStart === undefined || batchEnd === undefined) {
          throw new Error('章节蓝图批次不能为空')
        }
        activeRange = { startChapter: batchStart, endChapter: batchEnd }
        callbacks.log(`  正在生成第 ${batchStart}–${batchEnd} 章...`)
        callbacks.setProgress(Math.round(
          ((batchStart - startChapter) / chapterNumbers.length) * 90,
        ))

        const previous = [...existingBlueprints, ...validatedPrefix]
        // 本批缺失清单：上一轮 stop 但批次不完整时，必须告诉模型"还缺哪几章"。
        // 事故现场就是每轮原样重发同样的提示（messageChars 只 +750）→ 仍 stop → 耗尽截止时间。
        const producedInBatch = new Set(validatedPrefix.map(entry => entry.chapterNumber))
        const missingChapters = items.filter(chapter => !producedInBatch.has(chapter))
        const elapsedMs = Date.now() - batchStartedAt
        if (!deadlineWarningLogged && elapsedMs >= costPlan.runtimeBudget.deadlineMs * 0.8) {
          deadlineWarningLogged = true
          callbacks.log(workflowUiText(
            context,
            `⚠ 本任务活动时间已超过会话窗口的 80%；已完成到第 ${Math.max(startChapter, batchStart - 1)} 章（范围 ${startChapter}–${endChapter}）。`,
            `⚠ This run has used over 80% of its session window; completed through chapter ${Math.max(startChapter, batchStart - 1)} (range ${startChapter}–${endChapter}).`,
          ))
        }
        const chapterList = previous.slice(-100)
          .map(chapter => promptLanguageText(
            writingLanguage,
            `第${chapter.chapterNumber}章 ${chapter.title}：${chapter.keyEvents}`,
            `Chapter ${chapter.chapterNumber} — ${chapter.title}: ${chapter.keyEvents}`,
          ))
          .join('\n')
        const prompt = new DirectoryPromptBuilder(template, writingLanguage)
          .withNovelArchitecture(architecture)
          .withChapterList(chapterList || promptLanguageText(writingLanguage, '（首批生成，尚无前置章节）', '(first batch; no preceding chapters)'))
          .withNumberOfChapters(totalChapters)
          .withN(batchStart)
          .withM(batchEnd)
          .withGlobalGuidance(novelConfig.globalGuidance || '')
          .withGenre(novelConfig.genre || '')
          .withPacingGuidance((context.data.pacingGuidance as string) || '')
          .build()
          + `\n\n${blueprintSemanticGenerationContract(writingLanguage)}`
          + (confirmedPlanningMaterials ? `\n\n【作者已确认规划资料】\n${confirmedPlanningMaterials}` : '')
          + (missingChapters.length > 0 && missingChapters.length < items.length
            ? `\n\n${promptLanguageText(
              writingLanguage,
              `【本轮缺失清单】上一轮响应提前结束（finishReason=stop），本批第 ${batchStart}–${batchEnd} 章仍缺少：第 ${missingChapters.join('、')} 章。必须在本次全部补齐，不要重述已完成的章节。`,
              `[Missing items] The previous response stopped early. Within batch ${batchStart}–${batchEnd} these chapters are still missing: ${missingChapters.join(', ')}. Produce all of them now; do not repeat completed chapters.`,
            )}`
            : '')

        return {
          purpose: 'chapter-blueprint-directory',
          output: 'structured-data',
          messages: [
            {
              role: 'system',
              content: template.systemRole || promptLanguageText(writingLanguage, '你是一位经验丰富的网文架构师。', 'You are an experienced web-fiction architect.'),
            },
            { role: 'user', content: prompt },
          ],
        }
      },
      buildCompactSingleTask: ({ item, validatedPrefix }) => buildCompactBlueprintTask({
        chapterNumber: item,
        architecture,
        previous: [...existingBlueprints, ...validatedPrefix],
        totalChapters,
        genre: novelConfig.genre || '',
        globalGuidance: novelConfig.globalGuidance || '',
        pacingGuidance: (context.data.pacingGuidance as string) || '',
        systemRole: template.systemRole || promptLanguageText(writingLanguage, '你是一位经验丰富的网文架构师。', 'You are an experienced web-fiction architect.'),
        writingLanguage,
      }),
      inputKey: chapterNumber => chapterNumber,
      outputKey: blueprint => blueprint.chapterNumber,
      decode: content => {
        const pruned = pruneDanglingBlueprintRelationships(stripThinkingTags(content))
        const decoded = parseTextBlueprintsStrict(
          pruned.content,
          activeRange.startChapter,
          activeRange.endChapter,
        )
        const prunedCountByChapter = new Map(
          pruned.droppedByChapter.map(({ chapterNumber, count }) => [chapterNumber, count]),
        )
        for (const blueprint of decoded) {
          droppedRelationshipCountByChapter.set(
            blueprint.chapterNumber,
            prunedCountByChapter.get(blueprint.chapterNumber) ?? 0,
          )
        }
        return decoded
      },
      validateItem: validateBlueprintSemanticItem,
      buildSemanticRepairPlan: input => buildMissingSuspenseHookRepairPlan({
        ...input,
        writingLanguage,
      }),
      syntaxRepairContract: ({ items }) => (
        `${blueprintSemanticGenerationContract(writingLanguage)}\n`
        + promptLanguageText(
          writingLanguage,
          `本次必须且只能完整返回以下 chapterNumber：${items.join('、')}。`,
          `Return complete items for exactly these chapterNumber values: ${items.join(', ')}.`,
        )
      ),
    }

    const cancellation = observeWorkflowCancellation(context)
    let runtime: GenerationRuntime | null = null
    try {
      const generationModelId = context.generationModelId?.trim() || undefined
      runtime = await this.createRuntime({
        budget: costPlan.runtimeBudget,
        ...(generationModelId ? { modelId: generationModelId } : {}),
      })
      const batchResult = await runtime.execute(async ({ session }) => {
        let promptBudgetPreflightReported = false
        const executor = createStructuredBatchExecutor({
          contract,
          session,
          writingLanguage,
          onAttempt: receipt => this.reportGenerationPromptBudget(
            callbacks,
            receipt,
            !promptBudgetPreflightReported,
          ),
          onPromptBudgetPreflight: report => {
            promptBudgetPreflightReported = true
            callbacks.setPromptBudgetReport?.(report)
            callbacks.log(formatPromptBudgetCompactionNotice(report, context.uiLocale))
          },
        })
        return executor.execute({
          items: chapterNumbers,
          limits: {
            maxBatchItems: MAX_BLUEPRINT_ITEMS_PER_BATCH,
            maxCompactSingleFallbacks: costPlan.maxCompactSingleFallbacks,
            maxSemanticRepairCalls: costPlan.maxSemanticRepairCalls,
          },
          signal: cancellation.signal,
        })
      })
      if (!batchResult.ok) {
        const generationSummary = directoryGenerationFailureSummary(batchResult.receipt.attempts)
        callbacks.log(`蓝图生成失败收据：${generationSummary}`)
        // 失败信息必须带进度：作者看到的不该只是一句"超过会话截止时间"。
        const producedCount = Math.max(0, Math.min(chapterCount, activeRange.startChapter - startChapter))
        const progress = promptLanguageText(
          writingLanguage,
          `已生成 ${producedCount}/${chapterCount} 章（范围第 ${startChapter}–${endChapter} 章），剩余 ${chapterCount - producedCount} 章`,
          `${producedCount}/${chapterCount} chapters produced (range ${startChapter}–${endChapter}); ${chapterCount - producedCount} remaining`,
        )
        if (batchResult.failure.diagnostic) {
          throw new DirectoryBlueprintContractError(batchResult.failure.diagnostic, `${progress}；${generationSummary}`)
        }
        throw new Error(`${batchResult.failure.message}；${progress}；${generationSummary}`)
      }

      const droppedRelationshipCount = [...droppedRelationshipCountByChapter.values()]
        .reduce((sum, count) => sum + count, 0)
      if (droppedRelationshipCount > 0) {
        callbacks.log(workflowUiText(
          context,
          `已忽略 ${droppedRelationshipCount} 条关系提示（端点不在对应章节角色清单中）`,
          `Ignored ${droppedRelationshipCount} relationship hints with endpoints absent from their chapter character lists.`,
        ))
      }

      this.assertNotCancelled(context)
      const existingByChapter = new Map(existingBlueprints.map(bp => [bp.chapterNumber, bp]))
      const generatedBlueprints = batchResult.items.map((item) => {
        const previous = existingByChapter.get(item.chapterNumber)
        if (!previous) return item
        const merged = withSettledBridge(item, previous)
        return {
          ...merged,
          userGuidance: item.userGuidance?.trim() ? item.userGuidance : (previous.userGuidance || ''),
          notes: item.notes?.trim() ? item.notes : (previous.notes || ''),
          notesUpdatedAt: item.notes?.trim() ? (item.notesUpdatedAt || '') : (previous.notesUpdatedAt || ''),
        }
      })
      const commitReceipt = await commitDirectoryBlueprintRange(
        generatedBlueprints,
        expectedProjectPath,
        {
          mode: this.params.mode === 'full' ? 'full' : 'replace-range',
          startChapter,
          endChapter,
        },
        `directory-${context.runId}-${startChapter}-${endChapter}`,
        context.projectSession,
      )
      const newBlueprints = [...commitReceipt.snapshot]
      context.data.blueprintCommitReceipt = commitReceipt
      callbacks.setResumeMetadata?.({
        directoryCharacterSyncOperationId: commitReceipt.characterSyncOperation.operationId,
      })

      if (context.cancelled) {
        throw new DirectoryPostCommitCancellationError(commitReceipt)
      }
      try {
        const syncReceipt = await retryDirectoryCharacterSync(
          commitReceipt.characterSyncOperation.operationId,
          expectedProjectPath,
          context.projectSession,
        )
        context.data.blueprintCharacterSyncReceipt = syncReceipt
      } catch {
        throw new DirectoryPostCommitSyncError(commitReceipt)
      }

      // 自动建档的空卡在这里补上资料。**失败不阻塞**：蓝图与空卡已经落库，
      // 补档失败只记一条日志，绝不能让整个工作流报错。
      try {
        // 补档需要**自己的生成窗口**：runtime.execute 是一次性的 —— 上一个窗口的回调一返回，
        // generation-runtime 就 close() 并释放租约，拿那个 session 发调用会在本地被立刻拒绝
        // （生产上表现为"6 毫秒失败"）。独立窗口也让它有自己的预算，不受前面长跑消耗的影响。
        const enrichmentRuntime = await this.createRuntime({
          budget: {
            maxAttempts: Math.floor(MAX_ENRICHMENT_TOTAL_CHARACTERS / MAX_ENRICHMENT_CHARACTERS) + 1,
            maxRequestedOutputTokens: 120_000,
            maxRequestedOutputTokensPerAttempt: 24_000,
            deadlineMs: 10 * 60_000,
            respectIntentOutputCaps: true,
          },
          ...(generationModelId ? { modelId: generationModelId } : {}),
        })
        let enrichment: Awaited<ReturnType<typeof enrichBlueprintCharacterProfiles>>
        try {
          enrichment = await enrichmentRuntime.execute(async ({ session }) => enrichBlueprintCharacterProfiles({
            expectedProjectPath,
            projectSession: context.projectSession,
            blueprints: newBlueprints,
            writingLanguage,
            generate: async ({ systemPrompt, prompt }) => {
              const outcome = await session.complete({
                purpose: 'blueprint-character-profiles',
                output: 'structured-data',
                messages: [
                  { role: 'system', content: systemPrompt },
                  { role: 'user', content: prompt },
                ],
              })
              return outcome.content ?? ''
            },
            log: message => callbacks.log(message),
            uiText: (zh, en) => workflowUiText(context, zh, en),
          }))
        } finally {
          await enrichmentRuntime.close().catch(() => {})
        }

        if (enrichment.error) {
          // 「永不阻塞」不等于「悄悄失败」：这条路径整批失败时必须能被一眼发现，
          // 否则用户只会以为它本来就不做这件事（生产上就这样连失败过 57 次）。
          callbacks.log(workflowUiText(
            context,
            `⚠ 新角色资料未填充：${enrichment.error}（不影响已生成的蓝图；再次生成时会自动重试，已建好的角色卡保持为空）`,
            `⚠ New character profiles were NOT filled in: ${enrichment.error} (blueprints are unaffected; a later run retries automatically, cards stay empty for now)`,
          ))
        } else if (enrichment.enriched.length > 0) {
          callbacks.log(workflowUiText(
            context,
            `已为 ${enrichment.enriched.length} 名自动建档角色补充档案：${enrichment.enriched.join('、')}`,
            `Filled in profiles for ${enrichment.enriched.length} auto-created characters: ${enrichment.enriched.join(', ')}`,
          ))
        }
        if (enrichment.deferredForLimit > 0) {
          callbacks.log(workflowUiText(
            context,
            `还有 ${enrichment.deferredForLimit} 名角色待补档（单轮上限 ${MAX_ENRICHMENT_TOTAL_CHARACTERS} 名），下次生成会继续补充`,
            `${enrichment.deferredForLimit} more characters remain (per-run cap ${MAX_ENRICHMENT_TOTAL_CHARACTERS}); a later run continues`,
          ))
        }
      } catch (error) {
        callbacks.log(workflowUiText(
          context,
          `⚠ 新角色资料未填充：${String(error)}（不影响已生成的蓝图；再次生成时会自动重试）`,
          `⚠ New character profiles were NOT filled in: ${String(error)} (blueprints are unaffected; a later run retries automatically)`,
        ))
      }

      context.data.newBlueprints = newBlueprints
      context.data.existingBlueprints = existingBlueprints
      callbacks.log(`共生成 ${newBlueprints.length} 章蓝图`)
      if (endChapter < totalChapters) {
        const nextStart = endChapter + 1
        const nextEnd = Math.min(totalChapters, nextStart + MAX_BLUEPRINT_CHAPTERS_PER_TASK - 1)
        callbacks.log(workflowUiText(
          context,
          `本次已生成第 ${startChapter}–${endChapter} 章；如需后续章节，请再生成第 ${nextStart}–${nextEnd} 章（单次最多 ${MAX_BLUEPRINT_CHAPTERS_PER_TASK} 章）。`,
          `Generated chapters ${startChapter}–${endChapter}. To continue, run chapters ${nextStart}–${nextEnd} next (up to ${MAX_BLUEPRINT_CHAPTERS_PER_TASK} per task).`,
        ))
      }
      return newBlueprints
    } finally {
      cancellation.dispose()
      await runtime?.close().catch(() => {})
    }
  }
}
