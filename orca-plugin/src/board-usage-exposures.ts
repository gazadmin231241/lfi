import type { BoardCard, BoardModel } from './board-model'
import { featureIdForLaunchKind, type BoardUsageTracker } from './board-usage'
import type { FeatureId } from './lfi-feature-registry'
import { getCardLaunchAction, getSubtaskLaunchAction, isActiveRunStatus } from './lfi-launch'
import type { LfiSnapshot, LfiTask, TrackedRun } from './protocol'

/**
 * Records deduplicated exposure counts for every feature currently rendered on the board,
 * open card drawer (or inline subtask preview), activity strip, or modals so audits
 * distinguish "ignored" from "never shown".
 */
export function recordRenderedExposures(
  tracker: BoardUsageTracker,
  input: {
    snapshot: LfiSnapshot | null
    boardModel: BoardModel | null
    selectedCard: BoardCard | null
    previewTask: LfiTask | null
    drawerSeq: number
    pickerOpen: boolean
    pickerSeq: number
    pickerHasGroups: boolean
    pickerHasExpanded: boolean
    runs: readonly TrackedRun[]
    logRunId: string | null
  }
): void {
  const { snapshot, boardModel, selectedCard, previewTask } = input
  if (!snapshot) return

  const wsScope = `board:${snapshot.workspaceId ?? 'none'}`
  const boardFeatures: FeatureId[] = [
    'entry_open_tasks',
    'entry_open_native_tasks',
    'board_refresh',
    'tab_active',
    'tab_done',
    'board_search',
    'search_hotkey'
  ]
  if (snapshot.workspaces.length > 1) boardFeatures.push('workspace_switcher')
  if (snapshot.hasScratch) boardFeatures.push('agent_tab_selector', 'lfi_run_open')
  if (boardModel) {
    const allCards = [...boardModel.activeCards, ...boardModel.doneCards]
    if (allCards.length > 0) boardFeatures.push('card_open')
    if (allCards.some((c) => c.specTask !== null)) boardFeatures.push('card_open_md')
    if (
      boardModel.activeCards.some(
        (c) => c.kind === 'standalone' && c.standaloneTask && c.standaloneTask.type !== 'check'
      )
    ) {
      boardFeatures.push('standalone_drag_drop')
    }
  }
  tracker.recordExposures(wsScope, boardFeatures)

  if (selectedCard) {
    if (selectedCard.kind === 'feature' && previewTask) {
      const prevScope = `preview:${previewTask.relativePath}:${input.drawerSeq}`
      const prevFeatures: FeatureId[] = [
        'drawer_close_esc',
        'subtask_preview_back',
        'drawer_copy_path',
        'drawer_open_md'
      ]
      if (previewTask.blockedBy.length > 0) prevFeatures.push('drawer_blocker_jump')
      const subAction = getSubtaskLaunchAction(selectedCard, previewTask)
      if (subAction) prevFeatures.push(featureIdForLaunchKind(subAction.kind))
      tracker.recordExposures(prevScope, prevFeatures)
    } else {
      const drawerScope = `drawer:${selectedCard.key}:${input.drawerSeq}`
      const drawerFeatures: FeatureId[] = ['drawer_close_esc']
      if (selectedCard.specTask) drawerFeatures.push('drawer_copy_path', 'drawer_open_md')
      const cardAction = getCardLaunchAction(selectedCard)
      if (cardAction) drawerFeatures.push(featureIdForLaunchKind(cardAction.kind))

      if (selectedCard.kind === 'feature') {
        drawerFeatures.push('drawer_tab_tasks', 'drawer_tab_spec')
        if (selectedCard.openTasks.length + selectedCard.doneTasks.length > 0) {
          drawerFeatures.push('subtask_preview', 'subtask_row_open_md')
        }
        if (selectedCard.isDiscussion && selectedCard.done && selectedCard.linkedSpecs.length > 0) {
          drawerFeatures.push('drawer_linked_spec_jump')
        }
        for (const task of selectedCard.openTasks) {
          const subAction = getSubtaskLaunchAction(selectedCard, task)
          if (subAction) drawerFeatures.push(featureIdForLaunchKind(subAction.kind))
        }
      } else if (selectedCard.standaloneTask && selectedCard.standaloneTask.blockedBy.length > 0) {
        drawerFeatures.push('drawer_blocker_jump')
      }
      tracker.recordExposures(drawerScope, drawerFeatures)
    }
  }

  if (input.pickerOpen) {
    const pickerFeatures: FeatureId[] = ['drawer_close_esc', 'picker_submit']
    if (input.pickerHasGroups) pickerFeatures.push('picker_toggle_spec', 'picker_expand_spec')
    if (input.pickerHasExpanded) pickerFeatures.push('picker_toggle_task')
    tracker.recordExposures(`picker:${input.pickerSeq}`, pickerFeatures)
  }

  for (const run of input.runs) {
    const runFeatures: FeatureId[] = ['activity_logs']
    if (run.terminalId || run.terminalHandle) runFeatures.push('activity_focus')
    if (isActiveRunStatus(run.status)) runFeatures.push('activity_stop')
    else runFeatures.push('activity_dismiss')
    tracker.recordExposures(
      `activity:${run.runId}:${isActiveRunStatus(run.status) ? 'live' : 'done'}`,
      runFeatures
    )
  }

  if (input.logRunId) {
    tracker.recordExposures(`logs:${input.logRunId}`, ['logs_refresh', 'drawer_close_esc'])
  }
}
