# Guard for #1870: a PowerShell child the suites start runs WITHOUT the
# seat's profile (-NoProfile / -nop).
#
# WHY. The session-watch real-scan pin stands the suite's own PowerShell in
# for python. Started without the flag, a 5.1 child loads the seat's profile
# first: on myia-po-2024 its chcp line printed 'Page de codes active : 65001'
# on stdout before the scan's JSON, and ConvertFrom-Json failed on 'Page'.
# Under pwsh 7 the seat's profile prints nothing, and a hosted runner has no
# profile - the defect is invisible in both, which is why a SEAT read found
# it (22/12, bun run test:scripts:win51: 1 failed / 2119 passed).
#
# WHY A GUARD AND NOT A FIX ALONE. A suite child answers for a tick that a
# seat runs on its own interpreter; a profile that prints turns any child's
# stdout into a different text on that seat. The scheduled-task recipes have
# the sibling guard (task-recipe-noprofile.Tests.ps1, #1871); this one covers
# the suites, and reads the PARSED code, not comments.
#
# WHAT COUNTS AS A LAUNCH. A site the parsed code proves to be a PowerShell
# host: an invocation whose head is one (& powershell.exe ..., & $shell ...),
# a Start-Process whose -FilePath is one, a ProcessStartInfo whose .FileName
# is assigned one. The host is known by its name, by the suite's own process
# ((Get-Process -Id $PID).Path), or by a variable this file binds to either -
# ANY binding in the file, so that the reader errs toward seeing a launch,
# never toward missing one.
#
# WHERE THE FLAG MAY STAND. In the site's own text before -File / -Command /
# -EncodedCommand, or carried by a variable the site reads ($childArgs, @a).
# A bare variable is read the way PowerShell scopes it: the bindings of the
# site's own scope that stand BEFORE it (the last '=', then the '+='), else
# those of an enclosing function / Describe / Context / It; a scope-qualified
# name ($script:x) is read file-wide. So a flagged $childArgs of one Describe
# does not cover a bare launch of another, and a bare re-binding in the same
# scope shadows the flagged one.
#
# WHAT IT DOES NOT READ. A PowerShell command line written as TEXT and handed
# to another launcher (a cmd /c string, a task action, a script a test writes
# for its child): this guard sees launches, not strings. Nor an argument list
# grown by .Add() calls, nor a name bound only through a param() block. A red
# verdict names its site: an empty offender list read as a pass is the
# instrument-blindness trap, hence the control tests first.
# Pure ASCII on purpose (#519).
Describe 'PowerShell children of the suites load no profile (#1870)' {
    BeforeAll {
        $script:TestsDir = $PSScriptRoot

        function Get-Text($Ast) { return $Ast.Extent.Text }

        function Test-IsHost([string]$Name) {
            return ($Name -match '^(?i)(powershell|pwsh)$')
        }

        function Get-BareName([string]$Text) {
            # 'powershell.exe', '"C:\...\pwsh.exe"', '$PSHOME\pwsh.exe'
            try { return [IO.Path]::GetFileNameWithoutExtension($Text.Trim().Trim('"', "'")) } catch { return '' }
        }

        function Test-TextNamesHost([string]$Text) {
            # (Get-Process -Id $PID).Path, $PSHOME\pwsh.exe, (Get-Command pwsh).Source,
            # a conditional pick or a path that ends in the host
            return ($Text -match '(?i)Get-Process\s+-Id\s+\$PID|(?<![\w-])(?:pwsh|powershell)(?:\.exe)?(?![\w-])')
        }

        function Test-VariableNamesHost($Ctx, [string]$VariablePath, [int]$Depth) {
            # does ANY binding of this variable in the file make it a host
            if ($Depth -ge 3) { return $false }
            foreach ($b in $Ctx.Assignments) {
                if ($b.Left -isnot [System.Management.Automation.Language.VariableExpressionAst]) { continue }
                if ($b.Left.VariablePath.UserPath -ne $VariablePath) { continue }
                # a scriptblock literal is a body to run, not an interpreter
                if ($b.Right -is [System.Management.Automation.Language.ScriptBlockExpressionAst]) { continue }
                if (Get-HostFromText $Ctx (Get-Text $b.Right) $Depth) { return $true }
            }
            return $false
        }

        function Get-HostFromText($Ctx, [string]$Text, [int]$Depth) {
            # 'powershell' when the expression IS a PowerShell host, else $null
            $t = $Text.Trim()
            if (Test-IsHost (Get-BareName $t)) { return 'powershell' }
            $m = [regex]::Match($t, '^\$([\w:]+)$')
            if ($m.Success) {
                if (Test-VariableNamesHost $Ctx $m.Groups[1].Value ($Depth + 1)) { return 'powershell' }
                return $null
            }
            if (Test-TextNamesHost $t) { return 'powershell' }
            return $null
        }

        function Test-HasNoProfileFlag([string]$Text) {
            # before -File/-Command/-EncodedCommand only: after it the flag
            # would be an argument of the script, not of the host.
            $commandBody = $Text -split '(?i)(?<![\w-])-(File|Command|EncodedCommand|c|ec)\b' | Select-Object -First 1
            return ($commandBody -match '(?i)(?<![\w-])-(NoProfile|nop)\b')
        }

        function Get-Scope($Ctx, $Node) {
            # the innermost scope owner around a node: a function body, an
            # It, a Describe/Context block - else the whole file. BeforeAll /
            # BeforeEach / AfterAll run in their BLOCK's scope, so they own
            # no scope of their own. A script function parses as
            # FunctionDefinitionAst; FunctionMemberAst is a CLASS METHOD, and
            # testing it alone left every function collapsed into the
            # enclosing scope (a flagged binding in one function covered a
            # bare launch in another).
            for ($n = $Node.Parent; $n; $n = $n.Parent) {
                if ($n -is [System.Management.Automation.Language.FunctionDefinitionAst] -or $n -is [System.Management.Automation.Language.FunctionMemberAst]) { return $n.Extent }
                if ($n -is [System.Management.Automation.Language.CommandAst]) {
                    $head = @($n.CommandElements)[0]
                    if ($head -is [System.Management.Automation.Language.StringConstantExpressionAst] -and $head.Value -match '^(?i)(Describe|Context|It)$') { return $n.Extent }
                }
            }
            return $Ctx.Ast.Extent
        }

        function Get-ReadableBindings($Ctx, [string]$VariablePath, $Site) {
            # what $VariablePath holds at the site. A scope-qualified name is
            # read file-wide (its last writer wins at run time, and no reader
            # can order two BeforeAll blocks); a bare name is read through its
            # scopes, innermost first.
            if ($VariablePath -match ':') {
                return @($Ctx.Assignments | Where-Object {
                    $_.Left -is [System.Management.Automation.Language.VariableExpressionAst] -and $_.Left.VariablePath.UserPath -eq $VariablePath
                })
            }
            $siteScope = Get-Scope $Ctx $Site
            $visible = @($Ctx.Assignments | Where-Object {
                $_.Left -is [System.Management.Automation.Language.VariableExpressionAst] -and $_.Left.VariablePath.UserPath -eq $VariablePath -and
                (Get-Scope $Ctx $_).StartOffset -le $siteScope.StartOffset -and (Get-Scope $Ctx $_).EndOffset -ge $siteScope.EndOffset
            })
            $levels = @($visible | Group-Object { (Get-Scope $Ctx $_).StartOffset } | Sort-Object { [int]$_.Name } -Descending)
            foreach ($level in $levels) {
                if ([int]$level.Name -ne $siteScope.StartOffset) { return @($level.Group) }
                # the site's own scope: what stands BEFORE it - the last '=',
                # then the '+=' after it. Nothing before it means the
                # enclosing scope's binding is the one that runs.
                $plain = $null
                $appends = @()
                foreach ($b in $level.Group) {
                    if ($b.Extent.StartOffset -ge $Site.Extent.StartOffset) { break }
                    if ($b.Operator.ToString() -eq 'Equals') { $plain = $b; $appends = @() } else { $appends += $b }
                }
                if ($plain) { return @($plain) + $appends }
            }
            # a bare name also reads a $script: / $global: binding
            return @($Ctx.Assignments | Where-Object {
                $_.Left -is [System.Management.Automation.Language.VariableExpressionAst] -and $_.Left.VariablePath.UserPath -match '^(?i)(script|global):' -and
                ($_.Left.VariablePath.UserPath -split ':', 2)[1] -eq $VariablePath
            })
        }

        function Test-CarriesNoProfile($Ctx, [string]$Text, $Site, [int]$Depth = 0) {
            # the flag in this text, or in what a variable of this text holds
            # ($a -> $exeArgs -> @('-NoProfile', ...)): three links at most,
            # so a variable bound to itself cannot loop the reader.
            if (Test-HasNoProfileFlag $Text) { return $true }
            if ($Depth -ge 3) { return $false }
            foreach ($m in [regex]::Matches($Text, '\$([\w:]+)')) {
                foreach ($b in (Get-ReadableBindings $Ctx $m.Groups[1].Value $Site)) {
                    if (Test-CarriesNoProfile $Ctx (Get-Text $b.Right) $Site ($Depth + 1)) { return $true }
                }
            }
            return $false
        }

        function Test-SiteCarriesNoProfile($Ctx, $Site) {
            # the site's own text first; then what each of its arguments is
            # bound to ($childArgs, @a -> '$a')
            if (Test-HasNoProfileFlag (Get-Text $Site)) { return $true }
            foreach ($e in @($Site.CommandElements)) {
                if ($e -is [System.Management.Automation.Language.CommandParameterAst]) { continue }
                # a splat's extent reads '@a' (no '$'): rebuild the name
                if ($e -is [System.Management.Automation.Language.VariableExpressionAst]) { $t = '$' + $e.VariablePath.UserPath }
                else { $t = Get-Text $e }
                if (Test-CarriesNoProfile $Ctx $t $Site) { return $true }
            }
            return $false
        }

        function Get-LaunchSites([string]$Path) {
            $tokens = $null
            $errors = $null
            $ast = [System.Management.Automation.Language.Parser]::ParseFile($Path, [ref]$tokens, [ref]$errors)
            $file = Split-Path -Leaf $Path
            if (@($errors).Count -gt 0) {
                return @([pscustomobject]@{ File = $file; Line = 0; Site = 'parse'; Text = $errors[0].Message; Bad = $true; Reason = 'parse error' })
            }
            $Ctx = @{
                Ast = $ast
                Assignments = @($ast.FindAll({ param($a) $a -is [System.Management.Automation.Language.AssignmentStatementAst] }, $true))
            }
            $sites = @()
            foreach ($node in $ast.FindAll({ param($a) $a -is [System.Management.Automation.Language.CommandAst] }, $true)) {
                $elements = @($node.CommandElements)
                if ($elements.Count -eq 0) { continue }
                $text = Get-Text $node
                # 1. an invocation whose head is a PowerShell host
                $headText = Get-Text $elements[0]
                $head = $null
                if ($elements[0] -is [System.Management.Automation.Language.StringConstantExpressionAst]) {
                    if (Test-IsHost (Get-BareName $headText)) { $head = 'host' }
                }
                else { $head = Get-HostFromText $Ctx $headText 0 }
                if ($head) {
                    $sites += [pscustomobject]@{
                        File = $file; Line = $elements[0].Extent.StartLineNumber; Site = ('command: ' + $headText)
                        Text = $text; Bad = (-not (Test-SiteCarriesNoProfile $Ctx $node)); Reason = 'invocation of a PowerShell host'
                    }
                }
                # 2. Start-Process -FilePath <host> ...
                if ($elements[0] -is [System.Management.Automation.Language.StringConstantExpressionAst] -and $elements[0].Value -eq 'Start-Process') {
                    for ($i = 0; $i -lt $elements.Count - 1; $i++) {
                        if ($elements[$i] -isnot [System.Management.Automation.Language.CommandParameterAst]) { continue }
                        if ($elements[$i].ParameterName -ne 'FilePath') { continue }
                        $targetText = Get-Text $elements[$i + 1]
                        if (-not (Get-HostFromText $Ctx $targetText 0)) { continue }
                        $sites += [pscustomobject]@{
                            File = $file; Line = $node.Extent.StartLineNumber; Site = ('Start-Process: -FilePath ' + $targetText)
                            Text = $text; Bad = (-not (Test-SiteCarriesNoProfile $Ctx $node)); Reason = 'Start-Process of a PowerShell host'
                        }
                    }
                }
            }
            # 3. $psi.FileName = <host> ... $psi.Arguments = '...'
            foreach ($assign in $Ctx.Assignments) {
                $leftText = Get-Text $assign.Left
                if ($leftText -notmatch '\.FileName$') { continue }
                if (-not (Get-HostFromText $Ctx (Get-Text $assign.Right) 0)) { continue }
                $obj = $leftText -replace '\.FileName$', ''
                $scope = Get-Scope $Ctx $assign
                $carries = $false
                $argText = ''
                foreach ($other in $Ctx.Assignments) {
                    $otherLeft = Get-Text $other.Left
                    if ($otherLeft -notmatch ('^' + [regex]::Escape($obj) + '\.(Arguments|ArgumentList)$')) { continue }
                    # the same object, in the same scope: a $psi of another
                    # function is another object
                    if ((Get-Scope $Ctx $other).StartOffset -ne $scope.StartOffset) { continue }
                    $argText += ' ' + (Get-Text $other.Right)
                    if (Test-CarriesNoProfile $Ctx (Get-Text $other.Right) $assign) { $carries = $true }
                }
                $sites += [pscustomobject]@{
                    File = $file; Line = $assign.Extent.StartLineNumber; Site = ('ProcessStartInfo: ' + $leftText)
                    Text = $argText.Trim(); Bad = (-not $carries); Reason = 'ProcessStartInfo FileName + Arguments'
                }
            }
            return $sites
        }

        function Get-Marker([string]$Text) {
            # the fixture's own label: the last '<name>.ps1' (a literal of the
            # site) or 'mark-<label>' (a trailing literal, for a flag that
            # travels in a variable and so never shows in the site text)
            $all = [regex]::Matches($Text, '([a-z0-9]+\.ps1|mark-[a-z0-9]+)\b')
            if ($all.Count -eq 0) { return '' }
            return $all[$all.Count - 1].Groups[1].Value
        }

        function Get-Verdict([string]$Path) {
            $sites = @(Get-LaunchSites $Path)
            $names = @($sites | ForEach-Object { Get-Marker $_.Text } | Sort-Object)
            $bad = @($sites | Where-Object { $_.Bad } | ForEach-Object { Get-Marker $_.Text } | Sort-Object)
            return [pscustomobject]@{
                Count = $sites.Count
                Names = ($names -join ' ')
                Bad = ($bad -join ' ')
                Detail = (($sites | ForEach-Object { (Get-Marker $_.Text) + '=' + $_.Bad }) -join ' ')
            }
        }

        $script:AllSites = @()
        Get-ChildItem -LiteralPath $script:TestsDir -Filter '*.ps1' -File | ForEach-Object {
            $script:AllSites += @(Get-LaunchSites $_.FullName)
        }
    }

    It 'the launch forms are recognised, and a bare launch reads bad' {
        $dir = Join-Path $TestDrive 'noprofile-control'
        New-Item -ItemType Directory $dir -Force | Out-Null
        $f = Join-Path $dir 'forms.ps1'
        $forms = @(
            'powershell.exe -NoProfile -File a.ps1',
            'powershell.exe -File b.ps1',
            'Start-Process -FilePath "powershell.exe" -ArgumentList @("-NoProfile", "-File", "c.ps1")',
            'Start-Process -FilePath (Get-Process -Id $PID).Path -ArgumentList @("-File", "d.ps1")',
            '$psi = New-Object System.Diagnostics.ProcessStartInfo',
            '$psi.FileName = "pwsh.exe"',
            '$psi.Arguments = "-NoProfile -File e.ps1"',
            'Start-Process -FilePath (Get-Process -Id $PID).Path -ArgumentList "-NoProfile" -File f.ps1',
            '& (Get-Process -Id $PID).Path -File g.ps1',
            '& $PSHOME\pwsh.exe -NoProfile -File h.ps1',
            '$psi2 = New-Object System.Diagnostics.ProcessStartInfo',
            '$psi2.FileName = "powershell.exe"',
            '$psi2.Arguments = "-File i.ps1"'
        )
        [IO.File]::WriteAllText($f, ($forms -join "`n"))
        $v = Get-Verdict $f
        $v.Count | Should -Be 9 -Because ('every form is a launch: 7 invocations, 2 ProcessStartInfo; read: ' + $v.Detail)
        $v.Names | Should -Be 'a.ps1 b.ps1 c.ps1 d.ps1 e.ps1 f.ps1 g.ps1 h.ps1 i.ps1' -Because ('the marker of each launch; read: ' + $v.Detail)
        $v.Bad | Should -Be 'b.ps1 d.ps1 g.ps1 i.ps1' -Because ('a bare command, a bare Start-Process, a bare $PID-path invocation and a bare ProcessStartInfo read bad; read: ' + $v.Detail)
        # the flag after -File is the SCRIPT's argument, not the host's
        $afterFile = Join-Path $dir 'afterfile.ps1'
        [IO.File]::WriteAllText($afterFile, 'powershell.exe -File a.ps1 -NoProfile')
        (Get-Verdict $afterFile).Bad | Should -Be 'a.ps1' -Because '-NoProfile after -File belongs to the script, not to the host'
    }

    It 'a variable-carried flag is read through the scopes, not across them' {
        $dir = Join-Path $TestDrive 'noprofile-control'
        New-Item -ItemType Directory $dir -Force | Out-Null
        $f = Join-Path $dir 'scopes.ps1'
        $scopes = @(
            '$shell = (Get-Process -Id $PID).Path',
            '$fileArgs = @(''-NoProfile'', ''-File'', ''f.ps1'')',
            'function Invoke-Local { $fileArgs = @(''-File'', ''h.ps1''); & $shell @fileArgs mark-h }',
            'Describe ''A'' {',
            '    BeforeAll { $childArgs = @(''-NoProfile'', ''-File'', ''a.ps1'') }',
            '    It ''a'' { & $shell @childArgs mark-a }',
            '}',
            'Describe ''B'' {',
            '    It ''b'' { $childArgs = @(''-File'', ''b.ps1''); & $shell @childArgs mark-b }',
            '}',
            'Describe ''C'' {',
            '    It ''c'' {',
            '        $childArgs = @(''-NoProfile'', ''-File'', ''c.ps1'')',
            '        & $shell @childArgs mark-c',
            '        $childArgs = @(''-File'', ''c2.ps1'')',
            '        & $shell @childArgs mark-c2',
            '    }',
            '}',
            'Describe ''D'' {',
            '    BeforeAll { $script:sharedArgs = @(''-NoProfile'', ''-File'', ''d.ps1'') }',
            '    It ''d'' { & $shell @script:sharedArgs mark-d }',
            '}',
            'Describe ''E'' {',
            '    It ''e'' { & $shell @fileArgs mark-e }',
            '}',
            'Describe ''G'' {',
            '    It ''g'' {',
            '        $exeArgs = @(''-NoProfile'')',
            '        $a = @($exeArgs) + @(''-File'', ''g.ps1'')',
            '        if ($null) { $a += @(''-X'') }',
            '        & $shell @a mark-g',
            '    }',
            '}'
        )
        [IO.File]::WriteAllText($f, ($scopes -join "`n"))
        $v = Get-Verdict $f
        $v.Count | Should -Be 8 -Because ('eight launches; read: ' + $v.Detail)
        $v.Bad | Should -Be 'mark-b mark-c2 mark-h' -Because ("only the bare ones: A's flagged `$childArgs does not cover B, C's bare re-binding before its second launch is what runs, the function's bare `$fileArgs shadows the file's flagged one; read: " + $v.Detail)
        $v.Names | Should -Be 'mark-a mark-b mark-c mark-c2 mark-d mark-e mark-g mark-h' -Because ('read: ' + $v.Detail)
    }

    It 'a function body is a scope of its own, not the enclosing one' {
        $dir = Join-Path $TestDrive 'noprofile-control'
        New-Item -ItemType Directory $dir -Force | Out-Null
        $f = Join-Path $dir 'functions.ps1'
        $functions = @(
            '$shell = (Get-Process -Id $PID).Path',
            'function Invoke-A { $childArgs = @(''-NoProfile'', ''-File'', ''a.ps1''); & $shell @childArgs mark-a }',
            'function Invoke-B { $other = 1; & $shell @childArgs mark-b }',
            'function Invoke-C { param($x) $q = @(''-NoProfile''); & $shell @q mark-c }',
            'function Invoke-D { $z = 2 }',
            '& $shell @q mark-d'
        )
        [IO.File]::WriteAllText($f, ($functions -join "`n"))
        $v = Get-Verdict $f
        $v.Count | Should -Be 4 -Because ('four launches; read: ' + $v.Detail)
        $v.Names | Should -Be 'mark-a mark-b mark-c mark-d' -Because ('read: ' + $v.Detail)
        # Invoke-A's flagged $childArgs must not cover Invoke-B's bare launch,
        # and Invoke-C's flagged $q must not cover the file-level launch that
        # follows: functions are scopes (FunctionDefinitionAst), a test that
        # read only FunctionMemberAst (a class method) leaves both GOOD.
        $v.Bad | Should -Be 'mark-b mark-d' -Because ("a function's binding does not leak out; read: " + $v.Detail)
    }

    It 'finds the launches it is meant to guard' {
        # an empty scan would make the next test green for nothing
        $script:AllSites.Count | Should -BeGreaterThan 40 -Because 'the suites start dozens of PowerShell children'
        foreach ($name in 'session-watch.Tests.ps1', 'claudish-drain-wait.Tests.ps1', 'wsl-loopback-mirror.Tests.ps1', 'claudish-capture-archive.Tests.ps1', 'claudish-model-version-watch.Tests.ps1', 'ci-pester.ps1') {
            @($script:AllSites | Where-Object { $_.File -eq $name }).Count | Should -BeGreaterThan 0 -Because "$name launches PowerShell children"
        }
    }

    It 'no PowerShell child of the suites loads the seat profile' {
        $bad = @($script:AllSites | Where-Object { $_.Bad } | ForEach-Object {
            $_.File + ':' + $_.Line + ': ' + $_.Site + ' [' + $_.Reason + ']'
        })
        ($bad -join "`n") | Should -BeNullOrEmpty
    }
}
