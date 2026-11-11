import type { Bus, FactoryEvent } from './types.js';

type Handler = (e: FactoryEvent) => void | Promise<void>;

/**
 * Tiny typed event bus. Handlers run synchronously in subscription order; async
 * handlers are tracked so `settled()` can wait for them. A throwing handler never
 * breaks the emitter or the other handlers.
 */
export class FactoryBus implements Bus {
  private handlers = new Map<FactoryEvent['type'], Handler[]>();
  private pending = new Set<Promise<void>>();

  constructor(private onError: (err: unknown, e: FactoryEvent) => void = defaultOnError) {}

  on<T extends FactoryEvent['type']>(
    type: T,
    handler: (e: Extract<FactoryEvent, { type: T }>) => void | Promise<void>,
  ): void {
    const list = this.handlers.get(type) ?? [];
    list.push(handler as Handler);
    this.handlers.set(type, list);
  }

  emit(e: FactoryEvent): void {
    for (const handler of [...(this.handlers.get(e.type) ?? [])]) {
      try {
        const result = handler(e);
        if (result instanceof Promise) {
          const tracked: Promise<void> = result
            .catch((err) => this.onError(err, e))
            .finally(() => this.pending.delete(tracked));
          this.pending.add(tracked);
        }
      } catch (err) {
        this.onError(err, e);
      }
    }
  }

  /** Resolves once every async handler started so far (and any they triggered) has finished. */
  async settled(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.all([...this.pending]);
    }
  }
}

function defaultOnError(err: unknown, e: FactoryEvent): void {
  console.error(`[bus] handler for "${e.type}" failed:`, err);
}

export function createBus(onError?: (err: unknown, e: FactoryEvent) => void): FactoryBus {
  return new FactoryBus(onError);
}
