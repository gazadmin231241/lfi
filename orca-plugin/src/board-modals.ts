// Slide-over card detail drawer (kept in board-modals.ts to avoid deleting existing module paths).
import {
  formatDoneSectionHeader,
  makeBlockerRow,
  makeStatusBadge,
  renderMarkdownPane,
  renderSubtaskRow,
  renderTaskPreviewBody,
  type DocState,
  type OpenFileSource
} from './board-drawer-parts'
import {
  ICON_CLOSE,
  ICON_EXTERNAL_FILE,
  STAGE_META,
  STATUS_META,
  el,
  makeDiscussionPill,
  makeIdWithCopy,
  makeLaunchButton,
  makeSvgIcon,
  type DrawerTab
} from './board-meta'
import type { BoardCard, LinkedSpecRef } from './board-model'
import { getCardLaunchAction, type LaunchDescriptor } from './lfi-launch'
import type { DisabledReason } from './lfi-usage'
import type { LfiTask } from './protocol'

export type { DocState }

export type CardDrawerOptions = {
  card: BoardCard
  drawerTab: DrawerTab
  specDoc: DocState
  previewTask: LfiTask | null
  previewDoc: DocState
  codeRunBusyLabel: string | null
  onClose: () => void
  onChangeTab: (tab: DrawerTab) => void
  onPreviewTask: (task: LfiTask | null) => void
  onOpenFile: (task: LfiTask, source: OpenFileSource) => void
  onCopyPath: (relativePath: string) => void
  onLaunchAction: (action: LaunchDescriptor) => void
  onDisabledLaunchClick?: (action: LaunchDescriptor, reason: DisabledReason) => void
  onSelectBlockerById: (taskId: string) => void
  onSelectCardByKey: (cardKey: string) => void
}

function makeLinkedSpecsRow(
  specs: LinkedSpecRef[],
  onSelectCardByKey: (cardKey: string) => void
): HTMLElement | null {
  if (specs.length === 0) return null
  const label = specs.length > 1 ? 'Спеки:' : 'Спека:'
  const buttons = specs.map((spec) => {
    const btn = el(
      'button',
      {
        className: 'drawer-spec-link',
        type: 'button',
        title: `Перейти к фиче ${spec.id} — ${spec.title}`
      },
      [
        el('span', { className: 'task-id', text: spec.id }),
        el('span', { className: 'drawer-spec-link-title', text: spec.title }),
        '→'
      ]
    )
    btn.addEventListener('click', () => onSelectCardByKey(spec.cardKey))
    return btn
  })
  return el('div', { className: 'drawer-links' }, [
    el('span', { className: 'prop-label', text: label }),
    ...buttons
  ])
}

function renderFeatureDrawer(options: CardDrawerOptions): HTMLElement {
  const { card } = options
  const drawer = el('aside', { className: 'drawer' })

  if (options.previewTask) {
    drawer.append(renderTaskPreviewBody(card, options.previewTask, options.previewDoc, options))
    return drawer
  }

  const stageMeta = STAGE_META[card.stage]
  const dot = el('span', { className: 'status-dot' })
  dot.style.background = stageMeta.color

  const cardLaunchAction = getCardLaunchAction(card)

  const headActions: HTMLElement[] = []
  if (cardLaunchAction && !card.readyForSpec) {
    headActions.push(
      makeLaunchButton(cardLaunchAction, {
        codeRunBusyLabel: options.codeRunBusyLabel,
        onLaunch: options.onLaunchAction,
        onDisabledClick: options.onDisabledLaunchClick
      })
    )
  }
  if (card.specTask) {
    const specFile = card.specTask
    const openSpecBtn = el(
      'button',
      {
        className: 'btn',
        type: 'button',
        title: card.isDiscussion
          ? 'Открыть файл карты в редакторе Orca'
          : 'Открыть файл спецификации в редакторе Orca'
      },
      [makeSvgIcon(ICON_EXTERNAL_FILE, 12), 'Открыть .md']
    )
    openSpecBtn.addEventListener('click', () => options.onOpenFile(specFile, 'drawer'))
    headActions.push(openSpecBtn)
  }

  const closeBtn = el(
    'button',
    { className: 'btn btn-ghost btn-icon', type: 'button', title: 'Закрыть панель (Esc)' },
    [makeSvgIcon(ICON_CLOSE, 14)]
  )
  closeBtn.addEventListener('click', () => options.onClose())
  headActions.push(closeBtn)

  const idNode = card.specTask
    ? makeIdWithCopy(card.id, card.specTask.relativePath, options.onCopyPath)
    : el('span', { className: 'task-id', text: card.id })

  const head = el('div', { className: 'drawer-head' }, [
    el('div', { className: 'drawer-head-left' }, [dot, idNode]),
    el('div', { className: 'drawer-head-actions' }, headActions)
  ])

  const summaryChildren: Array<Node | null> = [
    el('div', { className: 'drawer-title', text: card.title })
  ]

  const stagePill = el('span', { className: 'pill', text: stageMeta.label })
  const metaPills: HTMLElement[] = [stagePill]
  const discussionPill = makeDiscussionPill(card)
  if (discussionPill) metaPills.push(discussionPill)
  if (card.awaitingTasks) metaPills.push(el('span', { className: 'pill', text: 'Ждёт задач' }))
  if (card.stalled) metaPills.push(el('span', { className: 'pill pill-warn', text: 'Заблокировано' }))

  const inlinePillsWithProgress = card.progress !== null && metaPills.length <= 2

  if (!inlinePillsWithProgress) {
    summaryChildren.push(el('div', { className: 'drawer-meta-row' }, metaPills))
  }

  if (card.progress) {
    const { done, total } = card.progress
    const pct = total > 0 ? Math.round((done / total) * 100) : 0
    const fill = el('div', { className: 'progress-fill' })
    fill.style.width = `${pct}%`
    const bar = el('div', { className: 'progress-bar progress-bar-wide' }, [fill])
    summaryChildren.push(
      el('div', { className: 'drawer-progress-row' }, [
        ...(inlinePillsWithProgress ? metaPills : []),
        bar,
        el('span', { className: 'drawer-progress-text', text: `${done} из ${total} выполнено` })
      ])
    )
  }

  if (card.readyForSpec) {
    summaryChildren.push(
      el('div', { className: 'drawer-callout' }, [
        el('span', {
          className: 'drawer-callout-text',
          text: 'Все вопросы решены — пора собрать спеку и задачи'
        }),
        cardLaunchAction
          ? makeLaunchButton(cardLaunchAction, {
              primary: true,
              codeRunBusyLabel: options.codeRunBusyLabel,
              onLaunch: options.onLaunchAction,
              onDisabledClick: options.onDisabledLaunchClick
            })
          : null
      ])
    )
  }

  if (card.isDiscussion && card.done && card.linkedSpecs.length > 0) {
    summaryChildren.push(makeLinkedSpecsRow(card.linkedSpecs, options.onSelectCardByKey))
  }

  drawer.append(head, el('div', { className: 'drawer-summary' }, summaryChildren))

  const totalSubtasks = card.openTasks.length + card.doneTasks.length
  const tabsBar = el('div', { className: 'drawer-tabs' })
  const tabDefs: Array<{ id: DrawerTab; label: string }> = [
    { id: 'tasks', label: `Подзадачи (${totalSubtasks})` },
    { id: 'spec', label: 'Спецификация' }
  ]
  for (const tab of tabDefs) {
    const btn = el('button', {
      className: `drawer-tab${options.drawerTab === tab.id ? ' active' : ''}`,
      type: 'button',
      text: tab.label
    })
    btn.addEventListener('click', () => options.onChangeTab(tab.id))
    tabsBar.append(btn)
  }
  drawer.append(tabsBar)

  if (options.drawerTab === 'spec') {
    drawer.append(
      card.specTask
        ? renderMarkdownPane(
            options.specDoc,
            'Загрузка спецификации…',
            'Не удалось прочитать спецификацию.',
            `drawer:spec:${card.key}`,
            { omitHeadingTitle: card.specTask.title }
          )
        : el('div', { className: 'drawer-body' }, [
            el('div', { className: 'empty-state', text: 'Файл спецификации не найден.' })
          ])
    )
    return drawer
  }

  const body = el('div', { className: 'drawer-body' })
  body.dataset.scrollKey = `drawer:tasks:${card.key}`
  if (totalSubtasks === 0) {
    body.append(el('div', { className: 'empty-state', text: 'Внутри пока нет подзадач.' }))
  } else {
    if (card.openTasks.length > 0) {
      body.append(
        el('div', { className: 'subtask-section' }, [
          el('div', { className: 'subtask-section-head', text: `Осталось (${card.openTasks.length})` }),
          ...card.openTasks.map((t) => renderSubtaskRow(card, t, false, options))
        ])
      )
    }
    if (card.doneTasks.length > 0) {
      body.append(
        el('div', { className: 'subtask-section' }, [
          el('div', {
            className: 'subtask-section-head',
            text: formatDoneSectionHeader(card.doneTasks)
          }),
          ...card.doneTasks.map((t) => renderSubtaskRow(card, t, true, options))
        ])
      )
    }
  }

  drawer.append(body)
  return drawer
}

function renderStandaloneDrawer(options: CardDrawerOptions, task: LfiTask): HTMLElement {
  const dot = el('span', { className: 'status-dot' })
  dot.style.background = STATUS_META[task.status].color

  const openBtn = el(
    'button',
    { className: 'btn', type: 'button', title: 'Открыть файл в редакторе Orca' },
    [makeSvgIcon(ICON_EXTERNAL_FILE, 12), 'Открыть .md']
  )
  openBtn.addEventListener('click', () => options.onOpenFile(task, 'drawer'))

  const closeBtn = el(
    'button',
    { className: 'btn btn-ghost btn-icon', type: 'button', title: 'Закрыть панель (Esc)' },
    [makeSvgIcon(ICON_CLOSE, 14)]
  )
  closeBtn.addEventListener('click', () => options.onClose())

  const launchAction = getCardLaunchAction(options.card)

  const docHeader = el('div', { className: 'doc-scroll-head' }, [
    el('div', { className: 'drawer-title', text: task.title }),
    el('div', { className: 'drawer-meta-row' }, [
      makeStatusBadge(task.status),
      makeBlockerRow(task, options.onSelectBlockerById)
    ])
  ])

  return el('aside', { className: 'drawer' }, [
    el('div', { className: 'drawer-head' }, [
      el('div', { className: 'drawer-head-left' }, [
        dot,
        makeIdWithCopy(task.id, task.relativePath, options.onCopyPath)
      ]),
      el('div', { className: 'drawer-head-actions' }, [
        launchAction
          ? makeLaunchButton(launchAction, {
              codeRunBusyLabel: options.codeRunBusyLabel,
              onLaunch: options.onLaunchAction,
              onDisabledClick: options.onDisabledLaunchClick
            })
          : null,
        openBtn,
        closeBtn
      ])
    ]),
    renderMarkdownPane(
      options.specDoc,
      'Загрузка документа…',
      'Не удалось прочитать файл.',
      `drawer:standalone:${task.id}`,
      { omitHeadingTitle: task.title, header: docHeader }
    )
  ])
}

/**
 * Renders the slide-over detail drawer for either a feature card (with subtask
 * checklist, inline subtask preview, and specification tab) or a standalone task.
 */
export function renderCardDrawer(options: CardDrawerOptions): HTMLElement {
  if (options.card.kind === 'standalone' && options.card.standaloneTask) {
    return renderStandaloneDrawer(options, options.card.standaloneTask)
  }
  return renderFeatureDrawer(options)
}
