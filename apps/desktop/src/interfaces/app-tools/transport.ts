import type net from 'node:net';
import { DEFAULT_TIMEOUT_MS } from '@dotx/shared/timeouts';
import { connectDesktop } from '../../platform/pipes.ts';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { BridgeError, NativeError, errorCode } from '@dotx/shared/errors';
import type { Call } from '@dotx/shared/wire/commands';
import { FrameDecoder } from '../framing.ts';
const toolSchema = z
  .object({
    namespace: z.string(),
    name: z.string(),
    // The native interface owns JSON Schema dialects and argument validation.
    inputSchema: z.unknown().optional(),
  })
  .passthrough();
const rpcReply = z.object({
  id: z.string(),
  result: z.unknown().optional(),
  error: z
    .object({ code: z.number(), message: z.string(), data: z.unknown().optional() })
    .passthrough()
    .optional(),
});
export interface NativeClient {
  call(tool: string, args: Call['params'], context?: { turnId: string }): Promise<unknown>;
}

type PendingCall = {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
};

// PRIVATE CODEX API: the desktop-injected App Tools pipe uses length-prefixed JSON-RPC
// multiplexed over persistent connections. Peer process ancestry is checked when a socket
// connects, so reusing one persistent connection preserves authorization after the
// spawning stdio MCP entry exits.
// Despite tools/list and tools/call names, its framing and envelopes are not public MCP.
// A desktop update can change either independently of the discovered tool schemas.
// Never discover another process's pipe or credentials.
class PipeConnection {
  readonly socket: net.Socket;
  private readonly decoder = new FrameDecoder();
  private readonly pending = new Map<string, PendingCall>();
  private readonly ready: Promise<void>;
  private readonly onClose: () => void;
  private connectTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private closeError: unknown;
  constructor(pipe: string, onClose: () => void) {
    this.onClose = onClose;
    const socket = connectDesktop(pipe);
    this.socket = socket;
    this.ready = new Promise<void>((resolve, reject) => {
      const clearConnect = () => {
        if (this.connectTimer) {
          clearTimeout(this.connectTimer);
          this.connectTimer = undefined;
        }
        socket.off('connect', onConnect);
        socket.off('error', onEarlyError);
        socket.off('close', onEarlyClose);
      };
      const onConnect = () => {
        clearConnect();
        resolve();
      };
      const onEarlyError = (e: unknown) => {
        clearConnect();
        const err = new BridgeError(
          'DESKTOP_DISCONNECTED',
          `Desktop pipe error: ${errorCode(e) || 'unknown'}`,
          { cause: e },
        );
        this.teardown(err);
        reject(err);
      };
      const onEarlyClose = () => {
        clearConnect();
        const err = new BridgeError('DESKTOP_DISCONNECTED');
        this.teardown(err);
        reject(err);
      };
      this.connectTimer = setTimeout(() => {
        clearConnect();
        const err = new BridgeError('DESKTOP_TIMEOUT', 'Timed out connecting to desktop pipe');
        this.teardown(err);
        reject(err);
      }, DEFAULT_TIMEOUT_MS);
      socket.once('connect', onConnect);
      socket.once('error', onEarlyError);
      socket.once('close', onEarlyClose);
    });
    // Prevent unhandled rejection when no caller awaits ready before an early disconnect.
    void this.ready.catch(() => {});
    socket.on('data', (chunk) => {
      if (this.closed) return;
      try {
        for (const frame of this.decoder.push(chunk)) {
          const reply = rpcReply.parse(JSON.parse(frame.toString('utf8')));
          const entry = this.pending.get(reply.id);
          if (!entry) continue;
          clearTimeout(entry.timer);
          this.pending.delete(reply.id);
          if (reply.error) entry.reject(new NativeError(reply.error));
          else entry.resolve(reply.result);
        }
      } catch (e) {
        this.teardown(e);
      }
    });
    socket.on('error', (e) => {
      this.teardown(
        new BridgeError(
          'DESKTOP_DISCONNECTED',
          `Desktop pipe error: ${errorCode(e) || 'unknown'}`,
          { cause: e },
        ),
      );
    });
    socket.on('close', () => this.teardown(new BridgeError('DESKTOP_DISCONNECTED')));
  }
  private teardown(error: unknown) {
    if (this.closed) return;
    this.closed = true;
    this.closeError = error;
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = undefined;
    }
    this.decoder.reset();
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(error);
    }
    this.socket.destroy();
    this.onClose();
  }
  async request(method: string, params: unknown): Promise<unknown> {
    const deadline = Date.now() + DEFAULT_TIMEOUT_MS;
    const timeoutError = () =>
      new BridgeError('DESKTOP_TIMEOUT', `No response to ${method}; reconcile, do not resend`);
    const connectBudget = deadline - Date.now();
    if (connectBudget <= 0) throw timeoutError();
    await new Promise<void>((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        reject(timeoutError());
      }, connectBudget);
      this.ready.then(
        () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        },
        (error) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          reject(error);
        },
      );
    });
    if (this.closed) throw this.closeError ?? new BridgeError('DESKTOP_DISCONNECTED');
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw timeoutError();
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(timeoutError());
      }, remaining);
      this.pending.set(id, { resolve, reject, timer });
      try {
        const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
        const header = Buffer.alloc(4);
        header.writeUInt32LE(body.length);
        this.socket.write(Buffer.concat([header, body]));
      } catch (e) {
        const err = new BridgeError(
          'DESKTOP_DISCONNECTED',
          `Desktop pipe error: ${errorCode(e) || 'unknown'}`,
          { cause: e },
        );
        this.teardown(err);
      }
    });
  }
  close() {
    this.teardown(new BridgeError('DESKTOP_DISCONNECTED'));
  }
}

export class Native {
  readonly pipe: string | undefined;
  readonly callerThreadId: string;
  private discovery?: ReturnType<Native['discoverCapabilities']>;
  private connection?: PipeConnection;
  constructor({ pipe, callerThreadId }: { pipe?: string; callerThreadId: string }) {
    this.pipe = pipe;
    this.callerThreadId = callerThreadId;
  }
  private request(method: string, params: unknown): Promise<unknown> {
    if (!this.pipe) return Promise.reject(new BridgeError('DESKTOP_PIPE_MISSING'));
    if (!this.connection) {
      let conn: PipeConnection | undefined;
      conn = new PipeConnection(this.pipe, () => {
        if (this.connection === conn) this.connection = undefined;
      });
      this.connection = conn;
    }
    return this.connection.request(method, params);
  }
  close() {
    const conn = this.connection;
    this.connection = undefined;
    conn?.close();
  }
  capabilities() {
    // Cache successful discovery; a failed lookup can be retried by the next caller.
    return (this.discovery ??= this.discoverCapabilities().catch((error: unknown) => {
      this.discovery = undefined;
      throw error;
    }));
  }
  private async discoverCapabilities() {
    const parsed = z
      .object({ tools: z.array(toolSchema) })
      .safeParse(await this.request('tools/list', { threadStartKind: 'all' }));
    if (!parsed.success)
      throw new BridgeError('UNSUPPORTED_CAPABILITY_SCHEMA', undefined, { cause: parsed.error });
    const entries = parsed.data.tools;
    if (!entries.length) throw new BridgeError('NATIVE_METHOD_CATALOG_EMPTY');
    return { toolDefinitions: entries };
  }
  async rawCall(
    method: string,
    args: Call['params'],
    context?: { turnId: string },
  ): Promise<unknown> {
    const split = method.indexOf('.');
    if (split < 1 || split === method.length - 1)
      throw new BridgeError('INVALID_APP_TOOL_METHOD', 'Expected namespace.tool');
    const namespace = method.slice(0, split),
      tool = method.slice(split + 1);
    // Private caller envelope: threadId is our archived caller, not the target thread.
    // Target host/thread stay in arguments; changing this routing can execute in the wrong context.
    return this.request('tools/call', {
      arguments: args,
      callerSource: 'codex',
      callId: randomUUID(),
      hostId: 'local',
      namespace,
      threadId: this.callerThreadId,
      tool,
      // Tracked sends use the DO's pre-reserved ID. The desktop records it as
      // parent_turn_id on the target, outside the prompt. This is not native deduplication.
      turnId: context?.turnId ?? randomUUID(),
    });
  }
  async call(tool: string, args: Call['params'], context?: { turnId: string }): Promise<unknown> {
    let raw: unknown;
    try {
      raw = await this.rawCall(`codex_app.${tool}`, args, context);
    } catch (error) {
      this.discovery = undefined;
      throw error;
    }
    // Private App Tools result wrapper, used by health checks and exact-turn tracking.
    // Generic app_tools calls retain the raw result; this parser must be rechecked if it changes.
    const result = z
      .object({
        success: z.boolean(),
        contentItems: z.array(z.object({ text: z.string().optional() }).passthrough()).optional(),
      })
      .safeParse(raw);
    if (!result.success) throw { code: 'UNSUPPORTED_TOOL_RESPONSE', response: raw };
    if (!result.data.success) throw new NativeError(raw);
    for (const item of result.data.contentItems || []) {
      if (typeof item.text === 'string') {
        try {
          return JSON.parse(item.text);
        } catch {}
      }
    }
    throw { code: 'UNSUPPORTED_TOOL_RESPONSE', response: raw };
  }
}
