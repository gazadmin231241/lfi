import {
  MATURITY_ACTIVE_DAYS,
  PLUGIN_EPOCH,
  type FeatureCategory,
  type FeatureRegistryEntry,
  type FeatureReviewStatus,
  type FeatureSurface
} from './lfi-feature-registry'
import { toLocalDayKey, type FrictionKind, type UsageEvent, type UsageLedger } from './lfi-usage'

export type FeatureAuditBucket =
  | 'active'
  | 'removal_candidate'
  | 'no_occasion'
  | 'too_early'
  | 'emergency_unused'
  | 'pinned'
  | 'snoozed'
  | 'snooze_expired'
  | 'removed'

export type FeatureAuditRow = {
  id: string
  label: string
  surface: FeatureSurface
  category: FeatureCategory
  addedAt: string
  reviewStatus: FeatureReviewStatus
  snoozeUntil?: string
  reviewNote?: string
  uses: number
  usesCurrentEpoch: number
  activeDaysUsed: number
  exposures: number
  activeDaysSinceAdded: number
  bucket: FeatureAuditBucket
}

export type FrictionHotspot = {
  frictionKind: FrictionKind
  featureId: string
  detail: string | null
  count: number
  days: number
  sampleTaskIds: string[]
}

export type RepeatedCardVisit = {
  taskId: string
  maxOpensInDay: number
  totalOpens: number
  peakDay: string
}

export type EpochStats = {
  epoch: string
  activeDays: number
  actions: number
  frictions: number
  actionsPerDay: number
  frictionsPerDay: number
}

export type ProjectStats = {
  project: string
  activeDays: number
  actions: number
  frictions: number
}

export type UsageAuditReport = {
  generatedAt: string
  projectFilter: string | null
  maturityActiveDays: number
  totalActiveDays: number
  firstActiveDay: string | null
  lastActiveDay: string | null
  totalActions: number
  totalFrictions: number
  projects: ProjectStats[]
  features: FeatureAuditRow[]
  frictionHotspots: FrictionHotspot[]
  repeatedCardVisits: RepeatedCardVisit[]
  epochComparison: {
    current: EpochStats
    previous: EpochStats | null
  } | null
}

export { formatUsageAuditMarkdown } from './lfi-usage-format'

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function classifyFeatureBucket(
  entry: FeatureRegistryEntry,
  stats: { uses: number; exposures: number; activeDaysSinceAdded: number },
  today: string,
  maturityActiveDays: number
): FeatureAuditBucket {
  if (entry.reviewStatus === 'removed') return 'removed'
  if (stats.uses > 0) return 'active'
  if (entry.reviewStatus === 'pinned') return 'pinned'
  if (entry.reviewStatus === 'snoozed') {
    if (entry.snoozeUntil && entry.snoozeUntil <= today) {
      return stats.exposures > 0 ? 'snooze_expired' : 'no_occasion'
    }
    return 'snoozed'
  }
  if (entry.category === 'emergency') return 'emergency_unused'
  if (stats.activeDaysSinceAdded < maturityActiveDays) return 'too_early'
  if (stats.exposures === 0) return 'no_occasion'
  return 'removal_candidate'
}

function collectEpochStats(
  activeDays: Array<[string, { epochs: string[] }]>,
  events: readonly UsageEvent[],
  epoch: string
): EpochStats {
  const days = new Set<string>()
  for (const [day, rec] of activeDays) {
    if (rec.epochs.includes(epoch)) days.add(day)
  }
  let actions = 0
  let frictions = 0
  for (const ev of events) {
    if (ev.epoch !== epoch) continue
    days.add(ev.day)
    if (ev.kind === 'action') actions += 1
    else frictions += 1
  }
  const activeDayCount = days.size
  return {
    epoch,
    activeDays: activeDayCount,
    actions,
    frictions,
    actionsPerDay: activeDayCount > 0 ? round1(actions / activeDayCount) : 0,
    frictionsPerDay: activeDayCount > 0 ? round1(frictions / activeDayCount) : 0
  }
}

/**
 * Builds a structured usage audit report combining the cross-project ledger with the canonical
 * feature registry, distinguishing mature zero-use removal candidates from fresh, unexposed,
 * emergency, pinned, and snoozed features.
 */
export function buildUsageAuditReport(
  ledger: UsageLedger,
  registry: readonly FeatureRegistryEntry[],
  options: {
    now?: number
    currentEpoch?: string
    project?: string | null
    maturityActiveDays?: number
    repeatedCardThreshold?: number
  } = {}
): UsageAuditReport {
  const now = options.now ?? Date.now()
  const today = toLocalDayKey(now)
  const currentEpoch = options.currentEpoch ?? PLUGIN_EPOCH
  const projectFilter = options.project ?? null
  const maturityActiveDays = options.maturityActiveDays ?? MATURITY_ACTIVE_DAYS
  const repeatedThreshold = options.repeatedCardThreshold ?? 5

  const filteredActiveDays = Object.entries(ledger.activeDays)
    .filter(([, rec]) => !projectFilter || rec.projects.includes(projectFilter))
    .sort(([a], [b]) => a.localeCompare(b))
  const activeDayKeys = filteredActiveDays.map(([day]) => day)

  const events = ledger.events.filter((ev) => !projectFilter || ev.project === projectFilter)
  const exposures = Object.values(ledger.exposures).filter(
    (exp) => !projectFilter || exp.project === projectFilter
  )

  const actions = events.filter((ev) => ev.kind === 'action')
  const frictions = events.filter((ev) => ev.kind === 'friction')

  // Per-project breakdown
  const projectMap = new Map<string, { days: Set<string>; actions: number; frictions: number }>()
  for (const [day, rec] of filteredActiveDays) {
    for (const proj of rec.projects) {
      if (projectFilter && proj !== projectFilter) continue
      const entry = projectMap.get(proj) ?? { days: new Set<string>(), actions: 0, frictions: 0 }
      entry.days.add(day)
      projectMap.set(proj, entry)
    }
  }
  for (const ev of events) {
    const entry = projectMap.get(ev.project) ?? { days: new Set<string>(), actions: 0, frictions: 0 }
    entry.days.add(ev.day)
    if (ev.kind === 'action') entry.actions += 1
    else entry.frictions += 1
    projectMap.set(ev.project, entry)
  }
  const projects: ProjectStats[] = Array.from(projectMap.entries())
    .map(([project, st]) => ({
      project,
      activeDays: st.days.size,
      actions: st.actions,
      frictions: st.frictions
    }))
    .sort((a, b) => b.actions - a.actions)

  // Feature stats
  const usesByFeature = new Map<string, { total: number; currentEpoch: number; days: Set<string> }>()
  for (const ev of actions) {
    const st = usesByFeature.get(ev.featureId) ?? { total: 0, currentEpoch: 0, days: new Set() }
    st.total += 1
    if (ev.epoch === currentEpoch) st.currentEpoch += 1
    st.days.add(ev.day)
    usesByFeature.set(ev.featureId, st)
  }

  const exposuresByFeature = new Map<string, number>()
  for (const exp of exposures) {
    exposuresByFeature.set(exp.featureId, (exposuresByFeature.get(exp.featureId) ?? 0) + exp.count)
  }

  const features: FeatureAuditRow[] = registry.map((entry) => {
    const u = usesByFeature.get(entry.id)
    const uses = u?.total ?? 0
    const usesCurrentEpoch = u?.currentEpoch ?? 0
    const activeDaysUsed = u?.days.size ?? 0
    const expCount = exposuresByFeature.get(entry.id) ?? 0
    const activeDaysSinceAdded = activeDayKeys.filter((d) => d >= entry.addedAt).length
    const bucket = classifyFeatureBucket(
      entry,
      { uses, exposures: expCount, activeDaysSinceAdded },
      today,
      maturityActiveDays
    )
    return {
      id: entry.id,
      label: entry.label,
      surface: entry.surface,
      category: entry.category,
      addedAt: entry.addedAt,
      reviewStatus: entry.reviewStatus,
      ...(entry.snoozeUntil ? { snoozeUntil: entry.snoozeUntil } : {}),
      ...(entry.reviewNote ? { reviewNote: entry.reviewNote } : {}),
      uses,
      usesCurrentEpoch,
      activeDaysUsed,
      exposures: expCount,
      activeDaysSinceAdded,
      bucket
    }
  })

  // Friction hotspots
  const frictionGroups = new Map<
    string,
    { frictionKind: FrictionKind; featureId: string; detail: string | null; count: number; days: Set<string>; tasks: Set<string> }
  >()
  for (const ev of frictions) {
    const kind = ev.frictionKind ?? 'action_error'
    const detail = ev.detail ?? null
    const key = `${kind}|${ev.featureId}|${detail ?? ''}`
    const g = frictionGroups.get(key) ?? {
      frictionKind: kind,
      featureId: ev.featureId,
      detail,
      count: 0,
      days: new Set<string>(),
      tasks: new Set<string>()
    }
    g.count += 1
    g.days.add(ev.day)
    if (ev.taskId) g.tasks.add(ev.taskId)
    frictionGroups.set(key, g)
  }
  const frictionHotspots: FrictionHotspot[] = Array.from(frictionGroups.values())
    .map((g) => ({
      frictionKind: g.frictionKind,
      featureId: g.featureId,
      detail: g.detail,
      count: g.count,
      days: g.days.size,
      sampleTaskIds: Array.from(g.tasks).slice(0, 5)
    }))
    .sort((a, b) => b.count - a.count)

  // Repeated card visits (>= threshold opens of same taskId in one active day)
  const cardDayCounts = new Map<string, Map<string, number>>()
  for (const ev of actions) {
    if (ev.featureId !== 'card_open' || !ev.taskId) continue
    const perDay = cardDayCounts.get(ev.taskId) ?? new Map<string, number>()
    perDay.set(ev.day, (perDay.get(ev.day) ?? 0) + 1)
    cardDayCounts.set(ev.taskId, perDay)
  }
  const repeatedCardVisits: RepeatedCardVisit[] = []
  for (const [taskId, perDay] of cardDayCounts.entries()) {
    let maxOpensInDay = 0
    let peakDay = ''
    let totalOpens = 0
    for (const [day, count] of perDay.entries()) {
      totalOpens += count
      if (count > maxOpensInDay) {
        maxOpensInDay = count
        peakDay = day
      }
    }
    if (maxOpensInDay >= repeatedThreshold) {
      repeatedCardVisits.push({ taskId, maxOpensInDay, totalOpens, peakDay })
    }
  }
  repeatedCardVisits.sort((a, b) => b.maxOpensInDay - a.maxOpensInDay || b.totalOpens - a.totalOpens)

  // Epoch comparison (current vs most recent previous epoch seen in ledger)
  const seenEpochs: string[] = []
  for (const [, rec] of filteredActiveDays) {
    for (const ep of rec.epochs) {
      if (!seenEpochs.includes(ep)) seenEpochs.push(ep)
    }
  }
  for (const ev of events) {
    if (!seenEpochs.includes(ev.epoch)) seenEpochs.push(ev.epoch)
  }
  const prevEpochs = seenEpochs.filter((ep) => ep !== currentEpoch)
  const previousEpoch = prevEpochs.length > 0 ? prevEpochs[prevEpochs.length - 1] : null
  const epochComparison =
    seenEpochs.length > 0
      ? {
          current: collectEpochStats(filteredActiveDays, events, currentEpoch),
          previous: previousEpoch ? collectEpochStats(filteredActiveDays, events, previousEpoch) : null
        }
      : null

  return {
    generatedAt: today,
    projectFilter,
    maturityActiveDays,
    totalActiveDays: activeDayKeys.length,
    firstActiveDay: activeDayKeys[0] ?? null,
    lastActiveDay: activeDayKeys[activeDayKeys.length - 1] ?? null,
    totalActions: actions.length,
    totalFrictions: frictions.length,
    projects,
    features,
    frictionHotspots,
    repeatedCardVisits,
    epochComparison
  }
}
