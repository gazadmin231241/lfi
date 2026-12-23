export const PLUGIN_EPOCH = '2026-12-23-v1'
export const MATURITY_ACTIVE_DAYS = 14
export const RETENTION_DAYS = 90

export type FeatureCategory = 'core' | 'standard' | 'emergency'

export type FeatureReviewStatus = 'observed' | 'pinned' | 'snoozed' | 'removed'

export type FeatureSurface =
  | 'entry'
  | 'header'
  | 'toolbar'
  | 'board'
  | 'drawer'
  | 'launch'
  | 'picker'
  | 'activity'

export type FeatureRegistryEntry = {
  readonly id: string
  readonly label: string
  readonly surface: FeatureSurface
  readonly category: FeatureCategory
  readonly addedAt: string
  readonly reviewStatus: FeatureReviewStatus
  readonly snoozeUntil?: string
  readonly reviewNote?: string
}

/**
 * Canonical catalog of every interactive capability in the LFI Tasks plugin.
 * Single source of truth for compile-time feature IDs, active-day maturity checks,
 * and audit review statuses (`observed` | `pinned` | `snoozed` | `removed`).
 */
export const FEATURE_REGISTRY = [
  // Entry points
  {
    id: 'entry_open_tasks',
    label: 'Открытие доски (статус-бар / Cmd+Shift+L)',
    surface: 'entry',
    category: 'core',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },
  {
    id: 'entry_open_native_tasks',
    label: 'Команда «Открыть стандартные задачи Orca»',
    surface: 'entry',
    category: 'standard',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },

  // Header
  {
    id: 'workspace_switcher',
    label: 'Переключатель рабочей папки в шапке',
    surface: 'header',
    category: 'standard',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },
  {
    id: 'agent_tab_selector',
    label: 'Выбор целевой вкладки для агентов',
    surface: 'header',
    category: 'standard',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },
  {
    id: 'lfi_run_open',
    label: 'Кнопка «Запустить LFI» в шапке',
    surface: 'header',
    category: 'core',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },
  {
    id: 'board_refresh',
    label: 'Кнопка ручного обновления доски',
    surface: 'header',
    category: 'emergency',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },

  // Toolbar
  {
    id: 'tab_active',
    label: 'Вкладка «Активные»',
    surface: 'toolbar',
    category: 'core',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },
  {
    id: 'tab_done',
    label: 'Вкладка «Выполненные»',
    surface: 'toolbar',
    category: 'standard',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },
  {
    id: 'board_search',
    label: 'Поиск по доске',
    surface: 'toolbar',
    category: 'standard',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },
  {
    id: 'search_hotkey',
    label: 'Фокус поиска по клавише /',
    surface: 'toolbar',
    category: 'standard',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },

  // Board & Done list
  {
    id: 'card_open',
    label: 'Открытие карточки задачи',
    surface: 'board',
    category: 'core',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },
  {
    id: 'card_open_md',
    label: 'Иконка открытия .md на карточке / в списке выполненных',
    surface: 'board',
    category: 'standard',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },
  {
    id: 'standalone_drag_drop',
    label: 'Перетаскивание одиночной карточки между колонками',
    surface: 'board',
    category: 'standard',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },

  // Drawer
  {
    id: 'drawer_copy_path',
    label: 'Копирование относительного пути у LFI-N',
    surface: 'drawer',
    category: 'standard',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },
  {
    id: 'drawer_open_md',
    label: 'Кнопка «Открыть .md» в панели',
    surface: 'drawer',
    category: 'core',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },
  {
    id: 'drawer_tab_tasks',
    label: 'Вкладка «Подзадачи» в панели',
    surface: 'drawer',
    category: 'core',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },
  {
    id: 'drawer_tab_spec',
    label: 'Вкладка «Спецификация» в панели',
    surface: 'drawer',
    category: 'standard',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },
  {
    id: 'subtask_preview',
    label: 'Предпросмотр подзадачи внутри панели',
    surface: 'drawer',
    category: 'standard',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },
  {
    id: 'subtask_preview_back',
    label: 'Кнопка возврата из предпросмотра подзадачи',
    surface: 'drawer',
    category: 'core',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },
  {
    id: 'subtask_row_open_md',
    label: 'Иконка открытия .md на строке подзадачи',
    surface: 'drawer',
    category: 'standard',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },
  {
    id: 'drawer_blocker_jump',
    label: 'Переход по чипу блокера («Зависит от»)',
    surface: 'drawer',
    category: 'standard',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },
  {
    id: 'drawer_linked_spec_jump',
    label: 'Переход из обсуждения к созданной спеке',
    surface: 'drawer',
    category: 'standard',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },
  {
    id: 'drawer_close_esc',
    label: 'Закрытие панели/окна клавишей Esc',
    surface: 'drawer',
    category: 'standard',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },

  // Agent launches
  {
    id: 'launch_wayfinder',
    label: 'Запуск Wayfinder («Обсудить»)',
    surface: 'launch',
    category: 'standard',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },
  {
    id: 'launch_wayfinder_spec',
    label: 'Запуск сборки спеки («Собрать спеку»)',
    surface: 'launch',
    category: 'standard',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },
  {
    id: 'launch_implement',
    label: 'Запуск Implement («Выполнить»)',
    surface: 'launch',
    category: 'standard',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },
  {
    id: 'launch_browser_check',
    label: 'Запуск проверки в браузере («Проверить»)',
    surface: 'launch',
    category: 'standard',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },

  // LFI run picker
  {
    id: 'picker_toggle_spec',
    label: 'Выбор всей спеки чекбоксом в окне «Запустить LFI»',
    surface: 'picker',
    category: 'standard',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },
  {
    id: 'picker_expand_spec',
    label: 'Раскрытие гармошки спеки в окне «Запустить LFI»',
    surface: 'picker',
    category: 'standard',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },
  {
    id: 'picker_toggle_task',
    label: 'Выбор отдельной подзадачи в окне «Запустить LFI»',
    surface: 'picker',
    category: 'standard',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },
  {
    id: 'picker_submit',
    label: 'Запуск lfi run из окна выбора',
    surface: 'picker',
    category: 'core',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },

  // Activity strip & logs
  {
    id: 'activity_logs',
    label: 'Просмотр живых логов запуска',
    surface: 'activity',
    category: 'standard',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },
  {
    id: 'activity_focus',
    label: 'Переход в терминал/панель сессии',
    surface: 'activity',
    category: 'standard',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },
  {
    id: 'activity_stop',
    label: 'Остановка активного запуска',
    surface: 'activity',
    category: 'emergency',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },
  {
    id: 'activity_dismiss',
    label: 'Скрытие завершённого итога из полосы',
    surface: 'activity',
    category: 'standard',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  },
  {
    id: 'logs_refresh',
    label: 'Ручное обновление вывода в окне логов',
    surface: 'activity',
    category: 'emergency',
    addedAt: '2026-12-23',
    reviewStatus: 'observed'
  }
] as const satisfies readonly FeatureRegistryEntry[]

export type FeatureId = (typeof FEATURE_REGISTRY)[number]['id']

export const FEATURE_BY_ID: ReadonlyMap<FeatureId, FeatureRegistryEntry> = new Map(
  FEATURE_REGISTRY.map((entry) => [entry.id, entry])
)

export function isKnownFeatureId(value: string): value is FeatureId {
  return FEATURE_BY_ID.has(value as FeatureId)
}
