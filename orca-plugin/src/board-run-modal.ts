import { findMissingBlockers, type LfiRunPickerGroup } from './lfi-launch'
import type { DisabledReason } from './lfi-usage'
import {
  ICON_CHEVRON_DOWN,
  ICON_CHEVRON_RIGHT,
  ICON_CLOSE,
  ICON_PLAY,
  el,
  makeSvgIcon,
  wireSoftDisabledButton
} from './board-meta'

export type LfiRunModalOptions = {
  groups: readonly LfiRunPickerGroup[]
  selectedIds: ReadonlySet<string>
  expandedKeys: ReadonlySet<string>
  busyReason: string | null
  submitting: boolean
  onToggleGroup: (group: LfiRunPickerGroup) => void
  onToggleExpand: (groupKey: string) => void
  onToggleTask: (taskId: string) => void
  onLaunch: () => void
  onDisabledLaunchClick?: (reason: DisabledReason) => void
  onClose: () => void
}

function pluralTasks(count: number): string {
  const mod10 = count % 10
  const mod100 = count % 100
  if (mod10 === 1 && mod100 !== 11) return `${count} задача`
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${count} задачи`
  return `${count} задач`
}

/**
 * Renders the «Запустить LFI» accordion picker modal: specs with whole-spec checkboxes,
 * expandable subtasks with 1–2 line plain-text descriptions, missing-blocker hints, and launch CTA.
 */
export function renderLfiRunModal(options: LfiRunModalOptions): HTMLElement {
  const { groups, selectedIds, expandedKeys, busyReason, submitting } = options

  const backdrop = el('div', { className: 'modal-backdrop' })
  backdrop.addEventListener('click', (event) => {
    if (event.target === backdrop) options.onClose()
  })

  const closeBtn = el(
    'button',
    { className: 'btn btn-ghost btn-icon', type: 'button', title: 'Закрыть (Esc)' },
    [makeSvgIcon(ICON_CLOSE, 14)]
  )
  closeBtn.addEventListener('click', () => options.onClose())

  const body = el('div', { className: 'modal-body' })
  body.dataset.scrollKey = 'modal:lfi-run'

  if (groups.length === 0) {
    body.append(
      el('div', { className: 'empty-state' }, [
        el('div', { className: 'empty-title', text: 'Нет задач для запуска' }),
        el('div', {
          text: 'Сейчас нет открытых исполнимых задач. Обсуждения и листы проверки запускаются из карточки.'
        })
      ])
    )
  } else {
    const list = el('div', { className: 'picker-list' })
    for (const group of groups) {
      const selectedInGroup = group.tasks.filter((t) => selectedIds.has(t.id)).length
      const allSelected = selectedInGroup === group.tasks.length
      const partialSelected = selectedInGroup > 0 && !allSelected
      const isExpanded = expandedKeys.has(group.key)

      const groupCheckbox = el('input', {
        type: 'checkbox',
        title: allSelected ? 'Снять все задачи спеки' : 'Выбрать все задачи этой спеки'
      })
      groupCheckbox.checked = allSelected
      groupCheckbox.indeterminate = partialSelected
      groupCheckbox.addEventListener('click', (event) => event.stopPropagation())
      groupCheckbox.addEventListener('change', (event) => {
        event.stopPropagation()
        options.onToggleGroup(group)
      })

      const countText =
        selectedInGroup > 0
          ? `${selectedInGroup} из ${group.tasks.length}`
          : pluralTasks(group.tasks.length)

      const groupHead = el('div', { className: 'picker-group-head' }, [
        groupCheckbox,
        el('span', { className: 'picker-chevron' }, [
          makeSvgIcon(isExpanded ? ICON_CHEVRON_DOWN : ICON_CHEVRON_RIGHT, 13)
        ]),
        group.specId ? el('span', { className: 'task-id', text: group.specId }) : null,
        el('span', { className: 'picker-group-title', text: group.title, title: group.title }),
        el('span', { className: 'pill', text: countText })
      ])
      groupHead.addEventListener('click', () => options.onToggleExpand(group.key))

      const groupEl = el('div', { className: 'picker-group' }, [groupHead])

      if (isExpanded) {
        const tasksWrap = el('div', { className: 'picker-tasks' })
        for (const task of group.tasks) {
          const checked = selectedIds.has(task.id)
          const cb = el('input', { type: 'checkbox' })
          cb.checked = checked
          cb.addEventListener('click', (event) => event.stopPropagation())
          cb.addEventListener('change', (event) => {
            event.stopPropagation()
            options.onToggleTask(task.id)
          })

          const badges: HTMLElement[] = []
          if (task.openBlockers.length > 0) {
            badges.push(
              el('span', {
                className: 'pill pill-warn pill-mono',
                text: `ждёт ${task.openBlockers.join(', ')}`
              })
            )
          }
          if (task.status === 'RUNNING') {
            badges.push(el('span', { className: 'pill', text: 'в работе' }))
          }

          const taskRow = el('div', { className: 'picker-task-row' }, [
            cb,
            el('div', { className: 'picker-task-main' }, [
              el('div', { className: 'picker-task-top' }, [
                el('span', { className: 'task-id', text: task.id }),
                ...badges
              ]),
              el('div', { className: 'picker-task-title', text: task.title }),
              task.summary
                ? el('div', {
                    className: 'picker-task-summary',
                    text: task.summary,
                    title: task.summary
                  })
                : null
            ])
          ])
          taskRow.addEventListener('click', () => options.onToggleTask(task.id))
          tasksWrap.append(taskRow)
        }
        groupEl.append(tasksWrap)
      }

      list.append(groupEl)
    }
    body.append(list)

    const missingBlockers = findMissingBlockers(selectedIds, groups)
    if (missingBlockers.length > 0) {
      const details = missingBlockers
        .map((w) => `${w.taskId} ждёт ${w.missingBlockers.join(', ')}`)
        .join('; ')
      body.append(
        el('div', {
          className: 'picker-warning',
          text: `Не выбраны зависимости: ${details}. LFI выполнит их только после закрытия блокеров — можно добавить их выше или запустить как есть.`
        })
      )
    }

    if (busyReason) {
      body.append(el('div', { className: 'picker-warning', text: busyReason }))
    }
  }

  const cancelBtn = el('button', { className: 'btn', type: 'button', text: 'Отмена' })
  cancelBtn.addEventListener('click', () => options.onClose())

  const selectedCount = selectedIds.size
  const disabledReason: DisabledReason | null = busyReason
    ? 'code_run_busy'
    : selectedCount === 0
      ? 'none_selected'
      : null
  const launchBtn = el(
    'button',
    {
      className: 'btn btn-primary',
      type: 'button',
      title: busyReason ?? 'Запустить выбранные задачи через lfi run в фоне'
    },
    [
      makeSvgIcon(ICON_PLAY, 12),
      submitting
        ? 'Запускаем…'
        : selectedCount > 0
          ? `Запустить (${selectedCount})`
          : 'Запустить'
    ]
  )
  wireSoftDisabledButton(launchBtn, disabledReason, options.onLaunch, options.onDisabledLaunchClick, {
    hardDisabled: submitting
  })

  const card = el('div', { className: 'modal-card' }, [
    el('div', { className: 'modal-head' }, [
      el('div', { className: 'modal-head-info' }, [
        el('div', { className: 'modal-title', text: 'Запустить LFI' }),
        el('div', {
          className: 'modal-subtitle',
          text: 'Чекбокс у спеки выбирает все её задачи · клик по строке раскрывает подробности'
        })
      ]),
      closeBtn
    ]),
    body,
    el('div', { className: 'modal-foot' }, [
      el('span', {
        className: 'modal-subtitle',
        text: selectedCount > 0 ? `Выбрано: ${pluralTasks(selectedCount)}` : 'Ничего не выбрано'
      }),
      el('div', { className: 'modal-foot-actions' }, [cancelBtn, launchBtn])
    ])
  ])

  backdrop.append(card)
  return backdrop
}
