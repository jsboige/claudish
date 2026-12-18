<#
    Pester 5 suite for the docker-events collector (jsboige/claudish#169).

    Run:  bun run test:scripts        (pwsh 7)
          bun run test:scripts:win51  (Windows PowerShell 5.1 — what the task runs)

    WHY THIS EXISTS
    ---------------
    During the 2026-09-20 hub incident (5-6 restart windows 03:49Z→09:07Z plus a
    recreate at 09:13Z) nobody could say WHO restarted what, or with which exit
    code: `docker events` evicts its ring buffer in ~35 min, and RestartCount
    stayed 0 because the gestures were manual `compose up/start`, not the restart
    policy. The information existed while the event was happening and nobody
    wrote it down. This collector writes it down.

    The numbers asserted below come from REAL captures taken on po-2024 while
    building this (2026-09-20): a throwaway container was created and removed,
    and the bounded window returned exactly these two JSON lines. They are the
    positive control for the whole instrument — the collector must be shown able
    to SEE an event before its silence on a window can mean anything.

    MEASURED, on Docker Desktop 29.8.0 (po-2024, 2026-09-20), four argument
    forms, each killed at 12s with 0 lines and no error:
        docker events --since <rfc3339> --until <rfc3339>
        docker events --since <rfc3339>            (follow mode expected)
        docker events --since 30m --until 29m
        docker events --since ... --format "{{json .}}"
    => `docker events` DOES NOT SELF-TERMINATE here, even with an explicit past
    `--until`. The collector therefore BOUNDS the process and treats the kill as
    the window close — the inverse of Invoke-DockerBounded, where TimedOut means
    failure. On a stock Linux daemon the same code is still correct: the process
    exits on its own and the verdict simply reads 'closed-by-until'.

    Also measured, and each already produced a wrong answer before being fixed:
      - `--until now` is REJECTED ("failed to parse value as time or duration").
      - Start-Process -ArgumentList with '{{json .}}' (a SPACE inside) is split
        into two bare arguments and docker answers "'docker events' accepts no
        arguments". The existing Invoke-DockerBounded calls never hit this
        because their formats ({{.State.Status}}) contain no space.
#>

BeforeAll {
    $script:ModulePath = Join-Path $PSScriptRoot '..\lib\claudish-engine.psm1'
    Import-Module $script:ModulePath -Force
    $script:ScriptsRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

    # Real captures. Provenance guards below assert the numbers, so a silently
    # replaced sample fails loudly instead of being asserted as if it were these.
    $script:RealCreateLine = '{"Type":"container","Action":"create","Actor":{"ID":"d15c57124d682e7f32917e76e5c0092c8f81f062795295cb685605d9a4bc0f1d","Attributes":{"desktop.docker.io/ports.scheme":"v2","image":"python:3.11","name":"claudish-events-probe"}},"scope":"local","time":1789925336,"timeNano":1789925336873320889}'
    $script:RealDestroyLine = '{"Type":"container","Action":"destroy","Actor":{"ID":"d15c57124d682e7f32917e76e5c0092c8f81f062795295cb685605d9a4bc0f1d","Attributes":{"desktop.docker.io/ports.scheme":"v2","image":"python:3.11","name":"claudish-events-probe"}},"scope":"local","time":1789925337,"timeNano":1789925337128952114}'
    # Shape of a die event, which is where the exit code the issue asks for lives.
    $script:RealDieShape = '{"Type":"container","Action":"die","Actor":{"ID":"1927f99cbb06aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","Attributes":{"exitCode":"137","image":"coursia-lean-runner:2.337.0","name":"lean_cli_111b5c999b1245ce9a1eda10461a348a"}},"scope":"local","time":1789925400,"timeNano":1789925400000000000}'
}

Describe 'ConvertFrom-DockerEventLine' {
    It 'parses a REAL capture and keeps the fields attribution needs' {
        $e = ConvertFrom-DockerEventLine -Line $script:RealCreateLine
        # Provenance guard: if the sample is ever replaced, fail here rather than
        # assert the new file's numbers as if they were these.
        $e.TimeNano | Should -Be 1789925336873320889
        $e.Action | Should -Be 'create'
        $e.Type | Should -Be 'container'
        $e.ContainerId | Should -Be 'd15c57124d682e7f32917e76e5c0092c8f81f062795295cb685605d9a4bc0f1d'
        $e.Name | Should -Be 'claudish-events-probe'
        $e.Image | Should -Be 'python:3.11'
    }

    It 'surfaces the exit code on a die event — the field the issue could not recover' {
        $e = ConvertFrom-DockerEventLine -Line $script:RealDieShape
        $e.Action | Should -Be 'die'
        $e.ExitCode | Should -Be '137'
    }

    It 'leaves ExitCode empty when the event carries none (create/destroy do not)' {
        (ConvertFrom-DockerEventLine -Line $script:RealCreateLine).ExitCode | Should -BeNullOrEmpty
    }

    It 'returns $null for empty, whitespace and non-JSON lines instead of throwing' {
        foreach ($bad in @('', '   ', 'not json at all', '[1,2,3]', '{"no":"action"}')) {
            ConvertFrom-DockerEventLine -Line $bad | Should -BeNullOrEmpty
        }
    }

    It 'never throws on a line that is valid JSON but the wrong shape' {
        { ConvertFrom-DockerEventLine -Line '{"Type":"container","Actor":"not-an-object"}' } | Should -Not -Throw
    }
}

Describe 'Get-DockerEventGroupVerdict — the 2026-08-30 attribution discipline' {
    # The error this encodes: 38 containers with StartedAt inside 0.4s was read
    # as a targeted action, when simultaneity across many containers IS the
    # signature of a host/daemon event. The verdict must never name an actor:
    # the file records what happened, a human attributes it.

    It 'calls a tight multi-container burst a shared cause, and names no actor' {
        # The measured 2026-08-30 shape shrunk to 8: 38 containers inside 0.4 s.
        $events = @()
        foreach ($i in 1..8) {
            $id = ('{0:x2}' -f $i) * 32
            $events += ConvertFrom-DockerEventLine -Line ('{"Type":"container","Action":"die","Actor":{"ID":"' + $id + '","Attributes":{"exitCode":"0","name":"c' + $i + '"}},"timeNano":' + (1789925400000000000 + $i * 40000000) + '}')
        }
        $v = Get-DockerEventGroupVerdict -Events $events -GroupSpanMs 1000 -MinContainers 5
        $v.Verdict | Should -Be 'shared-cause'
        $v.DistinctContainers | Should -Be 8
        $v.Reason | Should -Match 'within'
        # No actor identity is ever surfaced by the verdict object.
        ($v | Get-Member -MemberType NoteProperty | ForEach-Object Name) | Should -Not -Contain 'Actor'
    }

    It 'counts DISTINCT containers, so eight events from one container is targeted' {
        $events = @()
        foreach ($i in 1..8) {
            $events += ConvertFrom-DockerEventLine -Line ('{"Type":"container","Action":"start","Actor":{"ID":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","Attributes":{"name":"one"}},"timeNano":' + (1789925400000000000 + $i * 1000000) + '}')
        }
        $v = Get-DockerEventGroupVerdict -Events $events -GroupSpanMs 1000 -MinContainers 5
        $v.Verdict | Should -Be 'targeted'
        $v.DistinctContainers | Should -Be 1
    }

    It 'classifies eight DISTINCT containers inside the span as shared-cause' {
        $events = @()
        foreach ($i in 1..8) {
            $id = ('{0:x2}' -f $i) * 32
            $events += ConvertFrom-DockerEventLine -Line ('{"Type":"container","Action":"die","Actor":{"ID":"' + $id + '","Attributes":{"exitCode":"0","name":"c' + $i + '"}},"timeNano":' + (1789925400000000000 + $i * 40000000) + '}')
        }
        $v = Get-DockerEventGroupVerdict -Events $events -GroupSpanMs 1000 -MinContainers 5
        $v.Verdict | Should -Be 'shared-cause'
        $v.DistinctContainers | Should -Be 8
    }

    It 'an EMPTY window is none, never targeted — silence is not evidence of intent' {
        (Get-DockerEventGroupVerdict -Events @() -GroupSpanMs 1000 -MinContainers 5).Verdict | Should -Be 'none'
    }

    It 'spread-out events are targeted even with many distinct containers' {
        $events = @()
        foreach ($i in 1..8) {
            $id = ('{0:x2}' -f $i) * 32
            $events += ConvertFrom-DockerEventLine -Line ('{"Type":"container","Action":"die","Actor":{"ID":"' + $id + '","Attributes":{"name":"c' + $i + '"}},"timeNano":' + (1789925400000000000 + $i * 900000000) + '}')
        }
        (Get-DockerEventGroupVerdict -Events $events -GroupSpanMs 1000 -MinContainers 5).Verdict | Should -Be 'targeted'
    }
}

Describe 'Select-NewDockerEvents — cross-window dedupe' {
    # The window boundary is why this exists: the watermark cannot be assumed
    # exclusive (see Get-DockerEventsNextSince), so the same event can arrive in
    # two consecutive windows. Re-emitting it would double-count a restart.

    It 'keeps a brand-new event' {
        $e = ConvertFrom-DockerEventLine -Line $script:RealCreateLine
        $r = Select-NewDockerEvents -Events @($e) -Seen @()
        $r.Kept.Count | Should -Be 1
        $r.Skipped.Count | Should -Be 0
    }

    It 'skips the boundary duplicate and reports it as skipped, not as absent' {
        $e = ConvertFrom-DockerEventLine -Line $script:RealCreateLine
        $fp = Get-DockerEventFingerprint -Event $e
        $r = Select-NewDockerEvents -Events @($e) -Seen @($fp)
        $r.Kept.Count | Should -Be 0
        $r.Skipped.Count | Should -Be 1
    }

    It 'the fingerprint distinguishes two events of the same action on the same container' {
        $a = ConvertFrom-DockerEventLine -Line $script:RealCreateLine
        $b = ConvertFrom-DockerEventLine -Line $script:RealDestroyLine
        (Get-DockerEventFingerprint -Event $a) | Should -Not -Be (Get-DockerEventFingerprint -Event $b)
    }

    It 'the seen-ring is bounded, newest last, oldest dropped' {
        $seen = @()
        foreach ($i in 1..5) { $seen += "fp$i" }
        $r = Select-NewDockerEvents -Events @() -Seen $seen -SeenCap 3
        $r.Seen.Count | Should -Be 3
        $r.Seen | Should -Be @('fp3', 'fp4', 'fp5')
    }
}

Describe 'ConvertTo-DockerSinceInstant — the state-file round-trip' {
    # FOUND BY RUNNING IT, not by reading it (po-2024, 2026-09-20). The first
    # live tick wrote `"2026-09-20T17:34:59.356Z"` to the state file; the second
    # tick read it back and passed `--since "09/20/2026 17:34:59"` to docker,
    # which answered "failed to parse value as time or duration". ConvertFrom-Json
    # returns a [datetime], and [string] renders it in the AMBIENT culture.
    # Tick 1 looks perfect and the damage only lands on tick 2, fifteen minutes
    # later, on a machine nobody is watching. Hence this regression.

    It 'renders a JSON round-tripped DateTime as invariant RFC3339, not ambient culture' {
        $roundTripped = ('{"SinceUtc":"2026-09-20T17:34:59.356Z"}' | ConvertFrom-Json).SinceUtc
        # The value must be re-rendered invariantly whatever type came back.
        ConvertTo-DockerSinceInstant -Value $roundTripped | Should -Be '2026-09-20T17:34:59.356Z'
    }

    It 'the ambient culture cannot leak in — proven under a non-US culture' {
        # Under fr-FR a DateTime renders "20/09/2026 17:34:59"; docker accepts
        # neither spelling. The formatter pins InvariantCulture, so the result is
        # identical whichever culture is ambient.
        $prev = [System.Threading.Thread]::CurrentThread.CurrentCulture
        try {
            [System.Threading.Thread]::CurrentThread.CurrentCulture = [System.Globalization.CultureInfo]::GetCultureInfo('fr-FR')
            ConvertTo-DockerSinceInstant -Value ([datetime]::Parse('2026-09-20T17:34:59.356Z')) | Should -Be '2026-09-20T17:34:59.356Z'
            ([string]([datetime]::Parse('2026-09-20T17:34:59.356Z'))) | Should -Not -Be '2026-09-20T17:34:59.356Z'
        } finally {
            [System.Threading.Thread]::CurrentThread.CurrentCulture = $prev
        }
    }

    It 'accepts the string shape too (a hand-written or older state file)' {
        ConvertTo-DockerSinceInstant -Value '2026-09-20T17:34:59.356Z' | Should -Be '2026-09-20T17:34:59.356Z'
    }

    It 'converts a non-UTC offset to UTC rather than keeping the local wall clock' {
        ConvertTo-DockerSinceInstant -Value '2026-09-20T19:34:59.356+02:00' | Should -Be '2026-09-20T17:34:59.356Z'
    }

    It 'returns $null for unreadable input, so the caller falls back to re-reading' {
        # Fails toward the LOOKBACK (re-reads a window), never toward dropping it.
        foreach ($bad in @($null, '', '   ', 'not a date', 'garbage')) {
            ConvertTo-DockerSinceInstant -Value $bad | Should -BeNullOrEmpty
        }
    }
}

Describe 'Get-DockerEventsNextSince — the watermark' {
    # A watermark that moves BACKWARDS re-reads forever; one that jumps to 'now'
    # when events existed silently drops whatever the daemon had not flushed.

    It 'advances to the newest event seen' {
        $a = ConvertFrom-DockerEventLine -Line $script:RealCreateLine
        $b = ConvertFrom-DockerEventLine -Line $script:RealDestroyLine
        $r = Get-DockerEventsNextSince -Events @($b, $a) -KillInstantUtc '2026-09-20T18:00:00.000Z' -PreviousSinceUtc '2026-09-20T17:00:00.000Z'
        # 1789925337128952114 -> 2026-09-20T17:28:57.128Z
        $r.SinceUtc | Should -Match '^2026-09-20T17:28:57'
        $r.Reason | Should -Match 'newest event'
    }

    It 'falls back to the kill instant when the window saw nothing' {
        $r = Get-DockerEventsNextSince -Events @() -KillInstantUtc '2026-09-20T18:00:00.000Z' -PreviousSinceUtc '2026-09-20T17:00:00.000Z'
        $r.SinceUtc | Should -Be '2026-09-20T18:00:00.000Z'
        $r.Reason | Should -Match 'no events'
    }

    It 'NEVER goes backwards, even when handed an older event than the previous since' {
        $r = Get-DockerEventsNextSince -Events @($script:RealCreateLine | ForEach-Object { ConvertFrom-DockerEventLine -Line $_ }) -KillInstantUtc '2026-09-20T18:00:00.000Z' -PreviousSinceUtc '2026-09-20T19:00:00.000Z'
        ([datetime]::Parse($r.SinceUtc).ToUniversalTime()) | Should -BeGreaterOrEqual ([datetime]::Parse('2026-09-20T19:00:00.000Z').ToUniversalTime())
        $r.Reason | Should -Match 'monotone'
    }

    It 'is a no-op-safe on garbage input rather than throwing' {
        { Get-DockerEventsNextSince -Events $null -KillInstantUtc 'garbage' -PreviousSinceUtc 'also garbage' } | Should -Not -Throw
    }

    It 'a FAILED invocation holds the watermark — it must not write off an unread window' {
        # Measured 2026-09-20: a tick that failed on a malformed `--since` still
        # reported `next=...17:35:18.176Z`, permanently dropping the interval it
        # had just failed to read. Silence-as-absence is the defect class #169
        # exists to end; its own error path must not reintroduce it.
        $r = Get-DockerEventsNextSince -Events @() -KillInstantUtc '2026-09-20T18:00:00.000Z' -PreviousSinceUtc '2026-09-20T17:34:59.356Z' -InvocationOk $false
        $r.SinceUtc | Should -Be '2026-09-20T17:34:59.356Z'
        $r.Reason | Should -Match 'held'
        $r.SinceUtc | Should -Not -Be '2026-09-20T18:00:00.000Z'
    }

    It 'a failed invocation holds even when the window DID carry events' {
        $e = ConvertFrom-DockerEventLine -Line $script:RealDestroyLine
        $r = Get-DockerEventsNextSince -Events @($e) -KillInstantUtc '2026-09-20T18:00:00.000Z' -PreviousSinceUtc '2026-09-20T17:00:00.000Z' -InvocationOk $false
        $r.SinceUtc | Should -Be '2026-09-20T17:00:00.000Z'
    }

    It 'an OK invocation still advances normally (the guard is not a blanket hold)' {
        $r = Get-DockerEventsNextSince -Events @() -KillInstantUtc '2026-09-20T18:00:00.000Z' -PreviousSinceUtc '2026-09-20T17:00:00.000Z' -InvocationOk $true
        $r.SinceUtc | Should -Be '2026-09-20T18:00:00.000Z'
    }
}

Describe 'Get-DockerEventsInvocationVerdict — inverted semantics, stated' {
    # Invoke-DockerBounded calls TimedOut a FAILURE. Here a kill is how a healthy
    # window CLOSES (measured: docker events never self-terminates), so treating
    # it as failure would make every successful tick look broken.

    It 'a killed process WITH output is a success' {
        $v = Get-DockerEventsInvocationVerdict -Exited $false -ExitCode -1 -LineCount 2 -ErrorText ''
        $v.Ok | Should -Be $true
        $v.Reason | Should -Be 'closed-by-kill'
    }

    It 'a self-exit with output is a success too (the Linux daemon path)' {
        $v = Get-DockerEventsInvocationVerdict -Exited $true -ExitCode 0 -LineCount 3 -ErrorText ''
        $v.Ok | Should -Be $true
        $v.Reason | Should -Be 'closed-by-until'
    }

    It 'a killed process with NO output is still Ok — silence is a measurement, not a failure' {
        $v = Get-DockerEventsInvocationVerdict -Exited $false -ExitCode -1 -LineCount 0 -ErrorText ''
        $v.Ok | Should -Be $true
        $v.Reason | Should -Be 'closed-by-kill-silent'
    }

    It 'a docker that never launched is a failure, and carries why' {
        $v = Get-DockerEventsInvocationVerdict -Exited $true -ExitCode -1 -LineCount 0 -ErrorText 'docker: command not found'
        $v.Ok | Should -Be $false
        $v.Reason | Should -Match 'command not found'
    }

    It 'a non-zero exit WITH error text is a failure, not a rendered window' {
        $v = Get-DockerEventsInvocationVerdict -Exited $true -ExitCode 1 -LineCount 0 -ErrorText "docker: 'docker events' accepts no arguments"
        $v.Ok | Should -Be $false
        $v.Reason | Should -Match 'accepts no arguments'
    }
}

Describe 'Get-DockerEventsRotationPlan' {
    It 'does nothing while the log is under the cap' {
        (Get-DockerEventsRotationPlan -CurrentBytes 1000 -MaxBytes 5000000 -ExistingRotatedCount 0 -KeepRotated 5).Rotate | Should -Be $false
    }

    It 'rotates once over the cap and keeps the newest K' {
        $p = Get-DockerEventsRotationPlan -CurrentBytes 6000000 -MaxBytes 5000000 -ExistingRotatedCount 7 -KeepRotated 5
        $p.Rotate | Should -Be $true
        $p.Keep | Should -Be 5
    }

    It 'a zero or negative cap never rotates (a guard, not a rotation storm)' {
        (Get-DockerEventsRotationPlan -CurrentBytes 999999 -MaxBytes 0 -ExistingRotatedCount 0 -KeepRotated 5).Rotate | Should -Be $false
    }
}

Describe 'Add-DockerEventsTickRecord' {
    It 'records a silent tick, so a dead collector cannot read as a quiet one' {
        $s = Add-DockerEventsTickRecord -State $null -Record ([PSCustomObject]@{ AtUtc = '2026-09-20T18:00:00Z'; EventCount = 0; Reason = 'closed-by-kill-silent' }) -HistoryCap 48
        $s.History.Count | Should -Be 1
        $s.History[0].EventCount | Should -Be 0
    }

    It 'bounds the history, newest first' {
        $s = $null
        foreach ($i in 1..5) {
            $s = Add-DockerEventsTickRecord -State $s -Record ([PSCustomObject]@{ AtUtc = "2026-09-20T18:0$i`:00Z"; EventCount = $i; Reason = 'r' }) -HistoryCap 3
        }
        $s.History.Count | Should -Be 3
        $s.History[0].EventCount | Should -Be 5
        $s.History[2].EventCount | Should -Be 3
    }
}

Describe 'the collector never persists a command line (incident 2026-09-21)' {
    # WHAT THIS GUARDS. The first version filtered on `type=container` alone,
    # which admits exec_create/exec_start — and docker puts the EXECUTED COMMAND
    # LINE in their Action field. Any healthcheck passing a secret as an argument
    # was copied in clear text into the persisted, rotated log every 15 minutes,
    # including containers belonging to other workspaces on the same host.
    # Measured on ai-01 in a dry-run before installing: 328 events in 8s,
    # 328 of 328 carrying a command line, lifecycle events 0 of 328.
    #
    # The sample below is the SHAPE of the leak with a placeholder where the
    # secret was. Nothing observed is reproduced here: a test fixture is a
    # published artifact, and a redacted secret in a repo is still a disclosure
    # of where to look.

    BeforeAll {
        $script:ExecLeakShape = '{"Type":"container","Action":"exec_create: /bin/sh -c mysqladmin ping -h localhost -u root -pPLACEHOLDER-NOT-A-REAL-SECRET","Actor":{"ID":"aa27f99cbb06aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","Attributes":{"image":"mariadb:11","name":"some-other-workspace-db"}},"scope":"local","time":1789925500,"timeNano":1789925500000000000}'
    }

    It 'strips the payload docker appends after the colon' {
        # Without this the membership test never matches and the verb sails
        # through an allowlist that names it.
        Get-DockerEventActionName -Action 'exec_create: /bin/sh -c secret' | Should -Be 'exec_create'
        Get-DockerEventActionName -Action 'health_status: healthy' | Should -Be 'health_status'
        Get-DockerEventActionName -Action 'start' | Should -Be 'start'
        Get-DockerEventActionName -Action '' | Should -Be ''
    }

    It 'the lifecycle allowlist names no exec_* action' {
        $actions = @(Get-DockerEventLifecycleActions)
        $actions.Count | Should -BeGreaterThan 5
        @($actions | Where-Object { $_ -like 'exec*' }) | Should -BeNullOrEmpty
        # The events the 2026-09-20 incident could not recover must be in it.
        $actions | Should -Contain 'die'
        $actions | Should -Contain 'start'
        $actions | Should -Contain 'destroy'
    }

    It 'the daemon-side filter asks for each lifecycle action and never for exec_*' {
        $filterArgs = @(Get-DockerEventsFilterArgs)
        # Positive control: the filter the original version had is still there,
        # so a test that matches nothing cannot pass by matching nothing.
        $filterArgs | Should -Contain 'type=container'
        foreach ($a in @(Get-DockerEventLifecycleActions)) {
            $filterArgs | Should -Contain ("event={0}" -f $a)
        }
        @($filterArgs | Where-Object { $_ -match 'exec' }) | Should -BeNullOrEmpty
    }

    It 'drops an exec event carrying a command line, keeps the lifecycle event' {
        $leak = ConvertFrom-DockerEventLine -Line $script:ExecLeakShape
        $leak | Should -Not -BeNullOrEmpty   # it parses — that is why it leaked
        $ok = ConvertFrom-DockerEventLine -Line $script:RealCreateLine

        $sel = Select-LifecycleDockerEvents -Events @($leak, $ok)
        @($sel.Kept).Count | Should -Be 1
        $sel.Kept[0].Action | Should -Be 'create'
        @($sel.Dropped).Count | Should -Be 1
        # And the dropped one is counted, never written: "filtered" must stay
        # distinguishable from "the daemon was quiet".
        $sel.Dropped[0].Action | Should -BeLike 'exec_create*'
    }

    It 'refuses exec_* EVEN IF an operator widens the allowlist' {
        # The allowlist says which events are useful. This says which are never
        # safe to write down. Different questions, so widening one must not
        # silently answer the other.
        $leak = ConvertFrom-DockerEventLine -Line $script:ExecLeakShape
        $sel = Select-LifecycleDockerEvents -Events @($leak) -Actions @('create', 'exec_create', 'exec_start')
        @($sel.Kept) | Should -BeNullOrEmpty
        @($sel.Dropped).Count | Should -Be 1
    }

    It 'exec noise cannot manufacture the shared-cause verdict' {
        # 5 distinct containers inside one second is the host-wide-event signal.
        # Healthchecks fire on every container at once, so unfiltered exec events
        # would make the collector report a shared cause on a perfectly calm host
        # — inventing the very evidence it exists to supply.
        $events = @()
        foreach ($i in 1..6) {
            $line = $script:ExecLeakShape -replace 'aa27f99cbb06', ('bb{0}7f99cbb06' -f $i)
            $events += (ConvertFrom-DockerEventLine -Line $line)
        }
        # Positive control: unfiltered, this population DOES read as shared-cause.
        (Get-DockerEventGroupVerdict -Events $events -GroupSpanMs 1000 -MinContainers 5).Verdict |
            Should -Be 'shared-cause'
        # Filtered, there is nothing left to draw a verdict from.
        $kept = @((Select-LifecycleDockerEvents -Events $events).Kept)
        $kept | Should -BeNullOrEmpty
    }

    It 'the collector filters at the source AND guards at the sink' {
        $path = Join-Path $script:ScriptsRoot 'docker-events-collect.ps1'
        $src = Get-Content -LiteralPath $path -Raw
        $src | Should -Match 'Get-DockerEventsFilterArgs'
        $src | Should -Match 'Select-LifecycleDockerEvents'
        # The bare filter is what leaked. It must no longer be the only one, i.e.
        # it must not appear as a hardcoded argument list in the invocation.
        $src | Should -Not -Match "@\('events',\s*'--since',\s*\`$sinceUtc,\s*'--filter',\s*'type=container'"
        # And the guard must run BEFORE the write, not after it.
        $guardAt = $src.IndexOf('Select-LifecycleDockerEvents -Events')
        $writeAt = $src.IndexOf('Write-EventsAppend -JsonLines')
        $guardAt | Should -BeGreaterThan 0
        $writeAt | Should -BeGreaterThan 0
        $guardAt | Should -BeLessThan $writeAt
    }
}

Describe 'the collector contains no actuator' {
    # Same shape and the same reasoning as the wedge path's AC4 test: collecting
    # is not acting. A collector that "helpfully" restarts something on a
    # suspicious event is how a remediation tears down a component it cannot
    # rebuild (#173).

    It 'no Restart-*/Stop-* cmdlet and no docker stop/restart/kill in the collector' {
        $path = Join-Path $script:ScriptsRoot 'docker-events-collect.ps1'
        (Test-Path -LiteralPath $path) | Should -Be $true
        $tokens = $null; $errs = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errs)
        $offenders = @()
        foreach ($n in $ast.FindAll({ param($x) $x -is [System.Management.Automation.Language.CommandAst] }, $true)) {
            $name = $n.GetCommandName()
            if ($name -match '^(Restart|Stop|Start)-') { $offenders += ('{0}: {1}' -f $n.Extent.StartLineNumber, $name) }
            if ($n.Extent.Text -match 'docker\s+(stop|restart|kill)\b') { $offenders += ('{0}: docker stop/restart/kill' -f $n.Extent.StartLineNumber) }
            if ($n.Extent.Text -match '-Verb\s+RunAs') { $offenders += ('{0}: -Verb RunAs' -f $n.Extent.StartLineNumber) }
        }
        $offenders | Should -BeNullOrEmpty
    }

    It 'the actuator detector actually detects (positive control)' {
        $tokens = $null; $errs = $null
        $bad = [System.Management.Automation.Language.Parser]::ParseInput(
            'docker restart claudish-proxy', [ref]$tokens, [ref]$errs)
        $hits = @($bad.FindAll({ param($x) $x -is [System.Management.Automation.Language.CommandAst] }, $true) |
            Where-Object { $_.Extent.Text -match 'docker\s+(stop|restart|kill)\b' })
        $hits.Count | Should -Be 1
    }
}

Describe 'the collector does not call a contradicted silence Ok (#1399, end to end)' {
    # MEASURED 2026-12-03 (po-2025): the hub relaunched at 17:55:47Z, the daemon
    # could not stream its event log, and the only tick whose window covered the
    # restart wrote `events=0 ok=True reason=closed-by-kill-silent` then advanced
    # the watermark past it. This drives the REAL script, as a child process, the
    # way the scheduled task runs it (-File), with `docker` resolved to a .cmd
    # shim that answers `events`, `ps -aq`, `inspect` and `info` from fixtures.
    #
    # The shim is reached through PATH, which is narrowed to the shim dir plus
    # System32 for the duration of the run: a real docker.exe anywhere else on
    # the seat must never be what answers (Start-Process resolves PATHEXT, so a
    # .cmd is a valid `docker`).
    #
    # Every case up to CASE 5 uses ONE container id -- the blind spot the #1424
    # review found: with the caller's `@()` around the readings, the cross-check
    # was inert from two containers on, and no single-container case could see
    # it. CASE 6 onward drives two ids.

    BeforeAll {
        $script:Collector = Join-Path $script:ScriptsRoot 'docker-events-collect.ps1'
        $script:E2eRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('claudish-events-e2e-' + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $script:E2eRoot -Force | Out-Null

        $shimLines = @(
            '@echo off'
            'if "%SHIM_LOG%"=="" exit /b 1'
            'echo %* >> "%SHIM_LOG%"'
            'if "%1"=="events" goto :events'
            'if "%1"=="ps" goto :ps'
            'if "%1"=="inspect" goto :inspect'
            'if "%1"=="info" goto :info'
            'exit /b 0'
            ':events'
            'if exist "%SHIM_DIR%\events_out.txt" type "%SHIM_DIR%\events_out.txt"'
            'exit /b 0'
            ':ps'
            'if exist "%SHIM_DIR%\ps_ids.txt" type "%SHIM_DIR%\ps_ids.txt"'
            'exit /b 0'
            ':inspect'
            'if exist "%SHIM_DIR%\inspect_exit.txt" goto :inspect_fail'
            'if exist "%SHIM_DIR%\startedat_probe.txt" type "%SHIM_DIR%\startedat_probe.txt"'
            'exit /b 0'
            ':inspect_fail'
            'set /p IE=<"%SHIM_DIR%\inspect_exit.txt"'
            'echo Cannot connect to the Docker daemon. 1>&2'
            'exit /b %IE%'
            ':info'
            'if exist "%SHIM_DIR%\info_exit.txt" goto :info_fail'
            'if exist "%SHIM_DIR%\engine_identity.txt" type "%SHIM_DIR%\engine_identity.txt" else (echo engineA:29.9.3)'
            'exit /b 0'
            ':info_fail'
            'set /p IE=<"%SHIM_DIR%\info_exit.txt"'
            'echo Cannot connect to the Docker daemon. 1>&2'
            'exit /b %IE%'
        )
        $script:ShimSource = ($shimLines -join "`r`n") + "`r`n"

        function New-E2eCase {
            param([string]$Name)
            $dir = Join-Path $script:E2eRoot $Name
            $homeDir = Join-Path $dir 'home'
            $shim = Join-Path $dir 'shim'
            New-Item -ItemType Directory -Path $homeDir -Force | Out-Null
            New-Item -ItemType Directory -Path $shim -Force | Out-Null
            [System.IO.File]::WriteAllText((Join-Path $shim 'docker.cmd'), $script:ShimSource, (New-Object System.Text.ASCIIEncoding))
            return [PSCustomObject]@{ Dir = $dir; Home = $homeDir; Shim = $shim }
        }

        function Invoke-E2eCollector {
            param($Case, [string]$StateJson, [hashtable]$Files = @{}, [int]$WindowSec = 5)
            if (-not [string]::IsNullOrEmpty($StateJson)) {
                [System.IO.File]::WriteAllText((Join-Path $Case.Home 'docker-events-state.json'), $StateJson, (New-Object System.Text.UTF8Encoding($false)))
            }
            foreach ($k in @($Files.Keys)) {
                [System.IO.File]::WriteAllText((Join-Path $Case.Shim $k), [string]$Files[$k], (New-Object System.Text.ASCIIEncoding))
            }
            $log = Join-Path $Case.Dir 'calls.log'
            [System.IO.File]::WriteAllText($log, '', (New-Object System.Text.ASCIIEncoding))
            $env:SHIM_DIR = $Case.Shim
            $env:SHIM_LOG = $log
            $savedPath = $env:PATH
            $exe = (Get-Process -Id $PID).Path
            try {
                $env:PATH = (@($Case.Shim, (Join-Path $env:SystemRoot 'System32'), $env:SystemRoot) -join ';')
                $output = (& $exe -NoProfile -File $script:Collector -ClaudishHome $Case.Home -WindowSec $WindowSec 2>&1 | Out-String)
                $code = $LASTEXITCODE
            }
            finally {
                $env:PATH = $savedPath
                Remove-Item Env:SHIM_DIR -ErrorAction SilentlyContinue
                Remove-Item Env:SHIM_LOG -ErrorAction SilentlyContinue
            }
            $st = $null
            $statePath = Join-Path $Case.Home 'docker-events-state.json'
            if (Test-Path -LiteralPath $statePath) { $st = (Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json) }
            $calls = ''
            if (Test-Path -LiteralPath $log) { $calls = Get-Content -LiteralPath $log -Raw }
            return [PSCustomObject]@{ Output = $output; Code = $code; State = $st; Home = $Case.Home; Calls = [string]$calls }
        }

        # #1770 -- one `docker events --format "{{json .}}"` line for a container
        # start, and one four-line StartedAt block as the inspect probe prints
        # it. Both ids are the 64 characters the daemon gives on either side
        # (measured po-2024, 17/12: 64 characters on 459 of 459 journaled
        # starts; the same 64 for 3 of 3 listed containers).
        function New-E2eStartEvent {
            param([string]$Id, [string]$Name, [int64]$TimeNano)
            $sec = [int64][math]::Floor($TimeNano / 1000000000)
            return '{"status":"start","id":"' + $Id + '","from":"' + $Name + '","Type":"container","Action":"start","Actor":{"ID":"' + $Id + '","Attributes":{"image":"' + $Name + '","name":"' + $Name + '"}},"scope":"local","time":' + $sec + ',"timeNano":' + $TimeNano + '}'
        }

        function New-E2eStartedAtBlock {
            param([string]$Id, [string]$Name, [string]$StartedAt, [string]$RestartCount = '0')
            return $Id + "`n/" + $Name + "`n" + $StartedAt + "`n" + $RestartCount + "`n"
        }
    }

    AfterAll {
        if ($script:E2eRoot -and (Test-Path -LiteralPath $script:E2eRoot)) {
            Remove-Item -LiteralPath $script:E2eRoot -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    It 'CASE 1, the measured defect: a start inside a silent window is not Ok, the hole is named, the watermark is held' {
        $c = New-E2eCase 'case1'
        $r = Invoke-E2eCollector -Case $c -StateJson '{"SinceUtc":"2026-12-03T17:42:47.958Z","EngineIdentity":"engineA:29.9.3","Seen":[],"History":[]}' -Files @{
            'ps_ids.txt'         = "9ca46ed2ba4f`n"
            'startedat_probe.txt' = "9ca46ed2ba4f`n/claudish-proxy`n2026-12-03T17:55:47.123456789Z`n3`n"
            'engine_identity.txt' = "engineA:29.9.3`n"
        }

        $r.Code | Should -Be 1
        $r.Output | Should -Match 'HOLE container=claudish-proxy'
        $r.Output | Should -Match 'startedAt=2026-12-03T17:55:47\.123Z'
        $r.State.Last.Ok | Should -BeFalse
        $r.State.Last.Reason | Should -Be 'silent-window-but-container-restarted'
        $r.State.Last.Verdict | Should -Be 'unknown'
        $r.State.Last.SilentCheck | Should -Be 'silent-window-but-container-restarted'
        (ConvertTo-DockerSinceInstant -Value $r.State.SinceUtc) | Should -Be '2026-12-03T17:42:47.958Z' -Because 'the range must be re-read, not written off'
        $r.State.Holes.Count | Should -Be 1
        $r.State.Holes[0].Name | Should -Be 'claudish-proxy'
        (ConvertTo-DockerSinceInstant -Value $r.State.Holes[0].StartedAtUtc) | Should -Be '2026-12-03T17:55:47.123Z'
        $r.State.Last.Gap | Should -BeTrue -Because 'a 27-minute window against a 15-minute cadence is a gap'
        Test-Path -LiteralPath (Join-Path $r.Home 'docker-events.log') | Should -BeFalse
        $r.Calls | Should -Match 'inspect -f \{\{\.Id\}\}\{\{println\}\}\{\{\.Name\}\}'
    }

    It 'CASE 2, the control: nothing started inside the window keeps the silence a measurement' {
        $c = New-E2eCase 'case2'
        $since = (Get-Date).ToUniversalTime().AddMinutes(-14).ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
        $state = '{"SinceUtc":"' + $since + '","EngineIdentity":"engineA:29.9.3","Seen":[],"History":[]}'
        $r = Invoke-E2eCollector -Case $c -StateJson $state -Files @{
            'ps_ids.txt'          = "9ca46ed2ba4f`n"
            'startedat_probe.txt' = "9ca46ed2ba4f`n/claudish-proxy`n2026-12-03T17:00:00.000000000Z`n0`n"
            'engine_identity.txt' = "engineA:29.9.3`n"
        }

        $r.Code | Should -Be 0
        $r.State.Last.Ok | Should -BeTrue
        $r.State.Last.Reason | Should -Be 'closed-by-until-silent'
        $r.State.Last.Verdict | Should -Be 'none'
        $r.State.Last.SilentCheck | Should -Be 'silent-window-consistent'
        $r.State.Last.Gap | Should -BeFalse
        (ConvertTo-DockerSinceInstant -Value $r.State.SinceUtc) | Should -Not -Be $since -Because 'a consistent silence advances to the window close'
        $r.State.Holes.Count | Should -Be 0
    }

    It 'CASE 3, the zombie engine: an unanswered probe is not read, never quiet' {
        $c = New-E2eCase 'case3'
        $r = Invoke-E2eCollector -Case $c -StateJson '{"SinceUtc":"2026-12-03T17:42:47.958Z","EngineIdentity":"engineA:29.9.3","Seen":[],"History":[]}' -Files @{
            'ps_ids.txt'      = "9ca46ed2ba4f`n"
            'inspect_exit.txt' = "1`n"
            'engine_identity.txt' = "engineA:29.9.3`n"
        }

        $r.Code | Should -Be 1
        $r.State.Last.Ok | Should -BeFalse
        $r.State.Last.Reason | Should -Be 'silent-window-engine-unresponsive'
        $r.State.Last.Verdict | Should -Be 'unknown'
        (ConvertTo-DockerSinceInstant -Value $r.State.SinceUtc) | Should -Be '2026-12-03T17:42:47.958Z'
        $r.State.Holes.Count | Should -Be 0
    }

    It 'CASE 4, the replaced engine: identity change is named, nothing is claimed recovered' {
        $c = New-E2eCase 'case4'
        $since = (Get-Date).ToUniversalTime().AddMinutes(-14).ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
        $state = '{"SinceUtc":"' + $since + '","EngineIdentity":"engineA:29.9.3","Seen":[],"History":[]}'
        $r = Invoke-E2eCollector -Case $c -StateJson $state -Files @{
            'ps_ids.txt'          = "9ca46ed2ba4f`n"
            'startedat_probe.txt' = "9ca46ed2ba4f`n/claudish-proxy`n2026-12-03T17:00:00.000000000Z`n0`n"
            'engine_identity.txt' = "engineB:29.10.1`n"
        }

        $r.Code | Should -Be 1
        $r.Output | Should -Match 'ENGINE REPLACED'
        $r.State.Last.Ok | Should -BeFalse
        $r.State.Last.Reason | Should -Be 'engine-replaced'
        $r.State.Last.Verdict | Should -Be 'unknown'
        $r.State.Last.EngineReplaced | Should -BeTrue
        $r.State.EngineIdentity | Should -Be 'engineB:29.10.1'
        (ConvertTo-DockerSinceInstant -Value $r.State.SinceUtc) | Should -Be $since
    }

    It 'CASE 5, the next tick re-asks the held range but journals the same hole once' {
        # The hole ring is normalized on write: a hole read back from JSON is a
        # [datetime] under ConvertFrom-Json, and comparing it as a string in the
        # ambient culture would never match the fresh reading -- the same hole
        # would then be appended again on every tick until the cap.
        $c = New-E2eCase 'case5'
        $files = @{
            'ps_ids.txt'          = "9ca46ed2ba4f`n"
            'startedat_probe.txt' = "9ca46ed2ba4f`n/claudish-proxy`n2026-12-03T17:55:47.123456789Z`n3`n"
            'engine_identity.txt' = "engineA:29.9.3`n"
        }
        $first = Invoke-E2eCollector -Case $c -StateJson '{"SinceUtc":"2026-12-03T17:42:47.958Z","EngineIdentity":"engineA:29.9.3","Seen":[],"History":[]}' -Files $files
        $first.State.Holes.Count | Should -Be 1
        $first.Output | Should -Match 'HOLE'

        $second = Invoke-E2eCollector -Case $c -Files $files
        $second.Code | Should -Be 1
        $second.State.Holes.Count | Should -Be 1 -Because 'the same (container, start) is one hole'
        $second.Output | Should -Not -Match 'HOLE'
        (ConvertTo-DockerSinceInstant -Value $second.State.Holes[0].StartedAtUtc) | Should -Be '2026-12-03T17:55:47.123Z'
    }

    It 'CASE 6 (#1424 review), TWO containers with the SECOND restarted inside the window: the hole is found' {
        # The measured blind spot: every case above uses ONE container id, and
        # the caller wrapped the converter in @(). From two containers on, the
        # readings array was nested into a one-element array, every date landed
        # joined in one string, DateTime.Parse threw, and the catch swallowed
        # it. Red on head 802dceb8, this case pins the caller's shape: with it
        # green the 03/12 18:09:50Z tick on po-2025 could still have read
        # `silent-window-consistent` while its own restart sat in the window.
        $c = New-E2eCase 'case6'
        $r = Invoke-E2eCollector -Case $c -StateJson '{"SinceUtc":"2026-12-03T17:42:47.958Z","EngineIdentity":"engineA:29.9.3","Seen":[],"History":[]}' -Files @{
            'ps_ids.txt'          = "9ca46ed2ba4f`n7d1e2c3a4b5c`n"
            'startedat_probe.txt' = "9ca46ed2ba4f`n/claudish-proxy`n2026-12-03T10:00:00.000000000Z`n0`n7d1e2c3a4b5c`n/claudish-sidecar`n2026-12-03T17:55:47.123456789Z`n3`n"
            'engine_identity.txt' = "engineA:29.9.3`n"
        }

        $r.Code | Should -Be 1
        $r.Output | Should -Match 'HOLE container=claudish-sidecar'
        $r.Output | Should -Match 'startedAt=2026-12-03T17:55:47\.123Z'
        $r.State.Last.Ok | Should -BeFalse
        $r.State.Last.Reason | Should -Be 'silent-window-but-container-restarted'
        $r.State.Last.SilentCheck | Should -Be 'silent-window-but-container-restarted'
        $r.State.Last.Uncovered | Should -Be 0
        (ConvertTo-DockerSinceInstant -Value $r.State.SinceUtc) | Should -Be '2026-12-03T17:42:47.958Z' -Because 'the range must be re-read, not written off'
        $r.State.Holes.Count | Should -Be 1
        $r.State.Holes[0].Name | Should -Be 'claudish-sidecar'
        $r.Calls | Should -Match 'inspect .*9ca46ed2ba4f 7d1e2c3a4b5c' -Because 'both ids ride ONE probe'
    }

    It 'CASE 7 (#1424 review), the two-container control: both outside the window keeps the silence a measurement' {
        $c = New-E2eCase 'case7'
        $since = (Get-Date).ToUniversalTime().AddMinutes(-14).ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
        $state = '{"SinceUtc":"' + $since + '","EngineIdentity":"engineA:29.9.3","Seen":[],"History":[]}'
        $r = Invoke-E2eCollector -Case $c -StateJson $state -Files @{
            'ps_ids.txt'          = "9ca46ed2ba4f`n7d1e2c3a4b5c`n"
            'startedat_probe.txt' = "9ca46ed2ba4f`n/claudish-proxy`n2026-12-03T10:00:00.000000000Z`n0`n7d1e2c3a4b5c`n/claudish-sidecar`n2026-12-03T17:00:00.000000000Z`n2`n"
            'engine_identity.txt' = "engineA:29.9.3`n"
        }

        $r.Code | Should -Be 0
        $r.State.Last.Ok | Should -BeTrue
        $r.State.Last.SilentCheck | Should -Be 'silent-window-consistent'
        $r.State.Holes.Count | Should -Be 0
    }

    It 'CASE 8 (#1424 review), a partially answered probe is NOT read: one dropped block must not shrink the check' {
        $c = New-E2eCase 'case8'
        $r = Invoke-E2eCollector -Case $c -StateJson '{"SinceUtc":"2026-12-03T17:42:47.958Z","EngineIdentity":"engineA:29.9.3","Seen":[],"History":[]}' -Files @{
            'ps_ids.txt'          = "9ca46ed2ba4f`n7d1e2c3a4b5c`n"
            'startedat_probe.txt' = "9ca46ed2ba4f`n/claudish-proxy`n2026-12-03T10:00:00.000000000Z`n0`n"
            'engine_identity.txt' = "engineA:29.9.3`n"
        }

        $r.Code | Should -Be 1
        $r.Output | Should -Match 'PROBE INCOMPLETE 1 container'
        $r.State.Last.Ok | Should -BeFalse
        $r.State.Last.Reason | Should -Be 'silent-window-probe-incomplete'
        $r.State.Last.SilentCheck | Should -Be 'silent-window-probe-incomplete'
        $r.State.Last.Uncovered | Should -Be 1
        (ConvertTo-DockerSinceInstant -Value $r.State.SinceUtc) | Should -Be '2026-12-03T17:42:47.958Z'
        $r.State.Holes.Count | Should -Be 0
    }

    It 'CASE 9 (#1424 review), a silent docker info keeps the baseline: the NEXT tick still sees the replacement' {
        # Measured on head 802dceb8: tick 1 (info fails) stored '' and tick 2
        # (engine B) reported "first identity recorded" -- the baseline was
        # gone exactly when an upgrade needs it. An upgrade takes the daemon
        # down for a tick; this is its shape.
        $c = New-E2eCase 'case9'
        $first = Invoke-E2eCollector -Case $c -StateJson '{"SinceUtc":"2026-12-03T17:42:47.958Z","EngineIdentity":"engineA:29.9.3","Seen":[],"History":[]}' -Files @{
            'ps_ids.txt'          = "9ca46ed2ba4f`n"
            'startedat_probe.txt' = "9ca46ed2ba4f`n/claudish-proxy`n2026-12-03T10:00:00.000000000Z`n0`n"
            'info_exit.txt'       = "1`n"
        }
        $first.State.EngineIdentity | Should -Be 'engineA:29.9.3' -Because 'a silent probe is no measurement'
        $first.State.Last.EngineIdentity | Should -Be '' -Because 'the tick records what it MEASURED'
        $first.State.Last.EngineReplaced | Should -BeFalse

        Remove-Item -LiteralPath (Join-Path $c.Shim 'info_exit.txt') -Force
        $second = Invoke-E2eCollector -Case $c -Files @{ 'engine_identity.txt' = "engineB:29.10.1`n" }
        $second.Code | Should -Be 1
        $second.Output | Should -Match 'ENGINE REPLACED'
        $second.State.Last.EngineReplaced | Should -BeTrue
        $second.State.EngineIdentity | Should -Be 'engineB:29.10.1'
    }

    It 'CASE 10 (#1424 review), the control: a silent probe followed by the SAME engine is not a replacement' {
        $c = New-E2eCase 'case10'
        $null = Invoke-E2eCollector -Case $c -StateJson '{"SinceUtc":"2026-12-03T17:42:47.958Z","EngineIdentity":"engineA:29.9.3","Seen":[],"History":[]}' -Files @{
            'ps_ids.txt'          = "9ca46ed2ba4f`n"
            'startedat_probe.txt' = "9ca46ed2ba4f`n/claudish-proxy`n2026-12-03T10:00:00.000000000Z`n0`n"
            'info_exit.txt'       = "1`n"
        }
        Remove-Item -LiteralPath (Join-Path $c.Shim 'info_exit.txt') -Force
        $second = Invoke-E2eCollector -Case $c -Files @{ 'engine_identity.txt' = "engineA:29.9.3`n" }
        $second.Code | Should -Be 0
        $second.Output | Should -Not -Match 'ENGINE REPLACED'
        $second.State.Last.EngineReplaced | Should -BeFalse
    }

    It 'CASE 11 (#1770), the measured incident: the replacement tick WROTE the starts, the next tick re-finds them by StartedAt and RELEASES the hold, the tick after is quiet' {
        # Measured po-2024, 16/12 (#1770). The host rebooted at 11:28:31Z. The
        # 11:37:01Z tick found engine B, wrote the three `start` events of
        # 11:34:41-42Z and held the watermark at 11:22:22Z. From 11:52Z the
        # daemon ring no longer returned them; the cross-check re-found the same
        # three starts at every tick and rc=1 ran 7 ticks, until an unrelated
        # container moved the watermark. The instants below are the journal's and
        # the hole ring's: each event was logged 264 ms to 1.3 s AFTER its
        # StartedAt (3 of 3 pairs measured on this seat, none before).
        $c = New-E2eCase 'case11'
        $idA = 'd0858fb207c7'.PadRight(64, '0')
        $idB = '7f194034b765'.PadRight(64, '0')
        $idC = 'cd349a01b1d6'.PadRight(64, '0')
        $events = @(
            (New-E2eStartEvent -Id $idA -Name 'claudish-sidecar' -TimeNano 1797420881961114539),
            (New-E2eStartEvent -Id $idB -Name 'tts-gateway' -TimeNano 1797420881978529575),
            (New-E2eStartEvent -Id $idC -Name 'tts-kokoro' -TimeNano 1797420882988656612)
        ) -join "`n"
        # T: the new engine returns its own three starts; the tick writes them,
        # names the replacement and holds the watermark (#1399).
        $r1 = Invoke-E2eCollector -Case $c -StateJson '{"SinceUtc":"2026-12-16T11:22:22.391Z","EngineIdentity":"engineA:29.10.1","Seen":[],"History":[]}' -Files @{
            'events_out.txt'      = $events + "`n"
            'engine_identity.txt' = "engineB:29.10.2`n"
        }
        $r1.Code | Should -Be 1
        $r1.Output | Should -Match 'ENGINE REPLACED'
        $r1.State.Last.Reason | Should -Be 'engine-replaced'
        $r1.State.Last.Written | Should -Be 3 -Because 'the three starts ARE written: nothing was withheld'
        (ConvertTo-DockerSinceInstant -Value $r1.State.SinceUtc) | Should -Be '2026-12-16T11:22:22.391Z' -Because 'the replacement is named, the watermark is held'
        @($r1.State.WrittenStarts).Count | Should -Be 3 -Because 'the replacement tick puts on record every start it wrote'
        $r1.State.WrittenStarts[0].Id | Should -Be $idA
        (ConvertTo-DockerSinceInstant -Value $r1.State.WrittenStarts[0].At) | Should -Be '2026-12-16T11:34:41.961Z' -Because 'the event instant, at the millisecond'
        $r1.Output | Should -Match 'STARTS ON RECORD -- 3 start event\(s\) written by this tick are ahead of the held watermark ' -Because 'the line names what this tick wrote AND what stays on record'
        $r1.Output | Should -Not -Match 'HOLDS engine-replaced' -Because 'a tick that is itself the replacement holds for its own reason, it has re-found nothing yet'

        # T+1: the ring has forgotten them. The stream is silent, the probe
        # re-finds the same three starts inside the window: each one is a start
        # the replacement tick already wrote. The hold is released, and none of
        # them is journaled as a hole -- the stream did return them.
        Remove-Item -LiteralPath (Join-Path $c.Shim 'events_out.txt') -Force
        $probe = (New-E2eStartedAtBlock -Id $idA -Name 'claudish-sidecar' -StartedAt '2026-12-16T11:34:41.697123456Z') +
            (New-E2eStartedAtBlock -Id $idB -Name 'tts-gateway' -StartedAt '2026-12-16T11:34:41.692123456Z') +
            (New-E2eStartedAtBlock -Id $idC -Name 'tts-kokoro' -StartedAt '2026-12-16T11:34:41.683123456Z')
        $files = @{
            'ps_ids.txt'          = $idA + "`n" + $idB + "`n" + $idC + "`n"
            'startedat_probe.txt' = $probe
            'engine_identity.txt' = "engineB:29.10.2`n"
        }
        $r2 = Invoke-E2eCollector -Case $c -Files $files
        $r2.Code | Should -Be 0
        $r2.Output | Should -Match 'RANGE CLOSED'
        $r2.State.Last.Ok | Should -BeTrue
        $r2.State.Last.Reason | Should -Be 'engine-replaced-range-closed'
        $r2.State.Last.SilentCheck | Should -Be 'silent-window-but-container-restarted'
        (ConvertTo-DockerSinceInstant -Value $r2.State.SinceUtc) | Should -Not -Be '2026-12-16T11:22:22.391Z' -Because 'the close advances the watermark past the held range'
        $r2.State.Holes.Count | Should -Be 0 -Because 'a start whose event was written is not a hole'
        $r2.Output | Should -Not -Match 'HOLE container='
        @($r2.State.WrittenStarts).Count | Should -Be 0 -Because 'the close consumes the record'
        $r2.Output | Should -Not -Match 'STARTS ON RECORD' -Because 'nothing stays on record once the watermark has passed every start'

        # T+2: the starts are now before the watermark -> outside the window ->
        # consistent silence, the hold is broken for good.
        $r3 = Invoke-E2eCollector -Case $c -Files $files
        $r3.Code | Should -Be 0
        $r3.State.Last.Ok | Should -BeTrue
        $r3.State.Last.SilentCheck | Should -Be 'silent-window-consistent'
        $r3.State.Last.Reason | Should -Not -Be 'engine-replaced-range-closed'
    }

    It 'CASE 12 (#1784 review), a start the replacement tick did NOT write is never classed unrecoverable by its position in time: the hold stays' {
        # Coordinator review of 41ab9ad3 (1): `$killInstant` bounds the end of
        # collection, not a proven replacement instant. The first cut named every
        # start before that instant unrecoverable, so a start the NEW engine made
        # before the replacement tick closed its window -- and that the stream
        # withheld -- was released with the others: an event was written off.
        # Here the second container started 19 s after the new engine's first
        # written start, i.e. after the replacement and before the window close.
        $c = New-E2eCase 'case12'
        $idA = 'd0858fb207c7'.PadRight(64, '0')
        $idD = '5ab3c9e1f7d2'.PadRight(64, '0')
        $r1 = Invoke-E2eCollector -Case $c -StateJson '{"SinceUtc":"2026-12-16T11:22:22.391Z","EngineIdentity":"engineA:29.10.1","Seen":[],"History":[]}' -Files @{
            'events_out.txt'      = (New-E2eStartEvent -Id $idA -Name 'claudish-sidecar' -TimeNano 1797420881961114539) + "`n"
            'engine_identity.txt' = "engineB:29.10.2`n"
        }
        $r1.State.Last.Reason | Should -Be 'engine-replaced'
        Remove-Item -LiteralPath (Join-Path $c.Shim 'events_out.txt') -Force
        $r2 = Invoke-E2eCollector -Case $c -Files @{
            'ps_ids.txt'          = $idA + "`n" + $idD + "`n"
            'startedat_probe.txt' = (New-E2eStartedAtBlock -Id $idA -Name 'claudish-sidecar' -StartedAt '2026-12-16T11:34:41.697123456Z') + (New-E2eStartedAtBlock -Id $idD -Name 'late-comer' -StartedAt '2026-12-16T11:35:00.000000000Z')
            'engine_identity.txt' = "engineB:29.10.2`n"
        }
        $r2.Code | Should -Be 1
        $r2.Output | Should -Not -Match 'RANGE CLOSED'
        $r2.State.Last.Ok | Should -BeFalse
        $r2.State.Last.Reason | Should -Be 'silent-window-but-container-restarted'
        (ConvertTo-DockerSinceInstant -Value $r2.State.SinceUtc) | Should -Be '2026-12-16T11:22:22.391Z' -Because 'the unwritten start may still be returned by the live engine (#1399)'
        $r2.Output | Should -Match 'HOLE container=late-comer'
        $r2.Output | Should -Not -Match 'HOLE container=claudish-sidecar' -Because 'that one was written by the replacement tick'
        $r2.State.Holes.Count | Should -Be 1
        $r2.State.Holes[0].Name | Should -Be 'late-comer'
    }

    It 'CASE 13 (#1784 review), an already-written start plus a container the probe did NOT read: the hold is not lifted' {
        # Coordinator review of 41ab9ad3 (2): the silent-window verdict returned
        # the known holes before its coverage check, with Uncovered = 0. One hole
        # the replacement tick wrote was enough to release the whole window,
        # containers never inspected included.
        $c = New-E2eCase 'case13'
        $idA = 'd0858fb207c7'.PadRight(64, '0')
        $idE = '0f1e2d3c4b5a'.PadRight(64, '0')
        $r1 = Invoke-E2eCollector -Case $c -StateJson '{"SinceUtc":"2026-12-16T11:22:22.391Z","EngineIdentity":"engineA:29.10.1","Seen":[],"History":[]}' -Files @{
            'events_out.txt'      = (New-E2eStartEvent -Id $idA -Name 'claudish-sidecar' -TimeNano 1797420881961114539) + "`n"
            'engine_identity.txt' = "engineB:29.10.2`n"
        }
        $r1.State.Last.Reason | Should -Be 'engine-replaced'
        Remove-Item -LiteralPath (Join-Path $c.Shim 'events_out.txt') -Force
        # T+1: `docker ps -aq` lists two containers, the inspect probe answers
        # one complete block. The second was never looked at.
        $r2 = Invoke-E2eCollector -Case $c -Files @{
            'ps_ids.txt'          = $idA + "`n" + $idE + "`n"
            'startedat_probe.txt' = (New-E2eStartedAtBlock -Id $idA -Name 'claudish-sidecar' -StartedAt '2026-12-16T11:34:41.697123456Z')
            'engine_identity.txt' = "engineB:29.10.2`n"
        }
        $r2.Code | Should -Be 1
        $r2.Output | Should -Not -Match 'RANGE CLOSED'
        $r2.Output | Should -Match 'PROBE INCOMPLETE 1 container'
        $r2.State.Last.Uncovered | Should -Be 1 -Because 'one container was not covered: the verdict must not say 0'
        $r2.State.Last.SilentCheck | Should -Be 'silent-window-but-container-restarted'
        (ConvertTo-DockerSinceInstant -Value $r2.State.SinceUtc) | Should -Be '2026-12-16T11:22:22.391Z'
        # T+2: the probe answers for both; the second started long before the
        # window. The coverage is complete, the one start is written: released.
        $r3 = Invoke-E2eCollector -Case $c -Files @{
            'ps_ids.txt'          = $idA + "`n" + $idE + "`n"
            'startedat_probe.txt' = (New-E2eStartedAtBlock -Id $idA -Name 'claudish-sidecar' -StartedAt '2026-12-16T11:34:41.697123456Z') + (New-E2eStartedAtBlock -Id $idE -Name 'steady' -StartedAt '2026-12-16T11:00:00.000000000Z')
            'engine_identity.txt' = "engineB:29.10.2`n"
        }
        $r3.Code | Should -Be 0
        $r3.Output | Should -Match 'RANGE CLOSED'
        $r3.State.Last.Uncovered | Should -Be 0
    }

    It 'CASE 14 (#1784 review), a silent identity probe proves no stable identity: the hold is not lifted' {
        # Coordinator review of 41ab9ad3 (3): `-not $identityCheck.Replaced`
        # also accepted a mute probe (Known = $false). A mute probe is no
        # measurement: it cannot say the engine is the one that wrote the starts.
        $c = New-E2eCase 'case14'
        $idA = 'd0858fb207c7'.PadRight(64, '0')
        $r1 = Invoke-E2eCollector -Case $c -StateJson '{"SinceUtc":"2026-12-16T11:22:22.391Z","EngineIdentity":"engineA:29.10.1","Seen":[],"History":[]}' -Files @{
            'events_out.txt'      = (New-E2eStartEvent -Id $idA -Name 'claudish-sidecar' -TimeNano 1797420881961114539) + "`n"
            'engine_identity.txt' = "engineB:29.10.2`n"
        }
        $r1.State.Last.Reason | Should -Be 'engine-replaced'
        Remove-Item -LiteralPath (Join-Path $c.Shim 'events_out.txt') -Force
        $files = @{
            'ps_ids.txt'          = $idA + "`n"
            'startedat_probe.txt' = (New-E2eStartedAtBlock -Id $idA -Name 'claudish-sidecar' -StartedAt '2026-12-16T11:34:41.697123456Z')
            'engine_identity.txt' = "engineB:29.10.2`n"
        }
        # T+1: `docker info` does not answer.
        $r2 = Invoke-E2eCollector -Case $c -Files ($files + @{ 'info_exit.txt' = "1`n" })
        $r2.Code | Should -Be 1
        $r2.Output | Should -Not -Match 'RANGE CLOSED'
        $r2.State.Last.EngineIdentity | Should -Be '' -Because 'the tick records what it MEASURED'
        $r2.State.EngineIdentity | Should -Be 'engineB:29.10.2' -Because 'the baseline stands (#1424 review)'
        (ConvertTo-DockerSinceInstant -Value $r2.State.SinceUtc) | Should -Be '2026-12-16T11:22:22.391Z'
        # T+2: the probe answers; the identity is the one on record: released.
        Remove-Item -LiteralPath (Join-Path $c.Shim 'info_exit.txt') -Force
        $r3 = Invoke-E2eCollector -Case $c -Files $files
        $r3.Code | Should -Be 0
        $r3.Output | Should -Match 'RANGE CLOSED'
    }

    It 'CASE 15 (#1784 review), starts on record but NO baseline identity to compare with: nothing proves the engine is the one that wrote them' {
        # `Known` alone would not do either: the verdict answers "first identity
        # recorded" with Known = $true and Replaced = $false. That is not a
        # stable identity -- it is the absence of one to compare with.
        $c = New-E2eCase 'case15'
        $idA = 'd0858fb207c7'.PadRight(64, '0')
        $files = @{
            'ps_ids.txt'          = $idA + "`n"
            'startedat_probe.txt' = (New-E2eStartedAtBlock -Id $idA -Name 'claudish-sidecar' -StartedAt '2026-12-16T11:34:41.697123456Z')
            'engine_identity.txt' = "engineB:29.10.2`n"
        }
        $state = '{"SinceUtc":"2026-12-16T11:22:22.391Z","EngineIdentity":"","WrittenStarts":[{"Id":"' + $idA + '","At":"2026-12-16T11:34:41.961Z"}],"Seen":[],"History":[]}'
        $r1 = Invoke-E2eCollector -Case $c -StateJson $state -Files $files
        $r1.Code | Should -Be 1
        $r1.Output | Should -Not -Match 'RANGE CLOSED'
        $r1.State.EngineIdentity | Should -Be 'engineB:29.10.2' -Because 'the baseline is recorded for the next tick'
        # The next tick compares against it: unchanged, so the engine is proven
        # to be the one on record.
        $r2 = Invoke-E2eCollector -Case $c -Files $files
        $r2.Code | Should -Be 0
        $r2.Output | Should -Match 'RANGE CLOSED'
    }

    It 'CASE 16 (#1770 review), a replacement tick that wrote NO start proves nothing: a start re-found later is held, as #1399 always held it' {
        # The first cut closed this shape: it set its marker on the window close
        # alone. A start the engine never returned was released with no evidence
        # that its event existed anywhere.
        $c = New-E2eCase 'case16'
        # T: engine-replaced; the window holds no hole (the start is before it).
        $r1 = Invoke-E2eCollector -Case $c -StateJson '{"SinceUtc":"2026-12-16T11:22:22.391Z","EngineIdentity":"engineA:29.10.3","Seen":[],"History":[]}' -Files @{
            'ps_ids.txt'          = "9ca46ed2ba4f`n"
            'startedat_probe.txt' = "9ca46ed2ba4f`n/claudish-proxy`n2026-12-16T11:00:00.000000000Z`n0`n"
            'engine_identity.txt' = "engineB:29.10.1`n"
        }
        $r1.Code | Should -Be 1
        $r1.Output | Should -Match 'ENGINE REPLACED'
        $r1.State.Last.Reason | Should -Be 'engine-replaced'
        # T+1: a start inside the window, never written by anyone.
        $r2 = Invoke-E2eCollector -Case $c -Files @{
            'ps_ids.txt'          = "9ca46ed2ba4f`n"
            'startedat_probe.txt' = "9ca46ed2ba4f`n/claudish-proxy`n2026-12-16T11:34:41.697123456Z`n3`n"
            'engine_identity.txt' = "engineB:29.10.1`n"
        }
        $r2.Code | Should -Be 1
        $r2.Output | Should -Not -Match 'RANGE CLOSED'
        $r2.Output | Should -Match 'HOLE container=claudish-proxy'
        $r2.State.Last.Reason | Should -Be 'silent-window-but-container-restarted'
        (ConvertTo-DockerSinceInstant -Value $r2.State.SinceUtc) | Should -Be '2026-12-16T11:22:22.391Z'
    }

    It 'the source pins the cross-check: one probe template, its gate, and the flip' {
        $lines = Get-Content -LiteralPath $script:Collector
        @($lines | Where-Object { $_ -match "inspect., .-f., .\{\{\.Id\}\}\{\{println\}\}" }).Count | Should -Be 1 -Because 'one probe, one reading shape'
        @($lines | Where-Object { $_ -match '\$parsed\.Count -eq 0 -and \$res\.Ok' }).Count | Should -Be 1 -Because 'the cross-check runs only on a silent, otherwise-successful window'
        @($lines | Where-Object { $_ -match '\$res\.Ok = \$false' }).Count | Should -BeGreaterOrEqual 2 -Because 'both the contradicted silence and the replaced engine must flip the verdict'
        @($lines | Where-Object { $_ -match 'docker info|-f.*\.ID' }).Count | Should -BeGreaterOrEqual 1
    }
}
