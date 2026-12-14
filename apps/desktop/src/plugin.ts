import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createDeviceMcp } from './mcp.ts';
import { Runtime } from './runtime.ts';
import { readConfig, readConfigStamp } from './local/config.ts';
import { tryLock } from './local/locks.ts';
import { dataDir, pluginRoot } from './local/paths.ts';
import { errorCode, errorValue } from '@dotx/shared/errors';
import packageInfo from '../package.json' with { type: 'json' };
process.umask(0o077);
const parent = process.ppid,
  pipe = process.env.CODEX_APP_TOOLS_PIPE_PATH,
  ownerMode = process.env.DOTX_OWNER_MODE === '1';

function isProcessAlive(pid: number) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

if (ownerMode) {
  const hostPid = Number(process.env.DOTX_HOST_PID);
  let runtime: Runtime | undefined;
  let dir = '';
  let root = '';
  try {
    dir = dataDir();
    root = pluginRoot();
    process.chdir(dir);
    runtime = new Runtime(dir, root, { mode: 'owner' });
  } catch (error) {
    process.stderr.write(
      JSON.stringify({ code: 'CONNECTOR_START_FAILED', cause: errorValue(error) }) + '\n',
    );
    process.exit(1);
  }
  let stopping = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  async function stopOwner(reason = 'signal', exitCode = 0) {
    if (stopping) return;
    stopping = true;
    if (timer) clearInterval(timer);
    await runtime?.stop(reason);
    process.exit(exitCode);
  }
  process.once('SIGTERM', () => {
    void stopOwner('signal');
  });
  process.once('SIGINT', () => {
    void stopOwner('signal');
  });
  const checkHost = () => {
    if (!isProcessAlive(hostPid)) {
      void stopOwner('host_exited');
      return false;
    }
    if (!pipe || !fs.existsSync(pipe)) {
      void stopOwner('pipe_closed');
      return false;
    }
    if (!fs.existsSync(root)) {
      void stopOwner('plugin_removed');
      return false;
    }
    const nativeStatus = runtime?.native?.status();
    if (
      process.ppid === 1 &&
      nativeStatus &&
      errorCode(nativeStatus.diagnostic) === 'DESKTOP_DISCONNECTED'
    ) {
      void stopOwner('pipe_unauthorized');
      return false;
    }
    if (nativeStatus?.connection.state === 'stopped') {
      let releaseInstall: (() => void) | null | undefined;
      try {
        releaseInstall = tryLock(dir, 'installation.lock');
        if (releaseInstall) {
          const latest = readConfig(dir);
          const latestStamp = readConfigStamp(dir);
          if (
            latest?.callerArchived &&
            (latest.operationId !== runtime?.config?.operationId ||
              (latestStamp !== null &&
                runtime?.configStamp !== null &&
                latestStamp !== runtime?.configStamp))
          ) {
            void stopOwner('reapplied');
            return false;
          }
        }
      } catch {
      } finally {
        releaseInstall?.();
      }
    }
    return true;
  };
  if (checkHost()) {
    void (async () => {
      await runtime.start();
      if (stopping) return;
      if (runtime.role !== 'owner') {
        await stopOwner('not_owner', runtime.role === 'unavailable' ? 1 : 0);
        return;
      }
      timer = setInterval(checkHost, 1000);
    })();
  }
} else {
  // On macOS with a desktop App Tools pipe, Codex launches one stdio MCP entry per
  // conversation and signals its process group when that conversation is archived or
  // closed. Decouple the single-instance owner connector into its own process group
  // bound to the Codex app-server host PID, app-wide pipe, and installed plugin root.
  const useDetachedOwner = process.platform === 'darwin' && Boolean(pipe);
  let runtime: Runtime | undefined, initialError: unknown;
  let pluginDir = '';
  try {
    const dir = dataDir(),
      root = pluginRoot();
    pluginDir = root;
    process.chdir(dir);
    const spawnOwner = () =>
      new Promise<void>((resolve, reject) => {
        const entryScript = process.argv[1] || path.join(root, 'connector.mjs');
        const child = spawn(process.execPath, [entryScript], {
          cwd: dir,
          detached: true,
          stdio: 'ignore',
          env: {
            ...process.env,
            DOTX_OWNER_MODE: '1',
            DOTX_HOST_PID: String(parent),
          },
        });
        let settled = false;
        const onSpawn = () => {
          if (settled) return;
          settled = true;
          child.off('error', onError);
          child.on('error', () => {});
          child.unref();
          resolve();
        };
        const onError = (error: unknown) => {
          if (settled) return;
          settled = true;
          child.off('spawn', onSpawn);
          reject(error);
        };
        child.once('spawn', onSpawn);
        child.once('error', onError);
      });
    runtime = new Runtime(
      dir,
      root,
      useDetachedOwner ? { mode: 'proxy', spawnOwner } : { mode: 'inline' },
    );
  } catch (error) {
    initialError = errorValue(error);
  }
  const stdio = serveStdio(
    () =>
      createDeviceMcp(
        async () =>
          runtime?.status() ?? {
            entry: { role: 'unavailable', version: packageInfo.version, pid: process.pid },
            data_dir: null,
            owner: null,
            diagnostic: initialError,
          },
      ),
    {
      onerror: (error) =>
        process.stderr.write(
          JSON.stringify({ code: 'MCP_STDIO_ERROR', cause: errorValue(error) }) + '\n',
        ),
    },
  );
  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    await runtime?.stop();
    await stdio.close();
    process.exit(0);
  }
  const timer = setInterval(() => {
    // macOS launches Node directly. Windows launches it through waiting shell
    // wrappers, so its immediate parent is not a useful host-lifetime signal.
    if (
      process.platform !== 'win32' &&
      (process.ppid !== parent ||
        (pipe && !fs.existsSync(pipe)) ||
        (useDetachedOwner && pluginDir && !fs.existsSync(pluginDir)))
    ) {
      void stop();
      return;
    }
    void runtime?.start();
  }, 1000);
  process.stdin.once('end', () => {
    // On Windows, the MCP host owns this input pipe. End-of-input stops this
    // entry even before its first native connection, including configured owners.
    // On macOS proxy entries, the detached owner lives separately, so the stdio
    // entry can exit cleanly when its conversation closes stdin.
    if (process.platform === 'win32' || !pipe || useDetachedOwner) void stop();
  });
  process.once('SIGTERM', () => {
    void stop();
  });
  process.once('SIGINT', () => {
    void stop();
  });
  void runtime?.start();
}
