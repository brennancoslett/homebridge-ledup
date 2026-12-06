import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { resolveCommands } from '../src/commands';
import {
  ControllerOptions,
  DEFAULT_CONTROLLER_OPTIONS,
  Sender,
  StateStore,
  TreeController,
  TreeState,
  Verifier,
  VerifyResult,
} from '../src/controller';
import { CommandTemplate } from '../src/protocol';
import { silentLogger } from '../src/transport';

function setup(opts: Partial<ControllerOptions> = {}, store: StateStore | null = null, sendDelayMs = 0) {
  const commands = resolveCommands([{ name: 'Brighter', type: 'button', cmd: 0x30, key: 1 }], []);
  const sent: string[] = [];
  const sender: Sender = {
    async send(_t: CommandTemplate, label?: string) {
      if (sendDelayMs) {
        await new Promise((r) => setTimeout(r, sendDelayMs));
      }
      sent.push(label ?? '?');
    },
  };
  const controller = new TreeController(commands, sender, store, silentLogger, { ...DEFAULT_CONTROLLER_OPTIONS, ...opts });
  return { controller, sent };
}

describe('TreeController (stateless power)', () => {
  it('turns on with a mode command only, defaulting to the first mode', async () => {
    const { controller, sent } = setup();
    await controller.init();
    await controller.setPower(true);
    assert.deepEqual(sent, ['Steady Warm White']);
    assert.deepEqual(controller.current, { power: true, mode: 'steady-ww' });
  });

  it('turns off with mode then Power, and on restores the last mode', async () => {
    const { controller, sent } = setup();
    await controller.init();
    await controller.selectMode('slow-fade-multi');
    await controller.setPower(false);
    assert.deepEqual(sent, ['Slow Fade Multicolor', 'Slow Fade Multicolor', 'Power']);
    assert.deepEqual(controller.current, { power: false, mode: 'slow-fade-multi' });
    sent.length = 0;
    await controller.setPower(true);
    assert.deepEqual(sent, ['Slow Fade Multicolor']);
    assert.ok(controller.isModeActive('slow-fade-multi'));
  });

  it('re-sends on and off even when it believes the tree is already in that state', async () => {
    const { controller, sent } = setup();
    await controller.init();
    await controller.setPower(false);
    await controller.setPower(true);
    await controller.setPower(true);
    assert.deepEqual(sent, ['Steady Warm White', 'Power', 'Steady Warm White', 'Steady Warm White']);
  });

  it('selecting a mode never sends Power', async () => {
    const { controller, sent } = setup();
    await controller.init();
    await controller.selectMode('twinkle-ww');
    assert.deepEqual(sent, ['Twinkle Warm White']);
    assert.equal(controller.current.power, true);
  });

  it('does not send Power when HomeKit sets Active and the input at the same time', async () => {
    const { controller, sent } = setup({}, null, 5);
    await controller.init();
    await Promise.all([controller.setPower(true), controller.selectMode('twinkle-ww')]);
    assert.ok(!sent.includes('Power'), `sent ${sent.join(', ')}`);
    assert.equal(sent.at(-1), 'Twinkle Warm White');
    assert.deepEqual(controller.current, { power: true, mode: 'twinkle-ww' });
  });
});

describe('TreeController (toggle power)', () => {
  it('only toggles power when the requested state differs', async () => {
    const { controller, sent } = setup({ statelessPower: false });
    await controller.init();
    await controller.setPower(false);
    assert.deepEqual(sent, []);
    await controller.setPower(true);
    await controller.setPower(true);
    await controller.setPower(false);
    assert.deepEqual(sent, ['Power', 'Power']);
  });

  it('turns the tree on before selecting a mode', async () => {
    const { controller, sent } = setup({ statelessPower: false });
    await controller.init();
    await controller.selectMode('twinkle-ww');
    assert.deepEqual(sent, ['Power', 'Twinkle Warm White']);
    assert.deepEqual(controller.current, { power: true, mode: 'twinkle-ww' });
    assert.ok(controller.isModeActive('twinkle-ww'));
    await controller.selectMode('steady-ww');
    assert.deepEqual(sent.slice(2), ['Steady Warm White']);
  });

  it('can skip the power toggle before a mode', async () => {
    const { controller, sent } = setup({ statelessPower: false, powerOnBeforeMode: false });
    await controller.init();
    await controller.selectMode('steady-multi');
    assert.deepEqual(sent, ['Steady Multicolor']);
    assert.equal(controller.current.power, true);
  });

  it('resync toggles without changing state; buttons send without state change', async () => {
    const { controller, sent } = setup();
    await controller.init();
    await controller.resyncToggle();
    await controller.press(controller.commands.buttons[0].id);
    assert.deepEqual(sent, ['Power', 'Brighter']);
    assert.deepEqual(controller.current, { power: false, mode: null });
  });

  it('serialises overlapping power and mode requests so Power is sent once', async () => {
    const { controller, sent } = setup({ statelessPower: false }, null, 5);
    await controller.init();
    await Promise.all([controller.setPower(true), controller.selectMode('twinkle-ww')]);
    assert.deepEqual(sent, ['Power', 'Twinkle Warm White']);
  });

  it('does not update state when sending fails', async () => {
    const commands = resolveCommands([], []);
    const controller = new TreeController(commands, { send: async () => Promise.reject(new Error('radio')) }, null, silentLogger);
    await controller.init();
    await assert.rejects(controller.setPower(true), /radio/);
    assert.equal(controller.current.power, false);
  });

  it('persists and restores state, dropping modes that no longer exist', async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ledup-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'sub', 'state.json');
    const store = new StateStore(file, silentLogger);
    const { controller } = setup(undefined, store);
    await controller.init();
    await controller.selectMode('slow-fade-multi');
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { power: true, mode: 'slow-fade-multi' });

    const restored = setup(undefined, store).controller;
    await restored.init();
    assert.deepEqual(restored.current, { power: true, mode: 'slow-fade-multi' });

    const commands = resolveCommands([], ['slow-fade-multi']);
    const pruned = new TreeController(commands, { send: async () => undefined }, store, silentLogger);
    await pruned.init();
    assert.deepEqual(pruned.current, { power: true, mode: null });
  });
});

describe('TreeController verification', () => {
  function verifying(results: VerifyResult[], opts: Partial<ControllerOptions> = {}) {
    const checks: TreeState[] = [];
    const verifier: Verifier = {
      async verify(expected) {
        checks.push({ ...expected });
        return results.shift() ?? 'match';
      },
    };
    const env = setup({ verifier, verifyDelayMs: 1, ...opts });
    return { ...env, checks, results };
  }

  it('checks the expected state after a command and does nothing more on a match', async () => {
    const { controller, sent, checks } = verifying(['match']);
    await controller.init();
    await controller.setPower(true);
    await controller.settled();
    assert.deepEqual(checks, [{ power: true, mode: 'steady-ww' }]);
    assert.deepEqual(sent, ['Steady Warm White']);
  });

  it('re-sends the off sequence on a mismatch, then checks again', async () => {
    const { controller, sent, checks, results } = verifying([]);
    await controller.init();
    await controller.selectMode('twinkle-ww');
    await controller.settled();
    sent.length = 0;
    checks.length = 0;
    results.push('mismatch', 'match');
    await controller.setPower(false);
    await controller.settled();
    // Fast off (believed on, verifier present): only Power; the correction
    // uses the full sequence.
    assert.deepEqual(sent, ['Power', 'Twinkle Warm White', 'Power']);
    assert.equal(checks.length, 2);
    assert.deepEqual(controller.current, { power: false, mode: 'twinkle-ww' });
  });

  it('gives up after verifyRetries corrections', async () => {
    const { controller, sent } = verifying(['mismatch', 'mismatch', 'mismatch'], { verifyRetries: 2 });
    await controller.init();
    await controller.setPower(true);
    await controller.settled();
    assert.deepEqual(sent, ['Steady Warm White', 'Steady Warm White', 'Steady Warm White']);
  });

  it('does not correct when the check cannot tell', async () => {
    const { controller, sent } = verifying(['unknown']);
    await controller.init();
    await controller.setPower(true);
    await controller.settled();
    assert.deepEqual(sent, ['Steady Warm White']);
  });

  it('sends a single Power toggle to correct a mismatch in toggle mode', async () => {
    const { controller, sent } = verifying(['mismatch', 'match'], { statelessPower: false });
    await controller.init();
    await controller.setPower(true);
    await controller.settled();
    assert.deepEqual(sent, ['Power', 'Power']);
  });

  it('drops a pending check when a newer command arrives', async () => {
    const { controller, checks } = verifying([], { verifyDelayMs: 20 });
    await controller.init();
    await controller.setPower(true);
    await controller.selectMode('slow-fade-ww');
    await controller.settled();
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(checks, [{ power: true, mode: 'slow-fade-ww' }]);
  });
});

describe('TreeController verification with rapid commands', () => {
  function rig(opts: { verifyMs?: number; results?: VerifyResult[]; delayMs?: number } = {}) {
    const checks: TreeState[] = [];
    const results = opts.results ?? [];
    const verifier: Verifier = {
      async verify(expected) {
        checks.push({ ...expected });
        if (opts.verifyMs) {
          await new Promise((r) => setTimeout(r, opts.verifyMs));
        }
        return results.shift() ?? 'match';
      },
    };
    const env = setup({ verifier, verifyDelayMs: opts.delayMs ?? 30 }, null, 2);
    return { ...env, checks, results };
  }
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('runs a single check, for the final state, after taps inside the delay', async () => {
    const { controller, checks } = rig({ delayMs: 40 });
    await controller.init();
    await controller.setPower(true);
    await wait(10);
    await controller.setPower(false);
    await wait(10);
    await controller.setPower(true);
    await wait(10);
    await controller.setPower(false);
    await controller.settled();
    await wait(60);
    assert.equal(checks.length, 1);
    assert.equal(checks[0].power, false);
  });

  it('ignores a check that finishes after a newer tap, then checks the new state once', async () => {
    const { controller, sent, checks } = rig({ delayMs: 5, verifyMs: 40, results: ['mismatch', 'match'] });
    await controller.init();
    await controller.setPower(true);
    await wait(15); // the check for "on" is now running (and will say mismatch)
    await controller.setPower(false);
    await controller.settled();
    await wait(60);
    assert.deepEqual(
      checks.map((c) => c.power),
      [true, false],
    );
    assert.deepEqual(sent, ['Steady Warm White', 'Power'], 'no correction for the stale "on" check');
  });

  it('drops a mismatch result that arrives after a newer tap, without correcting', async () => {
    const commands = resolveCommands([], []);
    const sent: string[] = [];
    const sender: Sender = {
      async send(_t, label) {
        sent.push(label ?? '?');
      },
    };
    const checks: boolean[] = [];
    let release!: (r: VerifyResult) => void;
    const verifier: Verifier = {
      verify(expected) {
        checks.push(expected.power);
        if (checks.length === 1) {
          return new Promise<VerifyResult>((r) => (release = r)); // held until the next tap
        }
        return Promise.resolve('match');
      },
    };
    const c = new TreeController(commands, sender, null, silentLogger, { ...DEFAULT_CONTROLLER_OPTIONS, verifier, verifyDelayMs: 1 });
    await c.init();
    await c.setPower(true);
    while (checks.length < 1) {
      await wait(1);
    }
    const off = c.setPower(false); // the tap arrives while the "on" check is running
    release('mismatch');
    await off;
    await c.settled();
    await wait(10);
    assert.deepEqual(sent, ['Steady Warm White', 'Power'], 'no correction for the stale "on" check');
    assert.deepEqual(checks, [true, false]);
  });

  it('skips queued requests that a newer tap replaced', async () => {
    const { controller, sent, checks } = rig({ delayMs: 5 });
    await controller.init();
    // Four taps in the same instant: only the last one is sent.
    await Promise.all([controller.setPower(false), controller.setPower(true), controller.setPower(false), controller.setPower(true)]);
    await controller.settled();
    await wait(20);
    assert.deepEqual(sent, ['Steady Warm White']);
    assert.deepEqual(controller.current, { power: true, mode: 'steady-ww' });
    assert.deepEqual(checks.map((c) => c.power), [true]);
  });

  it('finishes the request already sending, then jumps to the newest', async () => {
    const commands = resolveCommands([], []);
    const sent: string[] = [];
    const sender: Sender = {
      async send(_t, label) {
        await new Promise((r) => setTimeout(r, 10));
        sent.push(label ?? '?');
      },
    };
    const c = new TreeController(commands, sender, null, silentLogger, DEFAULT_CONTROLLER_OPTIONS);
    await c.init();
    const first = c.setPower(false);
    await wait(2); // "off" is now sending
    const rest = [c.setPower(true), c.setPower(false), c.selectMode('twinkle-ww')];
    await Promise.all([first, ...rest]);
    assert.deepEqual(sent, ['Steady Warm White', 'Power', 'Twinkle Warm White']);
    assert.deepEqual(c.current, { power: true, mode: 'twinkle-ww' });
  });

  it('sends the off lead command with a short broadcast', async () => {
    const commands = resolveCommands([], []);
    const bursts: Array<[string, number | undefined]> = [];
    const sender: Sender = {
      async send(_t, label, options) {
        bursts.push([label ?? '?', options?.burstMs]);
      },
    };
    const c = new TreeController(commands, sender, null, silentLogger, { ...DEFAULT_CONTROLLER_OPTIONS, leadBurstMs: 250 });
    await c.init();
    await c.setPower(false);
    await c.setPower(true);
    assert.deepEqual(bursts, [
      ['Steady Warm White', 250],
      ['Power', undefined],
      ['Steady Warm White', undefined],
    ]);
  });
});

describe('TreeController fast off and optimistic state', () => {
  const match: Verifier = { verify: async () => 'match' };

  it('sends only Power for Off when believed on and a verifier is set', async () => {
    const { controller, sent } = setup({ verifier: match, verifyDelayMs: 1 });
    await controller.init();
    await controller.setPower(true);
    await controller.setPower(false);
    await controller.settled();
    assert.deepEqual(sent, ['Steady Warm White', 'Power']);
  });

  it('uses the full sequence when the tree is believed off, or fastOff is disabled', async () => {
    const a = setup({ verifier: match, verifyDelayMs: 1 });
    await a.controller.init();
    await a.controller.setPower(false);
    await a.controller.settled();
    assert.deepEqual(a.sent, ['Steady Warm White', 'Power']);

    const b = setup({ verifier: match, verifyDelayMs: 1, fastOff: false });
    await b.controller.init();
    await b.controller.setPower(true);
    await b.controller.setPower(false);
    await b.controller.settled();
    assert.deepEqual(b.sent, ['Steady Warm White', 'Steady Warm White', 'Power']);
  });

  it('never takes the fast path without a verifier', async () => {
    const { controller, sent } = setup();
    await controller.init();
    await controller.setPower(true);
    await controller.setPower(false);
    assert.deepEqual(sent, ['Steady Warm White', 'Steady Warm White', 'Power']);
  });

  it('shows the new state while the command is still sending', async () => {
    const { controller } = setup({}, null, 20);
    await controller.init();
    const pending = controller.selectMode('twinkle-ww');
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(controller.current, { power: true, mode: 'twinkle-ww' });
    await pending;
  });

  it('restores the previous state if sending fails', async () => {
    const commands = resolveCommands([], []);
    const changes: TreeState[] = [];
    const c = new TreeController(commands, { send: async () => Promise.reject(new Error('radio')) }, null, silentLogger);
    c.on('change', (st: TreeState) => changes.push({ ...st }));
    await c.init();
    await assert.rejects(c.selectMode('twinkle-ww'), /radio/);
    assert.deepEqual(c.current, { power: false, mode: null });
    assert.deepEqual(changes.at(-1), { power: false, mode: null });
  });
});
