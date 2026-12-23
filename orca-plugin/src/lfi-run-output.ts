import { extractLfiIds } from './lfi-format'
import type { OrcaTabOption } from './protocol'

export const LFI_RUN_TERMINAL_TITLE = 'LFI run'

export type ParsedLfiRunOutput = {
  started: boolean
  finished: boolean
  exitCode: number | null
  currentTaskId: string | null
  stage: string | null
  completedIds: string[]
  unresolvedIds: string[]
  summary: string | null
  error: string | null
}

const ESC = String.fromCharCode(27)
const ANSI_ESCAPE_RE = new RegExp(`${ESC}\\[[0-9;?]*[a-zA-Z]`, 'g')

function cleanTerminalLine(raw: string): string {
  return raw.replace(ANSI_ESCAPE_RE, '').replace(/\r/g, '').trim()
}

/**
 * Parses live `lfi run` terminal output (scoped after `[LFI-BOARD:START:<runId>]` when present).
 * When a reused terminal only contains markers from earlier runs (and not yet `runId`),
 * returns `{ started: false, finished: false }` so previous runs are never misread.
 */
export function parseLfiRunTerminalOutput(
  rawLines: readonly string[],
  runId: string,
  expectedTaskIds: readonly string[]
): ParsedLfiRunOutput {
  const cleaned = rawLines.map(cleanTerminalLine)
  const startMarker = `[LFI-BOARD:START:${runId}]`
  const exitPrefix = `[LFI-BOARD:EXIT:${runId}:`

  let startIdx = -1
  let hasAnyOtherRunMarker = false
  let hasOwnExitMarker = false

  for (let i = cleaned.length - 1; i >= 0; i -= 1) {
    const line = cleaned[i]
    if (startIdx < 0 && line.includes(startMarker)) startIdx = i
    if (line.includes(exitPrefix)) hasOwnExitMarker = true
    if (
      (line.includes('[LFI-BOARD:START:') &&
        !line.includes('[LFI-BOARD:START:%s]') &&
        !line.includes(startMarker)) ||
      (line.includes('[LFI-BOARD:EXIT:') &&
        !line.includes('[LFI-BOARD:EXIT:%s:') &&
        !line.includes(exitPrefix))
    ) {
      hasAnyOtherRunMarker = true
    }
  }

  if (startIdx < 0 && !hasOwnExitMarker && hasAnyOtherRunMarker) {
    return {
      started: false,
      finished: false,
      exitCode: null,
      currentTaskId: null,
      stage: null,
      completedIds: [],
      unresolvedIds: [],
      summary: null,
      error: null
    }
  }

  const scoped = startIdx >= 0 ? cleaned.slice(startIdx + 1) : cleaned

  let finished = false
  let exitCode: number | null = null
  let stage: string | null = null
  let currentTaskId: string | null = null
  const completedSet = new Set<string>()
  const unresolvedSet = new Set<string>()
  const expectedSet = new Set(expectedTaskIds.map((id) => id.toUpperCase()))
  let summaryLine: string | null = null
  let lastMeaningfulLine: string | null = null

  for (const line of scoped) {
    if (!line) continue
    const exitPos = line.indexOf(exitPrefix)
    if (exitPos >= 0) {
      const rest = line.slice(exitPos + exitPrefix.length)
      const closePos = rest.indexOf(']')
      const parsedCode = Number.parseInt(closePos >= 0 ? rest.slice(0, closePos) : rest, 10)
      finished = true
      exitCode = Number.isFinite(parsedCode) ? parsedCode : 1
      break
    }

    if (/^[-=─]{4,}$/.test(line)) continue
    lastMeaningfulLine = line

    if (/^Итерация\s+\d+/i.test(line)) {
      stage = line
      continue
    }

    const activeTaskMatch = /^(LFI-\d+)\s*·/i.exec(line)
    if (activeTaskMatch) {
      currentTaskId = activeTaskMatch[1].toUpperCase()
      continue
    }

    const lowerLine = line.toLowerCase()
    if (lowerLine.startsWith('завершено:')) {
      for (const id of extractLfiIds(line)) completedSet.add(id)
      summaryLine = line
      continue
    }

    if (lowerLine.startsWith('не завершено:')) {
      for (const id of extractLfiIds(line)) unresolvedSet.add(id)
      if (!summaryLine) summaryLine = line
      continue
    }

    if (/^Итог$/i.test(line)) {
      stage = 'Итог'
      continue
    }

    const bareTaskMatch = /^(LFI-\d+)$/i.exec(line)
    if (bareTaskMatch && expectedSet.has(bareTaskMatch[1].toUpperCase())) {
      currentTaskId = bareTaskMatch[1].toUpperCase()
    }
  }

  const completedIds = Array.from(completedSet)
  const unresolvedIds = Array.from(unresolvedSet)
  let error: string | null = null
  let summary = summaryLine

  if (finished) {
    if (exitCode !== 0 || unresolvedIds.length > 0) {
      error =
        unresolvedIds.length > 0
          ? `Не завершено: ${unresolvedIds.join(', ')}`
          : lastMeaningfulLine ?? `Завершилось с кодом ${exitCode ?? 1}`
    } else if (!summary) {
      summary =
        completedIds.length > 0
          ? `Завершено: ${completedIds.join(', ')}`
          : lastMeaningfulLine ?? 'Прогон завершён успешно'
    }
  }

  return {
    started: startIdx >= 0 || scoped.some((l) => l.length > 0),
    finished,
    exitCode,
    currentTaskId,
    stage,
    completedIds,
    unresolvedIds,
    summary,
    error
  }
}

/**
 * Extracts the last concise non-chrome line from an agent terminal's output for completion notices.
 */
export function extractTerminalReplySummary(rawLines: readonly string[]): string | null {
  for (let i = rawLines.length - 1; i >= 0; i -= 1) {
    const line = cleanTerminalLine(rawLines[i])
    if (!line) continue
    if (/^[─━═\-_=┃│┌┐└┘├┤┬┴┼\s]+$/.test(line)) continue
    if (/^[>❯›]\s*(?:Auto mode|Plan mode|Accept|$)/i.test(line)) continue
    if (/^(?:┃|│)\s*(?:Introducing|The next evolution|esc to dismiss)/i.test(line)) continue
    if (/^\[LFI-BOARD:/i.test(line)) continue
    if (line.length < 4) continue
    return line.length > 160 ? `${line.slice(0, 157)}…` : line
  }
  return null
}

type RawLayoutPane = {
  type?: string
  handle?: string
  leafId?: string
  connected?: boolean
  active?: boolean
  first?: RawLayoutPane
  second?: RawLayoutPane
}

type RawLayoutTab = {
  tabId?: string
  title?: string
  activeLeafId?: string
  panes?: RawLayoutPane
}

type RawLayoutNode = {
  type?: string
  tabs?: RawLayoutTab[]
  first?: RawLayoutNode
  second?: RawLayoutNode
  children?: RawLayoutNode[]
}

function collectLayoutPanes(
  node: RawLayoutPane | undefined,
  out: Array<{ handle: string; leafId: string | null; connected: boolean; active: boolean }>
): void {
  if (!node || typeof node !== 'object') return
  if (node.type === 'terminal' && typeof node.handle === 'string') {
    out.push({
      handle: node.handle,
      leafId: typeof node.leafId === 'string' ? node.leafId : null,
      connected: node.connected !== false,
      active: node.active === true
    })
    return
  }
  if (node.type === 'pane-split') {
    collectLayoutPanes(node.first, out)
    collectLayoutPanes(node.second, out)
  }
}

function collectLayoutTabs(node: RawLayoutNode | undefined, out: RawLayoutTab[]): void {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node.tabs)) {
    for (const tab of node.tabs) out.push(tab)
  }
  if (node.first) collectLayoutTabs(node.first, out)
  if (node.second) collectLayoutTabs(node.second, out)
  if (Array.isArray(node.children)) {
    for (const child of node.children) collectLayoutTabs(child, out)
  }
}

/**
 * Parses `orca terminal list --include-visual-layouts --json` output into selectable Orca tabs
 * strictly for `workspaceId` (never falling back to another worktree), walking `layout.root`
 * group/split trees and excluding the internal reusable `LFI run` tab.
 */
export function parseOrcaTabsFromLayouts(rawJson: unknown, workspaceId: string): OrcaTabOption[] {
  if (!rawJson || typeof rawJson !== 'object') return []
  const result = (rawJson as { result?: { visualLayouts?: unknown[] } }).result
  const layouts = Array.isArray(result?.visualLayouts) ? result.visualLayouts : []
  const match = layouts.find(
    (l) => typeof l === 'object' && l !== null && (l as { worktreeId?: string }).worktreeId === workspaceId
  )
  if (!match || typeof match !== 'object') return []

  const layoutObj = match as { root?: RawLayoutNode; tabs?: RawLayoutTab[] }
  const rawTabs: RawLayoutTab[] = []
  if (layoutObj.root) collectLayoutTabs(layoutObj.root, rawTabs)
  else if (Array.isArray(layoutObj.tabs)) rawTabs.push(...layoutObj.tabs)

  const seenTabIds = new Set<string>()
  const options: OrcaTabOption[] = []
  for (const tab of rawTabs) {
    if (!tab.tabId || seenTabIds.has(tab.tabId)) continue
    seenTabIds.add(tab.tabId)
    const title = (tab.title ?? '').trim() || 'Вкладка'
    if (title === LFI_RUN_TERMINAL_TITLE) continue

    const panes: Array<{ handle: string; leafId: string | null; connected: boolean; active: boolean }> =
      []
    collectLayoutPanes(tab.panes, panes)
    const connected = panes.filter((p) => p.connected)
    const pool = connected.length > 0 ? connected : panes
    if (pool.length === 0) continue

    const active =
      pool.find((p) => p.leafId === tab.activeLeafId) ??
      pool.find((p) => p.active) ??
      pool[pool.length - 1]
    options.push({
      tabId: tab.tabId,
      title,
      paneCount: pool.length,
      anchorHandle: active.handle
    })
  }
  return options
}
