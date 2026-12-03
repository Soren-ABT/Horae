$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$runtimeRoot = Join-Path $projectRoot '.tools'
$version = (Get-Content -LiteralPath (Join-Path $projectRoot '.node-version') -Raw).Trim()
if ($version -notmatch '^24\.\d+\.\d+$') { throw 'Unexpected Node version' }
$name = "node-v$version-win-x64"
$nodePath = Join-Path $runtimeRoot "$name\node.exe"
if (-not (Test-Path -LiteralPath $nodePath)) {
    New-Item -ItemType Directory -Force -Path $runtimeRoot | Out-Null
    $archive = Join-Path $runtimeRoot "$name.zip"
    $checksums = Join-Path $runtimeRoot "SHASUMS256-$version.txt"
    Invoke-WebRequest -Uri "https://nodejs.org/dist/v$version/SHASUMS256.txt" -OutFile $checksums
    Invoke-WebRequest -Uri "https://nodejs.org/dist/v$version/$name.zip" -OutFile $archive
    $line = Get-Content -LiteralPath $checksums | Where-Object { $_.EndsWith("  $name.zip") }
    if (@($line).Count -ne 1) { throw 'Expected exactly one official checksum' }
    $expected = ($line -split '\s+')[0]
    if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expected) {
        throw 'Node archive checksum mismatch'
    }
    Expand-Archive -LiteralPath $archive -DestinationPath $runtimeRoot -Force
}
& $nodePath --version
Write-Output "Project runtime: $nodePath"
Write-Output 'This script does not change the global Node installation or PATH.'
