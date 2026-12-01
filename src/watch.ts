// Disk change hints: fs.watch (one recursive handle on the tree root), plus a rescan every 2 s while fs.watch is not
// running and every 30 s as a safety net while it is.
// A hint only says "look again"; the scan is the truth, so no event type is ever interpreted.
import fs from "node:fs";

export class TreeWatcher {
  private watcher: fs.FSWatcher | null = null;
  private poll: NodeJS.Timeout | null = null;
  private timer: NodeJS.Timeout | null = null;
  private firstHint = 0;
  private dir: string;
  private onChange: () => void;
  private quietMs: number;
  private maxWaitMs: number;
  private pollMs: number;
  private safetyMs: number;
  private native: boolean;
  private lastPoll = Date.now();

  constructor(dir: string, onChange: () => void, options: { quietMs?: number; maxWaitMs?: number; pollMs?: number; safetyMs?: number; native?: boolean } = {}) {
    this.dir = dir;
    this.onChange = onChange;
    this.quietMs = options.quietMs ?? 100;
    this.maxWaitMs = options.maxWaitMs ?? 1000;
    this.pollMs = options.pollMs ?? 2000;
    this.safetyMs = options.safetyMs ?? 30000;
    this.native = options.native ?? true;
  }

  start(): void {
    this.stop();
    this.attach();
    this.poll = setInterval(() => {
      if (!this.watcher) this.attach();
      // Polling is the fallback, not the mechanism: with fs.watch running, rescan only as a rare safety net
      const every = this.watcher ? this.safetyMs : this.pollMs;
      if (Date.now() - this.lastPoll < every) return;
      this.lastPoll = Date.now();
      this.hint();
    }, this.pollMs);
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = null;
    if (this.poll) clearInterval(this.poll);
    if (this.timer) clearTimeout(this.timer);
    this.poll = this.timer = null;
  }

  /** Coalesces hints: fires `quietMs` after the last one, and at most `maxWaitMs` after the first. */
  hint(): void {
    const now = Date.now();
    if (!this.timer) this.firstHint = now;
    else clearTimeout(this.timer);
    const wait = Math.max(0, Math.min(this.quietMs, this.firstHint + this.maxWaitMs - now));
    this.timer = setTimeout(() => {
      this.timer = null;
      this.onChange();
    }, wait);
  }

  private attach(): void {
    if (!this.native) return;
    try {
      this.watcher = fs.watch(this.dir, { recursive: true }, () => this.hint());
      this.watcher.on("error", () => {
        this.watcher?.close();
        this.watcher = null; // the poll keeps going and re-attaches
      });
    } catch {
      this.watcher = null;
    }
  }
}
