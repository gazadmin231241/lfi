import { assert, test } from 'orca/testing'
import {
  buildBoardModel,
  filterBoardCards,
  formatStatusBarSummary,
  stageToStandaloneStatus
} from './board-model'
import type { LfiFeature, LfiSnapshot, LfiTask } from './protocol'

function makeTask(overrides: Partial<LfiTask> & { id: string; num: number }): LfiTask {
  return {
    status: 'READY',
    slug: `task-${overrides.num}`,
    title: `Задача ${overrides.num}`,
    summary: '',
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
    dirName: overrides.done ? `[DONE 1-2] ${overrides.slug}` : overrides.slug,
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

function makeSnapshot(features: LfiFeature[], tasks: LfiTask[]): LfiSnapshot {
  return {
    workspaceId: 'ws-1',
    workspaceName: 'main',
    workspaceBranch: 'main',
    workspacePath: '/tmp/repo',
    workspaces: [],
    hasScratch: true,
    tasks,
    features,
    counts: {
      total: tasks.length,
      active: tasks.filter((t) => t.status !== 'DONE' && t.status !== 'CANCELLED' && !t.featureDone).length,
      spec: tasks.filter((t) => t.status === 'SPEC').length,
      ready: tasks.filter((t) => t.status === 'READY').length,
      running: tasks.filter((t) => t.status === 'RUNNING').length,
      blocked: tasks.filter((t) => t.status === 'BLOCKED').length,
      done: tasks.filter((t) => t.status === 'DONE').length,
      cancelled: tasks.filter((t) => t.status === 'CANCELLED').length
    },
    scannedAt: 5000
  }
}

test('routes features into queue, in-progress, review, awaiting-tasks, and done stages', () => {
  const features: LfiFeature[] = [
    makeFeature({ slug: 'certs', title: 'Сертификаты', specId: 'LFI-1421', updatedAt: 100 }),
    makeFeature({ slug: 'syndicates', title: 'Копитрейдинг', specId: 'LFI-1401', isMap: true, updatedAt: 200 }),
    makeFeature({ slug: 'logs', title: 'Логи 30 дней', specId: 'LFI-1224', updatedAt: 300 }),
    makeFeature({ slug: 'empty-spec', title: 'Спека без задач', specId: 'LFI-1500', updatedAt: 350 }),
    makeFeature({ slug: 'mobile-map', title: 'Карта мобайл', specId: 'LFI-1304', isMap: true, updatedAt: 400 }),
    makeFeature({
      slug: 'quotes',
      title: 'Котировки',
      specId: 'LFI-1110',
      sourceMapIds: ['LFI-1304'],
      done: true,
      updatedAt: 500
    })
  ]

  const tasks: LfiTask[] = [
    // certs: 0/3 done (2 READY tasks + 1 BLOCKED check) -> queue
    makeTask({ id: 'LFI-1421', num: 1421, status: 'SPEC', type: 'spec', featureSlug: 'certs', isFeatureRoot: true }),
    makeTask({ id: 'LFI-1418', num: 1418, status: 'READY', type: 'task', featureSlug: 'certs' }),
    makeTask({ id: 'LFI-1419', num: 1419, status: 'READY', type: 'task', featureSlug: 'certs' }),
    makeTask({
      id: 'LFI-1420',
      num: 1420,
      status: 'BLOCKED',
      type: 'check',
      featureSlug: 'certs',
      blockedBy: ['LFI-1418', 'LFI-1419'],
      openBlockers: ['LFI-1418', 'LFI-1419']
    }),

    // syndicates: 1 DONE + 1 READY (grilling) + 1 CANCELLED task -> in-progress, isDiscussion=true, progress 1/2
    makeTask({ id: 'LFI-1401', num: 1401, status: 'SPEC', type: 'spec', isMap: true, featureSlug: 'syndicates', isFeatureRoot: true }),
    makeTask({ id: 'LFI-1402', num: 1402, status: 'DONE', type: 'grilling', featureSlug: 'syndicates' }),
    makeTask({ id: 'LFI-1403', num: 1403, status: 'READY', type: 'grilling', featureSlug: 'syndicates' }),
    makeTask({ id: 'LFI-1404', num: 1404, status: 'CANCELLED', type: 'task', featureSlug: 'syndicates' }),

    // logs: 1 DONE task + 1 READY check -> review
    makeTask({ id: 'LFI-1224', num: 1224, status: 'SPEC', type: 'spec', featureSlug: 'logs', isFeatureRoot: true }),
    makeTask({ id: 'LFI-1225', num: 1225, status: 'DONE', type: 'task', featureSlug: 'logs' }),
    makeTask({ id: 'LFI-1229', num: 1229, status: 'READY', type: 'check', featureSlug: 'logs' }),

    // empty-spec: no subtasks yet -> queue with awaitingTasks=true
    makeTask({ id: 'LFI-1500', num: 1500, status: 'SPEC', type: 'spec', featureSlug: 'empty-spec', isFeatureRoot: true }),

    // mobile-map: all 2 planning issues DONE AND linked by LFI-1110 -> done tab with isDiscussion=true
    makeTask({ id: 'LFI-1304', num: 1304, status: 'SPEC', type: 'spec', isMap: true, featureSlug: 'mobile-map', isFeatureRoot: true }),
    makeTask({ id: 'LFI-1305', num: 1305, status: 'DONE', type: 'grilling', featureSlug: 'mobile-map' }),
    makeTask({ id: 'LFI-1306', num: 1306, status: 'DONE', type: 'prototype', featureSlug: 'mobile-map' }),

    // quotes: [DONE] dev folder referencing LFI-1304 -> done tab with isDiscussion=false
    makeTask({
      id: 'LFI-1110',
      num: 1110,
      status: 'SPEC',
      type: 'spec',
      sourceMapIds: ['LFI-1304'],
      featureSlug: 'quotes',
      featureDone: true,
      isFeatureRoot: true
    }),
    makeTask({ id: 'LFI-1111', num: 1111, status: 'DONE', type: 'task', featureSlug: 'quotes', featureDone: true })
  ]

  const model = buildBoardModel(makeSnapshot(features, tasks))

  assert.equal(model.stageCounts.queue, 2)
  assert.equal(model.stageCounts.inProgress, 1)
  assert.equal(model.stageCounts.review, 1)
  assert.equal(model.stageCounts.active, 4)
  assert.equal(model.stageCounts.done, 2)

  const queueCards = model.activeCards.filter((c) => c.stage === 'queue')
  assert.equal(queueCards[0].id, 'LFI-1421')
  assert.equal(queueCards[0].awaitingTasks, false)
  assert.equal(queueCards[0].isDiscussion, false)
  assert.equal(queueCards[0].stalled, false)
  assert.deepEqual(queueCards[0].progress, { done: 0, total: 3 })

  assert.equal(queueCards[1].id, 'LFI-1500')
  assert.equal(queueCards[1].awaitingTasks, true)
  assert.equal(queueCards[1].isDiscussion, false)
  assert.equal(queueCards[1].progress, null)

  const inProg = model.activeCards.find((c) => c.stage === 'in-progress')
  assert.equal(inProg?.id, 'LFI-1401')
  assert.equal(inProg?.isDiscussion, true)
  assert.equal(inProg?.readyForSpec, false)
  assert.deepEqual(inProg?.progress, { done: 1, total: 2 })

  const review = model.activeCards.find((c) => c.stage === 'review')
  assert.equal(review?.id, 'LFI-1224')
  assert.equal(review?.isDiscussion, false)
  assert.deepEqual(review?.progress, { done: 1, total: 2 })

  assert.equal(model.doneCards.length, 2)
  assert.equal(model.doneCards[0].id, 'LFI-1110')
  assert.equal(model.doneCards[0].isDiscussion, false)
  assert.equal(model.doneCards[1].id, 'LFI-1304')
  assert.equal(model.doneCards[1].isDiscussion, true)
  assert.equal(model.doneCards[1].readyForSpec, false)
  assert.equal(model.doneCards[1].linkedSpecs.length, 1)
  assert.equal(model.doneCards[1].linkedSpecs[0].id, 'LFI-1110')
  assert.deepEqual(model.doneCards[1].progress, { done: 2, total: 2 })
  assert.equal(filterBoardCards(model.doneCards, 'обсуждение').map((c) => c.id).join(','), 'LFI-1304')
})

test('keeps completed discussions in progress until linked to a dev spec or closed manually', () => {
  const features: LfiFeature[] = [
    makeFeature({ slug: 'new-map', title: 'Новая карта', specId: 'LFI-2001', isMap: true, updatedAt: 900 }),
    makeFeature({
      slug: 'active-map',
      title: 'Текущее обсуждение',
      specId: 'LFI-1401',
      isMap: true,
      updatedAt: 800
    }),
    makeFeature({
      slug: 'mixed-ready-map',
      title: 'Смешанная карта без спеки',
      specId: 'LFI-1450',
      isMap: true,
      done: true,
      updatedAt: 100
    }),
    makeFeature({
      slug: 'ha-research',
      title: 'Переход на облачную базу',
      specId: 'LFI-1143',
      updatedAt: 200
    }),
    makeFeature({
      slug: 'reopened-linked-map',
      title: 'Карта с доп-вопросом',
      specId: 'LFI-1322',
      isMap: true,
      updatedAt: 700
    }),
    makeFeature({
      slug: 'linked-dev-spec',
      title: 'Спека выплат',
      specId: 'LFI-1336',
      sourceMapIds: ['LFI-1322'],
      done: true,
      updatedAt: 600
    }),
    makeFeature({
      slug: 'dropped-map',
      title: 'Отменённая идея',
      specId: 'LFI-2002',
      isMap: true,
      rootClosed: true,
      updatedAt: 300
    })
  ]

  const tasks: LfiTask[] = [
    // 0/1 -> queue with isDiscussion=true
    makeTask({ id: 'LFI-2001', num: 2001, status: 'SPEC', type: 'spec', isMap: true, featureSlug: 'new-map', isFeatureRoot: true }),
    makeTask({ id: 'LFI-2005', num: 2005, status: 'READY', type: 'grilling', featureSlug: 'new-map' }),

    // 1/2 -> in-progress (normal discussion, newer updatedAt than readyForSpec cards)
    makeTask({ id: 'LFI-1401', num: 1401, status: 'SPEC', type: 'spec', isMap: true, featureSlug: 'active-map', isFeatureRoot: true }),
    makeTask({ id: 'LFI-1402', num: 1402, status: 'DONE', type: 'grilling', featureSlug: 'active-map' }),
    makeTask({ id: 'LFI-1403', num: 1403, status: 'READY', type: 'task', featureSlug: 'active-map' }),

    // 2/2 mixed map (grilling + side task, even with folder [DONE]) -> stays in-progress with readyForSpec=true
    makeTask({ id: 'LFI-1450', num: 1450, status: 'SPEC', type: 'spec', isMap: true, featureSlug: 'mixed-ready-map', featureDone: true, isFeatureRoot: true }),
    makeTask({ id: 'LFI-1451', num: 1451, status: 'DONE', type: 'grilling', featureSlug: 'mixed-ready-map', featureDone: true }),
    makeTask({ id: 'LFI-1452', num: 1452, status: 'DONE', type: 'task', featureSlug: 'mixed-ready-map', featureDone: true }),

    // 2/2 pure research without map- prefix -> stays in-progress with readyForSpec=true
    makeTask({ id: 'LFI-1143', num: 1143, status: 'SPEC', type: 'spec', featureSlug: 'ha-research', isFeatureRoot: true }),
    makeTask({ id: 'LFI-1152', num: 1152, status: 'DONE', type: 'research', featureSlug: 'ha-research' }),
    makeTask({ id: 'LFI-1153', num: 1153, status: 'DONE', type: 'research', featureSlug: 'ha-research' }),

    // Has linked spec LFI-1336, BUT still has an open ticket -> must remain active in-progress
    makeTask({ id: 'LFI-1322', num: 1322, status: 'SPEC', type: 'spec', isMap: true, featureSlug: 'reopened-linked-map', isFeatureRoot: true }),
    makeTask({ id: 'LFI-1323', num: 1323, status: 'DONE', type: 'grilling', featureSlug: 'reopened-linked-map' }),
    makeTask({ id: 'LFI-1349', num: 1349, status: 'READY', type: 'task', featureSlug: 'reopened-linked-map' }),

    makeTask({ id: 'LFI-1336', num: 1336, status: 'SPEC', type: 'spec', sourceMapIds: ['LFI-1322'], featureSlug: 'linked-dev-spec', featureDone: true, isFeatureRoot: true }),
    makeTask({ id: 'LFI-1337', num: 1337, status: 'DONE', type: 'task', featureSlug: 'linked-dev-spec', featureDone: true }),

    // Manually closed via [DONE] root spec -> moves to done with manuallyClosed=true
    makeTask({ id: 'LFI-2002', num: 2002, status: 'DONE', type: 'spec', isMap: true, featureSlug: 'dropped-map', isFeatureRoot: true }),
    makeTask({ id: 'LFI-2003', num: 2003, status: 'READY', type: 'grilling', featureSlug: 'dropped-map' })
  ]

  const snapshot = makeSnapshot(features, tasks)
  const model = buildBoardModel(snapshot)

  assert.equal(model.stageCounts.queue, 1)
  assert.equal(model.stageCounts.inProgress, 4)
  assert.equal(model.stageCounts.readyForSpec, 2)
  assert.equal(model.stageCounts.done, 2)

  // readyForSpec cards are bumped to the top of in-progress ahead of newer ongoing discussions
  const inProgressCards = model.activeCards.filter((c) => c.stage === 'in-progress')
  assert.deepEqual(
    inProgressCards.map((c) => c.id),
    ['LFI-1143', 'LFI-1450', 'LFI-1401', 'LFI-1322']
  )
  assert.equal(inProgressCards[0].readyForSpec, true)
  assert.equal(inProgressCards[1].readyForSpec, true)
  assert.equal(inProgressCards[2].readyForSpec, false)
  assert.equal(inProgressCards[2].isDiscussion, true)
  assert.equal(inProgressCards[3].readyForSpec, false)

  const dropped = model.doneCards.find((c) => c.id === 'LFI-2002')
  assert.equal(dropped?.isDiscussion, true)
  assert.equal(dropped?.manuallyClosed, true)

  assert.deepEqual(
    filterBoardCards(model.activeCards, 'пора в спеку').map((c) => c.id),
    ['LFI-1143', 'LFI-1450']
  )

  const bar = formatStatusBarSummary(snapshot)
  assert.equal(bar.text, 'Задачи · 4 в работе')
  assert.ok(bar.tooltip.includes('из них 2 пора в спеку'))
})

test('handles cancelled-only discussions, check tasks inside maps, and manually-closed maps that also have a linked spec', () => {
  const features: LfiFeature[] = [
    makeFeature({ slug: 'cancelled-map', title: 'Отменённое обсуждение', specId: 'LFI-3001', isMap: true, updatedAt: 100 }),
    makeFeature({ slug: 'map-with-check', title: 'Карта с проверкой', specId: 'LFI-3002', isMap: true, updatedAt: 200 }),
    makeFeature({ slug: 'dual-closed-map', title: 'Карта со спекой и DONE', specId: 'LFI-3003', isMap: true, rootClosed: true, updatedAt: 300 }),
    makeFeature({ slug: 'dual-spec', title: 'Спека для 3003', specId: 'LFI-3004', sourceMapIds: ['LFI-3003'], done: true, updatedAt: 400 })
  ]

  const tasks: LfiTask[] = [
    // All subtasks CANCELLED -> done, NOT readyForSpec
    makeTask({ id: 'LFI-3001', num: 3001, status: 'SPEC', type: 'spec', isMap: true, featureSlug: 'cancelled-map', isFeatureRoot: true }),
    makeTask({ id: 'LFI-3010', num: 3010, status: 'CANCELLED', type: 'grilling', featureSlug: 'cancelled-map' }),

    // Map with 1 DONE + 1 open check -> stays in-progress (never leaks to browser-check review column)
    makeTask({ id: 'LFI-3002', num: 3002, status: 'SPEC', type: 'spec', isMap: true, featureSlug: 'map-with-check', isFeatureRoot: true }),
    makeTask({ id: 'LFI-3011', num: 3011, status: 'DONE', type: 'grilling', featureSlug: 'map-with-check' }),
    makeTask({ id: 'LFI-3012', num: 3012, status: 'READY', type: 'check', featureSlug: 'map-with-check' }),

    // Both rootClosed AND auto-closed by linked spec -> manuallyClosed=false (reopening root would have no effect)
    makeTask({ id: 'LFI-3003', num: 3003, status: 'DONE', type: 'spec', isMap: true, featureSlug: 'dual-closed-map', isFeatureRoot: true }),
    makeTask({ id: 'LFI-3013', num: 3013, status: 'DONE', type: 'grilling', featureSlug: 'dual-closed-map' }),
    makeTask({ id: 'LFI-3004', num: 3004, status: 'SPEC', type: 'spec', sourceMapIds: ['LFI-3003'], featureSlug: 'dual-spec', featureDone: true, isFeatureRoot: true }),
    makeTask({ id: 'LFI-3014', num: 3014, status: 'DONE', type: 'task', featureSlug: 'dual-spec', featureDone: true })
  ]

  const model = buildBoardModel(makeSnapshot(features, tasks))

  const mapWithCheck = model.activeCards.find((c) => c.id === 'LFI-3002')
  assert.equal(mapWithCheck?.stage, 'in-progress')
  assert.equal(model.stageCounts.review, 0)

  const cancelled = model.doneCards.find((c) => c.id === 'LFI-3001')
  assert.equal(cancelled?.done, true)
  assert.equal(cancelled?.readyForSpec, false)
  assert.equal(cancelled?.manuallyClosed, false)

  const dualClosed = model.doneCards.find((c) => c.id === 'LFI-3003')
  assert.equal(dualClosed?.done, true)
  assert.equal(dualClosed?.manuallyClosed, false)
  assert.equal(dualClosed?.linkedSpecs[0]?.id, 'LFI-3004')
})

test('marks cards stalled only when all open tasks are blocked or depend on an external blocker', () => {
  const features: LfiFeature[] = [
    makeFeature({ slug: 'all-blocked', title: 'Вся заблокирована', specId: 'LFI-10', updatedAt: 100 }),
    makeFeature({ slug: 'ext-blocked', title: 'Внешний блокер', specId: 'LFI-20', updatedAt: 200 }),
    makeFeature({ slug: 'other', title: 'Другая фича', specId: 'LFI-30', updatedAt: 300 })
  ]

  const tasks: LfiTask[] = [
    makeTask({ id: 'LFI-10', num: 10, status: 'SPEC', type: 'spec', featureSlug: 'all-blocked', isFeatureRoot: true }),
    makeTask({ id: 'LFI-11', num: 11, status: 'BLOCKED', type: 'task', featureSlug: 'all-blocked' }),

    makeTask({ id: 'LFI-20', num: 20, status: 'SPEC', type: 'spec', featureSlug: 'ext-blocked', isFeatureRoot: true }),
    makeTask({ id: 'LFI-21', num: 21, status: 'READY', type: 'task', featureSlug: 'ext-blocked' }),
    makeTask({
      id: 'LFI-22',
      num: 22,
      status: 'BLOCKED',
      type: 'task',
      featureSlug: 'ext-blocked',
      blockedBy: ['LFI-31'],
      openBlockers: ['LFI-31']
    }),

    makeTask({ id: 'LFI-30', num: 30, status: 'SPEC', type: 'spec', featureSlug: 'other', isFeatureRoot: true }),
    makeTask({ id: 'LFI-31', num: 31, status: 'RUNNING', type: 'task', featureSlug: 'other' }),

    // standalone blocked task
    makeTask({ id: 'LFI-40', num: 40, status: 'BLOCKED', type: 'task', title: 'Одиночная в блоке' })
  ]

  const model = buildBoardModel(makeSnapshot(features, tasks))
  const byId = new Map(model.activeCards.map((c) => [c.id, c]))

  assert.equal(byId.get('LFI-10')?.stalled, true)
  assert.equal(byId.get('LFI-20')?.stalled, true)
  assert.equal(byId.get('LFI-30')?.stalled, false)
  assert.equal(byId.get('LFI-30')?.stage, 'in-progress')
  assert.equal(byId.get('LFI-40')?.stalled, true)
  assert.equal(byId.get('LFI-40')?.stage, 'queue')
  assert.equal(model.stageCounts.stalled, 3)
})

test('filters cards by child task IDs/titles, formats status bar, and maps standalone drag targets', () => {
  const features: LfiFeature[] = [
    makeFeature({ slug: 'certs', title: 'Сертификаты', specId: 'LFI-1421', updatedAt: 100 }),
    makeFeature({ slug: 'logs', title: 'Логи админ-хоста', specId: 'LFI-1224', updatedAt: 200 })
  ]
  const tasks: LfiTask[] = [
    makeTask({ id: 'LFI-1421', num: 1421, status: 'SPEC', type: 'spec', featureSlug: 'certs', isFeatureRoot: true }),
    makeTask({ id: 'LFI-1418', num: 1418, status: 'RUNNING', type: 'task', title: 'Картинки через API', featureSlug: 'certs' }),
    makeTask({ id: 'LFI-1224', num: 1224, status: 'SPEC', type: 'spec', featureSlug: 'logs', isFeatureRoot: true }),
    makeTask({ id: 'LFI-1229', num: 1229, status: 'READY', type: 'check', title: 'Проверка в браузере', featureSlug: 'logs' })
  ]

  const snapshot = makeSnapshot(features, tasks)
  const model = buildBoardModel(snapshot)

  assert.equal(filterBoardCards(model.activeCards, 'LFI-1418').map((c) => c.id).join(','), 'LFI-1421')
  assert.equal(filterBoardCards(model.activeCards, 'браузере').map((c) => c.id).join(','), 'LFI-1224')
  assert.equal(filterBoardCards(model.activeCards, '  ').length, 2)

  const summary = formatStatusBarSummary(snapshot)
  assert.equal(summary.text, 'Задачи · 1 в работе · 1 на проверке')
  assert.equal(summary.tone, 'accent')

  const normalStandalone = makeTask({ id: 'LFI-99', num: 99, status: 'READY', type: 'task' })
  const checkStandalone = makeTask({ id: 'LFI-98', num: 98, status: 'READY', type: 'check' })
  assert.equal(stageToStandaloneStatus(normalStandalone, 'in-progress'), 'RUNNING')
  assert.equal(stageToStandaloneStatus(normalStandalone, 'queue'), 'READY')
  assert.equal(stageToStandaloneStatus(normalStandalone, 'review'), null)
  assert.equal(stageToStandaloneStatus(checkStandalone, 'queue'), null)
  assert.equal(stageToStandaloneStatus(checkStandalone, 'in-progress'), null)
  assert.equal(stageToStandaloneStatus(checkStandalone, 'review'), null)
})

