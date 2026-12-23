import type { UsageBatchInput } from './lfi-usage'

export type LfiStatus = 'SPEC' | 'READY' | 'RUNNING' | 'BLOCKED' | 'DONE' | 'CANCELLED'

export type LfiDocType = 'spec' | 'task' | 'research' | 'prototype' | 'grilling' | 'check'

export type LfiTier = 'light' | 'standard' | 'deep'

export const LFI_STATUSES: readonly LfiStatus[] = [
  'SPEC',
  'READY',
  'RUNNING',
  'BLOCKED',
  'DONE',
  'CANCELLED'
]

export const LFI_DOC_TYPES: readonly LfiDocType[] = [
  'task',
  'spec',
  'check',
  'grilling',
  'research',
  'prototype'
]

export const LFI_TIERS: readonly LfiTier[] = ['light', 'standard', 'deep']

export type LfiTask = {
  id: string
  num: number
  status: LfiStatus
  slug: string
  title: string
  summary: string
  type: LfiDocType | null
  tier: LfiTier | null
  blockedBy: string[]
  openBlockers: string[]
  specId: string | null
  isMap: boolean
  sourceMapIds: string[]
  featureSlug: string | null
  featureDirName: string | null
  featureDone: boolean
  isFeatureRoot: boolean
  relativePath: string
  updatedAt: number
}

export type LfiFeature = {
  slug: string
  dirName: string
  title: string
  specId: string | null
  isMap: boolean
  rootClosed: boolean
  sourceMapIds: string[]
  done: boolean
  totalIssues: number
  doneIssues: number
  openIssues: number
  specCount: number
  updatedAt: number
}

export type LfiCounts = {
  total: number
  active: number
  spec: number
  ready: number
  running: number
  blocked: number
  done: number
  cancelled: number
}

export type LfiWorkspaceOption = {
  id: string
  name: string
  branch: string | null
  path: string
}

export type LfiSnapshot = {
  workspaceId: string | null
  workspaceName: string | null
  workspaceBranch: string | null
  workspacePath: string | null
  workspaces: LfiWorkspaceOption[]
  hasScratch: boolean
  tasks: LfiTask[]
  features: LfiFeature[]
  counts: LfiCounts
  scannedAt: number
}

export type LfiReadDocOutput = {
  task: LfiTask | null
  content: string
}

export type ChangeStatusInput = {
  workspaceId?: string
  relativePath: string
  nextStatus: LfiStatus
}

export type ChangeStatusOutput = {
  relativePath: string
  snapshot: LfiSnapshot
}

export type LaunchKind =
  | 'wayfinder'
  | 'wayfinder-spec'
  | 'implement'
  | 'browser-check'
  | 'lfi-run'

export type AgentLaunchKind = Exclude<LaunchKind, 'lfi-run'>

export type RunStatus = 'starting' | 'running' | 'waiting' | 'done' | 'error' | 'stopped'

export type AgentTabTarget =
  | { mode: 'shared' }
  | { mode: 'new' }
  | { mode: 'tab'; tabId: string }

export type OrcaTabOption = {
  tabId: string
  title: string
  paneCount: number
  anchorHandle: string
}

export type RunProgress = {
  done: number
  total: number
  currentTaskId: string | null
  stage: string | null
}

export type TrackedRun = {
  runId: string
  workspaceId: string
  kind: LaunchKind
  label: string
  taskIds: string[]
  status: RunStatus
  startedAt: number
  finishedAt: number | null
  progress: RunProgress | null
  summary: string | null
  error: string | null
  terminalId: string | null
  terminalHandle: string | null
  paneKey: string | null
  tabId: string | null
}

export type ListTabsOutput = {
  tabs: OrcaTabOption[]
  target: AgentTabTarget
  sharedTabId: string | null
}

export type LaunchAgentInput = {
  workspaceId?: string
  kind: AgentLaunchKind
  taskId: string
  taskPath: string
  mapPath?: string | null
  specPath?: string | null
  title: string
  target?: AgentTabTarget
}

export type LaunchAgentOutput = {
  run: TrackedRun
  runs: TrackedRun[]
  notice?: string
}

export type LaunchRunInput = {
  workspaceId?: string
  taskIds: string[]
  label: string
}

export type LaunchRunOutput = {
  run: TrackedRun
  runs: TrackedRun[]
}

export type RunLogsOutput = {
  runId: string
  lines: string[]
  source: 'terminal' | 'file' | 'none'
  truncated: boolean
}

export type TrackUsageInput = {
  workspaceId?: string
  batch: UsageBatchInput
}

declare module 'orca' {
  interface PluginRequests {
    'lfi.snapshot': {
      input: { workspaceId?: string } | undefined
      output: LfiSnapshot
    }
    'lfi.readDoc': {
      input: { workspaceId?: string; relativePath: string }
      output: LfiReadDocOutput
    }
    'lfi.openFile': {
      input: { workspaceId?: string; relativePath: string }
      output: { opened: boolean }
    }
    'lfi.changeStatus': {
      input: ChangeStatusInput
      output: ChangeStatusOutput
    }
    'lfi.copyText': {
      input: { text: string }
      output: { copied: boolean }
    }
    'lfi.listTabs': {
      input: { workspaceId?: string } | undefined
      output: ListTabsOutput
    }
    'lfi.setTabTarget': {
      input: { workspaceId?: string; target: AgentTabTarget }
      output: { target: AgentTabTarget }
    }
    'lfi.launchAgent': {
      input: LaunchAgentInput
      output: LaunchAgentOutput
    }
    'lfi.launchRun': {
      input: LaunchRunInput
      output: LaunchRunOutput
    }
    'lfi.listRuns': {
      input: { workspaceId?: string } | undefined
      output: { runs: TrackedRun[] }
    }
    'lfi.readRunLogs': {
      input: { workspaceId?: string; runId: string; maxLines?: number }
      output: RunLogsOutput
    }
    'lfi.focusRun': {
      input: { workspaceId?: string; runId: string }
      output: { focused: boolean }
    }
    'lfi.stopRun': {
      input: { workspaceId?: string; runId: string }
      output: { runs: TrackedRun[] }
    }
    'lfi.dismissRun': {
      input: { workspaceId?: string; runId: string }
      output: { runs: TrackedRun[] }
    }
    'lfi.trackUsage': {
      input: TrackUsageInput
      output: { ok: boolean }
    }
  }

  interface PluginPanelEvents {
    'lfi.updated': LfiSnapshot
    'lfi.runsUpdated': { workspaceId: string | null; runs: TrackedRun[] }
  }
}
