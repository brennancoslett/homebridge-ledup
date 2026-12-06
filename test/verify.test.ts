import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { silentLogger } from '../src/transport';
import { CommandVerifier } from '../src/verify';

describe('CommandVerifier', () => {
  const on = { power: true, mode: 'twinkle-ww' };
  const off = { power: false, mode: 'twinkle-ww' };

  it('substitutes {state} and {mode} and maps exit 0 to a match', async () => {
    const v = new CommandVerifier('test "{state}:{mode}" = "on:twinkle-ww"', silentLogger);
    assert.equal(await v.verify(on), 'match');
  });

  it('maps exit 1 to a mismatch', async () => {
    const v = new CommandVerifier('test "{state}" = on', silentLogger);
    assert.equal(await v.verify(off), 'mismatch');
  });

  it('passes the expected state in the environment', async () => {
    const v = new CommandVerifier('test "$LEDUP_EXPECTED_STATE" = off && test "$LEDUP_EXPECTED_MODE" = twinkle-ww', silentLogger);
    assert.equal(await v.verify(off), 'match');
  });

  it('treats other exit codes, missing commands and timeouts as unknown', async () => {
    assert.equal(await new CommandVerifier('exit 3', silentLogger).verify(on), 'unknown');
    assert.equal(await new CommandVerifier('/nonexistent/check-tree', silentLogger).verify(on), 'unknown');
    assert.equal(await new CommandVerifier('sleep 5', silentLogger, 200).verify(on), 'unknown');
  });
});
