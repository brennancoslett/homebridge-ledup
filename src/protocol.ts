/**
 * LEDUP tree radio protocol.
 *
 * The tree's controller is not a BLE device. It is a cheap 2.4 GHz receiver
 * (XN297 / BK242x-class) that sits on BLE advertising channel 37 (2402 MHz)
 * and looks for its own sync word. The phone app makes a normal BLE
 * advertisement whose manufacturer-data bytes are chosen so that, after the
 * BLE controller applies the mandatory channel-37 data whitening, the bits on
 * air are exactly the receiver's raw frame.
 *
 * So to build a packet we:
 *   1. build the raw frame:  SYNC(3) | BODY(11) | CRC16/X-25 over BODY (LE)
 *   2. XOR it with the BLE channel-37 whitening keystream for the byte offset
 *      inside the advertising PDU where the frame will sit (offset 15)
 *   3. place the result right after company id 0xFFF0 in a manufacturer
 *      data AD structure that directly follows a 3-byte flags AD structure.
 *
 * The layout in step 3 is load-bearing: the whitening keystream depends on
 * the byte position inside the PDU, so nothing may be inserted before the
 * manufacturer data.
 *
 * Decoded BODY layout (all observed captures):
 *
 *   [0..5]  08 00 5a ff ff ff   constant
 *   [6]     S                   S = X + K (mod 256), K is per command
 *   [7]     08                  constant
 *   [8]     CMD                 command code
 *   [9]     ff                  constant
 *   [10]    X                   rolling counter (receiver ignores repeats)
 *
 * Protocol work-up: see README "How it works".
 */

/** Sync word the receiver listens for (raw, on-air bits). */
export const SYNC = Uint8Array.from([0xa2, 0x1f, 0x5a]);

/** BLE company identifier the frame is carried behind (little-endian on air: f0 ff). */
export const COMPANY_ID = 0xfff0;

/** The receiver listens on BLE advertising channel 37. */
export const BLE_CHANNEL = 37;

/**
 * Byte offset within the advertising PDU (2-byte header + 6-byte AdvA + AD
 * data) at which the frame starts:
 *   header(2) + AdvA(6) + flags AD(3) + mfg len(1) + mfg type(1) + company id(2) = 15
 */
export const FRAME_PDU_OFFSET = 15;

/** Offsets of the variable fields in BODY. */
export const BODY_LENGTH = 11;
export const BODY_S_INDEX = 6;
export const BODY_CMD_INDEX = 8;
export const BODY_X_INDEX = 10;
export const FRAME_LENGTH = SYNC.length + BODY_LENGTH + 2;

/** Flags AD structure used in front of the frame (LE General Discoverable). */
export const FLAGS_AD = Uint8Array.from([0x02, 0x01, 0x02]);

/** Size of the advertisement payload (31 bytes max for legacy advertising). */
export const ADV_DATA_LENGTH = FLAGS_AD.length + 2 + 2 + FRAME_LENGTH; // 23

// ---------------------------------------------------------------------------
// BLE whitening
// ---------------------------------------------------------------------------

function reverseBits(value: number, width: number): number {
  let out = 0;
  for (let i = 0; i < width; i++) {
    out = (out << 1) | ((value >> i) & 1);
  }
  return out;
}

/**
 * BLE data whitening keystream (Core spec Vol 6 Part B 3.2): 7-bit LFSR
 * x^7 + x^4 + 1, initialised from the channel index, applied LSB-first over
 * the PDU. Returns `length` keystream bytes starting at PDU byte `offset`.
 */
export function bleWhiteningKeystream(channel: number, offset: number, length: number): Uint8Array {
  // In this shift-left representation the register is seeded with the
  // bit-reversed 6-bit channel index plus a 1 in the top position.
  let reg = reverseBits(channel & 0x3f, 6) | 0x40;
  const out = new Uint8Array(length);
  for (let byte = 0; byte < offset + length; byte++) {
    let ks = 0;
    for (let bit = 0; bit < 8; bit++) {
      reg <<= 1;
      if (reg & 0x80) {
        reg ^= 0x11;
        ks |= 1 << bit;
      }
      reg &= 0x7f;
    }
    if (byte >= offset) {
      out[byte - offset] = ks;
    }
  }
  return out;
}

/** XOR `data` with the channel whitening keystream at `pduOffset`. Self-inverse. */
export function whiten(data: Uint8Array, pduOffset: number, channel = BLE_CHANNEL): Uint8Array {
  const ks = bleWhiteningKeystream(channel, pduOffset, data.length);
  return data.map((b, i) => b ^ ks[i]);
}

// ---------------------------------------------------------------------------
// CRC
// ---------------------------------------------------------------------------

/**
 * CRC-16/X-25 (a.k.a. CRC-16/IBM-SDLC): poly 0x1021 reflected (0x8408),
 * init 0xFFFF, refin/refout, xorout 0xFFFF. Check value for "123456789" is 0x906E.
 */
export function crc16x25(data: Uint8Array): number {
  let crc = 0xffff;
  for (const byte of data) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0x8408 : crc >>> 1;
    }
  }
  return (crc ^ 0xffff) & 0xffff;
}

// ---------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------

/** Raw (unwhitened) on-air frame for a body. */
export function buildFrame(body: Uint8Array): Uint8Array {
  if (body.length !== BODY_LENGTH) {
    throw new Error(`LEDUP body must be ${BODY_LENGTH} bytes, got ${body.length}`);
  }
  const crc = crc16x25(body);
  const frame = new Uint8Array(FRAME_LENGTH);
  frame.set(SYNC, 0);
  frame.set(body, SYNC.length);
  frame[FRAME_LENGTH - 2] = crc & 0xff;
  frame[FRAME_LENGTH - 1] = crc >> 8;
  return frame;
}

/** The 16 bytes that go after the 0xFFF0 company id in the manufacturer data. */
export function buildManufacturerPayload(body: Uint8Array): Uint8Array {
  return whiten(buildFrame(body), FRAME_PDU_OFFSET);
}

/** Full legacy advertising data (AD structures, 23 bytes) for a body. */
export function buildAdvertisingData(body: Uint8Array): Uint8Array {
  const payload = buildManufacturerPayload(body);
  const out = new Uint8Array(ADV_DATA_LENGTH);
  let i = 0;
  out.set(FLAGS_AD, i);
  i += FLAGS_AD.length;
  out[i++] = 1 + 2 + payload.length; // AD length: type + company id + payload
  out[i++] = 0xff; // Manufacturer Specific Data
  out[i++] = COMPANY_ID & 0xff;
  out[i++] = COMPANY_ID >> 8;
  out.set(payload, i);
  return out;
}

export interface DecodedFrame {
  /** 11-byte decoded body. */
  body: Uint8Array;
  cmd: number;
  /** Rolling counter X. */
  counter: number;
  /** Per-command offset K = S - X (mod 256). */
  key: number;
  /** True if the body matches the known LEDUP layout (constant bytes). */
  standardLayout: boolean;
  /** Index (in the searched buffer) at which the sync word started. */
  index: number;
}

const STANDARD_PREFIX = [0x08, 0x00, 0x5a, 0xff, 0xff, 0xff];

export function isStandardBody(body: Uint8Array): boolean {
  return (
    body.length === BODY_LENGTH &&
    STANDARD_PREFIX.every((b, i) => body[i] === b) &&
    body[7] === 0x08 &&
    body[9] === 0xff
  );
}

function describeBody(body: Uint8Array, index: number): DecodedFrame {
  return {
    body,
    cmd: body[BODY_CMD_INDEX],
    counter: body[BODY_X_INDEX],
    key: (body[BODY_S_INDEX] - body[BODY_X_INDEX]) & 0xff,
    standardLayout: isStandardBody(body),
    index,
  };
}

/**
 * Search `bytes` (which sit at PDU byte offset `pduOffset`) for a valid
 * frame: dewhiten, look for the sync word, verify the CRC.
 */
export function findFrame(bytes: Uint8Array, pduOffset: number): DecodedFrame | null {
  const raw = whiten(bytes, pduOffset);
  for (let i = 0; i + FRAME_LENGTH <= raw.length; i++) {
    if (raw[i] !== SYNC[0] || raw[i + 1] !== SYNC[1] || raw[i + 2] !== SYNC[2]) {
      continue;
    }
    const body = raw.slice(i + SYNC.length, i + SYNC.length + BODY_LENGTH);
    const crc = raw[i + FRAME_LENGTH - 2] | (raw[i + FRAME_LENGTH - 1] << 8);
    if (crc16x25(body) === crc) {
      return describeBody(body, i);
    }
  }
  return null;
}

/**
 * Decode raw legacy advertising data (the AD structures exactly as sent by
 * the controller, e.g. from an HCI LE Advertising Report or a sniffer).
 * The AD data starts at PDU offset 8 (after the 2-byte header and AdvA).
 */
export function decodeAdvertisingData(adv: Uint8Array): DecodedFrame | null {
  return findFrame(adv, 8);
}

/**
 * Best-effort decode of a hex string of unknown framing: full advertising
 * data, a manufacturer-data AD structure, manufacturer data with or without
 * the company id, etc. Tries the plausible PDU offsets.
 */
export function decodeAny(bytes: Uint8Array): DecodedFrame | null {
  // Full advertising data (most reliable).
  const direct = decodeAdvertisingData(bytes);
  if (direct) {
    return direct;
  }
  // A fragment (e.g. manufacturer data with or without the company id):
  // first assume the frame sits at the standard PDU offset.
  for (let lead = 0; lead <= FRAME_PDU_OFFSET && lead + FRAME_LENGTH <= bytes.length; lead++) {
    const found = findFrame(bytes, FRAME_PDU_OFFSET - lead);
    if (found && found.index === lead) {
      return found;
    }
  }
  // Otherwise try every placement. Sync word + CRC make false positives negligible.
  for (let pduOffset = 0; pduOffset <= 64; pduOffset++) {
    const found = findFrame(bytes, pduOffset);
    if (found) {
      return found;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/** A command template: a captured body. The counter fields are rewritten per send. */
export interface CommandTemplate {
  body: Uint8Array;
}

/** K for a template. */
export function templateKey(template: CommandTemplate): number {
  return (template.body[BODY_S_INDEX] - template.body[BODY_X_INDEX]) & 0xff;
}

/**
 * Largest counter value that keeps S = X + K from wrapping past 0xFF. No
 * captured packet ever wrapped, so we stay inside that range to be safe.
 */
export function maxCounter(template: CommandTemplate): number {
  return 0xff - templateKey(template);
}

/** Produce a body for `template` with counter X = `counter`. */
export function bodyWithCounter(template: CommandTemplate, counter: number): Uint8Array {
  const max = maxCounter(template);
  if (!Number.isInteger(counter) || counter < 0 || counter > max) {
    throw new RangeError(`counter ${counter} out of range 0..${max}`);
  }
  const body = Uint8Array.from(template.body);
  body[BODY_X_INDEX] = counter;
  body[BODY_S_INDEX] = (counter + templateKey(template)) & 0xff;
  return body;
}

/** Build a standard-layout body from a command code and K. */
export function standardBody(cmd: number, key: number, counter = 0): Uint8Array {
  const body = Uint8Array.from([...STANDARD_PREFIX, 0, 0x08, cmd & 0xff, 0xff, 0]);
  body[BODY_X_INDEX] = counter & 0xff;
  body[BODY_S_INDEX] = (counter + key) & 0xff;
  return body;
}

// ---------------------------------------------------------------------------
// Hex helpers
// ---------------------------------------------------------------------------

export function toHex(bytes: Uint8Array, sep = ''): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(sep);
}

export function fromHex(hex: string): Uint8Array {
  const clean = hex.replace(/0x/gi, '').replace(/[^0-9a-f]/gi, '');
  if (clean.length === 0 || clean.length % 2 !== 0) {
    throw new Error(`invalid hex string: "${hex}"`);
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}
