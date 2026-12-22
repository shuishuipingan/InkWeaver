import { useEffect, useRef, useState } from 'react'
import { RotateCcw, ShieldAlert } from 'lucide-react'

import { exemptionChapterFromKey, type ConsistencyExemption, type ConsistencyFinding } from '../../shared/consistency-preflight'
import { useLocaleStore } from '../../stores/locale-store'
import { Button } from '../ui/Button'
import { Input } from '../ui/Input'

interface Props {
  findings: ConsistencyFinding[]
  exemptions: ConsistencyExemption[]
  disabled?: boolean
  onIgnoreOnce: () => void
  onFixAndRerun: () => void
  onSave: (stableFactKey: string, reason: string) => Promise<void>
  onRevoke: (stableFactKey: string) => Promise<void>
  /** 「开始创作」因未处理线索被拦下时自增；面板据此把自己滚进视野。 */
  scrollRequest?: number
}

export default function ConsistencyPreflightPanel({
  findings, exemptions, disabled, onIgnoreOnce, onFixAndRerun, onSave, onRevoke, scrollRequest,
}: Props) {
  const locale = useLocaleStore(state => state.locale)
  const text = useLocaleStore(state => state.text)
  const [reasons, setReasons] = useState<Record<string, string>>({})
  const activeExemptions = exemptions.filter(exemption => !exemption.revoked)
  const containerRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (!scrollRequest) return
    // 「开始创作」被这些线索挡下时，把面板带到视野里，让作者看得见为什么没开始。
    containerRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [scrollRequest])

  const handleSave = async (stableFactKey: string) => {
    const reason = (reasons[stableFactKey] ?? '').trim()
    if (!reason) return
    await onSave(stableFactKey, reason)
    setReasons(current => {
      if (!(stableFactKey in current)) return current
      const next = { ...current }
      delete next[stableFactKey]
      return next
    })
  }

  return (
    <section ref={containerRef} aria-label={text('一致性预检', 'Consistency preflight')} className="rounded-md border px-3 py-3 space-y-3" style={{ borderColor: 'var(--color-warning)' }}>
      {findings.length > 0 && <div className="flex items-start justify-between gap-2">
        <div className="flex items-start gap-2">
          <ShieldAlert size={16} className="mt-0.5 flex-shrink-0" style={{ color: 'var(--color-warning)' }} aria-hidden="true" />
          <div>
            <p className="text-sm font-medium">{text('发现可核对的一致性线索', 'Continuity findings to review')}</p>
            <p className="text-xs" style={{ color: 'var(--color-text-muted)' }}>{text('这些是证据提示，不会阻止创作，也不会自动改写内容。', 'These are evidence prompts. They never block writing or edit content automatically.')}</p>
          </div>
        </div>
        <span className="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium" style={{ backgroundColor: 'var(--color-hover)', color: 'var(--color-warning-text)' }}>
          {text(`${findings.length} 条待核对`, `${findings.length} to review`)}
        </span>
      </div>}
      {findings.map(finding => {
        const sourceLabel = finding.evidence
          ? text(`来源：第${finding.sourceChapter}章 · ${finding.evidence}`, `Source: Chapter ${finding.sourceChapter} · ${finding.evidence}`)
          : text(`来源：第${finding.sourceChapter}章`, `Source: Chapter ${finding.sourceChapter}`)
        return (
          <div key={finding.stableFactKey} className="rounded-md px-2 py-2 text-xs space-y-2" style={{ backgroundColor: 'var(--color-hover)' }}>
            <p className="font-medium" style={{ color: 'var(--color-warning-text)' }}>
              {finding.certainty === 'insufficient'
                ? text('[信息不足] 缺少当前状态证据', '[Insufficient evidence] Missing current-state evidence')
                : finding.certainty === 'suspected'
                  ? text('[疑似冲突] 需要作者判断', '[Suspected conflict] Requires author judgment')
                  : text('[确定冲突] 已定稿事实与蓝图不一致', '[Confirmed conflict] Finalized facts disagree with the blueprint')}
            </p>
            <p>{locale === 'en-US' ? finding.issue.enUS : finding.issue.zhCN}</p>
            <p style={{ color: 'var(--color-text-muted)' }}>{sourceLabel}</p>
            <p>{locale === 'en-US' ? finding.suggestion.enUS : finding.suggestion.zhCN}</p>
            <div className="flex gap-2">
              <Input
                aria-label={text('豁免原因', 'Exemption reason')}
                value={reasons[finding.stableFactKey] ?? ''}
                placeholder={text('说明为何属于刻意安排', 'Explain why this is intentional')}
                onChange={event => setReasons(current => ({ ...current, [finding.stableFactKey]: event.target.value }))}
              />
              <Button variant="outline" disabled={disabled || !(reasons[finding.stableFactKey] ?? '').trim()} onClick={() => void handleSave(finding.stableFactKey)}>
                {text('保存安排', 'Save arrangement')}
              </Button>
            </div>
          </div>
        )
      })}
      {activeExemptions.length > 0 && (
        <details>
          <summary className="cursor-pointer text-xs">{text(`已保存安排（${activeExemptions.length}）`, `Saved arrangements (${activeExemptions.length})`)}</summary>
          {activeExemptions.map(exemption => {
            const scopedChapter = exemptionChapterFromKey(exemption.stableFactKey)
            const scopeLabel = scopedChapter !== null
              ? text(`第${scopedChapter}章`, `Ch. ${scopedChapter}`)
              : text('全书通用', 'All chapters')
            return (
              <div key={exemption.stableFactKey} className="mt-2 flex items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px]" style={{ backgroundColor: 'var(--color-hover)', color: 'var(--color-text-muted)' }}>{scopeLabel}</span>
                  <span className="truncate">{exemption.reason}</span>
                </div>
                <Button variant="ghost" disabled={disabled} onClick={() => void onRevoke(exemption.stableFactKey)}>
                  <RotateCcw size={13} aria-hidden="true" />{text('撤销', 'Revoke')}
                </Button>
              </div>
            )
          })}
        </details>
      )}
      {findings.length > 0 && <p className="text-xs" style={{ color: 'var(--color-text-muted)' }}>
        {text('这些线索未处理时，「开始创作」不会继续：可逐条保存安排，或选择仅本次忽略并继续。', 'While these findings are unresolved, “Start writing” will not continue: save an arrangement for each, or ignore them once and continue.')}
      </p>}
      {findings.length > 0 && <div className="flex justify-end gap-2">
        <Button variant="outline" disabled={disabled} onClick={onFixAndRerun}>{text('修改后重检', 'Fix and rerun')}</Button>
        <Button variant="ai" disabled={disabled} onClick={onIgnoreOnce}>{text('仅本次忽略并继续', 'Ignore once and continue')}</Button>
      </div>}
    </section>
  )
}
