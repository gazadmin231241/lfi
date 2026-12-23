import { el } from './board-meta'

export type InlineToken =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'strong'; children: InlineToken[] }
  | { kind: 'link'; label: string; href: string }

const INLINE_TOKEN_RE = /(`[^`]+`|\*\*(?:(?!\*\*).)+\*\*|\[[^\]]+\]\([^)]+\))/g

/**
 * Tokenizes inline markdown (`code`, `**bold**`, `[label](href)`), allowing inline code
 * and links nested inside `**...**` while keeping backtick code spans literal.
 */
export function parseInlineTokens(text: string, depth = 0): InlineToken[] {
  const tokens: InlineToken[] = []
  const re = new RegExp(INLINE_TOKEN_RE.source, 'g')
  let lastIndex = 0
  let match: RegExpExecArray | null = null

  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ kind: 'text', text: text.slice(lastIndex, match.index) })
    }
    const raw = match[0]
    if (raw.startsWith('`') && raw.endsWith('`')) {
      tokens.push({ kind: 'code', text: raw.slice(1, -1) })
    } else if (raw.startsWith('**') && raw.endsWith('**')) {
      const inner = raw.slice(2, -2)
      tokens.push({
        kind: 'strong',
        children: depth < 2 ? parseInlineTokens(inner, depth + 1) : [{ kind: 'text', text: inner }]
      })
    } else if (raw.startsWith('[')) {
      const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(raw)
      if (linkMatch) {
        tokens.push({ kind: 'link', label: linkMatch[1], href: linkMatch[2] })
      } else {
        tokens.push({ kind: 'text', text: raw })
      }
    }
    lastIndex = match.index + raw.length
  }

  if (lastIndex < text.length) {
    tokens.push({ kind: 'text', text: text.slice(lastIndex) })
  }
  return tokens
}

function appendTokens(target: HTMLElement, tokens: readonly InlineToken[]): void {
  for (const token of tokens) {
    if (token.kind === 'text') {
      target.append(document.createTextNode(token.text))
    } else if (token.kind === 'code') {
      target.append(el('code', { text: token.text }))
    } else if (token.kind === 'strong') {
      const strong = el('strong')
      appendTokens(strong, token.children)
      target.append(strong)
    } else if (token.kind === 'link') {
      const span = el('span', { text: token.label })
      span.style.textDecoration = 'underline'
      span.style.textDecorationStyle = 'dotted'
      span.title = token.href
      target.append(span)
    }
  }
}

function appendInline(target: HTMLElement, text: string): void {
  appendTokens(target, parseInlineTokens(text))
}

function normalizeHeadingForCompare(raw: string): string {
  return raw
    .replace(/^LFI-\d+\s*[—–:-]\s*/i, '')
    .replace(/[`*]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

/**
 * Strips leading LFI metadata header lines (`Type:`, `Blocked by:`, `Tier:`, `Spec:`,
 * complexity callout) and, when `omitHeadingTitle` matches the document's opening `# H1`,
 * omits that duplicate heading while leaving distinct headings untouched.
 */
export function prepareMarkdownLines(
  markdown: string,
  omitHeadingTitle?: string | null
): string[] {
  const rawLines = markdown.split(/\r?\n/)

  let startIdx = 0
  while (startIdx < rawLines.length && startIdx < 16) {
    const trimmed = rawLines[startIdx].trim()
    if (
      trimmed === '' ||
      /^(Type|Blocked by|Tier|Spec):/i.test(trimmed) ||
      /^>\s*\*\*Task complexity:\*\*/i.test(trimmed)
    ) {
      startIdx += 1
    } else {
      break
    }
  }

  const expectedTitle = omitHeadingTitle ? normalizeHeadingForCompare(omitHeadingTitle) : ''
  if (expectedTitle && startIdx < rawLines.length) {
    const h1 = /^#\s+(.+)$/.exec(rawLines[startIdx].trim())
    if (h1 && normalizeHeadingForCompare(h1[1]) === expectedTitle) {
      startIdx += 1
      while (startIdx < rawLines.length && rawLines[startIdx].trim() === '') {
        startIdx += 1
      }
    }
  }

  return rawLines.slice(startIdx)
}

/**
 * Renders Markdown safely into DOM elements (no raw innerHTML).
 * Strips leading LFI header marker lines and optionally omits a duplicate opening `# H1`
 * when the title is already shown in the structured header above.
 */
export function renderMarkdownSafe(
  markdown: string,
  options?: { omitHeadingTitle?: string | null }
): HTMLElement {
  const container = el('div', { className: 'md' })
  const lines = prepareMarkdownLines(markdown, options?.omitHeadingTitle)
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()

    if (!trimmed) {
      i += 1
      continue
    }

    if (trimmed.startsWith('```')) {
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i])
        i += 1
      }
      if (i < lines.length) i += 1
      const pre = el('pre', undefined, [el('code', { text: codeLines.join('\n') })])
      container.append(pre)
      continue
    }

    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(trimmed)
    if (headingMatch) {
      const level = headingMatch[1].length
      const tag = level === 1 ? 'h1' : level === 2 ? 'h2' : 'h3'
      const heading = el(tag)
      appendInline(heading, headingMatch[2])
      container.append(heading)
      i += 1
      continue
    }

    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = []
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''))
        i += 1
      }
      const bq = el('blockquote')
      appendInline(bq, quoteLines.join(' '))
      container.append(bq)
      continue
    }

    if (/^[-*]\s+/.test(trimmed)) {
      const ul = el('ul')
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        const itemText = lines[i].replace(/^\s*[-*]\s+/, '')
        const checkMatch = /^\[(x|X| )\]\s+(.*)$/.exec(itemText)
        if (checkMatch) {
          const checked = checkMatch[1].toLowerCase() === 'x'
          const li = el('li', { className: 'md-check' })
          const box = el('span', { text: checked ? '☑' : '☐' })
          const label = el('span')
          appendInline(label, checkMatch[2])
          li.append(box, label)
          ul.append(li)
        } else {
          const li = el('li')
          appendInline(li, itemText)
          ul.append(li)
        }
        i += 1
      }
      container.append(ul)
      continue
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      const ol = el('ol')
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const itemText = lines[i].replace(/^\s*\d+\.\s+/, '')
        const li = el('li')
        appendInline(li, itemText)
        ol.append(li)
        i += 1
      }
      container.append(ol)
      continue
    }

    const paraLines: string[] = [trimmed]
    i += 1
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^(#{1,3}\s|```|>|[-*]\s|\d+\.\s)/.test(lines[i].trim())
    ) {
      paraLines.push(lines[i].trim())
      i += 1
    }
    const p = el('p')
    appendInline(p, paraLines.join(' '))
    container.append(p)
  }

  return container
}
