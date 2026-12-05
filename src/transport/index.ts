import { execFile } from 'node:child_process';
import {
  AdvertisingOptions,
  DEFAULT_ADV_OPTIONS,
  HCI_STATUS,
  HciCommand,
  PRE_BT5_MIN_INTERVAL_MS,
  encodeCommandPacket,
  eventFilter,
  extRemoveSet,
  extSetData,
  extSetEnable,
  extSetParams,
  legacySetData,
  legacySetEnable,
  legacySetParams,
  opcode,
  parseCommandResult,
  EVT_CMD_COMPLETE,
  EVT_CMD_STATUS,
} from './hci';

export interface Logger {
  debug(msg: string, ...args: unknown[]): void;
  info(msg: string, ...args: unknown[]): void;
  warn(msg: string, ...args: unknown[]): void;
  error(msg: string, ...args: unknown[]): void;
}

export const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

export class HciError extends Error {
  constructor(
    readonly command: string,
    readonly status: number,
  ) {
    super(`${command} failed with HCI status 0x${status.toString(16).padStart(2, '0')}${describeStatus(status)}`);
  }
}

function describeStatus(status: number): string {
  const names: Record<number, string> = {
    0x01: ' (unknown command)',
    0x0c: ' (command disallowed)',
    0x12: ' (invalid parameters)',
    0x42: ' (unknown advertising identifier)',
    0x43: ' (limit reached)',
  };
  return names[status] ?? '';
}

export interface Transport {
  readonly name: string;
  open(): Promise<void>;
  /** Advertise `data` (legacy AD structures) for `durationMs`, then stop. */
  advertise(data: Uint8Array, durationMs: number): Promise<void>;
  close(): Promise<void>;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Advertising state machine on top of "run one HCI command". Uses legacy
 * advertising commands, and switches to the extended command set (with a
 * legacy PDU) if the controller refuses legacy commands because the kernel
 * has already used extended advertising on it.
 */
export abstract class HciAdvertiser implements Transport {
  abstract readonly name: string;
  private mode: 'legacy' | 'extended' | 'unknown' = 'unknown';

  constructor(
    protected readonly log: Logger,
    protected options: AdvertisingOptions = DEFAULT_ADV_OPTIONS,
  ) {}

  abstract open(): Promise<void>;
  abstract close(): Promise<void>;
  /** Send a command and return its status code. */
  protected abstract run(cmd: HciCommand): Promise<number>;

  private async exec(cmd: HciCommand): Promise<number> {
    const status = await this.run(cmd);
    this.log.debug(`HCI ${cmd.name}: status 0x${status.toString(16).padStart(2, '0')}`);
    if (status !== HCI_STATUS.SUCCESS && !(cmd.okStatuses ?? []).includes(status)) {
      throw new HciError(cmd.name, status);
    }
    return status;
  }

  /**
   * Set advertising parameters. If the controller rejects a sub-100 ms
   * interval, switch to 100 ms (for this and later bursts) and retry.
   */
  private async setParams(build: (opts: AdvertisingOptions) => HciCommand): Promise<void> {
    try {
      await this.exec(build(this.options));
    } catch (e) {
      const intervalRejected =
        e instanceof HciError &&
        e.status === HCI_STATUS.INVALID_PARAMETERS &&
        this.options.intervalMs < PRE_BT5_MIN_INTERVAL_MS;
      if (!intervalRejected) {
        throw e;
      }
      this.log.info(
        `Bluetooth controller rejected a ${this.options.intervalMs} ms advertising interval; using ${PRE_BT5_MIN_INTERVAL_MS} ms`,
      );
      this.options = { ...this.options, intervalMs: PRE_BT5_MIN_INTERVAL_MS };
      await this.exec(build(this.options));
    }
  }

  async advertise(data: Uint8Array, durationMs: number): Promise<void> {
    if (this.mode !== 'extended') {
      try {
        await this.advertiseLegacy(data, durationMs);
        this.mode = 'legacy';
        return;
      } catch (e) {
        const legacyRefused =
          e instanceof HciError &&
          (e.status === HCI_STATUS.COMMAND_DISALLOWED || e.status === HCI_STATUS.UNKNOWN_COMMAND);
        if (this.mode === 'legacy' || !legacyRefused) {
          throw e;
        }
        this.log.debug(`legacy advertising refused (${(e as Error).message}); switching to extended advertising commands`);
        this.mode = 'extended';
      }
    }
    await this.advertiseExtended(data, durationMs);
  }

  private async advertiseLegacy(data: Uint8Array, durationMs: number): Promise<void> {
    await this.exec(legacySetEnable(false));
    await this.setParams(legacySetParams);
    await this.exec(legacySetData(data));
    await this.exec(legacySetEnable(true));
    try {
      await sleep(durationMs);
    } finally {
      await this.exec(legacySetEnable(false));
    }
  }

  private async advertiseExtended(data: Uint8Array, durationMs: number): Promise<void> {
    await this.exec(extSetEnable(false));
    await this.exec(extRemoveSet());
    await this.setParams((o) => extSetParams(o));
    await this.exec(extSetData(data));
    await this.exec(extSetEnable(true));
    try {
      await sleep(durationMs);
    } finally {
      await this.exec(extSetEnable(false));
      await this.exec(extRemoveSet());
    }
  }
}

// ---------------------------------------------------------------------------
// Raw HCI socket (via @abandonware/bluetooth-hci-socket)
// ---------------------------------------------------------------------------

interface HciSocketLike {
  on(event: 'data', cb: (data: Buffer) => void): unknown;
  on(event: 'error', cb: (err: NodeJS.ErrnoException) => void): unknown;
  bindRaw(devId: number): number;
  setFilter(filter: Buffer): void;
  isDevUp(): boolean;
  start(): void;
  stop(): void;
  write(data: Buffer): void;
}

type HciSocketCtor = new () => HciSocketLike;

export function loadHciSocket(): HciSocketCtor {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('@abandonware/bluetooth-hci-socket') as HciSocketCtor;
  } catch (e) {
    throw new Error(
      'the optional dependency @abandonware/bluetooth-hci-socket is not installed or failed to build ' +
        `(${(e as Error).message.split('\n')[0]}). Install build tools (sudo apt install build-essential python3) ` +
        'and reinstall the plugin, or set "transport": "hcitool".',
    );
  }
}

class ExplainedError extends Error {}

export function explainSocketError(e: unknown, devId: number): Error {
  if (e instanceof ExplainedError || e instanceof HciError) {
    return e;
  }
  return explainRaw(e, devId);
}

function explainRaw(e: unknown, devId: number): Error {
  const err = e as NodeJS.ErrnoException;
  const msg = err?.message ?? String(e);
  if (/not permitted|EPERM|EACCES/i.test(msg)) {
    return new ExplainedError(
      `no permission to open hci${devId} (${msg}). Grant Node raw Bluetooth access: ` +
        "sudo setcap 'cap_net_raw,cap_net_admin+eip' $(readlink -f $(which node))  — then restart Homebridge.",
    );
  }
  if (/network is down|ENETDOWN/i.test(msg)) {
    return new ExplainedError(`hci${devId} is down. Run: sudo rfkill unblock bluetooth && sudo hciconfig hci${devId} up (or bluetoothctl power on)`);
  }
  if (/no such device|ENODEV/i.test(msg)) {
    return new ExplainedError(`Bluetooth adapter hci${devId} not found`);
  }
  return err instanceof Error ? err : new Error(msg);
}

export class HciSocketTransport extends HciAdvertiser {
  readonly name = 'hci-socket';
  private socket?: HciSocketLike;
  private pending?: { opcode: number; resolve: (status: number) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

  constructor(
    private readonly devId: number,
    log: Logger,
    options?: AdvertisingOptions,
    private readonly timeoutMs = 2000,
  ) {
    super(log, options);
  }

  async open(): Promise<void> {
    if (this.socket) {
      return;
    }
    const Ctor = loadHciSocket();
    const socket = new Ctor();
    // The native module reports most failures (setsockopt, write) as
    // synchronous "error" events rather than exceptions.
    let openError: Error | undefined;
    let opening = true;
    socket.on('data', (data: Buffer) => this.onData(data));
    socket.on('error', (err: NodeJS.ErrnoException) => {
      const e = explainSocketError(err, this.devId);
      if (opening) {
        openError ??= e;
      } else if (this.pending) {
        this.failPending(e);
      } else {
        this.log.warn(`HCI socket: ${e.message}`);
      }
    });
    const fail = (e: unknown): never => {
      try {
        socket.stop();
      } catch {
        // ignore
      }
      throw explainSocketError(e, this.devId);
    };
    try {
      socket.bindRaw(this.devId);
      const filter = eventFilter();
      // Only Command Complete / Command Status events.
      filter.writeUInt32LE((1 << EVT_CMD_COMPLETE) | (1 << EVT_CMD_STATUS), 4);
      filter.writeUInt32LE(0, 8);
      socket.setFilter(filter);
      socket.start();
    } catch (e) {
      fail(e);
    }
    opening = false;
    if (openError) {
      fail(openError);
    }
    if (!socket.isDevUp()) {
      fail(new Error('Network is down'));
    }
    this.socket = socket;
    // Probe with a harmless LE command: without CAP_NET_RAW the kernel only
    // allows a whitelist of read-only commands, so this surfaces EPERM now
    // (letting "auto" fall back to hcitool) instead of on the first tap.
    try {
      await this.run(legacySetEnable(false));
    } catch (e) {
      this.socket = undefined;
      fail(e);
    }
  }

  async close(): Promise<void> {
    this.failPending(new Error('transport closed'));
    try {
      this.socket?.stop();
    } catch {
      // ignore
    }
    this.socket = undefined;
  }

  private onData(data: Buffer): void {
    const result = parseCommandResult(data);
    if (!result || !this.pending || result.opcode !== this.pending.opcode) {
      return;
    }
    const { resolve, timer } = this.pending;
    clearTimeout(timer);
    this.pending = undefined;
    resolve(result.status);
  }

  private failPending(e: Error): void {
    if (this.pending) {
      clearTimeout(this.pending.timer);
      const { reject } = this.pending;
      this.pending = undefined;
      reject(e);
    }
  }

  protected run(cmd: HciCommand): Promise<number> {
    const socket = this.socket;
    if (!socket) {
      return Promise.reject(new Error('transport not open'));
    }
    if (this.pending) {
      return Promise.reject(new Error('HCI command already in flight'));
    }
    return new Promise<number>((resolve, reject) => {
      const op = opcode(cmd.ogf, cmd.ocf);
      const timer = setTimeout(() => {
        this.pending = undefined;
        reject(new Error(`timed out waiting for ${cmd.name}`));
      }, this.timeoutMs);
      this.pending = { opcode: op, resolve, reject, timer };
      try {
        socket.write(encodeCommandPacket(cmd));
      } catch (e) {
        this.failPending(explainSocketError(e, this.devId));
      }
    });
  }
}

// ---------------------------------------------------------------------------
// hcitool subprocess
// ---------------------------------------------------------------------------

/** Parse the status out of `hcitool cmd` output. */
export function parseHcitoolOutput(output: string): number | null {
  const m = /HCI Event:\s*0x(0e|0f)\s+plen\s+\d+\s*\n([\s0-9a-fA-F]+)/.exec(output);
  if (!m) {
    return null;
  }
  const bytes = m[2].trim().split(/\s+/).map((h) => parseInt(h, 16));
  if (m[1].toLowerCase() === '0e') {
    return bytes.length >= 4 ? bytes[3] : null; // ncmd op op status
  }
  return bytes.length >= 1 ? bytes[0] : null; // status ncmd op op
}

export class HcitoolTransport extends HciAdvertiser {
  readonly name = 'hcitool';

  constructor(
    private readonly devId: number,
    private readonly useSudo: boolean,
    log: Logger,
    options?: AdvertisingOptions,
    private readonly binary = 'hcitool',
  ) {
    super(log, options);
  }

  async open(): Promise<void> {
    // Probe that hcitool exists and works (a harmless disable).
    try {
      await this.run(legacySetEnable(false));
    } catch (e) {
      throw new Error(`hcitool transport unavailable: ${(e as Error).message}`);
    }
  }

  async close(): Promise<void> {
    // nothing to do
  }

  protected run(cmd: HciCommand): Promise<number> {
    const args = [
      '-i',
      `hci${this.devId}`,
      'cmd',
      `0x${cmd.ogf.toString(16).padStart(2, '0')}`,
      `0x${cmd.ocf.toString(16).padStart(4, '0')}`,
      ...Array.from(cmd.params, (b) => b.toString(16).padStart(2, '0')),
    ];
    const file = this.useSudo ? 'sudo' : this.binary;
    const argv = this.useSudo ? ['-n', this.binary, ...args] : args;
    return new Promise<number>((resolve, reject) => {
      execFile(file, argv, { timeout: 5000 }, (err, stdout, stderr) => {
        const status = parseHcitoolOutput(String(stdout));
        if (status !== null) {
          resolve(status);
          return;
        }
        const detail = String(stderr).trim() || (err ? err.message : String(stdout).trim());
        if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
          reject(new Error(`${file} not found (on Raspberry Pi OS: sudo apt install bluez; newer releases may need bluez-deprecated tools)`));
        } else if (/permission|not permitted|password is required/i.test(detail)) {
          reject(new Error(`${file}: permission denied (${detail}). Enable "useSudo" with passwordless sudo, or run as root.`));
        } else {
          reject(new Error(`${cmd.name} via hcitool failed: ${detail || 'no HCI event in output'}`));
        }
      });
    });
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export type TransportName = 'auto' | 'hci-socket' | 'hcitool' | 'dry-run';

/** Logs what would be advertised instead of transmitting (for testing config). */
export class DryRunTransport implements Transport {
  readonly name = 'dry-run';
  constructor(private readonly log: Logger) {}
  async open(): Promise<void> {}
  async close(): Promise<void> {}
  async advertise(data: Uint8Array, durationMs: number): Promise<void> {
    const hex = Array.from(data, (b) => b.toString(16).padStart(2, '0')).join('');
    this.log.info(`[dry-run] would advertise ${hex} for ${durationMs} ms`);
  }
}

export interface TransportConfig {
  transport?: TransportName;
  hciDevice?: number;
  useSudo?: boolean;
  advertisingIntervalMs?: number;
  channel37Only?: boolean;
}

export function advertisingOptions(cfg: TransportConfig): AdvertisingOptions {
  return {
    intervalMs: Math.max(20, cfg.advertisingIntervalMs ?? DEFAULT_ADV_OPTIONS.intervalMs),
    channelMap: cfg.channel37Only ? 0x01 : 0x07,
  };
}

/** Create and open a transport. With "auto", prefer the raw socket and fall back to hcitool. */
export async function openTransport(cfg: TransportConfig, log: Logger): Promise<Transport> {
  const devId = cfg.hciDevice ?? 0;
  const opts = advertisingOptions(cfg);
  const kind = cfg.transport ?? 'auto';
  if (kind === 'dry-run') {
    return new DryRunTransport(log);
  }
  if (kind === 'hci-socket' || kind === 'auto') {
    const t = new HciSocketTransport(devId, log, opts);
    try {
      await t.open();
      return t;
    } catch (e) {
      if (kind === 'hci-socket') {
        throw e;
      }
      log.warn(`raw HCI socket unavailable (${(e as Error).message}); trying hcitool`);
    }
  }
  const t = new HcitoolTransport(devId, cfg.useSudo ?? false, log, opts);
  try {
    await t.open();
  } catch (e) {
    if (kind === 'auto') {
      throw new Error(
        `no working Bluetooth transport. Raw HCI socket: see warning above. ${(e as Error).message}. ` +
          'See the README section "Bluetooth permissions".',
      );
    }
    throw e;
  }
  return t;
}
