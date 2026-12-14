import { z } from 'zod';
import { BridgeError, errorValue } from '@dotx/shared/errors';
import type { NativeClient } from '../app-tools/transport.ts';
import type { FollowTarget } from './follows.ts';
import type { LocalCapabilities } from './local-thread.ts';
import { readLocal, rpc, type Server } from './local-thread.ts';

type SettingsCapabilities = Pick<
  LocalCapabilities,
  'permissions' | 'approvalsReviewer' | 'serviceTier' | 'collaborationMode'
>;
export type FallbackCollaborationMode = {
  mode: 'plan' | 'default';
  settings: {
    model: string;
    reasoning_effort?: string | null;
    developer_instructions?: string | null;
  };
};
export type FallbackSettings = {
  permissions?: ':workspace' | ':danger-full-access';
  approvalPolicy?: 'on-request' | 'never';
  approvalsReviewer?: 'user' | 'auto_review';
  serviceTier?: 'priority' | null;
  collaborationMode?: FallbackCollaborationMode;
};

const fallbackCollaborationMode = z.strictObject({
  mode: z.enum(['plan', 'default']),
  settings: z.strictObject({
    model: z.string().min(1),
    reasoning_effort: z.string().min(1).nullable().optional(),
    developer_instructions: z.string().nullable().optional(),
  }),
});

const fallbackThreadSettings = z
  .strictObject({
    permissions: z.enum([':workspace', ':danger-full-access']).optional(),
    approvalPolicy: z.enum(['on-request', 'never']).optional(),
    approvalsReviewer: z.enum(['user', 'auto_review']).optional(),
    serviceTier: z.enum(['priority']).nullable().optional(),
    collaborationMode: fallbackCollaborationMode.optional(),
  })
  .refine(
    (v) =>
      v.permissions !== undefined ||
      v.approvalPolicy !== undefined ||
      v.approvalsReviewer !== undefined ||
      v.serviceTier !== undefined ||
      v.collaborationMode !== undefined,
    { message: 'At least one supported setting is required.' },
  )
  .refine(
    (v) =>
      (v.permissions === undefined && v.approvalPolicy === undefined) ||
      (v.permissions === ':workspace' && v.approvalPolicy === 'on-request') ||
      (v.permissions === ':danger-full-access' && v.approvalPolicy === 'never'),
    {
      message:
        'permissions and approvalPolicy must be paired as (:workspace, on-request) or (:danger-full-access, never).',
    },
  );

export function fallbackSettingsJsonSchema(caps: SettingsCapabilities) {
  const properties: Record<string, unknown> = {};
  if (caps.permissions) {
    properties.permissions = {
      type: 'string',
      enum: [':workspace', ':danger-full-access'],
    };
    properties.approvalPolicy = {
      type: 'string',
      enum: ['on-request', 'never'],
    };
  }
  if (caps.approvalsReviewer) {
    properties.approvalsReviewer = {
      type: 'string',
      enum: ['user', 'auto_review'],
    };
  }
  if (caps.serviceTier) {
    properties.serviceTier = {
      anyOf: [{ type: 'string', enum: ['priority'] }, { type: 'null' }],
    };
  }
  if (caps.collaborationMode) {
    properties.collaborationMode = {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['plan', 'default'] },
        settings: {
          type: 'object',
          properties: {
            model: { type: 'string', minLength: 1 },
            reasoning_effort: { anyOf: [{ type: 'string', minLength: 1 }, { type: 'null' }] },
            developer_instructions: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          },
          required: ['model'],
          additionalProperties: false,
        },
      },
      required: ['mode', 'settings'],
      additionalProperties: false,
    };
  }
  return {
    type: 'object',
    properties,
    additionalProperties: false,
  };
}

const settingsRequest = z.strictObject({
  conversationId: z.string().min(1),
  hostId: z.literal('local').default('local'),
  threadSettings: fallbackThreadSettings,
});
const threadState = z.object({ id: z.string(), status: z.object({ type: z.string() }) });
const appliedSettings = z.object({
  activePermissionProfile: z.object({ id: z.string() }).nullable().optional(),
  approvalPolicy: z.unknown().optional(),
  approvalsReviewer: z.unknown().optional(),
  serviceTier: z.string().nullable().optional(),
  collaborationMode: z
    .object({
      mode: z.string(),
      settings: z
        .object({
          model: z.string(),
          reasoning_effort: z.string().nullable().optional(),
          developer_instructions: z.string().nullable().optional(),
        })
        .passthrough(),
    })
    .passthrough()
    .nullable()
    .optional(),
});
const descendantPage = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      parentThreadId: z.string().nullable().optional(),
    }),
  ),
  nextCursor: z.string().nullable(),
});
type Descendant = { id: string; parentThreadId: string | null };

// Only a caller-selected idle chat participates. No model turn is dispatched.
// An acknowledged archive/unarchive releases an idle writer on current Codex.
// Archiving/unarchiving a parent cascades through spawned descendants; snapshot
// and restore both the parent and every descendant's archive state, including on
// an ambiguous native archive reply.
export class LocalPermissions {
  readonly busy = new Set<string>();
  private queue: Promise<void> = Promise.resolve();
  async update(
    native: NativeClient,
    server: Server,
    params: unknown,
    caps: SettingsCapabilities = {
      permissions: true,
      approvalsReviewer: true,
      serviceTier: true,
      collaborationMode: true,
    },
  ) {
    const parsed = settingsRequest.safeParse(params);
    if (!parsed.success)
      throw new BridgeError('UNSUPPORTED_FALLBACK_SETTINGS', undefined, { cause: parsed.error });
    const target = parsed.data;
    const settings = target.threadSettings;
    if (
      ((settings.permissions !== undefined || settings.approvalPolicy !== undefined) &&
        !caps.permissions) ||
      (settings.approvalsReviewer !== undefined && !caps.approvalsReviewer) ||
      (settings.serviceTier !== undefined && !caps.serviceTier) ||
      (settings.collaborationMode !== undefined && !caps.collaborationMode)
    )
      throw new BridgeError('UNSUPPORTED_FALLBACK_SETTINGS');
    const id = target.conversationId;
    if (this.busy.has(id)) throw new BridgeError('SETTINGS_CHANGE_IN_PROGRESS');
    this.busy.add(id);
    // Archive/unarchive handoffs affect entire spawn subtrees, so serialize
    // fallback settings changes across targets before snapshotting descendants.
    const previous = this.queue;
    let releaseQueue!: () => void;
    this.queue = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    try {
      await previous;
      return await this.change(native, server, target, settings);
    } finally {
      releaseQueue();
      this.busy.delete(id);
    }
  }

  private async change(
    native: NativeClient,
    server: Server,
    target: FollowTarget,
    selection: FallbackSettings,
  ) {
    const threadId = target.conversationId;
    const desktopIdle = async (id = threadId) => {
      const read = await readLocal(native, { hostId: target.hostId, conversationId: id });
      if (
        !['idle', 'notLoaded'].includes(read.status.type) ||
        read.turns.some((t) => !['completed', 'failed', 'interrupted'].includes(t.status))
      )
        throw new BridgeError('TARGET_BUSY', undefined, {
          cause: { threadId: id, status: read.status },
        });
      return read.status.type;
    };
    const listed = async (archived: boolean, id = threadId) => {
      const result = z
        .object({ data: z.array(z.object({ id: z.string() })) })
        .parse(await rpc(server, 'thread/list', { includedThreadIds: [id], archived, limit: 1 }));
      return result.data.length === 1 && result.data[0].id === id;
    };
    const desktopArchive = async (archived: boolean, id = threadId) => {
      const ack = z.object({ threadId: z.literal(id), archived: z.literal(archived) });
      ack.parse(
        await native.call('set_thread_archived', { hostId: 'local', threadId: id, archived }),
      );
    };

    if (!(await listed(false))) throw new BridgeError('THREAD_NOT_CONFIRMED_UNARCHIVED');
    await desktopIdle();
    const unarchivedBefore = await listDescendants(server, threadId, false);
    const archivedBefore = await listDescendants(server, threadId, true);
    const desiredArchived = new Map<string, boolean>();
    for (const id of unarchivedBefore.keys()) desiredArchived.set(id, false);
    for (const id of archivedBefore.keys()) {
      if (desiredArchived.has(id))
        throw new BridgeError('DESCENDANT_ARCHIVE_STATE_CHANGED', undefined, {
          cause: { threadId: id },
        });
      desiredArchived.set(id, true);
    }
    const orderedDescendants = orderTopDown(threadId, [
      ...unarchivedBefore.values(),
      ...archivedBefore.values(),
    ]);
    const unarchivedDescendantIds = [...unarchivedBefore.keys()];
    const checkDescendantsIdle = () =>
      mapConcurrent(unarchivedDescendantIds, 8, async (id) => ({
        id,
        status: await desktopIdle(id),
      }));
    const desktopOwnedDescendants = (await checkDescendantsIdle())
      .filter((item) => item.status === 'idle')
      .map((item) => item.id);

    const restoreDescendants = async () => {
      if (orderedDescendants.length === 0) return;
      let currentUnarchived = await listDescendants(server, threadId, false);
      let currentArchived = await listDescendants(server, threadId, true);
      const needsFix = (id: string) =>
        desiredArchived.get(id)!
          ? !currentArchived.has(id) || currentUnarchived.has(id)
          : !currentUnarchived.has(id) || currentArchived.has(id);
      // Process top-down (parent before descendants) so each archive/unarchive
      // cascade only affects deeper descendants that are visited afterwards.
      for (const id of orderedDescendants) {
        if (!needsFix(id)) continue;
        await desktopArchive(desiredArchived.get(id)!, id);
        currentUnarchived = await listDescendants(server, threadId, false);
        currentArchived = await listDescendants(server, threadId, true);
      }
      const mismatched: Array<{ threadId: string; expectedArchived: boolean }> = [];
      for (const id of orderedDescendants) {
        if (needsFix(id))
          mismatched.push({ threadId: id, expectedArchived: desiredArchived.get(id)! });
      }
      if (mismatched.length > 0)
        throw new BridgeError('DESCENDANT_ARCHIVE_STATE_MISMATCH', undefined, {
          cause: { mismatched },
        });
    };
    const restoreParentAndSubtree = async () => {
      if (await listed(true)) await desktopArchive(false);
      if (!(await listed(false))) throw new BridgeError('THREAD_NOT_CONFIRMED_UNARCHIVED');
      await restoreDescendants();
    };

    let touchedArchive = false;
    const release = async (archive: () => Promise<unknown>) => {
      touchedArchive = true;
      try {
        await archive();
      } catch (error) {
        // Restore only a confirmed side effect of this handoff. Never repeat the archive.
        try {
          await restoreParentAndSubtree();
        } catch (restore) {
          throw new BridgeError('CHECK_THREAD_VISIBILITY', undefined, {
            cause: { archive: errorValue(error), restore: errorValue(restore) },
          });
        }
        throw error;
      }
      try {
        await desktopArchive(false);
      } catch (cause) {
        try {
          await restoreParentAndSubtree();
        } catch (restore) {
          throw new BridgeError('CHECK_THREAD_VISIBILITY', undefined, {
            cause: { unarchive: errorValue(cause), restore: errorValue(restore) },
          });
        }
        throw new BridgeError('CHECK_THREAD_VISIBILITY', undefined, { cause });
      }
    };
    const cleanupAfterTouch = async (cause: unknown): Promise<never> => {
      if (touchedArchive) {
        try {
          await restoreParentAndSubtree();
        } catch (restore) {
          throw new BridgeError('CHECK_THREAD_VISIBILITY', undefined, {
            cause: { error: errorValue(cause), restore: errorValue(restore) },
          });
        }
      }
      throw cause;
    };

    const resume = () => rpc(server, 'thread/resume', { threadId, excludeTurns: true });
    let resumed;
    if (desktopOwnedDescendants.length > 0) {
      // Desktop holds a descendant writer lock that would block DotX's final
      // thread/archive handoff. Release the idle desktop subtree up front.
      await release(() => desktopArchive(true));
      try {
        resumed = await resume();
      } catch (cause) {
        await cleanupAfterTouch(cause);
      }
    } else {
      try {
        resumed = await resume();
      } catch (error) {
        // Only the specific native writer conflict permits the desktop release.
        const e = z.object({ code: z.literal(-32600), message: z.string() }).safeParse(error);
        if (
          !e.success ||
          !e.data.message.includes(threadId) ||
          !e.data.message.includes('already has an active writer')
        )
          throw error;
        if (!(await listed(false))) throw new BridgeError('THREAD_NOT_CONFIRMED_UNARCHIVED');
        if ((await desktopIdle()) !== 'idle') throw new BridgeError('DESKTOP_OWNER_UNCONFIRMED');
        await checkDescendantsIdle();
        await release(() => desktopArchive(true));
        try {
          resumed = await resume();
        } catch (cause) {
          await cleanupAfterTouch(cause);
        }
      }
    }
    try {
      const owned = z.object({ thread: threadState }).parse(resumed).thread;
      if (owned.id !== threadId || owned.status.type !== 'idle')
        throw new BridgeError('IDLE_WRITER_UNCONFIRMED');
    } catch (cause) {
      await cleanupAfterTouch(cause);
    }
    let verified: Record<string, unknown> | undefined;
    let failure: { cause: unknown } | undefined;
    try {
      await rpc(server, 'thread/settings/update', { threadId, ...selection });
      // Read effective settings on this same writer. Never infer success from the
      // empty update result or cache settings for subsequent desktop turns.
      const read = z
        .object({ thread: threadState })
        .merge(appliedSettings)
        .parse(await resume());
      if (read.thread.id !== threadId) throw new BridgeError('TARGET_IDENTITY_MISMATCH');
      const checked: Record<string, unknown> = {};
      if (selection.permissions !== undefined) {
        if (read.activePermissionProfile?.id !== selection.permissions)
          throw new BridgeError('PERMISSIONS_NOT_VERIFIED', undefined, {
            cause: {
              field: 'permissions',
              expected: selection.permissions,
              actual: read.activePermissionProfile?.id ?? null,
            },
          });
        checked.permissions = read.activePermissionProfile.id;
      }
      if (selection.approvalPolicy !== undefined) {
        if (read.approvalPolicy !== selection.approvalPolicy)
          throw new BridgeError('PERMISSIONS_NOT_VERIFIED', undefined, {
            cause: {
              field: 'approvalPolicy',
              expected: selection.approvalPolicy,
              actual: read.approvalPolicy ?? null,
            },
          });
        checked.approvalPolicy = read.approvalPolicy;
      }
      if (selection.approvalsReviewer !== undefined) {
        if (read.approvalsReviewer !== selection.approvalsReviewer)
          throw new BridgeError('SETTINGS_NOT_VERIFIED', undefined, {
            cause: {
              field: 'approvalsReviewer',
              expected: selection.approvalsReviewer,
              actual: read.approvalsReviewer ?? null,
            },
          });
        checked.approvalsReviewer = read.approvalsReviewer;
      }
      if (selection.serviceTier !== undefined) {
        const actualTier = read.serviceTier ?? null;
        const ok =
          selection.serviceTier === null
            ? actualTier === null || actualTier === 'default'
            : actualTier === selection.serviceTier;
        if (!ok)
          throw new BridgeError('SETTINGS_NOT_VERIFIED', undefined, {
            cause: {
              field: 'serviceTier',
              expected: selection.serviceTier,
              actual: actualTier,
            },
          });
        checked.serviceTier = actualTier;
      }
      if (selection.collaborationMode !== undefined) {
        const expected = selection.collaborationMode;
        const actual = read.collaborationMode ?? null;
        const actualEffort = actual?.settings.reasoning_effort ?? null;
        const effortOk =
          expected.settings.reasoning_effort === undefined ||
          actualEffort === expected.settings.reasoning_effort;
        const instructionsOk =
          typeof expected.settings.developer_instructions !== 'string' ||
          actual?.settings.developer_instructions === expected.settings.developer_instructions;
        if (
          !actual ||
          actual.mode !== expected.mode ||
          actual.settings.model !== expected.settings.model ||
          !effortOk ||
          !instructionsOk
        )
          throw new BridgeError('SETTINGS_NOT_VERIFIED', undefined, {
            cause: {
              field: 'collaborationMode',
              expected,
              actual: actual
                ? {
                    mode: actual.mode,
                    settings: {
                      model: actual.settings.model,
                      reasoning_effort: actualEffort,
                      ...(typeof expected.settings.developer_instructions === 'string'
                        ? { developer_instructions_matched: instructionsOk }
                        : {}),
                    },
                  }
                : null,
            },
          });
        checked.collaborationMode = {
          mode: actual.mode,
          settings: {
            model: actual.settings.model,
            reasoning_effort: actualEffort,
            ...(typeof expected.settings.developer_instructions === 'string'
              ? { developer_instructions: actual.settings.developer_instructions ?? null }
              : {}),
          },
        };
      }
      verified = checked;
    } catch (cause) {
      failure = { cause };
    }
    let handoffStarted = false;
    try {
      const read = z
        .object({ thread: threadState })
        .parse(await rpc(server, 'thread/read', { threadId }));
      if (read.thread.id !== threadId || read.thread.status.type !== 'idle')
        throw new BridgeError('IDLE_WRITER_UNCONFIRMED');
      handoffStarted = true;
      await release(() => rpc(server, 'thread/archive', { threadId }));
      await restoreParentAndSubtree();
    } catch (cause) {
      let restore: unknown;
      if (touchedArchive && !handoffStarted) {
        try {
          await restoreParentAndSubtree();
        } catch (restoreError) {
          restore = errorValue(restoreError);
        }
      }
      throw new BridgeError('DESKTOP_HANDOFF_UNCONFIRMED', undefined, {
        cause: {
          handoff: errorValue(cause),
          ...(restore !== undefined ? { restore } : {}),
          settings: errorValue(failure?.cause),
          verified,
        },
      });
    }
    if (failure) throw failure.cause;
    return {
      hostId: target.hostId,
      conversationId: threadId,
      applied: true,
      verifiedSettings: verified,
      returnedToDesktop: true,
    };
  }
}

async function listDescendants(server: Server, ancestorThreadId: string, archived: boolean) {
  const items = new Map<string, Descendant>();
  let cursor: string | null = null;
  const visited = new Set<string>();
  do {
    const page = descendantPage.parse(
      await rpc(server, 'thread/list', {
        ancestorThreadId,
        archived,
        cursor,
        limit: 100,
      }),
    );
    for (const row of page.data) {
      if (row.id !== ancestorThreadId) {
        items.set(row.id, { id: row.id, parentThreadId: row.parentThreadId ?? null });
      }
    }
    cursor = page.nextCursor;
    if (cursor !== null) {
      if (visited.has(cursor)) throw new BridgeError('INVALID_THREAD_LIST_CURSOR');
      visited.add(cursor);
    }
  } while (cursor !== null);
  return items;
}

function orderTopDown(rootId: string, descendants: Iterable<Descendant>) {
  const byId = new Map<string, Descendant>();
  const childrenOf = new Map<string, string[]>();
  for (const d of descendants) {
    byId.set(d.id, d);
    const parent = d.parentThreadId ?? rootId;
    const list = childrenOf.get(parent);
    if (list) list.push(d.id);
    else childrenOf.set(parent, [d.id]);
  }
  const ordered: string[] = [];
  const seen = new Set<string>([rootId]);
  const walkFrom = (startId: string) => {
    const queue = [startId];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const childId of childrenOf.get(current) ?? []) {
        if (seen.has(childId)) continue;
        seen.add(childId);
        ordered.push(childId);
        queue.push(childId);
      }
    }
  };
  walkFrom(rootId);
  for (const d of byId.values()) {
    if (seen.has(d.id)) continue;
    const parent = d.parentThreadId ?? rootId;
    if (parent !== rootId && !byId.has(parent)) {
      seen.add(d.id);
      ordered.push(d.id);
      walkFrom(d.id);
    }
  }
  for (const id of byId.keys()) {
    if (!seen.has(id)) ordered.push(id);
  }
  return ordered;
}

async function mapConcurrent<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>) {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
