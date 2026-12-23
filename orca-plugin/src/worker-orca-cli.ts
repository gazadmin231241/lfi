import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import { promisify } from 'node:util'
import { parseOrcaTabsFromLayouts } from './lfi-run-output'
import type { OrcaTabOption } from './protocol'

const execFileAsync = promisify(execFile)

export type SplitTabResult = {
  handle: string
  ptyId: string | null
  tabId: string | null
  leafId: string | null
}

export type OrcaCliAdapter = {
  listTabs(workspaceId: string): Promise<OrcaTabOption[]>
  splitTab(opts: {
    anchorHandle: string
    direction: 'vertical' | 'horizontal'
    command: string
  }): Promise<SplitTabResult | null>
  renameTab(handle: string, title: string): Promise<boolean>
  setPaneTitle(handle: string, title: string): Promise<boolean>
  focusHandle(handle: string): Promise<boolean>
  closeHandle(handle: string): Promise<boolean>
  readHandle(handle: string, maxLines?: number): Promise<{ lines: string[]; truncated: boolean }>
  copyText(text: string): Promise<boolean>
}

let customAdapter: OrcaCliAdapter | null = null

/**
 * Overrides the Orca CLI & clipboard adapter for deterministic offline worker tests.
 */
export function setOrcaCliAdapterForTests(adapter: OrcaCliAdapter | null): void {
  customAdapter = adapter
}

function resolveOrcaBin(): string {
  const fromEnv = process.env.ORCA_CLI_COMMAND?.trim()
  if (fromEnv) return fromEnv
  const macAppBin = '/Applications/Orca.app/Contents/Resources/bin/orca'
  if (process.platform === 'darwin' && fs.existsSync(macAppBin)) return macAppBin
  return 'orca'
}

async function runOrcaJson(args: string[], timeoutMs = 8000): Promise<unknown> {
  const bin = resolveOrcaBin()
  const { stdout } = await execFileAsync(bin, [...args, '--json'], {
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024
  })
  const trimmed = stdout.trim()
  return trimmed ? JSON.parse(trimmed) : null
}

async function runOrcaOk(args: string[]): Promise<boolean> {
  try {
    const json = (await runOrcaJson(args)) as { ok?: boolean } | null
    return Boolean(json?.ok)
  } catch {
    return false
  }
}

function writeStdinCommand(command: string, args: string[], text: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = spawn(command, args, { stdio: ['pipe', 'ignore', 'ignore'] })
      let settled = false
      const finish = (ok: boolean): void => {
        if (settled) return
        settled = true
        resolve(ok)
      }
      child.on('error', () => finish(false))
      child.on('close', (code) => finish(code === 0))
      child.stdin.on('error', () => finish(false))
      child.stdin.end(text, 'utf8')
    } catch {
      resolve(false)
    }
  })
}

type RawSplitFields = {
  handle?: string
  terminalHandle?: string
  ptyId?: string
  tabId?: string
  leafId?: string
}

/**
 * Parses `orca terminal split --json` output across Orca host shapes (`result.split`,
 * `result.terminal`, or flat `result`).
 */
export function parseSplitTabResponse(rawJson: unknown): SplitTabResult | null {
  if (!rawJson || typeof rawJson !== 'object') return null
  const outer = rawJson as {
    ok?: boolean
    result?: RawSplitFields & { split?: RawSplitFields; terminal?: RawSplitFields }
  }
  if (!outer.ok || !outer.result) return null
  const target = outer.result.split ?? outer.result.terminal ?? outer.result
  const handle = target.handle ?? target.terminalHandle
  if (!handle) return null
  return {
    handle,
    ptyId: target.ptyId ?? null,
    tabId: target.tabId ?? null,
    leafId: target.leafId ?? null
  }
}

/**
 * Parses `orca terminal read --json` output (`result.terminal.tail`, `result.lines`,
 * or `result.text`/`result.output`).
 */
export function parseReadTerminalResponse(
  rawJson: unknown,
  maxLines: number
): { lines: string[]; truncated: boolean } {
  if (!rawJson || typeof rawJson !== 'object') return { lines: [], truncated: false }
  const outer = rawJson as {
    ok?: boolean
    result?: {
      terminal?: { tail?: string[] | string; truncated?: boolean }
      lines?: string[]
      text?: string
      output?: string
      truncated?: boolean
    }
  }
  if (!outer.ok || !outer.result) return { lines: [], truncated: false }

  const tail = outer.result.terminal?.tail
  if (Array.isArray(tail)) {
    return {
      lines: tail.slice(-maxLines),
      truncated: Boolean(outer.result.terminal?.truncated) || tail.length > maxLines
    }
  }
  if (typeof tail === 'string') {
    const lines = tail ? tail.split(/\r?\n/) : []
    return {
      lines: lines.slice(-maxLines),
      truncated: Boolean(outer.result.terminal?.truncated) || lines.length > maxLines
    }
  }
  if (Array.isArray(outer.result.lines)) {
    return { lines: outer.result.lines.slice(-maxLines), truncated: Boolean(outer.result.truncated) }
  }
  const raw = outer.result.text ?? outer.result.output ?? ''
  const lines = raw ? raw.split(/\r?\n/) : []
  return { lines: lines.slice(-maxLines), truncated: lines.length > maxLines }
}

const defaultAdapter: OrcaCliAdapter = {
  async listTabs(workspaceId) {
    try {
      const json = await runOrcaJson([
        'terminal',
        'list',
        '--worktree',
        `id:${workspaceId}`,
        '--include-visual-layouts'
      ])
      return parseOrcaTabsFromLayouts(json, workspaceId)
    } catch {
      return []
    }
  },

  async splitTab({ anchorHandle, direction, command }) {
    const json = await runOrcaJson(
      [
        'terminal',
        'split',
        '--terminal',
        anchorHandle,
        '--direction',
        direction,
        '--command',
        command,
        '--keep-open'
      ],
      12000
    )
    return parseSplitTabResponse(json)
  },

  renameTab(handle, title) {
    return runOrcaOk(['terminal', 'rename', '--terminal', handle, '--title', title])
  },

  setPaneTitle(handle, title) {
    return runOrcaOk(['terminal', 'set-pane-title', '--terminal', handle, '--title', title])
  },

  focusHandle(handle) {
    return runOrcaOk(['terminal', 'switch', '--terminal', handle])
  },

  closeHandle(handle) {
    return runOrcaOk(['terminal', 'close', '--terminal', handle])
  },

  async readHandle(handle, maxLines = 400) {
    try {
      const json = await runOrcaJson([
        'terminal',
        'read',
        '--terminal',
        handle,
        '--limit',
        String(maxLines)
      ])
      return parseReadTerminalResponse(json, maxLines)
    } catch {
      return { lines: [], truncated: false }
    }
  },

  async copyText(text) {
    if (process.platform === 'darwin') return writeStdinCommand('pbcopy', [], text)
    if (process.platform === 'win32') return writeStdinCommand('clip', [], text)
    if (await writeStdinCommand('wl-copy', [], text)) return true
    return writeStdinCommand('xclip', ['-selection', 'clipboard'], text)
  }
}

export function getOrcaCliAdapter(): OrcaCliAdapter {
  return customAdapter ?? defaultAdapter
}
