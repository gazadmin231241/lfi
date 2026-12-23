import { assert, test } from 'orca/testing'
import { parseInlineTokens, prepareMarkdownLines } from './board-markdown'

test('omits opening H1 when it duplicates the displayed task title (with or without LFI prefix)', () => {
  const plainH1Doc = [
    'Type: grilling',
    'Blocked by: LFI-1410',
    '',
    '# Защита малоликвидных монет: общий стакан',
    '',
    'Карта: [LFI-1401](../map.md)',
    '',
    '## Зачем этот вопрос'
  ].join('\n')

  assert.deepEqual(
    prepareMarkdownLines(plainH1Doc, 'Защита малоликвидных монет: общий стакан'),
    ['Карта: [LFI-1401](../map.md)', '', '## Зачем этот вопрос']
  )

  const prefixedH1Doc = [
    'Type: task',
    'Blocked by: None',
    'Tier: standard',
    '',
    '> **Task complexity:** `standard`',
    '',
    'Spec: LFI-1421',
    '',
    '# LFI-1418 — Загрузка изображений сертификатов через API',
    '',
    '## Проблема'
  ].join('\n')

  assert.deepEqual(
    prepareMarkdownLines(prefixedH1Doc, 'Загрузка изображений сертификатов через API'),
    ['## Проблема']
  )
})

test('preserves opening H1 when it differs from the header title and never strips H2 headings', () => {
  const distinctDoc = ['Type: spec', '', '# Вводный обзор', '', 'Текст'].join('\n')
  assert.deepEqual(prepareMarkdownLines(distinctDoc, 'Другая спецификация'), [
    '# Вводный обзор',
    '',
    'Текст'
  ])

  const h2OnlyDoc = ['Type: task', '', '## Защита малоликвидных монет', '', 'Текст'].join('\n')
  assert.deepEqual(prepareMarkdownLines(h2OnlyDoc, 'Защита малоликвидных монет'), [
    '## Защита малоликвидных монет',
    '',
    'Текст'
  ])
})

test('parses inline code and links nested inside bold while keeping code spans literal', () => {
  assert.deepEqual(parseInlineTokens('заливают **`$353K–$632K`** и **`45%` оборота**'), [
    { kind: 'text', text: 'заливают ' },
    { kind: 'strong', children: [{ kind: 'code', text: '$353K–$632K' }] },
    { kind: 'text', text: ' и ' },
    {
      kind: 'strong',
      children: [
        { kind: 'code', text: '45%' },
        { kind: 'text', text: ' оборота' }
      ]
    }
  ])

  assert.deepEqual(parseInlineTokens('код `**literal**` и **[LFI-1410](./a.md)**'), [
    { kind: 'text', text: 'код ' },
    { kind: 'code', text: '**literal**' },
    { kind: 'text', text: ' и ' },
    { kind: 'strong', children: [{ kind: 'link', label: 'LFI-1410', href: './a.md' }] }
  ])
})
