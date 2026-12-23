import { findFeatureRootTask, isClosedStatus, isPlanningOnlyIssues } from './lfi-format'
import type { LfiFeature, LfiSnapshot, LfiStatus, LfiTask } from './protocol'

export type BoardStage = 'queue' | 'in-progress' | 'review'

export type LinkedSpecRef = {
  cardKey: string
  id: string
  title: string
}

export type BoardCard = {
  key: string
  kind: 'feature' | 'standalone'
  id: string
  title: string
  stage: BoardStage | 'done'
  done: boolean
  awaitingTasks: boolean
  isDiscussion: boolean
  readyForSpec: boolean
  manuallyClosed: boolean
  linkedSpecs: LinkedSpecRef[]
  stalled: boolean
  progress: { done: number; total: number } | null
  openTasks: LfiTask[]
  doneTasks: LfiTask[]
  specTask: LfiTask | null
  standaloneTask: LfiTask | null
  featureSlug: string | null
  updatedAt: number
  searchHaystack: string
}

export type BoardStageCounts = {
  queue: number
  inProgress: number
  review: number
  readyForSpec: number
  active: number
  done: number
  stalled: number
}

export const EMPTY_STAGE_COUNTS: BoardStageCounts = {
  queue: 0,
  inProgress: 0,
  review: 0,
  readyForSpec: 0,
  active: 0,
  done: 0,
  stalled: 0
}

export type BoardModel = {
  activeCards: BoardCard[]
  doneCards: BoardCard[]
  stageCounts: BoardStageCounts
}

const OPEN_STATUS_RANK: Record<LfiStatus, number> = {
  RUNNING: 0,
  READY: 1,
  BLOCKED: 2,
  SPEC: 3,
  DONE: 4,
  CANCELLED: 5
}

export function cardKeyForTask(task: LfiTask): string {
  return task.featureSlug ? `feature:${task.featureSlug}` : `task:${task.id}`
}

export function findCardByKey(model: BoardModel | null, key: string | null): BoardCard | null {
  if (!key || !model) return null
  return (
    model.activeCards.find((c) => c.key === key) ??
    model.doneCards.find((c) => c.key === key) ??
    null
  )
}

function sortOpenTasks(tasks: LfiTask[]): LfiTask[] {
  return [...tasks].sort((a, b) => {
    const rankDiff = OPEN_STATUS_RANK[a.status] - OPEN_STATUS_RANK[b.status]
    if (rankDiff !== 0) return rankDiff
    return a.num - b.num
  })
}

function sortDoneTasks(tasks: LfiTask[]): LfiTask[] {
  return [...tasks].sort((a, b) => a.num - b.num)
}

function buildSearchHaystack(parts: Array<string | null | undefined>, tasks: LfiTask[]): string {
  const tokens: string[] = []
  for (const part of parts) {
    if (part) tokens.push(part)
  }
  for (const task of tasks) {
    tokens.push(task.id, task.title, task.slug)
  }
  return tokens.join(' ').toLowerCase()
}

function buildLinkedSpecsIndex(
  features: LfiFeature[],
  tasksByFeature: Map<string, LfiTask[]>
): Map<string, LinkedSpecRef[]> {
  const index = new Map<string, LinkedSpecRef[]>()
  for (const feature of features) {
    if (feature.isMap || feature.sourceMapIds.length === 0) continue
    const featureTasks = tasksByFeature.get(feature.slug) ?? []
    const issues = featureTasks.filter((t) => !t.isFeatureRoot)
    if (isPlanningOnlyIssues(issues)) continue
    const specTask = findFeatureRootTask(featureTasks)
    const id = specTask?.id ?? feature.specId ?? feature.slug
    const ref: LinkedSpecRef = {
      cardKey: `feature:${feature.slug}`,
      id,
      title: feature.title
    }
    for (const rawMapId of feature.sourceMapIds) {
      const mapId = rawMapId.toUpperCase()
      const list = index.get(mapId) ?? []
      if (!list.some((item) => item.cardKey === ref.cardKey)) list.push(ref)
      index.set(mapId, list)
    }
  }
  return index
}

function buildFeatureCard(
  feature: LfiFeature,
  featureTasks: LfiTask[],
  linkedSpecsByMapId: Map<string, LinkedSpecRef[]>
): BoardCard {
  const specTask = findFeatureRootTask(featureTasks)
  const issues = featureTasks.filter((t) => !t.isFeatureRoot)
  const nonCancelled = issues.filter((t) => t.status !== 'CANCELLED')
  const openTasks = sortOpenTasks(nonCancelled.filter((t) => t.status !== 'DONE'))
  const doneTasks = sortDoneTasks(issues.filter((t) => isClosedStatus(t.status)))
  const doneCount = nonCancelled.filter((t) => t.status === 'DONE').length
  const totalCount = nonCancelled.length

  const id = specTask?.id ?? feature.specId ?? issues[0]?.id ?? feature.slug
  const key = `feature:${feature.slug}`
  const isDiscussion = feature.isMap || isPlanningOnlyIssues(issues)
  const linkedSpecs = isDiscussion ? linkedSpecsByMapId.get(id.toUpperCase()) ?? [] : []
  const rootClosed =
    isDiscussion && (feature.rootClosed || (specTask !== null && isClosedStatus(specTask.status)))
  const allIssuesClosed = issues.length > 0 && openTasks.length === 0
  const allCancelled = allIssuesClosed && doneCount === 0
  const autoClosedBySpec = allIssuesClosed && linkedSpecs.length > 0

  const isDone = isDiscussion
    ? rootClosed || allCancelled || autoClosedBySpec
    : feature.done || allIssuesClosed
  const readyForSpec = !isDone && isDiscussion && allIssuesClosed && doneCount > 0
  const manuallyClosed = isDone && rootClosed && !autoClosedBySpec && !allCancelled

  const searchHaystack = buildSearchHaystack(
    [
      id,
      feature.title,
      feature.slug,
      isDiscussion ? 'обсуждение' : null,
      readyForSpec ? 'пора в спеку' : null
    ],
    featureTasks
  )

  let stage: BoardStage | 'done' = 'done'
  let awaitingTasks = false
  let stalled = false

  if (!isDone) {
    if (readyForSpec) {
      stage = 'in-progress'
    } else if (openTasks.length === 0) {
      stage = 'queue'
      awaitingTasks = true
    } else {
      const ownIds = new Set(featureTasks.map((t) => t.id))
      const allOpenBlocked = openTasks.every((t) => t.status === 'BLOCKED')
      const hasExternalBlocker = openTasks.some((t) =>
        t.openBlockers.some((blockerId) => !ownIds.has(blockerId))
      )
      stalled = allOpenBlocked || hasExternalBlocker

      if (!isDiscussion && openTasks.every((t) => t.type === 'check')) {
        stage = 'review'
      } else if (openTasks.some((t) => t.status === 'RUNNING') || doneCount > 0) {
        stage = 'in-progress'
      } else {
        stage = 'queue'
      }
    }
  }

  return {
    key,
    kind: 'feature',
    id,
    title: feature.title,
    stage,
    done: isDone,
    awaitingTasks,
    isDiscussion,
    readyForSpec,
    manuallyClosed,
    linkedSpecs,
    stalled,
    progress: totalCount > 0 ? { done: doneCount, total: totalCount } : null,
    openTasks,
    doneTasks,
    specTask,
    standaloneTask: null,
    featureSlug: feature.slug,
    updatedAt: feature.updatedAt,
    searchHaystack
  }
}

function buildStandaloneCard(task: LfiTask): BoardCard {
  const closed = isClosedStatus(task.status)
  let stage: BoardStage | 'done' = 'done'
  if (!closed) {
    if (task.type === 'check') stage = 'review'
    else if (task.status === 'RUNNING') stage = 'in-progress'
    else stage = 'queue'
  }

  return {
    key: cardKeyForTask(task),
    kind: 'standalone',
    id: task.id,
    title: task.title,
    stage,
    done: closed,
    awaitingTasks: false,
    isDiscussion: false,
    readyForSpec: false,
    manuallyClosed: false,
    linkedSpecs: [],
    stalled: !closed && task.status === 'BLOCKED',
    progress: null,
    openTasks: closed ? [] : [task],
    doneTasks: closed ? [task] : [],
    specTask: task,
    standaloneTask: task,
    featureSlug: null,
    updatedAt: task.updatedAt,
    searchHaystack: buildSearchHaystack([task.id, task.title, task.slug], [task])
  }
}

function activeCardSortRank(card: BoardCard): number {
  if (card.readyForSpec) return 0
  if (card.awaitingTasks) return 2
  return 1
}

function sortActiveCards(cards: BoardCard[]): BoardCard[] {
  return [...cards].sort((a, b) => {
    const rankDiff = activeCardSortRank(a) - activeCardSortRank(b)
    if (rankDiff !== 0) return rankDiff
    return b.updatedAt - a.updatedAt
  })
}

/**
 * Projects a raw `.scratch/` snapshot into board cards grouped by human stages:
 * `queue` (not started / awaiting task breakdown), `in-progress` (running, partially done,
 * or completed discussion awaiting spec creation), `review` (only `check` tasks remain),
 * and `done` (completed dev features, standalone tasks, and linked/manually closed discussions).
 */
export function buildBoardModel(snapshot: LfiSnapshot): BoardModel {
  const tasksByFeature = new Map<string, LfiTask[]>()
  const standaloneTasks: LfiTask[] = []

  for (const task of snapshot.tasks) {
    if (task.featureSlug) {
      const list = tasksByFeature.get(task.featureSlug) ?? []
      list.push(task)
      tasksByFeature.set(task.featureSlug, list)
    } else {
      standaloneTasks.push(task)
    }
  }

  const linkedSpecsByMapId = buildLinkedSpecsIndex(snapshot.features, tasksByFeature)

  const allCards: BoardCard[] = []
  for (const feature of snapshot.features) {
    const featureTasks = tasksByFeature.get(feature.slug) ?? []
    allCards.push(buildFeatureCard(feature, featureTasks, linkedSpecsByMapId))
  }
  for (const task of standaloneTasks) {
    allCards.push(buildStandaloneCard(task))
  }

  const activeCards = sortActiveCards(allCards.filter((c) => !c.done))
  const doneCards = allCards.filter((c) => c.done).sort((a, b) => b.updatedAt - a.updatedAt)

  const stageCounts: BoardStageCounts = {
    ...EMPTY_STAGE_COUNTS,
    active: activeCards.length,
    done: doneCards.length
  }

  for (const card of activeCards) {
    if (card.stage === 'queue') stageCounts.queue += 1
    else if (card.stage === 'in-progress') stageCounts.inProgress += 1
    else if (card.stage === 'review') stageCounts.review += 1
    if (card.readyForSpec) stageCounts.readyForSpec += 1
    if (card.stalled) stageCounts.stalled += 1
  }

  return { activeCards, doneCards, stageCounts }
}

/**
 * Matches cards against a free-text query across the card's title, ID, slug,
 * linked specs, and every nested subtask ID/title.
 */
export function filterBoardCards(cards: BoardCard[], search: string): BoardCard[] {
  const query = search.trim().toLowerCase()
  if (!query) return cards
  return cards.filter((card) => card.searchHaystack.includes(query))
}

/**
 * Computes the Orca status bar label, tone, and tooltip from the same board
 * stage projection shown in the UI.
 */
export function formatStatusBarSummary(snapshot: LfiSnapshot): {
  text: string
  tone: 'neutral' | 'accent' | 'warning'
  tooltip: string
} {
  if (!snapshot.hasScratch) {
    return {
      text: 'Задачи',
      tone: 'neutral',
      tooltip: 'Открыть локальные задачи LFI (.scratch)'
    }
  }

  const { stageCounts } = buildBoardModel(snapshot)
  const parts: string[] = []
  if (stageCounts.inProgress > 0) parts.push(`${stageCounts.inProgress} в работе`)
  if (stageCounts.review > 0) parts.push(`${stageCounts.review} на проверке`)
  if (parts.length === 0 && stageCounts.queue > 0) parts.push(`${stageCounts.queue} в очереди`)

  const text =
    parts.length > 0 ? `Задачи · ${parts.join(' · ')}` : `Задачи · ${stageCounts.done} готово`

  let tone: 'neutral' | 'accent' | 'warning' = 'neutral'
  if (stageCounts.stalled > 0) tone = 'warning'
  else if (stageCounts.inProgress > 0 || stageCounts.review > 0) tone = 'accent'

  const readyHint =
    stageCounts.readyForSpec > 0 ? ` (из них ${stageCounts.readyForSpec} пора в спеку)` : ''
  const tooltip =
    `LFI (.scratch): в работе ${stageCounts.inProgress}${readyHint}, ` +
    `на проверке ${stageCounts.review}, в очереди ${stageCounts.queue}, ` +
    `выполнено ${stageCounts.done}`

  return { text, tone, tooltip }
}

/**
 * Maps a drag-and-drop column target for a standalone task to a valid `.scratch/` status,
 * returning `null` when the task's type pins it to another column (e.g. `check` stays in `review`).
 */
export function stageToStandaloneStatus(task: LfiTask, targetStage: BoardStage): LfiStatus | null {
  if (task.type === 'check') return null
  if (targetStage === 'queue') return 'READY'
  if (targetStage === 'in-progress') return 'RUNNING'
  return null
}
