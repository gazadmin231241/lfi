import { getActiveCodeRun, type RunController } from './board-actions'
import { renderActivityStrip, renderLogsModal } from './board-activity'
import type { OpenFileSource } from './board-drawer-parts'
import {
  captureScrollPositions,
  el,
  restoreScrollPositions,
  type DrawerTab,
  type UiState
} from './board-meta'
import { renderCardDrawer } from './board-modals'
import {
  EMPTY_STAGE_COUNTS,
  filterBoardCards,
  findCardByKey,
  type BoardCard,
  type BoardModel
} from './board-model'
import { renderLfiRunModal } from './board-run-modal'
import { renderHeader, renderToolbar } from './board-toolbar'
import { featureIdForLaunchKind, type BoardUsageTracker } from './board-usage'
import { recordRenderedExposures } from './board-usage-exposures'
import { renderActiveBoard, renderDoneList } from './board-views'
import { buildLfiRunPickerGroups } from './lfi-launch'
import type { LfiSnapshot, LfiStatus, LfiTask } from './protocol'

export type DocSlot = { path: string | null; content: string | null; loading: boolean }

export type BoardRenderInput = {
  snapshot: LfiSnapshot | null
  boardModel: BoardModel | null
  loadingSnapshot: boolean
  loadError: string | null
  ui: UiState
  docSlots: Record<'spec' | 'preview', DocSlot>
  toastMessage: { text: string; isError: boolean } | null
  runCtrl: RunController
  usage?: BoardUsageTracker
  drawerSeq: number
  onSelectWorkspace: (wsId: string) => void
  onRefresh: () => void
  onTab: (tab: 'active' | 'done') => void
  onSearch: (value: string) => void
  onSelectCard: (card: BoardCard) => void
  onOpenFile: (task: LfiTask, source: OpenFileSource) => void
  onChangeStatus: (task: LfiTask, nextStatus: LfiStatus) => void
  onCloseDrawer: () => void
  onChangeDrawerTab: (tab: DrawerTab) => void
  onPreviewTask: (task: LfiTask | null) => void
  onSelectBlockerById: (taskId: string) => void
  onSelectCardByKey: (cardKey: string) => void
}

function buildMainContent(input: BoardRenderInput): HTMLElement {
  const { snapshot, boardModel, loadingSnapshot, loadError, ui } = input
  if (loadingSnapshot && !snapshot) {
    return el('div', { className: 'empty-state', text: 'Сканируем .scratch/…' })
  }
  if (loadError) {
    return el('div', { className: 'empty-state' }, [
      el('div', { className: 'empty-title', text: 'Не удалось загрузить задачи' }),
      el('div', { text: loadError })
    ])
  }
  if (!snapshot || !snapshot.hasScratch || !boardModel) {
    return el('div', { className: 'empty-state' }, [
      el('div', { className: 'empty-title', text: 'Папка .scratch/ не найдена' }),
      el('div', { text: 'Откройте workspace с локальным трекером LFI.' })
    ])
  }

  const sourceCards = ui.tab === 'active' ? boardModel.activeCards : boardModel.doneCards
  const filtered = filterBoardCards(sourceCards, ui.search)
  if (filtered.length === 0) {
    const hint = ui.search.trim()
      ? 'По запросу ничего не найдено — очистите строку поиска.'
      : ui.tab === 'active'
        ? 'Все задачи выполнены.'
        : 'Пока нет завершённых задач.'
    return el('div', { className: 'empty-state' }, [
      el('div', { className: 'empty-title', text: 'Пусто' }),
      el('div', { text: hint })
    ])
  }

  const viewCb = {
    onSelectCard: input.onSelectCard,
    onOpenFile: input.onOpenFile,
    onChangeStatus: input.onChangeStatus
  }
  return ui.tab === 'active'
    ? renderActiveBoard(filtered, ui, viewCb)
    : renderDoneList(filtered, ui, viewCb)
}

/**
 * Builds the complete `.app` DOM tree for the board, including header, toolbar,
 * unified activity strip, main kanban/list pane, slide-over drawer, modals, and toast.
 */
export function buildBoardApp(input: BoardRenderInput): HTMLElement {
  const { snapshot, boardModel, ui, docSlots, toastMessage, runCtrl, usage } = input
  const counts = boardModel?.stageCounts ?? EMPTY_STAGE_COUNTS
  const runsState = runCtrl.state
  const activeCodeRun = getActiveCodeRun(runsState.runs)
  const codeRunBusyLabel = activeCodeRun?.label ?? null
  const pickerGroups = snapshot?.hasScratch ? buildLfiRunPickerGroups(snapshot) : []

  const app = el('div', { className: 'app' }, [
    renderHeader({
      snapshot,
      tabs: runsState.tabs,
      tabTarget: runsState.tabTarget,
      sharedTabId: runsState.sharedTabId,
      codeRunBusyLabel,
      hasRunnableTasks: pickerGroups.length > 0,
      onSelectWorkspace: input.onSelectWorkspace,
      onSelectTabTarget: (target) => void runCtrl.selectTabTarget(target),
      onOpenLfiRunPicker: () => runCtrl.openPicker(),
      onDisabledLfiRunClick: (reason) =>
        usage?.trackFriction('disabled_click', 'lfi_run_open', { detail: reason }),
      onRefresh: input.onRefresh
    }),
    renderToolbar({
      counts,
      ui,
      onTab: input.onTab,
      onSearch: input.onSearch
    }),
    renderActivityStrip(runsState.runs, {
      onOpenLogs: (runId) => runCtrl.openLogs(runId),
      onFocusRun: (runId) => void runCtrl.focusRun(runId),
      onStopRun: (runId) => void runCtrl.stopRun(runId),
      onDismissRun: (runId) => void runCtrl.dismissRun(runId)
    })
  ])

  const mainPane = el('main', { className: 'main-pane' }, [buildMainContent(input)])
  mainPane.dataset.scrollKey = `main:${ui.tab}`
  const body = el('div', { className: 'workspace-body' }, [mainPane])

  const selectedCard = findCardByKey(boardModel, ui.selectedCardKey)
  const previewTask =
    selectedCard && snapshot && ui.previewTaskPath
      ? snapshot.tasks.find((t) => t.relativePath === ui.previewTaskPath) ?? null
      : null
  if (selectedCard && snapshot) {
    body.append(
      renderCardDrawer({
        card: selectedCard,
        drawerTab: ui.drawerTab,
        specDoc: { content: docSlots.spec.content, loading: docSlots.spec.loading },
        previewTask,
        previewDoc: { content: docSlots.preview.content, loading: docSlots.preview.loading },
        codeRunBusyLabel,
        onClose: input.onCloseDrawer,
        onChangeTab: input.onChangeDrawerTab,
        onPreviewTask: input.onPreviewTask,
        onOpenFile: input.onOpenFile,
        onCopyPath: (relPath) => void runCtrl.copyPath(relPath),
        onLaunchAction: (action) => void runCtrl.launchAction(action),
        onDisabledLaunchClick: (action, reason) =>
          usage?.trackFriction('disabled_click', featureIdForLaunchKind(action.kind), {
            taskId: action.taskId,
            detail: reason
          }),
        onSelectBlockerById: input.onSelectBlockerById,
        onSelectCardByKey: input.onSelectCardByKey
      })
    )
  }

  app.append(body)

  if (runsState.pickerOpen) {
    const busyReason = codeRunBusyLabel
      ? `Сейчас уже выполняется «${codeRunBusyLabel}». Дождитесь завершения или остановите запуск.`
      : null
    app.append(
      renderLfiRunModal({
        groups: pickerGroups,
        selectedIds: runsState.pickerSelectedIds,
        expandedKeys: runsState.pickerExpandedKeys,
        busyReason,
        submitting: runsState.pickerSubmitting,
        onToggleGroup: (g) => runCtrl.togglePickerGroup(g),
        onToggleExpand: (key) => runCtrl.togglePickerExpand(key),
        onToggleTask: (id) => runCtrl.togglePickerTask(id),
        onLaunch: () => void runCtrl.submitPicker(),
        onDisabledLaunchClick: (reason) =>
          usage?.trackFriction('disabled_click', 'picker_submit', { detail: reason }),
        onClose: () => runCtrl.closePicker()
      })
    )
  }

  if (runsState.logRunId) {
    const logRun = runsState.runs.find((r) => r.runId === runsState.logRunId)
    if (logRun) {
      app.append(
        renderLogsModal({
          run: logRun,
          logs: runsState.logOutput,
          loading: runsState.logLoading,
          onRefresh: () => void runCtrl.refreshLogs(logRun.runId, { manual: true }),
          onFocus: () => void runCtrl.focusRun(logRun.runId),
          onStop: () => void runCtrl.stopRun(logRun.runId),
          onClose: () => runCtrl.closeLogs()
        })
      )
    }
  }

  if (usage) {
    recordRenderedExposures(usage, {
      snapshot,
      boardModel,
      selectedCard,
      previewTask,
      drawerSeq: input.drawerSeq,
      pickerOpen: runsState.pickerOpen,
      pickerSeq: runsState.pickerSeq,
      pickerHasGroups: pickerGroups.length > 0,
      pickerHasExpanded: runsState.pickerExpandedKeys.size > 0,
      runs: runsState.runs,
      logRunId: runsState.logRunId
    })
  }

  if (toastMessage) {
    app.append(
      el('div', {
        className: `toast${toastMessage.isError ? ' error' : ''}`,
        text: toastMessage.text
      })
    )
  }

  return app
}

/**
 * Replaces the root DOM with a freshly built board tree while preserving scroll offsets,
 * live log tail pinning, and search input focus/selection across re-renders.
 */
export function mountBoardApp(
  root: HTMLElement,
  input: BoardRenderInput,
  options: { preserveSearchFocus?: boolean } = {}
): void {
  const prevSearchEl = document.getElementById('lfi-search-input') as HTMLInputElement | null
  const selStart = prevSearchEl?.selectionStart ?? null
  const selEnd = prevSearchEl?.selectionEnd ?? null

  const prevLogsEl = document.getElementById('lfi-logs-pre')
  const stickLogsToBottom =
    prevLogsEl !== null &&
    prevLogsEl.scrollHeight - prevLogsEl.scrollTop - prevLogsEl.clientHeight < 48

  const scrollState = captureScrollPositions(root)
  root.replaceChildren(buildBoardApp(input))
  restoreScrollPositions(root, scrollState)

  const nextLogsEl = document.getElementById('lfi-logs-pre')
  if (nextLogsEl && (stickLogsToBottom || prevLogsEl === null)) {
    nextLogsEl.scrollTop = nextLogsEl.scrollHeight
  }

  if (options.preserveSearchFocus) {
    const nextSearch = document.getElementById('lfi-search-input') as HTMLInputElement | null
    if (nextSearch) {
      nextSearch.focus()
      if (selStart !== null && selEnd !== null) nextSearch.setSelectionRange(selStart, selEnd)
    }
  }
}
