import type { ChapterHandoffRecord } from '../shared/chapter-handoff'
import type { FinalizedContinuityProjection } from '../shared/finalized-continuity'
import type { NarrativeThreadPlanRecord } from '../shared/narrative-thread'

export type ContinuityImpactKind = 'continuity-projection' | 'chapter-handoff' | 'narrative-thread'

export interface ContinuityImpactItem {
  kind: ContinuityImpactKind
  id: string
  label: string
  sourceChapter: number
  affectedChapters: number[]
}

export interface ContinuityImpactDraftSummary {
  id: number
  chapterNumber: number
  version: number
  status: string
  source?: string
  createdAt?: string
  updatedAt?: string
}

export interface ContinuityImpactInput {
  projections: readonly FinalizedContinuityProjection[]
  handoffs: readonly ChapterHandoffRecord[]
  threadPlans: readonly NarrativeThreadPlanRecord[]
  /**
   * Optional full draft list for the project. When supplied:
   * - panels only appear when real historical-edit evidence exists relative
   *   to downstream finalized chapters (fresh writes and untouched reads stay quiet);
   * - affectedChapters are restricted to actual downstream finalized chapters.
   */
  drafts?: readonly ContinuityImpactDraftSummary[]
  currentDraftId?: number
  currentDraftStatus?: string
  isDirty?: boolean
}

function parseDraftTimestamp(value?: string): number | null {
  if (!value || !value.trim()) return null
  const normalized = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`
  const parsed = Date.parse(normalized)
  return Number.isFinite(parsed) ? parsed : null
}

export function getDownstreamFinalizedDrafts(
  changedChapter: number,
  drafts: readonly ContinuityImpactDraftSummary[],
): ContinuityImpactDraftSummary[] {
  const latestByChapter = new Map<number, ContinuityImpactDraftSummary>()
  for (const draft of drafts) {
    if (draft.status !== 'finalized' || draft.chapterNumber <= changedChapter) continue
    const previous = latestByChapter.get(draft.chapterNumber)
    if (!previous || draft.version > previous.version || (draft.version === previous.version && draft.id > previous.id)) {
      latestByChapter.set(draft.chapterNumber, draft)
    }
  }
  return [...latestByChapter.values()].sort((left, right) => left.chapterNumber - right.chapterNumber)
}

/**
 * Determine whether opening `changedChapter` genuinely represents a historical
 * edit that could make downstream finalized projections stale.
 */
export function hasHistoricalEditEvidence(
  changedChapter: number,
  input: Pick<ContinuityImpactInput, 'drafts' | 'projections' | 'currentDraftId' | 'currentDraftStatus' | 'isDirty'>,
): boolean {
  const drafts = input.drafts
  if (!drafts) return true

  const downstreamFinalized = getDownstreamFinalizedDrafts(changedChapter, drafts)
  // 没有后续已定稿章节时，不可能存在需要重建的“历史改稿影响”。
  if (downstreamFinalized.length === 0) return false

  // 编辑器存在未保存修改：说明作者正在修改一个已有后续定稿的历史章节。
  if (input.isDirty) return true

  const currentDraft = input.currentDraftId !== undefined
    ? drafts.find(draft => draft.id === input.currentDraftId)
    : undefined
  const effectiveStatus = input.currentDraftStatus ?? currentDraft?.status

  // 未定稿的草稿/修稿/审稿版本：仅在它确实是“对历史章节的改动”时提示。
  if (effectiveStatus && effectiveStatus !== 'finalized' && effectiveStatus !== 'archived') {
    const hasFinalizedSameChapter = drafts.some(
      draft => draft.chapterNumber === changedChapter && draft.status === 'finalized',
    )
    if (hasFinalizedSameChapter || effectiveStatus === 'revised' || currentDraft?.source === 'rewrite') {
      return true
    }
    if (currentDraft) {
      const earliestDownstream = downstreamFinalized.reduce((earliest, item) =>
        item.id < earliest.id ? item : earliest,
      )
      if (currentDraft.id > earliestDownstream.id) return true
      const currentUpdated = parseDraftTimestamp(currentDraft.updatedAt)
      const earliestCreated = parseDraftTimestamp(earliestDownstream.createdAt)
      if (currentUpdated !== null && earliestCreated !== null && currentUpdated > earliestCreated) {
        return true
      }
    }
    return false
  }

  // 已定稿版本本身只读；仅当本章存在晚于后续定稿的新定稿版本，且尚未被重建追平时提示。
  if (effectiveStatus === 'finalized') {
    const finalizedSameChapter = drafts
      .filter(draft => draft.chapterNumber === changedChapter && draft.status === 'finalized')
      .sort((left, right) => right.version - left.version || right.id - left.id)[0]
    if (!finalizedSameChapter) return false
    const earliestDownstream = downstreamFinalized.reduce((earliest, item) =>
      item.id < earliest.id ? item : earliest,
    )
    if (finalizedSameChapter.id <= earliestDownstream.id) return false

    const sourceUpdated = parseDraftTimestamp(finalizedSameChapter.updatedAt)
    const downstreamProjections = (input.projections ?? []).filter(
      projection => projection.chapterNumber > changedChapter,
    )
    if (
      sourceUpdated !== null
      && downstreamProjections.length > 0
      && downstreamProjections.every(projection => {
        const projectedAt = parseDraftTimestamp(projection.updatedAt)
        return projectedAt !== null && projectedAt >= sourceUpdated
      })
    ) {
      return false
    }
    return true
  }

  // 未知当前草稿状态（兼容仅传入 drafts 的调用）：若存在任意晚于后续定稿的改动才提示。
  const latestSameChapter = drafts
    .filter(draft => draft.chapterNumber === changedChapter && draft.status !== 'archived')
    .sort((left, right) => right.version - left.version || right.id - left.id)[0]
  if (!latestSameChapter) return false
  const earliestDownstream = downstreamFinalized.reduce((earliest, item) =>
    item.id < earliest.id ? item : earliest,
  )
  return latestSameChapter.status !== 'finalized'
    || latestSameChapter.id > earliestDownstream.id
}

export function collectContinuityImpact(
  changedChapter: number,
  input: ContinuityImpactInput,
): ContinuityImpactItem[] {
  if (!Number.isSafeInteger(changedChapter) || changedChapter < 1) {
    throw new Error('改稿影响分析章节号无效')
  }
  if (!hasHistoricalEditEvidence(changedChapter, input)) {
    return []
  }
  const downstreamChapters = input.drafts
    ? new Set(getDownstreamFinalizedDrafts(changedChapter, input.drafts).map(draft => draft.chapterNumber))
    : null
  const currentDraft = input.currentDraftId !== undefined
    ? input.drafts?.find(draft => draft.id === input.currentDraftId)
    : undefined
  const effectiveStatus = input.currentDraftStatus ?? currentDraft?.status
  const impacts: ContinuityImpactItem[] = []
  for (const projection of input.projections) {
    if (projection.chapterNumber <= changedChapter) continue
    if (downstreamChapters && !downstreamChapters.has(projection.chapterNumber)) continue
    impacts.push({
      kind: 'continuity-projection',
      id: `projection:${projection.draftId}`,
      label: projection.chapterTitle || `第${projection.chapterNumber}章连续性事实`,
      sourceChapter: projection.chapterNumber,
      affectedChapters: [projection.chapterNumber],
    })
  }
  for (const handoff of input.handoffs) {
    if (handoff.chapterNumber !== changedChapter || handoff.status === 'stale') continue
    if (downstreamChapters && !downstreamChapters.has(handoff.chapterNumber + 1)) continue
    if (effectiveStatus === 'finalized' && input.currentDraftId !== undefined && handoff.draftId === input.currentDraftId) {
      continue
    }
    impacts.push({
      kind: 'chapter-handoff',
      id: handoff.handoffId,
      label: `第${handoff.chapterNumber}章章节交接`,
      sourceChapter: handoff.chapterNumber,
      affectedChapters: [handoff.chapterNumber + 1],
    })
  }
  for (const plan of input.threadPlans) {
    if (plan.targetEndChapter < changedChapter) continue
    const start = Math.max(changedChapter, plan.targetStartChapter)
    const rawAffected = Array.from(
      { length: plan.targetEndChapter - start + 1 },
      (_, index) => start + index,
    )
    const affectedChapters = downstreamChapters
      ? rawAffected.filter(chapter => chapter > changedChapter && downstreamChapters.has(chapter))
      : rawAffected
    if (affectedChapters.length === 0) continue
    impacts.push({
      kind: 'narrative-thread',
      id: `thread:${plan.id}`,
      label: plan.title,
      sourceChapter: plan.targetStartChapter,
      affectedChapters,
    })
  }
  return impacts
}
