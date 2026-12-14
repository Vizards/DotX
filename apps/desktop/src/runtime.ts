import fs from 'node:fs';
import path from 'node:path';
import { readConfig, readConfigStamp, validateConfig, type ReadyConfig } from './local/config.ts';
import { identity } from './local/identity.ts';
import { initializeDataDir } from './local/files.ts';
import { tryLock } from './local/locks.ts';
import { nextGeneration } from './local/connector-state.ts';
import { serveStatus, readOwner } from './local/ipc.ts';
import { startDevice } from './native.ts';
import { errorValue } from '@dotx/shared/errors';
import packageInfo from '../package.json' with { type: 'json' };
type OwnerStatus = Partial<ReturnType<ReturnType<typeof startDevice>['status']>>;
export type RuntimeOptions = {
  mode?: 'inline' | 'proxy' | 'owner';
  spawnOwner?: () => Promise<void>;
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
export class Runtime {
  readonly dir: string;
  readonly root: string;
  readonly mode: 'inline' | 'proxy' | 'owner';
  private readonly spawnOwner?: () => Promise<void>;
  config: ReadyConfig | null = null;
  configStamp: string | null = null;
  role: 'unconfigured' | 'standby' | 'owner' | 'unavailable' = 'unconfigured';
  diagnostic: unknown = { code: 'SETUP_REQUIRED' };
  native: ReturnType<typeof startDevice> | undefined;
  starting: Promise<void> | undefined;
  private nextSpawnAt = 0;
  private spawnDelay = 2000;
  stopped = false;
  release: (() => void) | undefined;
  closeIpc: (() => Promise<void>) | undefined;
  constructor(dir: string, root: string, options: RuntimeOptions = {}) {
    this.dir = dir;
    this.root = root;
    this.mode = options.mode ?? 'inline';
    this.spawnOwner = options.spawnOwner;
    try {
      initializeDataDir(dir);
    } catch (error) {
      this.role = 'unavailable';
      this.diagnostic = errorValue(error);
      return;
    }
    this.loadInitialConfig();
  }
  private loadInitialConfig() {
    let release: (() => void) | null | undefined;
    try {
      // Setup writes caller and enrollment state in stages. Wait until its lock
      // is released, including when this entry starts during the setup command.
      release = tryLock(this.dir, 'installation.lock');
      if (!release) {
        this.diagnostic = { code: 'DEVICE_SETUP_IN_PROGRESS' };
        return;
      }
      const config = readConfig(this.dir);
      if (config) {
        validateConfig(config);
        if (!config.callerArchived) throw new Error('DEVICE_SETUP_INCOMPLETE');
        this.config = config;
        this.configStamp = readConfigStamp(this.dir);
        this.role = 'standby';
        this.diagnostic = null;
      } else {
        this.diagnostic = { code: 'SETUP_REQUIRED' };
      }
    } catch (error) {
      // Only missing/incomplete first setup is retried. Corrupt configuration or
      // a connector startup failure still requires explicit recovery.
      if (!(error instanceof Error && error.message === 'DEVICE_SETUP_INCOMPLETE'))
        this.role = 'unavailable';
      this.diagnostic = errorValue(error);
    } finally {
      release?.();
    }
  }
  start() {
    if (this.stopped || this.starting || this.native) return;
    if (this.role === 'unconfigured') this.loadInitialConfig();
    if (!this.config) return;
    const task = this.mode === 'proxy' ? this.ensureOwner() : this.startOwner();
    this.starting = task.finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }
  private async ensureOwner() {
    if (this.stopped || !this.config || !this.spawnOwner) return;
    let probeLock: (() => void) | null | undefined;
    try {
      probeLock = tryLock(this.dir, 'connector.lock');
    } catch (error) {
      this.diagnostic = errorValue(error);
      this.nextSpawnAt = Date.now() + this.spawnDelay;
      this.spawnDelay = Math.min(15_000, this.spawnDelay * 2);
      return;
    }
    if (!probeLock) {
      this.spawnDelay = 2000;
      this.nextSpawnAt = 0;
      this.diagnostic = null;
      return;
    }
    probeLock();
    if (this.stopped || !fs.existsSync(this.root) || Date.now() < this.nextSpawnAt) return;
    try {
      const keys = identity(this.dir);
      if (keys.keyId !== this.config.keyId) throw new Error('DEVICE_KEY_MISMATCH');
    } catch (error) {
      this.diagnostic = errorValue(error);
      this.role = 'unavailable';
      this.config = null;
      return;
    }
    try {
      await this.spawnOwner();
      this.diagnostic = null;
      this.nextSpawnAt = Date.now() + this.spawnDelay;
      this.spawnDelay = Math.min(15_000, this.spawnDelay * 2);
    } catch (error) {
      this.diagnostic = errorValue(error);
      this.nextSpawnAt = Date.now() + this.spawnDelay;
      this.spawnDelay = Math.min(15_000, this.spawnDelay * 2);
    }
  }
  private async startOwner() {
    try {
      const release = tryLock(this.dir, 'connector.lock');
      if (!release) return;
      this.release = release;
      const keys = identity(this.dir);
      if (keys.keyId !== this.config!.keyId) throw new Error('DEVICE_KEY_MISMATCH');
      const generation = nextGeneration(this.dir);
      this.closeIpc = await serveStatus(
        this.dir,
        () =>
          this.native?.status() ?? {
            state: 'initializing',
            version: packageInfo.version,
            pid: process.pid,
          },
      );
      if (this.stopped) return;
      this.native = startDevice(this.dir, this.config!, keys, generation);
      this.role = 'owner';
      this.diagnostic = null;
    } catch (error) {
      this.diagnostic = errorValue(error);
      this.role = 'unavailable';
      this.config = null;
      try {
        await this.closeIpc?.();
      } finally {
        this.closeIpc = undefined;
        this.release?.();
        this.release = undefined;
      }
      process.stderr.write(
        JSON.stringify({ code: 'CONNECTOR_START_FAILED', cause: this.diagnostic }) + '\n',
      );
    }
  }
  async status(): Promise<object> {
    let owner: OwnerStatus | null = this.native?.status() ?? null,
      diagnostic = this.diagnostic;
    // An entry loaded before setup can still observe an owner started later.
    // Querying status does not reload this entry's config or start a connection.
    if (!this.native) {
      const read = async () => {
        owner = (await readOwner(this.dir)) as OwnerStatus;
        diagnostic = null;
      };
      try {
        await read();
      } catch (error) {
        if (this.mode === 'proxy' && !this.stopped) {
          if (this.starting) await this.starting;
          diagnostic = this.diagnostic;
          let lastError: unknown = error;
          if (this.config) {
            for (let i = 0; i < 6 && !this.stopped; i++) {
              try {
                await read();
                lastError = null;
                break;
              } catch (retryError) {
                lastError = retryError;
              }
              if (i < 5) await sleep(200);
            }
          }
          if (lastError && this.role === 'standby' && !diagnostic)
            diagnostic = { code: 'OWNER_STATUS_UNAVAILABLE', cause: errorValue(lastError) };
        } else if (this.role === 'standby') {
          diagnostic = { code: 'OWNER_STATUS_UNAVAILABLE', cause: errorValue(error) };
        }
      }
    }
    const entry = {
      role: this.role,
      pid: process.pid,
      version: packageInfo.version,
      diagnostic: this.diagnostic,
    };
    return {
      entry,
      data_dir: this.dir,
      docs_dir: path.join(this.root, 'docs'),
      target_server: owner?.target_server ?? this.config?.service.origin ?? null,
      device_id: owner?.deviceId ?? this.config?.deviceId ?? null,
      owner,
      diagnostic,
    };
  }
  async stop(reason = 'signal') {
    if (this.stopped) return;
    this.stopped = true;
    await this.starting;
    try {
      await this.native?.stop(reason);
    } finally {
      try {
        await this.closeIpc?.();
      } finally {
        this.closeIpc = undefined;
        this.release?.();
        this.release = undefined;
      }
    }
  }
}
