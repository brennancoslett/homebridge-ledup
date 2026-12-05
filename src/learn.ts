/**
 * "Learn" mode: listen for the LEDUP app's broadcasts and decode them, so
 * buttons that are not built in (other effects, brightness, timer, ...) can
 * be added as custom commands.
 *
 * Two sources are used together:
 *   - BlueZ over D-Bus to start an LE scan with duplicate reporting on
 *     (and, as a fallback, the parsed ManufacturerData / UUIDs it reports);
 *   - a raw HCI socket to see the exact advertising bytes (preferred,
 *     because the frame can only be decoded at its true PDU position).
 */
import { DecodedFrame, decodeAdvertisingData, decodeAny, toHex } from './protocol';
import { AdvertisingReport, eventFilter, parseAdvertisingReports } from './transport/hci';
import { Logger, explainSocketError, loadHciSocket } from './transport';

export interface LearnedFrame extends DecodedFrame {
  source: 'hci' | 'dbus';
  address: string;
  rssi?: number;
}

export interface LearnOptions {
  hciDevice: number;
  /** Skip the raw socket and rely on BlueZ properties only. */
  dbusOnly?: boolean;
  onFrame: (frame: LearnedFrame) => void;
  log: Logger;
}

export interface LearnSession {
  stop(): Promise<void>;
  /** Which sources ended up working. */
  sources: string[];
  /** Advertisements seen (any device), per source — 0 means scanning isn't working. */
  stats: { hci: number; dbus: number };
}

const stats = { hci: 0, dbus: 0 };

/** Convert a BlueZ UUID string to its on-air (little-endian) bytes. */
export function uuidToAirBytes(uuid: string): Uint8Array | null {
  const hex = uuid.replace(/-/g, '');
  if (!/^[0-9a-f]{32}$/i.test(hex)) {
    return null;
  }
  const bytes = Uint8Array.from(hex.match(/../g)!.map((h) => parseInt(h, 16)));
  return bytes.reverse();
}

/** Try to decode a frame out of an HCI advertising report. */
export function decodeReport(report: AdvertisingReport): DecodedFrame | null {
  return report.legacy ? decodeAdvertisingData(report.data) : decodeAny(report.data);
}

async function startHci(opts: LearnOptions): Promise<() => void> {
  const Ctor = loadHciSocket();
  const socket = new Ctor();
  socket.on('data', (pkt: Buffer) => {
    for (const report of parseAdvertisingReports(pkt)) {
      stats.hci++;
      const frame = decodeReport(report);
      if (frame) {
        opts.onFrame({ ...frame, source: 'hci', address: report.address, rssi: report.rssi });
      }
    }
  });
  socket.on('error', (e: NodeJS.ErrnoException) => opts.log.error(`HCI socket: ${explainSocketError(e, opts.hciDevice).message}`));
  try {
    socket.bindRaw(opts.hciDevice);
    socket.setFilter(eventFilter());
    socket.start();
  } catch (e) {
    throw explainSocketError(e, opts.hciDevice);
  }
  return () => {
    try {
      socket.stop();
    } catch {
      // ignore
    }
  };
}

interface DbusVariant {
  signature: string;
  value: unknown;
}

function handleDeviceProps(path: string, props: Record<string, DbusVariant>, opts: LearnOptions): void {
  stats.dbus++;
  const address = path.split('/').pop()?.replace(/^dev_/, '').replace(/_/g, ':') ?? path;
  const candidates: Uint8Array[] = [];
  const mfg = props.ManufacturerData?.value as Record<string, DbusVariant> | undefined;
  if (mfg) {
    for (const [company, v] of Object.entries(mfg)) {
      const id = Number(company);
      const data = Uint8Array.from(v.value as Buffer);
      candidates.push(Uint8Array.from([id & 0xff, id >> 8, ...data]));
    }
  }
  const uuids = props.UUIDs?.value as string[] | undefined;
  for (const u of uuids ?? []) {
    const bytes = uuidToAirBytes(u);
    if (bytes) {
      candidates.push(bytes);
    }
  }
  for (const bytes of candidates) {
    const frame = decodeAny(bytes);
    if (frame) {
      opts.onFrame({ ...frame, source: 'dbus', address });
    }
  }
}

async function startDbus(opts: LearnOptions, watchProperties: boolean): Promise<() => Promise<void>> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const dbus = require('dbus-next') as typeof import('dbus-next');
  const bus = dbus.systemBus();
  const adapterPath = `/org/bluez/hci${opts.hciDevice}`;
  const obj = await bus.getProxyObject('org.bluez', adapterPath);
  const adapter = obj.getInterface('org.bluez.Adapter1');

  if (watchProperties) {
    const rules = [
      "type='signal',sender='org.bluez',interface='org.freedesktop.DBus.Properties',member='PropertiesChanged'",
      "type='signal',sender='org.bluez',interface='org.freedesktop.DBus.ObjectManager',member='InterfacesAdded'",
    ];
    for (const rule of rules) {
      await bus.call(
        new dbus.Message({
          destination: 'org.freedesktop.DBus',
          path: '/org/freedesktop/DBus',
          interface: 'org.freedesktop.DBus',
          member: 'AddMatch',
          signature: 's',
          body: [rule],
        }),
      );
    }
    bus.on('message', (msg) => {
      try {
        if (msg.member === 'PropertiesChanged' && msg.body?.[0] === 'org.bluez.Device1') {
          handleDeviceProps(msg.path, msg.body[1], opts);
        } else if (msg.member === 'InterfacesAdded') {
          const dev = msg.body?.[1]?.['org.bluez.Device1'];
          if (dev) {
            handleDeviceProps(msg.body[0], dev, opts);
          }
        }
      } catch (e) {
        opts.log.debug(`ignoring D-Bus message: ${(e as Error).message}`);
      }
    });
  }

  await adapter.SetDiscoveryFilter({
    Transport: new dbus.Variant('s', 'le'),
    DuplicateData: new dbus.Variant('b', true),
  });
  try {
    await adapter.StartDiscovery();
  } catch (e) {
    // Already discovering (e.g. another client) is fine.
    if (!/InProgress/i.test(String((e as Error).message ?? e))) {
      throw e;
    }
  }
  return async () => {
    try {
      await adapter.StopDiscovery();
    } catch {
      // ignore
    }
    bus.disconnect();
  };
}

export async function startLearning(opts: LearnOptions): Promise<LearnSession> {
  stats.hci = 0;
  stats.dbus = 0;
  const sources: string[] = [];
  let stopHci: (() => void) | undefined;
  let stopDbus: (() => Promise<void>) | undefined;

  if (!opts.dbusOnly) {
    try {
      stopHci = await startHci(opts);
      sources.push('raw HCI');
    } catch (e) {
      opts.log.warn(`raw HCI capture unavailable: ${(e as Error).message}`);
    }
  }
  try {
    // Always watch BlueZ too: without CAP_NET_RAW the raw socket opens fine
    // but the kernel filters out advertising reports, so it may see nothing.
    stopDbus = await startDbus(opts, true);
    sources.push('BlueZ');
  } catch (e) {
    const msg = (e as Error).message ?? String(e);
    if (!stopHci) {
      throw new Error(`could not start a Bluetooth scan through BlueZ: ${msg}`);
    }
    opts.log.warn(
      `could not start a scan through BlueZ (${msg}). Start one yourself in another terminal: ` +
        'bluetoothctl → menu scan → duplicate-data on → back → scan on',
    );
  }

  return {
    sources,
    stats,
    async stop() {
      stopHci?.();
      await stopDbus?.();
    },
  };
}

/** Key identifying "the same button" across repeated presses. */
export function frameSignature(frame: DecodedFrame): string {
  return frame.standardLayout ? `${frame.cmd}:${frame.key}` : toHex(frame.body);
}
