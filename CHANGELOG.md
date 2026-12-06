# Changelog

## 1.1.0

- Faster Off: the mode command sent before Power is now a short broadcast (`leadBurstMs`, default 300 ms), so the tree goes dark about 0.5 s after the tap instead of 1.5 s.
- A burst of taps goes straight to the last one: requests replaced by a newer tap before they start are skipped, so the tree doesn't flicker through every state.
- Verification runs once, for the final state, after a burst of taps; a check or correction for a replaced request is dropped.
- `publishExternally: false` keeps the TV-style accessory on the bridge instead of a separately paired accessory.
- The "turning tree on" log line names the mode.
- Tests run on Node 20 again.

## 1.0.0

First public release.

- Power, five built-in modes, custom commands, and an optional TV-style accessory with a mode picker.
- Reliable on/off (`statelessPower`, default on): On sends the last mode, Off sends the mode then Power, so both work whatever state the tree is in.
- Overlapping HomeKit requests are queued, so turning on from the TV accessory no longer sends Power twice.
- Falls back to a 100 ms advertising interval on controllers that reject 20 ms (e.g. Raspberry Pi 4); 1 s broadcasts by default.
- Optional `verifyCommand`: a shell command run after each change (e.g. a camera check). Exit 1 makes the plugin re-send, up to `verifyRetries` times.
- Tested on a Home Accents Holiday tree from a Raspberry Pi 4 running Homebridge 2.5.
