<#
.SYNOPSIS
    The whole release gate in one command: every implementation, every app, and the check that they
    still open each other's vaults.

.DESCRIPTION
    Run this before every commit that touches the format or anything that writes to a vault.

    The TypeScript leg goes first because the others read what it makes: the test vectors and the
    built console. After that the Android, desktop and browser legs do not depend on each other and
    run side by side. The three-way interop check comes last because it needs all of them.

    Each leg writes its own log to tools/logs. A leg that fails prints the end of its log.

.EXAMPLE
    pwsh tools/verify.ps1
    pwsh tools/verify.ps1 -Install           # npm ci first, for a fresh clone
    pwsh tools/verify.ps1 -SkipAndroid       # no Android SDK here (also skips interop)
    pwsh tools/verify.ps1 -SkipE2E           # no Chrome here
    pwsh tools/verify.ps1 -Phone             # and the journey through the app on a connected device

.NOTES
    -Phone wants exactly one device or emulator (or ANDROID_SERIAL), in English, Android 8 or newer, without
    an Obscura vault on it. It installs the app and REMOVES it at the end, with everything in it.
#>
[CmdletBinding()]
param(
    [switch]$Install,
    [switch]$SkipAndroid,
    [switch]$SkipDesktop,
    [switch]$SkipE2E,
    [switch]$Phone
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$logs = Join-Path $PSScriptRoot 'logs'
New-Item -ItemType Directory -Force $logs | Out-Null

$studioJdk = 'C:\Program Files\Android\Android Studio\jbr'
if (-not $env:JAVA_HOME -and (Test-Path $studioJdk)) { $env:JAVA_HOME = $studioJdk }
if (-not $env:ANDROID_HOME -and $env:LOCALAPPDATA) {
    $sdk = Join-Path $env:LOCALAPPDATA 'Android\Sdk'
    if (Test-Path $sdk) { $env:ANDROID_HOME = $sdk }
}

# Runs one leg. A leg is an ordered list of steps and stops at the first one that fails, because the
# later steps of a leg use what the earlier ones built. Every step's exit code is read straight after
# the command: a check placed in between once reset it, and a failed generator passed.
$runLeg = {
    param($Leg, $Repo, $Logs)
    $ErrorActionPreference = 'Stop'
    $log = Join-Path $Logs "$($Leg.Name).log"
    Set-Content -Path $log -Value "" -Encoding utf8
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    foreach ($step in $Leg.Steps) {
        Add-Content $log "`n=== $($step.Name) ==="
        Push-Location (Join-Path $Repo $step.In)
        try {
            $global:LASTEXITCODE = 0
            $arguments = $step.Args
            & $step.Exe @arguments *>> $log
            $code = $LASTEXITCODE
        } catch {
            Add-Content $log $_.ToString()
            $code = 1
        } finally {
            Pop-Location
        }
        if ($code -ne 0) {
            return [pscustomobject]@{ Name = $Leg.Name; Ok = $false; Step = $step.Name; Seconds = [int]$clock.Elapsed.TotalSeconds; Log = $log }
        }
    }
    [pscustomobject]@{ Name = $Leg.Name; Ok = $true; Step = ''; Seconds = [int]$clock.Elapsed.TotalSeconds; Log = $log }
}

function New-Step([string]$Name, [string]$In, [string]$Exe, [string[]]$Arguments) {
    @{ Name = $Name; In = $In; Exe = $Exe; Args = $Arguments }
}

$results = [System.Collections.Generic.List[object]]::new()

function Show-Result($result) {
    $script:results.Add($result)
    if ($result.Ok) {
        Write-Host ("PASS  {0}  ({1}s)" -f $result.Name, $result.Seconds) -ForegroundColor Green
    } else {
        Write-Host ("FAIL  {0}: {1}  ({2}s)" -f $result.Name, $result.Step, $result.Seconds) -ForegroundColor Red
        Get-Content $result.Log -Tail 40 | ForEach-Object { Write-Host "      $_" }
        Write-Host "      full log: $($result.Log)"
    }
}

function Invoke-Legs([object[]]$Legs) {
    if (-not $Legs) { return }
    $jobs = @(foreach ($leg in $Legs) { Start-ThreadJob -ScriptBlock $runLeg -ArgumentList $leg, $repo, $logs })
    foreach ($job in $jobs) { Show-Result ($job | Receive-Job -Wait -AutoRemoveJob | Select-Object -Last 1) }
}

function Complete-Gate {
    Write-Host ''
    $failed = @($results | Where-Object { -not $_.Ok })
    if ($failed.Count -eq 0) {
        Write-Host 'ALL CHECKS PASSED' -ForegroundColor Green
        if ($skipped) { Write-Host "Not run: $($skipped -join ', ')" -ForegroundColor Yellow }
        exit 0
    }
    Write-Host "FAILED: $($failed.Name -join ', ')" -ForegroundColor Red
    exit 1
}

$skipped = @()
if ($SkipAndroid) { $skipped += 'android' }
if ($SkipDesktop) { $skipped += 'desktop' }
if ($SkipAndroid -or $SkipDesktop) { $skipped += 'interop' }
if ($SkipE2E) { $skipped += 'browser' }
if (-not $Phone) { $skipped += 'phone' }

$npm = $IsWindows ? 'npm.cmd' : 'npm'
$gradle = Join-Path $repo ($IsWindows ? 'android/gradlew.bat' : 'android/gradlew')

# -- 1. TypeScript, and what the other legs read ------------------------------------------------
$first = @()
if ($Install) { $first += New-Step 'install' '.' $npm @('ci') }
$first += New-Step 'repository rules' '.' 'node' @('tools/check-repo.mjs')
$first += New-Step 'build' '.' $npm @('run', 'build')
$first += New-Step 'typecheck' '.' $npm @('run', 'typecheck')
$first += New-Step 'vectors regenerate' '.' $npm @('run', 'vectors')
$first += New-Step 'vectors are unchanged' '.' 'git' @('diff', '--exit-code', '--stat', '--', 'packages/crypto-core/vectors')
$first += New-Step 'crypto-core tests' '.' $npm @('run', 'test', '-w', '@obscura/crypto-core')
$first += New-Step 'server tests' '.' $npm @('run', 'test', '-w', '@obscura/server')
Invoke-Legs @(@{ Name = 'typescript'; Steps = $first })
if (-not $results[0].Ok) { Complete-Gate }

# -- 2. Everything that only needs the first leg -------------------------------------------------
$legs = @()
if (-not $SkipAndroid) {
    # One Gradle call, so that it shares one configuration and runs its own tasks in parallel.
    # Release as well as debug: R8 only runs on release, and a keep rule that stops working shows up
    # nowhere else. Both flavours, because the Google-free one is the one most likely to break unseen.
    $legs += @{ Name = 'android'; Steps = @(
        (New-Step 'core tests, both variants, lint' 'android' $gradle @(':core-crypto:test', ':app:assembleFossDebug',
            ':app:assemblePlayDebug', ':app:assembleFossRelease', ':app:lintFossDebug', '--parallel', '--console=plain')),
        (New-Step 'no Google code in the foss build' '.' 'node' @('--single-threaded', 'tools/check-foss-apk.mjs'))
    ) }
}
if (-not $SkipDesktop) {
    $legs += @{ Name = 'desktop'; Steps = @(
        (New-Step 'build the app and its journey' 'desktop' 'dotnet' @('build', 'Obscura.UiTests/Obscura.UiTests.csproj', '-v', 'q', '--nologo')),
        (New-Step 'build the vector runner' 'desktop' 'dotnet' @('build', 'Obscura.Vectors/Obscura.Vectors.csproj', '-v', 'q', '--nologo')),
        (New-Step 'shared vectors' 'desktop' 'dotnet' @('run', '--no-build', '--project', 'Obscura.Vectors', '--', '../packages/crypto-core/vectors')),
        (New-Step 'journey through the app' 'desktop' 'dotnet' @('run', '--no-build', '--project', 'Obscura.UiTests'))
    ) }
}
if (-not $SkipE2E) {
    $legs += @{ Name = 'browser'; Steps = @((New-Step 'journey through the console' '.' $npm @('run', 'e2e', '-w', '@obscura/web'))) }
}
Invoke-Legs $legs

# -- 3. One real folder, opened and written by all three -----------------------------------------
# The vectors prove that each implementation reproduces the reference. They cannot prove that what
# one of them writes is readable by the others. This does, on a real disk.
$broken = @($results | Where-Object { -not $_.Ok -and $_.Name -in 'android', 'desktop' })
if (-not $SkipAndroid -and -not $SkipDesktop -and $broken.Count -eq 0) {
    Invoke-Legs @(@{ Name = 'interop'; Steps = @((New-Step 'C#, TypeScript, Kotlin, C#' '.' 'node' @('tools/interop.mjs'))) })
}

# -- 4. The app on a device, only when asked ------------------------------------------------------
if ($Phone) {
    Invoke-Legs @(@{ Name = 'phone'; Steps = @((New-Step 'journey through the app' 'android' $gradle @(':app:connectedFossDebugAndroidTest', '--console=plain'))) })
}

Complete-Gate
