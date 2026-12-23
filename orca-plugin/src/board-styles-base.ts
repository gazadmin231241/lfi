export const BOARD_BASE_CSS = `
* { box-sizing: border-box; }
html, body {
  margin: 0; padding: 0; height: 100%; width: 100%; overflow: hidden;
  background: var(--orca-background, #0f1115);
  color: var(--orca-foreground, #e5e7eb);
  font-family: var(--orca-font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  font-size: 13px; line-height: 1.45; -webkit-font-smoothing: antialiased;
}
#root { height: 100%; width: 100%; }
button, input, select { font: inherit; color: inherit; }

.app { display: flex; flex-direction: column; height: 100%; width: 100%; background: var(--orca-background); }

.header {
  display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
  min-height: 46px; padding: 6px 16px; border-bottom: 1px solid var(--orca-border); flex-shrink: 0;
}
.header-left { display: flex; align-items: center; gap: 10px; min-width: 0; }
.header-title { display: flex; align-items: center; gap: 8px; font-size: 14px; font-weight: 600; white-space: nowrap; }
.header-actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; margin-left: auto; }

.toolbar {
  display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
  padding: 8px 16px; border-bottom: 1px solid var(--orca-border); flex-shrink: 0;
}
.search-wrap { position: relative; display: flex; align-items: center; }
.search-icon { position: absolute; left: 9px; color: var(--orca-muted-foreground); pointer-events: none; display: flex; }
.search-input {
  height: 28px; width: 220px; max-width: 100%; padding: 0 8px 0 28px;
  border: 1px solid var(--orca-input, var(--orca-border)); border-radius: var(--orca-radius, 6px);
  background: var(--orca-background); font-size: 12px; outline: none;
}
.search-input:focus { border-color: var(--orca-ring, var(--orca-foreground)); }
.search-input::placeholder { color: var(--orca-muted-foreground); }

.select-wrap { position: relative; display: inline-flex; align-items: center; min-width: 0; max-width: 220px; }
.select {
  appearance: none; -webkit-appearance: none;
  height: 28px; min-width: 0; max-width: 100%; padding: 0 28px 0 9px;
  border: 1px solid var(--orca-input, var(--orca-border)); border-radius: var(--orca-radius, 6px);
  background: var(--orca-background); font-size: 12px; outline: none; cursor: pointer;
  text-overflow: ellipsis;
}
.select:focus { border-color: var(--orca-ring, var(--orca-foreground)); }
.select-chevron {
  position: absolute; right: 8px; top: 50%; transform: translateY(-50%);
  display: inline-flex; align-items: center; color: var(--orca-muted-foreground);
  pointer-events: none;
}

.segmented {
  display: inline-flex; align-items: center; padding: 2px; gap: 2px;
  border: 1px solid var(--orca-border); border-radius: var(--orca-radius, 6px); background: var(--orca-muted);
}
.seg-btn {
  height: 24px; padding: 0 11px; border: 0; border-radius: calc(var(--orca-radius, 6px) - 2px);
  background: transparent; color: var(--orca-muted-foreground); font-size: 12px; font-weight: 500;
  cursor: pointer; display: inline-flex; align-items: center; gap: 5px; white-space: nowrap;
}
.seg-btn:hover { color: var(--orca-foreground); }
.seg-btn.active {
  background: var(--orca-background); color: var(--orca-foreground);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}

.btn {
  height: 28px; padding: 0 10px; border-radius: var(--orca-radius, 6px);
  border: 1px solid var(--orca-border); background: var(--orca-secondary, transparent);
  color: var(--orca-secondary-foreground, var(--orca-foreground)); font-size: 12px; font-weight: 500;
  cursor: pointer; display: inline-flex; align-items: center; gap: 6px; white-space: nowrap;
}
.btn:hover:not(:disabled):not(.is-disabled) { background: var(--orca-accent); color: var(--orca-accent-foreground); }
.btn:disabled, .btn.is-disabled { opacity: 0.55; cursor: default; }
.btn-ghost { border-color: transparent; background: transparent; color: var(--orca-muted-foreground); }
.btn-ghost:hover:not(:disabled):not(.is-disabled) { background: var(--orca-accent); color: var(--orca-accent-foreground); }
.btn-icon { width: 28px; padding: 0; justify-content: center; }

.workspace-body { position: relative; display: flex; flex: 1; min-height: 0; overflow: hidden; }
.main-pane { flex: 1; min-width: 0; min-height: 0; overflow: auto; }

.status-dot { width: 8px; height: 8px; border-radius: 999px; flex-shrink: 0; }
.status-dot-sm { width: 6px; height: 6px; }
.status-badge { gap: 5px; color: var(--orca-foreground); }

.task-id {
  font-family: var(--orca-font-mono, ui-monospace, monospace); font-size: 11.5px;
  color: var(--orca-muted-foreground); white-space: nowrap; flex-shrink: 0;
}
.task-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }

.pill {
  display: inline-flex; align-items: center; gap: 4px; height: 20px; padding: 0 7px;
  border-radius: 4px; border: 1px solid var(--orca-border); background: var(--orca-muted);
  color: var(--orca-muted-foreground); font-size: 11px; white-space: nowrap;
}
.pill-warn { border-color: rgba(239, 68, 68, 0.35); color: #ef4444; background: rgba(239, 68, 68, 0.08); }
.pill-spec-ready {
  border-color: rgba(217, 119, 6, 0.45); color: #d97706; background: rgba(245, 158, 11, 0.12);
  font-weight: 500;
}
.pill-mono { font-family: var(--orca-font-mono, ui-monospace, monospace); }

.time-label {
  font-size: 11.5px; color: var(--orca-muted-foreground); white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.row-open-btn, .card-open-btn {
  height: 22px; width: 22px; padding: 0; justify-content: center; flex-shrink: 0;
}
.card-open-btn { opacity: 0; transition: opacity 0.12s ease; }
.row-open-btn { opacity: 0.55; }
`