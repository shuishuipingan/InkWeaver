import path from 'node:path'
import { BrowserWindow, ipcMain } from 'electron'
import { VELA_HOME } from '../utils/config-utils'
import {
  installWritingStatsLedger,
  readWritingStats,
  setWritingDailyGoal,
  WritingStatsLedger,
} from '../services/writing-stats-ledger'
import type { WritingStatsSnapshot } from '../../src/shared/writing-stats'

function publish(snapshot: WritingStatsSnapshot): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('writing-stats:updated', snapshot)
    }
  }
}

export function registerWritingStatsController(): void {
  const ledger = new WritingStatsLedger(path.join(VELA_HOME, 'writing-stats.json'), publish)
  installWritingStatsLedger(ledger)

  ipcMain.handle('writing-stats:get', () => readWritingStats())
  ipcMain.handle('writing-stats:set-goal', (_event, goal: number | null) => setWritingDailyGoal(goal))
}
