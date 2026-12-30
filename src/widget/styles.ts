export const WIDGET_STYLES = /* css */ `
:host {
  all: initial;
  --sn-bg: #ffffff;
  --sn-bg-subtle: #f4f6f9;
  --sn-border: #e2e8f0;
  --sn-text: #0f172a;
  --sn-text-muted: #64748b;
  --sn-accent: #2563eb;
  --sn-accent-hover: #1d4ed8;
  --sn-accent-soft: rgba(37, 99, 235, 0.12);
  --sn-success: #16a34a;
  --sn-warning: #d97706;
  --sn-warning-soft: rgba(217, 119, 6, 0.14);
  --sn-danger: #dc2626;
  --sn-shadow: 0 12px 32px rgba(15, 23, 42, 0.16), 0 2px 6px rgba(15, 23, 42, 0.08);
  --sn-radius: 14px;
  --sn-kb-offset: 0px;
  --sn-vv-height: 82dvh;
  --sn-font: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
  font-family: var(--sn-font);
  color: var(--sn-text);
  line-height: 1.45;
  -webkit-font-smoothing: antialiased;
}

:host([data-theme="dark"]) {
  --sn-bg: #0f172a;
  --sn-bg-subtle: #1e293b;
  --sn-border: #334155;
  --sn-text: #f8fafc;
  --sn-text-muted: #94a3b8;
  --sn-accent: #3b82f6;
  --sn-accent-hover: #60a5fa;
  --sn-accent-soft: rgba(59, 130, 246, 0.2);
  --sn-shadow: 0 14px 36px rgba(0, 0, 0, 0.45);
}

@media (prefers-color-scheme: dark) {
  :host([data-theme="auto"]) {
    --sn-bg: #0f172a;
    --sn-bg-subtle: #1e293b;
    --sn-border: #334155;
    --sn-text: #f8fafc;
    --sn-text-muted: #94a3b8;
    --sn-accent: #3b82f6;
    --sn-accent-hover: #60a5fa;
    --sn-accent-soft: rgba(59, 130, 246, 0.2);
    --sn-shadow: 0 14px 36px rgba(0, 0, 0, 0.45);
  }
}

*, *::before, *::after {
  box-sizing: border-box;
}

.sn-overlay {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 2147483640;
}

.sn-highlight {
  position: fixed;
  border: 2px solid var(--sn-accent);
  background: var(--sn-accent-soft);
  border-radius: 6px;
  pointer-events: none;
  transition: all 80ms ease-out;
  display: none;
}

.sn-highlight.sn-pulse {
  animation: snPulse 1.4s ease-out;
}

@keyframes snPulse {
  0% { box-shadow: 0 0 0 0 rgba(37, 99, 235, 0.65); }
  70% { box-shadow: 0 0 0 14px rgba(37, 99, 235, 0); }
  100% { box-shadow: 0 0 0 0 rgba(37, 99, 235, 0); }
}

.sn-highlight-label {
  position: absolute;
  top: -26px;
  left: -2px;
  background: var(--sn-accent);
  color: #fff;
  font-size: 11px;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: 5px;
  white-space: nowrap;
  max-width: 260px;
  overflow: hidden;
  text-overflow: ellipsis;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}

.sn-pin {
  position: fixed;
  transform: translate(-50%, -50%);
  min-width: 28px;
  height: 28px;
  padding: 0 7px;
  border-radius: 999px;
  border: 2px solid #ffffff;
  background: var(--sn-accent);
  color: #ffffff;
  font-size: 12px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  pointer-events: auto;
  box-shadow: 0 4px 12px rgba(15, 23, 42, 0.28);
  transition: transform 120ms ease, background 120ms ease;
}

.sn-pin:hover, .sn-pin:focus-visible {
  transform: translate(-50%, -50%) scale(1.12);
  outline: none;
}

.sn-pin[data-status="resolved"] {
  background: var(--sn-success);
  opacity: 0.78;
}

.sn-pin[data-active="true"] {
  transform: translate(-50%, -50%) scale(1.18);
  box-shadow: 0 0 0 4px var(--sn-accent-soft), 0 4px 12px rgba(15, 23, 42, 0.32);
}

.sn-pick-banner {
  position: fixed;
  top: calc(12px + env(safe-area-inset-top, 0px));
  left: 50%;
  transform: translateX(-50%);
  z-index: 2147483646;
  background: var(--sn-text);
  color: var(--sn-bg);
  padding: 10px 14px;
  border-radius: 999px;
  box-shadow: var(--sn-shadow);
  display: flex;
  align-items: center;
  gap: 12px;
  font-size: 13px;
  font-weight: 500;
  max-width: calc(100vw - 24px);
  pointer-events: auto;
}

.sn-pick-banner button {
  background: rgba(255, 255, 255, 0.16);
  color: inherit;
  border: none;
  border-radius: 999px;
  padding: 5px 11px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  min-height: 28px;
}

.sn-launcher {
  position: fixed;
  bottom: calc(18px + env(safe-area-inset-bottom, 0px));
  right: calc(18px + env(safe-area-inset-right, 0px));
  z-index: 2147483645;
  display: flex;
  align-items: center;
  gap: 6px;
}

:host([data-position="bottom-left"]) .sn-launcher {
  right: auto;
  left: calc(18px + env(safe-area-inset-left, 0px));
}

.sn-fab {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
  padding: 0 15px;
  border-radius: 999px;
  border: 1px solid var(--sn-border);
  background: var(--sn-bg);
  color: var(--sn-text);
  font-family: inherit;
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
  box-shadow: var(--sn-shadow);
  transition: transform 120ms ease, background 120ms ease;
}

.sn-fab:hover {
  transform: translateY(-1px);
}

.sn-fab-primary {
  background: var(--sn-accent);
  border-color: var(--sn-accent);
  color: #ffffff;
}

.sn-fab-primary:hover {
  background: var(--sn-accent-hover);
}

.sn-badge {
  background: var(--sn-accent);
  color: #fff;
  font-size: 11px;
  font-weight: 700;
  min-width: 20px;
  height: 20px;
  padding: 0 6px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.sn-live-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: var(--sn-success);
  display: inline-block;
  flex-shrink: 0;
}

.sn-backdrop {
  display: none;
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.36);
  z-index: 2147483644;
  backdrop-filter: blur(2px);
}

.sn-panel {
  position: fixed;
  right: 18px;
  bottom: calc(74px + env(safe-area-inset-bottom, 0px));
  width: 392px;
  max-width: calc(100vw - 36px);
  max-height: min(78vh, 680px);
  z-index: 2147483645;
  background: var(--sn-bg);
  border: 1px solid var(--sn-border);
  border-radius: var(--sn-radius);
  box-shadow: var(--sn-shadow);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

:host([data-position="bottom-left"]) .sn-panel {
  right: auto;
  left: 18px;
}

.sn-sheet-handle {
  display: none;
  width: 40px;
  height: 4px;
  border-radius: 999px;
  background: var(--sn-border);
  margin: 8px auto 2px;
  flex-shrink: 0;
}

.sn-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 14px;
  border-bottom: 1px solid var(--sn-border);
  gap: 8px;
  flex-shrink: 0;
}

.sn-title {
  font-size: 15px;
  font-weight: 700;
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.sn-header-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.sn-icon-btn {
  min-width: 34px;
  min-height: 34px;
  padding: 0 8px;
  border-radius: 8px;
  border: 1px solid var(--sn-border);
  background: transparent;
  color: var(--sn-text);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
}

.sn-icon-btn:hover {
  background: var(--sn-bg-subtle);
}

.sn-icon-btn[data-active="true"] {
  background: var(--sn-accent-soft);
  border-color: var(--sn-accent);
  color: var(--sn-accent);
}

.sn-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 14px;
  gap: 8px;
  border-bottom: 1px solid var(--sn-border);
  background: var(--sn-bg-subtle);
  flex-shrink: 0;
  flex-wrap: wrap;
}

.sn-action-group {
  display: flex;
  gap: 6px;
}

.sn-btn {
  min-height: 34px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid var(--sn-border);
  background: var(--sn-bg);
  color: var(--sn-text);
  font-family: inherit;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
}

.sn-btn:hover {
  background: var(--sn-bg-subtle);
}

.sn-btn-primary {
  background: var(--sn-accent);
  border-color: var(--sn-accent);
  color: #ffffff;
}

.sn-btn-primary:hover {
  background: var(--sn-accent-hover);
}

.sn-btn-sm {
  min-height: 28px;
  padding: 0 9px;
  font-size: 12px;
}

.sn-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.sn-tabs {
  display: inline-flex;
  background: var(--sn-bg);
  border: 1px solid var(--sn-border);
  border-radius: 8px;
  padding: 2px;
}

.sn-tab {
  border: none;
  background: transparent;
  color: var(--sn-text-muted);
  font-family: inherit;
  font-size: 12px;
  font-weight: 600;
  padding: 4px 9px;
  border-radius: 6px;
  cursor: pointer;
}

.sn-tab[data-active="true"] {
  background: var(--sn-accent-soft);
  color: var(--sn-accent);
}

/* Scrollable body containing both composer and comments so mobile keyboards never clip submit controls */
.sn-scroll-region {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
  display: flex;
  flex-direction: column;
}

.sn-composer {
  padding: 12px 14px;
  border-bottom: 1px solid var(--sn-border);
  background: var(--sn-bg);
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex-shrink: 0;
}

.sn-target-chip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 6px 10px;
  border-radius: 8px;
  background: var(--sn-accent-soft);
  color: var(--sn-accent);
  font-size: 12px;
  font-weight: 600;
}

.sn-target-chip code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
  flex: 1;
}

.sn-nudge-group {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.sn-nudge-btn {
  border: 1px solid currentColor;
  background: transparent;
  color: inherit;
  border-radius: 6px;
  font-size: 11px;
  font-weight: 700;
  padding: 2px 6px;
  cursor: pointer;
}

.sn-nudge-btn:hover {
  background: var(--sn-accent);
  color: #ffffff;
}

.sn-input, .sn-textarea {
  width: 100%;
  border: 1px solid var(--sn-border);
  border-radius: 8px;
  background: var(--sn-bg);
  color: var(--sn-text);
  font-family: inherit;
  font-size: 14px;
  padding: 9px 10px;
}

.sn-textarea {
  min-height: 68px;
  resize: vertical;
}

.sn-input:focus, .sn-textarea:focus {
  outline: 2px solid var(--sn-accent);
  outline-offset: -1px;
}

.sn-attachments-row {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.sn-thumb-wrap {
  position: relative;
  width: 64px;
  height: 64px;
  border-radius: 8px;
  overflow: hidden;
  border: 1px solid var(--sn-border);
  background: var(--sn-bg-subtle);
}

.sn-thumb-wrap img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.sn-thumb-remove {
  position: absolute;
  top: 2px;
  right: 2px;
  width: 20px;
  height: 20px;
  border-radius: 999px;
  border: none;
  background: rgba(15, 23, 42, 0.78);
  color: #fff;
  font-size: 11px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.sn-composer-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.sn-composer-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
}

.sn-author-pill {
  font-size: 12px;
  color: var(--sn-text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sn-notice {
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--sn-warning-soft);
  color: var(--sn-warning);
  font-size: 12px;
  font-weight: 600;
}

.sn-body {
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.sn-empty {
  text-align: center;
  padding: 28px 14px;
  color: var(--sn-text-muted);
  font-size: 13px;
}

.sn-error {
  padding: 9px 12px;
  border-radius: 8px;
  background: rgba(220, 38, 38, 0.1);
  color: var(--sn-danger);
  font-size: 12px;
  font-weight: 500;
}

.sn-card {
  border: 1px solid var(--sn-border);
  border-radius: 10px;
  padding: 11px 12px;
  background: var(--sn-bg);
  display: flex;
  flex-direction: column;
  gap: 7px;
  transition: border-color 120ms ease;
}

.sn-card[data-active="true"] {
  border-color: var(--sn-accent);
  box-shadow: 0 0 0 2px var(--sn-accent-soft);
}

.sn-card-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
}

.sn-card-author {
  font-weight: 700;
  color: var(--sn-text);
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.sn-tag {
  font-size: 10px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  padding: 2px 6px;
  border-radius: 999px;
  background: var(--sn-bg-subtle);
  color: var(--sn-text-muted);
}

.sn-tag-auth {
  background: var(--sn-accent-soft);
  color: var(--sn-accent);
}

.sn-tag-resolved {
  background: rgba(22, 163, 74, 0.14);
  color: var(--sn-success);
}

.sn-tag-warn {
  background: var(--sn-warning-soft);
  color: var(--sn-warning);
}

.sn-card-time {
  color: var(--sn-text-muted);
  font-size: 11px;
  flex-shrink: 0;
}

.sn-card-target-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.sn-card-target {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  color: var(--sn-accent);
  background: var(--sn-accent-soft);
  border: none;
  border-radius: 6px;
  padding: 3px 7px;
  cursor: pointer;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sn-card-body {
  font-size: 13.5px;
  white-space: pre-wrap;
  word-break: break-word;
}

.sn-card-attachments {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.sn-card-attachments a {
  display: block;
  width: 72px;
  height: 54px;
  border-radius: 7px;
  overflow: hidden;
  border: 1px solid var(--sn-border);
}

.sn-card-attachments img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.sn-replies {
  border-top: 1px solid var(--sn-border);
  padding-top: 7px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.sn-reply {
  font-size: 12.5px;
  padding: 6px 8px;
  border-radius: 7px;
  background: var(--sn-bg-subtle);
}

.sn-reply-meta {
  font-size: 11px;
  color: var(--sn-text-muted);
  margin-bottom: 2px;
}

.sn-reply-form {
  display: flex;
  gap: 6px;
  margin-top: 4px;
}

.sn-card-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 2px;
  flex-wrap: wrap;
}

.sn-link-btn {
  background: transparent;
  border: none;
  color: var(--sn-text-muted);
  font-family: inherit;
  font-size: 12px;
  font-weight: 600;
  padding: 4px 6px;
  border-radius: 6px;
  cursor: pointer;
}

.sn-link-btn:hover {
  background: var(--sn-bg-subtle);
  color: var(--sn-text);
}

@media (max-width: 639px), (max-height: 500px) {
  .sn-backdrop[data-open="true"] {
    display: block;
  }

  .sn-panel {
    left: 0 !important;
    right: 0 !important;
    bottom: var(--sn-kb-offset, 0px);
    width: 100%;
    max-width: 100%;
    max-height: min(var(--sn-vv-height, 82dvh), 92dvh);
    border-radius: 18px 18px 0 0;
    border-left: none;
    border-right: none;
    border-bottom: none;
    padding-bottom: env(safe-area-inset-bottom, 0px);
  }

  .sn-sheet-handle {
    display: block;
  }

  .sn-input, .sn-textarea {
    font-size: 16px;
  }

  .sn-pin {
    min-width: 32px;
    height: 32px;
    font-size: 13px;
  }

  .sn-icon-btn, .sn-btn {
    min-height: 38px;
  }
}
`;
