import { watch, type FSWatcher } from 'node:fs'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { formatStatusBarSummary } from './board-model'
import {
  BOARD_ANCHOR_REL_PATH,
  IGNORED_SCRATCH_DIRS,
  changeTaskStatus,
  createEmptySnapshot,
  ensureBoardAnchorFile,
  readTaskDocument,
  scanWorkspace
} from './lfi-store'
import type { LfiSnapshot } from './protocol'
import { getOrcaCliAdapter } from './worker-orca-cli'
import { listWorkspaceTabs, saveWorkspaceTabTarget } from './worker-run-io'
import { RunManager } from './worker-runs'
import { UsageStore } from './worker-usage'
import { resolveWorkspace } from './worker-workspace'

const STATUS_BAR_ID = 'lfi-tasks-bar'

let activeWatcher: FSWatcher | null = null
let watchedPath: string | null = null
let debounceTimer: ReturnType<typeof setTimeout> | null = null
let activeRunManager: RunManager | null = null
let activeUsageStore: UsageStore | null = null
let isDeactivated = false

function isIgnoredWatchFilename(filename: string | null): boolean {
  if (!filename) return false
  const firstSegment = filename.replace(/\\/g, '/').split('/')[0]
  return IGNORED_SCRATCH_DIRS.has(firstSegment)
}

async function buildSnapshot(
  orca: OrcaWorkerApi,
  requestedWorkspaceId?: string
): Promise<LfiSnapshot> {
  const { workspace, allWorkspaces } = await resolveWorkspace(orca, requestedWorkspaceId)
  if (!workspace) return createEmptySnapshot({ workspaces: allWorkspaces })
  return scanWorkspace(workspace.path, {
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    workspaceBranch: workspace.branch,
    workspaces: allWorkspaces
  })
}

async function updateStatusBar(orca: OrcaWorkerApi, snapshot: LfiSnapshot): Promise<void> {
  if (isDeactivated || !orca.host.has('statusBar.update')) return
  const { text, tone, tooltip } = formatStatusBarSummary(snapshot)
  try {
    await orca.host.call('statusBar.update', {
      id: STATUS_BAR_ID,
      text,
      tone,
      tooltip,
      visible: true
    })
  } catch {
    // Ignore when running outside desktop status bar (e.g. headless/tests).
  }
}

function stopWatcher(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  if (activeWatcher) {
    activeWatcher.close()
    activeWatcher = null
  }
  watchedPath = null
}

function ensureWatcher(
  orca: OrcaWorkerApi,
  workspaceId: string | null,
  workspacePath: string | null
): void {
  if (isDeactivated || !workspacePath) {
    stopWatcher()
    return
  }
  const scratchDir = path.join(workspacePath, '.scratch')
  if (watchedPath === scratchDir && activeWatcher) return
  stopWatcher()

  try {
    activeWatcher = watch(scratchDir, { recursive: true }, (_event, filename) => {
      if (isDeactivated || isIgnoredWatchFilename(filename)) return
      if (debounceTimer) clearTimeout(debounceTimer)
      debounceTimer = setTimeout(() => {
        debounceTimer = null
        if (isDeactivated) return
        void buildSnapshot(orca, workspaceId ?? undefined).then((snap) => {
          if (isDeactivated) return
          activeRunManager?.syncScratchSnapshot(snap)
          orca.panels.post('lfi.updated', snap)
          return updateStatusBar(orca, snap)
        })
      }, 220)
    })
    watchedPath = scratchDir
  } catch (err) {
    orca.log(`watch failed for ${scratchDir}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  isDeactivated = false
  activeRunManager?.dispose()
  activeUsageStore?.dispose()
  const runManager = new RunManager(orca)
  activeRunManager = runManager
  const usageStore = new UsageStore(orca)
  activeUsageStore = usageStore

  async function refreshAndSync(workspaceId?: string): Promise<LfiSnapshot> {
    const snapshot = await buildSnapshot(orca, workspaceId)
    if (isDeactivated) return snapshot
    if (snapshot.workspaceId && snapshot.workspacePath) {
      runManager.rememberWorkspace({
        id: snapshot.workspaceId,
        name: snapshot.workspaceName ?? '',
        branch: snapshot.workspaceBranch,
        path: snapshot.workspacePath
      })
      runManager.syncScratchSnapshot(snapshot)
    }
    ensureWatcher(orca, snapshot.workspaceId, snapshot.hasScratch ? snapshot.workspacePath : null)
    const mirrorTargets = snapshot.workspaces.map((w) => w.path)
    if (snapshot.hasScratch && snapshot.workspacePath) {
      mirrorTargets.push(snapshot.workspacePath)
      await usageStore.syncWorkspaces(mirrorTargets)
    }
    await updateStatusBar(orca, snapshot)
    return snapshot
  }

  orca.panels.handle('lfi.snapshot', async (input) => refreshAndSync(input?.workspaceId))

  orca.panels.handle('lfi.readDoc', async (input) => {
    const { workspace } = await resolveWorkspace(orca, input.workspaceId)
    if (!workspace) throw new Error('Не найден локальный workspace с папкой .scratch/')
    return readTaskDocument(workspace.path, input.relativePath)
  })

  orca.panels.handle('lfi.openFile', async (input) => {
    const { workspace } = await resolveWorkspace(orca, input.workspaceId)
    if (!workspace) throw new Error('Не найден локальный workspace')
    await orca.host.call('editor.open', { workspaceId: workspace.id, path: input.relativePath })
    return { opened: true }
  })

  orca.panels.handle('lfi.changeStatus', async (input) => {
    const { workspace } = await resolveWorkspace(orca, input.workspaceId)
    if (!workspace) throw new Error('Не найден локальный workspace')
    const { relativePath } = await changeTaskStatus(
      workspace.path,
      input.relativePath,
      input.nextStatus
    )
    const snapshot = await refreshAndSync(workspace.id)
    if (!isDeactivated) orca.panels.post('lfi.updated', snapshot)
    return { relativePath, snapshot }
  })

  orca.panels.handle('lfi.copyText', async (input) => {
    const copied = await getOrcaCliAdapter().copyText(input.text)
    return { copied }
  })

  orca.panels.handle('lfi.listTabs', async (input) => {
    const { workspace } = await resolveWorkspace(orca, input?.workspaceId)
    if (!workspace) return { tabs: [], target: { mode: 'shared' as const }, sharedTabId: null }
    return listWorkspaceTabs(orca, workspace.id)
  })

  orca.panels.handle('lfi.setTabTarget', async (input) => {
    const { workspace } = await resolveWorkspace(orca, input.workspaceId)
    if (!workspace) return { target: input.target }
    const target = await saveWorkspaceTabTarget(orca, workspace.id, input.target)
    return { target }
  })

  orca.panels.handle('lfi.launchAgent', async (input) => {
    const { workspace } = await resolveWorkspace(orca, input.workspaceId)
    if (!workspace) throw new Error('Не найден локальный workspace')
    return runManager.launchAgent(workspace, input)
  })

  orca.panels.handle('lfi.launchRun', async (input) => {
    const { workspace } = await resolveWorkspace(orca, input.workspaceId)
    if (!workspace) throw new Error('Не найден локальный workspace')
    return runManager.launchRun(workspace, input)
  })

  orca.panels.handle('lfi.listRuns', async (input) => {
    const { workspace } = await resolveWorkspace(orca, input?.workspaceId)
    return { runs: await runManager.listRunsAsync(workspace?.id ?? null) }
  })

  orca.panels.handle('lfi.readRunLogs', async (input) =>
    runManager.readRunLogs(input.runId, input.maxLines)
  )

  orca.panels.handle('lfi.focusRun', async (input) => ({
    focused: await runManager.focusRun(input.runId)
  }))

  orca.panels.handle('lfi.stopRun', async (input) => {
    const { workspace } = await resolveWorkspace(orca, input.workspaceId)
    return { runs: await runManager.stopRun(input.runId, workspace?.id) }
  })

  orca.panels.handle('lfi.dismissRun', async (input) => {
    const { workspace } = await resolveWorkspace(orca, input.workspaceId)
    return { runs: runManager.dismissRun(input.runId, workspace?.id) }
  })

  orca.panels.handle('lfi.trackUsage', async (input) => {
    const { workspace, allWorkspaces } = await resolveWorkspace(orca, input.workspaceId)
    const targets = [...allWorkspaces.map((w) => w.path), workspace?.path]
    await usageStore.recordBatch(targets, input.batch)
    return { ok: true }
  })

  orca.commands.register('open-tasks', async () => {
    const { workspace, allWorkspaces } = await resolveWorkspace(orca)
    if (!workspace) return 'Нет открытого локального workspace с папкой .scratch/'
    const anchorPath = await ensureBoardAnchorFile(workspace.path)
    const ctx = await orca.host.call('workspace.readContext').catch(() => null)
    if (ctx?.workspaceId !== workspace.id) {
      await orca.host.call('workspace.open', { workspaceId: workspace.id })
    }
    await orca.host.call('editor.open', {
      workspaceId: workspace.id,
      path: anchorPath || BOARD_ANCHOR_REL_PATH
    })
    await usageStore.recordCommand(
      [...allWorkspaces.map((w) => w.path), workspace.path],
      workspace,
      'entry_open_tasks'
    )
    return 'Задачи LFI открыты'
  })

  orca.commands.register('open-native-tasks', async () => {
    const resolved = await resolveWorkspace(orca).catch(() => ({ workspace: null, allWorkspaces: [] }))
    await orca.host.call('commands.run', { action: 'view.tasks' })
    await usageStore.recordCommand(
      [...resolved.allWorkspaces.map((w) => w.path), resolved.workspace?.path],
      resolved.workspace,
      'entry_open_native_tasks'
    )
    return 'Открыты стандартные задачи Orca'
  })

  orca.events.on('workspace.changed', async () => {
    const snapshot = await refreshAndSync()
    if (!isDeactivated) orca.panels.post('lfi.updated', snapshot)
  })

  orca.events.on('agent.status.changed', async (payload) => {
    await runManager.handleAgentStatusEvent(payload)
  })

  void refreshAndSync().catch(() => {})
}

export function deactivate(): void {
  isDeactivated = true
  activeRunManager?.dispose()
  activeRunManager = null
  activeUsageStore?.dispose()
  activeUsageStore = null
  stopWatcher()
}
