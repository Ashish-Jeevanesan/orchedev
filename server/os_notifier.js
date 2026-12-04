// server/os_notifier.js
// Relay for desktop OS notifications via the parent Tauri shell's stdout channel.
// When running in the Tauri desktop app (ORCHEDEV_DESKTOP=1), notifications for
// human approvals are written to stdout with an ORCHEDEV_NOTIFY prefix so the
// native Rust shell can display system toast/banner notifications and draw attention
// to the window without requiring remote IPC access from the webview.

const DEDUPE_WINDOW_MS = 60 * 1000;
const MAX_TITLE_LEN = 80;
const MAX_BODY_LEN = 240;

function cleanText(str, maxLen) {
  if (!str) return '';
  // Strip control characters (including newlines and carriage returns) and collapse multiple spaces
  const cleaned = String(str)
    .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, maxLen);
}

export class OsNotifier {
  constructor({ desktop = false, write = (s) => process.stdout.write(s), now = () => Date.now() } = {}) {
    this.desktop = !!desktop;
    this.write = write;
    this.now = now;
    this._recentTags = new Map(); // tag -> timestamp
  }

  notify({ tag, title, body } = {}) {
    if (!this.desktop) return false;
    const now = this.now();

    // Clean up expired deduplication tags
    for (const [t, ts] of this._recentTags.entries()) {
      if (now - ts > DEDUPE_WINDOW_MS) {
        this._recentTags.delete(t);
      }
    }

    const cleanTag = tag ? String(tag).trim() : null;
    if (cleanTag) {
      const last = this._recentTags.get(cleanTag);
      if (last && now - last < DEDUPE_WINDOW_MS) {
        return false;
      }
      this._recentTags.set(cleanTag, now);
    }

    const safeTitle = cleanText(title, MAX_TITLE_LEN);
    const safeBody = cleanText(body, MAX_BODY_LEN);
    if (!safeTitle && !safeBody) return false;

    const payload = JSON.stringify({
      tag: cleanTag || undefined,
      title: safeTitle,
      body: safeBody
    });

    try {
      this.write(`ORCHEDEV_NOTIFY ${payload}\n`);
      return true;
    } catch (e) {
      return false;
    }
  }
}
