import { execFile } from 'node:child_process';
import type { TreeState, Verifier, VerifyResult } from './controller';
import type { Logger } from './transport';

export const DEFAULT_VERIFY_TIMEOUT_MS = 30000;

/**
 * Runs a user-configured shell command to check the real tree, e.g. a script
 * that looks at it through a camera.
 *
 * Placeholders: `{state}` becomes `on`/`off`, `{mode}` the mode id (or empty).
 * The same values are in the environment as LEDUP_EXPECTED_STATE and
 * LEDUP_EXPECTED_MODE. Exit code 0 means the tree matches, 1 means it
 * doesn't, anything else (or a timeout) means the check couldn't tell.
 */
export class CommandVerifier implements Verifier {
  constructor(
    private readonly command: string,
    private readonly log: Logger,
    private readonly timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
    private readonly shell = '/bin/sh',
  ) {}

  verify(expected: TreeState): Promise<VerifyResult> {
    const state = expected.power ? 'on' : 'off';
    const mode = expected.mode ?? '';
    const command = this.command.replace(/\{state\}/g, state).replace(/\{mode\}/g, mode);
    return new Promise((resolve) => {
      execFile(
        this.shell,
        ['-c', command],
        { timeout: this.timeoutMs, env: { ...process.env, LEDUP_EXPECTED_STATE: state, LEDUP_EXPECTED_MODE: mode } },
        (err, stdout, stderr) => {
          const output = `${String(stdout).trim()} ${String(stderr).trim()}`.trim();
          if (output) {
            this.log.debug(`verify command output: ${output}`);
          }
          if (!err) {
            resolve('match');
            return;
          }
          // For a process that ran, `code` is its exit status (a number);
          // for one that couldn't start it's an errno string like ENOENT.
          const e = err as unknown as { code?: number | string; killed?: boolean };
          if (e.code === 1) {
            resolve('mismatch');
            return;
          }
          const why = e.killed ? `timed out after ${this.timeoutMs} ms` : `exit code ${String(e.code)}`;
          this.log.warn(`verify command failed (${why})${output ? `: ${output.slice(0, 200)}` : ''}`);
          resolve('unknown');
        },
      );
    });
  }
}
