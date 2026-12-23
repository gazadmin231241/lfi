import { assert, test } from 'orca/testing'
import { buildBoardModel } from './board-model'
import {
  buildAgentPrompt,
  buildAgySplitCommand,
  buildLfiRunCommand,
  buildLfiRunPickerGroups,
  extractTerminalReplySummary,
  findMissingBlockers,
  getCardLaunchAction,
  getSubtaskLaunchAction,
  parseLfiRunTerminalOutput,
  parseOrcaTabsFromLayouts
} from './lfi-launch'
import { parseReadTerminalResponse, parseSplitTabResponse } from './worker-orca-cli'
import type { LfiFeature, LfiSnapshot, LfiTask } from './protocol'

function makeTask(overrides: Partial<LfiTask> & { id: string; num: number }): LfiTask {
  return {
    status: 'READY',
    slug: `task-${overrides.num}`,
    title: `Задача ${overrides.num}`,
    summary: `Краткое описание ${overrides.num}`,
    type: 'task',
    tier: 'standard',
    blockedBy: [],
    openBlockers: [],
    specId: null,
    isMap: false,
    sourceMapIds: [],
    featureSlug: null,
    featureDirName: null,
    featureDone: false,
    isFeatureRoot: false,
    relativePath: `.scratch/[${overrides.status ?? 'READY'}] ${overrides.id} — task-${overrides.num}.md`,
    updatedAt: 1000 + overrides.num,
    ...overrides
  }
}

function makeFeature(overrides: Partial<LfiFeature> & { slug: string }): LfiFeature {
  return {
    dirName: overrides.slug,
    title: overrides.slug,
    specId: null,
    isMap: false,
    rootClosed: false,
    sourceMapIds: [],
    done: false,
    totalIssues: 0,
    doneIssues: 0,
    openIssues: 0,
    specCount: 1,
    updatedAt: 2000,
    ...overrides
  }
}

function makeSnapshot(tasks: LfiTask[], features: LfiFeature[]): LfiSnapshot {
  return {
    workspaceId: 'ws-1',
    workspaceName: 'launchfunded',
    workspaceBranch: 'main',
    workspacePath: '/repo',
    workspaces: [],
    hasScratch: true,
    tasks,
    features,
    counts: {
      total: tasks.length,
      active: tasks.length,
      spec: 0,
      ready: 0,
      running: 0,
      blocked: 0,
      done: 0,
      cancelled: 0
    },
    scannedAt: 5000
  }
}

test('maps every card and subtask type to the agreed launch action and builds exact prompts', () => {
  const mapSpec = makeTask({
    id: 'LFI-1401',
    num: 1401,
    status: 'SPEC',
    type: 'spec',
    isMap: true,
    slug: 'map-copy-trading',
    title: 'Карта: копитрейдинг',
    featureSlug: 'copy-trading',
    featureDirName: 'copy-trading',
    isFeatureRoot: true,
    relativePath: '.scratch/copy-trading/[SPEC] LFI-1401 — map-copy-trading.md'
  })
  const mapTicket = makeTask({
    id: 'LFI-1409',
    num: 1409,
    status: 'READY',
    type: 'prototype',
    featureSlug: 'copy-trading',
    featureDirName: 'copy-trading',
    relativePath: '.scratch/copy-trading/issues/[READY] LFI-1409 — calibration.md'
  })
  const mapCodeTask = makeTask({
    id: 'LFI-1417',
    num: 1417,
    status: 'READY',
    type: 'task',
    featureSlug: 'copy-trading',
    featureDirName: 'copy-trading',
    relativePath: '.scratch/copy-trading/issues/[READY] LFI-1417 — fix-funding.md'
  })

  const readyMapSpec = makeTask({
    id: 'LFI-1143',
    num: 1143,
    status: 'SPEC',
    type: 'spec',
    isMap: true,
    slug: 'map-ready',
    title: 'Карта: готова',
    featureSlug: 'ready-map',
    featureDirName: 'ready-map',
    isFeatureRoot: true,
    relativePath: '.scratch/ready-map/[SPEC] LFI-1143 — map-ready.md'
  })
  const readyMapTicket = makeTask({
    id: 'LFI-1144',
    num: 1144,
    status: 'DONE',
    type: 'grilling',
    featureSlug: 'ready-map',
    featureDirName: 'ready-map',
    relativePath: '.scratch/ready-map/issues/[DONE] LFI-1144 — q1.md'
  })

  const devSpec = makeTask({
    id: 'LFI-1421',
    num: 1421,
    status: 'SPEC',
    type: 'spec',
    featureSlug: 'certs',
    featureDirName: 'certs',
    isFeatureRoot: true,
    relativePath: '.scratch/certs/[SPEC] LFI-1421 — certs.md'
  })
  const devTask = makeTask({
    id: 'LFI-1418',
    num: 1418,
    status: 'READY',
    type: 'task',
    featureSlug: 'certs',
    featureDirName: 'certs',
    relativePath: '.scratch/certs/issues/[READY] LFI-1418 — via-api.md'
  })
  const browserCheck = makeTask({
    id: 'LFI-1420',
    num: 1420,
    status: 'READY',
    type: 'check',
    slug: 'browser-check-certs',
    featureSlug: 'review-only',
    featureDirName: 'review-only',
    relativePath: '.scratch/review-only/issues/[READY] LFI-1420 — browser-check-certs.md'
  })
  const reviewSpec = makeTask({
    id: 'LFI-1422',
    num: 1422,
    status: 'SPEC',
    type: 'spec',
    featureSlug: 'review-only',
    featureDirName: 'review-only',
    isFeatureRoot: true,
    relativePath: '.scratch/review-only/[SPEC] LFI-1422 — review-only.md'
  })
  const prodCheck = makeTask({
    id: 'LFI-1423',
    num: 1423,
    status: 'READY',
    type: 'check',
    slug: 'prod-check-certs',
    featureSlug: 'review-only',
    featureDirName: 'review-only',
    relativePath: '.scratch/review-only/issues/[READY] LFI-1423 — prod-check-certs.md'
  })
  const standaloneTask = makeTask({
    id: 'LFI-1450',
    num: 1450,
    status: 'READY',
    type: 'task',
    relativePath: '.scratch/[READY] LFI-1450 — solo-fix.md'
  })

  const snapshot = makeSnapshot(
    [
      mapSpec,
      mapTicket,
      mapCodeTask,
      readyMapSpec,
      readyMapTicket,
      devSpec,
      devTask,
      reviewSpec,
      browserCheck,
      prodCheck,
      standaloneTask
    ],
    [
      makeFeature({ slug: 'copy-trading', specId: 'LFI-1401', isMap: true, totalIssues: 2, openIssues: 2 }),
      makeFeature({ slug: 'ready-map', specId: 'LFI-1143', isMap: true, totalIssues: 1, doneIssues: 1 }),
      makeFeature({ slug: 'certs', specId: 'LFI-1421', totalIssues: 1, openIssues: 1 }),
      makeFeature({ slug: 'review-only', specId: 'LFI-1422', totalIssues: 2, openIssues: 2 })
    ]
  )

  const model = buildBoardModel(snapshot)
  const mapCard = model.activeCards.find((c) => c.id === 'LFI-1401')!
  const readyCard = model.activeCards.find((c) => c.id === 'LFI-1143')!
  const devCard = model.activeCards.find((c) => c.id === 'LFI-1421')!
  const reviewCard = model.activeCards.find((c) => c.id === 'LFI-1422')!
  const soloCard = model.activeCards.find((c) => c.id === 'LFI-1450')!

  // Card-level actions
  assert.equal(getCardLaunchAction(mapCard)?.kind, 'wayfinder')
  assert.equal(getCardLaunchAction(readyCard)?.kind, 'wayfinder-spec')
  assert.equal(getCardLaunchAction(devCard), null)
  assert.equal(getCardLaunchAction(reviewCard)?.kind, 'browser-check')
  assert.equal(getCardLaunchAction(soloCard)?.kind, 'implement')
  assert.equal(getCardLaunchAction(soloCard)?.specPath, null)

  // Subtask-level actions
  const ticketAction = getSubtaskLaunchAction(mapCard, mapTicket)
  assert.equal(ticketAction?.kind, 'wayfinder')
  assert.equal(ticketAction?.mapPath, mapSpec.relativePath)

  const mapTaskAction = getSubtaskLaunchAction(mapCard, mapCodeTask)
  assert.equal(mapTaskAction?.kind, 'implement')
  assert.equal(mapTaskAction?.specPath, null) // map root is not a dev spec

  const devTaskAction = getSubtaskLaunchAction(devCard, devTask)
  assert.equal(devTaskAction?.kind, 'implement')
  assert.equal(devTaskAction?.specPath, devSpec.relativePath)

  assert.equal(getSubtaskLaunchAction(reviewCard, browserCheck)?.kind, 'browser-check')
  assert.equal(getSubtaskLaunchAction(reviewCard, prodCheck), null)
  assert.equal(getSubtaskLaunchAction(readyCard, readyMapTicket), null) // DONE subtask

  // Exact prompt shapes
  const wfMapPrompt = buildAgentPrompt({
    kind: 'wayfinder',
    taskId: 'LFI-1401',
    taskPath: mapSpec.relativePath,
    mapPath: mapSpec.relativePath,
    specPath: null
  })
  assert.ok(wfMapPrompt.startsWith('/wayfinder .scratch/copy-trading/[SPEC] LFI-1401'))

  const wfTicketPrompt = buildAgentPrompt({
    kind: 'wayfinder',
    taskId: 'LFI-1409',
    taskPath: mapTicket.relativePath,
    mapPath: mapSpec.relativePath,
    specPath: null
  })
  assert.ok(wfTicketPrompt.startsWith('/wayfinder '))
  assert.ok(wfTicketPrompt.includes(mapSpec.relativePath))
  assert.ok(wfTicketPrompt.includes(mapTicket.relativePath))

  const wfSpecPrompt = buildAgentPrompt({
    kind: 'wayfinder-spec',
    taskId: 'LFI-1143',
    taskPath: readyMapSpec.relativePath,
    mapPath: readyMapSpec.relativePath,
    specPath: null
  })
  assert.ok(wfSpecPrompt.startsWith('/wayfinder '))
  assert.ok(wfSpecPrompt.includes('/to-spec'))
  assert.ok(wfSpecPrompt.includes('/to-tickets'))

  const soloImplPrompt = buildAgentPrompt({
    kind: 'implement',
    taskId: 'LFI-1450',
    taskPath: standaloneTask.relativePath,
    mapPath: null,
    specPath: null
  })
  assert.ok(soloImplPrompt.startsWith('/implement .scratch/[READY] LFI-1450'))
  assert.ok(!soloImplPrompt.includes('Спецификация:'))

  const specImplPrompt = buildAgentPrompt({
    kind: 'implement',
    taskId: 'LFI-1418',
    taskPath: devTask.relativePath,
    mapPath: null,
    specPath: devSpec.relativePath
  })
  assert.ok(specImplPrompt.includes(devSpec.relativePath))

  const checkPrompt = buildAgentPrompt({
    kind: 'browser-check',
    taskId: 'LFI-1420',
    taskPath: browserCheck.relativePath,
    mapPath: null,
    specPath: null
  })
  assert.ok(checkPrompt.startsWith('/browser-check .scratch/review-only/issues/[READY] LFI-1420'))
})

test('builds lfi run accordion groups, warns on missing blockers, and safely constructs shell commands', () => {
  const spec = makeTask({
    id: 'LFI-1421',
    num: 1421,
    status: 'SPEC',
    type: 'spec',
    title: 'Загрузка сертификатов',
    featureSlug: 'certs',
    featureDirName: 'certs',
    isFeatureRoot: true
  })
  const t1 = makeTask({
    id: 'LFI-1418',
    num: 1418,
    status: 'READY',
    type: 'task',
    summary: 'Перевести PNG на наш API',
    featureSlug: 'certs',
    featureDirName: 'certs'
  })
  const t2 = makeTask({
    id: 'LFI-1419',
    num: 1419,
    status: 'BLOCKED',
    type: 'task',
    blockedBy: ['LFI-1418'],
    openBlockers: ['LFI-1418'],
    summary: 'Скрыть пустые турнирные вкладки',
    featureSlug: 'certs',
    featureDirName: 'certs'
  })
  const check = makeTask({
    id: 'LFI-1420',
    num: 1420,
    status: 'BLOCKED',
    type: 'check',
    slug: 'browser-check-certs',
    featureSlug: 'certs',
    featureDirName: 'certs'
  })
  const solo = makeTask({
    id: 'LFI-1450',
    num: 1450,
    status: 'READY',
    type: 'task',
    summary: 'Быстрый фикс'
  })
  const doneTask = makeTask({
    id: 'LFI-1451',
    num: 1451,
    status: 'DONE',
    type: 'task'
  })

  const groups = buildLfiRunPickerGroups(
    makeSnapshot(
      [spec, t1, t2, check, solo, doneTask],
      [makeFeature({ slug: 'certs', specId: 'LFI-1421', title: 'Загрузка сертификатов', totalIssues: 3, openIssues: 3 })]
    )
  )

  assert.equal(groups.length, 2)
  assert.equal(groups[0].specId, 'LFI-1421')
  assert.deepEqual(
    groups[0].tasks.map((t) => t.id),
    ['LFI-1418', 'LFI-1419']
  )
  assert.equal(groups[1].key, 'standalone')
  assert.deepEqual(
    groups[1].tasks.map((t) => t.id),
    ['LFI-1450']
  )

  // Selecting LFI-1419 without LFI-1418 triggers missing blocker warning
  assert.deepEqual(findMissingBlockers(new Set(['LFI-1419']), groups), [
    { taskId: 'LFI-1419', missingBlockers: ['LFI-1418'] }
  ])
  assert.deepEqual(findMissingBlockers(new Set(['LFI-1418', 'LFI-1419']), groups), [])

  // Safe command construction (format string uses %s so zsh echo cannot false-trigger exit marker)
  const runCmd = buildLfiRunCommand(['LFI-1418', 'LFI-1419'], 'run-123')
  assert.ok(runCmd.includes('lfi run LFI-1418 LFI-1419'))
  assert.ok(runCmd.includes("[LFI-BOARD:EXIT:%s:%s]"))
  assert.ok(runCmd.includes("'run-123'"))
  assert.equal(parseLfiRunTerminalOutput([runCmd], 'run-123', ['LFI-1418']).finished, false)
  assert.throws(() => buildLfiRunCommand(['LFI-1; rm -rf /'], 'run-123'))

  const agyCmd = buildAgySplitCommand("/wayfinder .scratch/it's/[SPEC] LFI-1 — map.md")
  assert.equal(agyCmd, "agy -i '/wayfinder .scratch/it'\\''s/[SPEC] LFI-1 — map.md'")
})

test('parses live lfi run terminal output, agent reply tails, and Orca visualLayouts tabs', () => {
  const parsedRunning = parseLfiRunTerminalOutput(
    [
      '==================================================',
      'Итерация 1',
      '==================================================',
      '  Доступны: LFI-1418, LFI-1419',
      '  LFI-1418 · agy:gemini-4-neon-high · high'
    ],
    'run-1',
    ['LFI-1418', 'LFI-1419']
  )
  assert.equal(parsedRunning.finished, false)
  assert.equal(parsedRunning.currentTaskId, 'LFI-1418')
  assert.equal(parsedRunning.stage, 'Итерация 1')

  const parsedDone = parseLfiRunTerminalOutput(
    [
      '  Завершено: LFI-1418, LFI-1419',
      '  Расход: 4 вызова, 12м 10с',
      '[LFI-BOARD:EXIT:run-1:0]'
    ],
    'run-1',
    ['LFI-1418', 'LFI-1419']
  )
  assert.equal(parsedDone.finished, true)
  assert.equal(parsedDone.exitCode, 0)
  assert.deepEqual(parsedDone.completedIds, ['LFI-1418', 'LFI-1419'])
  assert.ok(parsedDone.summary?.includes('Завершено: LFI-1418, LFI-1419'))

  const parsedError = parseLfiRunTerminalOutput(
    [
      'Локальная main не может сверить доставленные коммиты из origin/main: ветки разошлись.',
      '[LFI-BOARD:EXIT:run-2:1]'
    ],
    'run-2',
    ['LFI-1418']
  )
  assert.equal(parsedError.finished, true)
  assert.equal(parsedError.exitCode, 1)
  assert.ok(parsedError.error?.includes('ветки разошлись'))

  const replySummary = extractTerminalReplySummary([
    'Готово: сертификаты теперь загружаются через наш API, все 14 тестов прошли.',
    'Коммит a1b2c3d создан в ветке main.',
    '────────────────────────────────────────',
    '> Auto mode: edits & safe commands auto-approved'
  ])
  assert.equal(replySummary, 'Коммит a1b2c3d создан в ветке main.')

  const tabs = parseOrcaTabsFromLayouts(
    {
      ok: true,
      result: {
        visualLayouts: [
          {
            worktreeId: 'ws-other',
            root: {
              type: 'group',
              tabs: [
                {
                  tabId: 'tab-wrong',
                  title: 'Other WS',
                  panes: { type: 'terminal', handle: 'term_wrong', leafId: 'lx', connected: true }
                }
              ]
            }
          },
          {
            worktreeId: 'ws-1',
            root: {
              type: 'group',
              activeTabId: 'tab-1',
              tabs: [
                {
                  tabId: 'tab-1',
                  title: 'Анализ задач',
                  activeLeafId: 'leaf-2',
                  panes: {
                    type: 'pane-split',
                    direction: 'vertical',
                    first: { type: 'terminal', handle: 'term_1', leafId: 'leaf-1', connected: true },
                    second: {
                      type: 'terminal',
                      handle: 'term_2',
                      leafId: 'leaf-2',
                      connected: true,
                      active: true
                    }
                  }
                },
                {
                  tabId: 'tab-lfi',
                  title: 'LFI run',
                  activeLeafId: 'leaf-3',
                  panes: { type: 'terminal', handle: 'term_3', leafId: 'leaf-3', connected: true }
                }
              ]
            }
          }
        ]
      }
    },
    'ws-1'
  )
  assert.equal(tabs.length, 1)
  assert.equal(tabs[0].tabId, 'tab-1')
  assert.equal(tabs[0].title, 'Анализ задач')
  assert.equal(tabs[0].paneCount, 2)
  assert.equal(tabs[0].anchorHandle, 'term_2')

  // Never falls back to another worktree's tabs when current workspace has no layout
  assert.deepEqual(
    parseOrcaTabsFromLayouts(
      {
        ok: true,
        result: {
          visualLayouts: [
            {
              worktreeId: 'ws-other',
              root: {
                type: 'group',
                tabs: [
                  {
                    tabId: 'tab-wrong',
                    title: 'Other WS',
                    panes: { type: 'terminal', handle: 'term_wrong', leafId: 'lx', connected: true }
                  }
                ]
              }
            }
          ]
        }
      },
      'ws-missing'
    ),
    []
  )

  // Reused LFI run terminal ignores previous run markers before the new run's start marker prints
  const stalePrevRun = parseLfiRunTerminalOutput(
    ['[LFI-BOARD:START:old-run]', '  Завершено: LFI-100', '[LFI-BOARD:EXIT:old-run:0]'],
    'new-run',
    ['LFI-1418']
  )
  assert.equal(stalePrevRun.started, false)
  assert.equal(stalePrevRun.finished, false)

  // Real Orca CLI JSON shapes: result.split and result.terminal.tail
  assert.deepEqual(
    parseSplitTabResponse({
      ok: true,
      result: {
        split: { handle: 'term_new', ptyId: 'ws-1@@abc', tabId: 'tab-1', leafId: 'leaf-9' }
      }
    }),
    { handle: 'term_new', ptyId: 'ws-1@@abc', tabId: 'tab-1', leafId: 'leaf-9' }
  )
  assert.deepEqual(
    parseReadTerminalResponse(
      { ok: true, result: { terminal: { tail: ['line 1', 'line 2'], truncated: false } } },
      50
    ),
    { lines: ['line 1', 'line 2'], truncated: false }
  )
})
