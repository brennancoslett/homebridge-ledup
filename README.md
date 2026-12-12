# homebridge-ledup

[![verified-by-homebridge](https://img.shields.io/badge/_-verified-blueviolet?color=%23491F59&style=flat&logoColor=%23FFFFFF&logo=homebridge)](https://github.com/homebridge/homebridge/wiki/Verified-Plugins)

Homebridge plugin for pre-lit Christmas trees controlled by the **LEDUP** iPhone app (Home Depot's Home Accents Holiday trees and similar). It sends the same Bluetooth LE broadcasts the app does, so the tree shows up in Apple Home with:

- **Power**
- **Mode switches** (they act like radio buttons): Steady Warm White, Steady Multicolor, Twinkle Warm White, Slow Fade Warm White, Slow Fade Multicolor
- **Custom commands** for any other button in the app (other effects, brightness, timer, …), captured with the bundled `ledup learn` tool
- An optional **TV-style accessory** that shows the modes as a picker

You don't pair anything. The tree only listens for broadcasts, so the Raspberry Pi just needs to be in Bluetooth range (roughly the same room, ~10 m).

> **Status.** Working on a real tree: power and all five built-in modes have been tested from a Raspberry Pi 4 running Homebridge 2.5. The encoder also reproduces all 36 packets captured from the app byte-for-byte. If your tree doesn't react, try `ledup send power` from the Pi first (see [Testing from the command line](#testing-from-the-command-line)).

---

## Requirements

- Raspberry Pi (3/4/5/Zero 2 W) or other Linux box with a Bluetooth adapter, running Homebridge 1.8+ or 2.x
- Node.js 20, 22, 24 or 26
- BlueZ (standard on Raspberry Pi OS)

## Install

**Homebridge UI:** open *Plugins*, search for **LEDUP**, and install *LEDUP Christmas Tree*.

**Command line:** in your Homebridge storage directory (where `config.json` lives, `/var/lib/homebridge` on the Raspberry Pi image), as the user that owns it:

```bash
npm install homebridge-ledup
```

The plugin has an optional native module for raw Bluetooth sockets. If it can't build (no compiler), the plugin still works through `hcitool`; install the build tools first if you want it: `sudo apt install -y build-essential python3`.

Then grant Bluetooth permissions ([below](#bluetooth-permissions)) and restart Homebridge.

<details>
<summary>Installing from source</summary>

```bash
git clone https://github.com/brennancoslett/homebridge-ledup.git
cd homebridge-ledup
npm install
npm test
npm pack          # creates homebridge-ledup-<version>.tgz
```

Copy the `.tgz` somewhere permanent on the Homebridge machine (e.g. `/var/lib/homebridge/local-plugins/`) and run `npm install ./local-plugins/homebridge-ledup-<version>.tgz` in the storage directory, as the user that owns it.

</details>

## Bluetooth permissions

To make the tree's radio frames, the plugin has to set the advertising bytes exactly. BlueZ's normal D-Bus advertising API reorders the data and breaks them, so the plugin talks to the adapter with raw HCI commands. Linux only allows that with the `CAP_NET_RAW` capability.

**Recommended:** give the Node.js binary that runs Homebridge raw-Bluetooth capability:

```bash
# Homebridge Raspberry Pi image:
sudo setcap 'cap_net_raw,cap_net_admin+eip' "$(readlink -f /opt/homebridge/bin/node)"
# Any other install:
sudo setcap 'cap_net_raw,cap_net_admin+eip' "$(readlink -f "$(which node)")"
```

Redo this after every Node.js update (e.g. after `hb-service update-node`), because the new binary won't have the capability. This is the same step other Bluetooth Homebridge plugins (noble/bleno-based ones) require.

**Alternative 1, hcitool with its own capability:** set `"transport": "hcitool"` and give only `hcitool` the capability, instead of every Node.js process:

```bash
sudo setcap 'cap_net_raw,cap_net_admin+eip' /usr/bin/hcitool
```

A `bluez` package update replaces `hcitool` and drops the capability. To re-apply it automatically after every apt run:

```bash
echo 'DPkg::Post-Invoke { "if [ -x /usr/bin/hcitool ]; then /usr/sbin/setcap cap_net_raw,cap_net_admin+eip /usr/bin/hcitool || true; fi"; };' \
  | sudo tee /etc/apt/apt.conf.d/99-hcitool-cap
```

**Alternative 2, hcitool through sudo:** set `"transport": "hcitool"` and `"useSudo": true`. The plugin then runs `sudo -n hcitool cmd …` for each HCI command, which needs passwordless sudo for the Homebridge user and is slower.

Both alternatives need `hcitool` (part of `bluez` on Raspberry Pi OS Bookworm; it's deprecated and may be missing on newer releases).

Make sure Bluetooth is on: `bluetoothctl power on` (and `sudo rfkill unblock bluetooth` if needed).

## Configuration

Use the plugin's settings page in the Homebridge UI, or add this to `config.json`:

```json
{
  "platforms": [
    {
      "platform": "LedupTree",
      "name": "Christmas Tree"
    }
  ]
}
```

All options:

| Option | Default | Description |
| --- | --- | --- |
| `name` | `Christmas Tree` | Accessory name. |
| `presentation` | `switches` | `switches`: Power plus one switch per mode, bridged. `television`: a TV-style accessory where power is Active and the modes are inputs, so the Home app shows a picker. By default the TV accessory is published separately (in the Home app use *Add Accessory → More options…* and enter the bridge's setup code); set `publishExternally` to `false` to keep it on the bridge. |
| `publishExternally` | `true` | Television only. `true`: a separate accessory you add with the bridge's setup code. `false`: keep it on the bridge with your other accessories (no separate pairing). HomeKit supports only one TV-type accessory per bridge. Switching makes it a new accessory in the Home app, so remove the old one. |
| `hiddenModes` | `[]` | Built-in modes to hide: `steady-ww`, `steady-multi`, `twinkle-ww`, `slow-fade-ww`, `slow-fade-multi`. |
| `customCommands` | `[]` | Extra commands, see [Adding more buttons](#adding-more-buttons-ledup-learn). |
| `showResyncButton` | `false` | Adds a momentary **Power Toggle** switch that toggles the tree *without* changing HomeKit's power state, see [Keeping HomeKit in sync](#keeping-homekit-in-sync). |
| `statelessPower` | `true` | Make on/off independent of the tree's real state. **On** sends the current mode (any mode command turns the tree on); **Off** sends the mode and then Power. A missed or doubled command can't leave the tree stuck on. Side effect: turning off a tree that's already off makes it flash on for about a second. Set `false` to use plain Power toggles. |
| `verifyCommand` | none | Shell command to check the real tree after each on/off/mode change, see [Verifying with a camera](#verifying-with-a-camera-or-anything-else). |
| `fastOff` | `true` | With `verifyCommand`: when the tree is believed on, Off sends only Power, so it goes dark immediately. If the belief was wrong, the check catches it and runs the full off sequence. |
| `verifyDelayMs` | `4000` | Wait this long after a command before verifying. |
| `verifyRetries` | `1` | How many times to re-send after a mismatch. |
| `verifyTimeoutMs` | `30000` | Give up on a verify command that runs longer than this. |
| `powerOnBeforeMode` | `true` | Only used when `statelessPower` is `false`: if HomeKit thinks the tree is off when you pick a mode, send Power first. |
| `transport` | `auto` | `auto` (raw HCI socket, falling back to hcitool), `hci-socket`, `hcitool`, or `dry-run` (just logs the packets). |
| `hciDevice` | `0` | Which adapter (`hci0`, `hci1`, …). |
| `useSudo` | `false` | Run `hcitool` through `sudo -n`. |
| `leadBurstMs` | `300` | With `statelessPower`, the broadcast length of the mode command sent just before Power when turning off. The tree goes dark when Power starts, so shorter means a faster Off. |
| `burstMs` | `1000` | How long each command is broadcast. Longer is more reliable; 400 ms (about 4 packets at a 100 ms interval) was sometimes missed. |
| `advertisingIntervalMs` | `20` | Advertising interval during a burst (20 ms is the minimum allowed). Controllers that still follow the pre-Bluetooth-5 100 ms minimum (e.g. the Raspberry Pi 4) reject 20 ms; the plugin then switches to 100 ms automatically. |
| `channel37Only` | `false` | The tree listens only on BLE channel 37. Turning this on puts the whole burst on that channel. Leave it off unless commands are being missed. |

### Example with custom commands

```json
{
  "platform": "LedupTree",
  "name": "Christmas Tree",
  "showResyncButton": true,
  "customCommands": [
    { "name": "Fast Fade Multicolor", "type": "mode", "body": "08005affffff3a0817ff12" },
    { "name": "Brighter", "type": "button", "body": "08005affffff2b0821ff20" }
  ]
}
```

(These bodies are made-up examples. Capture your own with `ledup learn`.)

## How it behaves in HomeKit

- **Power on** restores the last mode you picked (the first mode if none has been picked yet). **Power off** sends that mode and then the tree's power toggle, so the tree ends up off whatever state it was in (see `statelessPower`).
- **Mode switches** act as a group: turning one on selects that mode and turns the others off. Turning off the active mode turns the tree off.
- **Buttons** (custom commands with `"type": "button"`) send once, then flip back off.
- The state survives Homebridge restarts. It's stored in `<storage>/homebridge-ledup/state.json`.

### Keeping HomeKit in sync

The tree can't report its state, and its only power command is a toggle. With `statelessPower` (the default) that mostly doesn't matter: On and Off always end in the requested state, so if HomeKit and the tree ever disagree, just tap the state you want. An "off at bedtime" automation will turn the tree off even if HomeKit already thinks it's off.

With `statelessPower` disabled, a missed command or the physical remote can leave HomeKit showing the opposite of reality. Enable `showResyncButton` and tap **Power Toggle** once to flip the real tree without changing what HomeKit shows, or toggle Power in HomeKit twice.

Note: several people report that these trees come back in a "demo" mode after a power cut. If you run the tree from a smart plug, add an automation that selects your preferred mode a few seconds after the plug turns on.

### All trees in range respond

The LEDUP protocol has no per-tree address: every captured command uses the same fixed ID bytes. Every LEDUP tree within range will react to the same commands, just like with the app.

### Verifying with a camera (or anything else)

The tree can't confirm it received a command. If you have another way to see it, such as a camera pointed at the tree or a smart plug that reports power draw, set `verifyCommand` and the plugin will check after each change and correct a missed command.

```json
"verifyCommand": "/home/pi/check-tree.sh {state}"
```

- It runs `verifyDelayMs` (4 s) after each on, off or mode change, through `/bin/sh -c`, as the Homebridge user.
- `{state}` is replaced with `on` or `off`, and `{mode}` with the mode id. Both are also in the environment as `LEDUP_EXPECTED_STATE` and `LEDUP_EXPECTED_MODE`.
- **Exit 0**: the tree matches. **Exit 1**: it doesn't, so the plugin re-sends (up to `verifyRetries` times) and checks again. **Anything else**, or running past `verifyTimeoutMs`: the plugin logs a warning and leaves it.
- With `statelessPower` the re-send repeats the same sequence. With plain toggles it sends one Power toggle.
- A new command cancels a pending check for an older one.

Output from the command shows in the Homebridge log in debug mode.

## Testing from the command line

The plugin ships a `ledup` CLI. On the Homebridge image it's at `/var/lib/homebridge/node_modules/.bin/ledup`. Run it with `sudo` unless you granted the capability above.

```bash
LEDUP=/var/lib/homebridge/node_modules/.bin/ledup

$LEDUP list                         # built-in commands
sudo $LEDUP send power              # toggle the tree
sudo $LEDUP send twinkle-ww         # change mode
sudo $LEDUP send power --verbose    # show every HCI command and its status
$LEDUP encode steady-ww             # show the bytes that would be sent
$LEDUP decode 02010213fff0ff6db6…   # decode a captured advertisement
```

If `send` succeeds but the tree doesn't react:

1. Move the Pi closer to the tree.
2. Try `--burst 1000` (a longer broadcast).
3. Try `--ch37` (channel 37 only).

## Adding more buttons (`ledup learn`)

The built-in list covers the six commands that have been captured publicly. The LEDUP app has more (other effects, multicolor variants, brightness, timers). To add them, let the Pi listen while you press buttons in the app:

```bash
sudo /var/lib/homebridge/node_modules/.bin/ledup learn
```

1. Stand near the Pi with the LEDUP app open.
2. Press one button at a time, a few seconds apart, and note the order you pressed them in. Each new command is printed as it's seen.
3. Press Ctrl+C. The tool prints a ready-to-paste `customCommands` JSON snippet.
4. Rename the entries to match the buttons and paste them into your config.

Notes:

- `learn` uses the raw HCI socket (exact bytes, needs root/`CAP_NET_RAW`) plus BlueZ over D-Bus (parsed data, works without root). The summary line `Saw N advertisement(s)` tells you whether scanning works at all.
- You can also capture with another phone running a BLE scanner app such as nRF Connect: find the advertisement that appears when you press a button, copy its raw bytes, and run `ledup decode <hex>`.
- If a captured body is printed as "non-standard layout", it's still usable. The plugin sends it as-is and only refreshes its counter.

## How it works

The tree's controller isn't a Bluetooth device. It's a cheap 2.4 GHz receiver (XN297/BK242x class) that listens on the frequency of BLE advertising channel 37 (2402 MHz) for its own sync word. The phone app makes an ordinary BLE advertisement whose bytes are chosen so that, after the BLE radio's mandatory channel-37 *data whitening*, the bits on air are exactly the receiver's raw frame.

Advertising data (23 bytes):

```
02 01 02                 Flags AD structure
13 ff f0 ff              Manufacturer data, company id 0xFFF0
<16 bytes>               raw frame XOR BLE ch37 whitening (PDU offset 15)
```

Raw frame after de-whitening:

```
a2 1f 5a                 sync word
08 00 5a ff ff ff        constant
S                        S = X + K (mod 256), K is fixed per command
08                       constant
CMD                      command code
ff                       constant
X                        rolling counter (receiver ignores repeats)
CRC16                    CRC-16/X-25 over the 11 body bytes, little-endian
```

| Command | CMD | K |
| --- | --- | --- |
| Power (toggle) | `0x10` | `0x01` |
| Steady Warm White | `0x16` | `0x57` |
| Steady Multicolor | `0x13` | `0xbf` |
| Twinkle Warm White | `0x0c` | `0x07` |
| Slow Fade Warm White | `0x19` | `0x2c` |
| Slow Fade Multicolor | `0x14` | `0x47` |

Because the whitening keystream depends on the byte position in the packet, the flags and manufacturer-data structures must come first and in exactly this order. That's why the plugin uses raw HCI commands instead of BlueZ's advertising API. On adapters where the kernel has already switched to the extended advertising command set, the plugin automatically uses the extended commands with a legacy PDU.

The same receiver family (identical sync word, CRC and whitening alignment) is used by the "hxlight" lamps supported by [ha-ble-adv](https://github.com/NicoIIT/ha-ble-adv). The test suite cross-checks against one of that project's test vectors.

## Troubleshooting

| Log message | Fix |
| --- | --- |
| `no permission to open hci0` | Run the `setcap` command above, then restart Homebridge. |
| `@abandonware/bluetooth-hci-socket is not installed or failed to build` | `sudo apt install build-essential python3`, then reinstall the plugin. Or use `"transport": "hcitool"`. |
| `hci0 is down` | `bluetoothctl power on` / `sudo rfkill unblock bluetooth` |
| `… failed with HCI status 0x0c (command disallowed)` | Something else on the Pi is advertising. Stop other BLE-advertising plugins or services and try again. |
| HomeKit shows the wrong state | Tap the state you want; with `statelessPower` on, it always lands there. Otherwise use the **Power Toggle** resync button. |
| Tree sometimes ignores a command | Increase `burstMs` or move the Pi closer. |

To see each packet and HCI command, run Homebridge in debug mode (`-D`, or enable debug in the Homebridge UI settings).

## Development

```bash
npm install
npm test        # build + unit tests (protocol, HCI encoding, controller)
```

`"transport": "dry-run"` lets you run the plugin in Homebridge without Bluetooth. Every packet is logged instead of transmitted.

## Credits

- Packet captures and the working ESPHome bridge: [ottoxgam/LEDUP-Christmas-Tree](https://github.com/ottoxgam/LEDUP-Christmas-Tree) (via the [Home Assistant community thread](https://community.home-assistant.io/t/led-ble-device-addition-ledup-christmas-tree/488153)).
- Receiver-family insight (sync word, whitening alignment, CRC): the hxlight codec in [NicoIIT/ha-ble-adv](https://github.com/NicoIIT/ha-ble-adv).

Not affiliated with Home Depot, Home Accents Holiday or the LEDUP app.

## Releasing

1. Bump `version` in `package.json` (and `package-lock.json`) and add a section to `CHANGELOG.md`.
2. Commit, then tag and push: `git tag -a v1.2.0 -m "homebridge-ledup 1.2.0" && git push origin master v1.2.0`.
3. The **Release** workflow tests and publishes to npm with [trusted publishing](https://docs.npmjs.com/trusted-publishers) (no token; the package page shows provenance). Create the GitHub release with the changelog section.

To publish an existing tag again (for example after a failed run), start the Release workflow by hand from the Actions tab and enter the tag.
