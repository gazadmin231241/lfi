import {
  LFI_DOC_TYPES,
  LFI_STATUSES,
  LFI_TIERS,
  type LfiDocType,
  type LfiStatus,
  type LfiTier
} from './protocol'

export const BOARD_ANCHOR_REL_PATH = '.lfi/Задачи LFI'

export const IGNORED_SCRATCH_DIRS = new Set(['archive', 'local-admin'])

const TRACKER_FILENAME_RE = /^\[([A-Z]+)\] LFI-(\d+) — (.+)\.md$/
const DONE_FEATURE_DIR_RE = /^\[DONE \d+(?:-\d+)?\] (.+)$/
const SOURCE_MAP_LINE_RE =
  /^(?:[-*]\s*)?(?:\*\*)?(?:Карта(?:\s+принятых\s+решений|\s+решений|\s+обсуждения)?|Исходная\s+карта|Source\s+map|Map)(?:\*\*)?\s*:/i
const META_SKIP_LINE_RE =
  /^(?:Type|Tier|Blocked by|Spec|Спецификация|Карта(?:\s+принятых\s+решений|\s+решений|\s+обсуждения)?|Исходная\s+карта|Source\s+map|Map)\s*:/i
const PREFERRED_SUMMARY_HEADING_RE =
  /^##\s+(?:Проблема|Постановка\s+задачи|Суть|Контекст|Что\s+сделать|Цель|Question|Problem|Summary|Overview)\b/i
const VALID_STATUS_SET = new Set<string>(LFI_STATUSES)
const VALID_TYPE_SET = new Set<string>(LFI_DOC_TYPES)
const VALID_TIER_SET = new Set<string>(LFI_TIERS)
const PLANNING_DOC_TYPES = new Set<LfiDocType>(['research', 'grilling', 'prototype'])

export function isValidStatus(value: string): value is LfiStatus {
  return VALID_STATUS_SET.has(value)
}

export function isClosedStatus(status: LfiStatus): boolean {
  return status === 'DONE' || status === 'CANCELLED'
}

export function isValidDocType(value: string): value is LfiDocType {
  return VALID_TYPE_SET.has(value)
}

/**
 * Returns true for non-executable planning document types (`research`, `grilling`, `prototype`),
 * excluding `spec`, `task`, and `check`.
 */
export function isPlanningDocType(type: LfiDocType | null): boolean {
  return type !== null && PLANNING_DOC_TYPES.has(type)
}

/**
 * Returns true when a folder's relevant issues (non-cancelled if any exist, otherwise all issues)
 * consist exclusively of planning document types (`research`, `grilling`, `prototype`).
 */
export function isPlanningOnlyIssues(
  issues: ReadonlyArray<{ status: LfiStatus; type: LfiDocType | null }>
): boolean {
  const nonCancelled = issues.filter((item) => item.status !== 'CANCELLED')
  const relevant = nonCancelled.length > 0 ? nonCancelled : issues
  return relevant.length > 0 && relevant.every((item) => isPlanningDocType(item.type))
}

/**
 * Picks the canonical root document of a feature folder, preferring `Type: spec` over any
 * other root markdown document.
 */
export function findFeatureRootTask<T extends { isFeatureRoot: boolean; type: LfiDocType | null }>(
  tasks: readonly T[]
): T | null {
  return (
    tasks.find((task) => task.isFeatureRoot && task.type === 'spec') ??
    tasks.find((task) => task.isFeatureRoot) ??
    null
  )
}

export function isValidTier(value: string): value is LfiTier {
  return VALID_TIER_SET.has(value)
}

export function humanizeSlug(slug: string): string {
  return slug
    .split('-')
    .filter(Boolean)
    .map((part, idx) => (idx === 0 ? part.charAt(0).toUpperCase() + part.slice(1) : part))
    .join(' ')
}

export function parseTrackerFilename(
  fileName: string
): { status: LfiStatus; num: number; id: string; slug: string } | null {
  const match = TRACKER_FILENAME_RE.exec(fileName)
  if (!match) return null
  const [, rawStatus, rawNum, slug] = match
  if (!isValidStatus(rawStatus)) return null
  const num = Number.parseInt(rawNum, 10)
  if (!Number.isFinite(num) || num <= 0) return null
  return { status: rawStatus, num, id: `LFI-${num}`, slug }
}

export function parseFeatureDirName(dirName: string): { slug: string; done: boolean } {
  const match = DONE_FEATURE_DIR_RE.exec(dirName)
  return match ? { slug: match[1], done: true } : { slug: dirName, done: false }
}

export function formatTrackerFilename(status: LfiStatus, num: number, slug: string): string {
  return `[${status}] LFI-${num} — ${slug}.md`
}

export function extractLfiIds(raw: string, excludeId?: string): string[] {
  const matches = raw.match(/LFI-\d+/gi)
  if (!matches) return []
  const excluded = excludeId?.toUpperCase()
  const unique = new Set<string>()
  for (const match of matches) {
    const upper = match.toUpperCase()
    if (upper !== excluded) unique.add(upper)
  }
  return Array.from(unique)
}

export function parseBlockedByLine(raw: string): string[] {
  const trimmed = raw.trim()
  if (!trimmed || /^none\b/i.test(trimmed)) return []
  return extractLfiIds(trimmed)
}

function stripInlineMarkdown(raw: string): string {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/^[-*•]\s+/, '')
    .replace(/^\d+\.\s+/, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function truncateSummary(text: string, maxLen = 190): string {
  if (text.length <= maxLen) return text
  const cut = text.slice(0, maxLen)
  const lastSpace = cut.lastIndexOf(' ')
  return `${(lastSpace > 80 ? cut.slice(0, lastSpace) : cut).replace(/[.,;:—–-]+$/, '')}…`
}

function firstMeaningfulParagraph(lines: readonly string[]): string {
  const buf: string[] = []
  let inFence = false
  for (const raw of lines) {
    const trimmed = raw.trim()
    if (trimmed.startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    if (!trimmed) {
      if (buf.length > 0) break
      continue
    }
    if (
      /^#{1,6}\s+/.test(trimmed) ||
      trimmed.startsWith('>') ||
      /^[-*_]{3,}$/.test(trimmed) ||
      trimmed.startsWith('<!--') ||
      META_SKIP_LINE_RE.test(trimmed)
    ) {
      if (buf.length > 0) break
      continue
    }
    const cleaned = stripInlineMarkdown(trimmed)
    if (!cleaned) continue
    buf.push(cleaned)
    if (buf.join(' ').length >= 190) break
  }
  return truncateSummary(buf.join(' '))
}

/**
 * Extracts a concise plain-text 1–2 line summary of a tracker document, preferring
 * problem/question/goal sections and falling back to the first meaningful body paragraph.
 */
export function extractTaskSummary(content: string): string {
  const lines = content.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    if (!PREFERRED_SUMMARY_HEADING_RE.test(lines[i].trim())) continue
    const sectionLines: string[] = []
    for (let j = i + 1; j < lines.length; j += 1) {
      if (/^##\s+/.test(lines[j].trim())) break
      sectionLines.push(lines[j])
    }
    const found = firstMeaningfulParagraph(sectionLines)
    if (found) return found
  }
  return firstMeaningfulParagraph(lines)
}

/**
 * Extracts LFI header fields (`Type:`, `Tier:`, `Blocked by:`, `Spec:`), detects wayfinder
 * maps (`isMap`), collects parent-map links (`sourceMapIds`) declared in a non-map spec's
 * preamble before the first `## ` heading, reads the first `# ` heading, and derives a
 * short plain-text summary for task pickers.
 */
export function parseDocumentMetadata(
  content: string,
  fallbackId: string,
  fallbackSlug: string
): {
  title: string
  summary: string
  type: LfiDocType | null
  tier: LfiTier | null
  blockedBy: string[]
  specId: string | null
  isMap: boolean
  sourceMapIds: string[]
} {
  const lines = content.split(/\r?\n/)
  const head = lines.slice(0, 30)
  const preamble: string[] = []
  for (const line of lines) {
    if (/^##\s+/.test(line.trim())) break
    preamble.push(line)
  }

  let type: LfiDocType | null = null
  let tier: LfiTier | null = null
  let blockedBy: string[] = []
  let specId: string | null = null

  for (const line of head) {
    if (!type && /^Type:/i.test(line)) {
      const value = line.replace(/^Type:/i, '').trim().toLowerCase()
      if (isValidDocType(value)) type = value
    } else if (!tier && /^Tier:/i.test(line)) {
      const value = line.replace(/^Tier:/i, '').trim().toLowerCase()
      if (isValidTier(value)) tier = value
    } else if (/^Blocked by:/i.test(line)) {
      blockedBy = parseBlockedByLine(line.replace(/^Blocked by:/i, ''))
    } else if (!specId && /^Spec:/i.test(line)) {
      const m = line.match(/LFI-\d+/i)
      if (m) specId = m[0].toUpperCase()
    }
  }

  let title = ''
  for (const line of lines) {
    const h1 = /^#\s+(.+)$/.exec(line.trim())
    if (h1) {
      title = h1[1].trim()
      break
    }
  }

  if (title) {
    const prefixRe = new RegExp(`^${fallbackId}\\s*[—–:-]\\s*`, 'i')
    title = title.replace(prefixRe, '').trim()
  }

  const finalTitle = title || humanizeSlug(fallbackSlug)
  const isMap =
    fallbackSlug.toLowerCase().startsWith('map-') ||
    /^Карта\s*:/i.test(finalTitle) ||
    preamble.some((line) => /\bwayfinder:map\b/i.test(line))

  const sourceMapSet = new Set<string>()
  if (!isMap) {
    for (const line of preamble) {
      const trimmed = line.trim()
      if (!SOURCE_MAP_LINE_RE.test(trimmed)) continue
      const remainder = trimmed.replace(SOURCE_MAP_LINE_RE, '')
      for (const id of extractLfiIds(remainder, fallbackId)) {
        sourceMapSet.add(id)
      }
    }
  }

  return {
    title: finalTitle,
    summary: extractTaskSummary(content),
    type,
    tier,
    blockedBy,
    specId,
    isMap,
    sourceMapIds: Array.from(sourceMapSet)
  }
}
