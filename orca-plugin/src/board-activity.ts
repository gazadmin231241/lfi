import {
  ICON_CLOSE,
  ICON_TERMINAL,
  el,
  formatRelativeTime,
  makeSvgIcon
} from './board-meta'
import { isActiveRunStatus } from './lfi-launch'
import type { LaunchKind, RunLogsOutput, RunStatus, TrackedRun } from './protocol'

const KIND_LABELS: Record<LaunchKind, string> = {
  'lfi-run': 'LFI run',
  implement: 'Implement',
  wayfinder: 'Wayfinder',
  'wayfinder-spec': 'Wayfinder',
  'browser-check': 'Проверка'
}

const RUN_STATUS_META: Record<RunStatus, { label: string; color: string }> = {
  starting: { label: 'Запуск', color: '#f59e0b' },
  running: { label: 'Идёт', color: '#f59e0b' },
  waiting: { label: 'Ждёт ответа', color: '#d97706' },
  done: { label: 'Готово', color: '#22c55e' },
  error: { label: 'Ошибка', color: '#ef4444' },
  stopped: { label: 'Остановлено', color: '#71717a' }
}

export type ActivityCallbacks = {
  onOpenLogs: (runId: string) => void
  onFocusRun: (runId: string) => void
  onStopRun: (runId: string) => void
  onDismissRun: (runId: string) => void
}

function makeProgressWidget(run: TrackedRun): HTMLElement | null {
  if (!run.progress || run.progress.total <= 0) return null
  const pct = Math.min(100, Math.round((run.progress.done / run.progress.total) * 100))
  const fill = el('div', { className: 'progress-fill' })
  fill.style.width = `${pct}%`
  const parts = [`${run.progress.done} / ${run.progress.total}`]
  if (run.status === 'running' && run.progress.currentTaskId) {
    parts.push(`идёт ${run.progress.currentTaskId}`)
  }
  if (run.status === 'running' && run.progress.stage) {
    parts.push(run.progress.stage)
  }
  return el('div', { className: 'card-progress' }, [
    el('div', { className: 'progress-bar' }, [fill]),
    el('span', { className: 'card-progress-text', text: parts.join(' · ') })
  ])
}

/**
 * Renders the compact unified strip of active and recent runs directly beneath the board toolbar.
 */
export function renderActivityStrip(
  runs: readonly TrackedRun[],
  cb: ActivityCallbacks
): HTMLElement | null {
  if (runs.length === 0) return null
  const strip = el('section', { className: 'activity-strip' })

  for (const run of runs) {
    const meta = RUN_STATUS_META[run.status]
    const dot = el('span', { className: `status-dot${run.status === 'running' ? ' pulse' : ''}` })
    dot.style.background = meta.color

    const noteText = run.error ?? run.summary
    const metaChildren: Array<Node | null> = [
      el('span', { text: meta.label }),
      makeProgressWidget(run),
      noteText
        ? el('span', {
            className: `activity-note${run.error ? ' is-error' : ''}`,
            text: noteText,
            title: noteText
          })
        : null,
      el('span', {
        className: 'time-label',
        text: formatRelativeTime(run.finishedAt ?? run.startedAt)
      })
    ]

    const actions: HTMLElement[] = []

    const logsBtn = el(
      'button',
      {
        className: 'btn btn-compact',
        type: 'button',
        text: 'Логи',
        title: 'Посмотреть живой вывод прямо на доске'
      }
    )
    logsBtn.addEventListener('click', () => cb.onOpenLogs(run.runId))
    actions.push(logsBtn)

    if (run.terminalId || run.terminalHandle) {
      const openBtn = el(
        'button',
        {
          className: `btn btn-compact${run.status === 'waiting' ? ' btn-primary' : ''}`,
          type: 'button',
          title: 'Переключиться на терминал/панель этой сессии в Orca'
        },
        [makeSvgIcon(ICON_TERMINAL, 11), 'Открыть']
      )
      openBtn.addEventListener('click', () => cb.onFocusRun(run.runId))
      actions.push(openBtn)
    }

    if (isActiveRunStatus(run.status)) {
      const stopBtn = el('button', {
        className: 'btn btn-ghost btn-compact',
        type: 'button',
        text: 'Остановить',
        title: 'Остановить этот запуск'
      })
      stopBtn.addEventListener('click', () => cb.onStopRun(run.runId))
      actions.push(stopBtn)
    } else {
      const dismissBtn = el(
        'button',
        {
          className: 'btn btn-ghost btn-icon',
          type: 'button',
          title: 'Скрыть итог из полосы'
        },
        [makeSvgIcon(ICON_CLOSE, 13)]
      )
      dismissBtn.addEventListener('click', () => cb.onDismissRun(run.runId))
      actions.push(dismissBtn)
    }

    const rowClass = `activity-row${run.status === 'waiting' ? ' is-waiting' : ''}${
      run.status === 'error' ? ' is-error' : ''
    }`
    strip.append(
      el('div', { className: rowClass }, [
        dot,
        el('div', { className: 'activity-main' }, [
          el('div', { className: 'activity-top' }, [
            el('span', { className: 'pill', text: KIND_LABELS[run.kind] }),
            el('span', { className: 'activity-label', text: run.label, title: run.label })
          ]),
          el('div', { className: 'activity-meta' }, metaChildren)
        ]),
        el('div', { className: 'activity-actions' }, actions)
      ])
    )
  }

  return strip
}

export type LogsModalOptions = {
  run: TrackedRun
  logs: RunLogsOutput | null
  loading: boolean
  onRefresh: () => void
  onFocus: () => void
  onStop: () => void
  onClose: () => void
}

/**
 * Renders the live log viewer modal for any tracked `lfi run` or agent session.
 */
export function renderLogsModal(options: LogsModalOptions): HTMLElement {
  const { run, logs, loading } = options
  const meta = RUN_STATUS_META[run.status]

  const backdrop = el('div', { className: 'modal-backdrop' })
  backdrop.addEventListener('click', (event) => {
    if (event.target === backdrop) options.onClose()
  })

  const headActions: HTMLElement[] = []
  const refreshBtn = el('button', {
    className: 'btn btn-compact',
    type: 'button',
    text: 'Обновить'
  })
  refreshBtn.addEventListener('click', () => options.onRefresh())
  headActions.push(refreshBtn)

  if (run.terminalId || run.terminalHandle) {
    const focusBtn = el(
      'button',
      { className: 'btn btn-compact', type: 'button', title: 'Перейти в терминал Orca' },
      [makeSvgIcon(ICON_TERMINAL, 11), 'В терминал']
    )
    focusBtn.addEventListener('click', () => options.onFocus())
    headActions.push(focusBtn)
  }

  if (isActiveRunStatus(run.status)) {
    const stopBtn = el('button', {
      className: 'btn btn-ghost btn-compact',
      type: 'button',
      text: 'Остановить'
    })
    stopBtn.addEventListener('click', () => options.onStop())
    headActions.push(stopBtn)
  }

  const closeBtn = el(
    'button',
    { className: 'btn btn-ghost btn-icon', type: 'button', title: 'Закрыть (Esc)' },
    [makeSvgIcon(ICON_CLOSE, 14)]
  )
  closeBtn.addEventListener('click', () => options.onClose())
  headActions.push(closeBtn)

  const preText =
    loading && (!logs || logs.lines.length === 0)
      ? 'Читаем вывод…'
      : logs && logs.lines.length > 0
        ? logs.lines.join('\n')
        : 'Вывод пока пуст — процесс запускается…'

  const pre = el('pre', { className: 'logs-pre', text: preText })
  pre.dataset.scrollKey = `logs:${run.runId}`
  pre.id = 'lfi-logs-pre'

  const subtitleParts = [meta.label]
  if (run.progress) subtitleParts.push(`${run.progress.done} из ${run.progress.total}`)
  if (run.error) subtitleParts.push(run.error)
  else if (run.summary) subtitleParts.push(run.summary)

  const card = el('div', { className: 'modal-card modal-card-logs' }, [
    el('div', { className: 'modal-head' }, [
      el('div', { className: 'modal-head-info' }, [
        el('div', { className: 'modal-title', text: `${KIND_LABELS[run.kind]} · ${run.label}` }),
        el('div', { className: 'modal-subtitle', text: subtitleParts.join(' · ') })
      ]),
      el('div', { className: 'drawer-head-actions' }, headActions)
    ]),
    pre
  ])

  backdrop.append(card)
  return backdrop
}
