import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { once } from 'node:events';
import { dirname, join } from 'node:path';
import { WINRT_OCR_SCRIPT } from './winrt-ocr-script.js';

/** The parent guards this process before sending the first raster byte. */
await once(process.stdin, 'readable');
const root = process.env.SystemRoot;
const executable = root && join(root, 'System32/WindowsPowerShell/v1.0/powershell.exe');
if (!executable || !existsSync(executable)) {
  process.stdin.resume();
  process.stdout.write('{"kind":"unavailable"}\n');
} else {
  const script = Buffer.from(WINRT_OCR_SCRIPT, 'utf16le').toString('base64');
  // No breakaway flags. Windows assigns this process to the existing parser job.
  const child = spawn(
    executable,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', script],
    { cwd: dirname(executable), windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] },
  );
  child.stdin.on('error', () => {});
  process.stdin.pipe(child.stdin);
  child.stdout.pipe(process.stdout, { end: false });
  const [code] = await once(child, 'close');
  process.exitCode = code ?? 1;
}
