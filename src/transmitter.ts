import { CommandTemplate, buildAdvertisingData, bodyWithCounter, maxCounter, toHex } from './protocol';
import type { SendOptions } from './controller';
import { Logger, Transport } from './transport';

export interface TransmitterOptions {
  /** How long each command is advertised. */
  burstMs: number;
  /** Quiet time between consecutive commands so the receiver sees distinct packets. */
  gapMs: number;
}

export const DEFAULT_TRANSMITTER_OPTIONS: TransmitterOptions = { burstMs: 1000, gapMs: 150 };

/**
 * Serialises commands onto a transport. Each send uses a fresh counter value
 * so the receiver (which ignores repeats of the packet it just acted on)
 * treats it as a new button press.
 */
export class Transmitter {
  private queue: Promise<void> = Promise.resolve();
  private counter: number;
  private transport?: Transport;
  private opening?: Promise<Transport>;

  constructor(
    private readonly openTransport: () => Promise<Transport>,
    private readonly log: Logger,
    private readonly options: TransmitterOptions = DEFAULT_TRANSMITTER_OPTIONS,
    random: () => number = Math.random,
  ) {
    this.counter = Math.floor(random() * 0x40);
  }

  /** Next counter value valid for `template`; never repeats the previous one. */
  nextCounter(template: CommandTemplate): number {
    const limit = maxCounter(template) + 1;
    this.counter = (this.counter + 1) % limit;
    return this.counter;
  }

  private async getTransport(): Promise<Transport> {
    if (this.transport) {
      return this.transport;
    }
    if (!this.opening) {
      this.opening = this.openTransport().then(
        (t) => {
          this.transport = t;
          this.opening = undefined;
          this.log.info(`Bluetooth transport ready (${t.name})`);
          return t;
        },
        (e) => {
          this.opening = undefined;
          throw e;
        },
      );
    }
    return this.opening;
  }

  /** Open the transport ahead of the first command (surfaces permission errors early). */
  async warmUp(): Promise<void> {
    await this.getTransport();
  }

  /** Queue a command. Resolves once it has been fully advertised. */
  send(template: CommandTemplate, label = 'command', options: SendOptions = {}): Promise<void> {
    const job = this.queue.then(async () => {
      const body = bodyWithCounter(template, this.nextCounter(template));
      const adv = buildAdvertisingData(body);
      this.log.debug(`sending ${label}: body ${toHex(body)} adv ${toHex(adv)}`);
      let transport: Transport;
      try {
        transport = await this.getTransport();
        await transport.advertise(adv, options.burstMs ?? this.options.burstMs);
      } catch (e) {
        // Drop the transport so the next command re-opens it (adapter reset, etc).
        await this.reset();
        throw e;
      }
      await new Promise((r) => setTimeout(r, this.options.gapMs));
    });
    // Keep the chain alive regardless of failures.
    this.queue = job.catch(() => undefined);
    return job;
  }

  private async reset(): Promise<void> {
    const t = this.transport;
    this.transport = undefined;
    if (t) {
      await t.close().catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    await this.queue;
    await this.reset();
  }
}
