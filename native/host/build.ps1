$ErrorActionPreference = 'Stop'
$previousFlags = $env:RUSTFLAGS
try {
  # The helper uses Windows raw DLL imports and no CRT. rust-lld ships with Rust.
  $env:RUSTFLAGS = '-C linker=rust-lld.exe -C link-arg=/NODEFAULTLIB -C link-arg=/ENTRY:mainCRTStartup -C link-arg=/SUBSYSTEM:CONSOLE'
  cargo build --manifest-path (Join-Path $PSScriptRoot 'Cargo.toml') --target-dir (Join-Path $PSScriptRoot 'target') --release --offline
  if ($LASTEXITCODE -ne 0) { throw 'Native helper build failed' }
} finally { $env:RUSTFLAGS = $previousFlags }
