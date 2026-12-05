/**
 * Pure HCI command builders and event parsing (no I/O), shared by the
 * raw-socket and hcitool transports and by the learn tool.
 */

export const HCI_COMMAND_PKT = 0x01;
export const HCI_EVENT_PKT = 0x04;
export const EVT_CMD_COMPLETE = 0x0e;
export const EVT_CMD_STATUS = 0x0f;
export const EVT_LE_META = 0x3e;
export const LE_ADVERTISING_REPORT = 0x02;
export const LE_EXTENDED_ADVERTISING_REPORT = 0x0d;

export const OGF_LE = 0x08;

export const OCF = {
  SET_ADV_PARAMS: 0x0006,
  SET_ADV_DATA: 0x0008,
  SET_ADV_ENABLE: 0x000a,
  SET_EXT_ADV_PARAMS: 0x0036,
  SET_EXT_ADV_DATA: 0x0037,
  SET_EXT_ADV_ENABLE: 0x0039,
  REMOVE_ADV_SET: 0x003c,
} as const;

export const HCI_STATUS = {
  SUCCESS: 0x00,
  UNKNOWN_COMMAND: 0x01,
  COMMAND_DISALLOWED: 0x0c,
  INVALID_PARAMETERS: 0x12,
  UNKNOWN_ADV_ID: 0x42,
} as const;

export function opcode(ogf: number, ocf: number): number {
  return ((ogf & 0x3f) << 10) | (ocf & 0x3ff);
}

export interface HciCommand {
  ogf: number;
  ocf: number;
  params: Uint8Array;
  /** Human-readable name for logs/errors. */
  name: string;
  /** Statuses that are not errors for this command. */
  okStatuses?: number[];
}

/** Serialise a command as an HCI packet (type byte included). */
export function encodeCommandPacket(cmd: HciCommand): Buffer {
  const op = opcode(cmd.ogf, cmd.ocf);
  const buf = Buffer.alloc(4 + cmd.params.length);
  buf[0] = HCI_COMMAND_PKT;
  buf.writeUInt16LE(op, 1);
  buf[3] = cmd.params.length;
  Buffer.from(cmd.params).copy(buf, 4);
  return buf;
}

export interface AdvertisingOptions {
  /** Advertising interval in ms (min/max). Non-connectable minimum is 20 ms. */
  intervalMs: number;
  /** Bitmask: 1 = ch37, 2 = ch38, 4 = ch39. */
  channelMap: number;
}

export const DEFAULT_ADV_OPTIONS: AdvertisingOptions = { intervalMs: 20, channelMap: 0x07 };

/**
 * Before Bluetooth 5.0, non-connectable advertising needed an interval of at
 * least 100 ms. Some controllers still enforce that (the Raspberry Pi 4's
 * Cypress chip returns "invalid parameters" for 20 ms).
 */
export const PRE_BT5_MIN_INTERVAL_MS = 100;

function intervalUnits(ms: number): number {
  // 0.625 ms units, spec range 0x0020 (20 ms) .. 0x4000 (10.24 s).
  return Math.min(0x4000, Math.max(0x20, Math.round(ms / 0.625)));
}

function adv(name: string, ocf: number, params: number[] | Uint8Array, okStatuses?: number[]): HciCommand {
  return { ogf: OGF_LE, ocf, params: Uint8Array.from(params), name, okStatuses };
}

// --- Legacy advertising --------------------------------------------------

export function legacySetParams(opts: AdvertisingOptions): HciCommand {
  const min = intervalUnits(opts.intervalMs);
  const max = Math.min(0x4000, min + 0x10);
  return adv('LE Set Advertising Parameters', OCF.SET_ADV_PARAMS, [
    min & 0xff, min >> 8,
    max & 0xff, max >> 8,
    0x03, // ADV_NONCONN_IND
    0x00, // own address: public
    0x00, // peer address type
    0, 0, 0, 0, 0, 0, // peer address
    opts.channelMap & 0x07,
    0x00, // filter policy: none
  ]);
}

export function legacySetData(data: Uint8Array): HciCommand {
  if (data.length > 31) {
    throw new Error(`advertising data too long (${data.length} > 31)`);
  }
  const params = new Uint8Array(32);
  params[0] = data.length;
  params.set(data, 1);
  return adv('LE Set Advertising Data', OCF.SET_ADV_DATA, params);
}

export function legacySetEnable(enable: boolean): HciCommand {
  // Disabling when already disabled is allowed by spec, but some controllers
  // return Command Disallowed; that is harmless.
  return adv(
    `LE Set Advertising Enable (${enable ? 'on' : 'off'})`,
    OCF.SET_ADV_ENABLE,
    [enable ? 1 : 0],
    enable ? undefined : [HCI_STATUS.COMMAND_DISALLOWED],
  );
}

// --- Extended advertising (for controllers where the kernel already uses
// --- the extended command set and legacy commands are disallowed) --------

/** Advertising set handle we use. Kernel instances use small numbers. */
export const EXT_ADV_HANDLE = 0xe0;

export function extSetParams(opts: AdvertisingOptions, handle = EXT_ADV_HANDLE): HciCommand {
  const min = intervalUnits(opts.intervalMs);
  const max = Math.min(0x4000, min + 0x10);
  return adv('LE Set Extended Advertising Parameters', OCF.SET_EXT_ADV_PARAMS, [
    handle,
    0x10, 0x00, // properties: legacy PDU, non-connectable, non-scannable (ADV_NONCONN_IND)
    min & 0xff, (min >> 8) & 0xff, 0x00,
    max & 0xff, (max >> 8) & 0xff, 0x00,
    opts.channelMap & 0x07,
    0x00, // own address: public
    0x00, // peer address type
    0, 0, 0, 0, 0, 0, // peer address
    0x00, // filter policy
    0x7f, // tx power: no preference
    0x01, // primary PHY: LE 1M
    0x00, // secondary max skip
    0x01, // secondary PHY: LE 1M
    0x00, // SID
    0x00, // scan request notifications off
  ]);
}

export function extSetData(data: Uint8Array, handle = EXT_ADV_HANDLE): HciCommand {
  if (data.length > 31) {
    throw new Error(`advertising data too long for a legacy PDU (${data.length} > 31)`);
  }
  return adv('LE Set Extended Advertising Data', OCF.SET_EXT_ADV_DATA, [
    handle,
    0x03, // operation: complete data
    0x01, // fragmentation: controller should not fragment
    data.length,
    ...data,
  ]);
}

export function extSetEnable(enable: boolean, handle = EXT_ADV_HANDLE): HciCommand {
  return adv(
    `LE Set Extended Advertising Enable (${enable ? 'on' : 'off'})`,
    OCF.SET_EXT_ADV_ENABLE,
    [enable ? 1 : 0, 0x01, handle, 0x00, 0x00, 0x00],
    enable ? undefined : [HCI_STATUS.COMMAND_DISALLOWED, HCI_STATUS.UNKNOWN_ADV_ID],
  );
}

export function extRemoveSet(handle = EXT_ADV_HANDLE): HciCommand {
  return adv('LE Remove Advertising Set', OCF.REMOVE_ADV_SET, [handle], [
    HCI_STATUS.UNKNOWN_ADV_ID,
    HCI_STATUS.COMMAND_DISALLOWED,
  ]);
}

// --- Events ----------------------------------------------------------------

export interface CommandResult {
  opcode: number;
  status: number;
}

/**
 * Parse a Command Complete / Command Status event (packet type byte included).
 * Returns null for any other packet.
 */
export function parseCommandResult(pkt: Uint8Array): CommandResult | null {
  if (pkt.length < 3 || pkt[0] !== HCI_EVENT_PKT) {
    return null;
  }
  const evt = pkt[1];
  if (evt === EVT_CMD_COMPLETE && pkt.length >= 7) {
    // 04 0e plen ncmd op_lo op_hi status ...
    return { opcode: pkt[4] | (pkt[5] << 8), status: pkt[6] };
  }
  if (evt === EVT_CMD_STATUS && pkt.length >= 7) {
    // 04 0f plen status ncmd op_lo op_hi
    return { opcode: pkt[5] | (pkt[6] << 8), status: pkt[3] };
  }
  return null;
}

export interface AdvertisingReport {
  address: string;
  /** Raw AD structures exactly as received. */
  data: Uint8Array;
  rssi: number;
  /** True if received as a legacy PDU (AD data starts at PDU offset 8). */
  legacy: boolean;
}

function formatAddress(bytes: Uint8Array): string {
  return Array.from(bytes)
    .reverse()
    .map((b) => b.toString(16).padStart(2, '0'))
    .join(':')
    .toUpperCase();
}

/** Parse LE (Extended) Advertising Report meta events. */
export function parseAdvertisingReports(pkt: Uint8Array): AdvertisingReport[] {
  if (pkt.length < 5 || pkt[0] !== HCI_EVENT_PKT || pkt[1] !== EVT_LE_META) {
    return [];
  }
  const sub = pkt[3];
  const reports: AdvertisingReport[] = [];
  let p = 5;
  const count = pkt[4];
  try {
    if (sub === LE_ADVERTISING_REPORT) {
      for (let i = 0; i < count && p < pkt.length; i++) {
        // event type(1) addr type(1) addr(6) len(1) data rssi(1)
        const address = formatAddress(pkt.slice(p + 2, p + 8));
        const len = pkt[p + 8];
        const data = pkt.slice(p + 9, p + 9 + len);
        const rssi = (pkt[p + 9 + len] << 24) >> 24;
        if (data.length === len) {
          reports.push({ address, data, rssi, legacy: true });
        }
        p += 10 + len;
      }
    } else if (sub === LE_EXTENDED_ADVERTISING_REPORT) {
      for (let i = 0; i < count && p < pkt.length; i++) {
        // event type(2) addr type(1) addr(6) phy1 phy2 sid txpwr rssi(1) interval(2) daddr type(1) daddr(6) len(1) data
        const eventType = pkt[p] | (pkt[p + 1] << 8);
        const address = formatAddress(pkt.slice(p + 3, p + 9));
        const rssi = (pkt[p + 13] << 24) >> 24;
        const len = pkt[p + 23];
        const data = pkt.slice(p + 24, p + 24 + len);
        if (data.length === len) {
          reports.push({ address, data, rssi, legacy: (eventType & 0x10) !== 0 });
        }
        p += 24 + len;
      }
    }
  } catch {
    // malformed event; return what we have
  }
  return reports;
}

/**
 * HCI socket filter (struct hci_ufilter): event packets, all event codes,
 * any opcode. The struct is 14 bytes of fields padded to 16; Linux >= 6.10
 * rejects anything shorter than sizeof(struct hci_ufilter) with EINVAL.
 */
export function eventFilter(): Buffer {
  const filter = Buffer.alloc(16);
  filter.writeUInt32LE(1 << HCI_EVENT_PKT, 0);
  filter.writeUInt32LE(0xffffffff, 4);
  filter.writeUInt32LE(0xffffffff, 8);
  filter.writeUInt16LE(0, 12);
  return filter;
}
