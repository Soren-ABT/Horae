$ErrorActionPreference = 'Stop'
$previousFlags = $env:RUSTFLAGS
try {
  # Isolated output: never replace a helper held by an existing user daemon.
  $env:RUSTFLAGS = '-C linker=rust-lld.exe -C link-arg=/NODEFAULTLIB -C link-arg=/ENTRY:mainCRTStartup -C link-arg=/SUBSYSTEM:CONSOLE'
  cargo build --manifest-path (Join-Path $PSScriptRoot 'Cargo.toml') --target-dir (Join-Path $PSScriptRoot 'target/documents-v1') --release --offline
  if ($LASTEXITCODE -ne 0) { throw 'Document helper build failed' }
} finally { $env:RUSTFLAGS = $previousFlags }
