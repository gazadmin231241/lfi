import fs from 'node:fs/promises'
import path from 'node:path'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { PLUGIN_EPOCH, type FeatureId } from './lfi-feature-registry'
import {
  USAGE_MIRROR_REL_PATH,
  USAGE_RESET_REL_PATH,
  appendUsageBatch,
  applyUsageReset,
  parseUsageLedger,
  projectNameFromWorkspace,
  type UsageBatchInput,
  type UsageLedger
} from './lfi-usage'

export const USAGE_STORAGE_KEY = 'usage:ledger:v1'

async function hasLfiWorkspaceRoot(workspacePath: string): Promise<boolean> {
  for (const dir of ['.scratch', '.lfi']) {
    try {
      await fs.access(path.join(workspacePath, dir))
      return true
    } catch {
      // Check next marker.
    }
  }
  return false
}

async function readPendingReset(workspacePath: string): Promise<number | null> {
  const flagPath = path.join(workspacePath, USAGE_RESET_REL_PATH)
  try {
    const raw = await fs.readFile(flagPath, 'utf8')
    const parsed = JSON.parse(raw) as { resetBefore?: unknown }
    const ts =
      typeof parsed.resetBefore === 'number' && Number.isFinite(parsed.resetBefore)
        ? parsed.resetBefore
        : Date.now()
    await fs.unlink(flagPath).catch(() => {})
    return ts
  } catch {
    return null
  }
}

async function writeAtomicMirror(workspacePath: string, ledger: UsageLedger): Promise<void> {
  if (!(await hasLfiWorkspaceRoot(workspacePath))) return
  const targetPath = path.join(workspacePath, USAGE_MIRROR_REL_PATH)
  const dir = path.dirname(targetPath)
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`
  try {
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(tmpPath, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
    await fs.rename(tmpPath, targetPath)
  } catch {
    await fs.unlink(tmpPath).catch(() => {})
  }
}

/**
 * Persists the unified cross-project usage ledger inside Orca's plugin storage (`storage:own`)
 * and mirrors it atomically to `<workspace>/.lfi/plugin-usage.json` across every known LFI
 * workspace so `/lfi-plugin-audit` always sees up-to-date cross-project data offline.
 *
 * Also honors the delete-on-read reset handshake: whenever any known workspace contains
 * `.lfi/plugin-usage-reset.json`, the cutoff is applied to the unified ledger and the flag
 * file is removed before persisting and re-mirroring.
 */
export class UsageStore {
  private ledger: UsageLedger | null = null
  private chain: Promise<void> = Promise.resolve()
  private disposed = false
  private readonly knownWorkspacePaths = new Set<string>()

  constructor(private readonly orca: OrcaWorkerApi) {}

  dispose(): void {
    this.disposed = true
  }

  private rememberPaths(paths: Iterable<string | null | undefined>): string[] {
    for (const p of paths) {
      if (p) this.knownWorkspacePaths.add(p)
    }
    return Array.from(this.knownWorkspacePaths)
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.chain.then(task, task)
    this.chain = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  private async ensureLoaded(): Promise<UsageLedger> {
    if (this.ledger) return this.ledger
    const raw = await this.orca.storage.get(USAGE_STORAGE_KEY).catch(() => null)
    this.ledger = parseUsageLedger(raw)
    return this.ledger
  }

  private async applyResetFlagsIfPresent(workspacePaths: readonly string[]): Promise<boolean> {
    if (!this.ledger || workspacePaths.length === 0) return false
    let maxReset: number | null = null
    for (const wsPath of workspacePaths) {
      const ts = await readPendingReset(wsPath)
      if (ts !== null) maxReset = maxReset === null ? ts : Math.max(maxReset, ts)
    }
    if (maxReset === null) return false
    this.ledger = applyUsageReset(this.ledger, maxReset)
    return true
  }

  private async persistAndMirror(workspacePaths: readonly string[]): Promise<void> {
    if (this.disposed || !this.ledger) return
    await this.orca.storage
      .set(USAGE_STORAGE_KEY, this.ledger as unknown as JsonValue)
      .catch(() => {})
    if (this.disposed) return
    await Promise.all(workspacePaths.map((wsPath) => writeAtomicMirror(wsPath, this.ledger!)))
  }

  /**
   * Processes any pending reset flag across known workspaces and refreshes their `.lfi/plugin-usage.json` mirrors.
   */
  async syncWorkspaces(workspacePaths: readonly (string | null | undefined)[]): Promise<void> {
    return this.enqueue(async () => {
      if (this.disposed) return
      const targets = this.rememberPaths(workspacePaths)
      await this.ensureLoaded()
      const didReset = await this.applyResetFlagsIfPresent(targets)
      if (this.disposed) return
      if (didReset) {
        await this.persistAndMirror(targets)
      } else if (this.ledger) {
        await Promise.all(targets.map((wsPath) => writeAtomicMirror(wsPath, this.ledger!)))
      }
    })
  }

  /**
   * Appends a client usage batch to the unified ledger and refreshes mirrors across known workspaces.
   */
  async recordBatch(
    workspacePaths: readonly (string | null | undefined)[],
    batch: UsageBatchInput
  ): Promise<void> {
    return this.enqueue(async () => {
      if (this.disposed) return
      const targets = this.rememberPaths(workspacePaths)
      const current = await this.ensureLoaded()
      await this.applyResetFlagsIfPresent(targets)
      if (this.disposed) return
      const base = this.ledger ?? current
      this.ledger = appendUsageBatch(base, batch, { epoch: PLUGIN_EPOCH })
      await this.persistAndMirror(targets)
    })
  }

  /**
   * Records a single worker-owned plugin command invocation (`open-tasks`, `open-native-tasks`).
   */
  async recordCommand(
    workspacePaths: readonly (string | null | undefined)[],
    workspace: { path?: string | null; name?: string | null } | null,
    featureId: FeatureId
  ): Promise<void> {
    await this.recordBatch(workspacePaths, {
      events: [
        {
          ts: Date.now(),
          project: projectNameFromWorkspace(workspace ?? {}),
          kind: 'action',
          featureId,
          outcome: 'ok'
        }
      ]
    }).catch(() => {})
  }
}
