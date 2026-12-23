import type { BoardCard } from './board-model'
import { isClosedStatus, isPlanningDocType } from './lfi-format'
import type { AgentLaunchKind, LaunchKind, LfiSnapshot, LfiTask, RunStatus } from './protocol'

export {
  LFI_RUN_TERMINAL_TITLE,
  extractTerminalReplySummary,
  parseLfiRunTerminalOutput,
  parseOrcaTabsFromLayouts,
  type ParsedLfiRunOutput
} from './lfi-run-output'

export const SHARED_AGENTS_TAB_TITLE = 'Агенты LFI'

const ACTIVE_RUN_STATUSES = new Set<RunStatus>(['starting', 'running', 'waiting'])
const CODE_RUN_KINDS = new Set<LaunchKind>(['implement', 'lfi-run'])

/** Returns true while a tracked run is still in progress or awaiting user input. */
export function isActiveRunStatus(status: RunStatus): boolean {
  return ACTIVE_RUN_STATUSES.has(status)
}

/** Returns true for code-modifying run kinds (`implement`, `lfi-run`) covered by the workspace lock. */
export function isCodeRunKind(kind: LaunchKind): boolean {
  return CODE_RUN_KINDS.has(kind)
}

export type LaunchDescriptor = {
  kind: AgentLaunchKind
  label: string
  compactLabel?: string
  tooltip: string
  taskId: string
  taskPath: string
  mapPath: string | null
  specPath: string | null
  title: string
}

export type LfiRunPickerGroup = {
  key: string
  specId: string | null
  title: string
  isStandalone: boolean
  tasks: LfiTask[]
}

export type MissingBlockerWarning = {
  taskId: string
  missingBlockers: string[]
}

const LFI_ID_RE = /^LFI-\d+$/
const SAFE_RUN_ID_RE = /^[a-zA-Z0-9_-]+$/

/**
 * Returns true for browser-verification checklists (`Type: check` with `browser-check-*` slug),
 * excluding non-browser manual checks such as production checks (`prod-check-*`).
 */
export function isBrowserCheckTask(task: LfiTask): boolean {
  return task.type === 'check' && task.slug.toLowerCase().startsWith('browser-check-')
}

/**
 * Resolves the top-level launch button shown inside a card drawer header/callout:
 * active discussion -> `/wayfinder`, ready-for-spec -> `/wayfinder` wrap-up,
 * review card with browser checks -> `/browser-check`, standalone open task -> `/implement` or `/browser-check`.
 */
export function getCardLaunchAction(card: BoardCard): LaunchDescriptor | null {
  if (card.done) return null

  if (card.kind === 'standalone' && card.standaloneTask) {
    const task = card.standaloneTask
    if (task.type === 'task') {
      return {
        kind: 'implement',
        label: 'Выполнить',
        tooltip: 'Запустить /implement для этой задачи в Antigravity',
        taskId: task.id,
        taskPath: task.relativePath,
        mapPath: null,
        specPath: null,
        title: task.title
      }
    }
    if (isBrowserCheckTask(task)) {
      return {
        kind: 'browser-check',
        label: 'Проверить в браузере',
        compactLabel: 'Проверить',
        tooltip: 'Запустить /browser-check для этого листа в Antigravity',
        taskId: task.id,
        taskPath: task.relativePath,
        mapPath: null,
        specPath: null,
        title: task.title
      }
    }
    return null
  }

  if (card.isDiscussion && card.specTask) {
    if (card.readyForSpec) {
      return {
        kind: 'wayfinder-spec',
        label: 'Завершить и собрать спеку',
        tooltip: 'Запустить /wayfinder по карте для проверки готовности и сборки спеки/задач',
        taskId: card.id,
        taskPath: card.specTask.relativePath,
        mapPath: card.specTask.relativePath,
        specPath: null,
        title: card.title
      }
    }
    return {
      kind: 'wayfinder',
      label: 'Обсудить',
      tooltip: 'Запустить /wayfinder по этой карте в Antigravity',
      taskId: card.id,
      taskPath: card.specTask.relativePath,
      mapPath: card.specTask.relativePath,
      specPath: null,
      title: card.title
    }
  }

  if (card.stage === 'review' && card.specTask) {
    const readyBrowserChecks = card.openTasks.filter((t) => isBrowserCheckTask(t))
    if (readyBrowserChecks.length > 0) {
      return {
        kind: 'browser-check',
        label: 'Проверить в браузере',
        compactLabel: 'Проверить',
        tooltip: 'Запустить /browser-check по всем готовым браузерным листам этой спеки',
        taskId: card.id,
        taskPath: card.specTask.relativePath,
        mapPath: null,
        specPath: card.specTask.relativePath,
        title: card.title
      }
    }
  }

  return null
}

/**
 * Resolves the per-subtask launch button inside a feature drawer row or inline preview.
 */
export function getSubtaskLaunchAction(card: BoardCard, task: LfiTask): LaunchDescriptor | null {
  if (isClosedStatus(task.status)) return null

  if (task.type === 'task') {
    const specPath = !card.isDiscussion && card.specTask ? card.specTask.relativePath : null
    return {
      kind: 'implement',
      label: 'Выполнить',
      tooltip: 'Запустить /implement для этой подзадачи в Antigravity',
      taskId: task.id,
      taskPath: task.relativePath,
      mapPath: null,
      specPath,
      title: task.title
    }
  }

  if (isBrowserCheckTask(task)) {
    return {
      kind: 'browser-check',
      label: 'Проверить в браузере',
      compactLabel: 'Проверить',
      tooltip: 'Запустить /browser-check для этого листа проверки в Antigravity',
      taskId: task.id,
      taskPath: task.relativePath,
      mapPath: null,
      specPath: card.specTask?.relativePath ?? null,
      title: task.title
    }
  }

  if (isPlanningDocType(task.type) && card.specTask) {
    return {
      kind: 'wayfinder',
      label: 'Обсудить',
      tooltip: 'Запустить /wayfinder по этому билету карты в Antigravity',
      taskId: task.id,
      taskPath: task.relativePath,
      mapPath: card.specTask.relativePath,
      specPath: null,
      title: task.title
    }
  }

  return null
}

/**
 * Builds the exact single-line Antigravity slash-command prompt for each agreed launch kind.
 */
export function buildAgentPrompt(input: {
  kind: AgentLaunchKind
  taskId: string
  taskPath: string
  mapPath?: string | null
  specPath?: string | null
}): string {
  const { kind, taskId, taskPath, mapPath, specPath } = input
  if (kind === 'wayfinder-spec') {
    const targetMap = mapPath || taskPath
    return (
      `/wayfinder ${targetMap} — все билеты карты закрыты; давай проверим, готовы ли мы завершить ` +
      'обсуждение, и если готовы — соберём спецификацию (/to-spec) и разобьём её на задачи (/to-tickets).'
    )
  }
  if (kind === 'wayfinder') {
    if (mapPath && mapPath !== taskPath) {
      return (
        `/wayfinder ${mapPath} — разбери конкретный билет ${taskId} (${taskPath}) ` +
        'и зафиксируй итог в карте.'
      )
    }
    return `/wayfinder ${taskPath}`
  }
  if (kind === 'browser-check') {
    return `/browser-check ${taskPath}`
  }
  return specPath ? `/implement ${taskPath} (спецификация: ${specPath})` : `/implement ${taskPath}`
}

export function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

/**
 * Builds the shell command used when opening Antigravity interactively inside an Orca split pane.
 */
export function buildAgySplitCommand(prompt: string): string {
  const cleanPrompt = prompt.replace(/[\r\n]+/g, ' ').trim()
  return `agy -i ${shellSingleQuote(cleanPrompt)}`
}

/**
 * Builds the `lfi run` shell command with strict `LFI-N` validation and start/exit markers
 * so a reusable background terminal can isolate output per run and report exact exit codes.
 */
export function buildLfiRunCommand(taskIds: readonly string[], runId: string): string {
  if (taskIds.length === 0) throw new Error('Не выбрано ни одной задачи для lfi run')
  if (!SAFE_RUN_ID_RE.test(runId)) throw new Error('Некорректный идентификатор запуска')
  const normalizedIds: string[] = []
  const seen = new Set<string>()
  for (const raw of taskIds) {
    const id = raw.trim().toUpperCase()
    if (!LFI_ID_RE.test(id)) throw new Error(`Некорректный номер задачи: ${raw}`)
    if (!seen.has(id)) {
      seen.add(id)
      normalizedIds.push(id)
    }
  }
  return (
    `printf '\\n[LFI-BOARD:START:%s]\\n' '${runId}' && ` +
    `lfi run ${normalizedIds.join(' ')}; ` +
    `printf '\\n[LFI-BOARD:EXIT:%s:%s]\\n' '${runId}' "$?"`
  )
}

/**
 * Groups all open executable (`Type: task`) documents into spec accordion groups plus a
 * standalone group for tasks outside feature directories.
 */
export function buildLfiRunPickerGroups(snapshot: LfiSnapshot): LfiRunPickerGroup[] {
  const byFeature = new Map<string, LfiTask[]>()
  const standalone: LfiTask[] = []

  for (const task of snapshot.tasks) {
    if (task.isFeatureRoot || task.type !== 'task' || isClosedStatus(task.status) || task.featureDone) {
      continue
    }
    if (task.featureSlug) {
      const list = byFeature.get(task.featureSlug) ?? []
      list.push(task)
      byFeature.set(task.featureSlug, list)
    } else {
      standalone.push(task)
    }
  }

  const groups: LfiRunPickerGroup[] = []
  for (const feature of snapshot.features) {
    if (feature.done) continue
    const list = byFeature.get(feature.slug)
    if (!list || list.length === 0) continue
    list.sort((a, b) => a.num - b.num)
    groups.push({
      key: `feature:${feature.slug}`,
      specId: feature.specId,
      title: feature.title,
      isStandalone: false,
      tasks: list
    })
  }

  if (standalone.length > 0) {
    standalone.sort((a, b) => a.num - b.num)
    groups.push({
      key: 'standalone',
      specId: null,
      title: 'Отдельные задачи',
      isStandalone: true,
      tasks: standalone
    })
  }

  return groups
}

/**
 * Finds selected tasks whose open blockers are not included in the current selection.
 */
export function findMissingBlockers(
  selectedIds: ReadonlySet<string>,
  groups: readonly LfiRunPickerGroup[]
): MissingBlockerWarning[] {
  const warnings: MissingBlockerWarning[] = []
  for (const group of groups) {
    for (const task of group.tasks) {
      if (!selectedIds.has(task.id) || task.openBlockers.length === 0) continue
      const missing = task.openBlockers.filter((id) => !selectedIds.has(id))
      if (missing.length > 0) warnings.push({ taskId: task.id, missingBlockers: missing })
    }
  }
  return warnings
}
