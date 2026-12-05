/**
 * Advertising packets captured from the LEDUP app and replayed successfully
 * by the ESPHome "LEDUP bridge" (github.com/ottoxgam/LEDUP-Christmas-Tree,
 * ledup_bridge.yaml). Full legacy advertising data, 23 bytes each.
 */
export const CAPTURED_PACKETS: Record<string, string[]> = {
  'power': [
    '02010213fff0ff6db643645d16fb6d1a52f6a8aeb41ce4',
    '02010213fff0ff6db643645d16fb6d1a50f6a8aeb686d1',
    '02010213fff0ff6db643645d16fb6d1a23f6a8aec7b7bb',
    '02010213fff0ff6db643645d16fb6d1a59f6a8aeb91578',
    '02010213fff0ff6db643645d16fb6d1a56f6a8aeb0288f',
    '02010213fff0ff6db643645d16fb6d1a5ff6a8aebb9f60',
  ],
  'steady-ww': [
    '02010213fff0ff6db643645d16fb6d1aa9f6aeaea795c8',
    '02010213fff0ff6db643645d16fb6d1ab5f6aeaeab89c1',
    '02010213fff0ff6db643645d16fb6d1ab8f6aeaeb48b55',
    '02010213fff0ff6db643645d16fb6d1aacf6aeaea07e9a',
    '02010213fff0ff6db643645d16fb6d1aabf6aeaea50ffd',
    '02010213fff0ff6db643645d16fb6d1aadf6aeaea3a1a3',
  ],
  'steady-multi': [
    '02010213fff0ff6db643645d16fb6d1ae2f6abaeba82bc',
    '02010213fff0ff6db643645d16fb6d1af3f6abaed57798',
    '02010213fff0ff6db643645d16fb6d1aedf6abaecb70b4',
    '02010213fff0ff6db643645d16fb6d1aeff6abaec9ea81',
    '02010213fff0ff6db643645d16fb6d1ae4f6abaec0c75b',
    '02010213fff0ff6db643645d16fb6d1aeaf6abaec26d19',
  ],
  'twinkle-ww': [
    '02010213fff0ff6db643645d16fb6d1a06f6b4aeee8761',
    '02010213fff0ff6db643645d16fb6d1a0bf6b4aef5a1b3',
    '02010213fff0ff6db643645d16fb6d1a13f6b4aefd89d1',
    '02010213fff0ff6db643645d16fb6d1a00f6b4aeec0d79',
    '02010213fff0ff6db643645d16fb6d1a04f6b4aee83912',
    '02010213fff0ff6db643645d16fb6d1a3cf6b4aee08010',
  ],
  'slow-fade-ww': [
    '02010213fff0ff6db643645d16fb6d1a31f6a1aefa076f',
    '02010213fff0ff6db643645d16fb6d1a21f6a1aeeac6cb',
    '02010213fff0ff6db643645d16fb6d1a27f6a1aef4a109',
    '02010213fff0ff6db643645d16fb6d1a25f6a1aef63b3c',
    '02010213fff0ff6db643645d16fb6d1a29f6a1aef22f0d',
    '02010213fff0ff6db643645d16fb6d1a5df6a1aeee21ef',
  ],
  'slow-fade-multi': [
    '02010213fff0ff6db643645d16fb6d1a4af6acaeeae6d2',
    '02010213fff0ff6db643645d16fb6d1a44f6acaee84c90',
    '02010213fff0ff6db643645d16fb6d1a57f6acaef9c838',
    '02010213fff0ff6db643645d16fb6d1a47f6acaee9099c',
    '02010213fff0ff6db643645d16fb6d1a4cf6acaef0a556',
    '02010213fff0ff6db643645d16fb6d1a43f6acaeed3df7',
  ],
};

/** hxlight_v0 'light off' vector from the ha-ble-adv test suite (manufacturer data incl. company id). */
export const HXLIGHT_VECTOR = 'f0ff6db643593a60a7a163e406b951fb284b19290cb45986a118';
