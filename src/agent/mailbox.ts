/**
 * clamux messaging, receiving side.
 *
 * Each Claude session with the clamux plugin runs a small background hook
 * (async + asyncRewake) that long-polls GET /mailbox/wait on this agent. When a
 * message arrives the hook prints it and exits with code 2, which per the Claude Code
 * hooks contract wakes the session (even an idle one) with the text as a reminder.
 * The hook is re-armed at the end of every turn (Stop).
 */
import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';

export interface MailItem {
  messageId: string;
  text: string;
  at: number;
}

interface Waiter {
  id: string;
  res: ServerResponse;
  since: number;
  timer: NodeJS.Timeout;
}

const POLL_MS = 9 * 60_000;
const QUEUE_MAX = 50;

export class Mailbox extends EventEmitter {
  private readonly waiters = new Map<string, Waiter>();
  private readonly queues = new Map<string, MailItem[]>();

  hasWaiter(sessionId: string): boolean {
    return this.waiters.has(sessionId);
  }

  queued(sessionId: string): number {
    return this.queues.get(sessionId)?.length ?? 0;
  }

  /** How long the session's hook has been waiting (0 when none waits). */
  waitingFor(sessionId: string): number {
    const w = this.waiters.get(sessionId);
    return w ? Date.now() - w.since : 0;
  }

  /** Long-poll from a session's mailbox hook. */
  wait(sessionId: string, waiterId: string, res: ServerResponse): void {
    const prev = this.waiters.get(sessionId);
    if (prev && prev.id !== waiterId) this.finish(sessionId, prev, 410, { superseded: true });
    const queue = this.queues.get(sessionId);
    if (queue?.length) {
      this.queues.delete(sessionId);
      this.remember(queue.map((q) => q.messageId));
      send(res, 200, { messages: queue });
      this.emit('delivered', sessionId, queue.map((q) => q.messageId));
      this.emit('state', sessionId);
      return;
    }
    const timer = setTimeout(() => {
      const w = this.waiters.get(sessionId);
      if (w && w.id === waiterId) this.finish(sessionId, w, 204);
    }, POLL_MS);
    const waiter: Waiter = { id: waiterId, res, since: Date.now(), timer };
    this.waiters.set(sessionId, waiter);
    res.on('close', () => {
      const w = this.waiters.get(sessionId);
      if (w === waiter) {
        clearTimeout(w.timer);
        this.waiters.delete(sessionId);
        this.emit('state', sessionId);
      }
    });
    if (!prev) this.emit('state', sessionId);
  }

  /** Hand a message to the session's hook, or queue it until the hook polls again. */
  private readonly recent = new Set<string>();

  private remember(ids: string[]): void {
    for (const id of ids) this.recent.add(id);
    while (this.recent.size > 2000) this.recent.delete(this.recent.values().next().value!);
  }

  deliver(sessionId: string, item: MailItem): 'delivered' | 'queued' {
    // the hub re-sends messages it has no delivery receipt for: never hand one over twice
    if (this.recent.has(item.messageId)) {
      this.emit('delivered', sessionId, [item.messageId]);
      return 'delivered';
    }
    const q = this.queues.get(sessionId) ?? [];
    if (q.some((m) => m.messageId === item.messageId)) return 'queued';
    const w = this.waiters.get(sessionId);
    if (w) {
      this.remember([item.messageId]);
      this.finish(sessionId, w, 200, { messages: [item] });
      this.emit('delivered', sessionId, [item.messageId]);
      return 'delivered';
    }
    q.push(item);
    if (q.length > QUEUE_MAX) q.splice(0, q.length - QUEUE_MAX);
    this.queues.set(sessionId, q);
    return 'queued';
  }

  /** Take a message back before the session's hook picked it up. */
  cancel(sessionId: string, messageId: string): 'removed' | 'delivered' | 'absent' {
    if (this.recent.has(messageId)) return 'delivered';
    const q = this.queues.get(sessionId);
    const i = q ? q.findIndex((m) => m.messageId === messageId) : -1;
    if (!q || i < 0) return 'absent';
    q.splice(i, 1);
    if (!q.length) this.queues.delete(sessionId);
    this.emit('state', sessionId);
    return 'removed';
  }

  /** Session is gone: release its hook and drop what was waiting for it (the hub still has it). */
  close(sessionId: string): void {
    const w = this.waiters.get(sessionId);
    if (w) this.finish(sessionId, w, 410, { ended: true });
    this.queues.delete(sessionId);
  }

  private finish(sessionId: string, w: Waiter, status: number, body?: unknown): void {
    clearTimeout(w.timer);
    if (this.waiters.get(sessionId) === w) this.waiters.delete(sessionId);
    send(w.res, status, body);
    this.emit('state', sessionId);
  }
}

function send(res: ServerResponse, status: number, body?: unknown): void {
  if (res.writableEnded) return;
  try {
    if (body === undefined) {
      res.writeHead(status).end();
    } else {
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    }
  } catch {
    /* socket gone */
  }
}
