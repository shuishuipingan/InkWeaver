import { useState } from 'react'
import { Check, ChevronDown, ChevronUp, CircleAlert, MapPin, MessageCircle, Sparkles, X } from 'lucide-react'

import type { ChapterHandoffRecord } from '../../shared/chapter-handoff'
import { Button } from '../ui/Button'

interface ChapterHandoffPanelProps {
  records: readonly ChapterHandoffRecord[]
  loading?: boolean
  confirmingId?: string | null
  onConfirm: (handoffId: string) => Promise<void>
  text: (zhCNText: string, enUSText: string) => string
  /** Default false: confirmed handoffs collapse away so they never block prose. */
  showConfirmed?: boolean
}

function statusText(
  status: ChapterHandoffRecord['status'],
  text: ChapterHandoffPanelProps['text'],
): string {
  if (status === 'confirmed') return text('已确认', 'Confirmed')
  if (status === 'candidate') return text('待作者确认', 'Needs author confirmation')
  if (status === 'superseded') return text('已被新记录替代', 'Superseded')
  return text('来源已过期', 'Source is stale')
}

function transitionText(
  transition: ChapterHandoffRecord['transition'],
  text: ChapterHandoffPanelProps['text'],
): string {
  const labels: Record<ChapterHandoffRecord['transition'], [string, string]> = {
    'continue-scene': ['紧接现场', 'Continue the scene'],
    'time-jump': ['跨时段', 'Time jump'],
    'location-change': ['换地点', 'Location change'],
    'viewpoint-change': ['换视角', 'Viewpoint change'],
    flashback: ['倒叙', 'Flashback'],
    'parallel-event': ['并行事件', 'Parallel event'],
  }
  const label = labels[transition]
  return label ? text(...label) : transition
}

export default function ChapterHandoffPanel({
  records,
  loading = false,
  confirmingId = null,
  onConfirm,
  text,
  showConfirmed = false,
}: ChapterHandoffPanelProps) {
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(() => new Set())

  const record = records.find(candidate => candidate.status === 'candidate' && !dismissedIds.has(candidate.handoffId))
    ?? (showConfirmed
      ? records.find(candidate => candidate.status === 'confirmed' && !dismissedIds.has(candidate.handoffId))
      : undefined)
  if (loading || !record) return null

  const expanded = expandedId === record.handoffId
  const toggleExpanded = () => setExpandedId(current => (current === record.handoffId ? null : record.handoffId))
  const dismiss = () => {
    setExpandedId(current => (current === record.handoffId ? null : current))
    setDismissedIds(current => {
      const next = new Set(current)
      next.add(record.handoffId)
      return next
    })
  }
  const preview = [record.sceneLocation, transitionText(record.transition, text)].filter(Boolean).join(' · ')

  return (
    <section
      className="rounded-md border px-2.5 py-1.5 text-xs"
      style={{ borderColor: 'var(--color-border)', backgroundColor: 'var(--color-raised)' }}
      aria-label={text('章节交接记录', 'Chapter handoff')}
      data-chapter-handoff-panel="true"
      data-expanded={expanded ? 'true' : 'false'}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 font-medium" style={{ color: 'var(--color-text)' }}>
          <Sparkles size={13} className="shrink-0" aria-hidden="true" />
          <span className="shrink-0">{text('章节交接记录', 'Chapter handoff')}</span>
          <span className="shrink-0 rounded px-1.5 py-0.5 font-normal" style={{ color: 'var(--color-text-secondary)', backgroundColor: 'var(--color-hover)' }}>
            {statusText(record.status, text)}
          </span>
          {!expanded && preview && (
            <span className="min-w-0 truncate font-normal" style={{ color: 'var(--color-text-muted)' }} title={preview}>
              {preview}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            size="sm"
            variant="ghost"
            onClick={toggleExpanded}
            aria-expanded={expanded}
            title={expanded ? text('收起详情', 'Collapse details') : text('展开详情', 'Expand details')}
          >
            {expanded ? <ChevronUp size={12} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />}
            {expanded ? text('收起', 'Hide') : text('详情', 'Details')}
          </Button>
          {record.status === 'candidate' && (
            <Button size="sm" variant="outline" disabled={confirmingId === record.handoffId} onClick={() => onConfirm(record.handoffId)}>
              <Check size={12} aria-hidden="true" />
              {text('确认并用于下一章', 'Confirm for next chapter')}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            onClick={dismiss}
            aria-label={text('暂时隐藏章节交接记录', 'Dismiss chapter handoff')}
            title={text('暂时隐藏', 'Hide for now')}
          >
            <X size={12} aria-hidden="true" />
          </Button>
        </div>
      </div>

      {expanded && (
        <div className="mt-2 grid max-h-56 gap-1.5 overflow-y-auto pr-1" style={{ color: 'var(--color-text-secondary)' }}>
          <div className="flex gap-1.5">
            <MapPin size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span>{record.sceneLocation} · {record.viewpoint}</span>
          </div>
          <div className="text-[var(--color-text-muted)]"><strong>{text('来源指纹：', 'Source fingerprint:')}</strong>{record.sourceContentHash.slice(0, 12)}</div>
          {record.presentCharacters.length > 0 && <div><strong>{text('在场人物：', 'Present characters:')}</strong>{record.presentCharacters.join('、')}</div>}
          <div><strong>{text('即时目标：', 'Immediate goal:')}</strong>{record.immediateGoal}</div>
          <div><strong>{text('情绪：', 'Emotion:')}</strong>{record.emotionalState}</div>
          <div><strong>{text('承接方式：', 'Transition:')}</strong>{transitionText(record.transition, text)}</div>
          {record.constraints.length > 0 && <div><strong>{text('限制：', 'Constraints:')}</strong>{record.constraints.join('；')}</div>}
          {record.unfinishedActions.length > 0 && (
            <div><strong>{text('未完成动作：', 'Unfinished actions:')}</strong>{record.unfinishedActions.join('；')}</div>
          )}
          {record.openQuestions.length > 0 && (
            <div className="flex gap-1.5">
              <MessageCircle size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
              <span>{record.openQuestions.join('；')}</span>
            </div>
          )}
          {record.evidence.length > 0 && (
            <div className="flex gap-1.5 rounded border-l-2 pl-2" style={{ borderColor: 'var(--color-accent)' }}>
              <CircleAlert size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
              <span>{record.evidence[0]}</span>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
