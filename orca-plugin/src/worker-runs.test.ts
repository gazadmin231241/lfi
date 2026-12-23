import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import { setOrcaCliAdapterForTests, type OrcaCliAdapter } from './worker-orca-cli'

async function withFixture(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-lfi-runs-test-'))
  try {
    const featDir = path.join(dir, '.scratch', 'certs')
    await fs.mkdir(path.join(featDir, 'issues'), { recursive: true })
    await fs.writeFile(
      path.join(featDir, '[SPEC] LFI-800 — certs.md'),
      'Type: spec\nBlocked by: None\n\n# LFI-800 — Сертификаты\n'
    )
    await fs.writeFile(
      path.join(featDir, 'issues', '[READY] LFI-801 — api-img.md'),
      'Type: task\nBlocked by: None\nTier: standard\n\n# LFI-801 — Картинки через API\n'
    )
    const mapDir = path.join(dir, '.scratch', 'risk-map')
    await fs.mkdir(path.join(mapDir, 'issues'), { recursive: true })
    await fs.writeFile(
      path.join(mapDir, '[SPEC] LFI-810 — map-risk.md'),
      'Type: spec\nBlocked by: None\n\n# LFI-810 — Карта: риски\n'
    )
    await run(dir)
  } finally {
    setOrcaCliAdapterForTests(null)
    await fs.rm(dir, { recursive: true, force: true })
  }
}

function makeFakeCli(overrides: Partial<OrcaCliAdapter> = {}): OrcaCliAdapter {
  return {
    listTabs: async () => [
      { tabId: 'tab-agents', title: 'Terminal 1', paneCount: 2, anchorHandle: 'term_anchor_1' }
    ],
    splitTab: async () => ({
      handle: 'term_split_1',
      ptyId: 'ws-1@@split1',
      tabId: 'tab-agents',
      leafId: 'leaf-split-1'
    }),
    renameTab: async () => true,
    setPaneTitle: async () => true,
    focusHandle: async () => true,
    closeHandle: async () => true,
    readHandle: async () => ({ lines: ['Готово: задача LFI-801 выполнена.'], truncated: false }),
    copyText: async () => true,
    ...overrides
  }
}

test('worker splits agents into selected tab, enforces code-run lock while allowing parallel wayfinder, and tracks agent completion', async () => {
  await withFixture(async (dir) => {
    const splitCalls: Array<{ handle: string; command: string }> = []
    const focusHandles: string[] = []
    setOrcaCliAdapterForTests(
      makeFakeCli({
        splitTab: async (opts) => {
          splitCalls.push({ handle: opts.anchorHandle, command: opts.command })
          return {
            handle: `term_split_${splitCalls.length}`,
            ptyId: `ws-1@@split${splitCalls.length}`,
            tabId: 'tab-agents',
            leafId: `leaf-${splitCalls.length}`
          }
        },
        focusHandle: async (handle) => {
          focusHandles.push(handle)
          return true
        }
      })
    )

    const host = mockHost({
      results: {
        'workspace.readContext': {
          workspaceId: 'ws-1',
          branch: 'main',
          displayName: 'launchfunded',
          terminals: []
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-1',
              kind: 'worktree',
              name: 'launchfunded',
              path: dir,
              branch: 'main',
              hostId: 'local'
            }
          ],
          truncated: false
        },
        'terminal.read': {
          lines: ['Готово: сертификаты переведены на API, все тесты прошли.'],
          truncated: false
        },
        'terminal.focus': { focused: true },
        'terminal.close': { closed: true },
        'agents.list': { agents: [] },
        'notifications.show': { delivered: true },
        'statusBar.update': { ok: true }
      }
    })

    const worker = await mountWorker(main, { host })
    try {
      const tabsRes = await worker.request('lfi.listTabs', { workspaceId: 'ws-1' })
      assert.equal(tabsRes.tabs.length, 1)
      assert.equal(tabsRes.tabs[0].tabId, 'tab-agents')

      await worker.request('lfi.setTabTarget', {
        workspaceId: 'ws-1',
        target: { mode: 'tab', tabId: 'tab-agents' }
      })

      // Launch single /implement into selected tab -> splits existing tab, NEVER auto-focuses
      const implRes = await worker.request('lfi.launchAgent', {
        workspaceId: 'ws-1',
        kind: 'implement',
        taskId: 'LFI-801',
        taskPath: '.scratch/certs/issues/[READY] LFI-801 — api-img.md',
        specPath: '.scratch/certs/[SPEC] LFI-800 — certs.md',
        title: 'Картинки через API'
      })
      assert.equal(implRes.run.status, 'running')
      assert.equal(implRes.run.tabId, 'tab-agents')
      assert.equal(splitCalls.length, 1)
      assert.ok(splitCalls[0].command.includes('/implement '))
      assert.equal(worker.host.callsOf('terminal.focus').length, 0)
      assert.equal(focusHandles.length, 0)

      // Concurrency lock: a second code run (lfi run or implement) in same workspace is refused
      let blockedErr: unknown = null
      try {
        await worker.request('lfi.launchRun', {
          workspaceId: 'ws-1',
          taskIds: ['LFI-801'],
          label: 'LFI-801'
        })
      } catch (err) {
        blockedErr = err
      }
      assert.ok(blockedErr instanceof Error)
      assert.ok(blockedErr.message.includes('уже выполняется'))

      // Wayfinder discussion IS allowed in parallel during active code run
      const wfRes = await worker.request('lfi.launchAgent', {
        workspaceId: 'ws-1',
        kind: 'wayfinder',
        taskId: 'LFI-810',
        taskPath: '.scratch/risk-map/[SPEC] LFI-810 — map-risk.md',
        mapPath: '.scratch/risk-map/[SPEC] LFI-810 — map-risk.md',
        title: 'Карта: риски'
      })
      assert.equal(wfRes.run.kind, 'wayfinder')
      assert.equal(splitCalls.length, 2)

      // Focus explicitly switches to that pane
      const focusRes = await worker.request('lfi.focusRun', {
        workspaceId: 'ws-1',
        runId: implRes.run.runId
      })
      assert.equal(focusRes.focused, true)
      assert.equal(focusHandles[0], 'term_split_1')

      // Agent completion event transitions run to done, captures summary, notifies, and frees lock
      await worker.emit('agent.status.changed', {
        workspaceId: 'ws-1',
        paneKey: 'tab-agents:leaf-1',
        terminalId: 'ws-1@@split1',
        state: 'done',
        receivedAt: Date.now(),
        mainAgent: { state: 'done', outcome: 'success', stateStartedAt: Date.now() }
      })

      const afterDone = await worker.request('lfi.listRuns', { workspaceId: 'ws-1' })
      const completed = afterDone.runs.find((r) => r.runId === implRes.run.runId)
      assert.equal(completed?.status, 'done')
      assert.ok(completed?.summary?.includes('сертификаты'))
      assert.ok(worker.host.callsOf('notifications.show').length >= 1)

      // Dismiss removes completed card from strip
      const afterDismiss = await worker.request('lfi.dismissRun', {
        workspaceId: 'ws-1',
        runId: implRes.run.runId
      })
      assert.equal(
        afterDismiss.runs.some((r) => r.runId === implRes.run.runId),
        false
      )
    } finally {
      await worker.deactivate()
    }
  })
})

test('worker reuses one dedicated background terminal for lfi run, reads live logs, and detects completion', async () => {
  await withFixture(async (dir) => {
    setOrcaCliAdapterForTests(makeFakeCli())

    let terminalLines: string[] = ['user@mac % ']
    let sentCommandCount = 0
    const createdTerminals: Array<{ title?: string }> = []

    const host = mockHost({
      results: {
        'terminal.create': (params: { title?: string }) => {
          createdTerminals.push({ title: params.title })
          return { terminalId: 'term-lfi-run-1' }
        },
        'terminal.list': () => ({
          terminals: createdTerminals.length > 0 ? [{ id: 'term-lfi-run-1', title: 'LFI run' }] : [],
          truncated: false
        }),
        'terminal.sendText': (params: { text: string }) => {
          sentCommandCount += 1
          const runIdMatch = /'([a-zA-Z0-9_-]+)'/.exec(params.text)
          const runId = runIdMatch?.[1] ?? 'unknown'
          terminalLines = [
            `[LFI-BOARD:START:${runId}]`,
            'Итерация 1',
            '  LFI-801 · agy:gemini-4-neon-high · high',
            '  Завершено: LFI-801',
            `[LFI-BOARD:EXIT:${runId}:0]`
          ]
          return { accepted: true }
        },
        'terminal.read': () => ({ lines: terminalLines, truncated: false }),
        'workspace.readContext': {
          workspaceId: 'ws-1',
          branch: 'main',
          displayName: 'launchfunded',
          terminals: []
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-1',
              kind: 'worktree',
              name: 'launchfunded',
              path: dir,
              branch: 'main',
              hostId: 'local'
            }
          ],
          truncated: false
        },
        'agents.list': { agents: [] },
        'notifications.show': { delivered: true },
        'statusBar.update': { ok: true }
      }
    })

    const worker = await mountWorker(main, { host })
    try {
      const first = await worker.request('lfi.launchRun', {
        workspaceId: 'ws-1',
        taskIds: ['LFI-801'],
        label: 'LFI-800 — Сертификаты'
      })
      assert.equal(createdTerminals.length, 1)
      assert.equal(createdTerminals[0].title, 'LFI run')
      assert.equal(sentCommandCount, 1)

      // Reading logs also refreshes parsed completion state from terminal
      const logs = await worker.request('lfi.readRunLogs', {
        workspaceId: 'ws-1',
        runId: first.run.runId
      })
      assert.equal(logs.source, 'terminal')
      assert.ok(logs.lines.some((l) => l.includes('Завершено: LFI-801')))

      const listAfterFirst = await worker.request('lfi.listRuns', { workspaceId: 'ws-1' })
      const finishedFirst = listAfterFirst.runs.find((r) => r.runId === first.run.runId)
      assert.equal(finishedFirst?.status, 'done')

      // Second lfi run reuses the exact same terminal without creating a second tab!
      await worker.request('lfi.launchRun', {
        workspaceId: 'ws-1',
        taskIds: ['LFI-801'],
        label: 'LFI-801'
      })
      assert.equal(createdTerminals.length, 1)
      assert.equal(sentCommandCount, 2)

      // Unknown runId on stop/dismiss must NOT wipe existing runs
      const afterUnknownStop = await worker.request('lfi.stopRun', {
        workspaceId: 'ws-1',
        runId: 'missing-run'
      })
      assert.ok(afterUnknownStop.runs.length >= 2)
    } finally {
      await worker.deactivate()
    }

    // Completed summary persists across worker restart via plugin storage
    const restarted = await mountWorker(main, { host })
    try {
      const persisted = await restarted.request('lfi.listRuns', { workspaceId: 'ws-1' })
      assert.ok(persisted.runs.some((r) => r.status === 'done' && r.label === 'LFI-800 — Сертификаты'))
    } finally {
      await restarted.deactivate()
    }
  })
})

test('worker blocks simultaneous TOCTOU code-run launches and tracks live .scratch/ progress', async () => {
  await withFixture(async (dir) => {
    setOrcaCliAdapterForTests(
      makeFakeCli({
        splitTab: async () => {
          await new Promise((r) => setTimeout(r, 25))
          return { handle: 'term_slow', ptyId: 'ws-1@@slow', tabId: 'tab-agents', leafId: 'l-slow' }
        }
      })
    )

    let lfiLines = ['user@mac % ']
    const host = mockHost({
      results: {
        'terminal.create': () => ({ terminalId: 'term-lfi-live' }),
        'terminal.list': () => ({ terminals: [{ id: 'term-lfi-live', title: 'LFI run' }], truncated: false }),
        'terminal.sendText': (params: { text: string }) => {
          const m = /'([a-zA-Z0-9_-]+)'/.exec(params.text)
          lfiLines = [`[LFI-BOARD:START:${m?.[1] ?? 'r'}]`, 'Итерация 1', '  LFI-801 · agy']
          return { accepted: true }
        },
        'terminal.read': () => ({ lines: lfiLines, truncated: false }),
        'workspace.readContext': { workspaceId: 'ws-1', branch: 'main', displayName: 'launchfunded', terminals: [] },
        'workspace.list': {
          workspaces: [
            { id: 'ws-1', kind: 'worktree', name: 'launchfunded', path: dir, branch: 'main', hostId: 'local' }
          ],
          truncated: false
        },
        'agents.list': { agents: [] },
        'notifications.show': { delivered: true },
        'statusBar.update': { ok: true }
      }
    })

    const worker = await mountWorker(main, { host })
    try {
      await worker.request('lfi.setTabTarget', {
        workspaceId: 'ws-1',
        target: { mode: 'tab', tabId: 'tab-agents' }
      })

      // Fire two overlapping implement launches concurrently -> second must fail synchronously
      const [first, second] = await Promise.allSettled([
        worker.request('lfi.launchAgent', {
          workspaceId: 'ws-1',
          kind: 'implement',
          taskId: 'LFI-801',
          taskPath: '.scratch/certs/issues/[READY] LFI-801 — api-img.md',
          title: 'Картинки через API'
        }),
        worker.request('lfi.launchAgent', {
          workspaceId: 'ws-1',
          kind: 'implement',
          taskId: 'LFI-801',
          taskPath: '.scratch/certs/issues/[READY] LFI-801 — api-img.md',
          title: 'Картинки через API'
        })
      ])
      const results = [first, second]
      const fulfilled = results.filter((r) => r.status === 'fulfilled')
      const rejected = results.filter((r) => r.status === 'rejected')
      assert.equal(fulfilled.length, 1)
      assert.equal(rejected.length, 1)

      // Stop implement and start a 2-task lfi run; when LFI-801 moves to DONE in .scratch/,
      // live progress increments from 0/2 to 1/2 before lfi run finishes!
      await worker.request('lfi.stopRun', { workspaceId: 'ws-1', runId: fulfilled[0].value.run.runId })
      const runRes = await worker.request('lfi.launchRun', {
        workspaceId: 'ws-1',
        taskIds: ['LFI-801', 'LFI-802'],
        label: 'LFI-800'
      })
      assert.equal(runRes.run.progress?.done, 0)

      await worker.request('lfi.changeStatus', {
        workspaceId: 'ws-1',
        relativePath: '.scratch/certs/issues/[READY] LFI-801 — api-img.md',
        nextStatus: 'DONE'
      })
      const afterTick = await worker.request('lfi.listRuns', { workspaceId: 'ws-1' })
      const liveRun = afterTick.runs.find((r) => r.runId === runRes.run.runId)
      assert.equal(liveRun?.progress?.done, 1)
      assert.equal(liveRun?.progress?.total, 2)
    } finally {
      await worker.deactivate()
    }
  })
})
