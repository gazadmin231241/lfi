import type { BoardStage } from './board-model'
import type { LaunchDescriptor } from './lfi-launch'
import type { DisabledReason } from './lfi-usage'
import type { LfiStatus } from './protocol'

export type MainTab = 'active' | 'done'
export type DrawerTab = 'tasks' | 'spec'

export type UiState = {
  tab: MainTab
  search: string
  selectedCardKey: string | null
  drawerTab: DrawerTab
  previewTaskPath: string | null
}

export const ICON_EXTERNAL_FILE =
  'M14 3h7v7M10 14L21 3M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5'
export const ICON_COPY =
  'M8 8h11a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2zM16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3'
export const ICON_CLOSE = 'M18 6L6 18M6 6l12 12'
export const ICON_PLAY = 'M6 4l14 8-14 8V4z'
export const ICON_TERMINAL = 'M4 17l6-5-6-5M12 19h8'
export const ICON_CHEVRON_RIGHT = 'M9 18l6-6-6-6'
export const ICON_CHEVRON_DOWN = 'M6 9l6 6 6-6'

export const BOARD_STAGES: readonly BoardStage[] = ['queue', 'in-progress', 'review']

export const STAGE_META: Record<BoardStage | 'done', { label: string; color: string }> = {
  queue: { label: 'Очередь', color: '#3b82f6' },
  'in-progress': { label: 'В работе', color: '#f59e0b' },
  review: { label: 'На проверке', color: '#8b5cf6' },
  done: { label: 'Выполнено', color: '#22c55e' }
}

export const STATUS_META: Record<LfiStatus, { label: string; color: string }> = {
  SPEC: { label: 'Спека', color: '#8b5cf6' },
  READY: { label: 'Очередь', color: '#3b82f6' },
  RUNNING: { label: 'В работе', color: '#f59e0b' },
  BLOCKED: { label: 'Блок', color: '#ef4444' },
  DONE: { label: 'Готово', color: '#22c55e' },
  CANCELLED: { label: 'Отменена', color: '#71717a' }
}

export function formatRelativeTime(timestampMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000))
  if (diffSec < 60) return 'только что'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin} мин`
  const diffHour = Math.floor(diffMin / 60)
  if (diffHour < 24) return `${diffHour} ч`
  const diffDay = Math.floor(diffHour / 24)
  if (diffDay < 30) return `${diffDay} дн`
  const date = new Date(timestampMs)
  return date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' })
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: {
    className?: string
    text?: string
    title?: string
    type?: string
    value?: string
    placeholder?: string
  },
  children?: Array<Node | string | null | undefined>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (attrs?.className) node.className = attrs.className
  if (attrs?.text !== undefined) node.textContent = attrs.text
  if (attrs?.title) node.title = attrs.title
  if (attrs?.type && 'type' in node) (node as HTMLInputElement).type = attrs.type
  if (attrs?.value !== undefined && 'value' in node) (node as HTMLInputElement).value = attrs.value
  if (attrs?.placeholder && 'placeholder' in node) {
    (node as HTMLInputElement).placeholder = attrs.placeholder
  }
  if (children) {
    for (const child of children) {
      if (child === null || child === undefined) continue
      node.append(typeof child === 'string' ? document.createTextNode(child) : child)
    }
  }
  return node
}

export function makeSvgIcon(pathD: string, size = 14): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.8')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  const path = document.createElementNS(ns, 'path')
  path.setAttribute('d', pathD)
  svg.append(path)
  return svg
}

/**
 * Saves scroll offsets of elements tagged with `data-scroll-key` before full DOM re-render.
 */
export function captureScrollPositions(root: ParentNode): Map<string, { top: number; left: number }> {
  const saved = new Map<string, { top: number; left: number }>()
  for (const node of root.querySelectorAll<HTMLElement>('[data-scroll-key]')) {
    const key = node.dataset.scrollKey
    if (key) saved.set(key, { top: node.scrollTop, left: node.scrollLeft })
  }
  return saved
}

/**
 * Renders the discussion stage pill shared across active cards, completed rows, and the drawer:
 * accent `Пора в спеку` when all questions are resolved without a spec yet, otherwise calm `Обсуждение`.
 */
export function makeDiscussionPill(card: {
  isDiscussion: boolean
  readyForSpec: boolean
}): HTMLElement | null {
  if (card.readyForSpec) {
    return el('span', {
      className: 'pill pill-spec-ready',
      text: 'Пора в спеку',
      title: 'Все вопросы решены — осталось собрать спеку и задачи'
    })
  }
  if (card.isDiscussion) {
    return el('span', {
      className: 'pill',
      text: 'Обсуждение',
      title: 'Этап обсуждения и проектирования перед созданием спеки и задач'
    })
  }
  return null
}

/**
 * Renders the compact copy-relative-path icon button placed right next to an `LFI-N` ID.
 */
export function makeCopyPathButton(
  relativePath: string,
  onCopyPath: (relativePath: string) => void
): HTMLButtonElement {
  const btn = el(
    'button',
    {
      className: 'copy-path-btn',
      type: 'button',
      title: `Скопировать путь: ${relativePath}`
    },
    [makeSvgIcon(ICON_COPY, 12)]
  )
  btn.addEventListener('click', (event) => {
    event.stopPropagation()
    onCopyPath(relativePath)
  })
  return btn
}

/**
 * Renders an `LFI-N` identifier paired with its copy-relative-path icon button.
 */
export function makeIdWithCopy(
  id: string,
  relativePath: string,
  onCopyPath: (relativePath: string) => void
): HTMLElement {
  return el('span', { className: 'id-with-copy' }, [
    el('span', { className: 'task-id', text: id }),
    makeCopyPathButton(relativePath, onCopyPath)
  ])
}

/**
 * Wires a button that stays clickable when logically disabled (`aria-disabled="true"` + `.is-disabled`)
 * so disabled clicks can report friction without firing the blocked action.
 */
export function wireSoftDisabledButton(
  btn: HTMLButtonElement,
  disabledReason: DisabledReason | null,
  onEnabledClick: () => void,
  onDisabledClick?: (reason: DisabledReason) => void,
  options: { stopPropagation?: boolean; hardDisabled?: boolean } = {}
): void {
  if (options.hardDisabled) {
    btn.disabled = true
  } else if (disabledReason) {
    btn.classList.add('is-disabled')
    btn.setAttribute('aria-disabled', 'true')
  }
  btn.addEventListener('click', (event) => {
    if (options.stopPropagation) event.stopPropagation()
    if (options.hardDisabled) return
    if (disabledReason) {
      onDisabledClick?.(disabledReason)
      return
    }
    onEnabledClick()
  })
}

/**
 * Renders an inline launch button (`Обсудить` / `Выполнить` / `Проверить в браузере`).
 * When blocked by an active code-modifying run, uses `aria-disabled="true"` and `.is-disabled`
 * instead of native `disabled` so blocked attempts still fire `onDisabledClick` friction.
 */
export function makeLaunchButton(
  action: LaunchDescriptor,
  options: {
    compact?: boolean
    primary?: boolean
    codeRunBusyLabel: string | null
    onLaunch: (action: LaunchDescriptor) => void
    onDisabledClick?: (action: LaunchDescriptor, reason: DisabledReason) => void
  }
): HTMLButtonElement {
  const blockedByCodeRun = action.kind === 'implement' && options.codeRunBusyLabel !== null
  const classes = ['btn']
  if (options.primary) classes.push('btn-primary')
  if (options.compact) classes.push('btn-compact')
  const label = options.compact && action.compactLabel ? action.compactLabel : action.label
  const btn = el(
    'button',
    {
      className: classes.join(' '),
      type: 'button',
      title: blockedByCodeRun
        ? `Уже выполняется «${options.codeRunBusyLabel}»`
        : action.tooltip
    },
    [makeSvgIcon(ICON_PLAY, options.compact ? 10 : 11), label]
  )
  wireSoftDisabledButton(
    btn,
    blockedByCodeRun ? 'code_run_busy' : null,
    () => options.onLaunch(action),
    (reason) => options.onDisabledClick?.(action, reason),
    { stopPropagation: true }
  )
  return btn
}

/**
 * Copies text to clipboard using browser Clipboard API first, then the trusted worker
 * (`pbcopy` / `wl-copy` / `xclip` / `clip`), and finally `execCommand('copy')`.
 */
export async function copyTextReliable(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Isolated iframe may block navigator.clipboard; fall through.
  }

  try {
    const res = await orca.plugin.request('lfi.copyText', { text })
    if (res.copied) return true
  } catch {
    // Fall through to execCommand fallback.
  }

  try {
    const area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.append(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    return ok
  } catch {
    return false
  }
}

/**
 * Restores saved scroll offsets onto matching `data-scroll-key` elements after DOM re-render.
 */
export function restoreScrollPositions(
  root: ParentNode,
  saved: Map<string, { top: number; left: number }>
): void {
  for (const node of root.querySelectorAll<HTMLElement>('[data-scroll-key]')) {
    const key = node.dataset.scrollKey
    const pos = key ? saved.get(key) : undefined
    if (pos) {
      node.scrollTop = pos.top
      node.scrollLeft = pos.left
    }
  }
}
