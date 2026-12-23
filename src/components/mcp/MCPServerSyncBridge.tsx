/**
 * MCP Server 实时同步桥接组件（无 UI）
 *
 * 监听主进程推送的 mcp-server:data-changed / project-opened / ui-command 事件，
 * 让外部 Agent 通过 MCP 修改小说内容或发送导航指令时，桌面端界面即时刷新。
 */

import { useEffect } from 'react'
import { ipc } from '../../services/ipc-client'
import { useProjectStore } from '../../stores/project-store'
import { useDraftStore } from '../../stores/draft-store'
import { useCharacterStore } from '../../stores/character-store'
import { useEditorStore } from '../../stores/editor-store'
import { useLayoutStore, type SettingsSection } from '../../stores/layout-store'
import { useNotificationStore } from '../../stores/notification-store'
import { sameProjectPathKey } from '../../shared/project-session-context'
import type { MCPDataChangeEvent, MCPUICommand } from '../../../electron/mcp-server/types'

async function refreshActiveProject(event?: MCPDataChangeEvent): Promise<void> {
  const project = useProjectStore.getState().currentProject
  if (!project) return
  if (event?.projectPath && !sameProjectPathKey(project.path, event.projectPath)) return

  const scope = event?.scope
  try {
    if (!scope || scope === 'project' || scope === 'project-core') {
      await useProjectStore.getState().refreshFileTree()
    }
    if (!scope || scope === 'characters' || scope === 'project') {
      await useCharacterStore.getState().loadCharacters(project.path)
    }
    if (!scope || scope === 'drafts' || scope === 'reviews' || scope === 'revisions' || scope === 'project') {
      if (event?.chapterNumber) {
        await useDraftStore.getState().loadChapterDrafts(event.chapterNumber)
      } else {
        await useDraftStore.getState().loadAllDrafts()
      }
    }
    if (!scope || scope === 'files' || scope === 'blueprints' || scope === 'project') {
      await useProjectStore.getState().refreshFileTree()
    }
    // 若当前打开的草稿 Tab 被外部修改，实时回读最新正文
    if (scope === 'drafts' && event?.draftId) {
      const editor = useEditorStore.getState()
      const targetTab = editor.tabs.find((t) => t.draftId === event.draftId)
      if (targetTab) {
        const full = await ipc.invoke('db:draft-get-full', event.draftId, project.path)
        if (full && typeof full.content === 'string') {
          editor.syncTabContent(targetTab.id, full.content)
        }
      }
    }
  } catch {
    // 同步刷新失败不阻断桌面端交互
  }
}

async function handleUICommand(command: MCPUICommand): Promise<void> {
  const layout = useLayoutStore.getState()
  const project = useProjectStore.getState().currentProject

  switch (command.type) {
    case 'navigate-sidebar':
      layout.setSidebarView(command.view)
      if (!layout.sidebarOpen) layout.toggleSidebar()
      return
    case 'open-settings':
      layout.openSettings(
        command.section && command.section !== 'appearance'
          ? (command.section as SettingsSection)
          : 'mcp',
      )
      return
    case 'open-panel':
      if (command.panel === 'ai') layout.setAIPanelOpen(command.open ?? true)
      else if (command.panel === 'bottom') {
        if ((command.open ?? true) !== layout.bottomPanelOpen) layout.toggleBottomPanel()
      } else if (command.panel === 'export') {
        if (command.open === false) layout.closeExport(); else layout.openExport()
      } else if (command.panel === 'new-project') {
        if (command.open === false) layout.closeNewProject(); else layout.openNewProject()
      }
      return
    case 'notify':
      useNotificationStore.getState().show({
        type: command.level,
        message: command.message,
      })
      return
    case 'open-character':
      if (command.name) useCharacterStore.getState().setSelectedName(command.name)
      layout.setSidebarView('characters')
      if (!layout.sidebarOpen) layout.toggleSidebar()
      return
    case 'open-blueprint':
      layout.setSidebarView('project')
      if (!layout.sidebarOpen) layout.toggleSidebar()
      return
    case 'open-chapter': {
      if (!project) return
      const draftId = command.draftId
      const meta = draftId
        ? await ipc.invoke('db:draft-get-meta', draftId, project.path)
        : (await ipc.invoke('db:draft-get-finalized', command.chapterNumber, project.path)
          ?? await ipc.invoke('db:draft-get-latest', command.chapterNumber, project.path))
      if (!meta) return
      const full = await ipc.invoke('db:draft-get-full', meta.id, project.path)
      if (!full) return
      useEditorStore.getState().openFile({
        id: `draft-${full.id}`,
        name: full.chapterTitle || `第 ${full.chapterNumber} 章`,
        filePath: `draft://${full.id}`,
        type: 'chapter',
        draftId: full.id,
        chapterNumber: full.chapterNumber,
        content: full.content,
        dirty: false,
      })
      return
    }
    case 'refresh-all':
      await refreshActiveProject()
      return
  }
}

export default function MCPServerSyncBridge() {
  useEffect(() => {
    const offData = ipc.on('mcp-server:data-changed', (event: MCPDataChangeEvent) => {
      void refreshActiveProject(event)
    })
    const offProject = ipc.on('mcp-server:project-opened', (payload: { projectPath: string; projectName: string }) => {
      if (payload?.projectPath) {
        void useProjectStore.getState().openProject(payload.projectPath)
      }
    })
    const offUi = ipc.on('mcp-server:ui-command', (command: MCPUICommand) => {
      void handleUICommand(command)
    })
    return () => {
      offData()
      offProject()
      offUi()
    }
  }, [])

  return null
}
