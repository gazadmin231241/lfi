import { assert, test } from 'orca/testing'
import type { FeatureRegistryEntry } from './lfi-feature-registry'
import {
  appendUsageBatch,
  applyUsageReset,
  classifySearchQuery,
  createEmptyUsageLedger,
  projectNameFromWorkspace
} from './lfi-usage'
import { buildUsageAuditReport, formatUsageAuditMarkdown } from './lfi-usage-report'

const DAY_MS = 24 * 60 * 60 * 1000

test('classifySearchQuery categorizes ID, text, and cleared queries without keeping raw text', () => {
  assert.equal(classifySearchQuery('LFI-1401'), 'id')
  assert.equal(classifySearchQuery('lfi-42'), 'id')
  assert.equal(classifySearchQuery('1401'), 'id')
  assert.equal(classifySearchQuery('копитрейдинг'), 'text')
  assert.equal(classifySearchQuery('   '), 'cleared')
  assert.equal(classifySearchQuery(''), 'cleared')
})

test('appendUsageBatch tracks cross-project active days, deduplicates rapid double-clicks, merges exposures, and enforces 90-day retention', () => {
  const day1 = Date.parse('2026-09-01T10:00:00Z')
  const day100 = day1 + 99 * DAY_MS // 99 days later -> day1 exceeds 90-day window

  let ledger = createEmptyUsageLedger(day1)
  ledger = appendUsageBatch(
    ledger,
    {
      boardOpened: { project: 'launchfunded', ts: day1 },
      events: [
        {
          ts: day1 + 1000,
          project: 'launchfunded',
          kind: 'action',
          featureId: 'card_open',
          cardKind: 'discussion',
          taskId: 'LFI-1401',
          outcome: 'ok'
        },
        // Duplicate click 200ms later -> collapsed
        {
          ts: day1 + 1200,
          project: 'launchfunded',
          kind: 'action',
          featureId: 'card_open',
          cardKind: 'discussion',
          taskId: 'LFI-1401',
          outcome: 'ok'
        },
        // Distinct click 600ms later -> kept
        {
          ts: day1 + 1800,
          project: 'launchfunded',
          kind: 'action',
          featureId: 'drawer_copy_path',
          cardKind: 'discussion',
          taskId: 'LFI-1401',
          outcome: 'ok'
        }
      ],
      exposures: [
        { ts: day1, project: 'launchfunded', featureId: 'tab_done', count: 1 },
        { ts: day1 + 5000, project: 'launchfunded', featureId: 'tab_done', count: 2 }
      ]
    },
    { now: day1 + 5000, epoch: 'epoch-1', retentionDays: 90 }
  )

  assert.equal(ledger.events.length, 2)
  assert.equal(Object.keys(ledger.activeDays).length, 1)
  const expValues = Object.values(ledger.exposures)
  assert.equal(expValues.length, 1)
  assert.equal(expValues[0].count, 3)

  // Add second project 99 days later -> old records (>90d) pruned automatically
  ledger = appendUsageBatch(
    ledger,
    {
      boardOpened: { project: 'lfi', ts: day100 },
      events: [
        {
          ts: day100 + 1000,
          project: 'lfi',
          kind: 'action',
          featureId: 'lfi_run_open',
          outcome: 'ok'
        }
      ],
      exposures: [{ ts: day100, project: 'lfi', featureId: 'tab_done', count: 1 }]
    },
    { now: day100 + 1000, epoch: 'epoch-2', retentionDays: 90 }
  )

  assert.equal(ledger.events.length, 1)
  assert.equal(ledger.events[0].project, 'lfi')
  assert.equal(ledger.events[0].epoch, 'epoch-2')
  assert.equal(Object.keys(ledger.activeDays).length, 1)
  assert.equal(Object.values(ledger.exposures).length, 1)
})

test('applyUsageReset clears prior history and ignores stale late-arriving events before resetBefore', () => {
  const t0 = Date.parse('2026-12-20T10:00:00Z')
  const resetAt = Date.parse('2026-12-21T10:00:00Z')
  const tAfter = Date.parse('2026-12-22T10:00:00Z')

  let ledger = createEmptyUsageLedger(t0)
  ledger = appendUsageBatch(
    ledger,
    {
      boardOpened: { project: 'launchfunded', ts: t0 },
      events: [
        { ts: t0 + 100, project: 'launchfunded', kind: 'action', featureId: 'card_open', outcome: 'ok' }
      ],
      exposures: [{ ts: t0, project: 'launchfunded', featureId: 'card_open', count: 1 }]
    },
    { now: t0 + 100, epoch: 'epoch-1' }
  )

  ledger = applyUsageReset(ledger, resetAt)
  assert.equal(ledger.events.length, 0)
  assert.equal(Object.keys(ledger.activeDays).length, 0)
  assert.equal(Object.keys(ledger.exposures).length, 0)
  assert.equal(ledger.resetBefore, resetAt)

  // Stale event from before reset is dropped; fresh event after reset is kept
  ledger = appendUsageBatch(
    ledger,
    {
      events: [
        { ts: t0 + 500, project: 'launchfunded', kind: 'action', featureId: 'tab_done', outcome: 'ok' },
        { ts: tAfter, project: 'launchfunded', kind: 'action', featureId: 'board_search', searchKind: 'id', outcome: 'ok' }
      ]
    },
    { now: tAfter, epoch: 'epoch-1' }
  )

  assert.equal(ledger.events.length, 1)
  assert.equal(ledger.events[0].featureId, 'board_search')
})

test('buildUsageAuditReport classifies removal candidates, no-occasion, too-early, emergency, pinned, snoozed, friction, and epoch comparison', () => {
  const registry: FeatureRegistryEntry[] = [
    {
      id: 'card_open',
      label: 'Открытие карточки',
      surface: 'board',
      category: 'core',
      addedAt: '2026-12-01',
      reviewStatus: 'observed'
    },
    {
      id: 'tab_done',
      label: 'Вкладка Выполненные',
      surface: 'toolbar',
      category: 'standard',
      addedAt: '2026-12-01',
      reviewStatus: 'observed'
    },
    {
      id: 'launch_browser_check',
      label: 'Проверка в браузере',
      surface: 'launch',
      category: 'standard',
      addedAt: '2026-12-01',
      reviewStatus: 'observed'
    },
    {
      id: 'drawer_blocker_jump',
      label: 'Переход по блокеру',
      surface: 'drawer',
      category: 'standard',
      addedAt: '2026-12-12', // only 4 active days since added
      reviewStatus: 'observed'
    },
    {
      id: 'activity_stop',
      label: 'Остановка запуска',
      surface: 'activity',
      category: 'emergency',
      addedAt: '2026-12-01',
      reviewStatus: 'observed'
    },
    {
      id: 'entry_open_native_tasks',
      label: 'Стандартные задачи Orca',
      surface: 'entry',
      category: 'standard',
      addedAt: '2026-12-01',
      reviewStatus: 'pinned',
      reviewNote: 'Оставляем на всякий случай'
    },
    {
      id: 'standalone_drag_drop',
      label: 'Перетаскивание карточки',
      surface: 'board',
      category: 'standard',
      addedAt: '2026-12-01',
      reviewStatus: 'snoozed',
      snoozeUntil: '2026-12-10' // expired before 2026-12-16
    },
    {
      id: 'drawer_tab_spec',
      label: 'Вкладка Спецификация',
      surface: 'drawer',
      category: 'standard',
      addedAt: '2026-12-01',
      reviewStatus: 'snoozed',
      snoozeUntil: '2027-01-20' // still snoozed
    }
  ]

  let ledger = createEmptyUsageLedger(Date.parse('2026-12-01T12:00:00Z'))
  // Simulate 15 active days: 2026-12-01 .. 2026-12-15 (days 1-7 in epoch-1, days 8-15 in epoch-2)
  for (let i = 0; i < 15; i += 1) {
    const dayStr = `2026-12-${String(i + 1).padStart(2, '0')}T12:00:00Z`
    const ts = Date.parse(dayStr)
    const epoch = i < 7 ? 'epoch-1' : 'epoch-2'
    const project = i % 3 === 0 ? 'lfi' : 'launchfunded'
    ledger = appendUsageBatch(
      ledger,
      {
        boardOpened: { project, ts },
        events: [
          {
            ts: ts + 1000,
            project,
            kind: 'action',
            featureId: 'card_open',
            cardKind: 'discussion',
            taskId: 'LFI-1401',
            outcome: 'ok'
          },
          ...(i === 14
            ? [
                // 5 repeated card opens on one day (including the one above) -> repeated visit hotspot
                { ts: ts + 5000, project, kind: 'action' as const, featureId: 'card_open' as const, taskId: 'LFI-1401', outcome: 'ok' as const },
                { ts: ts + 10000, project, kind: 'action' as const, featureId: 'card_open' as const, taskId: 'LFI-1401', outcome: 'ok' as const },
                { ts: ts + 15000, project, kind: 'action' as const, featureId: 'card_open' as const, taskId: 'LFI-1401', outcome: 'ok' as const },
                { ts: ts + 20000, project, kind: 'action' as const, featureId: 'card_open' as const, taskId: 'LFI-1401', outcome: 'ok' as const },
                {
                  ts: ts + 25000,
                  project,
                  kind: 'friction' as const,
                  featureId: 'card_open' as const,
                  frictionKind: 'quick_card_bounce' as const,
                  cardKind: 'discussion' as const,
                  taskId: 'LFI-1401'
                },
                {
                  ts: ts + 30000,
                  project,
                  kind: 'friction' as const,
                  featureId: 'lfi_run_open' as const,
                  frictionKind: 'disabled_click' as const,
                  detail: 'code_run_busy'
                }
              ]
            : [])
        ],
        exposures: [
          { ts, project, featureId: 'tab_done', count: 1 },
          { ts, project, featureId: 'activity_stop', count: 1 },
          { ts, project, featureId: 'standalone_drag_drop', count: 1 },
          { ts, project, featureId: 'drawer_blocker_jump', count: 1 }
          // launch_browser_check has 0 exposures -> no_occasion
        ]
      },
      { now: ts + 60_000, epoch }
    )
  }

  const now = Date.parse('2026-12-16T12:00:00Z')
  const report = buildUsageAuditReport(ledger, registry, {
    now,
    currentEpoch: 'epoch-2',
    maturityActiveDays: 14
  })

  assert.equal(report.totalActiveDays, 15)
  assert.equal(report.projects.length, 2)

  const byId = new Map(report.features.map((f) => [f.id, f]))
  assert.equal(byId.get('card_open')?.bucket, 'active')
  assert.equal(byId.get('tab_done')?.bucket, 'removal_candidate')
  assert.equal(byId.get('launch_browser_check')?.bucket, 'no_occasion')
  assert.equal(byId.get('drawer_blocker_jump')?.bucket, 'too_early')
  assert.equal(byId.get('activity_stop')?.bucket, 'emergency_unused')
  assert.equal(byId.get('entry_open_native_tasks')?.bucket, 'pinned')
  assert.equal(byId.get('standalone_drag_drop')?.bucket, 'snooze_expired')
  assert.equal(byId.get('drawer_tab_spec')?.bucket, 'snoozed')

  assert.equal(report.epochComparison?.current.epoch, 'epoch-2')
  assert.equal(report.epochComparison?.previous?.epoch, 'epoch-1')
  assert.equal(report.frictionHotspots.length, 2)
  assert.equal(report.repeatedCardVisits.length, 1)
  assert.equal(report.repeatedCardVisits[0].taskId, 'LFI-1401')
  assert.equal(report.repeatedCardVisits[0].maxOpensInDay, 5)

  // Project filter narrows scope cleanly
  const lfiOnly = buildUsageAuditReport(ledger, registry, {
    now,
    currentEpoch: 'epoch-2',
    project: 'lfi',
    maturityActiveDays: 14
  })
  assert.equal(lfiOnly.totalActiveDays, 5)

  const md = formatUsageAuditMarkdown(report)
  assert.ok(md.includes('Кандидаты на удаление'))
  assert.ok(md.includes('tab_done'))
  assert.ok(md.includes('Точки трения'))
  assert.ok(md.includes('LFI-1401'))
  assert.ok(md.includes('epoch-2'))
})

test('applyUsageReset preserves same-day post-reset events and exposures, used snoozed features count as active, and worktree paths map to repo name', () => {
  assert.equal(
    projectNameFromWorkspace({ path: '/Users/dev/.orca/worktrees/launchfunded/feat-x' }),
    'launchfunded'
  )
  assert.equal(
    projectNameFromWorkspace({ path: '/Users/dev/projects/launchfunded/.lfi/worktrees/lfi-10' }),
    'launchfunded'
  )

  const morning = Date.parse('2026-12-23T09:00:00Z')
  const resetAt = Date.parse('2026-12-23T12:00:00Z')
  const afternoon = Date.parse('2026-12-23T15:00:00Z')

  let ledger = createEmptyUsageLedger(morning)
  ledger = appendUsageBatch(
    ledger,
    {
      boardOpened: { project: 'launchfunded', ts: morning },
      events: [
        { ts: morning + 100, project: 'launchfunded', kind: 'action', featureId: 'card_open', outcome: 'ok' },
        { ts: afternoon, project: 'lfi', kind: 'action', featureId: 'drawer_tab_spec', outcome: 'ok' }
      ],
      exposures: [
        { ts: morning, project: 'launchfunded', featureId: 'tab_done', count: 1 },
        { ts: afternoon, project: 'lfi', featureId: 'drawer_tab_spec', count: 1 }
      ]
    },
    { now: afternoon, epoch: 'epoch-1' }
  )

  // Reset at noon on the SAME calendar day -> morning wiped, afternoon in workspace B survives!
  ledger = applyUsageReset(ledger, resetAt)
  assert.equal(ledger.events.length, 1)
  assert.equal(ledger.events[0].featureId, 'drawer_tab_spec')
  assert.equal(Object.keys(ledger.activeDays).length, 1)
  assert.equal(Object.values(ledger.exposures).length, 1)
  assert.equal(Object.values(ledger.exposures)[0].featureId, 'drawer_tab_spec')

  // Used snoozed feature counts as 'active', never 'snooze_expired'
  const report = buildUsageAuditReport(
    ledger,
    [
      {
        id: 'drawer_tab_spec',
        label: 'Вкладка Спецификация',
        surface: 'drawer',
        category: 'standard',
        addedAt: '2026-12-01',
        reviewStatus: 'snoozed',
        snoozeUntil: '2026-12-10'
      }
    ],
    { now: afternoon, currentEpoch: 'epoch-1' }
  )
  assert.equal(report.features[0].bucket, 'active')
})
