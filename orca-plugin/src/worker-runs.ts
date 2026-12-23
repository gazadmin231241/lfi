import type { OrcaWorkerApi, PluginEvents } from 'orca/worker'
import {
  buildAgentPrompt,
  buildLfiRunCommand,
  extractTerminalReplySummary,
  isActiveRunStatus,
  isCodeRunKind,
  parseLfiRunTerminalOutput
} from './lfi-launch'
import type {
  LaunchAgentInput,
  LaunchAgentOutput,
  LaunchRunInput,
  LaunchRunOutput,
  LfiSnapshot,
  LfiWorkspaceOption,
  RunLogsOutput,
  TrackedRun
} from './protocol'
import {
  ensureReusableLfiRunTerminal,
  focusTrackedRunTerminal,
  loadPersistedRuns,
  openAgentInTargetTab,
  readTrackedRunOutput,
  savePersistedRuns,
  stopTrackedRunTerminal
} from './worker-run-io'

const POLL_INTERVAL_MS = 2500
const MAX_RUNS_PER_WORKSPACE = 12

function makeRunId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

/**
 * Tracks active and recently finished agent / `lfi run` sessions for the board:
 * enforces synchronous workspace code-run locking, persists run summaries in plugin storage,
 * tracks live `.scratch/` progress, handles `agent.status.changed`, and serves log/control RPCs.
 */
export class RunManager {
  private readonly runs = new Map<string, TrackedRun>()
  private readonly hydratedWorkspaces = new Set<string>()
  private readonly launchingCodeWorkspaces = new Set<string>()
  private readonly lfiRunTerminalByWorkspace = new Map<string, string>()
  private readonly workspacePathById = new Map<string, string>()
  private readonly doneTaskIdsByWorkspace = new Map<string, Set<string>>()
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private pollingInFlight = false
  private disposed = false

  constructor(private readonly orca: OrcaWorkerApi) {}

  dispose(): void {
    this.disposed = true
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
  }

  rememberWorkspace(ws: LfiWorkspaceOption): void {
    this.workspacePathById.set(ws.id, ws.path)
  }

  /** Updates live `lfi run` completion counters whenever `.scratch/` changes on disk. */
  syncScratchSnapshot(snapshot: LfiSnapshot): void {
    if (!snapshot.workspaceId) return
    const doneIds = new Set(snapshot.tasks.filter((t) => t.status === 'DONE').map((t) => t.id))
    this.doneTaskIdsByWorkspace.set(snapshot.workspaceId, doneIds)

    let changed = false
    for (const run of this.runs.values()) {
      if (run.workspaceId !== snapshot.workspaceId || run.kind !== 'lfi-run' || !run.progress) continue
      if (!isActiveRunStatus(run.status)) continue
      const doneFromScratch = run.taskIds.filter((id) => doneIds.has(id)).length
      if (doneFromScratch > run.progress.done) {
        run.progress = { ...run.progress, done: doneFromScratch }
        changed = true
      }
    }
    if (changed) this.emitRuns(snapshot.workspaceId)
  }

  async hydrateWorkspace(workspaceId: string): Promise<void> {
    if (this.hydratedWorkspaces.has(workspaceId)) return
    this.hydratedWorkspaces.add(workspaceId)
    for (const run of await loadPersistedRuns(this.orca, workspaceId)) {
      if (!this.runs.has(run.runId)) this.runs.set(run.runId, run)
    }
  }

  async listRunsAsync(workspaceId?: string | null): Promise<TrackedRun[]> {
    if (workspaceId) await this.hydrateWorkspace(workspaceId)
    return this.listRuns(workspaceId)
  }

  listRuns(workspaceId?: string | null): TrackedRun[] {
    const items = Array.from(this.runs.values())
    const filtered = workspaceId ? items.filter((r) => r.workspaceId === workspaceId) : items
    return filtered.sort((a, b) => b.startedAt - a.startedAt)
  }

  private emitRuns(workspaceId: string): void {
    if (this.disposed) return
    const list = this.listRuns(workspaceId)
    this.orca.panels.post('lfi.runsUpdated', { workspaceId, runs: list })
    savePersistedRuns(this.orca, workspaceId, list.slice(0, MAX_RUNS_PER_WORKSPACE))
  }

  private pruneOldRuns(workspaceId: string): void {
    for (const run of this.listRuns(workspaceId).slice(MAX_RUNS_PER_WORKSPACE)) {
      if (!isActiveRunStatus(run.status)) this.runs.delete(run.runId)
    }
  }

  private ensurePolling(): void {
    if (this.disposed) return
    const hasActive = Array.from(this.runs.values()).some((r) => isActiveRunStatus(r.status))
    if (hasActive && !this.pollTimer) {
      this.pollTimer = setInterval(() => void this.pollActiveRuns().catch(() => {}), POLL_INTERVAL_MS)
    } else if (!hasActive && this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
  }

  private async notify(title: string, body?: string): Promise<void> {
    if (this.disposed || !this.orca.host.has('notifications.show')) return
    await this.orca.host.call('notifications.show', body ? { title, body } : { title }).catch(() => {})
  }

  private reserveCodeRunLock(workspaceId: string): () => void {
    if (this.launchingCodeWorkspaces.has(workspaceId)) {
      throw new Error('В этом проекте уже запускается задача. Дождитесь старта текущего запуска.')
    }
    const busy = this.listRuns(workspaceId).find(
      (r) => isCodeRunKind(r.kind) && isActiveRunStatus(r.status)
    )
    if (busy) {
      throw new Error(
        `В этом проекте уже выполняется «${busy.label}». Дождитесь завершения или остановите текущий запуск.`
      )
    }
    this.launchingCodeWorkspaces.add(workspaceId)
    return () => this.launchingCodeWorkspaces.delete(workspaceId)
  }

  private registerRun(run: TrackedRun): TrackedRun[] {
    this.runs.set(run.runId, run)
    this.pruneOldRuns(run.workspaceId)
    this.emitRuns(run.workspaceId)
    this.ensurePolling()
    return this.listRuns(run.workspaceId)
  }

  private makeBaseRun(
    wsId: string,
    kind: TrackedRun['kind'],
    runId: string,
    label: string,
    taskIds: string[],
    extra: Pick<TrackedRun, 'progress' | 'terminalId' | 'terminalHandle' | 'paneKey' | 'tabId'>
  ): TrackedRun {
    return {
      runId,
      workspaceId: wsId,
      kind,
      label,
      taskIds,
      status: 'running',
      startedAt: Date.now(),
      finishedAt: null,
      summary: null,
      error: null,
      ...extra
    }
  }

  async launchAgent(ws: LfiWorkspaceOption, input: LaunchAgentInput): Promise<LaunchAgentOutput> {
    this.rememberWorkspace(ws)
    await this.hydrateWorkspace(ws.id)
    const releaseLock = isCodeRunKind(input.kind) ? this.reserveCodeRunLock(ws.id) : null
    try {
      const prompt = buildAgentPrompt(input)
      const opened = await openAgentInTargetTab(this.orca, {
        workspaceId: ws.id,
        taskId: input.taskId,
        prompt,
        explicitTarget: input.target
      })
      const run = this.makeBaseRun(
        ws.id,
        input.kind,
        makeRunId(input.kind),
        `${input.taskId} — ${input.title}`,
        [input.taskId],
        {
          progress: null,
          terminalId: opened.terminalId,
          terminalHandle: opened.terminalHandle,
          paneKey: opened.paneKey,
          tabId: opened.tabId
        }
      )
      return { run, runs: this.registerRun(run), ...(opened.notice ? { notice: opened.notice } : {}) }
    } finally {
      releaseLock?.()
    }
  }

  async launchRun(ws: LfiWorkspaceOption, input: LaunchRunInput): Promise<LaunchRunOutput> {
    this.rememberWorkspace(ws)
    await this.hydrateWorkspace(ws.id)
    const releaseLock = this.reserveCodeRunLock(ws.id)
    try {
      const runId = makeRunId('lfi')
      const command = buildLfiRunCommand(input.taskIds, runId)
      const terminalId = await ensureReusableLfiRunTerminal(
        this.orca,
        ws.id,
        this.lfiRunTerminalByWorkspace
      )
      await this.orca.host.call('terminal.sendText', { terminalId, text: command, enter: true })
      const run = this.makeBaseRun(
        ws.id,
        'lfi-run',
        runId,
        input.label || `LFI run (${input.taskIds.length})`,
        [...input.taskIds],
        {
          progress: {
            done: 0,
            total: input.taskIds.length,
            currentTaskId: input.taskIds[0] ?? null,
            stage: 'Запуск'
          },
          terminalId,
          terminalHandle: null,
          paneKey: null,
          tabId: null
        }
      )
      return { run, runs: this.registerRun(run) }
    } finally {
      releaseLock()
    }
  }

  private readRunOutput(run: TrackedRun, maxLines: number) {
    return readTrackedRunOutput(this.orca, run, this.workspacePathById.get(run.workspaceId), maxLines)
  }

  private async syncLfiRunFromLines(run: TrackedRun, lines: string[]): Promise<boolean> {
    if (run.kind !== 'lfi-run' || !isActiveRunStatus(run.status)) return false
    const parsed = parseLfiRunTerminalOutput(lines, run.runId, run.taskIds)
    if (!parsed.started && !parsed.finished) return false

    const doneIdsInScratch = this.doneTaskIdsByWorkspace.get(run.workspaceId)
    const doneFromScratch = doneIdsInScratch
      ? run.taskIds.filter((id) => doneIdsInScratch.has(id)).length
      : 0

    const prevKey = JSON.stringify([run.status, run.progress, run.summary, run.error])
    run.progress = {
      done: Math.max(run.progress?.done ?? 0, parsed.completedIds.length, doneFromScratch),
      total: run.taskIds.length,
      currentTaskId: parsed.currentTaskId ?? run.progress?.currentTaskId ?? null,
      stage: parsed.stage ?? run.progress?.stage ?? null
    }

    if (parsed.finished) {
      run.finishedAt = Date.now()
      if (parsed.error) {
        run.status = 'error'
        run.error = parsed.error
        run.summary = parsed.summary
        await this.notify(`LFI run: ошибка (${run.label})`, parsed.error)
      } else {
        run.status = 'done'
        run.summary = parsed.summary ?? `Завершено задач: ${run.progress.done}`
        await this.notify('LFI run завершён', run.summary)
      }
    }

    return prevKey !== JSON.stringify([run.status, run.progress, run.summary, run.error])
  }

  async readRunLogs(runId: string, maxLines = 400): Promise<RunLogsOutput> {
    const run = this.runs.get(runId)
    if (!run) return { runId, lines: [], source: 'none', truncated: false }
    const out = await this.readRunOutput(run, maxLines)
    if (run.kind === 'lfi-run' && out.source === 'terminal' && (await this.syncLfiRunFromLines(run, out.lines))) {
      this.emitRuns(run.workspaceId)
      this.ensurePolling()
    }
    return { runId, ...out }
  }

  async handleAgentStatusEvent(payload: PluginEvents['agent.status.changed']): Promise<void> {
    const match = Array.from(this.runs.values()).find(
      (r) =>
        r.kind !== 'lfi-run' &&
        isActiveRunStatus(r.status) &&
        ((payload.terminalId && r.terminalId === payload.terminalId) ||
          (payload.paneKey && r.paneKey === payload.paneKey))
    )
    if (!match) return

    const prevStatus = match.status
    const outcome = payload.mainAgent?.outcome

    if (payload.state === 'working') {
      if (prevStatus === 'running') return
      match.status = 'running'
      this.emitRuns(match.workspaceId)
      return
    }

    if (payload.state === 'waiting' || payload.state === 'blocked') {
      match.status = 'waiting'
      const out = await this.readRunOutput(match, 80)
      if (match.status !== 'waiting') return
      const nextSummary = extractTerminalReplySummary(out.lines) ?? match.summary
      const changed = prevStatus !== 'waiting' || nextSummary !== match.summary
      match.summary = nextSummary
      if (changed) this.emitRuns(match.workspaceId)
      if (prevStatus !== 'waiting') {
        await this.notify(`${match.taskIds[0]} — ждёт ответа`, match.summary ?? match.label)
      }
      return
    }

    if (payload.state === 'done') {
      const targetStatus = outcome === 'failure' ? 'error' : 'done'
      match.status = targetStatus
      match.finishedAt = Date.now()
      const out = await this.readRunOutput(match, 120)
      if (match.status !== targetStatus) return
      const tail = extractTerminalReplySummary(out.lines)
      if (targetStatus === 'error') {
        match.error = tail ?? 'Агент завершился с ошибкой'
        await this.notify(`${match.taskIds[0]} — ошибка`, match.error)
      } else {
        match.summary = tail ?? 'Сессия завершена'
        await this.notify(`${match.taskIds[0]} — готово`, match.summary)
      }
      this.emitRuns(match.workspaceId)
      this.ensurePolling()
    }
  }

  private async pollActiveRuns(): Promise<void> {
    if (this.disposed || this.pollingInFlight) return
    this.pollingInFlight = true
    try {
      const active = Array.from(this.runs.values()).filter((r) => isActiveRunStatus(r.status))
      if (active.length === 0) {
        this.ensurePolling()
        return
      }

      const changedWorkspaces = new Set<string>()
      for (const run of active) {
        if (run.kind === 'lfi-run') {
          const out = await this.readRunOutput(run, 400)
          if (out.source === 'terminal' && (await this.syncLfiRunFromLines(run, out.lines))) {
            changedWorkspaces.add(run.workspaceId)
          }
          continue
        }

        const listed = await this.orca.host
          .call('agents.list', { workspaceId: run.workspaceId })
          .catch(() => ({ agents: [] }))
        const agent = listed.agents.find((a) => run.terminalId && a.terminalId === run.terminalId)
        if (!agent) continue
        const mappedState = agent.state === 'blocked' ? 'waiting' : agent.state
        if (mappedState === run.status) continue
        if (agent.state === 'done' || agent.state === 'waiting' || agent.state === 'blocked') {
          await this.handleAgentStatusEvent({
            workspaceId: run.workspaceId,
            paneKey: run.paneKey ?? '',
            terminalId: run.terminalId ?? undefined,
            state: agent.state,
            receivedAt: Date.now()
          })
        }
      }

      for (const wsId of changedWorkspaces) this.emitRuns(wsId)
      this.ensurePolling()
    } finally {
      this.pollingInFlight = false
    }
  }

  async focusRun(runId: string): Promise<boolean> {
    const run = this.runs.get(runId)
    return run ? focusTrackedRunTerminal(this.orca, run) : false
  }

  async stopRun(runId: string, workspaceId?: string): Promise<TrackedRun[]> {
    const run = this.runs.get(runId)
    if (!run) return workspaceId ? this.listRuns(workspaceId) : []
    run.status = 'stopped'
    run.finishedAt = Date.now()
    run.summary = 'Остановлено пользователем'
    await stopTrackedRunTerminal(this.orca, run)
    this.emitRuns(run.workspaceId)
    this.ensurePolling()
    return this.listRuns(run.workspaceId)
  }

  dismissRun(runId: string, workspaceId?: string): TrackedRun[] {
    const run = this.runs.get(runId)
    const wsId = run?.workspaceId ?? workspaceId
    if (run && !isActiveRunStatus(run.status)) {
      this.runs.delete(runId)
      this.emitRuns(run.workspaceId)
    }
    return wsId ? this.listRuns(wsId) : []
  }
}
