/**
 * 设置面板 — 内置 MCP 服务器管理
 *
 * 展示实时运行状态、端口/令牌配置、一键启停、外部 Agent 接入配置片段
 * （Claude Desktop / Cursor / Streamable HTTP / curl）以及最近调用活动日志。
 */

import { useState, useEffect, useCallback } from 'react'
import {
  Plug, Play, Square, RotateCw, Copy, Check, Eye, EyeOff,
  KeyRound, Trash2, Activity, Terminal, Sparkles, BookOpen,
} from 'lucide-react'
import { ipc } from '../../services/ipc-client'
import { useLocaleStore } from '../../stores/locale-store'
import { Button } from '../ui/Button'
import { Input } from '../ui/Input'
import { Label } from '../ui/Label'
import { Switch } from '../ui/Switch'
import type {
  MCPActivityEntry,
  MCPClientConfigSnippets,
  MCPServerSettings as MCPServerSettingsData,
  MCPServerStatus,
} from '../../../electron/mcp-server/types'

type SnippetTab = 'claude' | 'cursor' | 'http' | 'curl'

export default function MCPServerSettings() {
  const text = useLocaleStore((s) => s.text)
  const [status, setStatus] = useState<MCPServerStatus | null>(null)
  const [settings, setSettings] = useState<MCPServerSettingsData | null>(null)
  const [snippets, setSnippets] = useState<MCPClientConfigSnippets | null>(null)
  const [activity, setActivity] = useState<MCPActivityEntry[]>([])
  const [portDraft, setPortDraft] = useState('38421')
  const [showToken, setShowToken] = useState(false)
  const [snippetTab, setSnippetTab] = useState<SnippetTab>('claude')
  const [promptLang, setPromptLang] = useState<'zh' | 'en'>('zh')
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const loadAll = useCallback(async () => {
    try {
      const [nextStatus, nextSettings, nextSnippets, nextActivity] = await Promise.all([
        ipc.invoke('mcp-server:get-status'),
        ipc.invoke('mcp-server:get-settings'),
        ipc.invoke('mcp-server:get-client-config'),
        ipc.invoke('mcp-server:get-activity'),
      ])
      setStatus(nextStatus)
      setSettings(nextSettings)
      setPortDraft(String(nextSettings.port))
      setSnippets(nextSnippets)
      setActivity(nextActivity)
    } catch (e) {
      setError(String(e))
    }
  }, [])

  useEffect(() => {
    void loadAll()
    const offStatus = ipc.on('mcp-server:status-changed', (next: MCPServerStatus) => {
      setStatus(next)
      void ipc.invoke('mcp-server:get-client-config').then(setSnippets).catch(() => undefined)
    })
    const offActivity = ipc.on('mcp-server:activity', (entry: MCPActivityEntry) => {
      setActivity((prev) => [entry, ...prev].slice(0, 100))
    })
    return () => {
      offStatus()
      offActivity()
    }
  }, [loadAll])

  const copyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedKey(key)
      window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800)
    } catch {
      // ignore clipboard errors
    }
  }

  const applyPatch = async (patch: Partial<MCPServerSettingsData>) => {
    setBusy(true)
    setError(null)
    try {
      const result = await ipc.invoke('mcp-server:update-settings', patch)
      if (!result.success) {
        setError(result.error ?? text('更新设置失败', 'Failed to update settings'))
      } else {
        if (result.settings) {
          setSettings(result.settings)
          setPortDraft(String(result.settings.port))
        }
        if (result.status) setStatus(result.status)
        setSnippets(await ipc.invoke('mcp-server:get-client-config'))
      }
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  const handleSavePort = async () => {
    const num = Number(portDraft)
    if (!Number.isInteger(num) || num < 1024 || num > 65535) {
      setError(text('端口必须是 1024 到 65535 之间的整数', 'Port must be an integer between 1024 and 65535'))
      return
    }
    await applyPatch({ port: num })
  }

  const handlePower = async (action: 'start' | 'stop' | 'restart') => {
    setBusy(true)
    setError(null)
    try {
      const next = await ipc.invoke(action === 'start' ? 'mcp-server:start' : action === 'stop' ? 'mcp-server:stop' : 'mcp-server:restart')
      setStatus(next)
      setSnippets(await ipc.invoke('mcp-server:get-client-config'))
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  const handleRegenerateToken = async () => {
    setBusy(true)
    setError(null)
    try {
      const res = await ipc.invoke('mcp-server:regenerate-token')
      setSettings(res.settings)
      setStatus(res.status)
      setSnippets(await ipc.invoke('mcp-server:get-client-config'))
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  const handleClearActivity = async () => {
    await ipc.invoke('mcp-server:clear-activity')
    setActivity([])
  }

  const isRunning = status?.state === 'running'
  const statusLabel = status?.state === 'running'
    ? text('运行中', 'Running')
    : status?.state === 'starting'
      ? text('启动中', 'Starting')
      : status?.state === 'error'
        ? text('启动失败', 'Error')
        : text('已停止', 'Stopped')
  const statusColor = status?.state === 'running'
    ? 'var(--color-success, #22c55e)'
    : status?.state === 'error'
      ? 'var(--color-danger, #ef4444)'
      : 'var(--color-text-muted)'

  const snippetText = (() => {
    if (!snippets) return ''
    if (snippetTab === 'claude') return JSON.stringify(snippets.claudeDesktop, null, 2)
    if (snippetTab === 'cursor') return JSON.stringify(snippets.cursor, null, 2)
    if (snippetTab === 'http') return JSON.stringify(snippets.streamableHttp, null, 2)
    return `${snippets.curlHealth}\n\n${snippets.curlListTools}`
  })()

  const maskedToken = settings?.authToken
    ? (showToken ? settings.authToken : `${settings.authToken.slice(0, 6)}${'•'.repeat(24)}${settings.authToken.slice(-4)}`)
    : ''
  const agentPromptText = snippets
    ? (promptLang === 'zh' ? snippets.agentPromptZh : snippets.agentPromptEn)
    : ''

  return (
    <div className="space-y-5">
      <div>
        <div className="flex items-center gap-2">
          <Plug size={16} style={{ color: 'var(--color-accent)' }} />
          <h3 className="text-base font-semibold" style={{ color: 'var(--color-text)' }}>
            {text('内置 MCP 服务器', 'Built-in MCP Server')}
          </h3>
        </div>
        <p className="text-xs mt-1" style={{ color: 'var(--color-text-muted)' }}>
          {text(
            '仅监听本机回环地址 127.0.0.1，让外部 Agent（Claude Desktop / Cursor / Codex / DSH）直接读写小说全部内容并操控桌面端。',
            'Binds exclusively to loopback 127.0.0.1 so external agents (Claude Desktop, Cursor, Codex, DSH) can read/edit novel content and control the desktop app.',
          )}
        </p>
      </div>

      {/* 运行状态卡片 */}
      <div
        className="rounded-lg p-4 space-y-3"
        style={{ backgroundColor: 'var(--color-sidebar)', border: '1px solid var(--color-border)' }}
      >
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2.5">
            <span className="inline-block w-2.5 h-2.5 rounded-full" style={{ backgroundColor: statusColor }} />
            <span className="text-sm font-medium" style={{ color: 'var(--color-text)' }}>{statusLabel}</span>
            {status && (
              <span className="text-xs" style={{ color: 'var(--color-text-muted)' }}>
                {text(
                  `${status.toolCount} 个工具 · ${status.resourceCount} 个资源 · ${status.activeSessions} 个活跃会话`,
                  `${status.toolCount} tools · ${status.resourceCount} resources · ${status.activeSessions} active sessions`,
                )}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {isRunning ? (
              <>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void handlePower('restart')}>
                  <RotateCw size={13} className="mr-1" />
                  {text('重启', 'Restart')}
                </Button>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void handlePower('stop')}>
                  <Square size={13} className="mr-1" />
                  {text('停止', 'Stop')}
                </Button>
              </>
            ) : (
              <Button size="sm" disabled={busy} onClick={() => void handlePower('start')}>
                <Play size={13} className="mr-1" />
                {text('启动', 'Start')}
              </Button>
            )}
          </div>
        </div>

        {status?.url && (
          <div className="text-xs font-mono flex items-center justify-between gap-2 px-2.5 py-1.5 rounded" style={{ backgroundColor: 'var(--color-editor-bg)', color: 'var(--color-text-secondary)' }}>
            <span className="truncate">{status.url}</span>
            <button
              type="button"
              className="flex items-center gap-1 text-[11px] hover:opacity-80 shrink-0"
              style={{ color: 'var(--color-accent)' }}
              onClick={() => void copyText('url', status.url!)}
            >
              {copiedKey === 'url' ? <Check size={12} /> : <Copy size={12} />}
              {copiedKey === 'url' ? text('已复制', 'Copied') : text('复制', 'Copy')}
            </button>
          </div>
        )}

        {(error || status?.error) && (
          <div className="text-xs px-2.5 py-1.5 rounded" style={{ color: 'var(--color-danger, #ef4444)', backgroundColor: 'rgba(239,68,68,0.1)' }}>
            {error || status?.error}
          </div>
        )}
      </div>

      {/* 快速接入引导（3 步） */}
      <div
        className="rounded-lg p-4 space-y-2.5"
        style={{ backgroundColor: 'var(--color-sidebar)', border: '1px solid var(--color-border)' }}
      >
        <div className="flex items-center gap-1.5">
          <BookOpen size={14} style={{ color: 'var(--color-accent)' }} />
          <span className="text-sm font-medium" style={{ color: 'var(--color-text)' }}>
            {text('快速接入引导', 'Quick Start Guide')}
          </span>
        </div>
        <ol className="text-xs space-y-1.5 list-decimal list-inside" style={{ color: 'var(--color-text-secondary)' }}>
          <li>
            {text(
              '保持织墨桌面端打开，并确认上方状态为「运行中」。',
              'Keep InkWeaver open and confirm the status above is "Running".',
            )}
          </li>
          <li>
            {text(
              '支持 HTTP MCP 的 Agent 直接填下方端点与令牌；支持 stdio 的 Agent（Claude Desktop / Codex / DSH）直接复制下方配置或桥接命令。',
              'HTTP MCP agents connect using the URL and token below; stdio agents (Claude Desktop, Codex, DSH) copy the config or bridge command below.',
            )}
          </li>
          <li>
            {text(
              '点击下方「一键复制提示词」直接发给其他 Agent，它就会自动学会如何读取、修改整本小说并操控界面。',
              'Click "Copy Prompt for Agent" below and paste it into any external agent so it knows how to read, edit, and control your novel.',
            )}
          </li>
        </ol>
      </div>

      {/* 复制给其他 Agent 的使用引导提示词 */}
      <div
        className="rounded-lg p-4 space-y-2.5"
        style={{ backgroundColor: 'var(--color-sidebar)', border: '1px solid var(--color-accent)' }}
      >
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5">
            <Sparkles size={14} style={{ color: 'var(--color-accent)' }} />
            <span className="text-sm font-medium" style={{ color: 'var(--color-text)' }}>
              {text('给其他 Agent 的使用提示词', 'Onboarding Prompt for External Agents')}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setPromptLang('zh')}
              className="px-2 py-0.5 rounded text-[11px]"
              style={{
                backgroundColor: promptLang === 'zh' ? 'var(--color-accent)' : 'var(--color-editor-bg)',
                color: promptLang === 'zh' ? '#fff' : 'var(--color-text-muted)',
              }}
            >
              中文
            </button>
            <button
              type="button"
              onClick={() => setPromptLang('en')}
              className="px-2 py-0.5 rounded text-[11px]"
              style={{
                backgroundColor: promptLang === 'en' ? 'var(--color-accent)' : 'var(--color-editor-bg)',
                color: promptLang === 'en' ? '#fff' : 'var(--color-text-muted)',
              }}
            >
              English
            </button>
            <Button
              size="sm"
              disabled={!agentPromptText}
              onClick={() => void copyText('agent-prompt', agentPromptText)}
            >
              {copiedKey === 'agent-prompt' ? <Check size={13} className="mr-1" /> : <Copy size={13} className="mr-1" />}
              {copiedKey === 'agent-prompt' ? text('已复制！', 'Copied!') : text('一键复制提示词', 'Copy Prompt')}
            </Button>
          </div>
        </div>
        <p className="text-[11px]" style={{ color: 'var(--color-text-muted)' }}>
          {text(
            '已自动填入当前实时端点、鉴权令牌、桥接命令与打开的小说项目，直接复制发送即可使用：',
            'Pre-filled with your live endpoint, token, bridge command, and open novel — paste directly to another agent:',
          )}
        </p>
        <pre
          className="text-[11px] font-mono p-3 rounded-md overflow-x-auto max-h-52 whitespace-pre-wrap break-words"
          style={{ backgroundColor: 'var(--color-editor-bg)', border: '1px solid var(--color-border)', color: 'var(--color-text-secondary)' }}
        >
          {agentPromptText}
        </pre>
      </div>

      {/* 核心配置 */}
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <Label className="text-sm">{text('随应用自动启动', 'Start automatically with app')}</Label>
            <p className="text-xs mt-0.5" style={{ color: 'var(--color-text-muted)' }}>
              {text('桌面端打开后立即就绪，方便外部 Agent 自动发现连接', 'Ready immediately on launch for external agent auto-discovery')}
            </p>
          </div>
          <Switch
            checked={settings?.enabled ?? false}
            disabled={busy || !settings}
            onCheckedChange={(checked) => void applyPatch({ enabled: checked })}
          />
        </div>

        <div className="flex items-center justify-between">
          <div>
            <Label className="text-sm">{text('要求 Bearer Token 鉴权', 'Require Bearer Token authentication')}</Label>
            <p className="text-xs mt-0.5" style={{ color: 'var(--color-text-muted)' }}>
              {text('强烈建议开启，防止本机其他网页或未授权进程读写作品', 'Strongly recommended to block unauthorized local processes')}
            </p>
          </div>
          <Switch
            checked={settings?.requireAuth ?? true}
            disabled={busy || !settings}
            onCheckedChange={(checked) => void applyPatch({ requireAuth: checked })}
          />
        </div>

        <div className="grid grid-cols-[1fr_auto] gap-2 items-end">
          <div className="space-y-1">
            <Label className="text-xs">{text('监听端口（127.0.0.1）', 'Listen port (127.0.0.1)')}</Label>
            <Input value={portDraft} onChange={(e) => setPortDraft(e.target.value)} placeholder="38421" />
          </div>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void handleSavePort()}>
            {text('保存并重启', 'Save & restart')}
          </Button>
        </div>

        <div className="space-y-1">
          <Label className="text-xs">{text('访问令牌（Bearer Token）', 'Access token (Bearer)')}</Label>
          <div className="flex items-center gap-2">
            <Input value={maskedToken} readOnly className="font-mono text-xs" />
            <Button size="sm" variant="outline" onClick={() => setShowToken((v) => !v)} title={showToken ? text('隐藏', 'Hide') : text('显示', 'Show')}>
              {showToken ? <EyeOff size={14} /> : <Eye size={14} />}
            </Button>
            <Button size="sm" variant="outline" onClick={() => settings && void copyText('token', settings.authToken)} title={text('复制令牌', 'Copy token')}>
              {copiedKey === 'token' ? <Check size={14} /> : <Copy size={14} />}
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void handleRegenerateToken()} title={text('重新生成令牌', 'Regenerate token')}>
              <KeyRound size={14} />
            </Button>
          </div>
        </div>
      </div>

      {/* 客户端接入配置 */}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5">
            <Terminal size={14} style={{ color: 'var(--color-accent)' }} />
            <span className="text-sm font-medium" style={{ color: 'var(--color-text)' }}>
              {text('外部 Agent 接入配置', 'External Agent Setup')}
            </span>
          </div>
          <div className="flex items-center gap-1">
            {([
              ['claude', 'Claude Desktop'],
              ['cursor', 'Cursor'],
              ['http', 'Streamable HTTP'],
              ['curl', 'curl'],
            ] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setSnippetTab(id)}
                className="px-2 py-1 rounded text-xs transition-colors"
                style={{
                  backgroundColor: snippetTab === id ? 'var(--color-accent)' : 'var(--color-sidebar)',
                  color: snippetTab === id ? '#fff' : 'var(--color-text-muted)',
                }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="relative">
          <pre
            className="text-[11px] font-mono p-3 rounded-lg overflow-x-auto max-h-44"
            style={{ backgroundColor: 'var(--color-sidebar)', border: '1px solid var(--color-border)', color: 'var(--color-text-secondary)' }}
          >
            {snippetText}
          </pre>
          <Button
            size="sm"
            variant="outline"
            className="absolute top-2 right-2 h-7 px-2 text-[11px]"
            onClick={() => void copyText('snippet', snippetText)}
          >
            {copiedKey === 'snippet' ? <Check size={12} className="mr-1" /> : <Copy size={12} className="mr-1" />}
            {copiedKey === 'snippet' ? text('已复制', 'Copied') : text('复制配置', 'Copy')}
          </Button>
        </div>
        {status?.discoveryFile && (
          <p className="text-[11px]" style={{ color: 'var(--color-text-muted)' }}>
            {text('自动发现文件：', 'Discovery file: ')}<span className="font-mono">{status.discoveryFile}</span>
          </p>
        )}
      </div>

      {/* 最近调用活动 */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-1.5">
            <Activity size={14} style={{ color: 'var(--color-accent)' }} />
            <span className="text-sm font-medium" style={{ color: 'var(--color-text)' }}>
              {text('最近 MCP 调用日志', 'Recent MCP Activity')}
            </span>
          </div>
          {activity.length > 0 && (
            <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => void handleClearActivity()}>
              <Trash2 size={12} className="mr-1" />
              {text('清空', 'Clear')}
            </Button>
          )}
        </div>
        <div
          className="rounded-lg max-h-40 overflow-y-auto divide-y"
          style={{ backgroundColor: 'var(--color-sidebar)', border: '1px solid var(--color-border)' }}
        >
          {activity.length === 0 ? (
            <p className="text-xs p-3" style={{ color: 'var(--color-text-muted)' }}>
              {text('暂无外部 Agent 调用记录。', 'No external agent calls yet.')}
            </p>
          ) : activity.slice(0, 20).map((entry) => (
            <div key={entry.id} className="px-3 py-1.5 flex items-center justify-between gap-2 text-[11px]">
              <span className="truncate font-mono" style={{ color: entry.ok ? 'var(--color-text-secondary)' : 'var(--color-danger, #ef4444)' }}>
                {entry.ok ? '✓' : '✗'} {entry.summary}
              </span>
              <span className="shrink-0" style={{ color: 'var(--color-text-muted)' }}>
                {entry.durationMs}ms
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
