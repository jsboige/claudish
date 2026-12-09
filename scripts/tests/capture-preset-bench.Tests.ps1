#requires -Version 5.1
<#
    capture-preset-bench.ps1 (#1403): the instrument that chose the small-set
    pack preset, and the one a seat measures its own late sets with.

    No real 7z anywhere near these: the fakes are .cmd doubles, as in the
    capture-archive suites. The bench is called IN PROCESS (it ends on `exit`,
    which returns to the caller with $LASTEXITCODE), because the culture test
    needs the calling thread's culture to be a decimal-comma one.
#>
BeforeAll {
    $script:RepoRoot  = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
    $script:BenchPath = Join-Path $script:RepoRoot 'scripts\capture-preset-bench.ps1'
    Import-Module (Join-Path $script:RepoRoot 'scripts\lib\claudish-engine.psm1') -Force -DisableNameChecking

    $script:Root = Join-Path ([System.IO.Path]::GetTempPath()) ("cpb-" + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $script:Root -Force | Out-Null
    # Three "captures" of 300 000 bytes each: 900 000 bytes = 0.86 MB, a figure
    # that survives the CSV's two decimals.
    $script:InDir = Join-Path $script:Root 'in'
    New-Item -ItemType Directory -Path $script:InDir -Force | Out-Null
    $script:Names = @(1..3 | ForEach-Object { "req-1-$_-2026-12-01T00-00-0$_-000Z-direct.json" })
    foreach ($n in $script:Names) { [System.IO.File]::WriteAllBytes((Join-Path $script:InDir $n), (New-Object byte[] 300000)) }
    $script:ListFile = Join-Path $script:Root 'in.lst'
    [System.IO.File]::WriteAllLines($script:ListFile, $script:Names, (New-Object System.Text.UTF8Encoding($false)))

    function New-Fake7z([string]$Name, [string[]]$Lines) {
        $path = Join-Path $script:Root $Name
        [System.IO.File]::WriteAllText($path, (($Lines -join "`r`n") + "`r`n"), (New-Object System.Text.ASCIIEncoding))
        return $path
    }
    # Good: `a` writes a 6-byte archive at the .7z argument, `t` answers from
    # existence. Fail: `a` refuses (rc 5). Wedged: `a` sleeps about 8 s.
    $find = 'for %%F in (%*) do if /i "%%~xF"==".7z" set "TARGET=%%~fF"'
    $script:Good7z   = New-Fake7z 'good.cmd'  @('@echo off', 'setlocal', 'set "MODE=%~1"', 'set "TARGET="', $find,
                                                 'if /i "%MODE%"=="a" goto add', 'exit /b 0', ':add',
                                                 'if not defined TARGET exit /b 1', 'echo fake> "%TARGET%"', 'exit /b 0')
    $script:Fail7z   = New-Fake7z 'fail.cmd'  @('@echo off', 'setlocal', 'set "MODE=%~1"', 'if /i "%MODE%"=="a" exit /b 5', 'exit /b 0')
    $script:Wedge7z  = New-Fake7z 'wedge.cmd' @('@echo off', 'setlocal', 'set "MODE=%~1"', 'if /i "%MODE%"=="a" ping -n 9 127.0.0.1 >nul', 'exit /b 0')

    function New-BenchCsv { return (Join-Path $script:Root ("bench-{0}.csv" -f [guid]::NewGuid().ToString('N'))) }
}
AfterAll {
    Remove-Item -Recurse -Force $script:Root -ErrorAction SilentlyContinue
}

Describe 'capture-preset-bench.ps1 (#1403)' {
    It 'parses under this interpreter' {
        $errors = $null
        [void][System.Management.Automation.Language.Parser]::ParseFile($script:BenchPath, [ref]$null, [ref]$errors)
        @($errors).Count | Should -Be 0
    }

    It 'carries no copy of the pack switches: they are read from Get-CapturePackPreset' {
        $text = Get-Content -LiteralPath $script:BenchPath -Raw
        $text | Should -Not -Match "'-m[xdf]="
        # One CALL: the prose of the header names the function a second time.
        @([regex]::Matches($text, '\(Get-CapturePackPreset -RawBytes')).Count | Should -Be 1
    }

    # Read the contract WITHOUT running the script (#1596). Invoking the bench
    # with a mandatory parameter missing does not throw when stdin is a console:
    # PowerShell prints "Supply values for the following parameters:" and waits
    # forever (measured 08/12, 8 min on `bun run test:scripts`). Get-Command
    # parses the file and never executes a line.
    It 'declares InputDir, ListFile and OutCsv as MANDATORY' {
        $params = (Get-Command -Name $script:BenchPath).Parameters
        foreach ($name in 'InputDir', 'ListFile', 'OutCsv') {
            $mandatory = @($params[$name].Attributes |
                Where-Object { $_ -is [System.Management.Automation.ParameterAttribute] } |
                Where-Object { $_.Mandatory })
            $mandatory.Count | Should -BeGreaterOrEqual 1 -Because "$name must be mandatory"
        }
    }

    It 'never CALLS the bench without all three mandatory values: a console-attached stdin would turn the mistake into an endless prompt' {
        # A call is ANY line that runs the bench -- `& $script:BenchPath` alone
        # or wrapped (`{ & $script:BenchPath ... } | Should -Throw`, the shape
        # that blocked in #1596); a comment line is not a call. Every call must
        # name the three mandatory parameters on that same line. The pin reads
        # this file's own text, so it cannot prompt and cannot hang -- and it
        # covers calls added after it was written.
        $text  = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'capture-preset-bench.Tests.ps1') -Raw
        $calls = @([regex]::Matches($text, '(?m)^(?![ \t]*#)[^\r\n]*&\s*\$script:BenchPath\b[^\r\n]*'))
        $calls.Count | Should -BeGreaterOrEqual 6
        $bare = @($calls | Where-Object {
                $_.Value -notmatch '-InputDir\b' -or
                $_.Value -notmatch '-ListFile\b' -or
                $_.Value -notmatch '-OutCsv\b'
            } | ForEach-Object { $_.Value.Trim() })
        ($bare -join ' || ') | Should -Be ''
    }

    It 'refreshes the Process before every sample: .NET caches its counters, so an unrefreshed peak is the first sample written large' {
        $text    = Get-Content -LiteralPath $script:BenchPath -Raw
        $loop    = $text.IndexOf('while (-not $p.HasExited) {')
        $refresh = $text.IndexOf('$p.Refresh()', [Math]::Max(0, $loop))
        $read    = $text.IndexOf('$p.PrivateMemorySize64 -gt $peakPrivate', [Math]::Max(0, $loop))
        $bound   = $text.IndexOf('if ($sw.Elapsed.TotalSeconds -ge $TimeoutSec)', [Math]::Max(0, $loop))
        $loop    | Should -BeGreaterOrEqual 0
        $refresh | Should -BeGreaterThan $loop
        $read    | Should -BeGreaterThan $refresh
        $bound   | Should -BeGreaterThan $read
    }

    It 'writes one row per preset, in the order asked, with the MODULE switches - and leaves no archive behind' {
        $csv = New-BenchCsv
        & $script:BenchPath -InputDir $script:InDir -ListFile $script:ListFile -OutCsv $csv -SevenZip $script:Good7z *> $null
        $LASTEXITCODE | Should -Be 0
        $lines = @(Get-Content -LiteralPath $csv)
        $lines[0] | Should -Be 'list,preset,switches,run,rc,timeout,wall_s,cpu_s,peak_private_mb,peak_paged_mb,raw_mb,archive_mb,mb_per_s,base_archive_mb'
        $lines.Count | Should -Be 3
        $rows = @(Import-Csv -LiteralPath $csv)
        ($rows | ForEach-Object { $_.preset }) -join ',' | Should -Be 'day,small'
        $rows[0].switches | Should -Be ((Get-CapturePackPreset -RawBytes 1 -SmallSetMaxMB 0).Switches -join ' ')
        $rows[1].switches | Should -Be ((Get-CapturePackPreset -RawBytes 1 -SmallSetMaxMB 1).Switches -join ' ')
        foreach ($r in $rows) {
            $r.rc      | Should -Be '0'
            $r.timeout | Should -Be 'False'
            $r.raw_mb  | Should -Be '0.86'      # 900 000 bytes, in 1 048 576-byte MB
            $r.list    | Should -Be 'in.lst'
        }
        Test-Path -LiteralPath (Join-Path $script:Root 'capture-preset-bench-work') | Should -BeFalse
    }

    It 'writes invariant decimals under a decimal-comma culture: a fr-FR seat must not split a column in two' {
        $csv = New-BenchCsv
        $thread = [System.Threading.Thread]::CurrentThread
        $saved  = $thread.CurrentCulture
        try {
            $thread.CurrentCulture = [System.Globalization.CultureInfo]::GetCultureInfo('fr-FR')
            & $script:BenchPath -InputDir $script:InDir -ListFile $script:ListFile -OutCsv $csv -SevenZip $script:Good7z -Presets small *> $null
        } finally {
            $thread.CurrentCulture = $saved
        }
        $LASTEXITCODE | Should -Be 0
        $row = @(Get-Content -LiteralPath $csv)[1]
        ($row -split ',').Count | Should -Be 14
        ($row -split ',')[6] | Should -Match '^\d+\.\d$'      # wall_s: a decimal POINT
        ($row -split ',')[10] | Should -Be '0.86'
    }

    It '-BaseArchive: the run starts from a COPY, the base keeps its bytes, and archive_mb is the growth' {
        # 2 bytes: smaller than the fake's 6-byte archive, so the growth is positive.
        $base = Join-Path $script:Root 'captures-2026-12-01.7z'
        [System.IO.File]::WriteAllText($base, 'xx')
        $csv = New-BenchCsv
        & $script:BenchPath -InputDir $script:InDir -ListFile $script:ListFile -OutCsv $csv -SevenZip $script:Good7z -Presets small -BaseArchive $base *> $null
        $LASTEXITCODE | Should -Be 0
        [System.IO.File]::ReadAllText($base) | Should -Be 'xx'
        $row = @(Import-Csv -LiteralPath $csv)[0]
        # 4 bytes of growth and a 2-byte base, each rounded at two decimals.
        $row.archive_mb      | Should -Be '0.00'
        $row.base_archive_mb | Should -Be '0.00'
    }

    It 'a 7z that fails is a non-zero exit and a row that says so' {
        $csv = New-BenchCsv
        & $script:BenchPath -InputDir $script:InDir -ListFile $script:ListFile -OutCsv $csv -SevenZip $script:Fail7z -Presets day *> $null
        $LASTEXITCODE | Should -Be 1
        $rows = @(Import-Csv -LiteralPath $csv)
        $rows.Count | Should -Be 1
        $rows[0].rc | Should -Be '5'
    }

    It 'a wedged pack is killed at -TimeoutSec: timeout=True, exit 1, and the bench returns' {
        $csv = New-BenchCsv
        $sw = [Diagnostics.Stopwatch]::StartNew()
        & $script:BenchPath -InputDir $script:InDir -ListFile $script:ListFile -OutCsv $csv -SevenZip $script:Wedge7z -Presets day -TimeoutSec 1 *> $null
        $elapsed = $sw.Elapsed.TotalSeconds
        $LASTEXITCODE | Should -Be 1
        $rows = @(Import-Csv -LiteralPath $csv)
        $rows.Count | Should -Be 1
        $rows[0].timeout | Should -Be 'True'
        # The double sleeps about 8 s: anything under 6 means the bound fired.
        $elapsed | Should -BeLessThan 6
    }

    It 'a missing input exits 2 before any row is written' {
        $csv = New-BenchCsv
        & $script:BenchPath -InputDir (Join-Path $script:Root 'nope') -ListFile $script:ListFile -OutCsv $csv -SevenZip $script:Good7z *> $null
        $LASTEXITCODE | Should -Be 2
        Test-Path -LiteralPath $csv | Should -BeFalse
    }
}
