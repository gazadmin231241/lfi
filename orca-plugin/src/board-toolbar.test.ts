import { assert, test } from 'orca/testing'
import { formatWorkspaceLabels } from './board-toolbar'
import type { LfiWorkspaceOption } from './protocol'

test('formats workspace labels with repo folder names so two repos on main never collide', () => {
  const workspaces: LfiWorkspaceOption[] = [
    { id: 'ws-1', name: 'main', branch: 'main', path: '/Users/dev/projects/launchfunded' },
    { id: 'ws-2', name: 'main', branch: 'main', path: '/Users/dev/projects/lfi' },
    { id: 'ws-3', name: 'fix-auth', branch: 'fix-auth', path: '/Users/dev/.orca/worktrees/launchfunded/fix-auth' },
    { id: 'ws-4', name: 'Custom name', branch: 'feat/x', path: '/Users/dev/projects/other' }
  ]

  const labels = formatWorkspaceLabels(workspaces)
  assert.equal(labels.get('ws-1'), 'launchfunded (main)')
  assert.equal(labels.get('ws-2'), 'lfi (main)')
  assert.equal(labels.get('ws-3'), 'fix-auth')
  assert.equal(labels.get('ws-4'), 'Custom name (feat/x)')
})

test('disambiguates identical worktree folder names across different parent repositories', () => {
  const workspaces: LfiWorkspaceOption[] = [
    { id: 'a', name: 'fix-auth', branch: 'fix-auth', path: '/Users/dev/.orca/worktrees/launchfunded/fix-auth' },
    { id: 'b', name: 'fix-auth', branch: 'fix-auth', path: '/Users/dev/.orca/worktrees/lfi/fix-auth' }
  ]

  const labels = formatWorkspaceLabels(workspaces)
  assert.equal(labels.get('a'), 'launchfunded/fix-auth')
  assert.equal(labels.get('b'), 'lfi/fix-auth')
})
