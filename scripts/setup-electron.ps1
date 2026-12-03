$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT -or
    [Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne [Runtime.InteropServices.Architecture]::X64) {
    throw 'This preparation script supports Windows x64 only.'
}
$packageRoot = Join-Path $projectRoot 'node_modules\electron'
$manifestPath = Join-Path $packageRoot 'package.json'
if (-not (Test-Path -LiteralPath $manifestPath)) {
    throw 'Run pnpm install --frozen-lockfile first.'
}
$version = (Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json).version
$locked = (Get-Content -LiteralPath (Join-Path $projectRoot 'package.json') -Raw | ConvertFrom-Json).devDependencies.electron
if ($version -notmatch '^\d+\.\d+\.\d+$' -or $version -ne $locked) {
    throw 'Installed Electron must match the exact project dependency.'
}
$archiveName = "electron-v$version-win32-x64.zip"
$checksums = Get-Content -LiteralPath (Join-Path $packageRoot 'checksums.json') -Raw | ConvertFrom-Json
$expected = $checksums.$archiveName
if ($expected -notmatch '^[a-f0-9]{64}$') { throw 'No packaged checksum for this Electron archive.' }
$cacheRoot = Join-Path $projectRoot '.cache\electron'
New-Item -ItemType Directory -Force -Path $cacheRoot | Out-Null
$archive = Join-Path $cacheRoot $archiveName
if (-not (Test-Path -LiteralPath $archive)) {
    Invoke-WebRequest -Uri "https://github.com/electron/electron/releases/download/v$version/$archiveName" -OutFile $archive
}
if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expected) {
    throw 'Electron archive checksum mismatch. The archive was not extracted.'
}
$destination = Join-Path $packageRoot 'dist'
Expand-Archive -LiteralPath $archive -DestinationPath $destination -Force
$actual = (Get-Content -LiteralPath (Join-Path $destination 'version') -Raw).Trim().TrimStart('v')
if ($actual -ne $version -or -not (Test-Path -LiteralPath (Join-Path $destination 'electron.exe'))) {
    throw 'Unexpected Electron distribution.'
}
[IO.File]::WriteAllText((Join-Path $packageRoot 'path.txt'), 'electron.exe', [Text.UTF8Encoding]::new($false))
Write-Output "Electron $version prepared from the checksum-verified official archive."
Write-Output 'No global installation or PATH change was made.'
