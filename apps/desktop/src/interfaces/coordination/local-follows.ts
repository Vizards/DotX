import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { BridgeError, errorValue } from '@dotx/shared/errors';
import { canonical, type NativeEvent } from '@dotx/shared/wire/commands';
import type { EventBuffer } from '../../events/buffer.ts';
import type { NativeClient } from '../app-tools/transport.ts';
import { targetKey, type FollowTarget } from './follows.ts';
import { asyncNotification, asyncNotificationKey, type AsyncNotification } from './interactions.ts';
import { readLocal, rpc, type Server } from './local-thread.ts';

type Snapshot = Awaited<ReturnType<typeof readLocal>>;
type Stream = {
  target: FollowTarget;
  previous?: Snapshot;
  heads: Map<string, string>;
  seen: Map<string, Set<string>>;
  pending?: Promise<Snapshot>;
  timer?: NodeJS.Timeout;
  explicit: boolean;
};
const itemPage = z.object({
  data: z.array(
    z.object({
      turnId: z.string(),
      item: z.object({
        id: z.string(),
        type: z.string(),
        delivery: z.string().nullish(),
        questions: z.array(z.unknown()).nullish(),
        text: z.string().nullish(),
      }),
    }),
  ),
  nextCursor: z.string().nullable(),
});
export type LocalOptions = {
  native: NativeClient;
  server: () => Server;
  events: EventBuffer;
  connectionId: string;
  onState?: (target: FollowTarget) => void;
};

// Observe only requested local chats. Never infer an Ask from its rendered text.
// A native follow ends on a gap, runtime loss or explicit unfollow.
export class LocalFollows {
  runtimeId = randomUUID();
  readonly streams = new Map<string, Stream>();
  readonly options: LocalOptions;
  constructor(options: LocalOptions) {
    this.options = options;
    options.events.registerRuntime(this.runtimeId);
  }
  remove(target: FollowTarget) {
    const key = targetKey(target),
      s = this.streams.get(key);
    if (s?.timer) clearTimeout(s.timer);
    this.streams.delete(key);
  }
  reset(renew: boolean) {
    for (const s of this.streams.values()) {
      this.remove(s.target);
      this.emit('lifecycle', 'subscription/unavailable', {
        ...s.target,
        diagnostic: { code: 'RUNTIME_CHANGED' },
      });
      this.options.onState?.(s.target);
    }
    this.options.events.expireRuntime(this.runtimeId);
    if (renew) {
      this.runtimeId = randomUUID();
      this.options.events.registerRuntime(this.runtimeId);
    }
  }
  private emit(
    kind: NativeEvent['kind'],
    method: string,
    params: Record<string, unknown>,
    extra: Partial<NativeEvent> = {},
  ) {
    this.options.events.addEvent({
      connection_id: this.options.connectionId,
      interface: 'client_coordination',
      runtime_id: this.runtimeId,
      kind,
      native: { method, params },
      ...extra,
    });
  }
  summary(target: FollowTarget, read: Snapshot) {
    return {
      ...target,
      mode: 'local_fallback',
      threadRuntimeStatus: read.status,
      turns: read.turns.map((t) => ({ turnId: t.id, status: t.status, error: t.error })),
      interactions: [],
    };
  }
  current(target: FollowTarget) {
    const read = this.streams.get(targetKey(target))?.previous;
    return read && this.summary(target, read);
  }
  async read(target: FollowTarget, explicit: boolean) {
    if (target.hostId !== 'local') throw new BridgeError('USE_EXECUTION_COMPUTER');
    const key = targetKey(target);
    if (!this.streams.has(key) && this.streams.size >= 64)
      throw new BridgeError(
        'LOCAL_FOLLOW_LIMIT',
        'Unfollow unused chats before adding another local follow',
      );
    const s = this.streams.get(key) ?? { target, heads: new Map(), seen: new Map(), explicit };
    s.explicit ||= explicit;
    this.streams.set(key, s);
    return this.summary(target, await this.refresh(s));
  }
  private refresh(s: Stream): Promise<Snapshot> {
    if (s.pending) return s.pending;
    clearTimeout(s.timer);
    const key = targetKey(s.target),
      live = () => this.streams.get(key) === s;
    s.pending = this.observe(s, live)
      .then((read) => {
        if (!live()) throw new BridgeError('FOLLOW_ENDED');
        const previous = s.previous;
        s.previous = read;
        const changes = read.turns.filter(
          (t) =>
            (previous && previous.turns.find((p) => p.id === t.id)?.status !== t.status) ||
            (t.status === 'inProgress' && canonical(previous?.status) !== canonical(read.status)),
        );
        if (changes.length || canonical(previous?.status) !== canonical(read.status)) {
          this.emit('notification', 'thread-stream-state-changed', {
            ...s.target,
            threadRuntimeStatus: read.status,
            turns: changes.map((t) => ({ turnId: t.id, status: t.status, error: t.error })),
          });
          this.options.onState?.(s.target);
        }
        if (s.explicit || read.status.type === 'active') {
          s.timer = setTimeout(
            () => {
              void this.refresh(s).catch(() => {});
            },
            read.status.type === 'active' ? 1800 : 5000,
          );
          s.timer.unref();
        } else this.remove(s.target);
        return read;
      })
      .catch((error) => {
        if (live()) {
          this.remove(s.target);
          this.emit('lifecycle', 'subscription/unavailable', {
            ...s.target,
            diagnostic: errorValue(error),
          });
          this.options.onState?.(s.target);
        }
        throw error;
      })
      .finally(() => {
        s.pending = undefined;
      });
    return s.pending;
  }
  private async observe(s: Stream, live: () => boolean) {
    const read = await readLocal(this.options.native, s.target, 8);
    const prev = s.previous;
    if (prev?.turns.length && read.hasMore && !read.turns.some((t) => t.id === prev.turns[0].id))
      throw new BridgeError('FOLLOW_TURN_GAP');
    for (const turn of [...read.turns].reverse()) {
      const old = prev?.turns.find((t) => t.id === turn.id);
      // A first snapshot includes async notices on the running turn only. On subsequent
      // reads, scan even a new turn that both started and ended between observations.
      if (turn.status !== 'inProgress' && !(prev && (!old || old.status === 'inProgress')))
        continue;
      const seen = s.seen.get(turn.id) ?? new Set<string>();
      s.seen.set(turn.id, seen);
      const head = s.heads.get(turn.id);
      let cursor: string | null = null,
        newest: string | undefined;
      const notices: AsyncNotification[] = [];
      for (let pages = 0; ; pages++) {
        if (!live()) throw new BridgeError('FOLLOW_ENDED');
        if (pages === 32) throw new BridgeError('FOLLOW_ITEM_GAP');
        const page = itemPage.parse(
          await rpc(this.options.server(), 'thread/items/list', {
            threadId: s.target.conversationId,
            turnId: turn.id,
            sortDirection: 'desc',
            limit: 64,
            deferOutput: { commandExecution: true, mcpToolCall: true },
            cursor,
          }),
        );
        if (page.data.some((row) => row.turnId !== turn.id))
          throw new BridgeError('TURN_ID_CONFLICT');
        newest ??= page.data[0]?.item.id;
        let matched = false;
        for (const { item } of page.data) {
          const notice = asyncNotification(item);
          if (notice && !seen.has(canonical([notice.method, notice.id]))) notices.push(notice);
          if (item.id === head) {
            matched = true;
            break;
          }
        }
        if (matched || !page.nextCursor) break;
        cursor = page.nextCursor;
      }
      if (!live()) throw new BridgeError('FOLLOW_ENDED');
      if (newest) s.heads.set(turn.id, newest);
      for (const notice of notices.reverse()) {
        const localKey = canonical([notice.method, notice.id]);
        if (seen.has(localKey)) continue;
        seen.add(localKey);
        const key = asyncNotificationKey(s.target, turn.id, notice.method, notice.id);
        if (
          this.options.events.rows.some(
            (e) => e.runtime_id === this.runtimeId && e.interaction_key === key,
          )
        )
          continue;
        const params = { ...s.target, turnId: turn.id, ...notice.params };
        this.emit('notification', notice.method, params, {
          native: { method: notice.method, id: notice.id, params },
          interaction_key: key,
        });
      }
      if (turn.status !== 'inProgress') {
        s.heads.delete(turn.id);
        s.seen.delete(turn.id);
      }
    }
    return read;
  }
}
