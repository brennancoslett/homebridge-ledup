# Changelog

## 1.1.0

- Instant Off with a verify command (`fastOff`, default on): when the tree is believed on, Off sends only Power, so the broadcast starts ~30 ms after the tap (was ~1.5 s). If the tree was actually off, the check catches it and runs the full off sequence.
- Without a verify command, Off's leading mode command is a short broadcast (`leadBurstMs`, default 300 ms): ~0.5 s instead of ~1.5 s.
- The Home app no longer waits for the broadcast to finish: state updates immediately and is rolled back if sending fails.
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
