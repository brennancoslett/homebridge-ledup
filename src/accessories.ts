import type { API, CharacteristicValue, PlatformAccessory, Service } from 'homebridge';
import type { Command } from './commands';
import type { TreeController } from './controller';
import type { Logger } from './transport';

const MOMENTARY_RESET_MS = 600;
export const RESYNC_SUBTYPE = 'button.resync';

/** Shared helpers for both presentations. */
abstract class TreeAccessoryBase {
  protected readonly hap: API['hap'];
  protected readonly usedServices = new Set<Service>();

  constructor(
    protected readonly api: API,
    protected readonly accessory: PlatformAccessory,
    protected readonly controller: TreeController,
    protected readonly log: Logger,
    protected readonly showResyncButton: boolean,
    version: string,
  ) {
    this.hap = api.hap;
    const { Characteristic, Service } = this.hap;
    const info = accessory.getService(Service.AccessoryInformation) ?? accessory.addService(Service.AccessoryInformation);
    info
      .setCharacteristic(Characteristic.Manufacturer, 'LEDUP')
      .setCharacteristic(Characteristic.Model, 'LEDUP Bluetooth Tree')
      .setCharacteristic(Characteristic.SerialNumber, 'LEDUP-BLE-ADV')
      .setCharacteristic(Characteristic.FirmwareRevision, version);
    this.usedServices.add(info);
  }

  /**
   * Run a command without making HomeKit wait for the broadcast to finish, so
   * the Home app responds instantly. A failure is logged; the controller
   * restores the previous state, which flips the tile back.
   */
  protected inBackground(action: Promise<void>): void {
    action.catch((e: unknown) => this.log.error(`command failed: ${(e as Error).message}`));
  }

  protected commFailure(e: unknown): Error {
    this.log.error(`command failed: ${(e as Error).message}`);
    return new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  protected switchService(subtype: string, name: string): Service {
    const { Characteristic, Service } = this.hap;
    const service = this.accessory.getServiceById(Service.Switch, subtype) ?? this.accessory.addService(Service.Switch, name, subtype);
    service.setCharacteristic(Characteristic.Name, name);
    if (!service.testCharacteristic(Characteristic.ConfiguredName)) {
      service.addOptionalCharacteristic(Characteristic.ConfiguredName);
    }
    // Only seed ConfiguredName on creation so renames in the Home app stick.
    if (!service.getCharacteristic(Characteristic.ConfiguredName).value) {
      service.setCharacteristic(Characteristic.ConfiguredName, name);
    }
    this.usedServices.add(service);
    return service;
  }

  /** A switch that runs `action` when turned on, then flips back off. */
  protected momentary(subtype: string, name: string, action: () => Promise<void>): Service {
    const { Characteristic } = this.hap;
    const service = this.switchService(subtype, name);
    const on = service.getCharacteristic(Characteristic.On);
    on.onGet(() => false);
    on.onSet(async (value: CharacteristicValue) => {
      if (!value) {
        return;
      }
      try {
        await action();
      } catch (e) {
        throw this.commFailure(e);
      } finally {
        setTimeout(() => on.updateValue(false), MOMENTARY_RESET_MS);
      }
    });
    return service;
  }

  protected addButtons(): void {
    for (const button of this.controller.commands.buttons) {
      this.momentary(`button.${button.id}`, button.name, () => this.controller.press(button.id));
    }
    if (this.showResyncButton) {
      this.momentary(RESYNC_SUBTYPE, 'Power Toggle', () => this.controller.resyncToggle());
    }
  }

  /** Remove services left over from an older configuration. */
  protected pruneServices(): void {
    for (const service of [...this.accessory.services]) {
      if (!this.usedServices.has(service)) {
        this.log.debug(`removing stale service ${service.displayName} (${service.subtype ?? 'primary'})`);
        this.accessory.removeService(service);
      }
    }
  }
}

/**
 * Bridged accessory: a "Power" switch plus one switch per mode that behave
 * like radio buttons, plus momentary switches for custom buttons.
 */
export class SwitchTreeAccessory extends TreeAccessoryBase {
  private power!: Service;
  private readonly modeServices = new Map<string, Service>();

  setup(): void {
    const { Characteristic } = this.hap;
    this.power = this.switchService('power', 'Power');
    this.power.setPrimaryService(true);
    this.power
      .getCharacteristic(Characteristic.On)
      .onGet(() => this.controller.current.power)
      .onSet((value: CharacteristicValue) => {
        this.inBackground(this.controller.setPower(Boolean(value)));
      });

    for (const mode of this.controller.commands.modes) {
      this.addMode(mode);
    }
    this.addButtons();
    this.pruneServices();

    this.controller.on('change', () => this.refresh());
  }

  private addMode(mode: Command): void {
    const { Characteristic } = this.hap;
    const service = this.switchService(`mode.${mode.id}`, mode.name);
    this.modeServices.set(mode.id, service);
    service
      .getCharacteristic(Characteristic.On)
      .onGet(() => this.controller.isModeActive(mode.id))
      .onSet((value: CharacteristicValue) => {
        if (value) {
          this.inBackground(this.controller.selectMode(mode.id));
        } else if (this.controller.isModeActive(mode.id)) {
          // Turning off the active mode turns the tree off.
          this.inBackground(this.controller.setPower(false));
        } else {
          setTimeout(() => this.refresh(), 0);
        }
      });
  }

  private refresh(): void {
    const { Characteristic } = this.hap;
    this.power.updateCharacteristic(Characteristic.On, this.controller.current.power);
    for (const [id, service] of this.modeServices) {
      service.updateCharacteristic(Characteristic.On, this.controller.isModeActive(id));
    }
  }
}

/**
 * External "television" accessory: Active = power, inputs = modes. The Home
 * app shows the modes as a picker. Must be added to Home separately.
 */
export class TelevisionTreeAccessory extends TreeAccessoryBase {
  private tv!: Service;

  setup(name: string): void {
    const { Characteristic, Service } = this.hap;
    const modes = this.controller.commands.modes;

    this.tv = this.accessory.getService(Service.Television) ?? this.accessory.addService(Service.Television, name);
    this.usedServices.add(this.tv);
    this.tv
      .setCharacteristic(Characteristic.ConfiguredName, name)
      .setCharacteristic(Characteristic.SleepDiscoveryMode, Characteristic.SleepDiscoveryMode.ALWAYS_DISCOVERABLE);
    this.tv.setPrimaryService(true);

    this.tv
      .getCharacteristic(Characteristic.Active)
      .onGet(() => (this.controller.current.power ? Characteristic.Active.ACTIVE : Characteristic.Active.INACTIVE))
      .onSet((value: CharacteristicValue) => {
        this.inBackground(this.controller.setPower(value === Characteristic.Active.ACTIVE));
      });

    this.tv
      .getCharacteristic(Characteristic.ActiveIdentifier)
      .onGet(() => this.activeIdentifier())
      .onSet((value: CharacteristicValue) => {
        const mode = modes[Number(value) - 1];
        if (mode) {
          this.inBackground(this.controller.selectMode(mode.id));
        }
      });

    // Required by iOS for TV accessories; the tree has nothing to map it to.
    this.tv.getCharacteristic(Characteristic.RemoteKey).onSet(() => undefined);

    modes.forEach((mode, i) => {
      const subtype = `input.${mode.id}`;
      const input =
        this.accessory.getServiceById(Service.InputSource, subtype) ??
        this.accessory.addService(Service.InputSource, mode.name, subtype);
      input
        .setCharacteristic(Characteristic.Identifier, i + 1)
        .setCharacteristic(Characteristic.Name, mode.name)
        .setCharacteristic(Characteristic.ConfiguredName, mode.name)
        .setCharacteristic(Characteristic.IsConfigured, Characteristic.IsConfigured.CONFIGURED)
        .setCharacteristic(Characteristic.InputSourceType, Characteristic.InputSourceType.OTHER)
        .setCharacteristic(Characteristic.CurrentVisibilityState, Characteristic.CurrentVisibilityState.SHOWN);
      this.tv.addLinkedService(input);
      this.usedServices.add(input);
    });

    this.addButtons();
    this.pruneServices();

    this.controller.on('change', () => {
      this.tv.updateCharacteristic(
        Characteristic.Active,
        this.controller.current.power ? Characteristic.Active.ACTIVE : Characteristic.Active.INACTIVE,
      );
      this.tv.updateCharacteristic(Characteristic.ActiveIdentifier, this.activeIdentifier());
    });
  }

  private activeIdentifier(): number {
    const i = this.controller.commands.modes.findIndex((m) => m.id === this.controller.current.mode);
    return i >= 0 ? i + 1 : 1;
  }
}
