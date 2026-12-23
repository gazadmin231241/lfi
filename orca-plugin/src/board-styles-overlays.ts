export const BOARD_OVERLAYS_CSS = `
.btn-primary {
  border-color: var(--orca-primary, var(--orca-foreground));
  background: var(--orca-primary, var(--orca-foreground));
  color: var(--orca-primary-foreground, var(--orca-background));
}
.btn-primary:hover:not(:disabled):not(.is-disabled) {
  opacity: 0.9;
  background: var(--orca-primary, var(--orca-foreground));
  color: var(--orca-primary-foreground, var(--orca-background));
}
.btn-compact { height: 22px; padding: 0 7px; font-size: 11px; gap: 4px; }

.copy-path-btn {
  display: inline-flex; align-items: center; justify-content: center;
  width: 20px; height: 20px; padding: 0; border: 1px solid transparent;
  border-radius: 4px; background: transparent; color: var(--orca-muted-foreground);
  cursor: pointer; opacity: 0.65; flex-shrink: 0;
}
.copy-path-btn:hover {
  opacity: 1; border-color: var(--orca-border);
  background: var(--orca-background); color: var(--orca-foreground);
}
.id-with-copy { display: inline-flex; align-items: center; gap: 3px; flex-shrink: 0; }

.tab-target-wrap {
  position: relative; display: inline-flex; align-items: center; gap: 5px;
  height: 28px; max-width: 176px; padding: 0 0 0 8px;
  border: 1px solid var(--orca-input, var(--orca-border));
  border-radius: var(--orca-radius, 6px);
  background: var(--orca-background);
}
.tab-target-wrap:focus-within { border-color: var(--orca-ring, var(--orca-foreground)); }
.tab-target-icon {
  display: inline-flex; align-items: center; color: var(--orca-muted-foreground);
  pointer-events: none; flex-shrink: 0;
}
.tab-target-select {
  appearance: none; -webkit-appearance: none;
  height: 26px; min-width: 0; max-width: 150px; padding: 0 26px 0 0;
  border: 0; background: transparent; font-size: 11.5px;
  color: var(--orca-foreground); outline: none; cursor: pointer; text-overflow: ellipsis;
}

.activity-strip {
  display: flex; flex-direction: column; gap: 6px;
  padding: 8px 16px; border-bottom: 1px solid var(--orca-border);
  background: var(--orca-muted); flex-shrink: 0; max-height: 168px; overflow-y: auto;
}
.activity-row {
  display: flex; align-items: center; gap: 10px; padding: 6px 10px;
  border: 1px solid var(--orca-border); border-radius: var(--orca-radius, 6px);
  background: var(--orca-card, var(--orca-background)); min-height: 36px;
}
.activity-row.is-waiting { border-color: rgba(245, 158, 11, 0.5); }
.activity-row.is-error { border-color: rgba(239, 68, 68, 0.45); }
.activity-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.activity-top { display: flex; align-items: center; gap: 6px; min-width: 0; }
.activity-label {
  font-size: 12.5px; font-weight: 500; overflow: hidden;
  text-overflow: ellipsis; white-space: nowrap;
}
.activity-meta {
  display: flex; align-items: center; gap: 8px;
  font-size: 11.5px; color: var(--orca-muted-foreground); min-width: 0;
}
.activity-note { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.activity-note.is-error { color: #ef4444; }
.activity-actions { display: inline-flex; align-items: center; gap: 4px; flex-shrink: 0; }

.status-dot.pulse { animation: lfiPulse 1.4s ease-in-out infinite; }
@keyframes lfiPulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}

.modal-backdrop {
  position: fixed; inset: 0; z-index: 30;
  background: rgba(0, 0, 0, 0.48);
  display: flex; align-items: center; justify-content: center; padding: 20px;
}
.modal-card {
  width: 640px; max-width: 92vw; max-height: 82vh;
  display: flex; flex-direction: column; overflow: hidden;
  border: 1px solid var(--orca-border); border-radius: calc(var(--orca-radius, 8px) + 2px);
  background: var(--orca-card, var(--orca-background));
  color: var(--orca-card-foreground, var(--orca-foreground));
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.35);
}
.modal-card-logs { width: 780px; height: 78vh; }
.modal-head {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 12px 16px; border-bottom: 1px solid var(--orca-border); flex-shrink: 0;
}
.modal-head-info { flex: 1; display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.modal-title { font-size: 14px; font-weight: 600; }
.modal-subtitle { font-size: 12px; color: var(--orca-muted-foreground); }
.modal-body { flex: 1; min-height: 0; overflow-y: auto; padding: 12px 16px; }
.modal-foot {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 10px 16px; border-top: 1px solid var(--orca-border);
  background: var(--orca-muted); flex-shrink: 0;
}
.modal-foot-actions { display: inline-flex; align-items: center; gap: 8px; }

.picker-list { display: flex; flex-direction: column; gap: 8px; }
.picker-group {
  border: 1px solid var(--orca-border); border-radius: var(--orca-radius, 6px);
  background: var(--orca-background); overflow: hidden;
}
.picker-group-head {
  display: flex; align-items: center; gap: 8px; padding: 9px 11px;
  cursor: pointer; user-select: none;
}
.picker-group-head:hover { background: var(--orca-accent); }
.picker-chevron { color: var(--orca-muted-foreground); display: inline-flex; flex-shrink: 0; }
.picker-group-title {
  flex: 1; min-width: 0; font-size: 13px; font-weight: 500;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.picker-tasks { border-top: 1px solid var(--orca-border); display: flex; flex-direction: column; }
.picker-task-row {
  display: flex; align-items: flex-start; gap: 9px; padding: 8px 12px 8px 34px;
  border-bottom: 1px solid var(--orca-border); cursor: pointer;
}
.picker-task-row:last-child { border-bottom: 0; }
.picker-task-row:hover { background: var(--orca-accent); }
.picker-task-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.picker-task-top { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.picker-task-title { font-size: 12.5px; font-weight: 500; line-height: 1.35; }
.picker-task-summary {
  font-size: 11.5px; color: var(--orca-muted-foreground); line-height: 1.38;
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
}
.picker-warning {
  margin-top: 10px; padding: 8px 10px; border-radius: var(--orca-radius, 6px);
  border: 1px solid rgba(217, 119, 6, 0.4); background: rgba(245, 158, 11, 0.1);
  font-size: 12px; color: var(--orca-foreground); line-height: 1.4;
}

.logs-pre {
  margin: 0; padding: 12px 14px; flex: 1; min-height: 0; overflow: auto;
  font-family: var(--orca-font-mono, ui-monospace, monospace);
  font-size: 11.5px; line-height: 1.48; white-space: pre-wrap; word-break: break-word;
  background: var(--orca-background); color: var(--orca-foreground);
}
`
