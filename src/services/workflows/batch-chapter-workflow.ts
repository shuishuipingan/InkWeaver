import { workflowResourceKey, type WorkflowContext, type WorkflowDefinition, type WorkflowStep, type StepCallbacks } from '../../stores/workflow-store'
import { ipc } from '../ipc-client'
import { guardChapterWriting } from '../workflow-guards'
import type { ChapterInfo } from './chapter-workflow'
import type { ChapterBlueprint } from './directory-workflow'
import { GenerateDraftCommand } from './commands/generate-draft.command'
import { FinalizeChapterCommand } from './commands/finalize-chapter.command'
import type { Locale } from '../../i18n/types'
import type { ProjectSessionContext } from '../../shared/ipc-channels'
import { sameProjectPathKey } from '../../shared/project-session-context'
import type { FinalizationSnapshot } from '../finalization-snapshot'
import { FINALIZATION_SHARED_WRITE_RESOURCE_KINDS } from '../../shared/workflow-resource-claims'
import { requireWorkflowProjectSession } from './workflow-project-session'
import { normalizeChapterWordsTarget } from './chapter-creation-parameters'
import { canResumeWorkflowCheckpoint, type WorkflowRecoveryCheckpoint } from '../../shared/workflow-recovery'
import { sha256Hex } from '../../shared/sha256-hex'
import type { DraftFull } from '../../../electron/repositories/draft-repository'

/** 单次批量创作的安全上限，避免无边界调用模型。 */
export const MIN_BATCH_CHAPTERS = 1
export const MAX_BATCH_CHAPTERS = 10

export type BatchChapterCompletionMode = 'draft_review' | 'auto_finalize'

export interface BatchChapterWorkflowParams {
  projectPath: string
  /** 点击开始时冻结的完整项目 lease，禁止工厂借用当前项目。 */
  projectSession: ProjectSessionContext
  /** 从哪一章开始，通常是当前第一章未定稿的蓝图 */
  startChapterNumber: number
  /** 本次连续创作章节数（强制限制为 1–10） */
  chapterCount: number
  /** 任务面板中的章节名称跟随应用界面语言 */
  locale?: Locale
  /** 由批量创作入口选择并冻结；批量任务禁止回退到运行时默认模型。 */
  generationModelId: string
  /** 点击开始时从全局默认值初始化并由用户确认，本批次每章一致。 */
  chapterWordsTarget?: number
  /** 点击开始时冻结；草稿待审与自动定稿在同一批次内不得混用。 */
  completionMode: BatchChapterCompletionMode
}

export interface BatchChapterWorkflowDefinition extends WorkflowDefinition {
  /** 批量任务必须携带启动时冻结的非空生成模型。 */
  generationModelId: string
  /** 随定义冻结的每章目标可见单位。 */
  chapterWordsTarget: number
  /** 随定义冻结的批量完成模式，供启动收据与 UI 验证。 */
  completionMode: BatchChapterCompletionMode
}

/** Rebuild a batch definition only from its JSON-safe frozen recovery inputs. */
export function resumeBatchChapterWorkflowFromCheckpoint(
  checkpoint: WorkflowRecoveryCheckpoint,
  currentSession: ProjectSessionContext,
): BatchChapterWorkflowDefinition {
  if (checkpoint.type !== 'batch_generate') {
    throw new Error('该恢复收据不是批量章节工作流，不能由批量恢复入口处理')
  }
  if (!canResumeWorkflowCheckpoint(checkpoint, currentSession)) {
    throw new Error('恢复收据所属项目会话已变化，已拒绝继续批量创作')
  }
  const metadata = checkpoint.resumeMetadata
  const startChapterNumber = Number(metadata?.startChapterNumber)
  const chapterCount = Number(metadata?.chapterCount)
  const chapterWordsTarget = Number(metadata?.chapterWordsTarget)
  const generationModelId = typeof metadata?.generationModelId === 'string'
    ? metadata.generationModelId
    : ''
  const completionMode = metadata?.completionMode === 'auto_finalize' ? 'auto_finalize' : 'draft_review'
  if (
    !Number.isSafeInteger(startChapterNumber)
    || startChapterNumber < 1
    || !Number.isSafeInteger(chapterCount)
    || chapterCount < MIN_BATCH_CHAPTERS
    || chapterCount > MAX_BATCH_CHAPTERS
    || !Number.isSafeInteger(chapterWordsTarget)
    || chapterWordsTarget < 1
    || !generationModelId.trim()
  ) throw new Error('批量恢复收据缺少完整的冻结参数')

  return createBatchChapterWorkflow({
    projectPath: currentSession.projectPath,
    projectSession: currentSession,
    startChapterNumber,
    chapterCount,
    locale: checkpoint.uiLocale,
    generationModelId,
    chapterWordsTarget,
    completionMode,
  }, checkpoint)
}

/** 将 UI 或外部输入收敛到安全的 1–10 章范围。 */
export function normalizeBatchChapterCount(value: number | string | null | undefined): number {
  const parsed = Math.trunc(Number(value))
  if (!Number.isFinite(parsed)) return MIN_BATCH_CHAPTERS
  return Math.min(MAX_BATCH_CHAPTERS, Math.max(MIN_BATCH_CHAPTERS, parsed))
}

function normalizeGenerationModelId(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function normalizeCompletionMode(value: unknown): BatchChapterCompletionMode {
  return value === 'auto_finalize' ? 'auto_finalize' : 'draft_review'
}

function localeText(locale: Locale, zhCNText: string, enUSText: string): string {
  return locale === 'en-US' ? enUSText : zhCNText
}

function toChapterInfo(
  blueprint: ChapterBlueprint,
  projectPath: string,
  chapterWordsTarget: number,
): ChapterInfo {
  return {
    projectPath,
    chapterNumber: blueprint.chapterNumber,
    title: blueprint.title || `第${blueprint.chapterNumber}章`,
    role: blueprint.role || '发展',
    purpose: blueprint.purpose || '',
    characters: Array.isArray(blueprint.characters) ? blueprint.characters : [],
    keyEvents: blueprint.keyEvents || '',
    suspenseHook: blueprint.suspenseHook || '',
    ...(blueprint.startState?.trim() ? { startState: blueprint.startState } : {}),
    ...(blueprint.endState?.trim() ? { endState: blueprint.endState } : {}),
    ...(blueprint.mustAvoid?.trim() ? { mustAvoid: blueprint.mustAvoid } : {}),
    ...(blueprint.povCharacter?.trim() ? { povCharacter: blueprint.povCharacter } : {}),
    userGuidance: blueprint.userGuidance || '',
    wordsTarget: chapterWordsTarget,
  }
}

function throwIfCancelled(context: WorkflowContext, uiLocale: Locale) {
  if (context.cancelled) {
    throw new Error(localeText(uiLocale, '批量创作已取消', 'Batch writing was cancelled.'))
  }
}

/**
 * Bind the draft tab opened by GenerateDraftCommand to the same immutable
 * snapshot consumed by automatic finalization. Existing reconciliation then
 * marks an unchanged tab read-only and preserves any concurrent author edit as
 * a conflict instead of silently closing or overwriting it.
 */
async function captureBatchFinalizationSnapshot(
  draftPath: string,
  draftContent: string,
  chapterNumber: number,
  chapterTitle: string,
  projectPath: string,
  projectSession: ProjectSessionContext,
): Promise<FinalizationSnapshot | undefined> {
  const draftIdMatch = draftPath.match(/^vela:\/\/draft\/(\d+)$/)
  if (!draftIdMatch) return undefined
  const draftId = Number.parseInt(draftIdMatch[1], 10)

  try {
    const { useEditorStore } = await import('../../stores/editor-store')
    const tab = useEditorStore.getState().tabs.find(candidate => (
      candidate.filePath === draftPath
      && candidate.type === 'chapter'
      && sameProjectPathKey(candidate.projectKey, projectPath)
    ))
    if (!tab) return undefined

    const contentRevision = tab.contentRevision ?? 0
    useEditorStore.setState(state => ({
      tabs: state.tabs.map(candidate => candidate.id === tab.id
        ? {
          ...candidate,
          draftId,
          chapterNumber,
          draftStatus: 'draft',
          projectSessionLease: projectSession.leaseId,
          contentRevision,
        }
        : candidate),
    }))

    return Object.freeze({
      tabId: tab.id,
      projectPath,
      projectSession: Object.freeze({ ...projectSession }),
      draftId,
      chapterNumber,
      chapterTitle,
      content: draftContent,
      contentRevision,
    })
  } catch {
    // Editor binding is a renderer projection. Finalization can still use its
    // database-backed fallback when the tab was not opened or already closed.
    return undefined
  }
}

async function runOneBatchChapter(
  projectPath: string,
  batchStartChapterNumber: number,
  chapterNumber: number,
  chapterWordsTarget: number,
  completionMode: BatchChapterCompletionMode,
  uiLocale: Locale,
  step: WorkflowStep,
  context: WorkflowContext,
  callbacks: StepCallbacks,
  draftReviewContinuity: Map<number, { content: string; draftId?: number; version?: number }>,
  recovery?: WorkflowRecoveryCheckpoint,
): Promise<string> {
  const projectSession = requireWorkflowProjectSession(context)
  // 草稿待审模式不会把本批次前一章变成定稿事实；首章仍遵守外部连续性门禁，
  // 后续章只重复校验蓝图/角色等全局前置条件。
  const guardedChapterNumber = completionMode === 'draft_review' && chapterNumber > batchStartChapterNumber
    ? undefined
    : chapterNumber
  const guard = await guardChapterWriting(guardedChapterNumber, projectPath, projectSession)
  if (!guard.ok) {
    throw new Error(uiLocale === 'en-US'
      ? `Chapter ${chapterNumber} does not meet the writing prerequisites.`
      : guard.message || `第${chapterNumber}章不满足创作前置条件`)
  }

  const [blueprint, existingDraft] = await Promise.all([
    ipc.invokeWithProjectSession(projectSession, 'db:blueprint-get', chapterNumber, projectPath),
    ipc.invokeWithProjectSession(projectSession, 'db:draft-get-latest', chapterNumber, projectPath),
  ])
  if (!blueprint) {
    throw new Error(localeText(
      uiLocale,
      `未找到第${chapterNumber}章蓝图，批量创作已停止`,
      `No blueprint was found for Chapter ${chapterNumber}. Batch writing stopped.`,
    ))
  }
  const ownedDraftId = Number(recovery?.resumeMetadata?.[`draftId_${chapterNumber}`])
  const ownedContentHash = recovery?.resumeMetadata?.[`draftContentHash_${chapterNumber}`]
  const revisionKey = `finalizationContentRevision_${chapterNumber}`
  const replayRevision = recovery?.resumeMetadata?.[revisionKey]
  if (recovery && !existingDraft && Number.isSafeInteger(ownedDraftId) && ownedDraftId > 0) {
    throw new Error(localeText(uiLocale, '检查点中的草稿已不存在，批量恢复已停止。', 'The checkpoint draft is missing. Batch recovery stopped.'))
  }
  let recoveredDraft: DraftFull | undefined
  if (existingDraft && recovery && existingDraft.id === ownedDraftId && typeof ownedContentHash === 'string') {
    const full = await ipc.invokeWithProjectSession(projectSession, 'db:draft-get-full', ownedDraftId, projectPath)
    if (!full || full.chapterNumber !== chapterNumber || await sha256Hex(full.content) !== ownedContentHash) {
      throw new Error(localeText(uiLocale, '恢复草稿正文已变化，请先检查已有内容。', 'The recovery draft changed. Review its saved content before continuing.'))
    }
    recoveredDraft = full
    if (completionMode === 'auto_finalize' && (full.status === 'finalized' || replayRevision !== undefined)) {
      if (typeof replayRevision !== 'number' || !Number.isSafeInteger(replayRevision) || replayRevision < 0) {
        throw new Error(localeText(uiLocale, '恢复收据缺少有效的原定稿修订，请先检查已定稿内容。', 'The recovery checkpoint lacks a valid original finalization revision. Review the finalized content before continuing.'))
      }
    }
  }
  if (existingDraft && !recoveredDraft) {
    throw new Error(localeText(
      uiLocale,
      `第${chapterNumber}章已有草稿，批量创作不会覆盖既有内容`,
      `Chapter ${chapterNumber} already has a draft. Batch writing will not overwrite it.`,
    ))
  }

  const chapterInfo = toChapterInfo(blueprint as ChapterBlueprint, projectPath, chapterWordsTarget)
  if (recoveredDraft) {
    context.data.draftPath = `vela://draft/${recoveredDraft.id}`
    context.data.draft = recoveredDraft.content
    context.data.draftContent = recoveredDraft.content
    context.data.chapterNumber = chapterNumber
    context.data.chapterInfo = chapterInfo
    const chapterIndex = chapterNumber - batchStartChapterNumber
    const alreadyCompleted = recovery?.steps[chapterIndex]?.status === 'completed'
    if (completionMode === 'draft_review' || (alreadyCompleted && recoveredDraft.status === 'finalized')) {
      draftReviewContinuity.set(chapterNumber, { content: recoveredDraft.content, draftId: recoveredDraft.id, version: recoveredDraft.version })
      callbacks.setProgress(100)
      return localeText(uiLocale, `第${chapterNumber}章已保存，已从检查点继续。`, `Chapter ${chapterNumber} is already saved; continued from its checkpoint.`)
    }
  }
  callbacks.log(completionMode === 'draft_review'
    ? localeText(
      uiLocale,
      `开始第${chapterNumber}章：生成草稿待审。`,
      `Starting Chapter ${chapterNumber}: generate a review draft.`,
    )
    : localeText(
      uiLocale,
      `开始第${chapterNumber}章：生成草稿、自动定稿并完成后处理。`,
      `Starting Chapter ${chapterNumber}: generate, auto-finalize, and post-process.`,
    ))
  callbacks.setProgress(5)

  let previousDraftContent: string | undefined
  let previousDraftVersion: number | undefined
  if (completionMode === 'draft_review' && chapterNumber > batchStartChapterNumber) {
    // The database is authoritative. The in-memory map is only a test/offline
    // fallback for a just-saved candidate when a legacy host cannot read it.
    try {
      const previousMeta = await ipc.invokeWithProjectSession(
        projectSession,
        'db:draft-get-latest',
        chapterNumber - 1,
        projectPath,
      )
      if (previousMeta && previousMeta.status !== 'finalized') {
        const previousFull = await ipc.invokeWithProjectSession(
          projectSession,
          'db:draft-get-full',
          previousMeta.id,
          projectPath,
        )
        if (previousFull?.content) {
          previousDraftContent = previousFull.content
          previousDraftVersion = previousMeta.version
        }
      }
    } catch { /* fall back to the saved candidate ledger below */ }
    if (!previousDraftContent) {
      const saved = draftReviewContinuity.get(chapterNumber - 1)
      previousDraftContent = saved?.content
      previousDraftVersion = saved?.version
    }
  }
  const draftContent = recoveredDraft?.content ?? await new GenerateDraftCommand(chapterInfo, {
    ...(previousDraftContent ? { previousDraftContent, previousDraftVersion } : {}),
  }).execute({ step, context, callbacks })
  throwIfCancelled(context, uiLocale)

  if (completionMode === 'draft_review') {
    // This prompt-only context exists only inside this workflow definition. It
    // deliberately bypasses finalized/manuscript/fact projections.
    const draftIdMatch = String(context.data.draftPath ?? '').match(/^vela:\/\/draft\/(\d+)$/u)
    draftReviewContinuity.set(chapterNumber, {
      content: draftContent,
      ...(draftIdMatch ? { draftId: Number(draftIdMatch[1]) } : {}),
    })
    callbacks.setProgress(100)
    return localeText(
      uiLocale,
      `第${chapterNumber}章草稿已生成并保存，等待审稿。`,
      `Chapter ${chapterNumber} draft was generated and saved for review.`,
    )
  }

  callbacks.setProgress(55)

  const draftPath = String(context.data.draftPath || '')
  if (!draftPath) {
    throw new Error(localeText(
      uiLocale,
      `第${chapterNumber}章草稿已生成，但未取得草稿路径`,
      `Chapter ${chapterNumber} was generated, but its draft path is unavailable.`,
    ))
  }

  const capturedSnapshot = await captureBatchFinalizationSnapshot(
    draftPath,
    draftContent,
    chapterNumber,
    chapterInfo.title,
    projectPath,
    projectSession,
  ) ?? (recoveredDraft ? Object.freeze({
    tabId: `batch:${context.runId}:${recoveredDraft.id}`,
    projectPath,
    projectSession: Object.freeze({ ...projectSession }),
    draftId: recoveredDraft.id,
    chapterNumber,
    chapterTitle: chapterInfo.title,
    content: draftContent,
    contentRevision: typeof replayRevision === 'number' ? replayRevision : 0,
  }) : undefined)
  // A committed outbox accepts only its original revision. Keeping that
  // revision also lets reconciliation detect edits made in a reopened tab.
  const snapshot = capturedSnapshot && typeof replayRevision === 'number'
    ? Object.freeze({ ...capturedSnapshot, contentRevision: replayRevision })
    : capturedSnapshot
  throwIfCancelled(context, uiLocale)
  callbacks.setResumeMetadata?.({ [revisionKey]: snapshot?.contentRevision ?? 0 })

  await new FinalizeChapterCommand({
    draftPath,
    draftContent,
    chapterNumber,
    chapterInfo,
    stopOnPostProcessFailure: true,
    eventSource: 'batch',
    enableChapterHandoff: true,
    ...(snapshot ? { snapshot } : {}),
  }).execute({ step, context, callbacks })

  callbacks.setProgress(100)
  return localeText(
    uiLocale,
    `第${chapterNumber}章已定稿，后处理全部通过。`,
    `Chapter ${chapterNumber} was finalized and all post-processing passed.`,
  )
}

/**
 * 受控批量创作：每个步骤完整处理一章。
 *
 * 工作流层只会在章节边界推进；因此暂停/取消不会将一个正在进行的模型请求或后处理
 * 截断到不一致状态。后处理任一步骤最终失败会抛出错误，阻止后续章节启动。
 */
export function createBatchChapterWorkflow(params: BatchChapterWorkflowParams, recovery?: WorkflowRecoveryCheckpoint): BatchChapterWorkflowDefinition {
  if (!sameProjectPathKey(params.projectSession.projectPath, params.projectPath)) {
    throw new Error('批量创作项目会话与目标路径不匹配')
  }
  const projectPath = params.projectPath
  const startChapterNumber = Math.max(1, Math.trunc(Number(params.startChapterNumber) || 1))
  const chapterCount = normalizeBatchChapterCount(params.chapterCount)
  const uiLocale: Locale = params.locale === 'en-US' ? 'en-US' : 'zh-CN'
  const generationModelId = normalizeGenerationModelId(params.generationModelId)
  if (!generationModelId) {
    throw new Error(localeText(
      uiLocale,
      '批量创作必须冻结一项可用的生成模型。',
      'Batch writing requires a frozen generation model.',
    ))
  }
  const completionMode = normalizeCompletionMode(params.completionMode)
  const chapterWordsTarget = normalizeChapterWordsTarget(params.chapterWordsTarget)
  const endChapterNumber = startChapterNumber + chapterCount - 1
  const draftReviewContinuity = new Map<number, { content: string; draftId?: number; version?: number }>()
  const chapterResourceKeys = Array.from({ length: chapterCount }, (_, index) => (
    workflowResourceKey('chapter', startChapterNumber + index)
  ))

  return {
    type: 'batch_generate',
    ...(recovery ? { runId: recovery.runId } : {}),
    uiLocale,
    projectPath,
    projectSession: Object.freeze({ ...params.projectSession }),
    generationModelId,
    chapterWordsTarget,
    resourceKeys: completionMode === 'auto_finalize'
      ? [
          ...chapterResourceKeys,
          ...FINALIZATION_SHARED_WRITE_RESOURCE_KINDS.map(kind => workflowResourceKey(kind)),
        ]
      : chapterResourceKeys,
    readResourceKeys: [
      workflowResourceKey('novel-config'),
      workflowResourceKey('architecture'),
      workflowResourceKey('blueprints'),
    ],
    resumeMetadata: {
      ...recovery?.resumeMetadata,
      startChapterNumber,
      chapterCount,
      completionMode,
      generationModelId,
      chapterWordsTarget,
    },
    completionMode,
    title: completionMode === 'draft_review'
      ? localeText(
        uiLocale,
        `批量草稿待审 — 第${startChapterNumber}–${endChapterNumber}章`,
        `Batch review drafts — Chapters ${startChapterNumber}–${endChapterNumber}`,
      )
      : localeText(
        uiLocale,
        `批量自动定稿 — 第${startChapterNumber}–${endChapterNumber}章`,
        `Batch auto-finalize — Chapters ${startChapterNumber}–${endChapterNumber}`,
      ),
    steps: Array.from({ length: chapterCount }, (_, index) => {
      const chapterNumber = startChapterNumber + index
      return {
        name: completionMode === 'draft_review'
          ? localeText(
            uiLocale,
            `第${chapterNumber}章：生成草稿待审`,
            `Chapter ${chapterNumber}: generate review draft`,
          )
          : localeText(
            uiLocale,
            `第${chapterNumber}章：自动定稿与后处理`,
            `Chapter ${chapterNumber}: auto-finalize and post-process`,
          ),
        description: completionMode === 'draft_review'
          ? localeText(
            uiLocale,
            '按蓝图生成可编辑草稿并保留待审；不定稿或运行后处理。',
            'Generate an editable draft from the blueprint and keep it for review without finalizing or post-processing.',
          )
          : localeText(
            uiLocale,
            '按蓝图生成草稿并自动定稿；任一后处理失败立即停止。',
            'Generate from the blueprint, finalize automatically, and stop immediately if post-processing fails.',
          ),
        executor: (step, context, callbacks) => runOneBatchChapter(
          projectPath,
          startChapterNumber,
          chapterNumber,
          chapterWordsTarget,
          completionMode,
          uiLocale,
          step,
          context,
          callbacks,
          draftReviewContinuity,
          recovery,
        ),
      }
    }),
    onComplete: { mode: 'silent' },
  }
}
