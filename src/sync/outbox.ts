// A serial outbox with bounded retry/backoff (DO-888). Sync work is queued and
// drained one task at a time so several large asset uploads never run
// concurrently (which would thrash the browser, the server, and S3). Failures
// retry with capped exponential backoff and give up after `maxRetries`, so a
// persistent failure cannot become an infinite retry storm.

export type OutboxTask = () => Promise<void>;

export interface OutboxEvent {
  type: 'enqueued' | 'started' | 'retrying' | 'succeeded' | 'failed';
  taskId: string;
  attempt?: number;
  delayMs?: number;
  error?: unknown;
}

export interface OutboxOptions {
  /** Retries after the first attempt (default 3 → up to 4 attempts total). */
  maxRetries?: number;
  /** First backoff delay in ms (default 1000). */
  baseDelayMs?: number;
  /** Cap on backoff delay in ms (default 30000). */
  maxDelayMs?: number;
  /** Sleep injection so tests run without real timers. */
  sleep?: (ms: number) => Promise<void>;
  onEvent?: (e: OutboxEvent) => void;
}

export interface DrainResult {
  succeeded: string[];
  failed: string[];
}

interface QueuedTask {
  id: string;
  run: OutboxTask;
}

export class Outbox {
  private queue: QueuedTask[] = [];
  private draining = false;

  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly onEvent?: (e: OutboxEvent) => void;

  constructor(opts: OutboxOptions = {}) {
    this.maxRetries = opts.maxRetries ?? 3;
    this.baseDelayMs = opts.baseDelayMs ?? 1000;
    this.maxDelayMs = opts.maxDelayMs ?? 30000;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.onEvent = opts.onEvent;
  }

  get size(): number {
    return this.queue.length;
  }

  /** Queue a task. Tasks run when {@link drain} is next called. */
  enqueue(id: string, run: OutboxTask): void {
    this.queue.push({ id, run });
    this.onEvent?.({ type: 'enqueued', taskId: id });
  }

  /** Process every queued task serially, with bounded retry. */
  async drain(): Promise<DrainResult> {
    if (this.draining) {
      // A concurrent drain would double-run tasks; callers should await one.
      throw new Error('outbox is already draining');
    }
    this.draining = true;
    const succeeded: string[] = [];
    const failed: string[] = [];
    try {
      let next: QueuedTask | undefined;
      while ((next = this.queue.shift())) {
        const ok = await this.runWithRetry(next);
        (ok ? succeeded : failed).push(next.id);
      }
    } finally {
      this.draining = false;
    }
    return { succeeded, failed };
  }

  private async runWithRetry(task: QueuedTask): Promise<boolean> {
    for (let attempt = 1; attempt <= this.maxRetries + 1; attempt++) {
      this.onEvent?.({ type: 'started', taskId: task.id, attempt });
      try {
        await task.run();
        this.onEvent?.({ type: 'succeeded', taskId: task.id, attempt });
        return true;
      } catch (e) {
        if (attempt > this.maxRetries) {
          this.onEvent?.({ type: 'failed', taskId: task.id, attempt, error: e });
          return false;
        }
        const delayMs = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** (attempt - 1));
        this.onEvent?.({ type: 'retrying', taskId: task.id, attempt, delayMs, error: e });
        await this.sleep(delayMs);
      }
    }
    return false;
  }
}
