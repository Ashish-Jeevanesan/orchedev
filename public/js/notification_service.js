// public/js/notification_service.js
// Web Notification API fallback for human approvals when OrcheDev runs in a
// standard web browser (npm start / desktop === false). In the desktop shell,
// notifications are handled natively by Tauri via server/os_notifier.js.

const STORAGE_KEY = 'orchedev.notifyApprovals';

export class NotificationService {
  constructor({ desktop = false, storage = (typeof localStorage !== 'undefined' ? localStorage : null), onOpenApproval = null, onFocusTerminal = null } = {}) {
    this.desktop = !!desktop;
    this.storage = storage;
    this.onOpenApproval = onOpenApproval;
    this.onFocusTerminal = onFocusTerminal;
    this._firstClickBound = false;
  }

  isEnabled() {
    if (!this.storage) return true;
    const v = this.storage.getItem(STORAGE_KEY);
    return v === null ? true : v === 'true';
  }

  setEnabled(enabled) {
    if (!this.storage) return;
    this.storage.setItem(STORAGE_KEY, enabled ? 'true' : 'false');
    if (enabled && this.hasApi() && Notification.permission === 'default') {
      this.requestPermission();
    }
  }

  hasApi() {
    return typeof window !== 'undefined' && 'Notification' in window;
  }

  bindFirstClickPermission() {
    if (this.desktop || this._firstClickBound || !this.hasApi()) return;
    if (!this.isEnabled() || Notification.permission !== 'default') return;

    this._firstClickBound = true;
    const handler = () => {
      window.removeEventListener('click', handler, true);
      if (this.isEnabled() && Notification.permission === 'default') {
        this.requestPermission();
      }
    };
    window.addEventListener('click', handler, true);
  }

  async requestPermission() {
    if (!this.hasApi()) return 'denied';
    try {
      return await Notification.requestPermission();
    } catch (e) {
      return 'denied';
    }
  }

  notifyApprovalRequest({ correlationId, task, toAgentName }) {
    if (this.desktop || !this.isEnabled() || !this.hasApi()) return;
    if (Notification.permission !== 'granted') return;

    // Notify only when user is tabbed away or window is not focused
    if (typeof document !== 'undefined' && !document.hidden && document.hasFocus()) {
      return;
    }

    const firstLine = String(task?.instructions || '').trim().split(/\r?\n/)[0] || 'Approval required';
    const title = `Approval needed: task for ${toAgentName || task?.toAgent || 'agent'}`;

    try {
      const notif = new Notification(title, {
        body: firstLine.slice(0, 240),
        tag: correlationId || undefined,
        icon: '/img/favicon-32.png'
      });

      notif.onclick = () => {
        try {
          window.focus();
        } catch (e) {}
        if (typeof this.onOpenApproval === 'function') {
          this.onOpenApproval(task);
        }
        notif.close();
      };
    } catch (e) {}
  }

  notifyEscalatedPrompt({ terminalId, terminalName, command, reason }) {
    if (this.desktop || !this.isEnabled() || !this.hasApi()) return;
    if (Notification.permission !== 'granted') return;

    // Notify only when user is tabbed away or window is not focused
    if (typeof document !== 'undefined' && !document.hidden && document.hasFocus()) {
      return;
    }

    const desc = command || reason || 'Permission prompt needs review';
    const title = `${terminalName || terminalId || 'Terminal'} is waiting for approval`;

    try {
      const notif = new Notification(title, {
        body: desc.slice(0, 240),
        tag: `gemini-approval:${terminalId}:${command || reason || ''}`,
        icon: '/img/favicon-32.png'
      });

      notif.onclick = () => {
        try {
          window.focus();
        } catch (e) {}
        if (typeof this.onFocusTerminal === 'function') {
          this.onFocusTerminal(terminalId);
        }
        notif.close();
      };
    } catch (e) {}
  }
}
