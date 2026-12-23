import { copyTextReliable } from './board-meta'
import { featureIdForLaunchKind, type BoardUsageTracker } from './board-usage'
import {
  buildLfiRunPickerGroups,
  isActiveRunStatus,
  isCodeRunKind,
  type LaunchDescriptor,
  type LfiRunPickerGroup
} from './lfi-launch'
import type {
  AgentTabTarget,
  LfiSnapshot,
  OrcaTabOption,
  RunLogsOutput,
  TrackedRun
} from './protocol'

export type RunsUiState = {
  tabs: OrcaTabOption[]
  tabTarget: AgentTabTarget
  sharedTabId: string | null
  runs: TrackedRun[]
  pickerOpen: boolean
  pickerSeq: number
  pickerSelectedIds: Set<string>
  pickerExpandedKeys: Set<string>
  pickerSubmitting: boolean
  logRunId: string | null
  logOutput: RunLogsOutput | null
  logLoading: boolean
}

export function createInitialRunsUiState(): RunsUiState {
  return {
    tabs: [],
    tabTarget: { mode: 'shared' },
    sharedTabId: null,
    runs: [],
    pickerOpen: false,
    pickerSeq: 0,
    pickerSelectedIds: new Set(),
    pickerExpandedKeys: new Set(),
    pickerSubmitting: false,
    logRunId: null,
    logOutput: null,
    logLoading: false
  }
}

/**
 * Returns the currently active code-modifying run (`lfi-run` or `implement`) in the workspace,
 * used by the board to disable overlapping code launches while allowing parallel `wayfinder` runs.
 */
export function getActiveCodeRun(runs: readonly TrackedRun[]): TrackedRun | null {
  return runs.find((r) => isCodeRunKind(r.kind) && isActiveRunStatus(r.status)) ?? null
}

/**
 * Builds a concise run label for the activity strip: shows the spec ID and title when a single
 * spec is selected in full, otherwise lists up to three selected `LFI-N` IDs with a remainder count.
 */
export function buildLfiRunLabel(
  selectedIds: ReadonlySet<string>,
  groups: readonly LfiRunPickerGroup[]
): string {
  const touchedSpecs = groups.filter(
    (g) => !g.isStandalone && g.tasks.some((t) => selectedIds.has(t.id))
  )
  const fullSingleSpec =
    touchedSpecs.length === 1 &&
    touchedSpecs[0].tasks.every((t) => selectedIds.has(t.id)) &&
    selectedIds.size === touchedSpecs[0].tasks.length

  if (fullSingleSpec) {
    const spec = touchedSpecs[0]
    return spec.specId ? `${spec.specId} — ${spec.title}` : spec.title
  }
  const ids = Array.from(selectedIds)
  if (ids.length <= 3) return ids.join(', ')
  return `${ids.slice(0, 2).join(', ')} и ещё ${ids.length - 2}`
}

function launchToastText(action: LaunchDescriptor, notice?: string): string {
  if (notice) return notice
  if (action.kind === 'wayfinder' || action.kind === 'wayfinder-spec') {
    return `Wayfinder запущен для ${action.taskId}`
  }
  if (action.kind === 'browser-check') return `Проверка в браузере запущена для ${action.taskId}`
  return `Implement запущен для ${action.taskId}`
}

export type RunControllerDeps = {
  getWorkspaceId: () => string | undefined
  getSnapshot: () => LfiSnapshot | null
  showToast: (text: string, isError?: boolean) => void
  render: () => void
  usage?: BoardUsageTracker
}

export type RunController = ReturnType<typeof createRunController>

/**
 * Encapsulates board-side state and worker RPC calls for agent tabs, background runs,
 * the «Запустить LFI» accordion picker, clipboard copy, and live log polling.
 */
export function createRunController(deps: RunControllerDeps) {
  const state = createInitialRunsUiState()
  let logPollTimer: ReturnType<typeof setInterval> | null = null
  const launchingKeys = new Set<string>()

  function withWs<T extends object>(payload: T, wsId = deps.getWorkspaceId()): T & { workspaceId?: string } {
    return wsId ? { ...payload, workspaceId: wsId } : payload
  }

  function stopLogPolling(): void {
    if (logPollTimer) {
      clearInterval(logPollTimer)
      logPollTimer = null
    }
  }

  function applyRuns(runs: TrackedRun[]): void {
    state.runs = runs
    if (state.logRunId && !runs.some((r) => r.runId === state.logRunId)) closeLogs()
  }

  async function refreshTabsAndRuns(wsId?: string): Promise<void> {
    const targetWs = wsId ?? deps.getWorkspaceId()
    const [tabsRes, runsRes] = await Promise.all([
      orca.plugin.request('lfi.listTabs', withWs({}, targetWs)).catch(() => null),
      orca.plugin.request('lfi.listRuns', withWs({}, targetWs)).catch(() => null)
    ])
    if (targetWs && deps.getWorkspaceId() && deps.getWorkspaceId() !== targetWs) return
    if (tabsRes) {
      state.tabs = tabsRes.tabs
      state.tabTarget = tabsRes.target
      state.sharedTabId = tabsRes.sharedTabId
    }
    if (runsRes) applyRuns(runsRes.runs)
    deps.render()
  }

  async function selectTabTarget(target: AgentTabTarget): Promise<void> {
    state.tabTarget = target
    deps.render()
    try {
      state.tabTarget = (await orca.plugin.request('lfi.setTabTarget', withWs({ target }))).target
      deps.usage?.trackAction('agent_tab_selector', { detail: target.mode })
    } catch (err) {
      deps.usage?.trackFriction('action_error', 'agent_tab_selector')
      deps.showToast(err instanceof Error ? err.message : 'Не удалось сохранить вкладку', true)
    }
    deps.render()
  }

  async function copyPath(relativePath: string): Promise<void> {
    const ok = await copyTextReliable(relativePath)
    deps.usage?.trackAction('drawer_copy_path', { outcome: ok ? 'ok' : 'error' })
    if (!ok) deps.usage?.trackFriction('action_error', 'drawer_copy_path')
    deps.showToast(ok ? 'Путь скопирован' : 'Не удалось скопировать путь', !ok)
  }

  async function launchAction(action: LaunchDescriptor): Promise<void> {
    const key = `${action.kind}:${action.taskPath}`
    if (launchingKeys.has(key)) return
    launchingKeys.add(key)
    const featureId = featureIdForLaunchKind(action.kind)
    try {
      const res = await orca.plugin.request(
        'lfi.launchAgent',
        withWs({
          kind: action.kind,
          taskId: action.taskId,
          taskPath: action.taskPath,
          mapPath: action.mapPath,
          specPath: action.specPath,
          title: action.title,
          target: state.tabTarget
        })
      )
      applyRuns(res.runs)
      deps.usage?.trackAction(featureId, { taskId: action.taskId })
      deps.showToast(launchToastText(action, res.notice))
      void refreshTabsAndRuns()
    } catch (err) {
      deps.usage?.trackFriction('action_error', featureId, { taskId: action.taskId })
      deps.showToast(err instanceof Error ? err.message : 'Не удалось запустить агента', true)
    } finally {
      launchingKeys.delete(key)
    }
  }

  function openPicker(): void {
    const snap = deps.getSnapshot()
    const groups = snap ? buildLfiRunPickerGroups(snap) : []
    state.pickerOpen = true
    state.pickerSeq += 1
    state.pickerSelectedIds = new Set()
    state.pickerExpandedKeys = new Set(groups.length === 1 ? [groups[0].key] : [])
    state.pickerSubmitting = false
    deps.usage?.onPickerOpened()
    deps.render()
  }

  function closePicker(): void {
    state.pickerOpen = false
    state.pickerSubmitting = false
    deps.usage?.onPickerClosed(false)
    deps.render()
  }

  function togglePickerGroup(group: LfiRunPickerGroup): void {
    const allSelected = group.tasks.every((t) => state.pickerSelectedIds.has(t.id))
    for (const t of group.tasks) {
      if (allSelected) state.pickerSelectedIds.delete(t.id)
      else state.pickerSelectedIds.add(t.id)
    }
    deps.usage?.trackAction('picker_toggle_spec', { taskId: group.specId ?? undefined })
    deps.render()
  }

  function togglePickerExpand(key: string): void {
    if (state.pickerExpandedKeys.has(key)) state.pickerExpandedKeys.delete(key)
    else state.pickerExpandedKeys.add(key)
    deps.usage?.trackAction('picker_expand_spec')
    deps.render()
  }

  function togglePickerTask(taskId: string): void {
    if (state.pickerSelectedIds.has(taskId)) state.pickerSelectedIds.delete(taskId)
    else state.pickerSelectedIds.add(taskId)
    deps.usage?.trackAction('picker_toggle_task', { taskId })
    deps.render()
  }

  async function submitPicker(): Promise<void> {
    const snap = deps.getSnapshot()
    if (!snap || state.pickerSelectedIds.size === 0 || state.pickerSubmitting) return
    const groups = buildLfiRunPickerGroups(snap)
    const orderedIds = groups.flatMap((g) =>
      g.tasks.filter((t) => state.pickerSelectedIds.has(t.id)).map((t) => t.id)
    )
    if (orderedIds.length === 0) return

    state.pickerSubmitting = true
    deps.render()
    try {
      const label = buildLfiRunLabel(state.pickerSelectedIds, groups)
      const res = await orca.plugin.request('lfi.launchRun', withWs({ taskIds: orderedIds, label }))
      applyRuns(res.runs)
      state.pickerOpen = false
      state.pickerSubmitting = false
      deps.usage?.onPickerClosed(true)
      deps.usage?.trackAction('picker_submit', { detail: String(orderedIds.length) })
      deps.showToast(`LFI run запущен: ${label}`)
      deps.render()
    } catch (err) {
      state.pickerSubmitting = false
      deps.usage?.trackFriction('action_error', 'picker_submit')
      deps.showToast(err instanceof Error ? err.message : 'Не удалось запустить lfi run', true)
      deps.render()
    }
  }

  /**
   * Fetches latest log lines for the open log modal. `silent` suppresses loading UI/toasts
   * during background polling; `manual` attributes the refresh (and any read error) to `logs_refresh`.
   */
  async function refreshLogs(
    runId: string,
    opts: { silent?: boolean; manual?: boolean } = {}
  ): Promise<void> {
    const { silent = false, manual = false } = opts
    if (state.logRunId !== runId) return
    if (manual) deps.usage?.trackAction('logs_refresh')
    if (!silent) {
      state.logLoading = true
      deps.render()
    }
    try {
      const output = await orca.plugin.request('lfi.readRunLogs', withWs({ runId, maxLines: 500 }))
      if (state.logRunId === runId) {
        state.logOutput = output
        state.logLoading = false
        deps.render()
      }
    } catch (err) {
      if (state.logRunId === runId) {
        state.logLoading = false
        if (!silent) {
          deps.usage?.trackFriction('action_error', manual ? 'logs_refresh' : 'activity_logs')
          deps.showToast(err instanceof Error ? err.message : 'Ошибка чтения логов', true)
        }
        deps.render()
      }
    }
  }

  function openLogs(runId: string): void {
    stopLogPolling()
    state.logRunId = runId
    state.logOutput = null
    state.logLoading = true
    deps.usage?.trackAction('activity_logs')
    deps.render()
    void refreshLogs(runId)
    logPollTimer = setInterval(() => {
      const run = state.logRunId === runId ? state.runs.find((r) => r.runId === runId) : null
      if (!run) {
        stopLogPolling()
        return
      }
      void refreshLogs(runId, { silent: true })
      if (run.status === 'done' || run.status === 'error' || run.status === 'stopped') {
        stopLogPolling()
      }
    }, 1500)
  }

  function closeLogs(): void {
    stopLogPolling()
    state.logRunId = null
    state.logOutput = null
    state.logLoading = false
    deps.render()
  }

  async function focusRun(runId: string): Promise<void> {
    try {
      const res = await orca.plugin.request('lfi.focusRun', withWs({ runId }))
      deps.usage?.trackAction('activity_focus', { outcome: res.focused ? 'ok' : 'error' })
      if (!res.focused) {
        deps.usage?.trackFriction('action_error', 'activity_focus')
        deps.showToast('Не удалось переключиться на терминал (возможно, он закрыт)', true)
      }
    } catch (err) {
      deps.usage?.trackFriction('action_error', 'activity_focus')
      deps.showToast(err instanceof Error ? err.message : 'Не удалось открыть терминал', true)
    }
  }

  async function stopRun(runId: string): Promise<void> {
    try {
      applyRuns((await orca.plugin.request('lfi.stopRun', withWs({ runId }))).runs)
      deps.usage?.trackAction('activity_stop')
      deps.showToast('Запуск остановлен')
      deps.render()
    } catch (err) {
      deps.usage?.trackFriction('action_error', 'activity_stop')
      deps.showToast(err instanceof Error ? err.message : 'Не удалось остановить запуск', true)
    }
  }

  async function dismissRun(runId: string): Promise<void> {
    try {
      applyRuns((await orca.plugin.request('lfi.dismissRun', withWs({ runId }))).runs)
      deps.usage?.trackAction('activity_dismiss')
      deps.render()
    } catch (err) {
      deps.usage?.trackFriction('action_error', 'activity_dismiss')
      deps.showToast(err instanceof Error ? err.message : 'Не удалось скрыть итог', true)
    }
  }

  function resetForWorkspaceSwitch(): void {
    stopLogPolling()
    launchingKeys.clear()
    state.tabs = []
    state.tabTarget = { mode: 'shared' }
    state.sharedTabId = null
    state.runs = []
    state.pickerOpen = false
    state.pickerSubmitting = false
    state.logRunId = null
    state.logOutput = null
    state.logLoading = false
  }

  return {
    state,
    applyRuns,
    refreshTabsAndRuns,
    selectTabTarget,
    copyPath,
    launchAction,
    openPicker,
    closePicker,
    togglePickerGroup,
    togglePickerExpand,
    togglePickerTask,
    submitPicker,
    openLogs,
    refreshLogs,
    closeLogs,
    focusRun,
    stopRun,
    dismissRun,
    resetForWorkspaceSwitch
  }
}
