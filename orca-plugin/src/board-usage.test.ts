import { assert, test } from 'orca/testing'
import { createBoardUsageTracker } from './board-usage'
import type { UsageBatchInput } from './lfi-usage'

function makeFakeClock(startMs = 1_700_000_000_000) {
  let nowMs = startMs
  let nextId = 1
  const timers = new Map<number, { fireAt: number; fn: () => void }>()

  return {
    now: () => nowMs,
    setTimeout: (fn: () => void, ms: number) => {
      const id = nextId++
      timers.set(id, { fireAt: nowMs + ms, fn })
      return id as unknown as ReturnType<typeof setTimeout>
    },
    clearTimeout: (id: ReturnType<typeof setTimeout>) => {
      timers.delete(id as unknown as number)
    },
    advance: (ms: number) => {
      nowMs += ms
      const due = Array.from(timers.entries())
        .filter(([, t]) => t.fireAt <= nowMs)
        .sort((a, b) => a[1].fireAt - b[1].fireAt)
      for (const [id, t] of due) {
        if (!timers.has(id)) continue
        timers.delete(id)
        t.fn()
      }
    }
  }
}

test('board usage tracker debounces search, detects empty search, quick card bounce, abandoned picker, and deduplicates exposures', () => {
  const clock = makeFakeClock()
  const batches: UsageBatchInput[] = []
  const tracker = createBoardUsageTracker({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    sendBatch: (batch) => {
      batches.push(batch)
    }
  })

  tracker.setProject('launchfunded', 'ws-1')
  // Typing 3 characters rapidly emits only ONE search event after debounce + search_empty friction
  tracker.onSearchChanged('а', 5)
  clock.advance(200)
  tracker.onSearchChanged('аб', 2)
  clock.advance(200)
  tracker.onSearchChanged('абв', 0)
  clock.advance(700)

  // Quick card bounce (< 2000ms without internal action)
  tracker.onCardOpened({ key: 'f:1', cardKind: 'discussion', taskId: 'LFI-1401' })
  clock.advance(900)
  tracker.onCardClosed()

  // Card with internal interaction closed quickly is NOT a bounce
  tracker.onCardOpened({ key: 'f:2', cardKind: 'feature', taskId: 'LFI-1420' })
  clock.advance(500)
  tracker.trackAction('drawer_copy_path', { cardKind: 'feature', taskId: 'LFI-1420' })
  clock.advance(400)
  tracker.onCardClosed()

  // Picker opened and abandoned without launch -> picker_abandoned friction
  tracker.onPickerOpened()
  tracker.onPickerClosed(false)

  // Picker opened and submitted -> NO abandonment friction
  tracker.onPickerOpened()
  tracker.onPickerClosed(true)

  // Duplicate exposures within same scope collapse to 1
  tracker.recordExposures('board:ws-1', ['tab_done', 'board_search'])
  tracker.recordExposures('board:ws-1', ['tab_done', 'board_search', 'workspace_switcher'])

  tracker.flush()

  const events = batches.flatMap((b) => b.events ?? [])
  const exposures = batches.flatMap((b) => b.exposures ?? [])

  const searchActions = events.filter((e) => e.kind === 'action' && e.featureId === 'board_search')
  assert.equal(searchActions.length, 1)
  assert.equal(searchActions[0].searchKind, 'text')

  const emptySearchFrictions = events.filter(
    (e) => e.kind === 'friction' && e.frictionKind === 'search_empty'
  )
  assert.equal(emptySearchFrictions.length, 1)

  const bounceFrictions = events.filter(
    (e) => e.kind === 'friction' && e.frictionKind === 'quick_card_bounce'
  )
  assert.equal(bounceFrictions.length, 1)
  assert.equal(bounceFrictions[0].taskId, 'LFI-1401')

  const pickerAbandoned = events.filter(
    (e) => e.kind === 'friction' && e.frictionKind === 'picker_abandoned'
  )
  assert.equal(pickerAbandoned.length, 1)

  // Exposures deduplicated per scope: tab_done=1, board_search=1, workspace_switcher=1
  const expCounts = new Map<string, number>()
  for (const exp of exposures) {
    expCounts.set(exp.featureId, (expCounts.get(exp.featureId) ?? 0) + (exp.count ?? 1))
  }
  assert.equal(expCounts.get('tab_done'), 1)
  assert.equal(expCounts.get('board_search'), 1)
  assert.equal(expCounts.get('workspace_switcher'), 1)
})

test('board usage tracker stays completely silent when disabled (e.g. headless screenshot tests)', () => {
  const clock = makeFakeClock()
  const batches: UsageBatchInput[] = []
  const tracker = createBoardUsageTracker({
    disabled: true,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    sendBatch: (batch) => {
      batches.push(batch)
    }
  })

  tracker.setProject('launchfunded', 'ws-1')
  tracker.onCardOpened({ key: 'f:1', cardKind: 'feature', taskId: 'LFI-1' })
  tracker.onCardClosed()
  tracker.recordExposures('board:ws-1', ['tab_done'])
  tracker.flush()

  assert.equal(batches.length, 0)
})

test('board usage tracker buffers initial open/exposures when requireEngagement is set so offscreen shots never pollute the ledger', () => {
  const clock = makeFakeClock()
  const batches: UsageBatchInput[] = []
  const tracker = createBoardUsageTracker({
    requireEngagement: true,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    sendBatch: (batch) => {
      batches.push(batch)
    }
  })

  // Offscreen screenshot loads board, renders exposures, and tears down without engaging
  tracker.setProject('launchfunded', 'ws-1')
  tracker.recordExposures('board:ws-1', ['tab_done', 'board_search'])
  clock.advance(1500)
  tracker.flush()
  assert.equal(batches.length, 0)

  // Real user engages -> buffered boardOpened + exposures flush cleanly
  tracker.markEngaged()
  clock.advance(900)
  assert.equal(batches.length, 1)
  assert.equal(batches[0].boardOpened?.project, 'launchfunded')
  assert.equal(batches[0].exposures?.length, 2)
})

test('board usage tracker records cleared search and inherits open cardKind/taskId on drawer actions', () => {
  const clock = makeFakeClock()
  const batches: UsageBatchInput[] = []
  const tracker = createBoardUsageTracker({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    sendBatch: (batch) => {
      batches.push(batch)
    }
  })

  tracker.setProject('launchfunded', 'ws-1')
  tracker.onSearchChanged('LFI-1401', 1)
  clock.advance(700)
  tracker.onSearchChanged('', 5)
  clock.advance(700)

  tracker.onCardOpened({ key: 'f:1', cardKind: 'discussion', taskId: 'LFI-1401' })
  tracker.trackAction('drawer_copy_path')
  tracker.flush()

  const events = batches.flatMap((b) => b.events ?? [])
  const searches = events.filter((e) => e.featureId === 'board_search')
  assert.equal(searches.length, 2)
  assert.equal(searches[0].searchKind, 'id')
  assert.equal(searches[1].searchKind, 'cleared')

  const copyEvent = events.find((e) => e.featureId === 'drawer_copy_path')
  assert.equal(copyEvent?.cardKind, 'discussion')
  assert.equal(copyEvent?.taskId, 'LFI-1401')
})
