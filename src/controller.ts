import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { Command, CommandSet } from './commands';
import { CommandTemplate } from './protocol';
import { Logger } from './transport';

export interface TreeState {
  /** What we believe the tree's power state is (the tree cannot report it). */
  power: boolean;
  /** Last selected mode id, or null if unknown. */
  mode: string | null;
}

export interface SendOptions {
  /** Broadcast length for this command instead of the transmitter's default. */
  burstMs?: number;
}

export interface Sender {
  send(template: CommandTemplate, label?: string, options?: SendOptions): Promise<void>;
}

/** Result of checking the real tree against the state we just set. */
export type VerifyResult = 'match' | 'mismatch' | 'unknown';

/** Checks whether the real tree is in `expected` (e.g. by looking at it through a camera). */
export interface Verifier {
  verify(expected: TreeState): Promise<VerifyResult>;
}

/** Persists TreeState as JSON. */
export class StateStore {
  constructor(
    private readonly file: string,
    private readonly log: Logger,
  ) {}

  async load(): Promise<TreeState> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.file, 'utf8')) as Partial<TreeState>;
      return {
        power: parsed.power === true,
        mode: typeof parsed.mode === 'string' ? parsed.mode : null,
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.log.warn(`could not read ${this.file}: ${(e as Error).message}`);
      }
      return { power: false, mode: null };
    }
  }

  async save(state: TreeState): Promise<void> {
    try {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(state, null, 2));
      await fs.rename(tmp, this.file);
    } catch (e) {
      this.log.warn(`could not save state to ${this.file}: ${(e as Error).message}`);
    }
  }
}

export interface ControllerOptions {
  /**
   * Make power commands independent of the tree's real state. A mode command
   * turns the tree on from off, so "on" sends only a mode and "off" sends a
   * mode (now definitely on) followed by Power (now definitely off). A missed
   * or doubled packet can't leave the tree stuck in the wrong state.
   */
  statelessPower: boolean;
  /** Toggle mode only: send Power before a mode if we believe the tree is off. */
  powerOnBeforeMode: boolean;
  /**
   * Broadcast length of the mode command sent just before Power when turning
   * off. The tree only goes dark once Power starts, so this sets how long Off
   * takes. It only matters if the tree was already off; a verifier corrects
   * a miss.
   */
  leadBurstMs?: number;
  /**
   * With a verifier: when we believe the tree is on, Off sends only Power
   * (instant) and leaves the full sequence for the verifier to use if the
   * belief was wrong. Default true.
   */
  fastOff?: boolean;
  /** Optional check of the real tree after each power/mode change. */
  verifier?: Verifier;
  /** Wait this long after a command before verifying. */
  verifyDelayMs?: number;
  /** How many times to correct a mismatch before giving up. */
  verifyRetries?: number;
}

export const DEFAULT_CONTROLLER_OPTIONS: ControllerOptions = { statelessPower: true, powerOnBeforeMode: true };
export const DEFAULT_VERIFY_DELAY_MS = 4000;
export const DEFAULT_LEAD_BURST_MS = 300;
export const DEFAULT_VERIFY_RETRIES = 1;

/**
 * Owns the believed tree state and turns HomeKit intents into commands. The
 * tree is receive-only, so power is a toggle and state is optimistic.
 * Emits "change" with the new state after every successful update.
 */
export class TreeController extends EventEmitter {
  private state: TreeState = { power: false, mode: null };
  /** Serialises operations so overlapping HomeKit writes can't race on `state`. */
  private queue: Promise<unknown> = Promise.resolve();
  /** Bumped when each power/mode request arrives; a check for an older one is dropped. */
  private generation = 0;
  private verification: Promise<void> = Promise.resolve();

  constructor(
    readonly commands: CommandSet,
    private readonly sender: Sender,
    private readonly store: StateStore | null,
    private readonly log: Logger,
    private readonly options: ControllerOptions = DEFAULT_CONTROLLER_OPTIONS,
  ) {
    super();
  }

  async init(): Promise<void> {
    if (this.store) {
      this.state = await this.store.load();
    }
    if (this.state.mode && !this.commands.modes.some((m) => m.id === this.state.mode)) {
      this.state.mode = null;
    }
  }

  get current(): Readonly<TreeState> {
    return this.state;
  }

  isModeActive(id: string): boolean {
    return this.state.power && this.state.mode === id;
  }

  private async commit(patch: Partial<TreeState>): Promise<void> {
    this.state = { ...this.state, ...patch };
    this.emit('change', this.state);
    await this.store?.save(this.state);
  }

  private async send(cmd: Command, options?: SendOptions): Promise<void> {
    await this.sender.send(cmd, cmd.name, options);
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** The mode to (re)send when only power was requested. */
  private currentOrDefaultMode(): Command | undefined {
    const modes = this.commands.modes;
    return modes.find((m) => m.id === this.state.mode) ?? modes[0];
  }

  setPower(on: boolean): Promise<void> {
    const gen = ++this.generation; // cancels any pending check right away
    return this.exclusive(async () => {
      if (this.superseded(gen)) {
        return;
      }
      const mode = this.options.statelessPower ? this.currentOrDefaultMode() : undefined;
      if (mode) {
        // On: a mode command turns the tree on from either state.
        // Off: the mode first (now definitely on), then Power (now off).
        const sequence = async () => {
          if (on) {
            await this.send(mode);
            return;
          }
          await this.send(mode, { burstMs: this.options.leadBurstMs ?? DEFAULT_LEAD_BURST_MS });
          await this.send(this.commands.power);
        };
        // Fast off: if we believe the tree is on and a verifier is watching,
        // send only Power so the tree goes dark at once. If the belief was
        // wrong, the check sees it and the full sequence corrects it.
        const fast = !on && this.state.power && !!this.options.verifier && this.options.fastOff !== false;
        this.log.info(on ? `turning tree on: ${mode.name}` : `turning tree off (last mode: ${mode.name})`);
        await this.optimistic({ power: on, mode: mode.id }, () => (fast ? this.send(this.commands.power) : sequence()));
        this.scheduleVerify(gen, sequence);
        return;
      }
      if (on === this.state.power) {
        this.log.debug(`power already ${on ? 'on' : 'off'}; not toggling`);
        return;
      }
      this.log.info(`turning tree ${on ? 'on' : 'off'}`);
      await this.optimistic({ power: on }, () => this.send(this.commands.power));
      this.scheduleVerify(gen);
    });
  }

  selectMode(id: string): Promise<void> {
    const gen = ++this.generation;
    return this.exclusive(async () => {
      if (this.superseded(gen)) {
        return;
      }
      const mode = this.commands.modes.find((m) => m.id === id);
      if (!mode) {
        throw new Error(`unknown mode "${id}"`);
      }
      const powerFirst = !this.options.statelessPower && !this.state.power && this.options.powerOnBeforeMode;
      this.log.info(powerFirst ? `tree is off; turning it on first, then mode: ${mode.name}` : `mode: ${mode.name}`);
      await this.optimistic({ power: true, mode: id }, async () => {
        if (powerFirst) {
          await this.send(this.commands.power);
        }
        await this.send(mode);
      });
      this.scheduleVerify(gen, () => this.send(mode));
    });
  }

  /**
   * Show the new state right away (HomeKit reflects it as soon as the request
   * is accepted), then send; if sending fails, put the old state back.
   */
  private async optimistic(patch: Partial<TreeState>, send: () => Promise<void>): Promise<void> {
    const before = { ...this.state };
    await this.commit(patch);
    try {
      await send();
    } catch (e) {
      await this.commit(before);
      throw e;
    }
  }

  /**
   * A newer power/mode request arrived while this one waited in the queue.
   * Every request sets a complete end state, so only the newest needs
   * sending; skipping the rest stops a burst of taps from flickering the tree.
   */
  private superseded(gen: number): boolean {
    if (gen === this.generation) {
      return false;
    }
    this.log.debug('skipping a request that a newer one replaced');
    return true;
  }

  /** Resolves once any pending verification (and its corrections) has finished. */
  settled(): Promise<void> {
    return this.verification;
  }

  /**
   * After a power/mode change, check the real tree and correct it on a
   * mismatch. `resend` repeats a sequence that is safe to repeat (stateless
   * power); without it a mismatch can only mean the power toggle was missed,
   * so one Power toggle brings the tree back in line.
   */
  private scheduleVerify(gen: number, resend?: () => Promise<void>): void {
    const verifier = this.options.verifier;
    if (!verifier || gen !== this.generation) {
      // No verifier, or a newer request arrived while this one was sending:
      // only the newest request gets checked.
      return;
    }
    const delay = this.options.verifyDelayMs ?? DEFAULT_VERIFY_DELAY_MS;
    const retries = this.options.verifyRetries ?? DEFAULT_VERIFY_RETRIES;
    const sleep = () => new Promise((r) => setTimeout(r, delay));
    this.verification = (async () => {
      for (let attempt = 0; ; attempt++) {
        await sleep();
        if (gen !== this.generation) {
          return;
        }
        const expected = { ...this.state };
        const want = expected.power ? 'on' : 'off';
        let result: VerifyResult;
        try {
          result = await verifier.verify(expected);
        } catch (e) {
          this.log.warn(`verify: check failed (${(e as Error).message})`);
          return;
        }
        if (gen !== this.generation) {
          return;
        }
        if (result === 'match') {
          this.log.info(`verify: tree is ${want}${attempt ? ` after ${attempt} correction${attempt > 1 ? 's' : ''}` : ''}`);
          return;
        }
        if (result === 'unknown') {
          this.log.warn(`verify: couldn't tell whether the tree is ${want}`);
          return;
        }
        if (attempt >= retries) {
          this.log.error(`verify: tree still isn't ${want} after ${retries} correction${retries === 1 ? '' : 's'}; giving up`);
          return;
        }
        this.log.warn(`verify: tree isn't ${want}; re-sending`);
        try {
          await this.exclusive(async () => {
            if (gen !== this.generation) {
              return;
            }
            await (resend ? resend() : this.send(this.commands.power));
          });
        } catch (e) {
          this.log.error(`verify: correction failed (${(e as Error).message})`);
          return;
        }
      }
    })();
  }

  press(id: string): Promise<void> {
    return this.exclusive(async () => {
      const button = this.commands.buttons.find((b) => b.id === id);
      if (!button) {
        throw new Error(`unknown button "${id}"`);
      }
      this.log.info(`button: ${button.name}`);
      await this.send(button);
    });
  }

  /**
   * Send a power toggle without changing the believed state. Used to bring
   * the real tree back in line when HomeKit and the tree disagree.
   */
  resyncToggle(): Promise<void> {
    return this.exclusive(async () => {
      this.log.info('sending power toggle (state resync, HomeKit state unchanged)');
      await this.send(this.commands.power);
    });
  }

  /** Correct the believed state without sending anything. */
  assume(patch: Partial<TreeState>): Promise<void> {
    return this.exclusive(() => this.commit(patch));
  }
}
