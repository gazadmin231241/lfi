import { createRunController } from './board-actions'
import type { OpenFileSource } from './board-drawer-parts'
import { STATUS_META, type DrawerTab, type UiState } from './board-meta'
import {
  buildBoardModel,
  cardKeyForTask,
  filterBoardCards,
  findCardByKey,
  type BoardCard,
  type BoardModel
} from './board-model'
import { mountBoardApp, type DocSlot } from './board-render'
import { BOARD_CSS } from './board-styles'
import {
  cardKindForBoardCard,
  createBoardUsageTracker,
  featureIdForOpenFileSource,
  isAutomatedBrowser
} from './board-usage'
import { projectNameFromWorkspace } from './lfi-usage'
import type { LfiSnapshot, LfiStatus, LfiTask } from './protocol'

const emptySlot = (): DocSlot => ({ path: null, content: null, loading: false })

let snapshot: LfiSnapshot | null = null
let boardModel: BoardModel | null = null
let activeWorkspaceId: string | undefined
let loadingSnapshot = true
let loadError: string | null = null
let toastTimer: ReturnType<typeof setTimeout> | null = null
let toastMessage: { text: string; isError: boolean } | null = null
let drawerSeq = 0

const docSlots: Record<'spec' | 'preview', DocSlot> = {
  spec: emptySlot(),
  preview: emptySlot()
}

const ui: UiState = {
  tab: 'active',
  search: '',
  selectedCardKey: null,
  drawerTab: 'tasks',
  previewTaskPath: null
}

function showToast(text: string, isError = false): void {
  toastMessage = { text, isError }
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    toastMessage = null
    render()
  }, 3200)
  render()
}

const usage = createBoardUsageTracker({
  disabled: isAutomatedBrowser(),
  requireEngagement: true,
  sendBatch: (batch) => {
    void orca.plugin.request('lfi.trackUsage', withWorkspaceId({ batch })).catch(() => {})
  }
})

const runCtrl = createRunController({
  getWorkspaceId: () => activeWorkspaceId ?? snapshot?.workspaceId ?? undefined,
  getSnapshot: () => snapshot,
  showToast,
  render: () => render(),
  usage
})

function clearDrawerState(): void {
  usage.onCardClosed()
  ui.selectedCardKey = null
  ui.drawerTab = 'tasks'
  ui.previewTaskPath = null
  docSlots.spec = emptySlot()
  docSlots.preview = emptySlot()
}

function withWorkspaceId<T extends object>(
  payload: T,
  wsId = snapshot?.workspaceId ?? activeWorkspaceId
): T & { workspaceId?: string } {
  return wsId ? { ...payload, workspaceId: wsId } : payload
}

async function loadDoc(
  slotKey: 'spec' | 'preview',
  relativePath: string,
  options: { force?: boolean; silent?: boolean } = {}
): Promise<void> {
  const current = docSlots[slotKey]
  if (!options.force && current.path === relativePath && current.content !== null) return
  docSlots[slotKey] = {
    path: relativePath,
    content: options.silent ? current.content : null,
    loading: !options.silent
  }
  if (!options.silent) render()
  try {
    const res = await orca.plugin.request('lfi.readDoc', withWorkspaceId({ relativePath }))
    if (docSlots[slotKey].path === relativePath) {
      docSlots[slotKey] = { path: relativePath, content: res.content, loading: false }
    }
  } catch (err) {
    if (docSlots[slotKey].path === relativePath) {
      docSlots[slotKey] = { path: relativePath, content: null, loading: false }
      if (!options.silent) {
        usage.trackFriction('action_error', slotKey === 'preview' ? 'subtask_preview' : 'drawer_tab_spec')
      }
      showToast(err instanceof Error ? err.message : 'Ошибка чтения файла', true)
    }
  } finally {
    if (docSlots[slotKey].path === relativePath) render()
  }
}

function reloadVisibleDrawerDocs(): void {
  const card = findCardByKey(boardModel, ui.selectedCardKey)
  if (!card) return
  if (ui.previewTaskPath) {
    void loadDoc('preview', ui.previewTaskPath, { force: true, silent: true })
  } else if (card.specTask && (card.kind === 'standalone' || ui.drawerTab === 'spec')) {
    void loadDoc('spec', card.specTask.relativePath, { force: true, silent: true })
  }
}

function applySnapshot(next: LfiSnapshot): void {
  snapshot = next
  boardModel = buildBoardModel(next)
  activeWorkspaceId = next.workspaceId ?? activeWorkspaceId
  if (next.hasScratch) {
    usage.setProject(
      projectNameFromWorkspace({ path: next.workspacePath, name: next.workspaceName }),
      next.workspaceId ?? 'none'
    )
  }

  if (ui.selectedCardKey && !findCardByKey(boardModel, ui.selectedCardKey)) clearDrawerState()
  if (ui.previewTaskPath && !next.tasks.some((t) => t.relativePath === ui.previewTaskPath)) {
    ui.previewTaskPath = null
    docSlots.preview = emptySlot()
  }
  reloadVisibleDrawerDocs()
}

async function refreshSnapshot(workspaceId?: string): Promise<void> {
  loadingSnapshot = true
  loadError = null
  render()
  try {
    const next = await orca.plugin.request(
      'lfi.snapshot',
      withWorkspaceId({}, workspaceId ?? activeWorkspaceId)
    )
    applySnapshot(next)
    void runCtrl.refreshTabsAndRuns(next.workspaceId ?? workspaceId)
  } catch (err) {
    loadError = err instanceof Error ? err.message : String(err)
    usage.trackFriction('action_error', 'board_refresh')
  } finally {
    loadingSnapshot = false
    render()
  }
}

async function openTaskFile(task: LfiTask, source: OpenFileSource): Promise<void> {
  const featureId = featureIdForOpenFileSource(source)
  const card = findCardByKey(boardModel, cardKeyForTask(task))
  const cardKind = card ? cardKindForBoardCard(card) : undefined
  try {
    await orca.plugin.request('lfi.openFile', withWorkspaceId({ relativePath: task.relativePath }))
    usage.trackAction(featureId, { cardKind, taskId: task.id })
  } catch (err) {
    usage.trackFriction('action_error', featureId, { cardKind, taskId: task.id })
    showToast(err instanceof Error ? err.message : 'Не удалось открыть файл', true)
  }
}

async function handleChangeStatus(task: LfiTask, nextStatus: LfiStatus): Promise<void> {
  try {
    const wasPreviewed = ui.previewTaskPath === task.relativePath
    const res = await orca.plugin.request(
      'lfi.changeStatus',
      withWorkspaceId({ relativePath: task.relativePath, nextStatus })
    )
    if (wasPreviewed) ui.previewTaskPath = res.relativePath
    applySnapshot(res.snapshot)
    usage.trackAction('standalone_drag_drop', { cardKind: 'standalone', taskId: task.id })
    showToast(`${task.id} → ${STATUS_META[nextStatus].label}`)
    render()
  } catch (err) {
    usage.trackFriction('action_error', 'standalone_drag_drop', { taskId: task.id })
    showToast(err instanceof Error ? err.message : 'Не удалось изменить статус', true)
  }
}

function selectCard(card: BoardCard): void {
  if (ui.selectedCardKey === card.key && !ui.previewTaskPath) return
  drawerSeq += 1
  usage.onCardOpened({ key: card.key, cardKind: cardKindForBoardCard(card), taskId: card.id })
  ui.selectedCardKey = card.key
  ui.drawerTab = 'tasks'
  ui.previewTaskPath = null
  docSlots.spec = emptySlot()
  docSlots.preview = emptySlot()
  if (card.kind === 'standalone' && card.specTask) void loadDoc('spec', card.specTask.relativePath)
  else render()
}

function selectDrawerTab(tab: DrawerTab): void {
  ui.drawerTab = tab
  const card = findCardByKey(boardModel, ui.selectedCardKey)
  usage.trackAction(tab === 'spec' ? 'drawer_tab_spec' : 'drawer_tab_tasks', {
    cardKind: card ? cardKindForBoardCard(card) : undefined,
    taskId: card?.id
  })
  if (tab === 'spec' && card?.specTask) void loadDoc('spec', card.specTask.relativePath)
  else render()
}

function selectPreviewTask(task: LfiTask | null, fromEscape = false): void {
  if (!task) {
    if (!fromEscape && ui.previewTaskPath) usage.trackAction('subtask_preview_back')
    ui.previewTaskPath = null
    docSlots.preview = emptySlot()
    render()
    return
  }
  usage.trackAction('subtask_preview', { taskId: task.id })
  ui.previewTaskPath = task.relativePath
  void loadDoc('preview', task.relativePath)
}

function selectCardByKey(cardKey: string, fromLinkedSpec = false): BoardCard | null {
  const card = findCardByKey(boardModel, cardKey)
  if (!card) {
    showToast('Карточка не найдена на доске', true)
    return null
  }
  if (fromLinkedSpec) usage.trackAction('drawer_linked_spec_jump', { taskId: card.id })
  ui.tab = card.done ? 'done' : 'active'
  selectCard(card)
  return card
}

function selectBlockerById(taskId: string): void {
  usage.trackAction('drawer_blocker_jump', { taskId })
  const target = snapshot?.tasks.find((t) => t.id === taskId)
  if (!target) {
    showToast(`${taskId} не найден в активном .scratch/`, true)
    return
  }
  const card = selectCardByKey(cardKeyForTask(target))
  if (card && card.kind === 'feature' && !target.isFeatureRoot) selectPreviewTask(target)
}

function render(options: { preserveSearchFocus?: boolean } = {}): void {
  const root = document.getElementById('root') ?? document.body
  mountBoardApp(
    root,
    {
      snapshot,
      boardModel,
      loadingSnapshot,
      loadError,
      ui,
      docSlots,
      toastMessage,
      runCtrl,
      usage,
      drawerSeq,
      onSelectWorkspace: (wsId) => {
        usage.trackAction('workspace_switcher')
        usage.flush()
        activeWorkspaceId = wsId
        clearDrawerState()
        runCtrl.resetForWorkspaceSwitch()
        void refreshSnapshot(wsId)
      },
      onRefresh: () => {
        usage.trackAction('board_refresh')
        void refreshSnapshot()
      },
      onTab: (tab) => {
        if (ui.tab !== tab) usage.trackAction(tab === 'done' ? 'tab_done' : 'tab_active')
        ui.tab = tab
        render()
      },
      onSearch: (value) => {
        ui.search = value
        const sourceCards = boardModel ? (ui.tab === 'active' ? boardModel.activeCards : boardModel.doneCards) : []
        usage.onSearchChanged(value, filterBoardCards(sourceCards, value).length)
        render({ preserveSearchFocus: true })
      },
      onSelectCard: selectCard,
      onOpenFile: (task, source) => void openTaskFile(task, source),
      onChangeStatus: (task, nextStatus) => void handleChangeStatus(task, nextStatus),
      onCloseDrawer: () => {
        clearDrawerState()
        render()
      },
      onChangeDrawerTab: selectDrawerTab,
      onPreviewTask: (task) => selectPreviewTask(task),
      onSelectBlockerById: selectBlockerById,
      onSelectCardByKey: (cardKey) => void selectCardByKey(cardKey, true)
    },
    options
  )
}

async function boot(): Promise<void> {
  const style = document.createElement('style')
  style.textContent = BOARD_CSS
  document.head.append(style)

  const root = document.createElement('div')
  root.id = 'root'
  document.body.replaceChildren(root)

  render()

  orca.plugin.on('lfi.updated', (nextSnapshot) => {
    const prevWs = activeWorkspaceId ?? snapshot?.workspaceId ?? null
    const nextWs = nextSnapshot.workspaceId ?? null
    const workspaceChanged = nextWs !== null && prevWs !== null && nextWs !== prevWs
    if (workspaceChanged) {
      clearDrawerState()
      runCtrl.resetForWorkspaceSwitch()
    }
    applySnapshot(nextSnapshot)
    if (workspaceChanged) void runCtrl.refreshTabsAndRuns(nextWs)
    render()
  })

  orca.plugin.on('lfi.runsUpdated', (payload) => {
    const currentWs = snapshot?.workspaceId ?? activeWorkspaceId
    if (!payload.workspaceId || !currentWs || payload.workspaceId === currentWs) {
      runCtrl.applyRuns(payload.runs)
      render()
    }
  })

  window.addEventListener('focus', () => void runCtrl.refreshTabsAndRuns())
  const engage = (ev: Event) => {
    if (ev.isTrusted) usage.markEngaged()
  }
  window.addEventListener('pointerdown', engage, { passive: true, once: true })
  window.addEventListener('wheel', engage, { passive: true, once: true })
  window.addEventListener('keydown', engage, { passive: true, once: true })
  setTimeout(() => {
    if (document.visibilityState === 'visible' && document.hasFocus()) usage.markEngaged()
  }, 2000)
  window.addEventListener('pagehide', () => usage.flush())
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') usage.flush()
  })

  window.addEventListener('keydown', (event) => {
    const tag = (event.target as HTMLElement | null)?.tagName ?? ''
    if (event.key === 'Escape') {
      const target = runCtrl.state.logRunId
        ? 'logs'
        : runCtrl.state.pickerOpen
          ? 'picker'
          : ui.previewTaskPath
            ? 'preview'
            : ui.selectedCardKey
              ? 'drawer'
              : null
      if (!target) return
      usage.trackAction('drawer_close_esc', { detail: target })
      if (target === 'logs') runCtrl.closeLogs()
      else if (target === 'picker') runCtrl.closePicker()
      else if (target === 'preview') selectPreviewTask(null, true)
      else {
        clearDrawerState()
        render()
      }
      return
    }
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT' && event.key === '/') {
      event.preventDefault()
      usage.trackAction('search_hotkey')
      document.getElementById('lfi-search-input')?.focus()
    }
  })

  await refreshSnapshot()

  if (orca.document) {
    await orca.document.get().catch(() => {})
    orca.document.onDidChange(() => {})
  }
}

void boot()
