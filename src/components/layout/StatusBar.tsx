import { useState, useEffect, useRef } from 'react'
import { Wifi, BookOpen, CheckCircle2, FolderOpen, PenLine } from 'lucide-react'
import { ipc } from '../../services/ipc-client'
import type { WritingStatsSnapshot } from '../../shared/writing-stats'
import { useProjectStore } from '../../stores/project-store'
import { useLLMStore } from '../../stores/llm-store'
import { useLayoutStore } from '../../stores/layout-store'
import { useWorkflowStore } from '../../stores/workflow-store'
import { APP_BRAND } from '../../shared/brand'
import { useLocaleStore } from '../../stores/locale-store'

/** 底部状态栏 — JetBrains 风格：22px、深灰底、多分段、hover 可点击感 */
export default function StatusBar() {
  const currentProject = useProjectStore((s) => s.currentProject)
  const models = useLLMStore(s => s.models)
  const defaultModelId = useLLMStore(s => s.defaultModelId)
  const openSettings = useLayoutStore(s => s.openSettings)
  const defaultModel = models.find(
    (m) => m.id === defaultModelId && m.purposes?.some((p) => p !== 'embedding')
  )
  const text = useLocaleStore(s => s.text)

  return (
    <div
      className="writer-statusbar no-select flex items-center justify-between"
      style={{
        height: 'var(--height-statusbar)',
        fontSize: "0.75rem",
        flexShrink: 0,
      }}
    >
      {/* 左侧 */}
      <div className="flex items-center h-full">
        <StatusBarSegment title={text(APP_BRAND.zhName, APP_BRAND.enName)}>
          <BookOpen size={11} />
          <span className="font-medium brand-gradient">{APP_BRAND.shortName}</span>
          <span className="opacity-80 brand-gradient">v{__APP_VERSION__}</span>
        </StatusBarSegment>

        {currentProject && (
          <>
            <StatusBarDivider />
            <StatusBarSegment title={currentProject.path}>
              <FolderOpen size={11} style={{ opacity: 0.7 }} />
              <span className="opacity-80 max-w-[180px] truncate">{currentProject.name}</span>
            </StatusBarSegment>
          </>
        )}

      </div>

      {/* 右侧：AI 胶囊 + 模型名 */}
      <div className="flex items-center h-full">
        {/* AI 任务胶囊指示器（右下角） */}
        <AITaskCapsule />
        <TodayWordsSegment />

        {defaultModel ? (
          <StatusBarSegment
            title={text(`当前模型：${defaultModel.name}`, `Current model: ${defaultModel.name}`)}
            onClick={openSettings}
          >
            <Wifi size={11} />
            <span className="opacity-80 max-w-[120px] truncate">{defaultModel.name}</span>
          </StatusBarSegment>
        ) : (
          <StatusBarSegment
            title={text('点击配置模型', 'Click to configure a model')}
            onClick={openSettings}
          >
            <span className="opacity-50">{text('未配置模型', 'No model configured')}</span>
          </StatusBarSegment>
        )}
      </div>
    </div>
  )
}


// ===== AI 任务胶囊指示器（Layer 1）=====

/**
 * StatusBar 中心区域的 AI 工作流胶囊
 * - 无任务时不渲染
 * - 有任务时显示步骤名 + 微型进度条 + 百分比
 * - 多任务时显示 "N个任务运行中"
 * - 完成后短暂显示完成态然后淡出
 */
function AITaskCapsule() {
  const text = useLocaleStore(s => s.text)
  // 使用 selector 精确订阅，避免 globalLogs 等高频字段导致被动重渲染
  const activeRuns = useWorkflowStore(s => s.activeRuns)
  const getActiveStepInfo = useWorkflowStore(s => s.getActiveStepInfo)
  // 使用 string 而非 object，避免引用变化导致不必要的 effect 重触发
  const [completedTitle, setCompletedTitle] = useState<string | null>(null)

  // 监听任务从有到无的转换，短暂显示完成态
  useEffect(() => {
    if (activeRuns.length === 0 && completedTitle) {
      const timer = setTimeout(() => setCompletedTitle(null), 1800)
      return () => clearTimeout(timer)
    }
  }, [activeRuns.length, completedTitle])

  // 监听任务完成事件：当活跃列表刚变为空时触发（只依赖 activeRuns.length）
  useEffect(() => {
    if (activeRuns.length > 0) return // 还有活跃任务，不做操作
    const { history } = useWorkflowStore.getState()
    if (history.length > 0) {
      const latest = history[0]
      if (latest.status === 'completed') {
        // 使用函数式更新，只有值实际不同时才触发重渲染
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setCompletedTitle(prev => {
          const newTitle = latest.title
          return prev === newTitle ? prev : newTitle
        })
      }
    }
  }, [activeRuns.length])

  const stepInfo = getActiveStepInfo()

  // 完成态渲染
  if (!stepInfo && completedTitle) {
    return (
      <div
        className="ai-task-capsule ai-task-capsule--complete"
        onClick={() => useLayoutStore.getState().openRightPanel('ai-output')}
      >
        <CheckCircle2 size={10} />
        <span className="truncate">
          {text(`${completedTitle.replace(/^[^\s]+\s/, '')} 完成`, `${completedTitle.replace(/^[^\s]+\s/, '')} complete`)}
        </span>
      </div>
    )
  }

  // 无任务
  if (!stepInfo) return null

  const { stepName, progress, total, completed } = stepInfo

  // 多任务模式
  if (activeRuns.length > 1) {
    return (
      <div
        className="ai-task-capsule"
        onClick={() => useLayoutStore.getState().openRightPanel('ai-output')}
        title={text('点击查看任务进度', 'View task progress')}
      >
        {/* 脉冲圆点 */}
        <span
          className="w-[5px] h-[5px] rounded-full animate-pulse flex-shrink-0"
          style={{ backgroundColor: 'var(--color-accent)' }}
        />
        <span>{text(`${activeRuns.length}个任务运行中...`, `${activeRuns.length} tasks running...`)}</span>
      </div>
    )
  }

  // 单任务模式：步骤名 + 微型进度条 + 百分比
  const effectiveProgress = Math.max(5, progress)
  return (
    <div
      className="ai-task-capsule"
      onClick={() => useLayoutStore.getState().openRightPanel('ai-output')}
      title={text('点击查看 AI 输出详情', 'View AI output')}
    >
      {/* 脉冲圆点 */}
      <span
        className="w-[5px] h-[5px] rounded-full animate-pulse flex-shrink-0"
        style={{ backgroundColor: 'var(--color-accent)' }}
      />
      {/* 步骤名（截断） */}
      <span className="truncate max-w-[120px]">{stepName}</span>
      {/* 微型进度条 */}
      <div
        style={{
          width: 40,
          height: 2,
          borderRadius: 1,
          backgroundColor: 'rgba(var(--color-accent-rgb), 0.2)',
          overflow: 'hidden',
          flexShrink: 0,
        }}
      >
        <div
          style={{
            height: '100%',
            width: `${effectiveProgress}%`,
            backgroundColor: 'var(--color-accent)',
            borderRadius: 1,
            transition: 'width 0.5s cubic-bezier(0.16, 1, 0.3, 1)',
          }}
        />
      </div>
      {/* 进度百分比 */}
      <span className="font-mono text-[0.62rem] flex-shrink-0 opacity-80">
        {completed}/{total}
      </span>
    </div>
  )
}


function TodayWordsSegment() {
  const text = useLocaleStore(s => s.text)
  const [snapshot, setSnapshot] = useState<WritingStatsSnapshot | null>(null)
  const [open, setOpen] = useState(false)
  const [goalInput, setGoalInput] = useState('')
  const wrapperRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    let active = true
    void ipc.invoke('writing-stats:get').then((data) => {
      if (!active || !data) return
      setSnapshot(data)
      setGoalInput(data.dailyGoal ? String(data.dailyGoal) : '')
    }).catch(() => {})
    const off = ipc.on('writing-stats:updated', (data) => {
      if (!active || !data) return
      setSnapshot(data)
    })
    return () => {
      active = false
      off()
    }
  }, [])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(event.target as Node)) {
        setOpen(false)
      }
    }
    window.addEventListener('mousedown', onPointerDown)
    return () => window.removeEventListener('mousedown', onPointerDown)
  }, [open])

  const todayRow = snapshot?.recent.find(row => row.day === snapshot.today) ?? { day: '', author: 0, ai: 0 }
  const todayTotal = todayRow.author + todayRow.ai
  const dailyGoal = snapshot?.dailyGoal ?? null
  const goalPct = dailyGoal && dailyGoal > 0 ? Math.min(100, Math.round((todayTotal / dailyGoal) * 100)) : null
  const maxDay = Math.max(dailyGoal ?? 0, ...((snapshot?.recent ?? []).map(row => row.author + row.ai)), 100)

  const handleSaveGoal = async () => {
    const trimmed = goalInput.trim()
    const nextGoal = trimmed ? Math.max(0, Math.trunc(Number(trimmed))) : null
    const updated = await ipc.invoke('writing-stats:set-goal', nextGoal && Number.isFinite(nextGoal) && nextGoal > 0 ? nextGoal : null)
    setSnapshot(updated)
    setGoalInput(updated.dailyGoal ? String(updated.dailyGoal) : '')
  }

  return (
    <div ref={wrapperRef} className="relative h-full">
      <StatusBarSegment
        title={text('今日字数与每日目标（点击展开近 14 天统计）', "Today's words and daily goal (click for 14-day stats)")}
        onClick={() => setOpen(v => !v)}
      >
        <PenLine size={11} />
        <span className="font-mono text-[0.7rem]">
          {dailyGoal
            ? text(`今日 ${todayTotal.toLocaleString()}/${dailyGoal.toLocaleString()}`, `Today ${todayTotal.toLocaleString()}/${dailyGoal.toLocaleString()}`)
            : text(`今日 ${todayTotal.toLocaleString()} 字`, `Today ${todayTotal.toLocaleString()}`)}
        </span>
      </StatusBarSegment>

      {open && snapshot && (
        <div
          className="absolute bottom-full right-0 mb-1.5 w-[290px] rounded-lg border p-3 shadow-lg space-y-3 z-50"
          style={{
            backgroundColor: 'var(--color-bg-elevated, var(--color-bg-panel))',
            borderColor: 'var(--color-border)',
            color: 'var(--color-text-primary)',
          }}
        >
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-xs font-medium">{text('今日写作统计（全部作品）', 'Today across all books')}</span>
            <span className="font-mono text-xs">{todayTotal.toLocaleString()}</span>
          </div>
          <div className="flex items-center gap-3 text-[11px]" style={{ color: 'var(--color-text-muted)' }}>
            <span>{text(`手写 ${todayRow.author.toLocaleString()}`, `Author ${todayRow.author.toLocaleString()}`)}</span>
            <span>{text(`AI ${todayRow.ai.toLocaleString()}`, `AI ${todayRow.ai.toLocaleString()}`)}</span>
            {goalPct !== null && <span className="ml-auto font-mono">{goalPct}%</span>}
          </div>
          {goalPct !== null && (
            <div className="h-1.5 w-full overflow-hidden rounded-full" style={{ backgroundColor: 'var(--color-hover)' }}>
              <div
                className="h-full rounded-full transition-all"
                style={{ width: `${goalPct}%`, backgroundColor: 'var(--color-accent)' }}
              />
            </div>
          )}

          {/* 近 14 天趋势柱状图 */}
          <div>
            <p className="mb-1.5 text-[11px]" style={{ color: 'var(--color-text-muted)' }}>{text('最近 14 天（深色=手写，浅色=AI）', 'Last 14 days (solid=Author, soft=AI)')}</p>
            <div className="flex h-[56px] items-end gap-1">
              {snapshot.recent.map(row => {
                const total = row.author + row.ai
                const totalH = total > 0 ? Math.max(4, Math.round((total / maxDay) * 52)) : 2
                const authorH = total > 0 ? Math.round((row.author / total) * totalH) : 0
                const aiH = Math.max(0, totalH - authorH)
                return (
                  <div
                    key={row.day}
                    className="flex flex-1 flex-col justify-end rounded-sm overflow-hidden"
                    title={`${row.day} · ${text('手写', 'Author')} ${row.author} / AI ${row.ai}`}
                    style={{ height: `${totalH}px`, backgroundColor: total > 0 ? 'transparent' : 'var(--color-hover)' }}
                  >
                    {aiH > 0 && <div style={{ height: `${aiH}px`, backgroundColor: 'var(--color-accent)', opacity: 0.45 }} />}
                    {authorH > 0 && <div style={{ height: `${authorH}px`, backgroundColor: 'var(--color-accent)' }} />}
                  </div>
                )
              })}
            </div>
          </div>

          <div className="flex items-center gap-2 pt-1">
            <input
              type="number"
              min={0}
              max={200000}
              step={100}
              value={goalInput}
              onChange={e => setGoalInput(e.target.value)}
              placeholder={text('每日目标字数', 'Daily goal')}
              aria-label={text('每日目标字数', 'Daily word goal')}
              className="w-full rounded border px-2 py-1 text-xs outline-none"
              style={{
                backgroundColor: 'var(--color-bg-input, var(--color-hover))',
                borderColor: 'var(--color-border)',
                color: 'var(--color-text-primary)',
              }}
            />
            <button
              type="button"
              onClick={() => void handleSaveGoal()}
              className="shrink-0 rounded border px-2.5 py-1 text-xs font-medium cursor-pointer"
              style={{
                borderColor: 'var(--color-accent)',
                color: 'var(--color-accent)',
              }}
            >
              {text('保存', 'Save')}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

/** 状态栏分段（可点击） */
function StatusBarSegment({
  children,
  title,
  onClick,
}: {
  children: React.ReactNode
  title?: string
  onClick?: () => void
}) {
  return (
    <div
      className="writer-statusbar-segment flex items-center gap-1 px-2 h-full cursor-default transition-colors"
      title={title}
      onClick={onClick}
      style={{ cursor: onClick ? 'pointer' : 'default' }}
    >
      {children}
    </div>
  )
}

/** 状态栏分隔符 */
function StatusBarDivider() {
  return (
    <span style={{ opacity: 0.25, fontSize: "0.75rem", userSelect: 'none' }}>|</span>
  )
}
