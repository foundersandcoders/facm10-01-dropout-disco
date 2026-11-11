/**
 * Per-key (per-chat) debounce timer.
 *
 * `push(key)` (re)arms the timer for that key. It fires after `debounceMs` of quiet,
 * but never later than `maxMs` after the first push since the last fire.
 */
export interface DebouncerOptions {
  debounceMs: number;
  maxMs: number;
  onFire: (key: string) => void;
}

interface Pending {
  firstAt: number;
  timer: ReturnType<typeof setTimeout>;
}

export class Debouncer {
  private pending = new Map<string, Pending>();

  constructor(private opts: DebouncerOptions) {}

  push(key: string): void {
    const now = Date.now();
    const existing = this.pending.get(key);
    if (existing) clearTimeout(existing.timer);
    const firstAt = existing?.firstAt ?? now;
    const untilCap = firstAt + this.opts.maxMs - now;
    const delay = Math.max(0, Math.min(this.opts.debounceMs, untilCap));
    const timer = setTimeout(() => this.fire(key), delay);
    this.pending.set(key, { firstAt, timer });
  }

  /** Fires the given key now if it is pending; with no key, fires every pending key. */
  flush(key?: string): void {
    const keys = key === undefined ? [...this.pending.keys()] : [key];
    for (const k of keys) if (this.pending.has(k)) this.fire(k);
  }

  /** Drops a pending key without firing. Returns whether it was pending. */
  cancel(key: string): boolean {
    const entry = this.pending.get(key);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.pending.delete(key);
    return true;
  }

  has(key: string): boolean {
    return this.pending.has(key);
  }

  keys(): string[] {
    return [...this.pending.keys()];
  }

  /** Drops everything without firing. */
  stop(): void {
    for (const entry of this.pending.values()) clearTimeout(entry.timer);
    this.pending.clear();
  }

  private fire(key: string): void {
    const entry = this.pending.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(key);
    this.opts.onFire(key);
  }
}
