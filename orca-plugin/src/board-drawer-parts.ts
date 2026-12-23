import { renderMarkdownSafe } from './board-markdown'
import {
  ICON_CLOSE,
  ICON_EXTERNAL_FILE,
  STATUS_META,
  el,
  makeIdWithCopy,
  makeLaunchButton,
  makeSvgIcon
} from './board-meta'
import type { BoardCard } from './board-model'
import { getSubtaskLaunchAction, type LaunchDescriptor } from './lfi-launch'
import type { DisabledReason } from './lfi-usage'
import type { LfiStatus, LfiTask } from './protocol'

const ICON_BACK = 'M19 12H5M12 19l-7-7 7-7'
const ICON_CHECK = 'M5 13l4 4L19 7'
const ICON_MINUS = 'M5 12h14'

export type DocState = {
  content: string | null
  loading: boolean
}

export type OpenFileSource = 'card' | 'drawer' | 'subtask'

export type SubtaskRowCallbacks = {
  codeRunBusyLabel: string | null
  onPreviewTask: (task: LfiTask | null) => void
  onOpenFile: (task: LfiTask, source: OpenFileSource) => void
  onCopyPath: (relativePath: string) => void
  onLaunchAction: (action: LaunchDescriptor) => void
  onDisabledLaunchClick?: (action: LaunchDescriptor, reason: DisabledReason) => void
}

/**
 * Renders a compact read-only status pill (`● Очередь`, `● В работе`, `● Готово`, etc.)
 * for task preview and standalone task headers.
 */
export function makeStatusBadge(status: LfiStatus): HTMLElement {
  const meta = STATUS_META[status]
  const dot = el('span', { className: 'status-dot status-dot-sm' })
  dot.style.background = meta.color
  return el('span', { className: 'pill status-badge' }, [dot, meta.label])
}

function makeSubtaskIndicator(status: LfiStatus): HTMLElement {
  const meta = STATUS_META[status]
  if (status === 'DONE') {
    return el(
      'span',
      { className: 'subtask-indicator is-done', title: meta.label },
      [makeSvgIcon(ICON_CHECK, 13)]
    )
  }
  if (status === 'CANCELLED') {
    return el(
      'span',
      { className: 'subtask-indicator is-cancelled', title: meta.label },
      [makeSvgIcon(ICON_MINUS, 12)]
    )
  }
  const dot = el('span', { className: 'status-dot' })
  dot.style.background = meta.color
  return el('span', { className: 'subtask-indicator', title: meta.label }, [dot])
}

/**
 * Renders a scrollable `.drawer-body` markdown pane tagged with `data-scroll-key` so full
 * DOM re-renders preserve the reader's scroll position. Accepts an optional scrollable header
 * block placed above the markdown body and strips a matching opening `# H1` to avoid duplicates.
 */
export function renderMarkdownPane(
  doc: DocState,
  loadingText: string,
  emptyText: string,
  scrollKey: string,
  options?: {
    omitHeadingTitle?: string | null
    header?: HTMLElement | null
  }
): HTMLElement {
  const body = el('div', { className: 'drawer-body' })
  body.dataset.scrollKey = scrollKey
  if (options?.header) body.append(options.header)
  if (doc.loading) body.append(el('div', { className: 'empty-state', text: loadingText }))
  else if (doc.content !== null) {
    body.append(renderMarkdownSafe(doc.content, { omitHeadingTitle: options?.omitHeadingTitle }))
  } else {
    body.append(el('div', { className: 'empty-state', text: emptyText }))
  }
  return body
}

export function makeBlockerRow(
  task: LfiTask,
  onSelectBlockerById: (taskId: string) => void
): HTMLElement | null {
  if (task.blockedBy.length === 0) return null
  const chips = task.blockedBy.map((id) => {
    const isOpen = task.openBlockers.includes(id)
    const chip = el('button', {
      className: `pill pill-mono prop-link${isOpen ? ' pill-warn' : ''}`,
      type: 'button',
      text: id,
      title: isOpen ? 'Блокер ещё открыт — перейти' : 'Блокер закрыт — перейти'
    })
    chip.addEventListener('click', () => onSelectBlockerById(id))
    return chip
  })
  return el('div', { className: 'drawer-blockers' }, [
    el('span', { className: 'prop-label', text: 'Зависит от:' }),
    ...chips
  ])
}

export function formatDoneSectionHeader(doneTasks: LfiTask[]): string {
  const doneCount = doneTasks.filter((t) => t.status === 'DONE').length
  const cancelledCount = doneTasks.filter((t) => t.status === 'CANCELLED').length
  if (doneCount > 0 && cancelledCount > 0) {
    return `Выполнено (${doneCount}) · Отменено (${cancelledCount})`
  }
  if (cancelledCount > 0) return `Отменено (${cancelledCount})`
  return `Выполнено (${doneCount})`
}

export function renderSubtaskRow(
  card: BoardCard,
  task: LfiTask,
  isDoneSection: boolean,
  cb: SubtaskRowCallbacks
): HTMLElement {
  const isCancelled = task.status === 'CANCELLED'
  const row = el('div', { className: `subtask-row${isDoneSection ? ' is-done' : ''}` })
  const indicator = makeSubtaskIndicator(task.status)

  const tags: HTMLElement[] = []
  if (task.status === 'RUNNING' && !isDoneSection) {
    tags.push(el('span', { className: 'pill', text: 'в работе' }))
  }
  if (task.type === 'check' && !isDoneSection) {
    tags.push(el('span', { className: 'pill', text: 'проверка' }))
  }
  if (task.openBlockers.length > 0 && !isDoneSection) {
    tags.push(
      el('span', {
        className: 'pill pill-warn pill-mono',
        text: `блок: ${task.openBlockers.join(', ')}`
      })
    )
  } else if (task.status === 'BLOCKED' && !isDoneSection) {
    tags.push(el('span', { className: 'pill pill-warn', text: 'заблокирована' }))
  }
  if (isCancelled) tags.push(el('span', { className: 'pill', text: 'отменена' }))

  const openBtn = el(
    'button',
    {
      className: 'btn btn-ghost row-open-btn',
      type: 'button',
      title: 'Открыть .md в редакторе Orca'
    },
    [makeSvgIcon(ICON_EXTERNAL_FILE, 12)]
  )
  openBtn.addEventListener('click', (event) => {
    event.stopPropagation()
    cb.onOpenFile(task, 'subtask')
  })

  const launchAction = !isDoneSection ? getSubtaskLaunchAction(card, task) : null
  const controls: Array<Node | null> = [
    launchAction
      ? makeLaunchButton(launchAction, {
          compact: true,
          codeRunBusyLabel: cb.codeRunBusyLabel,
          onLaunch: cb.onLaunchAction,
          onDisabledClick: cb.onDisabledLaunchClick
        })
      : null,
    openBtn
  ]

  const main = el('div', { className: 'subtask-main' }, [
    el('div', { className: 'subtask-top' }, [
      makeIdWithCopy(task.id, task.relativePath, cb.onCopyPath),
      el('div', { className: 'subtask-controls' }, controls)
    ]),
    el('div', { className: 'subtask-title', text: task.title, title: task.title }),
    tags.length > 0 ? el('div', { className: 'subtask-tags' }, tags) : null
  ])

  row.append(indicator, main)
  row.addEventListener('click', () => cb.onPreviewTask(task))
  return row
}

export function renderTaskPreviewBody(
  card: BoardCard,
  task: LfiTask,
  previewDoc: DocState,
  cb: SubtaskRowCallbacks & {
    onSelectBlockerById: (taskId: string) => void
    onClose: () => void
  }
): HTMLElement {
  const backLabel = card.id || 'Назад'
  const backBtn = el(
    'button',
    {
      className: 'btn btn-ghost preview-back-btn',
      type: 'button',
      title: `Вернуться к подзадачам ${card.id}`
    },
    [makeSvgIcon(ICON_BACK, 13), backLabel]
  )
  backBtn.addEventListener('click', () => cb.onPreviewTask(null))

  const openBtn = el(
    'button',
    { className: 'btn', type: 'button', title: 'Открыть файл в редакторе Orca' },
    [makeSvgIcon(ICON_EXTERNAL_FILE, 12), 'Открыть .md']
  )
  openBtn.addEventListener('click', () => cb.onOpenFile(task, 'drawer'))

  const closeBtn = el(
    'button',
    { className: 'btn btn-ghost btn-icon', type: 'button', title: 'Закрыть панель (Esc)' },
    [makeSvgIcon(ICON_CLOSE, 14)]
  )
  closeBtn.addEventListener('click', () => cb.onClose())

  const launchAction = getSubtaskLaunchAction(card, task)

  const docHeader = el('div', { className: 'doc-scroll-head' }, [
    el('div', { className: 'doc-scroll-meta' }, [
      makeIdWithCopy(task.id, task.relativePath, cb.onCopyPath),
      makeStatusBadge(task.status)
    ]),
    el('div', { className: 'preview-title', text: task.title }),
    makeBlockerRow(task, cb.onSelectBlockerById)
  ])

  return el('div', { className: 'drawer-preview' }, [
    el('div', { className: 'preview-bar' }, [
      backBtn,
      el('div', { className: 'drawer-head-actions' }, [
        launchAction
          ? makeLaunchButton(launchAction, {
              codeRunBusyLabel: cb.codeRunBusyLabel,
              onLaunch: cb.onLaunchAction,
              onDisabledClick: cb.onDisabledLaunchClick
            })
          : null,
        openBtn,
        closeBtn
      ])
    ]),
    renderMarkdownPane(
      previewDoc,
      'Загрузка документа…',
      'Не удалось прочитать файл.',
      `drawer:preview:${task.id}`,
      { omitHeadingTitle: task.title, header: docHeader }
    )
  ])
}
