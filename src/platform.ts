import * as path from 'node:path';
import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory } from 'homebridge';
import { SwitchTreeAccessory, TelevisionTreeAccessory } from './accessories';
import { resolveCommands } from './commands';
import { StateStore, TreeController } from './controller';
import { LedupPlatformConfig, PLATFORM_NAME, PLUGIN_NAME } from './settings';
import { DEFAULT_TRANSMITTER_OPTIONS, Transmitter } from './transmitter';
import { openTransport } from './transport';
import { CommandVerifier } from './verify';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const VERSION: string = require('../../package.json').version;

export class LedupPlatform implements DynamicPlatformPlugin {
  private readonly cached: PlatformAccessory[] = [];
  private readonly transmitter: Transmitter;
  private readonly controller: TreeController;
  private readonly config: LedupPlatformConfig;

  constructor(
    private readonly log: Logging,
    config: LedupPlatformConfig,
    private readonly api: API,
  ) {
    this.config = config ?? ({ platform: PLATFORM_NAME } as LedupPlatformConfig);

    const commands = resolveCommands(this.config.customCommands, this.config.hiddenModes);
    commands.errors.forEach((e) => this.log.error(e));
    commands.warnings.forEach((w) => this.log.warn(w));

    this.transmitter = new Transmitter(
      () =>
        openTransport(
          {
            transport: this.config.transport,
            hciDevice: this.config.hciDevice,
            useSudo: this.config.useSudo,
            advertisingIntervalMs: this.config.advertisingIntervalMs,
            channel37Only: this.config.channel37Only,
          },
          this.log,
        ),
      this.log,
      {
        burstMs: clamp(this.config.burstMs ?? DEFAULT_TRANSMITTER_OPTIONS.burstMs, 100, 3000),
        gapMs: DEFAULT_TRANSMITTER_OPTIONS.gapMs,
      },
    );

    const store = new StateStore(path.join(api.user.storagePath(), 'homebridge-ledup', 'state.json'), this.log);
    const verifyCommand = (this.config.verifyCommand ?? '').trim();
    this.controller = new TreeController(commands, this.transmitter, store, this.log, {
      statelessPower: this.config.statelessPower !== false,
      powerOnBeforeMode: this.config.powerOnBeforeMode !== false,
      verifier: verifyCommand
        ? new CommandVerifier(verifyCommand, this.log, clamp(this.config.verifyTimeoutMs ?? 30000, 1000, 120000))
        : undefined,
      leadBurstMs: clamp(this.config.leadBurstMs ?? 300, 100, 3000),
      fastOff: this.config.fastOff !== false,
      verifyDelayMs: clamp(this.config.verifyDelayMs ?? 4000, 0, 60000),
      verifyRetries: clamp(this.config.verifyRetries ?? 1, 0, 5),
    });
    if (verifyCommand) {
      this.log.info(`verifying each command with: ${verifyCommand}`);
    }

    api.on('didFinishLaunching', () => {
      this.launch().catch((e) => this.log.error(`startup failed: ${(e as Error).stack ?? e}`));
    });
    api.on('shutdown', () => {
      void this.transmitter.close();
    });
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.cached.push(accessory);
  }

  private async launch(): Promise<void> {
    await this.controller.init();
    const name = (this.config.name ?? '').trim() || 'Christmas Tree';
    const presentation = this.config.presentation === 'television' ? 'television' : 'switches';
    const { uuid, Categories } = this.api.hap;

    if (presentation === 'switches') {
      const id = uuid.generate(`${PLUGIN_NAME}:tree`);
      const stale = this.cached.filter((a) => a.UUID !== id);
      if (stale.length) {
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
      }
      let accessory = this.cached.find((a) => a.UUID === id);
      const isNew = !accessory;
      if (!accessory) {
        accessory = new this.api.platformAccessory(name, id, Categories.SWITCH);
      }
      new SwitchTreeAccessory(this.api, accessory, this.controller, this.log, !!this.config.showResyncButton, VERSION).setup();
      if (isNew) {
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      } else {
        this.api.updatePlatformAccessories([accessory]);
      }
    } else if (this.config.publishExternally === false) {
      // Bridged TV: shows up under the bridge with no separate pairing.
      // HomeKit supports only one TV-type accessory per bridge.
      const id = uuid.generate(`${PLUGIN_NAME}:television-bridged`);
      const stale = this.cached.filter((a) => a.UUID !== id);
      if (stale.length) {
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
      }
      let accessory = this.cached.find((a) => a.UUID === id);
      const isNew = !accessory;
      if (!accessory) {
        accessory = new this.api.platformAccessory(name, id, Categories.TELEVISION);
      }
      new TelevisionTreeAccessory(this.api, accessory, this.controller, this.log, !!this.config.showResyncButton, VERSION).setup(name);
      if (isNew) {
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      } else {
        this.api.updatePlatformAccessories([accessory]);
      }
      this.log.info(`"${name}" is on the bridge as a TV-style accessory (only one TV accessory per bridge is supported).`);
    } else {
      if (this.cached.length) {
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, this.cached);
      }
      const accessory = new this.api.platformAccessory(name, uuid.generate(`${PLUGIN_NAME}:television`), Categories.TELEVISION);
      new TelevisionTreeAccessory(this.api, accessory, this.controller, this.log, !!this.config.showResyncButton, VERSION).setup(name);
      this.api.publishExternalAccessories(PLUGIN_NAME, [accessory]);
      this.log.info(
        `"${name}" is published as a separate (external) accessory. Add it in the Home app with ` +
          '"Add Accessory" → "More options…" using the bridge setup code, or set "publishExternally": false to keep it on the bridge.',
      );
    }

    const { modes, buttons } = this.controller.commands;
    this.log.info(`ready: ${modes.length} modes (${modes.map((m) => m.name).join(', ')})${buttons.length ? `, ${buttons.length} buttons` : ''}`);

    // Open the transport now so permission problems show up at startup, not on first tap.
    try {
      await this.transmitter.warmUp();
    } catch (e) {
      this.log.error(`Bluetooth transport not available yet: ${(e as Error).message}`);
    }
  }
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Number.isFinite(n) ? n : min));
}
