export type LocalDay = string
export type DailyWordTally = { author: number; ai: number }
export type WritingSide = keyof DailyWordTally
export type WritingStatsFile = {
  version: 1
  dailyGoal: number | null
  days: Record<LocalDay, DailyWordTally>
  countedAiDrafts: string[]
}
export type WritingDayRow = { day: LocalDay } & DailyWordTally
export type WritingStatsSnapshot = { today: LocalDay; dailyGoal: number | null; recent: WritingDayRow[] }

export const WRITING_STATS_KEPT_DAYS = 400
export const WRITING_STATS_KEPT_AI_DRAFTS = 2000
export const WRITING_STATS_RECENT_DAYS = 14
export const WRITING_DAILY_GOAL_MAX = 200_000

const LOCAL_DAY = /^\d{4}-\d{2}-\d{2}$/

export function localDay(date: Date): LocalDay {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function normalizeDailyGoal(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '' || raw === 0) return null
  const num = Math.trunc(Number(raw))
  if (!Number.isSafeInteger(num) || num <= 0) return null
  return Math.min(WRITING_DAILY_GOAL_MAX, num)
}

export function emptyWritingStats(): WritingStatsFile {
  return { version: 1, dailyGoal: null, days: {}, countedAiDrafts: [] }
}

const isTally = (value: unknown): value is DailyWordTally => {
  if (value === null || typeof value !== 'object') return false
  const { author, ai } = value as Record<string, unknown>
  return Number.isSafeInteger(author) && Number.isSafeInteger(ai)
}

export function parseWritingStats(raw: unknown): WritingStatsFile | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const { version, dailyGoal, days, countedAiDrafts } = raw as Record<string, unknown>
  if (version !== 1 || days === null || typeof days !== 'object' || Array.isArray(days) || !Array.isArray(countedAiDrafts)) return null
  const kept = Object.entries(days).filter((entry): entry is [LocalDay, DailyWordTally] => LOCAL_DAY.test(entry[0]) && isTally(entry[1]))
  return {
    version: 1,
    dailyGoal: normalizeDailyGoal(dailyGoal),
    days: Object.fromEntries(kept.map(([day, tally]) => [day, { author: tally.author, ai: tally.ai }])),
    countedAiDrafts: countedAiDrafts.filter((key): key is string => typeof key === 'string'),
  }
}

export function addWords(
  stats: WritingStatsFile,
  day: LocalDay,
  side: WritingSide,
  units: number,
  aiDraftKey?: string,
): WritingStatsFile | null {
  if (aiDraftKey !== undefined && stats.countedAiDrafts.includes(aiDraftKey)) return null
  if (units === 0) return null
  const current = stats.days[day] ?? { author: 0, ai: 0 }
  const days = { ...stats.days, [day]: { ...current, [side]: current[side] + units } }
  const keptDays = Object.keys(days).sort().slice(-WRITING_STATS_KEPT_DAYS)
  return {
    version: 1,
    dailyGoal: stats.dailyGoal,
    days: Object.fromEntries(keptDays.map(key => [key, days[key]!])),
    countedAiDrafts: aiDraftKey === undefined
      ? stats.countedAiDrafts
      : [...stats.countedAiDrafts, aiDraftKey].slice(-WRITING_STATS_KEPT_AI_DRAFTS),
  }
}

export function withDailyGoal(stats: WritingStatsFile, goal: unknown): WritingStatsFile {
  return { ...stats, dailyGoal: normalizeDailyGoal(goal) }
}

export function recentWritingDays(stats: WritingStatsFile, now: Date): WritingStatsSnapshot {
  const recent = Array.from({ length: WRITING_STATS_RECENT_DAYS }, (_, index) => {
    const day = localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (WRITING_STATS_RECENT_DAYS - 1 - index)))
    const { author, ai } = stats.days[day] ?? { author: 0, ai: 0 }
    const net = Math.max(0, author + ai)
    const shownAuthor = Math.min(Math.max(0, author), net)
    return { day, author: shownAuthor, ai: net - shownAuthor }
  })
  return { today: localDay(now), dailyGoal: stats.dailyGoal, recent }
}
