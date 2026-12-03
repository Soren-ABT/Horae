/**
 * Gate 0 (H-00): the desktop suite must launch the real Electron binary.
 *
 * Playwright starts Electron with `--inspect=0 --remote-debugging-port=0`. When
 * the shell that runs `pnpm desktop:test` was itself started by an Electron
 * application, it inherits `ELECTRON_RUN_AS_NODE=1`. Electron then boots as
 * plain Node, every Chromium switch becomes an unknown Node option, and the
 * process dies with `bad option: --remote-debugging-port=0` before Playwright
 * can attach. The symptom looks like a Playwright/Electron version conflict; it
 * is an inherited-environment conflict, and it is silent because the flag is not
 * part of this repository's own configuration.
 *
 * Workers are forked after global setup and inherit this process's environment,
 * and every spec hands `...process.env` to `electron.launch`. Clearing the flag
 * here therefore covers the whole suite without touching product code or specs.
 */

/** Environment variables that only make sense for the host that launched the run. */
const HOST_ONLY_ELECTRON_ENV = ['ELECTRON_RUN_AS_NODE'] as const;

/** Drops host-only Electron switches. Returns the names that were present. */
export function clearHostOnlyElectronEnv(env: Record<string, string | undefined>): string[] {
  const cleared: string[] = [];
  for (const name of HOST_ONLY_ELECTRON_ENV) {
    if (env[name] === undefined) continue;
    delete env[name];
    cleared.push(name);
  }
  return cleared;
}

export default function globalSetup(): void {
  const cleared = clearHostOnlyElectronEnv(process.env);
  if (cleared.length)
    process.stdout.write(
      `e2e: cleared host-only Electron env (${cleared.join(', ')}) so specs launch the real binary\n`,
    );
  // A launch that still carries the flag would fail as "Process failed to launch!"
  // on every spec; refuse to start instead of reporting 23 unexplained failures.
  if (process.env.ELECTRON_RUN_AS_NODE !== undefined)
    throw new Error('E2E_HOST_ONLY_ENV_NOT_CLEARED');
}
