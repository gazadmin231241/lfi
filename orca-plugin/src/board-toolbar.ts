import {
  ICON_CHEVRON_DOWN,
  ICON_PLAY,
  el,
  makeSvgIcon,
  wireSoftDisabledButton,
  type MainTab,
  type UiState
} from './board-meta'
import type { BoardStageCounts } from './board-model'
import { SHARED_AGENTS_TAB_TITLE } from './lfi-launch'
import type { DisabledReason } from './lfi-usage'
import type { AgentTabTarget, LfiSnapshot, LfiWorkspaceOption, OrcaTabOption } from './protocol'

const ICON_LAYERS = 'M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5'
const ICON_REFRESH = 'M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6'
const ICON_SEARCH = 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.35-4.35'
const ICON_SPLIT_PANE =
  'M4 5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5zM12 3v18'

function splitPathSegments(rawPath: string): string[] {
  return rawPath.replace(/\\/g, '/').split('/').filter(Boolean)
}

/**
 * Formats readable, unambiguous workspace labels for the header selector so two repos
 * both on `main` display as `<folder> (main)` instead of duplicate `main` entries.
 */
export function formatWorkspaceLabels(
  workspaces: readonly LfiWorkspaceOption[]
): Map<string, string> {
  const baseById = new Map<string, string>()
  const counts = new Map<string, number>()

  for (const ws of workspaces) {
    const segments = splitPathSegments(ws.path)
    const folder = segments[segments.length - 1] ?? ''
    const sameNameAsBranch = !ws.branch || ws.branch.toLowerCase() === ws.name.toLowerCase()
    let label: string
    if (folder && sameNameAsBranch && folder.toLowerCase() !== ws.name.toLowerCase()) {
      label = `${folder} (${ws.name})`
    } else if (ws.branch && ws.branch !== ws.name) {
      label = `${ws.name} (${ws.branch})`
    } else {
      label = ws.name || folder || ws.id
    }
    baseById.set(ws.id, label)
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }

  const result = new Map<string, string>()
  for (const ws of workspaces) {
    const base = baseById.get(ws.id) ?? ws.name
    if ((counts.get(base) ?? 0) <= 1) {
      result.set(ws.id, base)
      continue
    }
    const segments = splitPathSegments(ws.path)
    const tail = segments.slice(-2).join('/')
    const lastSeg = segments[segments.length - 1] ?? ''
    result.set(
      ws.id,
      tail
        ? lastSeg.toLowerCase() === ws.name.toLowerCase()
          ? tail
          : `${tail} (${ws.name})`
        : `${base} · ${ws.id.slice(0, 6)}`
    )
  }
  return result
}

function encodeTabTarget(target: AgentTabTarget): string {
  if (target.mode === 'tab') return `tab:${target.tabId}`
  return target.mode
}

function decodeTabTarget(value: string): AgentTabTarget {
  if (value === 'new') return { mode: 'new' }
  if (value.startsWith('tab:')) return { mode: 'tab', tabId: value.slice(4) }
  return { mode: 'shared' }
}

export function renderHeader(options: {
  snapshot: LfiSnapshot | null
  tabs: readonly OrcaTabOption[]
  tabTarget: AgentTabTarget
  sharedTabId: string | null
  codeRunBusyLabel: string | null
  hasRunnableTasks: boolean
  onSelectWorkspace: (workspaceId: string) => void
  onSelectTabTarget: (target: AgentTabTarget) => void
  onOpenLfiRunPicker: () => void
  onDisabledLfiRunClick?: (reason: DisabledReason) => void
  onRefresh: () => void
}): HTMLElement {
  const { snapshot, tabs, tabTarget, sharedTabId, codeRunBusyLabel } = options
  const left = el('div', { className: 'header-left' }, [
    el('div', { className: 'header-title' }, [makeSvgIcon(ICON_LAYERS, 15), 'Задачи LFI'])
  ])

  if (snapshot && snapshot.workspaces.length > 1) {
    const labels = formatWorkspaceLabels(snapshot.workspaces)
    const wsSelect = el('select', {
      className: 'select',
      title: snapshot.workspacePath
        ? `Рабочая папка: ${snapshot.workspacePath}`
        : 'Выбрать рабочую папку'
    })
    for (const ws of snapshot.workspaces) {
      const opt = el('option', {
        value: ws.id,
        text: labels.get(ws.id) ?? ws.name,
        title: ws.path
      })
      if (ws.id === snapshot.workspaceId) opt.selected = true
      wsSelect.append(opt)
    }
    wsSelect.addEventListener('change', () => options.onSelectWorkspace(wsSelect.value))
    left.append(
      el('div', { className: 'select-wrap' }, [
        wsSelect,
        el('span', { className: 'select-chevron' }, [makeSvgIcon(ICON_CHEVRON_DOWN, 12)])
      ])
    )
  }

  const actions: HTMLElement[] = []

  if (snapshot?.hasScratch) {
    const tabSelect = el('select', {
      className: 'tab-target-select',
      title: 'Вкладка для агентов (открываются сплит-панелью)'
    })
    const currentValue = encodeTabTarget(tabTarget)
    const sharedTab =
      (sharedTabId ? tabs.find((t) => t.tabId === sharedTabId) : null) ??
      tabs.find((t) => t.title === SHARED_AGENTS_TAB_TITLE) ??
      null
    const sharedLabel = sharedTab ? `Общая (${sharedTab.paneCount})` : 'Общая вкладка'
    const sharedOpt = el('option', { value: 'shared', text: sharedLabel })
    if (currentValue === 'shared') sharedOpt.selected = true
    tabSelect.append(sharedOpt)

    for (const tab of tabs) {
      if (sharedTab && tab.tabId === sharedTab.tabId && currentValue !== `tab:${tab.tabId}`) {
        continue
      }
      const val = `tab:${tab.tabId}`
      const opt = el('option', { value: val, text: `${tab.title} (${tab.paneCount})` })
      if (currentValue === val) opt.selected = true
      tabSelect.append(opt)
    }

    if (tabTarget.mode === 'tab' && !tabs.some((t) => t.tabId === tabTarget.tabId)) {
      const missingOpt = el('option', {
        value: currentValue,
        text: 'Закрыта'
      })
      missingOpt.selected = true
      tabSelect.append(missingOpt)
    }

    const newOpt = el('option', { value: 'new', text: '+ Новая вкладка' })
    if (currentValue === 'new') newOpt.selected = true
    tabSelect.append(newOpt)

    tabSelect.addEventListener('change', () =>
      options.onSelectTabTarget(decodeTabTarget(tabSelect.value))
    )

    actions.push(
      el(
        'div',
        {
          className: 'tab-target-wrap',
          title: 'Вкладка для агентов (открываются сплит-панелью)'
        },
        [
          el('span', { className: 'tab-target-icon' }, [makeSvgIcon(ICON_SPLIT_PANE, 12)]),
          tabSelect,
          el('span', { className: 'select-chevron' }, [makeSvgIcon(ICON_CHEVRON_DOWN, 12)])
        ]
      )
    )

    const blockedByCodeRun = codeRunBusyLabel !== null
    const disabledReason: DisabledReason | null = blockedByCodeRun
      ? 'code_run_busy'
      : !options.hasRunnableTasks
        ? 'no_runnable_tasks'
        : null
    const runBtn = el(
      'button',
      {
        className: 'btn btn-primary',
        type: 'button',
        title: blockedByCodeRun
          ? `Уже выполняется «${codeRunBusyLabel}»`
          : options.hasRunnableTasks
            ? 'Выбрать спеки или задачи и запустить через lfi run'
            : 'Сейчас нет открытых исполнимых задач'
      },
      [makeSvgIcon(ICON_PLAY, 11), 'Запустить LFI']
    )
    wireSoftDisabledButton(runBtn, disabledReason, options.onOpenLfiRunPicker, options.onDisabledLfiRunClick)
    actions.push(runBtn)
  }

  const refreshBtn = el(
    'button',
    { className: 'btn btn-ghost btn-icon', type: 'button', title: 'Обновить .scratch/ и вкладки' },
    [makeSvgIcon(ICON_REFRESH, 14)]
  )
  refreshBtn.addEventListener('click', () => options.onRefresh())
  actions.push(refreshBtn)

  return el('header', { className: 'header' }, [
    left,
    el('div', { className: 'header-actions' }, actions)
  ])
}

export function renderToolbar(options: {
  counts: BoardStageCounts
  ui: UiState
  onTab: (tab: MainTab) => void
  onSearch: (value: string) => void
}): HTMLElement {
  const { counts, ui } = options

  const tabSeg = el('div', { className: 'segmented' })
  const tabs: Array<{ id: MainTab; label: string }> = [
    { id: 'active', label: `Активные (${counts.active})` },
    { id: 'done', label: `Выполненные (${counts.done})` }
  ]
  for (const tab of tabs) {
    const btn = el('button', {
      className: `seg-btn${ui.tab === tab.id ? ' active' : ''}`,
      type: 'button',
      text: tab.label
    })
    btn.addEventListener('click', () => options.onTab(tab.id))
    tabSeg.append(btn)
  }

  const searchInput = el('input', {
    className: 'search-input',
    type: 'search',
    value: ui.search,
    placeholder: 'Поиск задач, LFI-N…'
  })
  searchInput.id = 'lfi-search-input'
  searchInput.addEventListener('input', () => options.onSearch(searchInput.value))

  const searchWrap = el('div', { className: 'search-wrap' }, [
    el('span', { className: 'search-icon' }, [makeSvgIcon(ICON_SEARCH, 13)]),
    searchInput
  ])

  return el('div', { className: 'toolbar' }, [tabSeg, searchWrap])
}
