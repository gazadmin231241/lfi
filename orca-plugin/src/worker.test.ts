import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

async function withWorkspaceFixture(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-lfi-worker-test-'))
  try {
    const featDir = path.join(dir, '.scratch', 'logs-check')
    await fs.mkdir(path.join(featDir, 'issues'), { recursive: true })
    await fs.writeFile(
      path.join(featDir, '[SPEC] LFI-500 — logs-check.md'),
      'Type: spec\nBlocked by: None\n\n# LFI-500 — Логи на проверке\n'
    )
    await fs.writeFile(
      path.join(featDir, 'issues', '[DONE] LFI-501 — backend.md'),
      'Type: task\nBlocked by: None\nTier: standard\n\n# LFI-501 — Бэкенд логов\n'
    )
    await fs.writeFile(
      path.join(featDir, 'issues', '[READY] LFI-502 — browser-check.md'),
      'Type: check\nBlocked by: LFI-501\n\n# LFI-502 — Проверка в браузере\n'
    )
    await fs.writeFile(
      path.join(dir, '.scratch', '[READY] LFI-503 — quick-fix.md'),
      'Type: task\nBlocked by: None\nTier: light\n\n# LFI-503 — Быстрый фикс\n'
    )
    await run(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

function makeTestHost(dir: string) {
  return mockHost({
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
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'commands.run': { ran: true }
    }
  })
}

test('worker scans .scratch, syncs stage-based status bar, changes status, reads and opens files', async () => {
  await withWorkspaceFixture(async (dir) => {
    const host = makeTestHost(dir)

    const worker = await mountWorker(main, { host })
    try {
      const snap = await worker.request('lfi.snapshot', {})
      assert.equal(snap.hasScratch, true)
      assert.equal(snap.features.length, 1)

      const initialBar = worker.host.callsOf('statusBar.update').at(-1) as
        | { text?: string; tone?: string }
        | undefined
      assert.equal(initialBar?.text, 'Задачи · 1 на проверке')
      assert.equal(initialBar?.tone, 'accent')

      const standalone = snap.tasks.find((t) => t.id === 'LFI-503')
      assert.ok(standalone)

      const changed = await worker.request('lfi.changeStatus', {
        relativePath: standalone.relativePath,
        nextStatus: 'RUNNING'
      })
      assert.equal(changed.relativePath, '.scratch/[RUNNING] LFI-503 — quick-fix.md')

      const updatedBar = worker.host.callsOf('statusBar.update').at(-1) as
        | { text?: string; tone?: string }
        | undefined
      assert.equal(updatedBar?.text, 'Задачи · 1 в работе · 1 на проверке')

      const doc = await worker.request('lfi.readDoc', {
        relativePath: changed.relativePath
      })
      assert.ok(doc.content.includes('Быстрый фикс'))

      await worker.request('lfi.openFile', {
        relativePath: changed.relativePath
      })
      assert.equal(worker.host.callsOf('editor.open').length, 1)

      const cmdRes = await worker.command('open-tasks')
      assert.equal(cmdRes, 'Задачи LFI открыты')
      assert.equal(worker.host.callsOf('editor.open').length, 2)
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  })
})

test('worker keeps completed discussion maps active with ready-for-spec hint and supports manual close/reopen', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-lfi-worker-map-test-'))
  try {
    const mapDir = path.join(dir, '.scratch', 'new-feature-map')
    await fs.mkdir(path.join(mapDir, 'issues'), { recursive: true })
    await fs.writeFile(
      path.join(mapDir, '[SPEC] LFI-600 — map-new-feature.md'),
      'Type: spec\nBlocked by: None\n\n# LFI-600 — Карта: новая фича\n'
    )
    await fs.writeFile(
      path.join(mapDir, 'issues', '[READY] LFI-601 — decision.md'),
      'Type: grilling\nBlocked by: None\n\n# LFI-601 — Решение\n'
    )

    const host = makeTestHost(dir)

    const worker = await mountWorker(main, { host })
    try {
      const initial = await worker.request('lfi.snapshot', {})
      const issue = initial.tasks.find((t) => t.id === 'LFI-601')
      const mapRoot = initial.tasks.find((t) => t.id === 'LFI-600')
      assert.ok(issue && mapRoot)

      // Finish the last discussion ticket -> stays in-progress (readyForSpec) without renaming dir
      const afterIssue = await worker.request('lfi.changeStatus', {
        relativePath: issue.relativePath,
        nextStatus: 'DONE'
      })
      assert.equal(afterIssue.relativePath, '.scratch/new-feature-map/issues/[DONE] LFI-601 — decision.md')
      const readyBar = worker.host.callsOf('statusBar.update').at(-1) as
        | { text?: string; tooltip?: string }
        | undefined
      assert.equal(readyBar?.text, 'Задачи · 1 в работе')
      assert.ok(readyBar?.tooltip?.includes('из них 1 пора в спеку'))

      // Manually close discussion -> [DONE] on root file, moves to done
      const afterClose = await worker.request('lfi.changeStatus', {
        relativePath: mapRoot.relativePath,
        nextStatus: 'DONE'
      })
      assert.equal(afterClose.relativePath, '.scratch/new-feature-map/[DONE] LFI-600 — map-new-feature.md')
      const closedBar = worker.host.callsOf('statusBar.update').at(-1) as
        | { text?: string }
        | undefined
      assert.equal(closedBar?.text, 'Задачи · 1 готово')

      // Reopen discussion -> [SPEC] on root file, returns to in-progress (readyForSpec)
      const afterReopen = await worker.request('lfi.changeStatus', {
        relativePath: afterClose.relativePath,
        nextStatus: 'SPEC'
      })
      assert.equal(afterReopen.relativePath, '.scratch/new-feature-map/[SPEC] LFI-600 — map-new-feature.md')
      const reopenedBar = worker.host.callsOf('statusBar.update').at(-1) as
        | { text?: string; tooltip?: string }
        | undefined
      assert.equal(reopenedBar?.text, 'Задачи · 1 в работе')
      assert.ok(reopenedBar?.tooltip?.includes('из них 1 пора в спеку'))
    } finally {
      await worker.deactivate()
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('worker persists cross-project usage ledger, mirrors to .lfi/plugin-usage.json, tracks commands, and honors reset flag file', async () => {
  await withWorkspaceFixture(async (dir) => {
    const host = makeTestHost(dir)
    const worker = await mountWorker(main, { host })
    try {
      await worker.request('lfi.snapshot', {})
      await worker.command('open-tasks')
      await worker.command('open-native-tasks')

      const ts = Date.now()
      await worker.request('lfi.trackUsage', {
        batch: {
          boardOpened: { project: 'launchfunded', ts },
          events: [
            {
              ts: ts + 100,
              project: 'launchfunded',
              kind: 'action',
              featureId: 'card_open',
              cardKind: 'feature',
              taskId: 'LFI-500',
              outcome: 'ok'
            }
          ],
          exposures: [{ ts, project: 'launchfunded', featureId: 'tab_done', count: 1 }]
        }
      })

      const mirrorPath = path.join(dir, '.lfi', 'plugin-usage.json')
      const mirror = JSON.parse(await fs.readFile(mirrorPath, 'utf8')) as {
        events: Array<{ featureId: string }>
        exposures: Record<string, { featureId: string; count: number }>
      }
      const featureIds = mirror.events.map((e) => e.featureId)
      assert.ok(featureIds.includes('entry_open_tasks'))
      assert.ok(featureIds.includes('entry_open_native_tasks'))
      assert.ok(featureIds.includes('card_open'))
      assert.ok(Object.values(mirror.exposures).some((e) => e.featureId === 'tab_done'))

      // Reset handshake via .lfi/plugin-usage-reset.json clears stored ledger on next sync
      const resetFlagPath = path.join(dir, '.lfi', 'plugin-usage-reset.json')
      await fs.writeFile(resetFlagPath, JSON.stringify({ resetBefore: ts + 10_000 }), 'utf8')
      await worker.request('lfi.snapshot', {})

      const afterReset = JSON.parse(await fs.readFile(mirrorPath, 'utf8')) as {
        events: unknown[]
        resetBefore: number
      }
      assert.equal(afterReset.events.length, 0)
      assert.equal(afterReset.resetBefore, ts + 10_000)

      // Reset flag file is cleaned up after processing
      let flagExists = true
      try {
        await fs.access(resetFlagPath)
      } catch {
        flagExists = false
      }
      assert.equal(flagExists, false)
    } finally {
      await worker.deactivate()
    }
  })
})

test('worker mirrors cross-project usage updates to every known LFI workspace', async () => {
  await withWorkspaceFixture(async (dirA) => {
    await withWorkspaceFixture(async (dirB) => {
      const host = mockHost({
        results: {
          'workspace.readContext': {
            workspaceId: 'ws-b',
            branch: 'main',
            displayName: 'lfi',
            terminals: []
          },
          'workspace.list': {
            workspaces: [
              { id: 'ws-a', kind: 'worktree', name: 'launchfunded', path: dirA, branch: 'main', hostId: 'local' },
              { id: 'ws-b', kind: 'worktree', name: 'lfi', path: dirB, branch: 'main', hostId: 'local' }
            ],
            truncated: false
          },
          'editor.open': { opened: true },
          'statusBar.update': { ok: true }
        }
      })

      const worker = await mountWorker(main, { host })
      try {
        await worker.request('lfi.trackUsage', {
          workspaceId: 'ws-b',
          batch: {
            events: [
              {
                ts: Date.now(),
                project: 'lfi',
                kind: 'action',
                featureId: 'lfi_run_open',
                outcome: 'ok'
              }
            ]
          }
        })

        // Workspace A's mirror already reflects workspace B's action without reopening A
        const mirrorA = JSON.parse(
          await fs.readFile(path.join(dirA, '.lfi', 'plugin-usage.json'), 'utf8')
        ) as { events: Array<{ project: string; featureId: string }> }
        assert.ok(mirrorA.events.some((e) => e.project === 'lfi' && e.featureId === 'lfi_run_open'))
      } finally {
        await worker.deactivate()
      }
    })
  })
})
