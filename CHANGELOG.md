# Changelog

## 1.0.0

First public release.

- Power, five built-in modes, custom commands, and an optional TV-style accessory with a mode picker.
- Reliable on/off (`statelessPower`, default on): On sends the last mode, Off sends the mode then Power, so both work whatever state the tree is in.
- Overlapping HomeKit requests are queued, so turning on from the TV accessory no longer sends Power twice.
- Falls back to a 100 ms advertising interval on controllers that reject 20 ms (e.g. Raspberry Pi 4); 1 s broadcasts by default.
- Optional `verifyCommand`: a shell command run after each change (e.g. a camera check). Exit 1 makes the plugin re-send, up to `verifyRetries` times.
- Tested on a Home Accents Holiday tree from a Raspberry Pi 4 running Homebridge 2.5.
