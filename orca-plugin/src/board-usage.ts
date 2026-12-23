import type { OpenFileSource } from './board-drawer-parts'
import type { FeatureId } from './lfi-feature-registry'
import {
  classifySearchQuery,
  type ExposureInput,
  type FrictionKind,
  type SearchKind,
  type UsageBatchInput,
  type UsageCardKind,
  type UsageEventInput
} from './lfi-usage'
import type { AgentLaunchKind } from './protocol'

const SEARCH_DEBOUNCE_MS = 650
const QUICK_BOUNCE_MS = 2000
const FLUSH_DELAY_MS = 800

const DRAWER_INTERACTION_FEATURES: ReadonlySet<FeatureId> = new Set([
  'drawer_copy_path', 'drawer_open_md', 'drawer_tab_tasks', 'drawer_tab_spec',
  'subtask_preview', 'subtask_preview_back', 'subtask_row_open_md',
  'drawer_blocker_jump', 'drawer_linked_spec_jump',
  'launch_wayfinder', 'launch_wayfinder_spec', 'launch_implement', 'launch_browser_check'
])

/**
 * Detects automated headless browser environments (e.g. `orca plugin shot`) so screenshot
 * verification runs never pollute the owner's personal usage ledger.
 */
export function isAutomatedBrowser(): boolean {
  if (typeof navigator === 'undefined') return false
  return navigator.webdriver === true || /HeadlessChrome/i.test(navigator.userAgent ?? '')
}

export function cardKindForBoardCard(card: {
  kind: 'feature' | 'standalone'
  isDiscussion: boolean
}): UsageCardKind {
  if (card.kind === 'standalone') return 'standalone'
  return card.isDiscussion ? 'discussion' : 'feature'
}

export function featureIdForLaunchKind(kind: AgentLaunchKind): FeatureId {
  if (kind === 'wayfinder') return 'launch_wayfinder'
  if (kind === 'wayfinder-spec') return 'launch_wayfinder_spec'
  if (kind === 'browser-check') return 'launch_browser_check'
  return 'launch_implement'
}

export function featureIdForOpenFileSource(source: OpenFileSource): FeatureId {
  if (source === 'card') return 'card_open_md'
  if (source === 'subtask') return 'subtask_row_open_md'
  return 'drawer_open_md'
}

export type BoardUsageDeps = {
  disabled?: boolean
  requireEngagement?: boolean
  now?: () => number
  setTimeout?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimeout?: (id: ReturnType<typeof setTimeout>) => void
  sendBatch: (batch: UsageBatchInput) => void | Promise<void>
}

export type ActionMeta = {
  cardKind?: UsageCardKind
  taskId?: string
  outcome?: 'ok' | 'error'
  detail?: string
}

export type BoardUsageTracker = ReturnType<typeof createBoardUsageTracker>

/**
 * Lightweight client-side usage tracker for the board iframe: debounces search queries without
 * retaining raw text, detects quick card bounces and abandoned launch modals, deduplicates
 * per-scope feature exposures across re-renders, and batches IPC writes to the worker.
 */
export function createBoardUsageTracker(deps: BoardUsageDeps) {
  const disabled = Boolean(deps.disabled)
  const now = deps.now ?? (() => Date.now())
  const schedule = deps.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms))
  const cancel = deps.clearTimeout ?? ((id) => globalThis.clearTimeout(id))

  let engaged = !deps.requireEngagement
  let currentProject = 'unknown'
  const openedWorkspaces = new Set<string>()
  const exposedByScope = new Map<string, Set<FeatureId>>()
  let pendingBoardOpened: { project: string; ts: number } | undefined
  let pendingEvents: UsageEventInput[] = []
  let pendingExposures: ExposureInput[] = []
  let flushTimer: ReturnType<typeof setTimeout> | null = null
  let searchTimer: ReturnType<typeof setTimeout> | null = null
  let hadNonEmptySearch = false
  let pickerOpen = false
  let openCard: {
    key: string
    cardKind: UsageCardKind
    taskId: string
    openedAt: number
    hadInteraction: boolean
  } | null = null

  function scheduleFlush(): void {
    if (disabled || !engaged || flushTimer !== null) return
    flushTimer = schedule(() => {
      flushTimer = null
      flush()
    }, FLUSH_DELAY_MS)
  }

  function markEngaged(): void {
    if (disabled || engaged) return
    engaged = true
    if (pendingBoardOpened || pendingEvents.length > 0 || pendingExposures.length > 0) {
      scheduleFlush()
    }
  }

  function flush(): void {
    if (disabled || !engaged) return
    if (flushTimer !== null) {
      cancel(flushTimer)
      flushTimer = null
    }
    if (!pendingBoardOpened && pendingEvents.length === 0 && pendingExposures.length === 0) return
    const batch: UsageBatchInput = {
      ...(pendingBoardOpened ? { boardOpened: pendingBoardOpened } : {}),
      ...(pendingEvents.length > 0 ? { events: pendingEvents } : {}),
      ...(pendingExposures.length > 0 ? { exposures: pendingExposures } : {})
    }
    pendingBoardOpened = undefined
    pendingEvents = []
    pendingExposures = []
    void deps.sendBatch(batch)
  }

  function setProject(project: string, workspaceKey: string): void {
    if (disabled) return
    currentProject = project || 'unknown'
    const sessionKey = `${workspaceKey}:${currentProject}`
    if (!openedWorkspaces.has(sessionKey)) {
      openedWorkspaces.add(sessionKey)
      pendingBoardOpened = { project: currentProject, ts: now() }
      scheduleFlush()
    }
  }

  function trackAction(featureId: FeatureId, meta: ActionMeta = {}): void {
    if (disabled) return
    engaged = true
    const inDrawer = openCard !== null && DRAWER_INTERACTION_FEATURES.has(featureId)
    if (inDrawer && openCard) openCard.hadInteraction = true
    const cardKind = meta.cardKind ?? (inDrawer ? openCard?.cardKind : undefined)
    const taskId = meta.taskId ?? (inDrawer ? openCard?.taskId : undefined)
    pendingEvents.push({
      ts: now(),
      project: currentProject,
      kind: 'action',
      featureId,
      outcome: meta.outcome ?? 'ok',
      ...(cardKind ? { cardKind } : {}),
      ...(taskId ? { taskId } : {}),
      ...(meta.detail ? { detail: meta.detail } : {})
    })
    scheduleFlush()
  }

  function trackFriction(
    frictionKind: FrictionKind,
    featureId: FeatureId,
    meta: Omit<ActionMeta, 'outcome'> & { searchKind?: SearchKind } = {}
  ): void {
    if (disabled) return
    engaged = true
    const inDrawer = openCard !== null && DRAWER_INTERACTION_FEATURES.has(featureId)
    const cardKind = meta.cardKind ?? (inDrawer ? openCard?.cardKind : undefined)
    const taskId = meta.taskId ?? (inDrawer ? openCard?.taskId : undefined)
    pendingEvents.push({
      ts: now(),
      project: currentProject,
      kind: 'friction',
      featureId,
      frictionKind,
      ...(cardKind ? { cardKind } : {}),
      ...(taskId ? { taskId } : {}),
      ...(meta.searchKind ? { searchKind: meta.searchKind } : {}),
      ...(meta.detail ? { detail: meta.detail } : {})
    })
    scheduleFlush()
  }

  function onSearchChanged(rawQuery: string, matchedCount: number): void {
    if (disabled) return
    if (searchTimer !== null) {
      cancel(searchTimer)
      searchTimer = null
    }
    const kind = classifySearchQuery(rawQuery)
    if (kind === 'cleared' && !hadNonEmptySearch) return
    searchTimer = schedule(() => {
      searchTimer = null
      engaged = true
      if (kind === 'cleared') {
        hadNonEmptySearch = false
        pendingEvents.push({
          ts: now(),
          project: currentProject,
          kind: 'action',
          featureId: 'board_search',
          searchKind: 'cleared',
          outcome: 'ok'
        })
        scheduleFlush()
        return
      }
      hadNonEmptySearch = true
      pendingEvents.push({
        ts: now(),
        project: currentProject,
        kind: 'action',
        featureId: 'board_search',
        searchKind: kind,
        outcome: 'ok'
      })
      if (matchedCount === 0) {
        pendingEvents.push({
          ts: now(),
          project: currentProject,
          kind: 'friction',
          featureId: 'board_search',
          frictionKind: 'search_empty',
          searchKind: kind
        })
      }
      scheduleFlush()
    }, SEARCH_DEBOUNCE_MS)
  }

  function onCardClosed(): void {
    if (disabled || !openCard) return
    const elapsed = now() - openCard.openedAt
    if (!openCard.hadInteraction && elapsed >= 0 && elapsed < QUICK_BOUNCE_MS) {
      trackFriction('quick_card_bounce', 'card_open', {
        cardKind: openCard.cardKind,
        taskId: openCard.taskId
      })
    }
    openCard = null
  }

  function onCardOpened(card: { key: string; cardKind: UsageCardKind; taskId: string }): void {
    if (disabled) return
    if (openCard && openCard.key !== card.key) onCardClosed()
    openCard = {
      key: card.key,
      cardKind: card.cardKind,
      taskId: card.taskId,
      openedAt: now(),
      hadInteraction: false
    }
    trackAction('card_open', { cardKind: card.cardKind, taskId: card.taskId })
  }

  function onPickerOpened(): void {
    if (disabled) return
    pickerOpen = true
    trackAction('lfi_run_open')
  }

  function onPickerClosed(submitted: boolean): void {
    if (disabled || !pickerOpen) return
    pickerOpen = false
    if (!submitted) {
      trackFriction('picker_abandoned', 'lfi_run_open')
    }
  }

  function recordExposures(scopeKey: string, featureIds: readonly FeatureId[]): void {
    if (disabled || featureIds.length === 0) return
    let seen = exposedByScope.get(scopeKey)
    if (!seen) {
      if (exposedByScope.size > 200) exposedByScope.clear()
      seen = new Set<FeatureId>()
      exposedByScope.set(scopeKey, seen)
    }
    let added = false
    const ts = now()
    for (const id of featureIds) {
      if (seen.has(id)) continue
      seen.add(id)
      pendingExposures.push({ ts, project: currentProject, featureId: id, count: 1 })
      added = true
    }
    if (added) scheduleFlush()
  }

  return {
    setProject,
    markEngaged,
    trackAction,
    trackFriction,
    onSearchChanged,
    onCardOpened,
    onCardClosed,
    onPickerOpened,
    onPickerClosed,
    recordExposures,
    flush
  }
}
