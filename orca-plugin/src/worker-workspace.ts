import type { OrcaWorkerApi } from 'orca/worker'
import { hasScratchDir } from './lfi-scan'
import type { LfiWorkspaceOption } from './protocol'

export type ResolvedWorkspace = {
  workspace: LfiWorkspaceOption | null
  allWorkspaces: LfiWorkspaceOption[]
}

function isLocalHost(hostId: string | null | undefined): boolean {
  return hostId === null || hostId === undefined || hostId === 'local'
}

function toWorkspaceOption(ws: {
  id: string
  name: string
  branch: string | null
  path: string
}): LfiWorkspaceOption {
  return { id: ws.id, name: ws.name, branch: ws.branch, path: ws.path }
}

/**
 * Selects the local Orca workspace to scan using a 5-tier fallback:
 * 1) explicitly requested workspaceId, 2) focused workspace if it has `.scratch/`,
 * 3) first local workspace containing `.scratch/`, 4) focused local workspace,
 * 5) first local workspace overall.
 */
export async function resolveWorkspace(
  orca: OrcaWorkerApi,
  requestedWorkspaceId?: string
): Promise<ResolvedWorkspace> {
  const [context, listResult] = await Promise.all([
    orca.host.call('workspace.readContext').catch(() => null),
    orca.host.call('workspace.list').catch(() => ({ workspaces: [], truncated: false }))
  ])

  const localWorkspaces = listResult.workspaces.filter((ws) => isLocalHost(ws.hostId) && ws.path)
  const scratchFlags = await Promise.all(localWorkspaces.map((ws) => hasScratchDir(ws.path)))
  const scratchWorkspaces = localWorkspaces
    .filter((_, idx) => scratchFlags[idx])
    .map(toWorkspaceOption)

  const allLocalOptions =
    scratchWorkspaces.length > 0 ? scratchWorkspaces : localWorkspaces.map(toWorkspaceOption)

  const byId = new Map(localWorkspaces.map((ws) => [ws.id, ws]))

  if (requestedWorkspaceId) {
    const exact = byId.get(requestedWorkspaceId)
    if (exact) return { workspace: toWorkspaceOption(exact), allWorkspaces: allLocalOptions }
  }

  if (context?.workspaceId) {
    const focused = byId.get(context.workspaceId)
    if (focused && (await hasScratchDir(focused.path))) {
      return { workspace: toWorkspaceOption(focused), allWorkspaces: allLocalOptions }
    }
  }

  if (scratchWorkspaces.length > 0) {
    return { workspace: scratchWorkspaces[0], allWorkspaces: allLocalOptions }
  }

  if (context?.workspaceId) {
    const focused = byId.get(context.workspaceId)
    if (focused) return { workspace: toWorkspaceOption(focused), allWorkspaces: allLocalOptions }
  }

  return { workspace: allLocalOptions[0] ?? null, allWorkspaces: allLocalOptions }
}
