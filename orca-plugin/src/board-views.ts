import type { OpenFileSource } from './board-drawer-parts'
import {
  BOARD_STAGES,
  ICON_EXTERNAL_FILE,
  STAGE_META,
  STATUS_META,
  el,
  formatRelativeTime,
  makeDiscussionPill,
  makeSvgIcon,
  type UiState
} from './board-meta'
import { stageToStandaloneStatus, type BoardCard } from './board-model'
import type { LfiStatus, LfiTask } from './protocol'

export type BoardViewCallbacks = {
  onSelectCard: (card: BoardCard) => void
  onOpenFile: (task: LfiTask, source: OpenFileSource) => void
  onChangeStatus: (task: LfiTask, nextStatus: LfiStatus) => void
}

function makeProgressNode(progress: { done: number; total: number }): HTMLElement {
  const pct = progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0
  const fill = el('div', { className: 'progress-fill' })
  fill.style.width = `${pct}%`
  const bar = el('div', { className: 'progress-bar' }, [fill])
  return el('div', { className: 'card-progress' }, [
    bar,
    el('span', { className: 'card-progress-text', text: `${progress.done} / ${progress.total}` })
  ])
}

function makeOpenFileButton(
  task: LfiTask | null,
  onOpenFile: (task: LfiTask, source: OpenFileSource) => void
): HTMLElement | null {
  if (!task) return null
  const btn = el(
    'button',
    {
      className: 'btn btn-ghost card-open-btn',
      type: 'button',
      title: 'Открыть .md в редакторе Orca'
    },
    [makeSvgIcon(ICON_EXTERNAL_FILE, 12)]
  )
  btn.addEventListener('click', (event) => {
    event.stopPropagation()
    onOpenFile(task, 'card')
  })
  return btn
}

export function renderActiveBoard(
  cards: BoardCard[],
  ui: UiState,
  cb: BoardViewCallbacks
): HTMLElement {
  const board = el('div', { className: 'board-view' })
  board.dataset.scrollKey = 'board-view'
  let draggedStandalone: LfiTask | null = null

  for (const stage of BOARD_STAGES) {
    const colCards = cards.filter((c) => c.stage === stage)
    const col = el('section', { className: 'board-col' })

    const dot = el('span', { className: 'status-dot' })
    dot.style.background = STAGE_META[stage].color
    const head = el('div', { className: 'board-col-head' }, [
      dot,
      el('span', { text: STAGE_META[stage].label }),
      el('span', { className: 'group-count', text: String(colCards.length) })
    ])

    const body = el('div', { className: 'board-col-body' })
    body.dataset.scrollKey = `col:${stage}`
    col.addEventListener('dragover', (event) => {
      if (!draggedStandalone || !stageToStandaloneStatus(draggedStandalone, stage)) return
      event.preventDefault()
      col.classList.add('drag-over')
    })
    col.addEventListener('dragleave', () => col.classList.remove('drag-over'))
    col.addEventListener('drop', (event) => {
      event.preventDefault()
      col.classList.remove('drag-over')
      if (!draggedStandalone) return
      const nextStatus = stageToStandaloneStatus(draggedStandalone, stage)
      if (nextStatus && nextStatus !== draggedStandalone.status) {
        cb.onChangeStatus(draggedStandalone, nextStatus)
      }
      draggedStandalone = null
    })

    if (colCards.length === 0) {
      body.append(el('div', { className: 'col-empty', text: 'Пусто' }))
    }

    for (const card of colCards) {
      const cardEl = el('article', {
        className: `board-card${ui.selectedCardKey === card.key ? ' selected' : ''}`
      })

      if (card.kind === 'standalone' && card.standaloneTask && card.standaloneTask.type !== 'check') {
        const standaloneTask = card.standaloneTask
        cardEl.draggable = true
        cardEl.addEventListener('dragstart', () => {
          draggedStandalone = standaloneTask
        })
        cardEl.addEventListener('dragend', () => {
          draggedStandalone = null
        })
      }

      const openBtn = makeOpenFileButton(card.specTask, cb.onOpenFile)
      const top = el('div', { className: 'board-card-top' }, [
        el('span', { className: 'task-id', text: card.id }),
        openBtn
      ])

      const title = el('div', { className: 'board-card-title', text: card.title, title: card.title })

      const badges: HTMLElement[] = []
      const discussionPill = makeDiscussionPill(card)
      if (discussionPill) badges.push(discussionPill)
      if (card.awaitingTasks) badges.push(el('span', { className: 'pill', text: 'Ждёт задач' }))
      if (card.stalled) badges.push(el('span', { className: 'pill pill-warn', text: 'Заблокировано' }))

      const footChildren: Array<Node | null> = []
      if (card.progress) footChildren.push(makeProgressNode(card.progress))
      if (badges.length > 0) footChildren.push(el('div', { className: 'card-badges' }, badges))

      cardEl.append(top, title)
      if (footChildren.length > 0) {
        cardEl.append(el('div', { className: 'board-card-foot' }, footChildren))
      }

      cardEl.addEventListener('click', () => cb.onSelectCard(card))
      body.append(cardEl)
    }

    col.append(head, body)
    board.append(col)
  }

  return board
}

export function renderDoneList(
  cards: BoardCard[],
  ui: UiState,
  cb: BoardViewCallbacks
): HTMLElement {
  const wrap = el('div', { className: 'done-list' })

  wrap.append(
    el('div', { className: 'done-head' }, [
      el('span', { className: 'done-col-id', text: 'ID' }),
      el('span', { className: 'done-col-title', text: 'Задача' }),
      el('span', { className: 'done-col-progress', text: 'Итог' }),
      el('span', { className: 'done-col-time', text: 'Закрыта' }),
      el('span', { className: 'done-col-action' })
    ])
  )

  for (const card of cards) {
    const isCancelledStandalone =
      card.kind === 'standalone' && card.standaloneTask?.status === 'CANCELLED'
    const dot = el('span', { className: 'status-dot' })
    dot.style.background = isCancelledStandalone
      ? STATUS_META.CANCELLED.color
      : STAGE_META.done.color

    const progressText = card.progress
      ? `${card.progress.done} / ${card.progress.total}`
      : isCancelledStandalone
        ? 'Отменена'
        : '—'
    const openBtn = makeOpenFileButton(card.specTask, cb.onOpenFile)

    const titleCell = el('span', { className: 'done-col-title' }, [
      el('span', { className: 'task-title', text: card.title, title: card.title }),
      makeDiscussionPill(card)
    ])

    const row = el(
      'div',
      { className: `done-row${ui.selectedCardKey === card.key ? ' selected' : ''}` },
      [
        el('span', { className: 'done-col-id' }, [dot, el('span', { className: 'task-id', text: card.id })]),
        titleCell,
        el('span', { className: 'done-col-progress', text: progressText }),
        el('span', { className: 'done-col-time time-label', text: formatRelativeTime(card.updatedAt) }),
        el('span', { className: 'done-col-action' }, [openBtn])
      ]
    )

    row.addEventListener('click', () => cb.onSelectCard(card))
    wrap.append(row)
  }

  return wrap
}
