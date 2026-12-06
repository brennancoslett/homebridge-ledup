import type { PlatformConfig } from 'homebridge';
import type { CustomCommandConfig } from './commands';
import type { TransportName } from './transport';

export const PLATFORM_NAME = 'LedupTree';
export const PLUGIN_NAME = 'homebridge-ledup';

export interface LedupPlatformConfig extends PlatformConfig {
  /** Accessory name shown in the Home app. */
  name?: string;
  /** "switches" (bridged, default) or "television" (external accessory with a mode picker). */
  presentation?: 'switches' | 'television';
  /** Television only: publish as a separate accessory (default true) or keep it on the bridge (false). */
  publishExternally?: boolean;
  /** Built-in mode ids to hide. */
  hiddenModes?: string[];
  customCommands?: CustomCommandConfig[];
  /** Add a momentary "Power Toggle" switch that toggles the tree without changing HomeKit state. */
  showResyncButton?: boolean;
  /** Use mode commands so on/off work whatever state the tree is in (default true). */
  statelessPower?: boolean;
  /** Only when statelessPower is false: send Power before a mode if HomeKit thinks the tree is off. */
  powerOnBeforeMode?: boolean;

  /** Shell command run after each power/mode change; {state} is on/off. Exit 0 = matches, 1 = doesn't. */
  verifyCommand?: string;
  /** With verifyCommand: Off sends only Power when the tree is believed on (default true). */
  fastOff?: boolean;
  verifyDelayMs?: number;
  verifyRetries?: number;
  verifyTimeoutMs?: number;

  transport?: TransportName;
  hciDevice?: number;
  useSudo?: boolean;
  burstMs?: number;
  /** Broadcast length of the mode command sent just before Power when turning off (statelessPower). */
  leadBurstMs?: number;
  advertisingIntervalMs?: number;
  channel37Only?: boolean;
}
