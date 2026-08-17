<#
.SYNOPSIS
    Verifies the whole Obscura repository: typechecks, tests, builds, and — most importantly —
    checks that the Kotlin and TypeScript crypto implementations still agree.

.DESCRIPTION
    Run this before every commit that touches crypto.

    The cross-implementation vector check is the one that matters. If the Kotlin and TypeScript
    implementations diverge, a vault written on Android will not open on the web, and the failure
    is silent and permanent for anything written in between.

.EXAMPLE
    pwsh tools/verify.ps1
    pwsh tools/verify.ps1 -SkipKotlin        # skip everything Android
    pwsh tools/verify.ps1 -SkipAndroidApp    # keep the JVM crypto checks, skip the APK build
#>
[CmdletBinding()]
param(
    [switch]$SkipKotlin,
    [switch]$SkipWeb,
    # The :app build is the slow step (~90s) and needs the Android SDK. The :core-crypto checks
    # underneath it need neither, which is why they can still run when this is set.
    [switch]$SkipAndroidApp,
    [switch]$SkipDesktop
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$failures = @()

function Step {
    param([string]$Name, [scriptblock]$Action)
    Write-Host ""
    Write-Host "=== $Name ===" -ForegroundColor Cyan
    try {
        & $Action
        if ($LASTEXITCODE -ne 0 -and $null -ne $LASTEXITCODE) {
            throw "exit code $LASTEXITCODE"
        }
        Write-Host "PASS  $Name" -ForegroundColor Green
    } catch {
        Write-Host "FAIL  $Name -- $_" -ForegroundColor Red
        $script:failures += $Name
    }
}

Push-Location $repo
try {
    Step "crypto-core: typecheck" { npm run typecheck -w '@obscura/crypto-core' }
    Step "crypto-core: unit tests" { npm run test -w '@obscura/crypto-core' }
    Step "crypto-core: build" { npm run build -w '@obscura/crypto-core' }

    Step "crypto-core: vectors are current" {
        npm run vectors -w '@obscura/crypto-core'
        # Regenerating must be a no-op. A diff here means the wire format changed — which is fine
        # if intended, and a silent compatibility break if not.
        $changed = git status --porcelain -- packages/crypto-core/vectors 2>$null
        if ($LASTEXITCODE -eq 0 -and $changed) {
            throw "vectors changed after regeneration -- the format moved:`n$changed"
        }
        $global:LASTEXITCODE = 0
    }

    Step "server: typecheck" { npm run typecheck -w '@obscura/server' }
    Step "server: TOTP RFC vectors" { npm run test -w '@obscura/server' }

    if (-not $SkipWeb) {
        Step "web: build" { npm run build -w '@obscura/web' }
    }

    if (-not $SkipKotlin) {
        # Gradle is the gate now that the Android SDK is installed. It compiles the whole pure-JVM
        # module and runs the vectors, the whole-vault fixture, and the Drive client under JUnit.
        #
        # The hand-rolled `kotlinc` invocation this replaces existed only because there was no SDK
        # and therefore no working Gradle; it had to list every source file by hand, which meant a
        # new file was silently excluded from verification until someone remembered to add it.
        $androidDir = Join-Path $repo 'android'
        $gradlew = Join-Path $androidDir 'gradlew.bat'
        $studio = 'C:\Program Files\Android\Android Studio'
        $sdk = Join-Path $env:LOCALAPPDATA 'Android\Sdk'

        if (-not $env:JAVA_HOME -and (Test-Path (Join-Path $studio 'jbr'))) {
            $env:JAVA_HOME = Join-Path $studio 'jbr'
        }
        if (-not $env:ANDROID_HOME -and (Test-Path $sdk)) { $env:ANDROID_HOME = $sdk }

        Step "android/core-crypto: vectors, vault fixture, Drive client" {
            if (-not (Test-Path $gradlew)) { throw "Gradle wrapper not found (use -SkipKotlin to bypass)" }
            Push-Location $androidDir
            try { & $gradlew :core-crypto:test --console=plain } finally { Pop-Location }
        }

        if (-not $SkipAndroidApp) {
            Step "android/app: assemble both variants + lint" {
                if (-not $env:ANDROID_HOME) {
                    throw "Android SDK not found; set ANDROID_HOME or pass -SkipAndroidApp"
                }
                Push-Location $androidDir
                try {
                    # Both flavours. The foss variant is the one most users on a de-Googled OS will
                    # install, so "it still builds without the Play libraries" has to be a checked
                    # fact rather than an assumption.
                    #
                    # lintDebug as well as assembling: lint is what catches the manifest and
                    # resource mistakes that compile perfectly well and fail on a device.
                    & $gradlew :app:assembleFossDebug :app:assemblePlayDebug :app:assembleFossRelease `
                        :app:lintFossDebug --console=plain
                } finally { Pop-Location }
            }

            Step "android/app: the foss variant contains no Google code" {
                # The claim is checkable, so it is checked. A dependency moved back to
                # `implementation` by accident would otherwise reintroduce Google's libraries into
                # the build people chose specifically to avoid them.
                $apk = Get-ChildItem -Path (Join-Path $androidDir 'app\build\outputs\apk\foss') `
                    -Recurse -Filter '*foss-debug.apk' -ErrorAction SilentlyContinue |
                    Select-Object -First 1
                if (-not $apk) { throw "foss APK not found" }

                Add-Type -AssemblyName System.IO.Compression.FileSystem
                $zip = [System.IO.Compression.ZipFile]::OpenRead($apk.FullName)
                try {
                    $hits = @()
                    foreach ($entry in $zip.Entries) {
                        if ($entry.FullName -notmatch '\.dex$') { continue }
                        $buffer = New-Object System.IO.MemoryStream
                        $entry.Open().CopyTo($buffer)
                        $text = [System.Text.Encoding]::ASCII.GetString($buffer.ToArray())
                        foreach ($needle in @('Lcom/google/android/gms', 'Landroidx/credentials')) {
                            if ($text.Contains($needle)) { $hits += "$($entry.FullName): $needle" }
                        }
                    }
                    if ($hits) { throw "Google classes in the foss APK:`n$($hits -join "`n")" }
                } finally { $zip.Dispose() }
                $global:LASTEXITCODE = 0
            }
        }
    }

    if (-not $SkipDesktop) {
        # The third implementation. Two implementations agreeing proves they match each other; a
        # third, written from the specification rather than ported, is the closest available check
        # that the specification is what both of them actually implement.
        Step "desktop: C# implementation vs the shared vectors" {
            $vectors = Join-Path $repo 'desktop\Obscura.Vectors\Obscura.Vectors.csproj'
            if (-not (Test-Path $vectors)) { throw "desktop project not found (use -SkipDesktop)" }
            dotnet build $vectors -v q --nologo
            if ($LASTEXITCODE -ne 0) { throw "build failed" }
            & (Join-Path $repo 'desktop\Obscura.Vectors\bin\Debug\net9.0\Obscura.Vectors.exe') `
                (Join-Path $repo 'packages\crypto-core\vectors')
        }

        # The check the vectors cannot make.
        #
        # Vectors prove each implementation reproduces the reference's output. They cannot prove the
        # reverse — that what one implementation *writes* is readable by the others — because every
        # fixture came from the reference. That gap let filename handling diverge across all three
        # implementations without a single test going red, so this leg runs the other way, on one
        # real folder on a real disk:
        #
        #   C#          creates the vault, three files, a sealed key backup
        #   TypeScript  opens it, reads all three byte-for-byte, opens and re-seals the backup, writes
        #   Kotlin      opens it, reads what both wrote, re-seals, writes
        #   C#          reads everything back
        #
        # Skipped along with either the Kotlin or the desktop leg, since it needs all three.
        if (-not $SkipKotlin) {
            Step "cross-implementation: live three-way interop on a real folder" {
                $dir = Join-Path ([System.IO.Path]::GetTempPath()) "obscura-interop-$PID"
                $exe = Join-Path $repo 'desktop\Obscura.Vectors\bin\Debug\net9.0\Obscura.Vectors.exe'

                & $exe --emit-interop $dir
                if ($LASTEXITCODE -ne 0) { throw "C# could not emit the interop vault" }

                Push-Location (Join-Path $repo 'packages\crypto-core')
                try {
                    node --experimental-strip-types scripts/interop-leg.ts $dir
                    if ($LASTEXITCODE -ne 0) { throw "the TypeScript leg failed" }
                } finally { Pop-Location }

                Push-Location (Join-Path $repo 'android')
                try {
                    & ./gradlew :core-crypto:interop "-Pdir=$dir" --no-daemon -q
                    if ($LASTEXITCODE -ne 0) { throw "the Kotlin leg failed" }
                } finally { Pop-Location }

                & $exe --read-interop $dir
                if ($LASTEXITCODE -ne 0) { throw "C# could not read the folder back" }

                Remove-Item -Recurse -Force $dir -ErrorAction SilentlyContinue
            }
        }

        Step "desktop: Avalonia app builds" {
            dotnet build (Join-Path $repo 'desktop\Obscura.Desktop\Obscura.Desktop.csproj') -v q --nologo
        }
    }

    Step "no key material in logging calls" {
        # Cheap guard against the classic mistake. Intent is not a control; a grep is.
        $pattern = '(console\.(log|warn|error)|println|Console\.WriteLine|Log\.[dviwe])\([^)]*(masterKey|encKey|macKey|fileKey|\bkek\b|password|recoverySecret|prfOutput)'
        $hits = Get-ChildItem -Path "$repo\packages", "$repo\apps", "$repo\android", "$repo\desktop" -Recurse `
            -Include *.ts, *.tsx, *.kt, *.cs -ErrorAction SilentlyContinue |
            Where-Object { $_.FullName -notmatch '\\(node_modules|dist|build|bin|obj)\\' } |
            Select-String -Pattern $pattern
        if ($hits) {
            $hits | ForEach-Object { Write-Host "  $($_.Path):$($_.LineNumber)" -ForegroundColor Red }
            throw "possible key material in a logging call"
        }
        $global:LASTEXITCODE = 0
    }
} finally {
    Pop-Location
}

Write-Host ""
Write-Host ("=" * 62)
if ($failures.Count -eq 0) {
    Write-Host "ALL CHECKS PASSED" -ForegroundColor Green
    exit 0
}
Write-Host "FAILED: $($failures -join ', ')" -ForegroundColor Red
exit 1
