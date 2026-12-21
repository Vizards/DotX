import { z } from 'zod';
import { BridgeError, errorValue } from '@dotx/shared/errors';
import type { Call, NativeEvent, NativeResponse } from '@dotx/shared/wire/commands';
import type { Adapter, Method } from '../adapter.ts';
import {
  Follows,
  targetKey,
  turns,
  type FollowOptions,
  type FollowState,
  type FollowTarget,
} from './follows.ts';
import {
  Interactions,
  responseMethods,
  planMethod,
  asyncMethod,
  asyncMessageMethod,
} from './interactions.ts';

import { LocalFollows, type LocalOptions } from './local-follows.ts';
import type { LocalCapabilities } from './local-thread.ts';
import { fallbackSettingsJsonSchema, LocalPermissions } from './permissions.ts';

const fallbackFollow = 'thread-stream-following-changed';
const fallbackSettings = 'thread-follower-update-thread-settings';
const targetSchema = z.object({
  hostId: z.string().min(1).default('local'),
  conversationId: z.string().min(1),
});
const targetProperties = {
  hostId: { type: 'string', default: 'local' },
  conversationId: { type: 'string' },
};
const objectSchema = (properties: Record<string, unknown>, required: string[]) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
export class CoordinationAdapter implements Adapter {
  readonly options: Omit<FollowOptions, 'onSnapshot' | 'onClear' | 'onReady'> & {
    nativeCatalog: Method[];
    local: Pick<LocalOptions, 'native' | 'server'> & {
      capabilities: () => LocalCapabilities;
    };
    onPresence?: () => void;
  };
  readonly following: Follows;
  readonly interactions: Interactions;
  readonly localFollows: LocalFollows;
  readonly permissions = new LocalPermissions();
  constructor(options: CoordinationAdapter['options']) {
    this.options = options;
    this.localFollows = new LocalFollows({ ...options, ...options.local });
    this.following = new Follows({
      ...options,
      onSnapshot: (...args) => this.interactions.observeState(...args),
      onReady: () => {
        this.localFollows.reset(true);
        this.options.onPresence?.();
      },
      onClear: () => {
        this.interactions.interactions.clear();
        this.options.onPresence?.();
      },
    });
    this.interactions = new Interactions(this.following, options.events, options.nativeCatalog);
  }
  status() {
    const status = this.following.status();
    const { observe, settings } = this.options.local.capabilities();
    if (this.following.ready || !(observe || settings)) return status;
    return {
      ...status,
      availability: 'online' as const,
      runtime_id: this.localFollows.runtimeId,
      diagnostic: {
        code: 'LOCAL_COORDINATION_FALLBACK',
        native: errorValue(this.following.diagnostic),
      },
    };
  }
  current(target: FollowTarget) {
    if (!this.following.ready) return this.localFollows.current(target);
    const state = this.following.follows.get(targetKey(target));
    return state?.state ? this.summary(state) : undefined;
  }
  async read(target: FollowTarget) {
    if (!this.following.ready && this.options.local.capabilities().observe)
      return this.localFollows.read(target, false);
    return this.summary(await this.following.snapshot(target));
  }
  decorateEvent(event: NativeEvent) {
    return this.interactions.decorate(event);
  }
  prepareResponse(event: NativeEvent, response: NativeResponse) {
    return this.interactions.prepareResponse(event, response);
  }
  respond(event: NativeEvent, response: NativeResponse) {
    return this.interactions.respond(event, response);
  }
  close() {
    this.following.close();
    this.localFollows.reset(false);
  }
  async methods(): Promise<Method[]> {
    try {
      await this.following.connect();
    } catch (error) {
      const caps = this.options.local.capabilities();
      if (!(caps.observe || caps.settings)) throw error;
      const localTarget = {
        ...targetProperties,
        hostId: { type: 'string', const: 'local', default: 'local' },
      };
      const methods: Method[] = [];
      if (caps.observe)
        methods.push(
          {
            name: fallbackFollow,
            kind: 'request',
            input_schema: objectSchema({ ...localTarget, following: { type: 'boolean' } }, [
              'conversationId',
              'following',
            ]),
            description:
              'Local fallback. Follow an original desktop chat for turn status and async question/message notifications. Unfollow when finished. No blocking request handles or live permission snapshot.',
          },
          {
            name: asyncMethod,
            kind: 'notification',
            input_schema: { type: 'object' },
            description:
              'Reply in the original chat using app_tools/codex_app.send_message_to_thread with the question context and native tracking.',
          },
          {
            name: asyncMessageMethod,
            kind: 'notification',
            input_schema: { type: 'object' },
            description:
              'Async message or reminder from the desktop without structured questions. Inspect text and current turn; relay any requested user action or reply in the original chat using app_tools/codex_app.send_message_to_thread with native tracking when needed.',
          },
          {
            name: 'thread-stream-state-changed',
            kind: 'notification',
            input_schema: { type: 'object' },
            description: 'Local desktop turn IDs and statuses.',
          },
        );
      if (caps.settings)
        methods.push({
          name: fallbackSettings,
          kind: 'request',
          input_schema: objectSchema(
            { ...localTarget, threadSettings: fallbackSettingsJsonSchema(caps) },
            ['conversationId', 'threadSettings'],
          ),
          description:
            'Local fallback for an idle, unarchived local chat. Updates supported permission pairs (permissions and approvalPolicy), approvalsReviewer, collaborationMode, or Fast (serviceTier), verifies applied settings, and returns ownership to the desktop. Check verifiedSettings and returnedToDesktop.',
        });
      return methods;
    }
    // PRIVATE CODEX API: borrow known App Server fields as discovery hints, not as the
    // desktop settings contract. The owner validates parameters; read back applied settings.
    const nativeSettings: any = this.options.nativeCatalog.find(
      (m) => m.name === 'thread/settings/update',
    )?.input_schema;
    const properties = { ...nativeSettings?.properties };
    delete properties.threadId;
    const settings = { type: 'object', properties };
    return [
      {
        name: 'thread-owner-discovery',
        kind: 'request',
        input_schema: objectSchema(targetProperties, ['conversationId']),
        description:
          'Discover the current desktop owner of an existing thread. This does not create, load or take over a thread.',
      },
      {
        name: 'thread-stream-following-changed',
        kind: 'request',
        input_schema: objectSchema({ ...targetProperties, following: { type: 'boolean' } }, [
          'conversationId',
          'following',
        ]),
        description:
          'Follow or unfollow a desktop thread. following=true reads fresh settings, permissions, turn status and request handles. After a disconnect or state gap, follow again explicitly; no action or subscription is replayed. Read thread content through app_tools.',
      },
      {
        name: 'thread-follower-update-thread-settings',
        kind: 'request',
        input_schema: {
          type: 'object',
          properties: {
            ...targetProperties,
            threadSettings: settings,
            activeTurnId: { type: 'string' },
            condition: { type: 'object' },
          },
          required: ['conversationId', 'threadSettings'],
          definitions: nativeSettings?.definitions ?? {},
        },
        description:
          'Update settings at the actual desktop owner. Permissions apply to subsequent turns. Use only the user-selected scope. Tested permission profiles: :workspace with on-request; :danger-full-access with never. For permission changes, inspect a fresh following snapshot before sending real work. Fast is best effort; a tier mismatch alone must not interrupt or restart work. Raw native applied=true is not task completion.',
      },
      ...this.options.nativeCatalog
        .filter((m) => m.kind === 'server_request' && responseMethods[m.name])
        .map((m) => ({
          ...m,
          description:
            (m.description ?? '') +
            ' Desktop-owned request: answer through respond(event_id), never through an independent App Server. Verify scope and user authorization.',
        })),
      {
        name: planMethod,
        kind: 'notification',
        input_schema: { type: 'object' },
        description:
          'Desktop continuation prompt after a completed Plan turn, not a blocking request. After confirmation, switch collaborationMode to default and send an implementation message as a new turn. Do not use respond.',
      },
      {
        name: asyncMethod,
        kind: 'notification',
        input_schema: { type: 'object' },
        description:
          'Async questions from the desktop. Reply with an ordinary app_tools send_message_to_thread message, not respond. Include enough question context; the original turn may already have ended. No per-question answer state is maintained.',
      },
      {
        name: asyncMessageMethod,
        kind: 'notification',
        input_schema: { type: 'object' },
        description:
          'Async message or reminder from the desktop without structured questions. Inspect text and current turn; do not use respond. Relay any requested user action or send an ordinary app_tools send_message_to_thread reply only when needed.',
      },
      {
        name: 'thread-stream-state-changed',
        kind: 'notification',
        input_schema: { type: 'object' },
        description:
          'Thread runtime and turn IDs/status changed. Settings are read on demand with following=true; content through app_tools. Approvals and blocking inputs are server_request events; async questions and messages are notifications.',
      },
      {
        name: 'interaction/updated',
        kind: 'notification',
        input_schema: { type: 'object' },
        description:
          'Native request response state changed. Match interaction_key and the original turn; resolution is not task completion.',
      },
    ];
  }
  summary(f: FollowState) {
    const s = f.state!;
    return {
      hostId: f.hostId,
      conversationId: f.conversationId,
      latestThreadSettings: s.latestThreadSettings,
      currentPermissions: s.currentPermissions,
      threadRuntimeStatus: s.threadRuntimeStatus,
      turns: turns(s).map((t) => ({ turnId: t.turnId, status: t.status, error: t.error })),
      interactions: this.interactions.forTarget(f).map((i) => ({
        interaction_key: i.key,
        event_id: i.eventId,
        method: i.native.method,
        turnId: i.turnId,
        status: i.status,
        response_result: i.responseResult,
        response_diagnostic: i.diagnostic,
      })),
    };
  }
  async call(method: string, params: Call['params']): Promise<NativeResponse> {
    const target = targetSchema.parse(params);
    if (!this.following.ready) {
      const caps = this.options.local.capabilities();
      if (method === fallbackFollow && caps.observe) {
        const following = z.boolean().parse(params!.following);
        if (!following) {
          this.localFollows.remove(target);
          this.options.onState?.(target);
          return { result: { ...target, following: false } };
        }
        return { result: { ...(await this.localFollows.read(target, true)), following: true } };
      }
      if (method === fallbackSettings && caps.settings) {
        try {
          return {
            result: await this.permissions.update(
              this.options.local.native,
              this.options.local.server(),
              params,
              caps,
            ),
          };
        } catch (error) {
          // These preflight failures have no native write to reconcile. After a
          // handoff has begun, preserve the gateway's unknown-outcome handling.
          if (
            error instanceof BridgeError &&
            [
              'TARGET_BUSY',
              'THREAD_NOT_CONFIRMED_UNARCHIVED',
              'DESCENDANT_ARCHIVE_STATE_CHANGED',
              'DESKTOP_OWNER_UNCONFIRMED',
              'UNSUPPORTED_FALLBACK_SETTINGS',
              'SETTINGS_CHANGE_IN_PROGRESS',
            ].includes(error.code)
          )
            return { error: errorValue(error) };
          throw error;
        }
      }
      return {
        error: {
          code: 'COORDINATION_METHOD_UNAVAILABLE',
          method,
          native: errorValue(this.following.diagnostic),
        },
      };
    }
    if (method === 'thread-owner-discovery') return { result: await this.following.owner(target) };
    if (method === 'thread-stream-following-changed') {
      const following = z.boolean().parse(params!.following);
      if (!following) {
        const old = this.following.follows.get(targetKey(target));
        if (old) this.following.wire.follow(target.hostId, target.conversationId, old.owner, false);
        for (const row of this.interactions.forTarget(target)) {
          row.status = 'expired';
          this.interactions.release(row);
        }
        this.following.follows.delete(targetKey(target));
        this.options.onState?.(target);
        return { result: { ...target, following: false } };
      }
      return {
        result: { following: true, ...this.summary(await this.following.snapshot(target)) },
      };
    }
    if (method === 'thread-follower-update-thread-settings') {
      const f = await this.following.snapshot(target);
      const { hostId: _host, ...nativeParams } = params!;
      // Private settings RPC uses v2 locally, v3 for host routing. applied only acknowledges
      // the setting update; a running turn or later App Tools send may keep/replace its values.
      const reply = await this.following.wire.request(
        method,
        nativeParams,
        2 + (target.hostId === 'local' ? 0 : 1),
        f.owner,
        target.hostId,
      );
      return reply.resultType === 'success' ? { result: reply.result } : { error: reply.error };
    }
    throw new BridgeError('NATIVE_METHOD_NOT_FOUND');
  }
}
