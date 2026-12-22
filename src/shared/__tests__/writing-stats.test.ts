import { describe, expect, it } from 'vitest'
import {
  addWords,
  emptyWritingStats,
  localDay,
  normalizeDailyGoal,
  parseWritingStats,
  recentWritingDays,
  withDailyGoal,
} from '../writing-stats'

describe('writing-stats', () => {
  it('accumulates author edits and deduplicates AI drafts by key', () => {
    const base = emptyWritingStats()
    const s1 = addWords(base, '2026-12-22', 'author', 120)!
    const s2 = addWords(s1, '2026-12-22', 'author', -20)!
    const s3 = addWords(s2, '2026-12-22', 'ai', 500, 'proj#1')!
    expect(addWords(s3, '2026-12-22', 'ai', 500, 'proj#1')).toBeNull()
    const snap = recentWritingDays(s3, new Date(2026, 11, 22))
    expect(snap.today).toBe('2026-12-22')
    expect(snap.recent).toHaveLength(14)
    expect(snap.recent.at(-1)).toEqual({ day: '2026-12-22', author: 100, ai: 500 })
  })

  it('normalizes daily goals and survives round-trip serialization', () => {
    expect(normalizeDailyGoal(0)).toBeNull()
    expect(normalizeDailyGoal(-5)).toBeNull()
    expect(normalizeDailyGoal(3000)).toBe(3000)
    const saved = withDailyGoal(emptyWritingStats(), 4000)
    expect(parseWritingStats(JSON.parse(JSON.stringify(saved)))?.dailyGoal).toBe(4000)
    expect(localDay(new Date(2026, 0, 5))).toBe('2026-01-05')
  })
})
