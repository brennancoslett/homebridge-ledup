import { CommandTemplate, fromHex, isStandardBody, standardBody, BODY_LENGTH, toHex } from './protocol';

export type CommandKind = 'power' | 'mode' | 'button';

export interface Command extends CommandTemplate {
  /** Stable id used for HomeKit subtypes, config and the CLI. */
  id: string;
  name: string;
  kind: CommandKind;
  builtIn: boolean;
}

/**
 * Commands captured from the LEDUP app (packets published by the ESPHome
 * "LEDUP bridge" project, decoded). Only the command code and K matter; the
 * counter fields are regenerated on every send.
 */
const CAPTURED: { id: string; name: string; kind: CommandKind; cmd: number; key: number }[] = [
  { id: 'power', name: 'Power', kind: 'power', cmd: 0x10, key: 0x01 },
  { id: 'steady-ww', name: 'Steady Warm White', kind: 'mode', cmd: 0x16, key: 0x57 },
  { id: 'steady-multi', name: 'Steady Multicolor', kind: 'mode', cmd: 0x13, key: 0xbf },
  { id: 'twinkle-ww', name: 'Twinkle Warm White', kind: 'mode', cmd: 0x0c, key: 0x07 },
  { id: 'slow-fade-ww', name: 'Slow Fade Warm White', kind: 'mode', cmd: 0x19, key: 0x2c },
  { id: 'slow-fade-multi', name: 'Slow Fade Multicolor', kind: 'mode', cmd: 0x14, key: 0x47 },
];

export const BUILT_IN_COMMANDS: readonly Command[] = CAPTURED.map(({ cmd, key, ...rest }) => ({
  ...rest,
  builtIn: true,
  body: standardBody(cmd, key),
}));

/** Built-in command with the same command code and K, if any. */
export function findBuiltInByCode(cmd: number, key: number): Command | undefined {
  return BUILT_IN_COMMANDS.find((c) => c.body[8] === cmd && ((c.body[6] - c.body[10]) & 0xff) === key);
}

export const POWER_COMMAND_ID = 'power';

/** Shape of a user-defined command in config.json. */
export interface CustomCommandConfig {
  name?: string;
  /** "mode" (default) is part of the exclusive mode group; "button" is a momentary switch. */
  type?: 'mode' | 'button';
  /** 11-byte decoded body as printed by `ledup learn` / `ledup decode` (preferred). */
  body?: string;
  /** Alternative to `body`: command code and K (both 0-255, decimal or "0x.."). */
  cmd?: number | string;
  key?: number | string;
}

function parseByte(value: number | string | undefined, field: string): number {
  if (value === undefined || value === null || value === '') {
    throw new Error(`"${field}" is required`);
  }
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isInteger(n) || n < 0 || n > 255) {
    throw new Error(`"${field}" must be an integer 0-255 (got ${JSON.stringify(value)})`);
  }
  return n;
}

export function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'command'
  );
}

/** Validate and convert one custom command. Throws with a readable message. */
export function parseCustomCommand(cfg: CustomCommandConfig, index: number): Command {
  const name = (cfg.name ?? '').trim() || `Custom ${index + 1}`;
  const kind: CommandKind = cfg.type === 'button' ? 'button' : 'mode';
  let body: Uint8Array;
  if (cfg.body !== undefined && String(cfg.body).trim() !== '') {
    body = fromHex(String(cfg.body));
    if (body.length !== BODY_LENGTH) {
      throw new Error(`"body" must be ${BODY_LENGTH} bytes (${BODY_LENGTH * 2} hex digits), got ${body.length}`);
    }
  } else {
    body = standardBody(parseByte(cfg.cmd, 'cmd'), parseByte(cfg.key, 'key'));
  }
  return { id: `custom-${slugify(name)}`, name, kind, builtIn: false, body };
}

export interface CommandSet {
  power: Command;
  modes: Command[];
  buttons: Command[];
  all: Command[];
  errors: string[];
  warnings: string[];
}

/**
 * Resolve the command set from config: built-in modes (optionally filtered)
 * plus custom commands. Invalid custom commands are reported, not fatal.
 */
export function resolveCommands(
  customCommands: CustomCommandConfig[] | undefined,
  hiddenBuiltIns: string[] | undefined,
): CommandSet {
  const errors: string[] = [];
  const warnings: string[] = [];
  const hidden = new Set(hiddenBuiltIns ?? []);
  const power = BUILT_IN_COMMANDS.find((c) => c.id === POWER_COMMAND_ID)!;
  const modes = BUILT_IN_COMMANDS.filter((c) => c.kind === 'mode' && !hidden.has(c.id));
  const buttons: Command[] = [];
  const seen = new Set(BUILT_IN_COMMANDS.map((c) => c.id));

  (customCommands ?? []).forEach((cfg, i) => {
    try {
      const cmd = parseCustomCommand(cfg, i);
      let id = cmd.id;
      for (let n = 2; seen.has(id); n++) {
        id = `${cmd.id}-${n}`;
      }
      cmd.id = id;
      seen.add(id);
      if (!isStandardBody(cmd.body)) {
        warnings.push(`custom command "${cmd.name}" has a non-standard body (${toHex(cmd.body)}); sending it as-is`);
      }
      (cmd.kind === 'button' ? buttons : modes).push(cmd);
    } catch (e) {
      errors.push(`customCommands[${i}] (${cfg?.name ?? 'unnamed'}): ${(e as Error).message}`);
    }
  });

  return { power, modes, buttons, all: [power, ...modes, ...buttons], errors, warnings };
}

export function findCommand(idOrName: string, set: readonly Command[] = BUILT_IN_COMMANDS): Command | undefined {
  const needle = idOrName.trim().toLowerCase();
  return set.find((c) => c.id === needle || c.name.toLowerCase() === needle || slugify(c.name) === needle);
}
