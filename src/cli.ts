#!/usr/bin/env node
/**
 * ledup: command-line companion for the Homebridge plugin.
 *
 *   ledup list                         list built-in commands
 *   ledup encode <command> [--counter N]   print advertising bytes
 *   ledup decode <hex>                 decode a captured advertisement
 *   ledup send <command> [options]     transmit a command (test from the Pi)
 *   ledup learn [options]              decode the LEDUP app's broadcasts live
 */
import { BUILT_IN_COMMANDS, Command, CustomCommandConfig, findBuiltInByCode, findCommand, parseCustomCommand } from './commands';
import { frameSignature, LearnedFrame, startLearning } from './learn';
import {
  BODY_LENGTH,
  buildAdvertisingData,
  bodyWithCounter,
  decodeAny,
  fromHex,
  isStandardBody,
  maxCounter,
  templateKey,
  toHex,
} from './protocol';
import { Transmitter } from './transmitter';
import { Logger, TransportName, openTransport } from './transport';

interface Args {
  _: string[];
  [flag: string]: string | boolean | string[];
}

function parseArgs(argv: string[]): Args {
  const args: Args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=', 2);
      if (v !== undefined) {
        args[k] = v;
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        args[k] = argv[++i];
      } else {
        args[k] = true;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

const num = (v: unknown, fallback: number): number => {
  if (v === undefined || v === true) {
    return fallback;
  }
  const n = Number(v);
  if (!Number.isFinite(n)) {
    throw new Error(`not a number: ${String(v)}`);
  }
  return n;
};

function makeLogger(verbose: boolean): Logger {
  return {
    debug: (m) => verbose && console.error(`[debug] ${m}`),
    info: (m) => console.error(m),
    warn: (m) => console.error(`warning: ${m}`),
    error: (m) => console.error(`error: ${m}`),
  };
}

/** Resolve a command from a name/id, an 11-byte body hex, or "cmd:key". */
function resolveCommand(spec: string): Command {
  const builtIn = findCommand(spec);
  if (builtIn) {
    return builtIn;
  }
  const ck = /^(0x[0-9a-f]+|\d+):(0x[0-9a-f]+|\d+)$/i.exec(spec);
  const cfg: CustomCommandConfig = ck
    ? { name: spec, cmd: ck[1], key: ck[2] }
    : { name: 'raw', body: spec };
  try {
    return parseCustomCommand(cfg, 0);
  } catch (e) {
    throw new Error(
      `unknown command "${spec}". Use a built-in id (see "ledup list"), "cmd:key" (e.g. 0x16:0x57), ` +
        `or an ${BODY_LENGTH}-byte body hex. (${(e as Error).message})`,
    );
  }
}

function hex(n: number): string {
  return `0x${n.toString(16).padStart(2, '0')}`;
}

function cmdList(): void {
  console.log('Built-in commands:\n');
  for (const c of BUILT_IN_COMMANDS) {
    console.log(`  ${c.id.padEnd(17)} ${c.name.padEnd(22)} ${c.kind.padEnd(6)} cmd=${hex(c.body[8])} key=${hex(templateKey(c))}`);
  }
}

function cmdEncode(args: Args): void {
  const spec = args._[1];
  if (!spec) {
    throw new Error('usage: ledup encode <command> [--counter N]');
  }
  const cmd = resolveCommand(spec);
  const counter = num(args.counter, 0);
  if (counter > maxCounter(cmd)) {
    throw new Error(`counter must be 0..${maxCounter(cmd)} for this command`);
  }
  const body = bodyWithCounter(cmd, counter);
  const adv = buildAdvertisingData(body);
  console.log(`command      ${cmd.name}`);
  console.log(`body         ${toHex(body, ' ')}`);
  console.log(`adv data     ${toHex(adv, ' ')}`);
  console.log(`mfg (0xfff0) ${toHex(adv.slice(7), ' ')}`);
}

function describeFrame(f: { body: Uint8Array; cmd: number; key: number; counter: number; standardLayout: boolean }): string {
  const known = findKnown(f);
  return [
    `body=${toHex(f.body)}`,
    `cmd=${hex(f.cmd)}`,
    `key=${hex(f.key)}`,
    `counter=${hex(f.counter)}`,
    f.standardLayout ? '' : '(non-standard layout)',
    known ? `= built-in "${known.name}"` : '',
  ]
    .filter(Boolean)
    .join('  ');
}

function cmdDecode(args: Args): void {
  const input = args._.slice(1).join('');
  if (!input) {
    throw new Error('usage: ledup decode <hex>   (full advertising data or manufacturer data)');
  }
  const frame = decodeAny(fromHex(input));
  if (!frame) {
    console.log('No LEDUP frame found (no sync word with a valid CRC at any position).');
    process.exitCode = 1;
    return;
  }
  console.log(describeFrame(frame));
  if (!findKnown(frame)) {
    console.log('\nAdd it to customCommands in config.json:');
    console.log(JSON.stringify({ name: 'My Command', type: 'mode', body: toHex(frame.body) }, null, 2));
  }
}

function findKnown(f: { cmd: number; key: number; standardLayout: boolean }): Command | undefined {
  return f.standardLayout ? findBuiltInByCode(f.cmd, f.key) : undefined;
}

async function cmdSend(args: Args): Promise<void> {
  const specs = args._.slice(1);
  if (specs.length === 0) {
    throw new Error('usage: ledup send <command> [<command> ...] [--hci 0] [--transport auto|hci-socket|hcitool] [--sudo] [--burst 1000] [--repeat N]');
  }
  const log = makeLogger(!!args.verbose);
  const commands = specs.map(resolveCommand);
  const tx = new Transmitter(
    () =>
      openTransport(
        {
          transport: (args.transport as TransportName) ?? 'auto',
          hciDevice: num(args.hci, 0),
          useSudo: !!args.sudo,
          advertisingIntervalMs: num(args.interval, 20),
          channel37Only: !!args.ch37,
        },
        log,
      ),
    log,
    { burstMs: num(args.burst, 1000), gapMs: num(args.gap, 300) },
  );
  const repeat = Math.max(1, num(args.repeat, 1));
  try {
    for (let r = 0; r < repeat; r++) {
      for (const c of commands) {
        console.log(`sending ${c.name}${repeat > 1 ? ` (${r + 1}/${repeat})` : ''}`);
        await tx.send(c, c.name);
      }
    }
  } finally {
    await tx.close();
  }
}

async function cmdLearn(args: Args): Promise<void> {
  const log = makeLogger(!!args.verbose);
  const seconds = num(args.seconds, 0);
  const seen = new Map<string, LearnedFrame & { count: number }>();

  const session = await startLearning({
    hciDevice: num(args.hci, 0),
    dbusOnly: !!args['dbus-only'],
    log,
    onFrame: (frame) => {
      const sig = frameSignature(frame);
      const prev = seen.get(sig);
      if (prev) {
        if (prev.counter !== frame.counter) {
          prev.count++;
          prev.counter = frame.counter;
          console.log(`  again: #${[...seen.keys()].indexOf(sig) + 1} (counter ${hex(frame.counter)})`);
        }
        return;
      }
      seen.set(sig, { ...frame, count: 1 });
      const known = findKnown(frame);
      console.log(
        `#${seen.size} from ${frame.address}${frame.rssi !== undefined ? ` (${frame.rssi} dBm)` : ''} via ${frame.source}: ${describeFrame(frame)}`,
      );
      if (!known) {
        console.log('    ^ new command — note which app button you just pressed');
      }
    },
  });

  console.log(`Listening via ${session.sources.join(' + ')}. Press buttons in the LEDUP app one at a time, a few seconds apart.`);
  console.log(seconds > 0 ? `Stopping after ${seconds}s (or Ctrl+C).` : 'Press Ctrl+C when done.');

  await new Promise<void>((resolve) => {
    const done = () => resolve();
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
    if (seconds > 0) {
      setTimeout(done, seconds * 1000).unref();
    }
  });
  await session.stop();

  const learned = [...seen.values()].filter((f) => !findKnown(f));
  const total = session.stats.hci + session.stats.dbus;
  console.log(`\nSaw ${total} advertisement(s) from nearby devices.`);
  if (total === 0) {
    console.log('That means the scan itself is not working: check that Bluetooth is powered on (bluetoothctl power on) and try running with sudo.');
  }
  console.log(`Captured ${seen.size} distinct command(s), ${learned.length} not built in.`);
  if (learned.length) {
    console.log('Paste into "customCommands" in your config and rename them to match the app buttons:\n');
    const snippet = learned.map((f, i) => ({
      name: `Learned ${i + 1}`,
      type: 'mode',
      body: toHex(f.body),
      ...(isStandardBody(f.body) ? {} : { _note: 'non-standard layout, sent as-is' }),
    }));
    console.log(JSON.stringify(snippet, null, 2));
  }
}

function usage(): void {
  console.log(`ledup — LEDUP Christmas tree helper (homebridge-ledup)

Usage:
  ledup list
  ledup encode <command> [--counter N]
  ledup decode <hex>
  ledup send <command> [<command> ...] [--hci 0] [--transport auto|hci-socket|hcitool]
                                       [--sudo] [--burst 1000] [--ch37] [--repeat N] [--verbose]
  ledup learn [--hci 0] [--seconds N] [--dbus-only] [--verbose]

<command> is a built-in id from "ledup list" (e.g. power, steady-ww),
"cmd:key" (e.g. 0x16:0x57), or an 11-byte body hex printed by "learn".

Raw Bluetooth access needs CAP_NET_RAW, e.g. run with sudo, or:
  sudo setcap 'cap_net_raw,cap_net_admin+eip' $(readlink -f $(which node))`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  switch (args._[0]) {
    case 'list':
      return cmdList();
    case 'encode':
      return cmdEncode(args);
    case 'decode':
      return cmdDecode(args);
    case 'send':
      return cmdSend(args);
    case 'learn':
      return cmdLearn(args);
    case undefined:
    case 'help':
      return usage();
    default:
      usage();
      throw new Error(`unknown subcommand "${args._[0]}"`);
  }
}

main().then(
  () => process.exit(process.exitCode ?? 0),
  (e) => {
    console.error(`error: ${(e as Error).message}`);
    process.exit(1);
  },
);
