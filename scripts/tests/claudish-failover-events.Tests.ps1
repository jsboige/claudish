<#
    Pester 5/6 suite for the failover-events collector (jsboige/claudish#347).

    Run:  bun run test:scripts        (pwsh 7)
          bun run test:scripts:win51  (Windows PowerShell 5.1 — what the task runs)

    WHY THIS EXISTS
    ---------------
    The hub's [Failover] markers (ARMED / DISARMED / walled / DWELL / CLOSED)
    die with the next recreate — docker log and process memory both. The
    collector persists them; these pins prove it can SEE them before its
    silence can mean anything, and prove the two properties that make the file
    trustworthy:

      - ALLOWLIST (the #192 lesson, applied BEFORE an incident this time): a
        docker-logs window contains request lines, body previews and
        Authorization-looking strings — none of it may ever reach the file;
      - WATERMARK HELD on a failed invocation (AC3): a collector that advances
        over a window it did not read silently writes off the unread range.

    The allowlist and watermark logic live as pure functions in
    scripts/lib/claudish-engine.psm1; the glue (docker call, state file,
    rotation) is failover-events-collect.ps1, guarded below by an AST walk
    with a positive control — collecting is not acting (#173).
#>

BeforeAll {
    $script:ModulePath = Join-Path $PSScriptRoot '..\lib\claudish-engine.psm1'
    Import-Module $script:ModulePath -Force
    $script:ScriptsRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

    # Real shapes. The [Failover] lines are the hub's own markers (CLAUDE.md
    # failover section spells them); the nano timestamps are what
    # `docker logs --timestamps` prefixes.
    $script:FailoverArmed = '2026-10-05T19:20:31.123456789Z [Failover] ARMED bucket glm-coding (sonnet nominal) ttl=10min'
    $script:FailoverDwell = '2026-10-05T19:21:02.987654321Z [Failover] DWELL sonnet session 8f2c…9a yielded — nominal recovered 74s ago'
    $script:RequestLine   = '2026-10-05T19:20:32.000000000Z [Request] pid=1 reqN=4188 model=glm-5.3 msgs=12 bytes=45678 ttft=812ms'
    $script:BodyPreview   = '2026-10-05T19:20:33.000000000Z [msg:0] "…user asks about D:\dev\claudish routing…"'
    $script:AuthLooking   = '2026-10-05T19:20:34.000000000Z authorization: Bearer sk-ant-api03-EXAMPLENOTAREALKEY0000000000000000'
    $script:DockerOwnErr  = 'Error response from daemon: No such container: claudish-proxy'
}

Describe 'ConvertFrom-DockerLogLine' {
    It 'splits a real --timestamps line into instant + text' {
        $e = ConvertFrom-DockerLogLine -Line $script:FailoverArmed
        $e.Ts | Should -Be '2026-10-05T19:20:31.123456789Z'
        $e.Rest | Should -Be '[Failover] ARMED bucket glm-coding (sonnet nominal) ttl=10min'
    }

    It 'accepts second-resolution instants too (docker renders both)' {
        $e = ConvertFrom-DockerLogLine -Line '2026-10-05T19:20:31Z hello'
        $e.Ts | Should -Be '2026-10-05T19:20:31Z'
        $e.Rest | Should -Be 'hello'
    }

    It 'yields $null for docker-owned noise and blanks — never a sink candidate' {
        foreach ($bad in @($script:DockerOwnErr, '', '   ', 'no prefix at all')) {
            ConvertFrom-DockerLogLine -Line $bad | Should -BeNullOrEmpty
        }
    }
}

Describe 'Select-FailoverLines (allowlist sink guard)' {
    It 'keeps ONLY the [Failover] lines from a mixed window — the #192 property' {
        $mixed = @(
            (ConvertFrom-DockerLogLine -Line $script:FailoverArmed)
            (ConvertFrom-DockerLogLine -Line $script:RequestLine)
            (ConvertFrom-DockerLogLine -Line $script:BodyPreview)
            (ConvertFrom-DockerLogLine -Line $script:AuthLooking)
            (ConvertFrom-DockerLogLine -Line $script:FailoverDwell)
        )
        $sel = Select-FailoverLines -Events $mixed
        @($sel.Kept).Count | Should -Be 2
        $sel.Dropped | Should -Be 3
        # positive control: what is kept really is the marker pair, ts intact
        @($sel.Kept)[0].Ts | Should -Be '2026-10-05T19:20:31.123456789Z'
        (@($sel.Kept)[1].Rest -match '\[Failover\] DWELL') | Should -Be $true
    }

    It 'an Authorization-looking string NEVER reaches the kept set' {
        $sel = Select-FailoverLines -Events @((ConvertFrom-DockerLogLine -Line $script:AuthLooking))
        @($sel.Kept).Count | Should -Be 0
        $sel.Dropped | Should -Be 1
    }

    It 'a body preview mentioning [Failover] in QUOTED prose is kept only if the marker is in the line text itself — the allowlist is a token, not semantics' {
        # Documented edge: the token test is textual by design. A prose echo
        # that literally contains "[Failover]" would be kept — the marker is
        # greppable in conversation text. That is accepted and counted here,
        # because the alternative (semantic filtering) cannot be a pure
        # function; the Dropped counter keeps the ratio visible in the state.
        $echo = '2026-10-05T19:22:00.000000000Z [msg:3] "as the rule says, a [Failover] ARMED line names its bucket"'
        $sel = Select-FailoverLines -Events @((ConvertFrom-DockerLogLine -Line $echo))
        @($sel.Kept).Count | Should -Be 1
    }
}

Describe 'Select-NewFailoverLines (window-boundary dedup)' {
    It 'drops a line already seen in a previous overlapping window' {
        $a = ConvertFrom-DockerLogLine -Line $script:FailoverArmed
        $first = Select-NewFailoverLines -Events @($a) -Seen @() -SeenCap 10
        @($first.Kept).Count | Should -Be 1
        # the SAME (ts, line) re-requested next window: skipped, not doubled
        $second = Select-NewFailoverLines -Events @($a) -Seen @($first.Seen) -SeenCap 10
        @($second.Kept).Count | Should -Be 0
        @($second.Skipped).Count | Should -Be 1
    }

    It 'keeps a DIFFERENT line at the same instant (fingerprint is ts AND line)' {
        $a = ConvertFrom-DockerLogLine -Line $script:FailoverArmed
        $b = ConvertFrom-DockerLogLine -Line $script:FailoverDwell
        $r = Select-NewFailoverLines -Events @($a, $b) -Seen @() -SeenCap 10
        @($r.Kept).Count | Should -Be 2
    }

    It 'bounds the fingerprint ring it carries forward' {
        $events = @()
        for ($i = 0; $i -lt 12; $i++) {
            # 19:30:00..19:41:00 — VALID HH:MM:SS; a malformed instant parses
            # to $null and the binding would throw (the glue filters nulls).
            $events += ConvertFrom-DockerLogLine -Line ("2026-10-05T19:{0:d2}:00.000000000Z [Failover] DISARMED bucket glm-coding -> probing nominals, tick {1}" -f (30 + $i), $i)
        }
        $r = Select-NewFailoverLines -Events $events -Seen @() -SeenCap 5
        @($r.Seen).Count | Should -Be 5
        # and the newest fingerprints are the ones kept
        @($r.Seen)[-1] | Should -Match 'tick 11'
    }
}

Describe 'Get-FailoverNextSince (watermark)' {
    It 'a successful window advances to the WINDOW START, not a later instant' {
        # Regression for the live hole of 05/10: the watermark is the instant
        # the window was OPENED (before the docker call), because the call
        # snapshots the log at that moment but only RETURNS seconds later. A
        # return-instant watermark excludes every line written in between —
        # absent from this snapshot, earlier than the watermark: read by
        # neither window, ever (measured: 22 markers lost at 15:57:18-25Z).
        $w = Get-FailoverNextSince -InvocationOk $true -WindowStartUtc '2026-10-05T19:30:00.000Z' -PreviousSinceUtc '2026-10-05T19:15:00.000Z'
        $w.SinceUtc | Should -Be '2026-10-05T19:30:00.000Z'
        $w.Reason | Should -Be 'window-start'
    }

    It 'AC3: a FAILED invocation HOLDS the watermark — the window stays unread' {
        $w = Get-FailoverNextSince -InvocationOk $false -WindowStartUtc '2026-10-05T19:30:00.000Z' -PreviousSinceUtc '2026-10-05T19:15:00.000Z'
        $w.SinceUtc | Should -Be '2026-10-05T19:15:00.000Z'
        $w.Reason | Should -Be 'held-not-measured'
    }

    It 'never moves backwards (clock skew between host and state writer)' {
        $w = Get-FailoverNextSince -InvocationOk $true -WindowStartUtc '2026-10-05T19:10:00.000Z' -PreviousSinceUtc '2026-10-05T19:15:00.000Z'
        $w.SinceUtc | Should -Be '2026-10-05T19:15:00.000Z'
        $w.Reason | Should -Be 'held-never-backwards'
    }

    It 'a success with no window start holds (defensive)' {
        $w = Get-FailoverNextSince -InvocationOk $true -WindowStartUtc '' -PreviousSinceUtc '2026-10-05T19:15:00.000Z'
        $w.SinceUtc | Should -Be '2026-10-05T19:15:00.000Z'
        $w.Reason | Should -Be 'held-no-window-start'
    }

    It 'a STALE coherence verdict holds the watermark under its OWN distinct reason — and beats the Ok window' {
        # The verdict outranks a successful invocation AND an otherwise-valid
        # window start: certifying a window served from the pre-rotation
        # segment is strictly worse than holding.
        $w = Get-FailoverNextSince -InvocationOk $true -WindowStartUtc '2026-10-05T19:30:00.000Z' -PreviousSinceUtc '2026-10-05T19:15:00.000Z' -CoherenceVerdict 'stale'
        $w.SinceUtc | Should -Be '2026-10-05T19:15:00.000Z'
        $w.Reason | Should -Be 'held-since-served-stale-segment'
        ($w.Reason -ne 'held-not-measured') | Should -Be $true
    }

    It 'an untested or coherent verdict changes nothing to the legacy reasons' {
        foreach ($v in @('untested', 'coherent', 'coherent-silent')) {
            $w = Get-FailoverNextSince -InvocationOk $true -WindowStartUtc '2026-10-05T19:30:00.000Z' -PreviousSinceUtc '2026-10-05T19:15:00.000Z' -CoherenceVerdict $v
            $w.SinceUtc | Should -Be '2026-10-05T19:30:00.000Z'
            $w.Reason | Should -Be 'window-start'
        }
    }
}

Describe 'Test-DockerLogsSinceCoherence (stale-segment probe)' {
    # The CR of PR #357 (2026-10-06): on the json-file driver after a rotation,
    # `docker logs --since` can serve the PREVIOUS segment instead of the
    # current one — no error, no warning (measured on ai-01 and po-2025 on
    # 06-07/09, three epochs, three times; reproduced on .46 on 04/10; po-203
    # does not have the defect; traffic-live.ps1 GOTCHA #2 carries a tail-depth
    # fallback against the same signature). The collector then receives old
    # lines or nothing, the bounded invocation renders Ok, an open-instant
    # watermark ADVANCES, and the tick certifies a window nobody read. The
    # discriminator is the one traffic-live.ps1 measured reliable: a SHORT
    # tail probe (`--tail 1 --timestamps`). Everything below runs on INJECTED
    # docker outputs — the verdict is pure logic, testable with no daemon.

    It 'BLOCKING CASE: window older than the tail-1 line => stale, watermark held under its own reason' {
        # The exact signature: the --since window (a stale segment) holds
        # lines whose newest is BEFORE --since, while the container's real
        # newest line (the tail probe) is at-or-after --since.
        $since = '2026-10-05T19:30:00.000Z'
        $staleWindow = @(
            '2026-10-05T19:14:02.000000000Z [Failover] ARMED bucket glm-coding (sonnet nominal) ttl=10min'
            '2026-10-05T19:14:59.000000000Z [Failover] DISARMED bucket glm-coding -> probing nominals'
        )
        $tailProbe = @{ Exited = $true; Code = 0; Lines = @('2026-10-05T19:31:07.000000000Z [Request] pid=1 reqN=5001 model=glm-5.3 msgs=9 bytes=12345 ttft=900ms'); ErrorText = '' }

        $c = Test-DockerLogsSinceCoherence -TailProbe $tailProbe -WindowLines $staleWindow -SinceUtc $since
        $c.Verdict | Should -Be 'stale'

        $w = Get-FailoverNextSince -InvocationOk $true -WindowStartUtc '2026-10-05T19:31:00.000Z' -PreviousSinceUtc $since -CoherenceVerdict $c.Verdict
        $w.SinceUtc | Should -Be $since
        $w.Reason | Should -Be 'held-since-served-stale-segment'
    }

    It 'stale ALSO fires on an EMPTY window whose tail line is inside the range — the photographed "quiet proxy" lie' {
        $since = '2026-10-05T19:30:00.000Z'
        $tailProbe = @{ Exited = $true; Code = 0; Lines = @('2026-10-05T19:32:40.000000000Z [Request] pid=1 reqN=5002 model=glm-5.3 msgs=4 bytes=6789 ttft=400ms'); ErrorText = '' }
        $c = Test-DockerLogsSinceCoherence -TailProbe $tailProbe -WindowLines @() -SinceUtc $since
        $c.Verdict | Should -Be 'stale'
    }

    It 'a tail probe whose single line lands on the container STDERR is adjudicated by the EXIT CODE, not the events-verdict Ok (the permanent-wedge guard)' {
        # `docker logs` demuxes container stderr to the CLI's stderr — and the
        # hub's [Failover] markers ARE stderr-class. A verdict-Ok gate would
        # read this healthy probe as "docker refused" on every tick, hold the
        # watermark forever, and kill the collector by wedge. Exit 0 + the
        # merged streams is the transport truth.
        $since = '2026-10-05T19:30:00.000Z'
        $tailProbe = @{ Exited = $true; Code = 0; Lines = @(); ErrorText = '2026-10-05T19:31:07.000000000Z [Failover] ARMED bucket glm-coding (sonnet nominal) ttl=10min' }
        $c = Test-DockerLogsSinceCoherence -TailProbe $tailProbe -WindowLines @() -SinceUtc $since
        $c.Verdict | Should -Be 'stale'
    }

    It 'the tail adjudication takes the NEWEST parseable instant across both probe streams' {
        # stdout holds an older timestamped line, stderr a newer one; --since
        # sits between them and the window is empty. Reading the OLDER would
        # say coherent-silent (missed stale); the newest says stale.
        $since = '2026-10-05T19:30:00.000Z'
        $tailProbe = @{
            Exited    = $true
            Code      = 0
            Lines     = @('2026-10-05T19:11:00.000000000Z [Request] pid=1 reqN=4998 model=glm-5.3 msgs=2 bytes=2222 ttft=150ms')
            ErrorText = '2026-10-05T19:33:12.000000000Z [Failover] DWELL sonnet session 8f2c…9a yielded — nominal recovered 74s ago'
        }
        $c = Test-DockerLogsSinceCoherence -TailProbe $tailProbe -WindowLines @() -SinceUtc $since
        $c.Verdict | Should -Be 'stale'
    }

    It 'a genuinely quiet window is coherent-silent, NOT stale (the false-positive guard traffic-live measured)' {
        # traffic-live 2026-08-30: `--since 1h` returning 0 lines against a
        # newest line 4.5 h old is the RIGHT answer, not a defect — the
        # container truly emitted nothing in the window.
        $since = '2026-10-05T19:30:00.000Z'
        $tailProbe = @{ Exited = $true; Code = 0; Lines = @('2026-10-05T19:14:59.000000000Z [Failover] DISARMED bucket glm-coding -> probing nominals'); ErrorText = '' }
        $c = Test-DockerLogsSinceCoherence -TailProbe $tailProbe -WindowLines @() -SinceUtc $since
        $c.Verdict | Should -Be 'coherent-silent'
        $w = Get-FailoverNextSince -InvocationOk $true -WindowStartUtc '2026-10-05T19:45:00.000Z' -PreviousSinceUtc $since -CoherenceVerdict $c.Verdict
        $w.SinceUtc | Should -Be '2026-10-05T19:45:00.000Z'
    }

    It 'a window that itself holds a line at-or-after --since is coherent — the segment is the current one' {
        $since = '2026-10-05T19:30:00.000Z'
        $window = @(
            '2026-10-05T19:29:10.000000000Z [Request] pid=1 reqN=5000 model=glm-5.3 msgs=3 bytes=1111 ttft=200ms'
            '2026-10-05T19:30:41.000000000Z [Failover] ARMED bucket glm-coding (sonnet nominal) ttl=20min'
        )
        $tailProbe = @{ Exited = $true; Code = 0; Lines = @('2026-10-05T19:31:07.000000000Z [Request] pid=1 reqN=5001 model=glm-5.3 msgs=9 bytes=12345 ttft=900ms'); ErrorText = '' }
        $c = Test-DockerLogsSinceCoherence -TailProbe $tailProbe -WindowLines $window -SinceUtc $since
        $c.Verdict | Should -Be 'coherent'
    }

    It 'the tolerance absorbs a boundary line slightly BEFORE --since (photograph skew)' {
        $since = '2026-10-05T19:30:00.000Z'
        $window = @('2026-10-05T19:29:58.500000000Z [Request] pid=1 reqN=5000 model=glm-5.3 msgs=3 bytes=1111 ttft=200ms')
        $tailProbe = @{ Exited = $true; Code = 0; Lines = @('2026-10-05T19:31:07.000000000Z [Request] pid=1 reqN=5001 model=glm-5.3 msgs=9 bytes=12345 ttft=900ms'); ErrorText = '' }
        $c = Test-DockerLogsSinceCoherence -TailProbe $tailProbe -WindowLines $window -SinceUtc $since
        $c.Verdict | Should -Be 'coherent'
    }

    It 'a REFUSED tail probe (non-zero exit) is untested, and untested never downgrades a coherent window — but the GLUE holds on it' {
        $since = '2026-10-05T19:30:00.000Z'
        $window = @('2026-10-05T19:30:41.000000000Z [Failover] ARMED bucket glm-coding (sonnet nominal) ttl=20min')
        $tailProbe = @{ Exited = $true; Code = 1; Lines = @(); ErrorText = 'Error response from daemon: No such container: claudish-proxy' }
        $c = Test-DockerLogsSinceCoherence -TailProbe $tailProbe -WindowLines $window -SinceUtc $since
        $c.Verdict | Should -Be 'untested'
        # pure function: only 'stale' forces a hold
        $w = Get-FailoverNextSince -InvocationOk $true -WindowStartUtc '2026-10-05T19:45:00.000Z' -PreviousSinceUtc $since -CoherenceVerdict $c.Verdict
        $w.SinceUtc | Should -Be '2026-10-05T19:45:00.000Z'
    }

    It 'a timed-out tail probe (killed at the bound, no exit) is untested — the glue holds the watermark on it' {
        $since = '2026-10-05T19:30:00.000Z'
        $tailProbe = @{ Exited = $false; Code = -1; Lines = @(); ErrorText = '' }
        $c = Test-DockerLogsSinceCoherence -TailProbe $tailProbe -WindowLines @() -SinceUtc $since
        $c.Verdict | Should -Be 'untested'
    }

    It 'an unparseable tail line is untested, not coherent' {
        $since = '2026-10-05T19:30:00.000Z'
        $tailProbe = @{ Exited = $true; Code = 0; Lines = @('no timestamp on this line at all'); ErrorText = '' }
        $c = Test-DockerLogsSinceCoherence -TailProbe $tailProbe -WindowLines @() -SinceUtc $since
        $c.Verdict | Should -Be 'untested'
    }

    It 'an unparseable --since instant is untested, not stale' {
        $tailProbe = @{ Exited = $true; Code = 0; Lines = @('2026-10-05T19:31:07.000000000Z [Request] pid=1 reqN=5001 model=glm-5.3'); ErrorText = '' }
        $c = Test-DockerLogsSinceCoherence -TailProbe $tailProbe -WindowLines @() -SinceUtc 'not-a-date'
        $c.Verdict | Should -Be 'untested'
    }

    It 'the glue CONSULTS the probe on every read window and CARRIES the verdict into the watermark decision (red if the probe is unwired)' {
        # The pure pins above stay green if someone deletes the glue's probe
        # call — this static pin is what goes red. Same discipline as the
        # zero-actuator AST guard: parse the file, assert the wiring.
        $path = Join-Path $script:ScriptsRoot 'failover-events-collect.ps1'
        $tokens = $null; $errs = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errs)
        $errs.Count | Should -Be 0

        $probeCalls = @($ast.FindAll({ param($x) $x -is [System.Management.Automation.Language.CommandAst] -and $x.GetCommandName() -eq 'Test-DockerLogsSinceCoherence' }, $true))
        $probeCalls.Count | Should -Be 1

        $nextCalls = @($ast.FindAll({ param($x) $x -is [System.Management.Automation.Language.CommandAst] -and $x.GetCommandName() -eq 'Get-FailoverNextSince' }, $true))
        $nextCalls.Count | Should -Be 1
        $carriesVerdict = $false
        foreach ($el in $nextCalls[0].CommandElements) {
            if ($el -is [System.Management.Automation.Language.CommandParameterAst] -and $el.ParameterName -eq 'CoherenceVerdict') { $carriesVerdict = $true }
        }
        $carriesVerdict | Should -Be $true

        # And the tick-exit gate keys on $measured (the probe verdict), not on
        # the docker verdict alone.
        $text = [System.IO.File]::ReadAllText($path)
        ($text -match '\$measured\s*=\s*\$res\.Ok\s*-and') | Should -Be $true
    }
}

Describe 'Get-FailoverInstanceAttribution (#782 — the journal survives its own restarts)' {
    # Measured in the 30/10 hub incident (#779 §3): lines time-stamped
    # 09:18-09:58Z were attributed to ca6c14b5…, an instance that only
    # STARTED at 10:32:01Z. The collect-time id is the wrong id exactly across
    # a restart — the one place the journal exists to date. These pins hold
    # the StartedAt split and the never-guess degradation.

    BeforeAll {
        $script:PrevInstance    = 'f4e2d1c0-9b8a-4c7d-8e6f-1a2b3c4d5e6f'
        $script:CurrentInstance = 'c0ba8264-1111-4222-8333-444455556666'
    }

    It 'AC1 fake restart: strictly before StartedAt keeps the PREVIOUS id, at-or-after takes the new one' {
        $events = @(
            (ConvertFrom-DockerLogLine -Line '2026-10-05T09:18:04.000000000Z [Failover] ARMED bucket glm-coding (sonnet nominal) ttl=10min')
            (ConvertFrom-DockerLogLine -Line '2026-10-05T10:32:01.500000000Z [Failover] step-skip busy: mmc@MiniMax-M3.1-Flash — plan concurrency, not a failure')
            (ConvertFrom-DockerLogLine -Line '2026-10-05T10:45:12.000000000Z [Failover] DISARMED bucket glm-coding -> probing nominals')
        )
        # StartedAt rendered at tenth-of-a-second width, the boundary line at
        # nano width: same instant, two renderings — AT the boundary => new id.
        $a = @(Get-FailoverInstanceAttribution -Events $events -CurrentInstanceId $script:CurrentInstance -PreviousInstanceId $script:PrevInstance -InstanceChanged $true -StartedAtUtc '2026-10-05T10:32:01.5Z')
        $a.Count | Should -Be 3
        $a[0].Id | Should -Be $script:PrevInstance
        $a[0].Source | Should -Be 'started-at'
        $a[1].Id | Should -Be $script:CurrentInstance
        $a[1].Source | Should -Be 'started-at'
        $a[2].Id | Should -Be $script:CurrentInstance
    }

    It 'REPLAY 31/10: hub restart StartedAt 05:35:57Z — outage-window markers keep the dead instance, post-boot markers take the new one' {
        # The dispatch asked this exact departure replayed: the hub's WSL came
        # back at 05:35:57Z on 31/10 and the container with it, so the tick
        # that discovered the new instanceId ingested BOTH sides of the boot.
        $events = @(
            (ConvertFrom-DockerLogLine -Line '2026-10-31T05:13:27.100000000Z [Failover] ARMED bucket minimax-plan (haiku nominal) ttl=10min')
            (ConvertFrom-DockerLogLine -Line '2026-10-31T05:35:57.361538999Z [Failover] step-skip busy: mmc@MiniMax-M3.1-Flash — plan concurrency, not a failure')
            (ConvertFrom-DockerLogLine -Line '2026-10-31T05:36:41.000000000Z [Failover] CLOSED bucket glm-coding — nominal healthy again')
        )
        # inspect renders StartedAt at microsecond width here, the log lines
        # are nanosecond width — the split must compare chronologically.
        $a = @(Get-FailoverInstanceAttribution -Events $events -CurrentInstanceId $script:CurrentInstance -PreviousInstanceId $script:PrevInstance -InstanceChanged $true -StartedAtUtc '2026-10-31T05:35:57.361538Z')
        $a[0].Id | Should -Be $script:PrevInstance
        $a[1].Id | Should -Be $script:CurrentInstance   # .361538999 is AFTER .361538000
        $a[2].Id | Should -Be $script:CurrentInstance
    }

    It 'mixed fraction widths compare CHRONOLOGICALLY, not lexicographically (.1Z vs .11Z — plain -lt on strings gets this wrong)' {
        $events = @(
            (ConvertFrom-DockerLogLine -Line '2026-10-05T10:32:01.09Z [Failover] DISARMED bucket glm-coding -> probing nominals')
            (ConvertFrom-DockerLogLine -Line '2026-10-05T10:32:01.11Z [Failover] ARMED bucket glm-coding (sonnet nominal) ttl=10min')
        )
        $a = @(Get-FailoverInstanceAttribution -Events $events -CurrentInstanceId $script:CurrentInstance -PreviousInstanceId $script:PrevInstance -InstanceChanged $true -StartedAtUtc '2026-10-05T10:32:01.1Z')
        $a[0].Id | Should -Be $script:PrevInstance      # 0.09s < 0.10s
        $a[1].Id | Should -Be $script:CurrentInstance    # 0.11s > 0.10s
    }

    It 'AC2a StartedAt UNREADABLE (docker refused — empty string): NO id is fabricated' {
        $events = @((ConvertFrom-DockerLogLine -Line '2026-10-05T09:18:04.000000000Z [Failover] ARMED bucket glm-coding (sonnet nominal) ttl=10min'))
        $a = @(Get-FailoverInstanceAttribution -Events $events -CurrentInstanceId $script:CurrentInstance -PreviousInstanceId $script:PrevInstance -InstanceChanged $true -StartedAtUtc '')
        $a[0].Id | Should -Be ''
        $a[0].Source | Should -Be 'unattributed'
    }

    It 'AC2b StartedAt MALFORMED (not an RFC3339 instant): same refusal, no guess' {
        $events = @((ConvertFrom-DockerLogLine -Line '2026-10-05T09:18:04.000000000Z [Failover] ARMED bucket glm-coding (sonnet nominal) ttl=10min'))
        $a = @(Get-FailoverInstanceAttribution -Events $events -CurrentInstanceId $script:CurrentInstance -PreviousInstanceId $script:PrevInstance -InstanceChanged $true -StartedAtUtc 'not-a-date')
        $a[0].Id | Should -Be ''
        $a[0].Source | Should -Be 'unattributed'
    }

    It 'a line whose own ts cannot be normalized is unattributed too (defensive — the split never fabricates)' {
        $events = @(@{ Ts = 'garbage'; Rest = '[Failover] ARMED bucket glm-coding (sonnet nominal) ttl=10min' })
        $a = @(Get-FailoverInstanceAttribution -Events $events -CurrentInstanceId $script:CurrentInstance -PreviousInstanceId $script:PrevInstance -InstanceChanged $true -StartedAtUtc '2026-10-05T10:32:01.5Z')
        $a[0].Id | Should -Be ''
        $a[0].Source | Should -Be 'unattributed'
    }

    It 'a STABLE tick attributes every line to the current instance, source collect-instant (the trivially-true case)' {
        $events = @(
            (ConvertFrom-DockerLogLine -Line '2026-10-05T19:20:31.123456789Z [Failover] ARMED bucket glm-coding (sonnet nominal) ttl=10min')
            (ConvertFrom-DockerLogLine -Line '2026-10-05T19:21:02.987654321Z [Failover] DWELL sonnet session 8f2c…9a yielded — nominal recovered 74s ago')
        )
        $a = @(Get-FailoverInstanceAttribution -Events $events -CurrentInstanceId $script:CurrentInstance -PreviousInstanceId $script:PrevInstance -InstanceChanged $false -StartedAtUtc '')
        $a.Count | Should -Be 2
        foreach ($x in $a) {
            $x.Id | Should -Be $script:CurrentInstance
            $x.Source | Should -Be 'collect-instant'
        }
    }

    It 'ConvertTo-Rfc3339NanoKey: pads, truncates and refuses — $null for anything not an RFC3339 UTC instant' {
        ConvertTo-Rfc3339NanoKey -Value '2026-10-05T10:32:01.5Z' | Should -Be '2026-10-05T10:32:01.500000000Z'
        ConvertTo-Rfc3339NanoKey -Value '2026-10-05T10:32:01Z' | Should -Be '2026-10-05T10:32:01.000000000Z'
        ConvertTo-Rfc3339NanoKey -Value '2026-10-05T10:32:01.123456789123Z' | Should -Be '2026-10-05T10:32:01.123456789Z'
        ConvertTo-Rfc3339NanoKey -Value 'not-a-date' | Should -BeNullOrEmpty
        ConvertTo-Rfc3339NanoKey -Value '' | Should -BeNullOrEmpty
        ConvertTo-Rfc3339NanoKey -Value '2026-10-05T10:32:01.5+01:00' | Should -BeNullOrEmpty
    }

    It 'the GLUE consults the attribution on every write, stamps instanceIdSource, and pays for inspect ONLY on a change tick (red if the wiring is deleted)' {
        $path = Join-Path $script:ScriptsRoot 'failover-events-collect.ps1'
        $text = [System.IO.File]::ReadAllText($path)
        ($text -match 'Get-FailoverInstanceAttribution') | Should -Be $true
        ($text -match 'instanceIdSource') | Should -Be $true
        ($text -match [regex]::Escape('{{.State.StartedAt}}')) | Should -Be $true
        # #1247: the inspect is ALSO gated on the budget left — still never on a
        # stable tick.
        ($text -match 'if \(\$instanceChanged -and \$inspectBound\.Run\)\s*\{\s*\r?\n\s*\$ins = Invoke-DockerEventsBounded') | Should -Be $true
    }
}

Describe 'the collector bounds itself and says where it is (#1247)' {
    # The drain of 28/11 killed the collector at its 120 s bound: both output
    # files 0 bytes, the state file untouched, nothing to say WHERE it was. The
    # collector chained a 5 s health probe and three docker calls of 60 s each
    # (worst case 185 s > 120 s), wrote only at the very end, and read a
    # `docker logs` killed at its bound as a complete window. These pins hold
    # the four answers: bounds derived from -BudgetSec, a start line and one
    # step line per step on stdout as they happen, a killed `docker logs` that
    # is NOT a measurement, and a watermark that only moves on a measured tick.
    BeforeAll {
        $script:CollectorPath = Join-Path $script:ScriptsRoot 'failover-events-collect.ps1'
        $tk = $null; $pe = $null
        $script:CollectorAst = [System.Management.Automation.Language.Parser]::ParseFile($script:CollectorPath, [ref]$tk, [ref]$pe)
        $script:CollectorParseErrorCount = @($pe).Count
        # The two pure helpers are lifted from the collector's own text, so the
        # pins below exercise the code that runs, not a copy of it.
        foreach ($fnName in @('Get-CollectorCallBound', 'Format-CollectorStepLine')) {
            $fn = $script:CollectorAst.Find({ param($x) $x -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $x.Name -eq $fnName }, $true)
            if ($null -eq $fn) { throw ("collector function '{0}' not found - the #1247 pins below would test nothing" -f $fnName) }
            . ([scriptblock]::Create($fn.Extent.Text))
        }

        function Get-CollectorCommands([string]$Name) {
            return @($script:CollectorAst.FindAll({ param($x) $x -is [System.Management.Automation.Language.CommandAst] -and $x.GetCommandName() -eq $Name }, $true))
        }
        function Get-ArgumentAfter($Command, [string]$Parameter) {
            $els = $Command.CommandElements
            for ($i = 0; $i -lt $els.Count; $i++) {
                if ($els[$i] -is [System.Management.Automation.Language.CommandParameterAst] -and $els[$i].ParameterName -eq $Parameter) {
                    if ($null -ne $els[$i].Argument) { return $els[$i].Argument.Extent.Text }
                    if ($i + 1 -lt $els.Count) { return $els[$i + 1].Extent.Text }
                }
            }
            return $null
        }
        function Test-InsideFunction($Node) {
            $p = $Node.Parent
            while ($null -ne $p) {
                if ($p -is [System.Management.Automation.Language.FunctionDefinitionAst]) { return $true }
                $p = $p.Parent
            }
            return $false
        }
    }

    It 'a call bound is min(cap, budget left): the cap while there is room, the remainder once there is not' {
        $b = Get-CollectorCallBound -BudgetSec 100 -ElapsedSec 1 -CapSec 60
        $b.Run | Should -Be $true
        $b.TimeoutSec | Should -Be 60
        $b = Get-CollectorCallBound -BudgetSec 100 -ElapsedSec 70 -CapSec 60
        $b.Run | Should -Be $true
        $b.TimeoutSec | Should -Be 30
        $b = Get-CollectorCallBound -BudgetSec 100 -ElapsedSec 98 -CapSec 60
        $b.Run | Should -Be $true
        $b.TimeoutSec | Should -Be 2
    }

    It 'below the floor the call is NOT made: a 0 s bound would be a kill on arrival' {
        $b = Get-CollectorCallBound -BudgetSec 100 -ElapsedSec 98.5 -CapSec 60
        $b.Run | Should -Be $false
        $b.TimeoutSec | Should -Be 0
        $b = Get-CollectorCallBound -BudgetSec 100 -ElapsedSec 130 -CapSec 60
        $b.Run | Should -Be $false
        $b.RemainingSec | Should -Be 0
    }

    It 'the worst case of the four bounded calls, each burning its whole bound, fits the budget (it was 185 s)' {
        $elapsed = 0.0
        foreach ($cap in @(60, 60, 5, 60)) {
            $b = Get-CollectorCallBound -BudgetSec 100 -ElapsedSec $elapsed -CapSec $cap
            if ($b.Run) { $elapsed += $b.TimeoutSec }
        }
        $elapsed | Should -BeLessOrEqual 100
    }

    It 'the default budget sits UNDER the drain tick bound, at every site the drain declares that bound' {
        $p = @($script:CollectorAst.ParamBlock.Parameters | Where-Object { $_.Name.VariablePath.UserPath -eq 'BudgetSec' })
        $p.Count | Should -Be 1
        $budget = [int]$p[0].DefaultValue.Value
        $drainPath = Join-Path $script:ScriptsRoot 'claudish-drain.ps1'
        $tk = $null; $pe = $null
        $drainAst = [System.Management.Automation.Language.Parser]::ParseFile($drainPath, [ref]$tk, [ref]$pe)
        $bounds = @($drainAst.FindAll({ param($x) $x -is [System.Management.Automation.Language.ParameterAst] -and $x.Name.VariablePath.UserPath -eq 'FailoverTickTimeoutSec' }, $true))
        $bounds.Count | Should -BeGreaterOrEqual 1
        foreach ($b in $bounds) { [int]$b.DefaultValue.Value | Should -BeGreaterThan $budget }
    }

    It 'a step line is greppable and culture-proof: t=<s.s>s with an invariant dot, detail only when given' {
        $saved = [System.Threading.Thread]::CurrentThread.CurrentCulture
        try {
            [System.Threading.Thread]::CurrentThread.CurrentCulture = [System.Globalization.CultureInfo]::GetCultureInfo('fr-FR')
            Format-CollectorStepLine -Step 'parse' -ElapsedSec 1.54 -Detail 'lines=3 coherence=coherent' | Should -Be '[failover-events] step parse t=1.5s lines=3 coherence=coherent'
            Format-CollectorStepLine -Step 'health' -ElapsedSec 0 | Should -Be '[failover-events] step health t=0.0s'
        } finally {
            [System.Threading.Thread]::CurrentThread.CurrentCulture = $saved
        }
    }

    It 'the START line is written at script level before any work: before the module import and the first docker call' {
        $script:CollectorParseErrorCount | Should -Be 0
        $start = @(Get-CollectorCommands 'Write-Output' | Where-Object { $_.Extent.Text -match '\[failover-events\] start ' })
        $start.Count | Should -Be 1
        (Test-InsideFunction $start[0]) | Should -Be $false
        $import = @(Get-CollectorCommands 'Import-Module')
        $docker = @(Get-CollectorCommands 'Invoke-DockerEventsBounded' | Sort-Object { $_.Extent.StartOffset })
        $start[0].Extent.StartOffset | Should -BeLessThan $import[0].Extent.StartOffset
        $start[0].Extent.StartOffset | Should -BeLessThan $docker[0].Extent.StartOffset
    }

    It 'every external call takes a bound derived from the budget left, never the raw cap (red if one goes back to $DockerTimeoutSec)' {
        $calls = @(Get-CollectorCommands 'Invoke-DockerEventsBounded')
        $calls.Count | Should -Be 3
        $used = @()
        foreach ($c in $calls) {
            $arg = Get-ArgumentAfter $c 'TimeoutSec'
            $arg | Should -Match '^\$(logs|tail|inspect)Bound\.TimeoutSec$'
            $used += $arg
        }
        @($used | Sort-Object -Unique).Count | Should -Be 3
        $health = @(Get-CollectorCommands 'Get-InstanceId')
        $health.Count | Should -Be 1
        (Get-ArgumentAfter $health[0] 'TimeoutSec') | Should -Be '$healthBound.TimeoutSec'
        @(Get-CollectorCommands 'Get-CollectorCallBound').Count | Should -Be 4
    }

    It 'one step line per step, at script level and on the output stream (inside an assigned function it would be captured, never flushed)' {
        $names = @()
        foreach ($s in @(Get-CollectorCommands 'Format-CollectorStepLine')) {
            (Test-InsideFunction $s) | Should -Be $false
            $p = $s.Parent; $onOutput = $false
            while ($null -ne $p) {
                if ($p -is [System.Management.Automation.Language.CommandAst] -and $p.GetCommandName() -eq 'Write-Output') { $onOutput = $true; break }
                $p = $p.Parent
            }
            $onOutput | Should -Be $true
            $names += (Get-ArgumentAfter $s 'Step').Trim("'")
        }
        foreach ($n in @('docker-logs-since', 'docker-logs-tail', 'parse', 'health', 'docker-inspect', 'state-write')) { $names | Should -Contain $n }
    }

    It 'the watermark only moves on a MEASURED tick: Get-FailoverNextSince takes -InvocationOk $measured (red if it goes back to $res.Ok)' {
        $c = @(Get-CollectorCommands 'Get-FailoverNextSince')
        $c.Count | Should -Be 1
        (Get-ArgumentAfter $c[0] 'InvocationOk') | Should -Be '$measured'
    }

    Context 'end to end: the collector launched the way the drain launches it, against a docker shim' {
        BeforeAll {
            $script:FeShimDir = Join-Path $TestDrive 'fe-shim'
            $script:FeHome = Join-Path $TestDrive 'fe-home'
            New-Item -ItemType Directory -Path $script:FeShimDir | Out-Null
            New-Item -ItemType Directory -Path $script:FeHome | Out-Null
            # The child's redirected files live in the repo's gitignored
            # `.tmp/`, NOT in TestDrive, and on purpose: a collector killed in
            # flight can leave the docker shim's `cmd.exe` holding the handles
            # for ~20 s (measured), and Pester's TestDrive teardown then fails
            # the whole FILE on a file in use. Scratch nobody has to delete
            # today cannot fail a run; stale runs are swept below, tolerantly.
            $script:FeRepoRoot = (Resolve-Path (Join-Path $script:ScriptsRoot '..')).Path
            $script:FeScratch = Join-Path $script:FeRepoRoot ('.tmp\pester-failover-events-{0}' -f $PID)
            New-Item -ItemType Directory -Path $script:FeScratch -Force | Out-Null
            $tmpRoot = Join-Path $script:FeRepoRoot '.tmp'
            foreach ($stale in @(Get-ChildItem -LiteralPath $tmpRoot -Filter 'pester-failover-events-*' -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne (Split-Path -Leaf $script:FeScratch) })) {
                foreach ($f in @(Get-ChildItem -LiteralPath $stale.FullName -File -ErrorAction SilentlyContinue)) {
                    Remove-Item -LiteralPath $f.FullName -Force -ErrorAction SilentlyContinue
                }
                try { Remove-Item -LiteralPath $stale.FullName -Force -ErrorAction Stop } catch { }
            }
            $script:FeLaunched = New-Object System.Collections.ArrayList
            # Fixture files in the shim dir drive the answers:
            #   since_out.txt    what `docker logs --since` prints
            #   since_hang.flag  present = `docker logs --since` then hangs ~7 s
            #                    (LONGER than the bound the suite gives it: a
            #                    hang shorter than its bound would just be a
            #                    slow call, not a kill)
            #   tail_out.txt / tail_err.txt / tail_exit.txt   the `--tail 1` probe
            # Labels, not parenthesized blocks: %TE% inside an `if (...)` block
            # expands before `set /p` runs (same trap as the drain suite's shim).
            $shim = @'
@echo off
if "%1"=="logs" goto :logs
if "%1"=="inspect" goto :inspect
exit /b 0
:logs
if "%3"=="--tail" goto :tail
if exist "%FE_SHIM_DIR%\argv.txt" >>"%FE_SHIM_DIR%\argv.txt" echo %*
if exist "%FE_SHIM_DIR%\since_out.txt" type "%FE_SHIM_DIR%\since_out.txt"
if exist "%FE_SHIM_DIR%\since_hang.flag" ping -n 9 127.0.0.1 >nul 2>&1
exit /b 0
:tail
if exist "%FE_SHIM_DIR%\tail_err.txt" type "%FE_SHIM_DIR%\tail_err.txt" 1>&2
if exist "%FE_SHIM_DIR%\tail_out.txt" type "%FE_SHIM_DIR%\tail_out.txt"
if not exist "%FE_SHIM_DIR%\tail_exit.txt" exit /b 0
set /p TE=<"%FE_SHIM_DIR%\tail_exit.txt"
exit /b %TE%
:inspect
echo 2026-11-28T00:00:00.000000000Z
exit /b 0
'@
            # CRLF or cmd.exe's `goto :label` fails (measured in the drain suite).
            $shim = $shim -replace "`r?`n", "`r`n"
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'docker.cmd'), $shim, (New-Object System.Text.ASCIIEncoding))
            $script:FeOldPath = $env:Path
            $script:FeOldShimDir = $env:FE_SHIM_DIR
            $env:FE_SHIM_DIR = $script:FeShimDir
            $env:Path = "$script:FeShimDir;$env:Path"
            # The child inherits this PATH. If docker does not resolve to the
            # shim, the runs below would read a REAL container.
            $dockerCmd = Get-Command docker -ErrorAction SilentlyContinue
            if (-not $dockerCmd -or $dockerCmd.Source -notlike "$script:FeShimDir*") {
                throw "docker resolves to '$($dockerCmd.Source)' - expected the suite's shim in $script:FeShimDir. Aborting before any run can read a real container."
            }

            function Initialize-FeFixture([string]$Mode) {
                foreach ($f in @('since_out.txt', 'since_hang.flag', 'tail_out.txt', 'tail_err.txt', 'tail_exit.txt', 'argv.txt')) {
                    Remove-Item -LiteralPath (Join-Path $script:FeShimDir $f) -Force -ErrorAction SilentlyContinue
                }
                foreach ($f in @('failover-events-state.json', 'failover-events.log')) {
                    Remove-Item -LiteralPath (Join-Path $script:FeHome $f) -Force -ErrorAction SilentlyContinue
                }
                $inv = [System.Globalization.CultureInfo]::InvariantCulture
                $now = (Get-Date).ToUniversalTime()
                $since = $now.AddMinutes(-10).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
                $state = '{"SinceUtc":"' + $since + '","Seen":[],"InstanceId":"","History":[]}'
                [System.IO.File]::WriteAllText((Join-Path $script:FeHome 'failover-events-state.json'), $state, (New-Object System.Text.UTF8Encoding($false)))
                $armed = $now.AddMinutes(-5).ToString('yyyy-MM-ddTHH:mm:ss.fffffff', $inv) + '00Z [Failover] ARMED bucket test (sonnet nominal) ttl=10min'
                $req = $now.AddMinutes(-4).ToString('yyyy-MM-ddTHH:mm:ss.fffffff', $inv) + '00Z [Request] pid=1 reqN=7 model=x'
                $tail = $now.AddMinutes(-1).ToString('yyyy-MM-ddTHH:mm:ss.fffffff', $inv) + '00Z [Request] pid=1 reqN=9 model=x'
                [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'since_out.txt'), "$armed`r`n$req`r`n")
                if ($Mode -eq 'tailfail') {
                    [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'tail_exit.txt'), '1')
                    [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'tail_err.txt'), 'Error response from daemon: probe refused')
                } else {
                    [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'tail_out.txt'), "$tail`r`n")
                }
                if ($Mode -eq 'hang') { [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'since_hang.flag'), 'x') }
                return [PSCustomObject]@{ Since = $since; StateText = $state }
            }

            function Start-FeCollector([string]$Tag, [int]$BudgetSec = 0, [string]$HealthUrl = 'http://127.0.0.1:1/health') {
                $out = Join-Path $script:FeScratch ('fe-{0}.out.log' -f $Tag)
                $err = Join-Path $script:FeScratch ('fe-{0}.err.log' -f $Tag)
                [void]$script:FeLaunched.Add($out)
                [void]$script:FeLaunched.Add($err)
                # The drain's own shape: powershell.exe -File, hidden window,
                # both streams redirected. Under 5.1 Start-Process quotes
                # nothing, so the argument line is one string, every argument
                # quoted.
                $a = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $script:CollectorPath,
                    '-Container', 'claudish-proxy', '-ClaudishHome', $script:FeHome,
                    '-HealthUrl', $HealthUrl)
                if ($BudgetSec -gt 0) { $a += @('-BudgetSec', "$BudgetSec") }
                $argLine = (@($a | ForEach-Object { '"' + $_ + '"' })) -join ' '
                $p = Start-Process -FilePath 'powershell.exe' -ArgumentList $argLine -WindowStyle Hidden `
                    -WorkingDirectory $script:ScriptsRoot -RedirectStandardOutput $out -RedirectStandardError $err -PassThru
                $null = $p.Handle
                return [PSCustomObject]@{ Process = $p; Out = $out; Err = $err; Clock = [System.Diagnostics.Stopwatch]::StartNew() }
            }

            # The child's output file may still be held by the shim's orphaned
            # `ping` (handles are inherited): read it with full sharing.
            function Read-FeShared([string]$Path) {
                if (-not (Test-Path -LiteralPath $Path)) { return '' }
                $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, ([System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete))
                try {
                    $sr = New-Object System.IO.StreamReader($fs)
                    return $sr.ReadToEnd()
                } finally {
                    $fs.Dispose()
                }
            }
        }

        AfterAll {
            # Best effort: a hung shim leaves its `ping` orphaned for a few
            # seconds, holding the inherited handles. Nothing downstream needs
            # these files back (they are scratch), so this only shortens the
            # wait for the next reader — a still-held file is not a failure.
            $sw = [System.Diagnostics.Stopwatch]::StartNew()
            foreach ($f in @($script:FeLaunched)) {
                if (-not (Test-Path -LiteralPath $f)) { continue }
                while ($sw.Elapsed.TotalSeconds -lt 20) {
                    try {
                        $fs = [System.IO.File]::Open($f, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
                        $fs.Dispose()
                        break
                    } catch {
                        Start-Sleep -Milliseconds 250
                    }
                }
            }
            $env:Path = $script:FeOldPath
            $env:FE_SHIM_DIR = $script:FeOldShimDir
        }

        It 'AC3: a successful tick writes the start line, one line per step, the ok line with its cost, and its STATE' {
            $fx = Initialize-FeFixture -Mode 'ok'
            $run = Start-FeCollector -Tag 'ok'
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 0
            $out = Read-FeShared $run.Out
            $out | Should -Match '\[failover-events\] start pid=\d+ container=claudish-proxy budget=100s docker-cap=60s'
            foreach ($s in @('docker-logs-since', 'docker-logs-tail', 'parse', 'health', 'state-write')) {
                $out | Should -Match ('\[failover-events\] step {0} t=\d+\.\ds' -f [regex]::Escape($s))
            }
            $out | Should -Match '\[failover-events\] ok since=.* t=\d+\.\ds budget-exhausted=False'
            $out.IndexOf('[failover-events] start') | Should -BeLessThan $out.IndexOf('step docker-logs-since')
            $out.IndexOf('step state-write') | Should -BeLessThan $out.IndexOf('[failover-events] ok ')
            $st = (Read-FeShared (Join-Path $script:FeHome 'failover-events-state.json')) | ConvertFrom-Json
            $st.WatermarkReason | Should -Be 'window-start'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -BeGreaterThan (ConvertTo-DockerSinceInstant $fx.Since)
            $st.Last.BudgetSec | Should -Be 100
            $st.Last.BudgetExhausted | Should -Be $false
            ([double]$st.Last.ElapsedSec) | Should -BeGreaterThan 0
            (Read-FeShared (Join-Path $script:FeHome 'failover-events.log')) | Should -Match '\[Failover\] ARMED bucket test'
        }

        It 'AC1: a WEDGED docker logs ends inside the budget, NOT MEASURED, watermark held, nothing written (a kill at the bound is not a window)' {
            $fx = Initialize-FeFixture -Mode 'hang'
            $run = Start-FeCollector -Tag 'hang' -BudgetSec 6
            $run.Process.WaitForExit(45000) | Should -Be $true
            $run.Clock.Elapsed.TotalSeconds | Should -BeLessThan 40
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            $out | Should -Match 'step docker-logs-since t=\d+\.\ds timeout=\d+s'
            $out | Should -Match 'step health t=\d+\.\ds skipped: budget exhausted'
            $out | Should -Not -Match 'step docker-logs-tail'
            $out | Should -Match 'NOT MEASURED'
            $out | Should -Match 'killed at its \d+s bound'
            $out | Should -Match 'budget-exhausted=True'
            $st = (Read-FeShared (Join-Path $script:FeHome 'failover-events-state.json')) | ConvertFrom-Json
            $st.WatermarkReason | Should -Be 'held-not-measured'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $fx.Since)
            (Test-Path -LiteralPath (Join-Path $script:FeHome 'failover-events.log')) | Should -Be $false
        }

        It 'a REFUSED tail probe is NOT MEASURED and HOLDS the watermark (it used to move it over a window nothing was written from)' {
            $fx = Initialize-FeFixture -Mode 'tailfail'
            $run = Start-FeCollector -Tag 'tailfail'
            $run.Process.WaitForExit(60000) | Should -Be $true
            $run.Process.ExitCode | Should -Be 1
            $out = Read-FeShared $run.Out
            $out | Should -Match 'step docker-logs-tail t=\d+\.\ds'
            $out | Should -Match 'coherence=untested'
            $out | Should -Match 'NOT MEASURED'
            $st = (Read-FeShared (Join-Path $script:FeHome 'failover-events-state.json')) | ConvertFrom-Json
            $st.WatermarkReason | Should -Be 'held-not-measured'
            (ConvertTo-DockerSinceInstant $st.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $fx.Since)
        }

        It 'AC2: a collector KILLED in flight leaves its start line and the step it was in, and touches no state' {
            # The wedge is the /health probe pointed at a listener that accepts
            # but never answers: the collector blocks INSIDE its own process,
            # with no docker shim involved — so killing it leaves no orphan
            # grandchild holding anyone's handles (measured: a wedged docker
            # shim leaves an inherited-handle `cmd.exe` behind for ~20 s).
            $fx = Initialize-FeFixture -Mode 'ok'
            $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, 0)
            $listener.Start(5)
            $port = ([System.Net.IPEndPoint]$listener.LocalEndpoint).Port
            try {
                $run = Start-FeCollector -Tag 'killed' -HealthUrl ("http://127.0.0.1:{0}/health" -f $port)
                $seen = $false
                while ($run.Clock.Elapsed.TotalSeconds -lt 30 -and -not $run.Process.HasExited) {
                    if ((Read-FeShared $run.Out) -match 'step health') { $seen = $true; break }
                    Start-Sleep -Milliseconds 100
                }
                # The drain's own gesture at its bound.
                if (-not $run.Process.HasExited) { $run.Process.Kill(); $null = $run.Process.WaitForExit(10000) }
            } finally {
                $listener.Stop()
            }
            $seen | Should -Be $true
            $out = Read-FeShared $run.Out
            $out | Should -Match '\[failover-events\] start pid=\d+'
            foreach ($s in @('docker-logs-since', 'docker-logs-tail', 'parse', 'health')) {
                $out | Should -Match ('\[failover-events\] step {0} t=\d+\.\ds' -f [regex]::Escape($s))
            }
            $out | Should -Not -Match 'step docker-inspect'
            $out | Should -Not -Match 'NOT MEASURED'
            $out | Should -Not -Match '\[failover-events\] ok '
            (Read-FeShared (Join-Path $script:FeHome 'failover-events-state.json')) | Should -Be $fx.StateText
        }

        It '#1446: a read killed at its bound costs ONE SLICE — the next tick closes its window at since+slice, not at now' {
            # The spiral this pins: the window used to be open-ended (`--since`
            # alone), so a tick killed at its docker bound did not shrink the
            # next window — it GREW it, and the collector stayed in a burst
            # until a lucky fast read swallowed the backlog (04/12: 46 of 96
            # ticks not measured, four bursts up to 25, catch-ups of 287 895
            # lines). Red against that script, in two places: the shim receives
            # no `--until`, and the watermark jumps from the held instant to
            # now instead of advancing one slice.
            $null = Initialize-FeFixture -Mode 'hang'
            $now = (Get-Date).ToUniversalTime()
            $inv = [System.Globalization.CultureInfo]::InvariantCulture
            $fmt = 'yyyy-MM-ddTHH:mm:ss.fffZ'
            $backlogSince = $now.AddMinutes(-60).ToString($fmt, $inv)
            $state = '{"SinceUtc":"' + $backlogSince + '","Seen":[],"InstanceId":"","History":[]}'
            [System.IO.File]::WriteAllText((Join-Path $script:FeHome 'failover-events-state.json'), $state, (New-Object System.Text.UTF8Encoding($false)))

            # Tick 1: the docker CLI hangs past its 6 s bound and is killed.
            $run1 = Start-FeCollector -Tag 'spiral-killed' -BudgetSec 6
            $run1.Process.WaitForExit(45000) | Should -Be $true
            $run1.Process.ExitCode | Should -Be 1
            $st1 = (Read-FeShared (Join-Path $script:FeHome 'failover-events-state.json')) | ConvertFrom-Json
            $st1.WatermarkReason | Should -Be 'held-not-measured'
            (ConvertTo-DockerSinceInstant $st1.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $backlogSince)

            # Tick 2: docker answers again, the backlog is still 60 min deep and
            # both lines sit inside the FIRST slice (so the coherence probe sees
            # the current segment).
            Remove-Item -LiteralPath (Join-Path $script:FeShimDir 'since_hang.flag') -Force
            $w = $now.AddMinutes(-50).ToString('yyyy-MM-ddTHH:mm:ss.fffffff', $inv) + '00Z'
            $t = $now.AddMinutes(-46).ToString('yyyy-MM-ddTHH:mm:ss.fffffff', $inv) + '00Z'
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'since_out.txt'), ('{0} [Failover] ARMED bucket backlog (sonnet nominal) ttl=10min' -f $w) + "`r`n")
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'tail_out.txt'), ('{0} [Request] pid=1 reqN=9 model=x' -f $t) + "`r`n")
            [System.IO.File]::WriteAllText((Join-Path $script:FeShimDir 'argv.txt'), '')

            $run2 = Start-FeCollector -Tag 'spiral-bounded'
            $run2.Process.WaitForExit(60000) | Should -Be $true
            $run2.Process.ExitCode | Should -Be 0
            $out2 = Read-FeShared $run2.Out
            $out2 | Should -Match 'until='

            $argv = Read-FeShared (Join-Path $script:FeShimDir 'argv.txt')
            $argv | Should -Match '--until'
            $m = [regex]::Match($argv, '--until\s+(\S+)')
            $m.Success | Should -Be $true
            $untilText = $m.Groups[1].Value.Trim('"')
            $sinceDt = [datetime]::Parse($backlogSince, $inv, ([System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal))
            $expectedUntil = $sinceDt.AddMinutes(15).ToString($fmt, $inv)
            # One slice, not the backlog: the close is since+15 min, well before now.
            $untilText | Should -Be $expectedUntil
            [string]::CompareOrdinal($untilText, $now.AddMinutes(-30).ToString($fmt, $inv)) | Should -BeLessThan 0

            $st2 = (Read-FeShared (Join-Path $script:FeHome 'failover-events-state.json')) | ConvertFrom-Json
            $st2.WatermarkReason | Should -Be 'window-start'
            (ConvertTo-DockerSinceInstant $st2.SinceUtc) | Should -Be (ConvertTo-DockerSinceInstant $untilText)
            # ConvertFrom-Json hands back a [datetime]: render both sides the
            # way the collector does, never compare the object to its text.
            (ConvertTo-DockerSinceInstant $st2.Last.UntilUtc) | Should -Be (ConvertTo-DockerSinceInstant $untilText)
            $st2.Last.SliceSaturated | Should -Be $true
            (Read-FeShared (Join-Path $script:FeHome 'failover-events.log')) | Should -Match '\[Failover\] ARMED bucket backlog'
        }
    }
}

Describe 'the docker-logs window is bounded to one slice (#1446)' {
    # An open-ended `--since` window turns one slow (killed) read into a burst:
    # the next window is bigger, not smaller, and only a lucky fast read ends
    # the burst (04/12: 46 of 96 ticks not measured). The close is
    # `until = min(window start, since + SliceMinutes)`; a measured tick moves
    # the watermark to that close, so a backlog catches up one slice per tick.
    BeforeAll {
        $script:BoundCollectorPath = Join-Path $script:ScriptsRoot 'failover-events-collect.ps1'
        $tk = $null; $pe = $null
        $script:BoundAst = [System.Management.Automation.Language.Parser]::ParseFile($script:BoundCollectorPath, [ref]$tk, [ref]$pe)
        $script:BoundParseErrors = @($pe).Count
    }

    It 'until = since + slice when the backlog is deeper than a slice' {
        (Get-FailoverWindowUntil -SinceUtc '2026-12-04T20:00:00.000Z' -WindowStartUtc '2026-12-04T22:00:00.000Z' -SliceMinutes 15) | Should -Be '2026-12-04T20:15:00.000Z'
    }

    It 'an up-to-date collector keeps the old window shape: until IS the pre-invocation instant' {
        (Get-FailoverWindowUntil -SinceUtc '2026-12-04T21:50:00.000Z' -WindowStartUtc '2026-12-04T22:00:00.000Z' -SliceMinutes 15) | Should -Be '2026-12-04T22:00:00.000Z'
    }

    It 'the boundary is inclusive-safe: since + slice == start still closes at the start' {
        (Get-FailoverWindowUntil -SinceUtc '2026-12-04T21:45:00.000Z' -WindowStartUtc '2026-12-04T22:00:00.000Z' -SliceMinutes 15) | Should -Be '2026-12-04T22:00:00.000Z'
    }

    It 'an unreadable since, a future since or a non-positive slice never invents an earlier close' {
        (Get-FailoverWindowUntil -SinceUtc 'not-a-date' -WindowStartUtc '2026-12-04T22:00:00.000Z' -SliceMinutes 15) | Should -Be '2026-12-04T22:00:00.000Z'
        (Get-FailoverWindowUntil -SinceUtc '2026-12-05T23:00:00.000Z' -WindowStartUtc '2026-12-04T22:00:00.000Z' -SliceMinutes 15) | Should -Be '2026-12-04T22:00:00.000Z'
        (Get-FailoverWindowUntil -SinceUtc '2026-12-04T20:00:00.000Z' -WindowStartUtc '2026-12-04T22:00:00.000Z' -SliceMinutes 0) | Should -Be '2026-12-04T22:00:00.000Z'
    }

    It 'the window start is returned AS GIVEN, not re-rendered (non-canonical start, boundary input)' {
        # since + slice == start exactly, and the start is written in a form
        # ToString() would not produce: the close must come back as the
        # caller's own string, or an up-to-date collector's watermark is
        # silently re-rendered behind its back. A `-le` mutant on the boundary
        # comparison SURVIVES every canonical pin above; this input is what
        # kills it (the mutant answers 2026-12-04T22:00:00.000Z).
        (Get-FailoverWindowUntil -SinceUtc '2026-12-04T21:45:00Z' -WindowStartUtc '2026-12-04T22:00:00Z' -SliceMinutes 15) | Should -Be '2026-12-04T22:00:00Z'
    }

    It 'the slice default equals the schedule the header registers (/mo N) -- collector AND module' {
        # The doc's "SliceMinutes must stay >= the schedule" is prose only: a
        # 30-min schedule and a 15-min slice would fall behind a live proxy for
        # good, silently. Pin the three numbers to each other.
        $collectorText = Get-Content -LiteralPath $script:BoundCollectorPath -Raw
        $moduleText = Get-Content -LiteralPath (Join-Path $script:ScriptsRoot 'lib\claudish-engine.psm1') -Raw
        $mo = [regex]::Match($collectorText, '/sc minute /mo (\d+)').Groups[1].Value
        $mo | Should -Not -BeNullOrEmpty
        $collectorSlice = [regex]::Match($collectorText, '\[int\]\$SliceMinutes\s*=\s*(\d+)').Groups[1].Value
        $moduleSlice = [regex]::Match($moduleText, '\[int\]\$SliceMinutes\s*=\s*(\d+)').Groups[1].Value
        $collectorSlice | Should -Be $mo
        $moduleSlice | Should -Be $mo
        [int]$collectorSlice -ge 1 | Should -BeTrue
    }

    It 'the collector CLOSES its window with --until and moves the watermark to that close (red if --until goes away)' {
        $script:BoundParseErrors | Should -Be 0
        $logs = @($script:BoundAst.FindAll({ param($x) $x -is [System.Management.Automation.Language.CommandAst] -and $x.GetCommandName() -eq 'Invoke-DockerEventsBounded' }, $true) |
            Where-Object { $_.Extent.Text -match "'--since'" })
        $logs.Count | Should -Be 1
        $logs[0].Extent.Text | Should -Match '--until.,\s*\$untilUtc'
        $w = @($script:BoundAst.FindAll({ param($x) $x -is [System.Management.Automation.Language.CommandAst] -and $x.GetCommandName() -eq 'Get-FailoverNextSince' }, $true))
        $w.Count | Should -Be 1
        $w[0].Extent.Text | Should -Match '-WindowStartUtc\s+\$untilUtc'
    }
}

Describe 'the collector contains no actuator' {
    # Same shape and reasoning as the docker-events guard (#192): collecting
    # is not acting (#173). Note: Remove-Item is deliberately NOT in the
    # forbidden set — rotation deletes the collector's OWN rotated files
    # (failover-events-*.log), filtered by name; that is housekeeping of its
    # own outputs, not an actuator.

    # Pester 6: a function defined in the Describe BODY dies at discovery
    # (each It runs in a new script scope) — define it in BeforeAll.
    BeforeAll {
        function Get-ActuatorOffenders([System.Management.Automation.Language.Ast]$Ast) {
            $offenders = @()
            foreach ($n in $Ast.FindAll({ param($x) $x -is [System.Management.Automation.Language.CommandAst] }, $true)) {
                $name = $n.GetCommandName()
                if ($name -match '^(Restart|Stop|Start|Register|Unregister|Set|Suspend|Disable)-') {
                    $offenders += ('{0}: {1}' -f $n.Extent.StartLineNumber, $name)
                }
                if ($n.Extent.Text -match 'docker\s+(stop|restart|kill|rm|compose)\b') { $offenders += ('{0}: docker stop/restart/kill/rm/compose' -f $n.Extent.StartLineNumber) }
                if ($n.Extent.Text -match '\btaskkill\b') { $offenders += ('{0}: taskkill' -f $n.Extent.StartLineNumber) }
                if ($n.Extent.Text -match 'schtasks\s+/(change|create|delete|end|run)') { $offenders += ('{0}: schtasks actuator' -f $n.Extent.StartLineNumber) }
                if ($n.Extent.Text -match '-Verb\s+RunAs') { $offenders += ('{0}: -Verb RunAs' -f $n.Extent.StartLineNumber) }
            }
            return $offenders
        }
    }

    It 'no Restart-*/Stop-*/Start-* cmdlet, no docker actuator, no -Verb RunAs' {
        $path = Join-Path $script:ScriptsRoot 'failover-events-collect.ps1'
        (Test-Path -LiteralPath $path) | Should -Be $true
        $tokens = $null; $errs = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errs)
        $errs.Count | Should -Be 0
        $offenders = Get-ActuatorOffenders $ast
        $offenders | Should -BeNullOrEmpty
    }

    It 'AC8: the collector parses under 5.1 — no ?? / ?. / ternary (a production-only parse failure)' {
        # The scheduled task runs Windows PowerShell 5.1, which cannot parse
        # `??`, `?.` or a ternary — under 5.1 the ParseFile above already fails
        # (errs.Count), but under pwsh 7 those forms parse fine and the guard
        # would be a green line. So scan the TOKENS here too: it bites in both
        # interpreter runs, which is what makes it a guard and not a decoration.
        $path = Join-Path $script:ScriptsRoot 'failover-events-collect.ps1'
        $tokens = $null; $errs = $null
        [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errs) | Out-Null
        $errs.Count | Should -Be 0
        $bad = @($tokens | Where-Object {
                $_.Kind -in @('QuestionQuestion', 'QuestionDot') -or
                ($_.Kind -eq 'Question' -and $_.Text -eq '?')
            })
        $bad | Should -BeNullOrEmpty
    }

    It 'the actuator detector actually detects (positive control)' {
        $bad = @'
Restart-Service claudish
Stop-Process -Id 1
Start-Process powershell -Verb RunAs
Register-ScheduledTask evil
docker restart claudish-proxy
docker compose up -d
docker rm claudish-proxy
taskkill /pid 7
schtasks /run /tn X
'@
        $tokens = $null; $errs = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseInput($bad, [ref]$tokens, [ref]$errs)
        $offenders = @(Get-ActuatorOffenders $ast)
        $offenders.Count | Should -BeGreaterOrEqual 9
        ($offenders -match 'docker stop/restart/kill/rm/compose').Count | Should -Be 3
        ($offenders -match 'schtasks actuator').Count | Should -Be 1
        ($offenders -match '-Verb RunAs').Count | Should -Be 1
    }
}
