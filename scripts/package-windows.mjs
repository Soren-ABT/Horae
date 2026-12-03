if (process.platform !== 'win32' || process.arch !== 'x64')
  throw new Error('The Windows package requires an x64 Windows build host.');
await import('./package-desktop.mjs');
