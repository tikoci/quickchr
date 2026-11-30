# CLI boot/configuration with the same assertions as the library example.
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/../common.ps1"
$env:QUICKCHR = $script:Quickchr
& bun run "$PSScriptRoot/mlag.ts" --cli @args
if ($LASTEXITCODE -ne 0) { throw "MLAG example failed ($LASTEXITCODE)" }
