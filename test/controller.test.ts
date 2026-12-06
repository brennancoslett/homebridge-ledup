import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { resolveCommands } from '../src/commands';
import { ControllerOptions, DEFAULT_CONTROLLER_OPTIONS, Sender, StateStore, TreeController } from '../src/controller';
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
