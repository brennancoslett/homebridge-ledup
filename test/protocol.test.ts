import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { BUILT_IN_COMMANDS, findCommand, resolveCommands } from '../src/commands';
import {
  FRAME_PDU_OFFSET,
  SYNC,
  bleWhiteningKeystream,
  bodyWithCounter,
  buildAdvertisingData,
  crc16x25,
  decodeAdvertisingData,
  decodeAny,
  fromHex,
  maxCounter,
  standardBody,
  templateKey,
  toHex,
  whiten,
} from '../src/protocol';
import { CAPTURED_PACKETS, HXLIGHT_VECTOR } from './fixtures';

describe('crc16x25', () => {
  it('matches the CRC-16/X-25 check value', () => {
    assert.equal(crc16x25(new TextEncoder().encode('123456789')), 0x906e);
  });
});

describe('BLE whitening', () => {
  it('produces a keystream that is consistent across offsets', () => {
    // (Correctness of the channel-37 seed itself is proven by the captured
    // packets below, which only decode with the real channel-37 keystream.)
    const a = bleWhiteningKeystream(37, 0, 32);
    const b = bleWhiteningKeystream(37, 10, 22);
    assert.deepEqual(a.slice(10), b);
  });

  it('is an involution', () => {
    const data = fromHex('00112233445566778899aabbccddeeff');
    assert.deepEqual(whiten(whiten(data, 15), 15), data);
  });

  it('cross-checks against an independent codec (hxlight) that uses the same receiver family', () => {
    // The hxlight frame also sits right after company id 0xfff0, so it must
    // dewhiten to our sync word and carry a valid CRC-16/X-25 over its body.
    const mfg = fromHex(HXLIGHT_VECTOR).slice(2, -1); // drop company id and the unwhitened footer
    const raw = whiten(mfg, FRAME_PDU_OFFSET);
    assert.deepEqual(raw.slice(0, 3), SYNC);
    const body = raw.slice(3, -2);
    assert.equal(crc16x25(body), raw[raw.length - 2] | (raw[raw.length - 1] << 8));
  });
});

describe('captured packets', () => {
  const all = Object.entries(CAPTURED_PACKETS).flatMap(([id, pkts]) => pkts.map((p) => ({ id, hex: p })));

  it('has 36 packets', () => {
    assert.equal(all.length, 36);
  });

  for (const { id, hex } of all) {
    it(`decodes and re-encodes ${id} ${hex.slice(-10)}`, () => {
      const adv = fromHex(hex);
      const frame = decodeAdvertisingData(adv);
      assert.ok(frame, 'frame found');
      assert.equal(frame.standardLayout, true);
      assert.equal(frame.index, 7, 'frame starts right after f0 ff');

      const cmd = findCommand(id)!;
      assert.equal(frame.cmd, cmd.body[8]);
      assert.equal(frame.key, templateKey(cmd));

      // Rebuilding from the command template + captured counter gives identical bytes.
      const rebuilt = buildAdvertisingData(bodyWithCounter(cmd, frame.counter));
      assert.equal(toHex(rebuilt), hex);
    });
  }
});

describe('decodeAny', () => {
  const hex = CAPTURED_PACKETS['twinkle-ww'][0];
  const adv = fromHex(hex);

  it('decodes full advertising data', () => {
    assert.equal(decodeAny(adv)?.cmd, 0x0c);
  });
  it('decodes the manufacturer AD structure', () => {
    assert.equal(decodeAny(adv.slice(3))?.cmd, 0x0c);
  });
  it('decodes manufacturer data with company id', () => {
    assert.equal(decodeAny(adv.slice(5))?.cmd, 0x0c);
  });
  it('decodes manufacturer data without company id', () => {
    assert.equal(decodeAny(adv.slice(7))?.cmd, 0x0c);
  });
  it('rejects a corrupted packet', () => {
    const bad = Uint8Array.from(adv);
    bad[18] ^= 0x01;
    assert.equal(decodeAny(bad), null);
  });
});

describe('bodyWithCounter', () => {
  it('keeps S - X = K and rejects counters that would wrap S', () => {
    for (const cmd of BUILT_IN_COMMANDS) {
      const max = maxCounter(cmd);
      const body = bodyWithCounter(cmd, max);
      assert.equal(body[10], max);
      assert.equal(body[6], 0xff);
      assert.throws(() => bodyWithCounter(cmd, max + 1), RangeError);
    }
  });

  it('standardBody round-trips through the decoder', () => {
    const body = standardBody(0x42, 0x33, 7);
    const frame = decodeAdvertisingData(buildAdvertisingData(body))!;
    assert.equal(frame.cmd, 0x42);
    assert.equal(frame.key, 0x33);
    assert.equal(frame.counter, 7);
  });

  it('advertising data is a valid 23-byte legacy payload', () => {
    const adv = buildAdvertisingData(BUILT_IN_COMMANDS[0].body);
    assert.equal(adv.length, 23);
    assert.deepEqual(Array.from(adv.slice(0, 7)), [0x02, 0x01, 0x02, 0x13, 0xff, 0xf0, 0xff]);
  });
});

describe('resolveCommands', () => {
  it('includes built-ins and parses custom commands in both forms', () => {
    const set = resolveCommands(
      [
        { name: 'Fast Fade', body: '08005affffff4f0810ff4e' },
        { name: 'Bright Up', type: 'button', cmd: '0x20', key: 5 },
        { name: 'Broken', body: 'abcd' },
        { name: 'Fast Fade', cmd: 1, key: 2 },
      ],
      ['twinkle-ww'],
    );
    assert.equal(set.errors.length, 1);
    assert.match(set.errors[0], /Broken/);
    assert.ok(!set.modes.some((m) => m.id === 'twinkle-ww'));
    assert.ok(set.modes.some((m) => m.id === 'custom-fast-fade'));
    assert.ok(set.modes.some((m) => m.id === 'custom-fast-fade-2'), 'duplicate names get unique ids');
    assert.equal(set.buttons[0].name, 'Bright Up');
    assert.equal(set.buttons[0].body[8], 0x20);
    assert.equal(templateKey(set.buttons[0]), 5);
  });
});
