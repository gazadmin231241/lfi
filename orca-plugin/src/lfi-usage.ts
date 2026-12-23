import {
  PLUGIN_EPOCH,
  RETENTION_DAYS,
  isKnownFeatureId,
  type FeatureId
} from './lfi-feature-registry'

const DAY_MS = 24 * 60 * 60 * 1000
const DEDUP_WINDOW_MS = 400
const DEFAULT_MAX_EVENTS = 10_000

export const USAGE_MIRROR_REL_PATH = '.lfi/plugin-usage.json'
export const USAGE_RESET_REL_PATH = '.lfi/plugin-usage-reset.json'

export type DisabledReason = 'code_run_busy' | 'no_runnable_tasks' | 'none_selected'

export type SearchKind = 'id' | 'text' | 'cleared'

export type FrictionKind =
  | 'picker_abandoned'
  | 'search_empty'
  | 'disabled_click'
  | 'action_error'
  | 'quick_card_bounce'

export type UsageCardKind = 'discussion' | 'feature' | 'standalone'

export type UsageEventInput = {
  ts: number
  project: string
  kind: 'action' | 'friction'
  featureId: FeatureId
  cardKind?: UsageCardKind
  taskId?: string
  outcome?: 'ok' | 'error'
  searchKind?: SearchKind
  frictionKind?: FrictionKind
  detail?: string
}

export type UsageEvent = UsageEventInput & {
  day: string
  epoch: string
}

export type ExposureInput = {
  ts: number
  project: string
  featureId: FeatureId
  count?: number
}

export type ExposureBucket = {
  day: string
  epoch: string
  project: string
  featureId: FeatureId
  count: number
  lastTs?: number
}

export type ActiveDayRecord = {
  projects: string[]
  epochs: string[]
  openings: number
  lastTs?: number
}

export type UsageLedger = {
  version: 1
  updatedAt: number
  resetBefore: number
  activeDays: Record<string, ActiveDayRecord>
  events: UsageEvent[]
  exposures: Record<string, ExposureBucket>
}

export type UsageBatchInput = {
  boardOpened?: { project: string; ts: number }
  events?: UsageEventInput[]
  exposures?: ExposureInput[]
}

export function toLocalDayKey(ts: number): string {
  const d = new Date(ts)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function exposureKey(day: string, epoch: string, project: string, featureId: FeatureId): string {
  return `${day}|${epoch}|${project}|${featureId}`
}

/**
 * Derives a stable cross-worktree project name from a workspace path so multiple worktrees
 * of the same repository roll up under one project label in the usage ledger.
 */
export function projectNameFromWorkspace(workspace: {
  path?: string | null
  name?: string | null
}): string {
  const rawPath = workspace.path?.trim()
  if (rawPath) {
    const segments = rawPath.replace(/\\/g, '/').split('/').filter(Boolean)
    const wtIndex = segments.lastIndexOf('worktrees')
    if (wtIndex >= 0) {
      if (wtIndex >= 2 && segments[wtIndex - 1] === '.lfi') {
        return segments[wtIndex - 2]
      }
      if (wtIndex + 2 < segments.length) {
        return segments[wtIndex + 1]
      }
    }
    const base = segments[segments.length - 1]
    if (base) return base
  }
  return workspace.name?.trim() || 'unknown'
}

/**
 * Classifies a board search query without storing raw user input text.
 */
export function classifySearchQuery(rawQuery: string): SearchKind {
  const trimmed = rawQuery.trim()
  if (!trimmed) return 'cleared'
  if (/^(?:lfi[-_\s]*)?\d+$/i.test(trimmed)) return 'id'
  return 'text'
}

export function createEmptyUsageLedger(now = Date.now()): UsageLedger {
  return {
    version: 1,
    updatedAt: now,
    resetBefore: 0,
    activeDays: {},
    events: [],
    exposures: {}
  }
}

/**
 * Safely parses a persisted or mirrored usage ledger object, returning a fresh empty ledger
 * if the payload is missing or corrupted.
 */
export function parseUsageLedger(raw: unknown, now = Date.now()): UsageLedger {
  if (!raw || typeof raw !== 'object') return createEmptyUsageLedger(now)
  const obj = raw as Partial<UsageLedger>
  if (obj.version !== 1) return createEmptyUsageLedger(now)

  const activeDays: Record<string, ActiveDayRecord> = {}
  if (obj.activeDays && typeof obj.activeDays === 'object') {
    for (const [day, rec] of Object.entries(obj.activeDays)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !rec || typeof rec !== 'object') continue
      activeDays[day] = {
        projects: Array.isArray(rec.projects) ? rec.projects.filter((p) => typeof p === 'string') : [],
        epochs: Array.isArray(rec.epochs) ? rec.epochs.filter((e) => typeof e === 'string') : [],
        openings: typeof rec.openings === 'number' && Number.isFinite(rec.openings) ? rec.openings : 0,
        ...(typeof rec.lastTs === 'number' && Number.isFinite(rec.lastTs) ? { lastTs: rec.lastTs } : {})
      }
    }
  }

  const events: UsageEvent[] = []
  if (Array.isArray(obj.events)) {
    for (const ev of obj.events) {
      if (!ev || typeof ev !== 'object') continue
      if (typeof ev.ts !== 'number' || typeof ev.day !== 'string' || typeof ev.epoch !== 'string') continue
      if (typeof ev.project !== 'string' || typeof ev.featureId !== 'string') continue
      if (!isKnownFeatureId(ev.featureId)) continue
      if (ev.kind !== 'action' && ev.kind !== 'friction') continue
      events.push({ ...ev, featureId: ev.featureId })
    }
  }

  const exposures: Record<string, ExposureBucket> = {}
  if (obj.exposures && typeof obj.exposures === 'object') {
    for (const [key, bucket] of Object.entries(obj.exposures)) {
      if (!bucket || typeof bucket !== 'object') continue
      if (
        typeof bucket.day !== 'string' ||
        typeof bucket.epoch !== 'string' ||
        typeof bucket.project !== 'string' ||
        typeof bucket.featureId !== 'string' ||
        typeof bucket.count !== 'number' ||
        !isKnownFeatureId(bucket.featureId)
      ) {
        continue
      }
      exposures[key] = { ...bucket, featureId: bucket.featureId }
    }
  }

  return {
    version: 1,
    updatedAt: typeof obj.updatedAt === 'number' ? obj.updatedAt : now,
    resetBefore: typeof obj.resetBefore === 'number' ? obj.resetBefore : 0,
    activeDays,
    events,
    exposures
  }
}

function recordActiveDay(
  activeDays: Record<string, ActiveDayRecord>,
  day: string,
  project: string,
  epoch: string,
  ts: number,
  incrementOpening: boolean
): void {
  const existing = activeDays[day]
  if (!existing) {
    activeDays[day] = {
      projects: project ? [project] : [],
      epochs: [epoch],
      openings: incrementOpening ? 1 : 0,
      lastTs: ts
    }
    return
  }
  const projects =
    project && !existing.projects.includes(project)
      ? [...existing.projects, project]
      : existing.projects
  const epochs = !existing.epochs.includes(epoch) ? [...existing.epochs, epoch] : existing.epochs
  activeDays[day] = {
    projects,
    epochs,
    openings: existing.openings + (incrementOpening ? 1 : 0),
    lastTs: Math.max(existing.lastTs ?? 0, ts)
  }
}

function isRapidDuplicate(prev: UsageEvent | undefined, next: UsageEvent): boolean {
  if (!prev) return false
  return (
    prev.featureId === next.featureId &&
    prev.kind === next.kind &&
    prev.project === next.project &&
    prev.taskId === next.taskId &&
    prev.frictionKind === next.frictionKind &&
    Math.abs(next.ts - prev.ts) <= DEDUP_WINDOW_MS
  )
}

function pruneLedger(
  ledger: UsageLedger,
  now: number,
  retentionDays: number,
  maxEvents: number
): UsageLedger {
  const cutoffTs = Math.max(ledger.resetBefore, now - retentionDays * DAY_MS)
  const cutoffDay = toLocalDayKey(cutoffTs)

  const events = ledger.events.filter((ev) => ev.ts > ledger.resetBefore && ev.ts >= cutoffTs)
  const trimmedEvents = events.length > maxEvents ? events.slice(-maxEvents) : events

  const activeDays: Record<string, ActiveDayRecord> = {}
  for (const [day, rec] of Object.entries(ledger.activeDays)) {
    if (day >= cutoffDay) activeDays[day] = rec
  }

  const exposures: Record<string, ExposureBucket> = {}
  for (const [key, bucket] of Object.entries(ledger.exposures)) {
    if (bucket.day >= cutoffDay) exposures[key] = bucket
  }

  return {
    ...ledger,
    activeDays,
    events: trimmedEvents,
    exposures
  }
}

/**
 * Appends a batch of usage events, exposures, and optional board-open signal to the ledger,
 * deduplicating rapid clicks, ignoring pre-reset entries, and enforcing the rolling retention window.
 */
export function appendUsageBatch(
  ledger: UsageLedger,
  batch: UsageBatchInput,
  options: { now?: number; epoch?: string; retentionDays?: number; maxEvents?: number } = {}
): UsageLedger {
  const now = options.now ?? Date.now()
  const epoch = options.epoch ?? PLUGIN_EPOCH
  const retentionDays = options.retentionDays ?? RETENTION_DAYS
  const maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS

  const activeDays: Record<string, ActiveDayRecord> = { ...ledger.activeDays }
  const events: UsageEvent[] = [...ledger.events]
  const exposures: Record<string, ExposureBucket> = { ...ledger.exposures }

  if (batch.boardOpened && batch.boardOpened.ts > ledger.resetBefore) {
    const day = toLocalDayKey(batch.boardOpened.ts)
    recordActiveDay(activeDays, day, batch.boardOpened.project, epoch, batch.boardOpened.ts, true)
  }

  for (const input of batch.events ?? []) {
    if (input.ts <= ledger.resetBefore) continue
    if (!isKnownFeatureId(input.featureId)) continue
    const day = toLocalDayKey(input.ts)
    const ev: UsageEvent = { ...input, day, epoch }
    const last = events[events.length - 1]
    if (isRapidDuplicate(last, ev)) continue
    events.push(ev)
    recordActiveDay(activeDays, day, input.project, epoch, input.ts, false)
  }

  for (const exp of batch.exposures ?? []) {
    if (exp.ts <= ledger.resetBefore) continue
    if (!isKnownFeatureId(exp.featureId)) continue
    const inc = exp.count ?? 1
    if (inc <= 0) continue
    const day = toLocalDayKey(exp.ts)
    const key = exposureKey(day, epoch, exp.project, exp.featureId)
    const existing = exposures[key]
    exposures[key] = existing
      ? { ...existing, count: existing.count + inc, lastTs: Math.max(existing.lastTs ?? 0, exp.ts) }
      : { day, epoch, project: exp.project, featureId: exp.featureId, count: inc, lastTs: exp.ts }
  }

  return pruneLedger(
    {
      version: 1,
      updatedAt: now,
      resetBefore: ledger.resetBefore,
      activeDays,
      events,
      exposures
    },
    now,
    retentionDays,
    maxEvents
  )
}

/**
 * Resets all recorded usage history up to `resetBeforeMs` and stores the watermark so
 * stale buffered batches cannot resurrect cleared records.
 */
export function applyUsageReset(ledger: UsageLedger, resetBeforeMs: number): UsageLedger {
  const cutoff = Math.max(ledger.resetBefore, resetBeforeMs)
  const cutoffDay = toLocalDayKey(cutoff)
  const events = ledger.events.filter((ev) => ev.ts > cutoff)

  const activeDays: Record<string, ActiveDayRecord> = {}
  for (const [day, rec] of Object.entries(ledger.activeDays)) {
    const survives = rec.lastTs !== undefined ? rec.lastTs > cutoff : day > cutoffDay
    if (survives) activeDays[day] = rec
  }
  for (const ev of events) {
    if (!activeDays[ev.day]) {
      recordActiveDay(activeDays, ev.day, ev.project, ev.epoch, ev.ts, false)
    }
  }

  const exposures: Record<string, ExposureBucket> = {}
  for (const [key, bucket] of Object.entries(ledger.exposures)) {
    const survives = bucket.lastTs !== undefined ? bucket.lastTs > cutoff : bucket.day > cutoffDay
    if (survives) exposures[key] = bucket
  }

  return {
    version: 1,
    updatedAt: Math.max(cutoff, ledger.updatedAt),
    resetBefore: cutoff,
    activeDays,
    events,
    exposures
  }
}
