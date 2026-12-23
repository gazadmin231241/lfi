import fs from 'node:fs/promises'
import path from 'node:path'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import {
  LFI_RUN_TERMINAL_TITLE,
  SHARED_AGENTS_TAB_TITLE,
  buildAgySplitCommand,
  isActiveRunStatus
} from './lfi-launch'
import type { AgentTabTarget, ListTabsOutput, TrackedRun } from './protocol'
import { getOrcaCliAdapter } from './worker-orca-cli'

function tabTargetKey(workspaceId: string): string {
  return `tabTarget:${workspaceId}`
}

function sharedTabKey(workspaceId: string): string {
  return `sharedTabId:${workspaceId}`
}

function runsStorageKey(workspaceId: string): string {
  return `runs:${workspaceId}`
}

/**
 * Loads previously persisted run summaries for a workspace, downgrading orphaned
 * in-flight entries from an earlier worker lifecycle so completion cards survive reloads.
 */
export async function loadPersistedRuns(
  orca: OrcaWorkerApi,
  workspaceId: string
): Promise<TrackedRun[]> {
  const raw = await orca.storage.get(runsStorageKey(workspaceId)).catch(() => null)
  if (!Array.isArray(raw)) return []
  const result: TrackedRun[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const candidate = item as TrackedRun
    if (typeof candidate.runId !== 'string') continue
    result.push(
      isActiveRunStatus(candidate.status)
        ? {
            ...candidate,
            status: candidate.status === 'waiting' ? 'waiting' : 'stopped',
            finishedAt: candidate.finishedAt ?? Date.now(),
            summary: candidate.summary ?? 'Сессия прервана при перезапуске плагина'
          }
        : candidate
    )
  }
  return result
}

export function savePersistedRuns(
  orca: OrcaWorkerApi,
  workspaceId: string,
  runs: readonly TrackedRun[]
): void {
  void orca.storage.set(runsStorageKey(workspaceId), runs as unknown as JsonValue).catch(() => {})
}

export function parseStoredTabTarget(raw: unknown): AgentTabTarget {
  if (!raw || typeof raw !== 'object') return { mode: 'shared' }
  const obj = raw as { mode?: unknown; tabId?: unknown }
  if (obj.mode === 'new') return { mode: 'new' }
  if (obj.mode === 'tab' && typeof obj.tabId === 'string' && obj.tabId) {
    return { mode: 'tab', tabId: obj.tabId }
  }
  return { mode: 'shared' }
}

/**
 * Lists live Orca terminal tabs for a workspace together with the user's saved launch target.
 */
export async function listWorkspaceTabs(
  orca: OrcaWorkerApi,
  workspaceId: string
): Promise<ListTabsOutput> {
  const cli = getOrcaCliAdapter()
  const [tabs, storedTarget, storedShared] = await Promise.all([
    cli.listTabs(workspaceId),
    orca.storage.get(tabTargetKey(workspaceId)).catch(() => null),
    orca.storage.get(sharedTabKey(workspaceId)).catch(() => null)
  ])
  const target = parseStoredTabTarget(storedTarget)
  const sharedTabId = typeof storedShared === 'string' && storedShared ? storedShared : null
  return { tabs, target, sharedTabId }
}

export async function saveWorkspaceTabTarget(
  orca: OrcaWorkerApi,
  workspaceId: string,
  target: AgentTabTarget
): Promise<AgentTabTarget> {
  await orca.storage.set(tabTargetKey(workspaceId), target).catch(() => {})
  return target
}

export type OpenedAgentPane = {
  terminalId: string | null
  terminalHandle: string | null
  paneKey: string | null
  tabId: string | null
  notice?: string
}

/**
 * Starts Antigravity in the background: splits the selected or shared Orca tab when present,
 * or falls back to `agent.launch` (naming the new tab `Агенты LFI` in `shared` mode).
 */
export async function openAgentInTargetTab(
  orca: OrcaWorkerApi,
  opts: {
    workspaceId: string
    taskId: string
    prompt: string
    explicitTarget?: AgentTabTarget
  }
): Promise<OpenedAgentPane> {
  const cli = getOrcaCliAdapter()
  const { tabs, target: storedTarget, sharedTabId } = await listWorkspaceTabs(orca, opts.workspaceId)
  const target = opts.explicitTarget ?? storedTarget

  let terminalId: string | null = null
  let terminalHandle: string | null = null
  let paneKey: string | null = null
  let tabId: string | null = null
  let notice: string | undefined

  const targetTab =
    target.mode === 'tab'
      ? tabs.find((t) => t.tabId === target.tabId) ?? null
      : target.mode === 'shared'
        ? (sharedTabId ? tabs.find((t) => t.tabId === sharedTabId) : null) ??
          tabs.find((t) => t.title === SHARED_AGENTS_TAB_TITLE) ??
          null
        : null

  if (targetTab) {
    const direction = targetTab.paneCount % 2 === 1 ? 'vertical' : 'horizontal'
    const split = await cli
      .splitTab({
        anchorHandle: targetTab.anchorHandle,
        direction,
        command: buildAgySplitCommand(opts.prompt)
      })
      .catch(() => null)
    if (split) {
      terminalHandle = split.handle
      terminalId = split.ptyId
      tabId = split.tabId ?? targetTab.tabId
      paneKey = tabId && split.leafId ? `${tabId}:${split.leafId}` : null
      void cli.setPaneTitle(split.handle, opts.taskId)
    }
  } else if (target.mode === 'tab') {
    notice = 'Выбранная вкладка закрыта — открыта новая вкладка'
  }

  if (!terminalHandle && !terminalId) {
    const launched = await orca.host.call('agent.launch', {
      workspaceId: opts.workspaceId,
      agent: 'antigravity',
      prompt: opts.prompt
    })
    terminalId = launched.terminalId

    if (target.mode === 'shared') {
      const afterTabs = await cli.listTabs(opts.workspaceId)
      const prevIds = new Set(tabs.map((t) => t.tabId))
      const createdTab = afterTabs.find((t) => !prevIds.has(t.tabId)) ?? null
      if (createdTab) {
        tabId = createdTab.tabId
        terminalHandle = createdTab.anchorHandle
        await orca.storage.set(sharedTabKey(opts.workspaceId), createdTab.tabId).catch(() => {})
        void cli.renameTab(createdTab.anchorHandle, SHARED_AGENTS_TAB_TITLE)
        void cli.setPaneTitle(createdTab.anchorHandle, opts.taskId)
      }
    }
  }

  return { terminalId, terminalHandle, paneKey, tabId, ...(notice ? { notice } : {}) }
}

/**
 * Finds or creates the single reusable background `LFI run` terminal for a workspace.
 */
export async function ensureReusableLfiRunTerminal(
  orca: OrcaWorkerApi,
  workspaceId: string,
  cache: Map<string, string>
): Promise<string> {
  const listed = await orca.host
    .call('terminal.list', { workspaceId })
    .catch(() => ({ terminals: [], truncated: false }))
  const knownId = cache.get(workspaceId)
  if (knownId && listed.terminals.some((t) => t.id === knownId)) return knownId
  const byTitle = listed.terminals.find((t) => t.title === LFI_RUN_TERMINAL_TITLE)
  if (byTitle) {
    cache.set(workspaceId, byTitle.id)
    return byTitle.id
  }

  const created = await orca.host.call('terminal.create', {
    workspaceId,
    title: LFI_RUN_TERMINAL_TITLE
  })
  cache.set(workspaceId, created.terminalId)

  for (let i = 0; i < 12; i += 1) {
    const snap = await orca.host
      .call('terminal.read', { terminalId: created.terminalId, maxLines: 20 })
      .catch(() => ({ lines: [], truncated: false }))
    if (snap.lines.some((line) => line.trim().length > 0)) break
    await new Promise((r) => setTimeout(r, 120))
  }
  return created.terminalId
}

/**
 * Reads live output for a tracked run from Orca's host terminal API, CLI handle fallback,
 * or `.lfi/logs/run.log` on disk if an `lfi run` terminal was closed.
 */
export async function readTrackedRunOutput(
  orca: OrcaWorkerApi,
  run: TrackedRun,
  workspacePath: string | undefined,
  maxLines: number
): Promise<{ lines: string[]; source: 'terminal' | 'file' | 'none'; truncated: boolean }> {
  if (run.terminalId) {
    try {
      const res = await orca.host.call('terminal.read', {
        terminalId: run.terminalId,
        maxLines
      })
      if (res.lines.length > 0 || run.kind === 'lfi-run') {
        return { lines: res.lines, source: 'terminal', truncated: res.truncated }
      }
    } catch {
      // Fall through to CLI handle or log file.
    }
  }

  if (run.terminalHandle) {
    const cliRes = await getOrcaCliAdapter().readHandle(run.terminalHandle, maxLines)
    if (cliRes.lines.length > 0) {
      return { lines: cliRes.lines, source: 'terminal', truncated: cliRes.truncated }
    }
  }

  if (run.kind === 'lfi-run' && workspacePath) {
    try {
      const content = await fs.readFile(path.join(workspacePath, '.lfi', 'logs', 'run.log'), 'utf8')
      const allLines = content.split(/\r?\n/)
      return {
        lines: allLines.slice(-maxLines),
        source: 'file',
        truncated: allLines.length > maxLines
      }
    } catch {
      // No log file yet.
    }
  }

  return { lines: [], source: 'none', truncated: false }
}

/**
 * Focuses an existing terminal/pane for a tracked run via CLI handle or Orca host API.
 */
export async function focusTrackedRunTerminal(
  orca: OrcaWorkerApi,
  run: TrackedRun
): Promise<boolean> {
  if (run.terminalHandle && (await getOrcaCliAdapter().focusHandle(run.terminalHandle))) return true
  if (run.terminalId) {
    const res = await orca.host
      .call('terminal.focus', { terminalId: run.terminalId })
      .catch(() => ({ focused: false }))
    return res.focused
  }
  return false
}

/**
 * Stops a tracked run's process: sends Ctrl+C to the reusable `LFI run` terminal so the tab
 * stays open for reuse, or closes an agent pane/terminal.
 */
export async function stopTrackedRunTerminal(orca: OrcaWorkerApi, run: TrackedRun): Promise<void> {
  if (run.kind === 'lfi-run' && run.terminalId) {
    await orca.host
      .call('terminal.sendText', { terminalId: run.terminalId, text: '\u0003', enter: false })
      .catch(() => {})
    return
  }
  if (run.terminalHandle) {
    await getOrcaCliAdapter().closeHandle(run.terminalHandle)
    return
  }
  if (run.terminalId) {
    await orca.host.call('terminal.close', { terminalId: run.terminalId }).catch(() => {})
  }
}
