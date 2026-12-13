import { z } from 'zod';
import { BridgeError } from '@dotx/shared/errors';
import type { NativeClient } from '../app-tools/transport.ts';
import type { Adapter, Method } from '../adapter.ts';
import { readSchema } from '../app-tools/schema.ts';
import type { FollowTarget } from './follows.ts';

export type LocalCapabilities = ReturnType<typeof localCapabilities>;

// Check the installed transports and schemas before advertising the managed methods.
export function localCapabilities(ready: boolean, tools: ReadonlySet<string>, catalog: Method[]) {
  const fields = (name: string, ...keys: string[]) => {
    const method = catalog.find((m) => m.name === name && m.kind === 'request');
    const props = (method?.input_schema as { properties?: Record<string, unknown> } | undefined)
      ?.properties;
    return !!method && keys.every((k) => props && Object.hasOwn(props, k));
  };
  const readable = ready && tools.has('codex_app.read_thread');
  const handoff =
    readable &&
    tools.has('codex_app.set_thread_archived') &&
    fields('thread/list', 'includedThreadIds', 'archived', 'ancestorThreadId', 'cursor') &&
    ['thread/resume', 'thread/read', 'thread/archive'].every((m) => fields(m, 'threadId'));
  const permissions = handoff && fields('thread/settings/update', 'permissions', 'approvalPolicy');
  const approvalsReviewer = handoff && fields('thread/settings/update', 'approvalsReviewer');
  const serviceTier = handoff && fields('thread/settings/update', 'serviceTier');
  const collaborationMode = handoff && fields('thread/settings/update', 'collaborationMode');
  return {
    observe:
      readable &&
      tools.has('codex_app.send_message_to_thread') &&
      fields('thread/items/list', 'threadId', 'turnId', 'cursor', 'sortDirection'),
    permissions,
    approvalsReviewer,
    serviceTier,
    collaborationMode,
    settings: permissions || approvalsReviewer || serviceTier || collaborationMode,
  };
}

export type Server = Pick<Adapter, 'call'>;
export async function rpc(server: Server, method: string, params: Record<string, unknown>) {
  const reply = await server.call(method, params);
  if ('error' in reply) throw reply.error;
  return reply.result;
}

const desktopRead = readSchema.extend({
  turns: z.array(z.object({ id: z.string(), status: z.string(), error: z.unknown().optional() })),
  page: z.object({ order: z.literal('newest_first'), hasMore: z.boolean() }),
});

// PRIVATE APP TOOLS: only the desktop can report its live turns. An independent
// thread/read can report notLoaded or interrupted while the desktop is still working.
export async function readLocal(native: NativeClient, target: FollowTarget, limit = 1) {
  if (target.hostId !== 'local') throw new BridgeError('USE_EXECUTION_COMPUTER');
  const read = desktopRead.parse(
    await native.call('read_thread', {
      hostId: target.hostId,
      threadId: target.conversationId,
      turnLimit: limit,
      itemLimit: 1,
      includeOutputs: false,
    }),
  );
  if (
    read.thread.id !== target.conversationId ||
    read.thread.kind !== 'codex' ||
    read.thread.hostId !== 'local'
  )
    throw new BridgeError('TARGET_IDENTITY_MISMATCH');
  if (!read.thread.status) throw new BridgeError('THREAD_STATUS_UNAVAILABLE');
  return { status: read.thread.status, turns: read.turns, hasMore: read.page.hasMore };
}
