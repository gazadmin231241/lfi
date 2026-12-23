import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import {
  changeTaskStatus,
  parseDocumentMetadata,
  parseFeatureDirName,
  parseTrackerFilename,
  readTaskDocument,
  resolveScratchPath,
  scanWorkspace
} from './lfi-store'

async function withTempWorkspace(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-lfi-tasks-test-'))
  try {
    await run(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

test('parses LFI filenames, feature dirs, and document metadata', () => {
  assert.deepEqual(parseTrackerFilename('[READY] LFI-1418 — certificate-images.md'), {
    status: 'READY',
    num: 1418,
    id: 'LFI-1418',
    slug: 'certificate-images'
  })
  assert.equal(parseTrackerFilename('README.md'), null)

  assert.deepEqual(parseFeatureDirName('[DONE 1110-1116] quote-confirmation'), {
    slug: 'quote-confirmation',
    done: true
  })
  assert.deepEqual(parseFeatureDirName('copy-trading'), {
    slug: 'copy-trading',
    done: false
  })

  const meta = parseDocumentMetadata(
    'Type: check\nBlocked by: LFI-1418, LFI-1419\nSpec: LFI-1421\n\n# LFI-1420 — Проверка в браузере\n',
    'LFI-1420',
    'browser-check'
  )
  assert.equal(meta.type, 'check')
  assert.equal(meta.tier, null)
  assert.deepEqual(meta.blockedBy, ['LFI-1418', 'LFI-1419'])
  assert.equal(meta.specId, 'LFI-1421')
  assert.equal(meta.title, 'Проверка в браузере')
})

test('scans .scratch/, ignores archive and research, and resolves open blockers', async () => {
  await withTempWorkspace(async (root) => {
    const featDir = path.join(root, '.scratch', 'certs')
    await fs.mkdir(path.join(featDir, 'issues'), { recursive: true })
    await fs.mkdir(path.join(featDir, 'research'), { recursive: true })
    await fs.mkdir(path.join(root, '.scratch', 'archive'), { recursive: true })

    await fs.writeFile(
      path.join(featDir, '[SPEC] LFI-100 — certs.md'),
      'Type: spec\nBlocked by: None\n\n# LFI-100 — Сертификаты\n'
    )
    await fs.writeFile(
      path.join(featDir, 'issues', '[DONE] LFI-101 — api.md'),
      'Type: task\nBlocked by: None\nTier: standard\n\n# LFI-101 — API картинок\n'
    )
    await fs.writeFile(
      path.join(featDir, 'issues', '[BLOCKED] LFI-102 — check.md'),
      'Type: check\nBlocked by: LFI-101, LFI-103\n\n# LFI-102 — Проверка\n'
    )
    await fs.writeFile(
      path.join(featDir, 'issues', '[READY] LFI-103 — ui.md'),
      'Type: task\nBlocked by: None\nTier: light\n\n# LFI-103 — UI вкладок\n'
    )
    await fs.writeFile(path.join(featDir, 'research', 'notes.md'), '# Research\n')
    await fs.writeFile(
      path.join(root, '.scratch', 'archive', '[DONE] LFI-1 — old.md'),
      'Type: task\nBlocked by: None\nTier: light\n\n# Old\n'
    )

    const snap = await scanWorkspace(root)
    assert.equal(snap.hasScratch, true)
    assert.equal(snap.counts.total, 4)
    assert.equal(snap.counts.ready, 1)
    assert.equal(snap.counts.blocked, 1)
    assert.equal(snap.counts.done, 1)
    assert.equal(snap.counts.spec, 1)
    assert.equal(snap.features.length, 1)
    assert.equal(snap.features[0].doneIssues, 1)
    assert.equal(snap.features[0].totalIssues, 3)

    const checkTask = snap.tasks.find((t) => t.id === 'LFI-102')
    assert.ok(checkTask)
    assert.deepEqual(checkTask.openBlockers, ['LFI-103'])

    // [SPEC] inside a [DONE] feature must not remain an open blocker
    const doneFeat = path.join(root, '.scratch', '[DONE 50-51] old-feat')
    await fs.mkdir(path.join(doneFeat, 'issues'), { recursive: true })
    await fs.writeFile(
      path.join(doneFeat, '[SPEC] LFI-50 — old-feat.md'),
      'Type: spec\nBlocked by: None\n\n# LFI-50 — Старая фича\n'
    )
    await fs.writeFile(
      path.join(doneFeat, 'issues', '[DONE] LFI-51 — part.md'),
      'Type: task\nBlocked by: None\nTier: light\n\n# LFI-51 — Часть\n'
    )
    await fs.writeFile(
      path.join(featDir, 'issues', '[READY] LFI-104 — depends-on-done-spec.md'),
      'Type: task\nBlocked by: LFI-50\nTier: light\n\n# LFI-104 — Зависит от закрытой спеки\n'
    )
    const snap2 = await scanWorkspace(root)
    const depTask = snap2.tasks.find((t) => t.id === 'LFI-104')
    assert.deepEqual(depTask?.openBlockers, [])
  })
})

test('changes status, updates mtime, reconciles [DONE min-max] feature folder, reads docs, and blocks path traversal', async () => {
  await withTempWorkspace(async (root) => {
    const featDir = path.join(root, '.scratch', 'demo-feature')
    await fs.mkdir(path.join(featDir, 'issues'), { recursive: true })
    await fs.writeFile(
      path.join(featDir, '[SPEC] LFI-200 — demo-feature.md'),
      'Type: spec\nBlocked by: None\n\n# LFI-200 — Демо\n'
    )
    const issueRel = '.scratch/demo-feature/issues/[READY] LFI-201 — build-demo.md'
    const issueFull = path.join(root, issueRel)
    await fs.writeFile(
      issueFull,
      'Type: task\nBlocked by: None\nTier: light\n\n# LFI-201 — Собрать демо\n'
    )
    const past = new Date(Date.now() - 60_000)
    await fs.utimes(issueFull, past, past)

    const doneRes = await changeTaskStatus(root, issueRel, 'DONE')
    assert.equal(
      doneRes.relativePath,
      '.scratch/[DONE 200-201] demo-feature/issues/[DONE] LFI-201 — build-demo.md'
    )

    const doneDoc = await readTaskDocument(root, doneRes.relativePath)
    assert.equal(doneDoc.task?.id, 'LFI-201')
    assert.equal(doneDoc.task?.featureDone, true)
    assert.ok((doneDoc.task?.updatedAt ?? 0) > past.getTime() + 10_000)

    const reopenedRes = await changeTaskStatus(root, doneRes.relativePath, 'RUNNING')
    assert.equal(
      reopenedRes.relativePath,
      '.scratch/demo-feature/issues/[RUNNING] LFI-201 — build-demo.md'
    )

    assert.throws(() => resolveScratchPath(root, '../.env'))
  })
})

test('detects wayfinder maps, extracts preamble map links from dev specs, and preserves discussion folders on close', async () => {
  const mapMeta = parseDocumentMetadata(
    'Type: spec\nBlocked by: None\n\n# LFI-1301 — Карта: доработка рефералов\n\nКарта wayfinder (`wayfinder:map`).\n',
    'LFI-1301',
    'map-referrals-admin-ux'
  )
  assert.equal(mapMeta.isMap, true)
  assert.deepEqual(mapMeta.sourceMapIds, [])

  // Neighbor map mentioning another map must NOT count as a dev spec implementing it
  const neighborMapMeta = parseDocumentMetadata(
    'Type: spec\nBlocked by: None\n\n# LFI-1329 — Карта: инфлюенсеры\n\nКарта принятых решений: LFI-1301\n',
    'LFI-1329',
    'map-influencer-search'
  )
  assert.equal(neighborMapMeta.isMap, true)
  assert.deepEqual(neighborMapMeta.sourceMapIds, [])

  // Dev spec with preamble link past line 30 (still before first ##) and unrelated body mention after ##
  const longPreambleLines = Array.from({ length: 32 }, (_, i) => `Примечание ${i + 1}`)
  const devSpecMeta = parseDocumentMetadata(
    [
      'Type: spec',
      'Blocked by: None',
      '',
      '# LFI-1309 — Мобильный режим админки',
      ...longPreambleLines,
      'Карта принятых решений: [LFI-1304 — Карта: мобильный режим](../mobile-admin/%5BSPEC%5D%20LFI-1304%20%E2%80%94%20map-mobile-admin.md).',
      '',
      '## Подробности',
      '',
      'Карта принятых решений: LFI-1301 — упоминание в теле не должно считаться.'
    ].join('\n'),
    'LFI-1309',
    'lf-admin-mobile-mode'
  )
  assert.equal(devSpecMeta.isMap, false)
  assert.deepEqual(devSpecMeta.sourceMapIds, ['LFI-1304'])

  await withTempWorkspace(async (root) => {
    const mapDir = path.join(root, '.scratch', 'copy-trading')
    await fs.mkdir(path.join(mapDir, 'issues'), { recursive: true })
    const mapRootRel = '.scratch/copy-trading/[SPEC] LFI-400 — map-copy-trading.md'
    await fs.writeFile(
      path.join(root, mapRootRel),
      'Type: spec\nBlocked by: None\n\n# LFI-400 — Карта: копитрейдинг\n'
    )
    const issueRel = '.scratch/copy-trading/issues/[READY] LFI-401 — rules.md'
    await fs.writeFile(
      path.join(root, issueRel),
      'Type: grilling\nBlocked by: None\n\n# LFI-401 — Правила\n'
    )

    // Closing the last issue in a map must NOT add [DONE min-max] prefix to the folder
    const closedIssue = await changeTaskStatus(root, issueRel, 'DONE')
    assert.equal(closedIssue.relativePath, '.scratch/copy-trading/issues/[DONE] LFI-401 — rules.md')

    // Manually closing and reopening the map root toggles [SPEC] <-> [DONE] without renaming folder
    const closedMap = await changeTaskStatus(root, mapRootRel, 'DONE')
    assert.equal(closedMap.relativePath, '.scratch/copy-trading/[DONE] LFI-400 — map-copy-trading.md')

    const snapClosed = await scanWorkspace(root)
    assert.equal(snapClosed.features[0]?.isMap, true)
    assert.equal(snapClosed.features[0]?.rootClosed, true)

    const reopenedMap = await changeTaskStatus(root, closedMap.relativePath, 'SPEC')
    assert.equal(reopenedMap.relativePath, mapRootRel)

    const snapOpen = await scanWorkspace(root)
    assert.equal(snapOpen.features[0]?.rootClosed, false)
  })
})

test('extracts concise plain-text task summaries from document body during scan', async () => {
  await withTempWorkspace(async (root) => {
    const featDir = path.join(root, '.scratch', 'cert-api')
    await fs.mkdir(path.join(featDir, 'issues'), { recursive: true })
    await fs.writeFile(
      path.join(featDir, '[SPEC] LFI-700 — cert-api.md'),
      'Type: spec\nBlocked by: None\n\n# LFI-700 — Загрузка сертификатов\n\n## Постановка задачи\n\nУ пользователей с VPN **сертификаты** крутятся бесконечно из-за `*.r2.dev`.\n'
    )
    await fs.writeFile(
      path.join(featDir, 'issues', '[READY] LFI-701 — via-api.md'),
      [
        'Type: task',
        'Blocked by: None',
        'Tier: standard',
        '',
        '> **Task complexity:** `standard`',
        '',
        'Spec: LFI-700',
        '',
        '# LFI-701 — Картинки сертификатов через API',
        '',
        'Спецификация: [LFI-700 — Загрузка сертификатов](../spec.md)',
        '',
        '## Проблема',
        '',
        'На продакшене трейдеры сталкиваются с бесконечным спиннером в разделе `/certificate` из-за прямых запросов к [R2](https://example.com).',
        '',
        '## Что сделать',
        '',
        '1. Перевести загрузку на свой API.'
      ].join('\n')
    )

    const snap = await scanWorkspace(root)
    const task = snap.tasks.find((t) => t.id === 'LFI-701')
    assert.ok(task)
    assert.equal(
      task.summary,
      'На продакшене трейдеры сталкиваются с бесконечным спиннером в разделе /certificate из-за прямых запросов к R2.'
    )
    const spec = snap.tasks.find((t) => t.id === 'LFI-700')
    assert.ok(spec)
    assert.equal(spec.summary, 'У пользователей с VPN сертификаты крутятся бесконечно из-за *.r2.dev.')
  })
})
