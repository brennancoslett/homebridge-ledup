import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { findCommand } from '../src/commands';
import { decodeReport } from '../src/learn';
import { buildAdvertisingData, bodyWithCounter, fromHex, toHex } from '../src/protocol';
import { Transmitter } from '../src/transmitter';
import { HciAdvertiser, HciError, parseHcitoolOutput, silentLogger, Transport } from '../src/transport';
import {
  DEFAULT_ADV_OPTIONS,
  HciCommand,
  OCF,
  encodeCommandPacket,
  legacySetData,
  legacySetParams,
  parseAdvertisingReports,
  parseCommandResult,
} from '../src/transport/hci';
import { CAPTURED_PACKETS } from './fixtures';

describe('HCI command encoding', () => {
  it('encodes LE Set Advertising Parameters', () => {
    const pkt = encodeCommandPacket(legacySetParams(DEFAULT_ADV_OPTIONS));
    assert.equal(toHex(pkt), '0106200f' + '2000' + '3000' + '03' + '00' + '00' + '000000000000' + '07' + '00');
  });

  it('pads advertising data to 31 bytes with a length prefix', () => {
    const adv = fromHex(CAPTURED_PACKETS.power[0]);
    const cmd = legacySetData(adv);
    assert.equal(cmd.params.length, 32);
    assert.equal(cmd.params[0], 23);
    assert.equal(toHex(cmd.params.slice(1, 24)), CAPTURED_PACKETS.power[0]);
    assert.ok(cmd.params.slice(24).every((b) => b === 0));
    const pkt = encodeCommandPacket(cmd);
    assert.equal(toHex(pkt.subarray(0, 4)), '01082020');
  });

  it('parses Command Complete and Command Status', () => {
    assert.deepEqual(parseCommandResult(fromHex('040e0401062000')), { opcode: 0x2006, status: 0 });
    assert.deepEqual(parseCommandResult(fromHex('040e04010620' + '0c')), { opcode: 0x2006, status: 0x0c });
    assert.deepEqual(parseCommandResult(fromHex('040f04' + '01' + '01' + '3620')), { opcode: 0x2036, status: 1 });
    assert.equal(parseCommandResult(fromHex('043e0c02')), null);
  });

  it('parses hcitool output', () => {
    const ok = '< HCI Command: ogf 0x08, ocf 0x0006, plen 15\n  20 00 30 00 03 00 00 00 00 00 00 00 00 07 00 \n> HCI Event: 0x0e plen 4\n  01 06 20 00 \n';
    assert.equal(parseHcitoolOutput(ok), 0);
    const disallowed = '< HCI Command: ogf 0x08, ocf 0x000a, plen 1\n  00 \n> HCI Event: 0x0e plen 4\n  01 0A 20 0C \n';
    assert.equal(parseHcitoolOutput(disallowed), 0x0c);
    assert.equal(parseHcitoolOutput('Device is not available.\n'), null);
  });
});

describe('advertising report parsing', () => {
  const adv = fromHex(CAPTURED_PACKETS['steady-multi'][2]);
  const addr = [0x66, 0x55, 0x44, 0x33, 0x22, 0x11];

  it('decodes a legacy LE Advertising Report', () => {
    const params = [0x02, 0x01, 0x03, 0x01, ...addr, adv.length, ...adv, 0xc4];
    const pkt = Uint8Array.from([0x04, 0x3e, params.length, ...params]);
    const [report] = parseAdvertisingReports(pkt);
    assert.equal(report.address, '11:22:33:44:55:66');
    assert.equal(report.rssi, -60);
    assert.equal(decodeReport(report)?.cmd, 0x13);
  });

  it('decodes an LE Extended Advertising Report carrying a legacy PDU', () => {
    const params = [
      0x0d, 0x01,
      0x10, 0x00, // event type: legacy
      0x01, ...addr,
      0x01, 0x00, 0xff, 0x7f, 0xc4, 0x00, 0x00, 0x00, 0, 0, 0, 0, 0, 0,
      adv.length, ...adv,
    ];
    const pkt = Uint8Array.from([0x04, 0x3e, params.length, ...params]);
    const [report] = parseAdvertisingReports(pkt);
    assert.equal(report.legacy, true);
    assert.equal(report.rssi, -60);
    assert.equal(decodeReport(report)?.cmd, 0x13);
  });
});

/** Fake controller: records commands, optionally refuses legacy advertising. */
class FakeAdvertiser extends HciAdvertiser {
  readonly name = 'fake';
  readonly calls: string[] = [];
  constructor(private readonly refuseLegacy: boolean) {
    super(silentLogger, DEFAULT_ADV_OPTIONS);
  }
  async open() {}
  async close() {}
  protected async run(cmd: HciCommand): Promise<number> {
    this.calls.push(cmd.name);
    const legacy = cmd.ocf === OCF.SET_ADV_PARAMS || cmd.ocf === OCF.SET_ADV_DATA || cmd.ocf === OCF.SET_ADV_ENABLE;
    return legacy && this.refuseLegacy ? 0x0c : 0;
  }
}

describe('HciAdvertiser', () => {
  const adv = buildAdvertisingData(findCommand('power')!.body);

  it('uses legacy advertising when allowed', async () => {
    const t = new FakeAdvertiser(false);
    await t.advertise(adv, 1);
    assert.deepEqual(t.calls, [
      'LE Set Advertising Enable (off)',
      'LE Set Advertising Parameters',
      'LE Set Advertising Data',
      'LE Set Advertising Enable (on)',
      'LE Set Advertising Enable (off)',
    ]);
  });

  it('falls back to extended commands when legacy ones are disallowed, and remembers it', async () => {
    const t = new FakeAdvertiser(true);
    await t.advertise(adv, 1);
    assert.ok(t.calls.includes('LE Set Extended Advertising Parameters'));
    assert.equal(t.calls.at(-1), 'LE Remove Advertising Set');
    t.calls.length = 0;
    await t.advertise(adv, 1);
    assert.ok(!t.calls.some((n) => n.startsWith('LE Set Advertising')), 'no legacy retry');
  });

  it('retries at 100 ms when the controller rejects a 20 ms interval, and remembers it', async () => {
    const intervals: number[] = [];
    class OldRules extends FakeAdvertiser {
      protected override async run(cmd: HciCommand): Promise<number> {
        this.calls.push(cmd.name);
        if (cmd.ocf !== OCF.SET_ADV_PARAMS) {
          return 0;
        }
        const units = cmd.params[0] | (cmd.params[1] << 8);
        intervals.push(units);
        return units < 0xa0 ? 0x12 : 0;
      }
    }
    const t = new OldRules(false);
    await t.advertise(adv, 1);
    assert.deepEqual(intervals, [0x20, 0xa0]);
    await t.advertise(adv, 1);
    assert.deepEqual(intervals, [0x20, 0xa0, 0xa0]);
  });

  it('surfaces real errors', async () => {
    class Broken extends FakeAdvertiser {
      protected override async run(cmd: HciCommand): Promise<number> {
        return cmd.ocf === OCF.SET_ADV_DATA ? 0x12 : 0;
      }
    }
    await assert.rejects(new Broken(false).advertise(adv, 1), (e: unknown) => e instanceof HciError && e.status === 0x12);
  });
});

describe('Transmitter', () => {
  class RecordingTransport implements Transport {
    readonly name = 'rec';
    readonly sent: string[] = [];
    fail = false;
    async open() {}
    async close() {}
    async advertise(data: Uint8Array) {
      if (this.fail) {
        throw new Error('boom');
      }
      this.sent.push(toHex(data));
    }
  }

  it('never sends the same packet twice in a row and stays in counter range', async () => {
    const t = new RecordingTransport();
    const tx = new Transmitter(async () => t, silentLogger, { burstMs: 0, gapMs: 0 }, () => 0.99);
    const mlt = findCommand('steady-multi')!; // K = 0xbf, max counter 0x40
    for (let i = 0; i < 200; i++) {
      await tx.send(mlt);
    }
    for (let i = 1; i < t.sent.length; i++) {
      assert.notEqual(t.sent[i], t.sent[i - 1]);
    }
    // Every packet is a valid encoding of the command.
    const valid = new Set(Array.from({ length: 0x41 }, (_, x) => toHex(buildAdvertisingData(bodyWithCounter(mlt, x)))));
    assert.ok(t.sent.every((s) => valid.has(s)));
  });

  it('reopens the transport after a failure', async () => {
    let opens = 0;
    const t = new RecordingTransport();
    const tx = new Transmitter(async () => (opens++, t), silentLogger, { burstMs: 0, gapMs: 0 });
    t.fail = true;
    await assert.rejects(tx.send(findCommand('power')!));
    t.fail = false;
    await tx.send(findCommand('power')!);
    assert.equal(opens, 2);
    assert.equal(t.sent.length, 1);
  });
});
