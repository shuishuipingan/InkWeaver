import fs from 'node:fs'
import { countDraftUnits } from '../../src/shared/draft-units'
import {
  addWords,
  emptyWritingStats,
  localDay,
  parseWritingStats,
  recentWritingDays,
  withDailyGoal,
  type WritingStatsFile,
  type WritingStatsSnapshot,
} from '../../src/shared/writing-stats'
import { writeJsonFile } from '../utils/config-utils'
import { safeConsole } from '../utils/safe-console'

export type WritingChange =
  | { kind: 'author-edit'; before: string; after: string }
  | { kind: 'ai-draft'; key: string; content: string }

type LedgerRead = { stats: WritingStatsFile; damaged: boolean }

export class WritingStatsLedger {
  constructor(
    private readonly filePath: string,
    private readonly onChange: (snapshot: WritingStatsSnapshot) => void = () => {},
  ) {}

  snapshot(now = new Date()): WritingStatsSnapshot {
    return recentWritingDays(this.read().stats, now)
  }

  setDailyGoal(goal: unknown, now = new Date()): WritingStatsSnapshot {
    const { stats, damaged } = this.read()
    const next = withDailyGoal(stats, goal)
    if (damaged) this.quarantineCorrupt()
    writeJsonFile(this.filePath, next)
    const snap = recentWritingDays(next, now)
    this.onChange(snap)
    return snap
  }

  record(change: WritingChange, now = new Date()): void {
    const { stats, damaged } = this.read()
    const day = localDay(now)
    const next = change.kind === 'ai-draft'
      ? addWords(stats, day, 'ai', countDraftUnits(change.content), change.key)
      : addWords(stats, day, 'author', countDraftUnits(change.after) - countDraftUnits(change.before))
    if (!next) return
    if (damaged) this.quarantineCorrupt()
    writeJsonFile(this.filePath, next)
    this.onChange(recentWritingDays(next, now))
  }

  private quarantineCorrupt(): void {
    try {
      fs.renameSync(this.filePath, `${this.filePath}.corrupt`)
    } catch {
      // ignore rename failure; overwrite cleanly
    }
  }

  private read(): LedgerRead {
    let text: string
    try {
      text = fs.readFileSync(this.filePath, 'utf-8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { stats: emptyWritingStats(), damaged: false }
      throw error
    }
    try {
      const parsed = parseWritingStats(JSON.parse(text))
      return parsed ? { stats: parsed, damaged: false } : { stats: emptyWritingStats(), damaged: true }
    } catch {
      return { stats: emptyWritingStats(), damaged: true }
    }
  }
}

let activeLedger: WritingStatsLedger | null = null

export function installWritingStatsLedger(ledger: WritingStatsLedger | null): void {
  activeLedger = ledger
}

export function readWritingStats(): WritingStatsSnapshot {
  return activeLedger ? activeLedger.snapshot() : recentWritingDays(emptyWritingStats(), new Date())
}

export function setWritingDailyGoal(goal: unknown): WritingStatsSnapshot {
  return activeLedger ? activeLedger.setDailyGoal(goal) : recentWritingDays(withDailyGoal(emptyWritingStats(), goal), new Date())
}

export function recordWriting(change: WritingChange): void {
  if (!activeLedger) return
  try {
    activeLedger.record(change)
  } catch (error) {
    safeConsole.warn('[Writing Stats] 写作统计记账失败，正文保存不受影响:', error)
  }
}
