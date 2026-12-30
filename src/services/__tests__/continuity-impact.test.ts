import { describe, expect, it } from 'vitest'

import { collectContinuityImpact, hasHistoricalEditEvidence } from '../continuity-impact'

describe('collectContinuityImpact', () => {
  it('returns later projections, next-chapter handoffs, and overlapping thread plans', () => {
    const impact = collectContinuityImpact(3, {
      projections: [
        { draftId: 1, chapterNumber: 2, chapterTitle: '旧章', chapterNotes: '事实', facts: [] },
        { draftId: 2, chapterNumber: 4, chapterTitle: '后章', chapterNotes: '后续', facts: [] },
      ],
      handoffs: [
        { handoffId: 'h-3', draftId: 3, chapterNumber: 3, sourceContentHash: 'a', sceneLocation: '地点', viewpoint: '人', presentCharacters: [], unfinishedActions: [], immediateGoal: '目标', emotionalState: '情绪', constraints: [], openQuestions: [], transition: 'continue-scene', evidence: [], status: 'confirmed', createdAt: '', updatedAt: '' },
        { handoffId: 'h-2', draftId: 2, chapterNumber: 2, sourceContentHash: 'b', sceneLocation: '地点', viewpoint: '人', presentCharacters: [], unfinishedActions: [], immediateGoal: '目标', emotionalState: '情绪', constraints: [], openQuestions: [], transition: 'continue-scene', evidence: [], status: 'confirmed', createdAt: '', updatedAt: '' },
      ],
      threadPlans: [{ id: 9, title: '红门谜团', type: 'mystery', targetStartChapter: 2, targetEndChapter: 8, authorIntent: '持续推进', createdAt: '', updatedAt: '' }],
    })

    expect(impact.map(item => item.kind)).toEqual([
      'continuity-projection',
      'chapter-handoff',
      'narrative-thread',
    ])
    expect(impact.find(item => item.kind === 'continuity-projection')?.affectedChapters).toEqual([4])
    expect(impact.find(item => item.kind === 'chapter-handoff')?.affectedChapters).toEqual([4])
    expect(impact.find(item => item.kind === 'narrative-thread')?.affectedChapters).toEqual([3, 4, 5, 6, 7, 8])
  })

  it('stays silent for a newly written draft with no downstream finalized chapters', () => {
    const impact = collectContinuityImpact(2, {
      projections: [],
      handoffs: [],
      threadPlans: [{ id: 1, title: '主线伏笔', type: 'main', targetStartChapter: 1, targetEndChapter: 50, authorIntent: '贯穿全书', createdAt: '', updatedAt: '' }],
      drafts: [
        { id: 1, chapterNumber: 1, version: 1, status: 'finalized', source: 'write', createdAt: '2026-12-23 10:00:00', updatedAt: '2026-12-23 10:05:00' },
        { id: 2, chapterNumber: 2, version: 1, status: 'draft', source: 'write', createdAt: '2026-12-23 10:10:00', updatedAt: '2026-12-23 10:10:00' },
      ],
      currentDraftId: 2,
      currentDraftStatus: 'draft',
      isDirty: false,
    })
    expect(impact).toEqual([])
  })

  it('stays silent for a freshly finalized chapter even when it has a confirmed handoff and spanning thread', () => {
    const impact = collectContinuityImpact(2, {
      projections: [{ draftId: 1, chapterNumber: 1, chapterTitle: '第一章', chapterNotes: '起', facts: [], updatedAt: '2026-12-23 10:05:00' }],
      handoffs: [{
        handoffId: 'h-2', draftId: 2, chapterNumber: 2, sourceContentHash: 'a'.repeat(64),
        sceneLocation: '驿站', viewpoint: '沈砚', presentCharacters: [], unfinishedActions: [],
        immediateGoal: '离开', emotionalState: '冷静', constraints: [], openQuestions: [],
        transition: 'continue-scene', evidence: ['驿站'], status: 'confirmed', createdAt: '', updatedAt: '',
      }],
      threadPlans: [{ id: 1, title: '主线伏笔', type: 'main', targetStartChapter: 1, targetEndChapter: 50, authorIntent: '贯穿全书', createdAt: '', updatedAt: '' }],
      drafts: [
        { id: 1, chapterNumber: 1, version: 1, status: 'finalized', source: 'write', createdAt: '2026-12-23 10:00:00', updatedAt: '2026-12-23 10:05:00' },
        { id: 2, chapterNumber: 2, version: 1, status: 'finalized', source: 'write', createdAt: '2026-12-23 10:10:00', updatedAt: '2026-12-23 10:15:00' },
      ],
      currentDraftId: 2,
      currentDraftStatus: 'finalized',
      isDirty: false,
    })
    expect(impact).toEqual([])
  })

  it('stays silent when re-reading an untouched earlier finalized chapter', () => {
    const drafts = [
      { id: 1, chapterNumber: 1, version: 1, status: 'finalized', source: 'write', createdAt: '2026-12-23 10:00:00', updatedAt: '2026-12-23 10:05:00' },
      { id: 2, chapterNumber: 2, version: 1, status: 'finalized', source: 'write', createdAt: '2026-12-23 10:10:00', updatedAt: '2026-12-23 10:15:00' },
      { id: 3, chapterNumber: 3, version: 1, status: 'finalized', source: 'write', createdAt: '2026-12-23 10:20:00', updatedAt: '2026-12-23 10:25:00' },
    ]
    expect(hasHistoricalEditEvidence(2, {
      drafts,
      projections: [{ draftId: 3, chapterNumber: 3, chapterTitle: '第三章', chapterNotes: '续', facts: [], updatedAt: '2026-12-23 10:25:00' }],
      currentDraftId: 2,
      currentDraftStatus: 'finalized',
      isDirty: false,
    })).toBe(false)
  })

  it('reports only existing downstream finalized chapters for a real rewrite draft and clears once rebuilt', () => {
    const baseDrafts = [
      { id: 2, chapterNumber: 2, version: 1, status: 'finalized', source: 'write', createdAt: '2026-12-23 10:10:00', updatedAt: '2026-12-23 10:15:00' },
      { id: 3, chapterNumber: 3, version: 1, status: 'finalized', source: 'write', createdAt: '2026-12-23 10:20:00', updatedAt: '2026-12-23 10:25:00' },
      { id: 4, chapterNumber: 2, version: 2, status: 'draft', source: 'rewrite', createdAt: '2026-12-23 10:30:00', updatedAt: '2026-12-23 10:30:00' },
    ]
    const threads = [{ id: 1, title: '主线伏笔', type: 'main', targetStartChapter: 1, targetEndChapter: 50, authorIntent: '贯穿全书', createdAt: '', updatedAt: '' }]
    const handoffs = [{
      handoffId: 'h-2', draftId: 2, chapterNumber: 2, sourceContentHash: 'a'.repeat(64),
      sceneLocation: '驿站', viewpoint: '沈砚', presentCharacters: [], unfinishedActions: [],
      immediateGoal: '离开', emotionalState: '冷静', constraints: [], openQuestions: [],
      transition: 'continue-scene' as const, evidence: ['驿站'], status: 'confirmed' as const, createdAt: '', updatedAt: '',
    }]

    const beforeFinalize = collectContinuityImpact(2, {
      projections: [{ draftId: 3, chapterNumber: 3, chapterTitle: '第三章', chapterNotes: '续', facts: [], updatedAt: '2026-12-23 10:25:00' }],
      handoffs,
      threadPlans: threads,
      drafts: baseDrafts,
      currentDraftId: 4,
      currentDraftStatus: 'draft',
      isDirty: false,
    })
    expect(beforeFinalize.map(item => item.kind)).toEqual(['continuity-projection', 'chapter-handoff', 'narrative-thread'])
    expect(beforeFinalize.find(item => item.kind === 'narrative-thread')?.affectedChapters).toEqual([3])

    const rebuiltDrafts = [
      { id: 2, chapterNumber: 2, version: 1, status: 'archived', source: 'write', createdAt: '2026-12-23 10:10:00', updatedAt: '2026-12-23 10:15:00' },
      { id: 3, chapterNumber: 3, version: 1, status: 'finalized', source: 'write', createdAt: '2026-12-23 10:20:00', updatedAt: '2026-12-23 10:25:00' },
      { id: 4, chapterNumber: 2, version: 2, status: 'finalized', source: 'rewrite', createdAt: '2026-12-23 10:30:00', updatedAt: '2026-12-23 10:32:00' },
    ]
    const afterRebuild = collectContinuityImpact(2, {
      projections: [{ draftId: 3, chapterNumber: 3, chapterTitle: '第三章', chapterNotes: '已重建', facts: [], updatedAt: '2026-12-23 10:40:00' }],
      handoffs,
      threadPlans: threads,
      drafts: rebuiltDrafts,
      currentDraftId: 4,
      currentDraftStatus: 'finalized',
      isDirty: false,
    })
    expect(afterRebuild).toEqual([])
  })
})
