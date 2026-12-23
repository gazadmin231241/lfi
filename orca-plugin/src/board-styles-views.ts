export const BOARD_VIEWS_CSS = `
.board-view {
  display: grid; grid-template-columns: repeat(3, minmax(260px, 1fr));
  grid-template-rows: minmax(0, 1fr);
  align-items: start; gap: 14px; padding: 14px 16px;
  height: 100%; overflow-x: auto; overflow-y: hidden;
}
.board-col {
  display: flex; flex-direction: column; max-height: 100%; min-height: 0; min-width: 0;
  overflow: hidden;
  border: 1px solid var(--orca-border); border-radius: var(--orca-radius, 8px); background: var(--orca-muted);
}
.board-col.drag-over { border-color: var(--orca-primary); box-shadow: 0 0 0 1px var(--orca-primary); }
.board-col-head {
  display: flex; align-items: center; gap: 8px; padding: 10px 12px;
  border-bottom: 1px solid var(--orca-border); font-size: 12.5px; font-weight: 600; flex-shrink: 0;
}
.group-count { color: var(--orca-muted-foreground); font-weight: 500; font-variant-numeric: tabular-nums; }
.board-col-body {
  display: flex; flex-direction: column; gap: 8px; padding: 8px;
  flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain;
}
.col-empty { padding: 24px 8px; text-align: center; font-size: 12px; color: var(--orca-muted-foreground); }

.board-card {
  display: flex; flex-direction: column; flex-shrink: 0; gap: 8px; padding: 11px 12px;
  border: 1px solid var(--orca-border); border-radius: var(--orca-radius, 6px);
  background: var(--orca-card, var(--orca-background)); color: var(--orca-card-foreground, var(--orca-foreground));
  cursor: pointer; transition: border-color 0.12s ease;
}
.board-card:hover { border-color: var(--orca-ring, var(--orca-foreground)); }
.board-card:hover .card-open-btn, .board-card:focus-within .card-open-btn { opacity: 1; }
.board-card.selected { border-color: var(--orca-primary); box-shadow: 0 0 0 1px var(--orca-primary); }
.board-card-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; min-height: 22px; }
.board-card-title {
  font-weight: 500; font-size: 13px; line-height: 1.4;
  display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden;
}
.board-card-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.card-badges { display: inline-flex; align-items: center; gap: 6px; margin-left: auto; }
.card-progress { display: inline-flex; align-items: center; gap: 8px; }
.card-progress-text { font-size: 11.5px; color: var(--orca-muted-foreground); font-variant-numeric: tabular-nums; }
.progress-bar { width: 64px; height: 5px; border-radius: 999px; background: var(--orca-border); overflow: hidden; flex-shrink: 0; }
.progress-bar-wide { flex: 1; min-width: 60px; max-width: 180px; }
.progress-fill { height: 100%; background: var(--orca-foreground); opacity: 0.75; border-radius: 999px; }

.done-list { display: flex; flex-direction: column; }
.done-head, .done-row {
  display: grid; grid-template-columns: 108px 1fr 76px 76px 28px;
  align-items: center; gap: 10px; padding: 0 16px;
}
.done-head {
  position: sticky; top: 0; z-index: 2; height: 32px;
  background: var(--orca-muted); border-bottom: 1px solid var(--orca-border);
  font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.03em;
  color: var(--orca-muted-foreground);
}
.done-row {
  min-height: 40px; border-bottom: 1px solid var(--orca-border);
  background: var(--orca-background); cursor: pointer;
}
.done-row:hover { background: var(--orca-accent); }
.done-row:hover .card-open-btn { opacity: 1; }
.done-row.selected { background: var(--orca-accent); box-shadow: inset 2px 0 0 var(--orca-primary); }
.done-col-id { display: inline-flex; align-items: center; gap: 8px; min-width: 0; }
.done-col-title { display: inline-flex; align-items: center; gap: 8px; min-width: 0; }
.done-col-title .task-title { flex: 0 1 auto; }
.done-col-progress { font-size: 12px; color: var(--orca-muted-foreground); font-variant-numeric: tabular-nums; text-align: right; }
.done-col-time { text-align: right; }
.done-col-action { display: flex; justify-content: flex-end; }

.drawer {
  width: 480px; max-width: 50vw; min-width: 360px; height: 100%; min-height: 0;
  border-left: 1px solid var(--orca-border);
  background: var(--orca-card, var(--orca-background)); color: var(--orca-card-foreground, var(--orca-foreground));
  display: flex; flex-direction: column; flex-shrink: 0;
}
.drawer-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
  min-height: 46px; padding: 8px 14px; border-bottom: 1px solid var(--orca-border); flex-shrink: 0;
}
.drawer-head-left { display: flex; align-items: center; gap: 6px; min-width: 0; flex-shrink: 0; }
.drawer-head-actions {
  display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-left: auto;
}
.drawer-summary {
  display: flex; flex-direction: column; gap: 8px;
  padding: 10px 14px 12px; border-bottom: 1px solid var(--orca-border); flex-shrink: 0;
}
.drawer-title { font-size: 14.5px; font-weight: 600; line-height: 1.38; }
.drawer-meta-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.drawer-progress-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.drawer-progress-text { font-size: 12px; color: var(--orca-muted-foreground); font-variant-numeric: tabular-nums; }
.drawer-callout {
  display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
  padding: 8px 10px; border-radius: var(--orca-radius, 6px);
  border: 1px solid rgba(217, 119, 6, 0.35); background: rgba(245, 158, 11, 0.08); font-size: 12px;
}
.drawer-callout-text { color: var(--orca-foreground); line-height: 1.35; flex: 1; min-width: 160px; }
.drawer-links { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12px; }
.drawer-spec-link {
  display: inline-flex; align-items: center; gap: 6px; max-width: 100%; height: 24px; padding: 0 8px;
  border-radius: 4px; border: 1px solid var(--orca-border); background: var(--orca-muted);
  color: var(--orca-foreground); font-size: 11.5px; cursor: pointer; overflow: hidden;
}
.drawer-spec-link:hover { border-color: var(--orca-foreground); background: var(--orca-accent); }
.drawer-spec-link-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.drawer-blockers { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12px; }
.prop-label { color: var(--orca-muted-foreground); }
.prop-link { cursor: pointer; }
.prop-link:hover { border-color: var(--orca-foreground); color: var(--orca-foreground); }

.drawer-tabs {
  display: flex; align-items: center; gap: 4px; padding: 0 14px;
  border-bottom: 1px solid var(--orca-border); flex-shrink: 0;
}
.drawer-tab {
  height: 34px; padding: 0 10px; border: 0; border-bottom: 2px solid transparent;
  background: transparent; color: var(--orca-muted-foreground); font-size: 12.5px; font-weight: 500;
  cursor: pointer;
}
.drawer-tab:hover { color: var(--orca-foreground); }
.drawer-tab.active { color: var(--orca-foreground); border-bottom-color: var(--orca-foreground); }

.drawer-body { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 12px 16px 24px; }
.subtask-section { display: flex; flex-direction: column; margin-bottom: 16px; }
.subtask-section:last-child { margin-bottom: 0; }
.subtask-section-head {
  font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.03em;
  color: var(--orca-muted-foreground); padding: 4px 2px 6px;
}
.subtask-row {
  display: flex; align-items: flex-start; gap: 8px; padding: 9px 8px;
  border-bottom: 1px solid var(--orca-border); border-radius: 4px; cursor: pointer;
}
.subtask-row:hover { background: var(--orca-accent); }
.subtask-row:hover .row-open-btn { opacity: 1; }
.subtask-row.is-done .subtask-title { color: var(--orca-muted-foreground); text-decoration: line-through; }
.subtask-indicator {
  width: 14px; height: 22px; flex-shrink: 0;
  display: inline-flex; align-items: center; justify-content: center;
  color: var(--orca-muted-foreground);
}
.subtask-indicator.is-done { color: #22c55e; }
.subtask-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 5px; }
.subtask-top {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  min-height: 22px;
}
.subtask-title { font-size: 12.5px; line-height: 1.4; word-break: break-word; }
.subtask-tags { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.subtask-controls { display: inline-flex; align-items: center; gap: 4px; flex-shrink: 0; }

.drawer-preview { display: flex; flex-direction: column; flex: 1; min-height: 0; }
.preview-bar {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
  min-height: 46px; padding: 8px 14px; border-bottom: 1px solid var(--orca-border);
  background: var(--orca-card, var(--orca-background)); flex-shrink: 0;
}
.preview-back-btn { padding: 0 6px; font-family: var(--orca-font-mono, ui-monospace, monospace); font-size: 11.5px; }
.doc-scroll-head {
  display: flex; flex-direction: column; gap: 8px;
  padding: 0 0 12px; margin-bottom: 12px; border-bottom: 1px solid var(--orca-border);
}
.doc-scroll-meta {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
}
.preview-title { font-size: 14.5px; font-weight: 600; line-height: 1.38; }

.md > :first-child { margin-top: 0; }
.md h1 { font-size: 15.5px; margin: 0 0 10px; line-height: 1.35; }
.md h2 { font-size: 13.5px; margin: 16px 0 6px; padding-bottom: 4px; border-bottom: 1px solid var(--orca-border); }
.md h3 { font-size: 13px; margin: 12px 0 4px; }
.md p { margin: 0 0 8px; }
.md ul, .md ol { margin: 0 0 10px; padding-left: 20px; }
.md li { margin: 3px 0; }
.md li.md-check { list-style: none; margin-left: -18px; display: flex; align-items: flex-start; gap: 6px; }
.md blockquote { margin: 8px 0; padding: 4px 10px; border-left: 2px solid var(--orca-border); color: var(--orca-muted-foreground); }
.md code { font-family: var(--orca-font-mono, ui-monospace, monospace); font-size: 12px; padding: 1px 4px; border-radius: 4px; background: var(--orca-muted); }
.md pre { margin: 8px 0; padding: 10px; border-radius: var(--orca-radius, 6px); background: var(--orca-muted); border: 1px solid var(--orca-border); overflow-x: auto; }
.md pre code { padding: 0; background: transparent; }

.empty-state {
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px;
  padding: 56px 24px; text-align: center; color: var(--orca-muted-foreground);
}
.empty-title { color: var(--orca-foreground); font-size: 14px; font-weight: 600; }

.toast {
  position: fixed; right: 16px; bottom: 16px; z-index: 40; padding: 8px 12px;
  border-radius: var(--orca-radius, 6px); border: 1px solid var(--orca-border);
  background: var(--orca-popover, var(--orca-card)); color: var(--orca-popover-foreground, var(--orca-foreground));
  font-size: 12px; box-shadow: 0 6px 18px rgba(0, 0, 0, 0.25);
}
.toast.error { border-color: rgba(239, 68, 68, 0.5); color: #ef4444; }
`