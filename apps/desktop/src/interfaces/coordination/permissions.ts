import { z } from 'zod';
import { BridgeError, errorValue } from '@dotx/shared/errors';
import type { NativeClient } from '../app-tools/transport.ts';
import type { FollowTarget } from './follows.ts';
import { readLocal, rpc, type Server } from './local-thread.ts';

export const permissionSelection = z.union([
  z.strictObject({ permissions: z.literal(':workspace'), approvalPolicy: z.literal('on-request') }),
  z.strictObject({
    permissions: z.literal(':danger-full-access'),
    approvalPolicy: z.literal('never'),
  }),
]);
const permissionRequest = z.strictObject({
  conversationId: z.string().min(1),
  hostId: z.literal('local').default('local'),
  threadSettings: permissionSelection,
});
const threadState = z.object({ id: z.string(), status: z.object({ type: z.string() }) });
const appliedSettings = z.object({
  activePermissionProfile: z.object({ id: z.string() }).nullable(),
  approvalPolicy: z.unknown(),
});

// Only a caller-selected idle chat participates. No model turn is dispatched.
// An acknowledged archive/unarchive releases an idle writer on current Codex.
// Preserve the original visibility, including on an ambiguous native archive reply.
export class LocalPermissions {
  readonly busy = new Set<string>();
  async update(native: NativeClient, server: Server, params: unknown) {
    const parsed = permissionRequest.safeParse(params);
    if (!parsed.success)
      throw new BridgeError('UNSUPPORTED_FALLBACK_SETTINGS', undefined, { cause: parsed.error });
    const target = parsed.data;
    const id = target.conversationId;
    if (this.busy.has(id)) throw new BridgeError('SETTINGS_CHANGE_IN_PROGRESS');
    this.busy.add(id);
    try {
      return await this.change(native, server, target, target.threadSettings);
    } finally {
      this.busy.delete(id);
    }
  }

  private async change(
    native: NativeClient,
    server: Server,
    target: FollowTarget,
    selection: z.infer<typeof permissionSelection>,
  ) {
    const threadId = target.conversationId;
    const desktopIdle = async () => {
      const read = await readLocal(native, target);
      if (
        !['idle', 'notLoaded'].includes(read.status.type) ||
        read.turns.some((t) => !['completed', 'failed', 'interrupted'].includes(t.status))
      )
        throw new BridgeError('TARGET_BUSY', undefined, { cause: { status: read.status } });
      return read.status.type;
    };
    const listed = async (archived: boolean) => {
      const result = z
        .object({ data: z.array(z.object({ id: z.string() })) })
        .parse(
          await rpc(server, 'thread/list', { includedThreadIds: [threadId], archived, limit: 1 }),
        );
      return result.data.length === 1 && result.data[0].id === threadId;
    };
    const desktopArchive = async (archived: boolean) => {
      const ack = z.object({ threadId: z.literal(threadId), archived: z.literal(archived) });
      ack.parse(await native.call('set_thread_archived', { hostId: 'local', threadId, archived }));
    };
    const release = async (archive: () => Promise<unknown>) => {
      try {
        await archive();
      } catch (error) {
        // Restore only a confirmed side effect of this handoff. Never repeat the archive.
        try {
          if (await listed(true)) await desktopArchive(false);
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
        throw new BridgeError('CHECK_THREAD_VISIBILITY', undefined, { cause });
      }
    };
    if (!(await listed(false))) throw new BridgeError('THREAD_NOT_CONFIRMED_UNARCHIVED');
    await desktopIdle();
    const resume = () => rpc(server, 'thread/resume', { threadId, excludeTurns: true });
    let resumed;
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
      await release(() => desktopArchive(true));
      resumed = await resume();
    }
    const owned = z.object({ thread: threadState }).parse(resumed).thread;
    if (owned.id !== threadId || owned.status.type !== 'idle')
      throw new BridgeError('IDLE_WRITER_UNCONFIRMED');
    let verified;
    let failure: { cause: unknown } | undefined;
    try {
      await rpc(server, 'thread/settings/update', { threadId, ...selection });
      // Read effective settings on this same writer. Never infer success from the
      // empty update result or cache settings for subsequent desktop turns.
      const read = z
        .object({ thread: threadState })
        .merge(appliedSettings)
        .parse(await resume());
      if (
        read.thread.id !== threadId ||
        read.activePermissionProfile?.id !== selection.permissions ||
        read.approvalPolicy !== selection.approvalPolicy
      )
        throw new BridgeError('PERMISSIONS_NOT_VERIFIED');
      verified = {
        permissions: read.activePermissionProfile.id,
        approvalPolicy: read.approvalPolicy,
      };
    } catch (cause) {
      failure = { cause };
    }
    try {
      const read = z
        .object({ thread: threadState })
        .parse(await rpc(server, 'thread/read', { threadId }));
      if (read.thread.id !== threadId || read.thread.status.type !== 'idle')
        throw new BridgeError('IDLE_WRITER_UNCONFIRMED');
      await release(() => rpc(server, 'thread/archive', { threadId }));
      if (!(await listed(false))) throw new BridgeError('THREAD_NOT_CONFIRMED_UNARCHIVED');
    } catch (cause) {
      throw new BridgeError('DESKTOP_HANDOFF_UNCONFIRMED', undefined, {
        cause: { handoff: errorValue(cause), settings: errorValue(failure?.cause), verified },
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
