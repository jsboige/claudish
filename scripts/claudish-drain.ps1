# Claudish — drain-then-restart (shared)
#
# A bare `docker restart` kills every in-flight SSE stream mid-body. Each client
# then reports:
#
#     API Error: Connection lost mid-response. The response above may be incomplete.
#
# and that agent turn is lost. The proxy never breaks a stream itself (there is
# no controller.error() in the codebase; every terminating path emits
# message_stop), so a client-visible mid-response drop means the process went
# away under it. Restarts are the main way that happens.
#
# Measured on the hub, 2026-08-23, 906 samples over 30 min: min 1, p50 5, p90 7,
# max 10, mean 5.1 — a loaded half-hour that never reached 0. A ~2-day
# population probe (2026-08-25, 92 364 samples) corrects that window: min 0,
# 4.62% of samples at zero, P(activeStreams hits 0 within 300s) = 57.5%
# (73.4% within 600s). The floor IS zero; lulls are just brief (mean 5.9s),
# so the drain must fire on the FIRST zero sample, without confirmation.
#
# Since PR #37 the proxy reports the count:
#     GET /health -> {"status":"ok","activeStreams":8,"uptimeSec":1132}
# which lets a restart pick its moment instead of guessing.
#
# TWO WAYS TO USE IT
#
# 1. Standalone — replace `docker restart claudish-proxy` in a scheduled task:
#      powershell -ExecutionPolicy Bypass -File scripts\claudish-drain.ps1 -Reason "daily 04:00"
#
# 2. Dot-sourced — reuse the functions from another script:
#      . "$PSScriptRoot\claudish-drain.ps1"
#      Invoke-ClaudishDrainedRestart -Reason "confirmed hang"
#
# 3. Deploying — a RESTART reloads neither the image nor .env, so shipping a
#    rebuilt image needs -Recreate (`docker compose up -d`) instead. Both forms
#    carry it (#124 — the standalone path used to drop the switch and silently
#    drain into a plain restart):
#      powershell -ExecutionPolicy Bypass -File scripts\claudish-drain.ps1 -Reason "deploy vX.Y" -Recreate -EnvFile "<the real .env outside the compose dir>" [-ComposeDir "<the clone the container was created from>"]
#      . "$PSScriptRoot\claudish-drain.ps1"
#      Invoke-ClaudishDrainedRestart -Reason "deploy vX.Y" -Recreate -EnvFile "<the real .env outside the compose dir>" [-ComposeDir "<the clone the container was created from>"]
#    Same drain, different action. Plain `docker compose up -d` would deploy
#    the image just as well, but at the cost of every in-flight agent turn.
#    -EnvFile is REQUIRED alongside -Recreate: docker compose interpolates
#    every ${VAR:-} in docker-compose.yml from its env file, and the hub keeps
#    the real one OUTSIDE the compose dir — a bare recreate re-created the
#    container with every CLAUDISH_FAILOVER_* empty (incident 2026-09-07,
#    cascades silently gutted). The compose dir's own .env is NOT trusted
#    either: on the hub it holds only CLAUDISH_PROXY_KEY. The script refuses
#    the recreate without a passing -EnvFile, before spending a drain.
#
#    -ComposeDir names the directory `docker compose up -d` runs in (#1411).
#    Both forms carry it, and so does -Detach (the child re-binds its own
#    defaults). A seat can hold TWO clones — po-2026: D:\Dev\claudish for the
#    watchdog, C:\dev\claudish for the container — and recreating from the
#    wrong one does not replace the running container, it creates a SECOND
#    compose project (no local override, no that-project .env). The script
#    refuses a -ComposeDir that differs from the live container's
#    com.docker.compose.project.working_dir label, naming both paths, before
#    spending a drain.
#
#    Since #716 that guard compares SETS, not counts. A file carrying a
#    DIFFERENT cascade of the SAME cardinality used to pass silently — the
#    exact shape of an operator editing one cascade line, and the recreate
#    then shipped a cascade nobody intended. Rules:
#      - file armed set empty while container's is not -> REFUSED (unchanged);
#      - file REMOVES or REWRITES a name the container carries -> REFUSED
#        unless -AllowCascadeChange (the deliberate edit must be sayable);
#      - a pure ADDITION is allowed — widening a cascade is not a gutting.
#    The difference is logged by NAME only: CLAUDISH_FAILOVER_* values carry
#    model ids today, but the same files hold CLAUDISH_PROXY_KEY.
#
#    Since #1395 a third guard refuses a recreate whose IMAGE would change.
#    A recreate deploys whatever image compose resolves at that moment, and
#    the hub's image pin lived only in $env:COMPOSE_FILE (a
#    .tmp/deploy-<tag>.yml): a recreate launched from a shell without that
#    variable deployed `claudish-claudish-proxy:latest` (a 09/11 build) and
#    rolled the hub back three weeks of server fixes (03/12 14:21Z; same
#    signature 26/11). The guard asks compose itself, in the same shell and
#    the same compose dir as the recreate — so it measures the deploy intent,
#    pin included — and compares image IDS (a re-tag is not a change):
#      - the image compose would deploy is the image the container runs ->
#        allowed;
#      - it is a different image -> REFUSED unless -AllowImageChange;
#      - it cannot be measured (compose config failed, no service label, the
#        name is not present locally) -> REFUSED: an unmeasurable probe is
#        not a pass.
#    A service that declares only `build:` has NO `image` key in `compose
#    config --format json` (measured 04/12 on this repo's own compose file,
#    read without the override that carries the pin) -- reading that key
#    alone froze EVERY recreate of such a project on "names no image", with
#    nothing measured. Compose names it in `compose config --images`, so the
#    probe asks compose there, and pairs that listing with `config
#    --services`; the pairing is VALIDATED against the services that do
#    declare an image, because a positional pairing is a fact only while
#    both listings agree.
#    It refuses BEFORE anything is stopped, like the two cascade guards.
#
#    Since #1617 a fourth guard refuses a recreate that would lose the
#    proxy's [Failover] markers. A recreate destroys the old container's log,
#    and only what the failover-events collector has persisted survives it.
#    On the hub (09/12 11:44Z) the pre-gesture tick wrote `FAILOVER-TICK ok`
#    while the collector was 26 h behind: it had read ONE 30-min slice. Now:
#      - the tick writes `ok` ONLY on a measured watermark within one slice
#        of now; otherwise `behind`, naming the lag and the range at stake;
#      - more than one slice behind: the drain runs the collector itself to
#        catch up, bounded by a wall budget, a round count and one tick bound
#        per round (never hangs);
#      - still over -FailoverTickMaxLagMinutes (120): REFUSED unless
#        -AllowFailoverLag — the deliberate-loss escape, like the two above.
#    A plain restart never refuses on lag: `docker restart` keeps the log.
#    No collector STATE at all (arbitration 09/12): the tick does not run and
#    writes neither `ok` nor a refusal — one `FAILOVER-TICK absent` line naming
#    the path it read: `no collector on this seat` (a WAN sidecar's normal
#    state) or `collector task present, state missing` (the hub — NOT normal,
#    it reads at grep). An absent collector never refuses.
#
# Targets PowerShell 5.1: scheduled tasks run `powershell`, not `pwsh`.
#
# READING drain.log
# - Timestamps are LOCAL time on the hub host (UTC+2 in summer), with no Z
#   marker — Get-Date at line 43. A Z-less local time is not a UTC time:
#   shift +2 before comparing against UTC-probe data.
# - "restarting at N in flight" is a LOWER BOUND on the clients interrupted,
#   not the cost. $active is a single 2s-poll sample, already stale when the
#   `docker restart` command runs: any stream started in the gap, or any
#   connection refused during the outage, is uncounted. Demonstrated live by
#   the first graceful restart (2026-08-27 02:05Z): drain.log wrote
#   "restarting at 2 in flight" while the probe measured 3 streams interrupted
#   across the same 12s outage — N is a minimum, the true cost is higher.
#
# RUNNING IT UNDER A SCHEDULED TASK
# The task's ExecutionTimeLimit must cover the drain budget, and the two move
# together. Incident 2026-08-26: with ObserveSec=300 and a PT5M limit, the
# scheduler killed the script exactly at the observe boundary — the adaptive
# phase and the `docker restart` NEVER ran, and the 04:00 restart silently
# did not happen (LastTaskResult=0, uptime 32h35). Raised to PT15M. Only the
# budget and the limit together reach `docker restart`; changing either alone
# recreates the silent non-restart.
#
# WORST-CASE WALL TIME (#233 AC4)
# ObserveSec 300 + adaptive up to 300 + compose stop grace 120 + settle 20
# ≈ 12.5 min — beyond a typical agent tool-call cap (10 min). Agent callers
# MUST run this DETACHED via -Detach, never inline inside a capped tool call:
# a caller killed mid-compose leaves the old container stopped with no
# rename/start ever issued — the 2026-09-23 09:35Z gap (16 min) is exactly
# that shape (#233).
# ⚠ #1679 C1 — a RECREATE adds the #1617 lag PRE-PASS before the wait: its
# budget (240 s) plus the one round that overshoots it (120 s) = 360 s, so a
# recreate's worst case is ≈ 18.5 min, NOT ≈ 12.5. A plain restart runs no
# pre-pass (the PT15M invariant is intact). An agent sizing its OUTCOME poll
# from the 12.5 min figure is 6 min short on a recreate.
# Full invocation:
#
#   powershell -ExecutionPolicy Bypass -File scripts\claudish-drain.ps1 `
#       -Detach -Reason <why> [-Recreate -EnvFile <path> [-ComposeDir <dir>]] `
#           [-AllowCascadeChange] [-AllowImageChange] [-AllowFailoverLag] `
#           [-RequireZero] [-ClaudishHome <dir>]
#
# -AllowCascadeChange (#716), -AllowImageChange (#1395) and
# -AllowFailoverLag (#1617) are the three deliberate escapes: a recreate
# that changes the armed cascade, the image compose would deploy, or that
# loses [Failover] markers the collector has not persisted, is REFUSED
# unless the operator says so. They are separate switches on purpose — they
# accept different losses.
#
# -RequireZero (#1466) is "only on a zero". An ACK that accepts the gesture
# ONLY on a true zero (nothing streaming AND nothing awaiting its first
# byte) is written as this switch. The WHOLE wait budget (-MaxWaitSec) is
# spent waiting for one — there is no quietest-moment phase — and a run
# that sees none by then performs NO gesture: no restart, no recreate, no
# admission freeze, no docker verb (the read-only door probe aside). It writes
#   OUTCOME aborted (<reason>: no zero within <N>s, quietest was <K> stream(s) - nothing restarted) (wall <W>s)
# and the standalone form exits 2. A lost /health signal is the same
# abort: a zero nobody observed is not a zero.
# #1541 - the zero is asked for TWICE. The sample read at the action
# instant is a gate of its own: under -RequireZero a true zero at the
# decision followed by ANY stream or awaiting client at the action is the
# same abort, written before the admission freeze is taken:
#   OUTCOME aborted (<reason>: zero at decision, <K> stream(s) at action [+ <P> client(s) awaiting their first byte] - nothing restarted) (wall <W>s)
# A SILENT action sample (no door answers at that instant) is the same
# abort: the wait's own rule, a dead door is not a zero.
# #1709 - and a THIRD time, right before the verb. Between the action sample
# and the verb the drain arms the freeze, runs the #368 tick and asks the
# #1617 lag refusal, and on a seat without the admission freeze nothing
# there stops an admission (measured 13/12: a client admitted 1.4 s after a
# zero at the action sample, the verb 4 s after that). The
# pre-verb sample is the same gate, read after the lag refusal and right
# before the verb; a freeze taken is released by the wrapper on the abort,
# as it is for the #1617 refusal:
#   OUTCOME aborted (<reason>: zero at decision and at action, <K> stream(s) right before the verb [+ <P> client(s) awaiting their first byte] - nothing restarted) (wall <W>s)
#   OUTCOME aborted (<reason>: zero at decision and at action, no /health signal right before the verb - nothing restarted) (wall <W>s)
# Under the switch "no client interrupted" is written only once that third
# sample is a zero too. What stays open is the milliseconds between the
# sample and the verb. The default drain pays no pre-verb read.
# <W> is the WALL-CLOCK wait and <N> the nominal poll count the line has
# always carried (#1310): a slow door makes the two differ, and a reader
# of the OUTCOME line alone must see the real one.
# Without the switch the drain always lands, exactly as before — the
# nightly restart must keep landing on a busy night. Forwarded to the
# -Detach child.
#
# -Detach relaunches this script as a hidden child (always powershell.exe,
# the interpreter the scheduled tasks run) with every argument quoted,
# captures the child's stdout+stderr to drain-detach-*.log under the Claudish
# home, and returns on the child's own `START pid <pid>` line in drain.log:
#   exit 0 = child alive (poll for the first OUTCOME line AFTER that START —
#            OUTCOME lines carry no pid and older ones belong to past runs),
#   exit 3 = no drain is running — the child died (rc + stdout/stderr tails
#            printed) or the launch itself failed (start-failed); relaunching
#            is safe,
#   exit 4 = no START line within -DetachStartupTimeoutSec while the child
#            may STILL be running — do NOT relaunch, inspect the stderr
#            capture named in the output.
# Those are the LAUNCHER's codes. The child itself exits 0 (the gesture
# happened), 1 (it failed, was refused, deferred or was a no-op) or, with
# -RequireZero only, 2 (no zero was observed, nothing was done — #1466; the
# zero was gone at the action sample — #1541; or right before the verb —
# #1709).
# Known limit, loud by design: a -Reason VALUE that starts like a parameter
# name ("-Recreate …") makes the child die at parameter binding — exit 3 with
# the binding error in the stderr capture, never a silent no-op.
# ⚠ Sandboxes: -ClaudishHome alone is NOT enough — without -LogPath, the
# drain log resolves to $USERPROFILE\.claudish\drain.log, i.e. PRODUCTION.
# Pass both, always (same trap class as the dot-source note at the -Detach
# parameter).
# Every child exit writes a terminal `OUTCOME` line, and a later run that
# finds a RECREATE with no OUTCOME after it logs `PREVIOUS RUN INTERRUPTED`.

param(
    [string]$ContainerName = "claudish-proxy",
    [string]$ProxyUrl = "http://localhost:3000",
    [int]$MaxWaitSec = 600,
    [string]$Reason = "manual",
    [string]$LogPath = "$env:USERPROFILE\.claudish\drain.log",
    # Where base-url.txt is looked up. Same default as $LogPath's directory, so
    # an existing dot-source or scheduled invocation needs no change.
    [string]$ClaudishHome = "$env:USERPROFILE\.claudish",
    # Interpolation env file for `docker compose` under -Recreate. See the
    # header: refusing beats silently recreating with empty ${VAR:-} values.
    [string]$EnvFile = "",
    # #1411 — the directory `docker compose up -d` runs in. Standalone/-Detach
    # callers need it script-level: the child relaunched by -Detach forwards
    # arguments explicitly, so a value that only lives in the caller's scope
    # never reaches the recreate. The default is this clone (parent of
    # scripts/); a seat with TWO clones whose container was created from the
    # other one must pass it — the -Recreate guard refuses the mismatch and
    # names both paths.
    [string]$ComposeDir = (Split-Path -Parent $PSScriptRoot),
    # Standalone form of the function's deploy switch (#124): forwarded to
    # Invoke-ClaudishDrainedRestart below so `-File -Recreate` recreates
    # instead of silently draining into a plain `docker restart`.
    [switch]$Recreate,
    # #233 AC2: auto-remove leftover Created-state compose twins before a
    # recreate. Off by default — the default path REFUSES and names the exact
    # removal command, because deleting containers is the operator's call.
    [switch]$RemoveCreatedTwins,
    # #716 — the #141 guard compares SETS of armed cascades. Refuse when the
    # file removes or rewrites a name the live container carries; this switch
    # says the edit is deliberate — the sanctioned path is an explicit switch,
    # never a cardinality that happens to match.
    [switch]$AllowCascadeChange,
    # #1395 — the image guard. Refuse a recreate whose compose-resolved image
    # is not the image the container runs (the hub's pin lives in
    # $env:COMPOSE_FILE, and a recreate launched without it deployed a
    # three-week-old build on 03/12). This switch says the image change is
    # deliberate — the sanctioned path is an explicit switch.
    [switch]$AllowImageChange,
    # #1617 — the failover-lag guard. A recreate destroys the old container's
    # log; when the failover-events collector is still more than
    # -FailoverTickMaxLagMinutes behind after the drain's own bounded
    # catch-up, that recreate is REFUSED — the markers of the unread range
    # would be lost for good. This switch says the loss is deliberate.
    # Forwarded to the -Detach child, like the two escapes above.
    [switch]$AllowFailoverLag,
    # #1466 — "only on a zero": the gesture happens ONLY on a true zero that
    # the drain observed. The whole wait budget (-MaxWaitSec) goes to that
    # wait; no zero by its end means no restart, no recreate and no
    # admission freeze — one `OUTCOME aborted` line, and the standalone
    # form exits 2. Forwarded to the -Detach child. Without the switch
    # nothing changes: the drain always lands.
    [switch]$RequireZero,
    # #312 — detached launch for agent callers: re-launch this script as a
    # hidden child with EVERY argument quoted, stdout+stderr captured to
    # per-run files under $ClaudishHome, and return on the child's proof of
    # life (its `START pid` line: exit 0), death or launch failure (exit 3 —
    # no drain is running, relaunch is safe), or silence past the startup
    # window (exit 4 — the child may still be running; do NOT relaunch, a
    # second drain would race the first). Replaces the hand-rolled
    # `Start-Process` whose unquoted -ArgumentList join killed a detached
    # launch silently on 02/10 (measured on one machine; two others
    # suspected the same shape, unconfirmed — #312).
    # NOTE: dot-sourcing this file (the watchdog does) injects $Detach and
    # $DetachStartupTimeoutSec into the caller's scope — keep the caller's
    # own variables off those names (a $detach assignment IS the switch and
    # throws on conversion; review #338 B1).
    [switch]$Detach,
    # How long -Detach waits for the child's `START pid` line before
    # reporting a mute child. The child writes that line BEFORE any network
    # or container call, so a healthy child reports in ~1-2 s even when the
    # proxy is busy — a busy proxy delays every other drain.log line until
    # the first zero sample, up to the whole observe window (review #338 B2).
    [int]$DetachStartupTimeoutSec = 45
)

Import-Module (Join-Path $PSScriptRoot 'lib\claudish-engine.psm1') -Force

# #304/#716 — ONE vocabulary, ONE literal. Only the four cascade-carrying
# names count as an armed state; knobs (ARM_AFTER, SESSION_DWELL_MS, ...) and
# decorators (_LABEL/_RESET/_ACTIVE) are runtime policy, not a cascade.
# Keep in sync with Get-ArmedCascadeCount in install-sidecar.ps1 — the Pester
# suite pins both copies against this exact role-only alternation.
$script:ArmedCascadePattern = '^CLAUDISH_FAILOVER_(OPUS|SONNET|HAIKU|FABLE)=.+'

function Get-ArmedCascadeMap {
    <#
        #716 — parse armed cascades into name -> value pairs.
        The guard used to compare CARDINALITIES (file=1 container=1), so a
        file carrying a DIFFERENT cascade of the same count passed and the
        recreate shipped it. Sets are what "the same armed state" means.

        Values are returned so the caller can compare them; they must never
        reach the log — CLAUDISH_FAILOVER_* holds model ids today, but the
        same files hold CLAUDISH_PROXY_KEY.

        A leading BOM is stripped: Windows editors (and a #762-shaped write)
        can leave U+FEFF on line 1, which .NET's Trim() does not remove and
        which would make the FIRST cascade line invisible to the count —
        exactly the fail-open #141 exists to prevent.
    #>
    param(
        [string[]]$Lines,
        [string]$Pattern = $script:ArmedCascadePattern
    )
    $map = [ordered]@{}
    foreach ($line in @($Lines)) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        $text = $line.Trim().TrimStart([char]0xFEFF)
        if ($text -notmatch $Pattern) { continue }
        $parts = $text -split '=', 2
        $map[$parts[0]] = $parts[1].Trim()
    }
    return $map
}

function Compare-ArmedCascadeSets {
    <#
        #716 — what the file would do to the container's armed state.
          Removed : names the container carries and the file does not
          Changed : names both carry with DIFFERENT values
          Added   : names only the file carries
        Names only. Pure — no docker, no log; callers decide and report.
    #>
    param(
        [System.Collections.IDictionary]$ContainerMap,
        [System.Collections.IDictionary]$FileMap
    )
    $containerNames = @($ContainerMap.Keys)
    $fileNames = @($FileMap.Keys)
    $removed = @($containerNames | Where-Object { $fileNames -notcontains $_ })
    $changed = @($containerNames | Where-Object {
        $fileNames -contains $_ -and "$($FileMap[$_])" -ne "$($ContainerMap[$_])"
    })
    $added = @($fileNames | Where-Object { $containerNames -notcontains $_ })
    return [pscustomobject]@{ Removed = $removed; Changed = $changed; Added = $added }
}

function Get-DrainComposeImageListing {
    <#
        #1395 CR (ai-01, 04/12) — the name compose would use for a service
        that declares only `build:`.

        `compose config --format json` omits the `image` key for such a
        service — measured on this repo's own compose file read WITHOUT the
        override that carries the pin (`docker compose -f docker-compose.yml
        config --format json` -> services.claudish-proxy has no 'image';
        `config --images` -> claudish-claudish-proxy, the very image the
        03/12 incident deployed). Reading only the JSON key froze EVERY
        recreate of such a project on "names no image", having measured
        nothing. Compose itself prints the name it would use, so ask compose.

        The listing is asked PER SERVICE: `compose config --images
        <service>`. It is NOT positional — the earlier form paired the index
        of a service in `config --services` with the image at the SAME index
        in `config --images`, and compose does not order those two lists the
        same way twice: measured by ai-01 on 05/12, 12 runs of ONE project
        returned 8 in one order and 4 in the other. Half the time the probe
        named the OTHER service's image, and the guard then passed while
        measuring the wrong thing. Asking compose for the one service
        removes the pairing entirely: `config --images <service>` prints that
        service's image (exit 0) or refuses a service it does not know
        (exit 1, "no such service").

        The project read and compose's own answer must still describe the
        SAME project: every service that DOES declare an image in the JSON
        must carry the SAME name in compose's own per-service answer. A
        disagreement means the two reads do not describe one project — refuse
        rather than guess. An unmeasurable probe is a refusal.

        Returns: Ok, Name (the image for the service; '' when compose names
        none for it), Refusal.
    #>
    param(
        [string]$ComposeDir = ".",
        [string[]]$EnvArgs = @(),
        [string]$Service = "",
        $ServiceNames = $null
    )
    $out = [pscustomobject]@{ Ok = $false; Name = ''; Refusal = $null }
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        if ([string]::IsNullOrWhiteSpace($Service)) {
            $out.Refusal = "docker compose was asked for the image of NO service in '$ComposeDir' — the image compose would deploy is unknown"
            return $out
        }
        # Capture first, read the exit code, THEN filter: piping docker into
        # a cmdlet loses the shape this probe depends on (the #1395 lesson
        # from the 5.1 `Select-Object -First` incident).
        $imgRaw = @()
        $imgCode = 0
        Push-Location $ComposeDir
        try {
            $imgRaw = @(docker compose @EnvArgs config --images $Service 2>$null)
            $imgCode = $LASTEXITCODE
        } finally { Pop-Location }
        if ($imgCode -ne 0) {
            $out.Refusal = "docker compose could not list the project's image for service '$Service' in '$ComposeDir' (exit $imgCode) — the image compose would deploy is unknown"
            return $out
        }
        # Validation: every service that DOES declare an image in the JSON
        # must carry the same name in compose's own per-service answer. A
        # disagreement means the two reads do not describe the same project.
        # $ServiceNames is the ARRAY of service properties the caller read
        # (`$cfg.services.PSObject.Properties`). It is iterated as what it
        # is: `.PSObject.Properties` on an ARRAY is the array's own members
        # (Length, Count...), never the services — measured 04/12, the loop
        # below then validated nothing and let a disagreeing listing through.
        if ($null -ne $ServiceNames) {
            foreach ($prop in @($ServiceNames)) {
                $declared = ''
                if ($null -ne $prop.Value.image) { $declared = [string]$prop.Value.image }
                if ([string]::IsNullOrWhiteSpace($declared)) { continue }
                $ownRaw = @()
                $ownCode = 0
                Push-Location $ComposeDir
                try {
                    $ownRaw = @(docker compose @EnvArgs config --images $prop.Name 2>$null)
                    $ownCode = $LASTEXITCODE
                } finally { Pop-Location }
                $ownName = ''
                if ($ownCode -eq 0) {
                    $ownFirst = @($ownRaw | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }) | Select-Object -First 1
                    if ($null -ne $ownFirst) { $ownName = ([string]$ownFirst).Trim() }
                }
                if ($ownCode -ne 0 -or $ownName -ne $declared.Trim()) {
                    $out.Refusal = "compose's own image listing does not agree with the project read from '$ComposeDir' (service '$($prop.Name)' declares '$declared') — the image compose would deploy is unknown"
                    return $out
                }
            }
        }
        $imgList = @($imgRaw | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
        if ($imgList.Count -eq 0) {
            # compose names the service but lists NO image for it: the caller's
            # "names no image" refusal owns that verdict.
            $out.Ok = $true
            $out.Name = ''
            return $out
        }
        $out.Ok = $true
        $out.Name = ([string]$imgList[0]).Trim()
        return $out
    } finally { $ErrorActionPreference = $prevEap }
}

function Get-DrainDeployImageProbe {
    <#
        #1395 — MEASURE, read-only, the image compose WOULD deploy for a
        container, and the image that RUNS. Two ids, never two names: a
        re-tagged image is not a change, and two names can point at one id.

        The probe runs in the same shell, the same compose dir and the same
        environment as the recreate it guards — including $env:COMPOSE_FILE,
        which is where the hub's image pin lived, and which was NOT set in the
        shell that ran the 03/12 recreate: compose fell back to
        `claudish-claudish-proxy:latest` (a 09/11 build) and rolled the hub
        back three weeks of server fixes. The probe therefore measures the
        deploy INTENT, not a reconstruction of it — what compose says here is
        what compose will do in the same invocation.

        Never logs a value it read, and never touches the container.

        Returns: Ok (true = the running image IS the one compose would
        deploy), Refusal (null when Ok), Service, RunningId, CandidateName,
        CandidateId, CandidateIsBuild (the service declares only `build:`).
    #>
    param(
        [string]$Container = "claudish-proxy",
        [string]$EnvFile = "",
        [string]$ComposeDir = ".",
        [string]$Service = ""
    )
    $out = [pscustomobject]@{
        Ok = $false
        Refusal = $null
        Service = $Service
        RunningId = $null
        CandidateName = $null
        CandidateId = $null
        CandidateIsBuild = $false
    }
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        # 1. the image that RUNS. Capture first, read $LASTEXITCODE, THEN take
        #    the first line: piping straight into Select-Object -First kills
        #    docker under 5.1 and $LASTEXITCODE reads -1 (hub, 2026-09-25).
        $runningIdLines = @(docker inspect --format '{{.Image}}' $Container 2>$null)
        $runningIdCode = $LASTEXITCODE
        $runningId = [string]($runningIdLines | Select-Object -First 1)
        if ($runningIdCode -ne 0 -or [string]::IsNullOrWhiteSpace($runningId)) {
            $out.Refusal = "docker inspect could not read the image of container '$Container' — the image it runs is unknown"
            return $out
        }
        $out.RunningId = $runningId.Trim()

        # 2. the compose service behind that container. The label block was
        #    read ONCE, by the #1411 guard, in this very shell — a second read
        #    of the same labels would be a second source of truth for one
        #    value (and #1411's pin requires exactly one read of the label
        #    block in this script). The caller passes what it read; an empty
        #    value means the container carries no service label, and step 3
        #    then falls back to the project's own shape.
        $svc = $Service
        if ($svc) { $svc = $svc.Trim() }
        $out.Service = $svc

        # 3. the image compose WOULD deploy for that service
        if (-not (Test-Path -LiteralPath $ComposeDir)) {
            $out.Refusal = "compose dir '$ComposeDir' does not exist — the image compose would deploy is unknown"
            return $out
        }
        $composeArgs = @()
        if ($EnvFile) { $composeArgs = @("--env-file", $EnvFile) }
        $composeEnvArgs = @($composeArgs)
        $composeArgs += @("config", "--format", "json")
        $cfg = $null
        $code = 0
        Push-Location $ComposeDir
        try {
            $raw = @(docker compose @composeArgs 2>$null) -join "`n"
            $code = $LASTEXITCODE
            if ($code -eq 0 -and $raw) {
                try { $cfg = $raw | ConvertFrom-Json } catch { $cfg = $null }
            }
        } finally { Pop-Location }
        if ($code -ne 0) {
            $out.Refusal = "docker compose config failed in '$ComposeDir' (exit $code) — the image compose would deploy is unknown"
            return $out
        }
        if ($null -eq $cfg -or $null -eq $cfg.services) {
            $out.Refusal = "docker compose config in '$ComposeDir' produced no readable project — the image compose would deploy is unknown"
            return $out
        }
        $svcProps = @($cfg.services.PSObject.Properties)
        if (-not $svc -and $svcProps.Count -eq 1) { $svc = $svcProps[0].Name; $out.Service = $svc }
        if (-not $svc) {
            $out.Refusal = "container '$Container' carries no compose service label and the project declares $($svcProps.Count) services — the image compose would deploy is unknown"
            return $out
        }
        $svcProp = @($svcProps | Where-Object { $_.Name -eq $svc })
        if ($svcProp.Count -ne 1) {
            $out.Refusal = "the compose project in '$ComposeDir' declares no service '$svc' — the image compose would deploy is unknown"
            return $out
        }
        $name = [string]$svcProp[0].Value.image
        $hasBuild = ($null -ne $svcProp[0].Value.build)
        if ([string]::IsNullOrWhiteSpace($name)) {
            # #1395 CR (ai-01, 04/12): a service that declares ONLY `build:`
            # has NO `image` key in `compose config --format json` — measured
            # on this repo's own compose file read WITHOUT the override that
            # carries the pin (`docker compose -f docker-compose.yml config
            # --format json` -> services.claudish-proxy has no 'image';
            # `--images` -> claudish-claudish-proxy). Reading only the JSON
            # key froze EVERY recreate of such a project on the refusal
            # "names no image", with nothing measured. Compose itself prints
            # the name it would use, so ask compose: `config --images`, in
            # the same shell, the same dir and the same env file.
            #
            # The listing is asked PER SERVICE (`config --images <service>`),
            # never paired by index with `config --services`: compose does not
            # order those two lists the same way twice (#1401 CR, ai-01
            # 05/12 — 8 runs one order, 4 the other on ONE project). The
            # answer is VALIDATED against the services that DO declare an
            # image in the JSON: if compose's own answer disagrees with the
            # project it was read from, the probe refuses rather than guesses.
            $listed = Get-DrainComposeImageListing -ComposeDir $ComposeDir `
                -EnvArgs $composeEnvArgs -Service $svc -ServiceNames $svcProps
            if (-not $listed.Ok) {
                $out.Refusal = $listed.Refusal
                return $out
            }
            $name = $listed.Name
        }
        if ([string]::IsNullOrWhiteSpace($name)) {
            $out.Refusal = "the compose service '$svc' names no image — the image compose would deploy is unknown"
            return $out
        }
        $out.CandidateName = $name.Trim()
        $out.CandidateIsBuild = $hasBuild

        # 4. that name, resolved to an id — a name that is not present
        #    locally is a PULL, i.e. an image the running container does not
        #    have, i.e. a change (compose never rebuilds under `up -d`).
        $candIdLines = @(docker image inspect --format '{{.Id}}' $out.CandidateName 2>$null)
        $candIdCode = $LASTEXITCODE
        $candId = [string]($candIdLines | Select-Object -First 1)
        if ($candIdCode -ne 0 -or [string]::IsNullOrWhiteSpace($candId)) {
            # A service that declares only `build:` is not pulled — it is
            # BUILT, which is the same verdict (an image the running
            # container does not have) with a different word.
            $what = if ($out.CandidateIsBuild) { 'compose would build it' } else { 'compose would pull it' }
            $out.Refusal = "compose would deploy '$($out.CandidateName)' for service '$svc', which is not present locally ($what) while container '$Container' runs image $($out.RunningId)"
            return $out
        }
        $out.CandidateId = $candId.Trim()

        if ($out.CandidateId -ne $out.RunningId) {
            $out.Refusal = "compose would deploy '$($out.CandidateName)' (image $($out.CandidateId)) for service '$svc' while container '$Container' runs image $($out.RunningId) — the recreate would change the running image"
            return $out
        }
        $out.Ok = $true
        return $out
    } finally { $ErrorActionPreference = $prevEap }
}

# #368 — the pre-gesture failover-events tick runs THIS collector against the
# old container. Script-scope (not a function default expression) so the test
# suite can neutralize it after dot-sourcing (same pattern as $LogPath): every
# suite test then skips the tick instead of spawning a real child, and the
# dedicated #368 tests bind -FailoverTickCollectorPath to a fixture.
$DrainFailoverTickCollector = Join-Path $PSScriptRoot 'failover-events-collect.ps1'

# #1617 — the collector INSTALLATION's fingerprint on a seat: the scheduled
# task docs/reference/ops-scripts.md documents (installed on the hub host,
# absent on WAN sidecars). When the tick finds no collector state, this is
# what tells the seat's normal no-collector state (`absent — no collector on
# this seat`) from a hub whose collector LOST its state (`absent — collector
# task present, state missing`). Script-scope like the line above.
$DrainFailoverTickTaskName = 'ClaudishFailoverEvents'

# #1230 / #1278 — how long Write-DrainLog keeps retrying an append that a
# concurrent reader REFUSES (a sharing violation: another handle open without
# FileShare.Write). Script-scope like $LogPath so the suite can shrink it.
# Bounded per line: a reader that never lets go costs this much and no more,
# and the line then goes to the process's own stdout, marked (see the writer).
$DrainLogRetryBudgetMs = 2000
$DrainLogRetrySleepMs = 50
# #1278 — the journal carries a UTF-8 BOM today, with CRLF terminators (the
# po-2024 seat log of 29/11: EF BB BF, then 119 lines, `file(1)`).
# Our own writer keeps that byte shape under BOTH interpreters: BOM on
# creation, CRLF always. A BOM makes 5.1's Get-Content read the file as UTF-8
# without -Encoding; dropping it would change what every 5.1 reader sees.
$DrainLogBomBytes = [byte[]](0xEF, 0xBB, 0xBF)
# #1299 — where the per-run detached captures live. Start-DrainDetached
# writes them under the Claudish home, so that is the default. The
# interrupted-run detector reads them to tell a COMPLETED run (whose
# OUTCOME line the journal lost to a refusing holder) from a KILLED one.
# Overridable so a caller (the Pester suite) can point the detector at a
# sandbox instead of the production home.
$DrainCaptureDir = $ClaudishHome

function Test-DrainLogRefusedWrite {
    <#
        #1230 — true when a journal write failure is a SHARING or LOCK
        violation (Win32 32 / 33): transient by nature, another handle's.
        Read by HResult, never by message: the message is localized (5.1 on a
        French seat says "en cours d'utilisation par un autre processus").
        Measured in both lanes: a refused append is a bare IOException,
        HResult 0x80070020, no inner exception.
        Since #1294 the failure it classifies is the one of
        Add-DrainLogLine's own FileStream open (Append/Write) — NOT an
        Add-Content failure. Add-Content is no longer used anywhere on this
        path (it was the 5.1 cmdlet a following tail refused); the docstring
        used to say so and was wrong.
        Any other failure (a directory in place of the file, a full disk, a
        dead bind) is permanent and keeps the short legacy retry — a dead
        log path must not cost the whole budget on every line.
    #>
    param($ErrorRecord)
    $ex = if ($ErrorRecord) { $ErrorRecord.Exception } else { $null }
    while ($ex) {
        $code = $ex.HResult -band 0xFFFF
        if ($code -eq 32 -or $code -eq 33) { return $true }
        $ex = $ex.InnerException
    }
    return $false
}

function Add-DrainLogLine {
    <#
        #1278 — ONE append, through our own stream. Never Add-Content here.
        Measured under a live `tail -F` (GNU coreutils 8.32, Git for Windows,
        the reader of the 29/11 run), readiness polled, not slept:
          Windows PowerShell 5.1  Add-Content (5 forms)         0/10  0x80070020
                                 Out-File -Append              10/10
                                 AppendText / AppendAllText    10/10
                                 StreamWriter(path, append)    10/10
                                 FileStream Append/Write       10/10
          pwsh 7                  Add-Content                  10/10
        So the refusal belongs to the 5.1 cmdlet, not to the log: that tail
        shares read AND write (every legitimate open shape lands 10/10 under
        it, both lanes), and the issue's first reading, "holds the file
        without FILE_SHARE_WRITE", was wrong. What Add-Content asks for
        beyond a write handle is NOT established (the failing frame is
        WinIOError; no reader was put on the CreateFile calls).
        The drain runs on 5.1, so every one of its appends was refused.
        The stream below asks for WRITE access only and shares read/write:
        the shape measured to land under that reader in both lanes, 10/10.

        WHY FileShare.ReadWrite and not FileShare.Read (the #1299 review
        asked for the rationale, it was missing). The share mode says what
        OTHERS may do with the file while this handle is open:
          ReadWrite = others may read it AND write it;
          Read     = others may read it only — a second WRITER is refused.
        Two drains can legitimately run at once on a seat: the 04:00
        scheduled drain and the watchdog's own drained restart. A journal
        that refused the second writer would lose a whole run's lines to a
        sharing violation it caused itself. ReadWrite therefore covers
        BOTH directions — the reader (a following tail, a poll) and the
        second writer — and the suite pins both (the reader direction in
        the #1278 Describe, the writer direction in the #1299 one, each
        with its own positive control).
    #>
    param([string]$Path, [string]$Line)
    $stream = New-Object System.IO.FileStream($Path, [System.IO.FileMode]::Append, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
    try {
        if ($stream.Length -eq 0) { $stream.Write($DrainLogBomBytes, 0, $DrainLogBomBytes.Length) }
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($Line + "`r`n")
        $stream.Write($bytes, 0, $bytes.Length)
        $stream.Flush()
    } finally {
        $stream.Dispose()
    }
}

function Write-DrainLog {
    param([string]$Message)
    $line = "[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $Message
    $dir = Split-Path $LogPath -Parent
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    # Bounded retry (#338 re-review e2e, 5.1): a concurrent reader holding
    # the log (a Get-Content poll, a monitor) can make the append fail with
    # a sharing violation — non-terminating, so the line is simply
    # never written and the log ends on REFUSED with no OUTCOME (the exact
    # "PREVIOUS RUN INTERRUPTED" false-positive shape).
    # #1230: a REFUSED write retries for a time budget, not for 3 tries.
    # Measured in both lanes (suite pin, mutant = this old 3-try loop): a
    # reader holding the log 400 ms costs the whole line under 3 x 50 ms.
    # On CI (27/11) the detached child ended with START alone in drain.log
    # and its two next lines gone — a lost append costs a terminal line, and
    # the loss was announced only in the child's stdout capture. A permanent
    # failure still takes the 3-try path.
    # #1278: the append is Add-DrainLogLine, not Add-Content — a following
    # `tail -F` no longer refuses it. The budget stays for a reader that
    # refuses a write handle at all (a holder opened without FileShare.Write:
    # the #1230 suite pins hold exactly that handle, in both lanes).
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    $tries = 0
    $written = $false
    $refused = $false
    $lastError = ''
    while ($true) {
        $tries++
        try {
            Add-DrainLogLine -Path $LogPath -Line $line
            $written = $true
            break
        } catch {
            $lastError = $_.Exception.Message
            $refused = Test-DrainLogRefusedWrite -ErrorRecord $_
            if ($refused) {
                if ($watch.ElapsedMilliseconds -ge $DrainLogRetryBudgetMs) { break }
            } elseif ($tries -ge 3) { break }
            Start-Sleep -Milliseconds $DrainLogRetrySleepMs
        }
    }
    if (-not $written) {
        $what = if ($refused) { 'refused by another handle' } else { 'permanent error' }
        Write-Host ("drain log write failed after {0} tries over {1} ms ({2}): {3}" -f $tries, $watch.ElapsedMilliseconds, $what, $lastError)
        # #1278 — never lost in silence. The line goes to this process's own
        # stdout, MARKED, so it is found by a grep and not read as an ordinary
        # echo of a line that landed. For a -Detach child that stdout IS its
        # per-run capture (Start-DrainDetached redirects it to
        # drain-detach-<stamp>-<pid>.out.log), which no reader of drain.log
        # can refuse. Measured on the 29/11 run: 11 lines recovered there.
        Write-Host "DRAINLOG-FALLBACK $line"
    }
    Write-Host $line
}

function Write-DrainOutcome {
    <#
        #233 AC3 — a terminal line on EVERY exit. The 09:35Z run of
        2026-09-23 has a RECREATE line and no outcome: the log could not tell
        "still running" from "died mid-compose". Every path out of
        Invoke-ClaudishDrainedRestart now writes exactly one OUTCOME line.
    #>
    param([string]$Kind, [string]$Detail, [string]$WallTag = '')
    # #1321 (CR) - the terminal line, kept for a caller that journals its cycle:
    # a restart that neither happened nor deferred is named by THIS cause, never
    # read as "no /health signal".
    $script:DrainOutcome = "${Kind}: $Detail"
    # #1541 - $WallTag is the wait's WALL-CLOCK suffix (" (wall 12s)"), the one
    # the RESTART lines of the same run end with. Every OUTCOME line that
    # names the NOMINAL wait ("no zero within 3s", "signal lost after 3s")
    # names the real one too: a door that answers in 3 s made a 6 s budget
    # wait 12 s while this line said "within 3s" (po-2026), and a caller that
    # reads THIS line alone under-reads the wait. It goes AFTER the detail, in
    # the position it holds on every RESTART line, so the nominal counter
    # stays where the log lines have always carried it. The record keeps
    # "Kind: Detail": its readers test the prefix (aborted:, deferred:).
    Write-DrainLog "OUTCOME ${Kind} ($Detail)$WallTag"
}

function Get-DrainLogMessageTail {
    <#
        #1299 — the message a journal/capture line carries, without its
        transport dressing.

        Two dressings exist for the same line: the journal form
        `[2026-11-29 23:08:53] RECREATE (...)` and the fallback form
        `DRAINLOG-FALLBACK [2026-11-29 23:08:53] RECREATE (...)` (the
        marked copy a refused append hands to stdout, #1278). Both carry
        the SAME message, so both must reduce to the same tail — that is
        what lets the detector tie a capture line to a journal line.
    #>
    param([string]$Line)
    if ($null -eq $Line) { return '' }
    $text = $Line
    if ($text -match '^DRAINLOG-FALLBACK\s+(.*)$') { $text = $Matches[1] }
    if ($text -match '^\[[^\]]*\]\s*(.*)$') { $text = $Matches[1] }
    return $text.TrimEnd()
}

function Get-DrainDetachCaptureOutcome {
    <#
        #1299 — the OUTCOME of the run that reached the gesture, read from
        that run's OWN capture, when the journal does not carry it.

        Why: since #1294 a journal line can be LOST while the run
        COMPLETES — a holder that refuses write handles sits on drain.log
        for the whole run, every append is refused, and the journal ends on
        `RECREATE` with no OUTCOME. The detached child's own stdout capture
        holds every line the child wrote (the journal line is echoed there
        too, and a refused one is echoed with the `DRAINLOG-FALLBACK`
        prefix). Reading the journal alone then reports a false "killed
        run" (#1299) — the 29/11 shape, whose real capture carries
        `OUTCOME success` at 23:14:55 while the journal ends on RECREATE.

        WHICH capture, by CONTENT and never by name: a capture is named
        `drain-detach-<stamp>-<launcher pid>.out.log` and the pid in the
        name is the LAUNCHER's (the parent), while the `START pid N` the
        child writes names the CHILD's. Measured on the 29/11 run: file
        `drain-detach-20261129-230852-45368.out.log`, line `START pid
        13904`. So the mapping is by content.

        THE LINK IS THE RECREATE LINE ITSELF: the capture must carry the
        journal's last RECREATE line, message for message (see
        Get-DrainLogMessageTail). That is what ties the capture to the
        exact run the journal is asking about, and it is why a stale
        capture of an EARLIER run cannot rescue a later one: the earlier
        capture carries the earlier RECREATE line, not this one. The child
        pid, when the journal carries one before that RECREATE, is a second
        constraint on the same capture (its own `START pid N` must be
        there) — not the link itself, because a run whose START was itself
        refused leaves the journal with a stale pid.

        Only an OUTCOME AFTER the anchored RECREATE counts: an OUTCOME
        before it belongs to an earlier run of the same capture.

        Returns an object @{ Outcome = <kind>; Capture = <path> }, or
        $null when no capture matches, is unreadable, or carries no
        OUTCOME after the anchored RECREATE. Never throws: a detector that
        throws would replace a false verdict with no verdict.
    #>
    param(
        [int]$ChildPid = 0,
        [string]$RecreateTail = '',
        [string[]]$SearchDirs
    )
    if (-not $RecreateTail) { return $null }
    if (-not $SearchDirs) { $SearchDirs = @() }
    $files = @()
    foreach ($dir in @($SearchDirs | Select-Object -Unique)) {
        if (-not $dir) { continue }
        if (-not (Test-Path -LiteralPath $dir)) { continue }
        $files += @(Get-ChildItem -Path $dir -Filter 'drain-detach-*.out.log' -File -ErrorAction SilentlyContinue)
    }
    if (-not $files) { return $null }
    $files = @($files | Sort-Object LastWriteTime -Descending)
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'SilentlyContinue'
    try {
        foreach ($file in $files) {
            $text = @()
            try { $text = @(Get-Content -LiteralPath $file.FullName -ErrorAction SilentlyContinue) } catch { continue }
            # The anchor: this capture's copy of the journal's RECREATE line.
            # The LAST matching one, not the first: a run writes several
            # RECREATE lines (compose echoes one per container event), the
            # journal keeps the ones that landed, and its LAST one is the
            # line the detector asked about — so the capture's last copy of
            # that message is the one to anchor on.
            $anchor = -1
            for ($i = 0; $i -lt $text.Count; $i++) {
                if ($text[$i] -notmatch 'RECREATE \(') { continue }
                if ((Get-DrainLogMessageTail $text[$i]) -ne $RecreateTail) { continue }
                $anchor = $i
            }
            if ($anchor -lt 0) { continue }
            # Second constraint: the capture must be the CHILD's own, and the
            # journal's pid must be that child's. Skipped when the journal
            # carries none (its START was refused too).
            if ($ChildPid -gt 0) {
                $ownsChild = $false
                for ($i = 0; $i -lt $anchor; $i++) {
                    if ($text[$i] -match "START pid $ChildPid\b") { $ownsChild = $true; break }
                }
                if (-not $ownsChild) { continue }
            }
            for ($i = $anchor + 1; $i -lt $text.Count; $i++) {
                # The capture holds the fallback form of the line, prefixed
                # `DRAINLOG-FALLBACK`, and the plain echo of a line that
                # landed. Either way an OUTCOME is an OUTCOME.
                if ($text[$i] -match 'OUTCOME\s+(\S+)') {
                    return [pscustomobject]@{ Outcome = $Matches[1]; Capture = $file.FullName }
                }
            }
            return $null
        }
    } finally { $ErrorActionPreference = $prevEap }
    return $null
}

function Test-DrainPreviousRunInterrupted {
    <#
        #233 AC3 — called at the start of a -Recreate run. compose output
        lines are logged with the same `RECREATE (...)` prefix as the start
        line, so the invariant is simply: no OUTCOME line after the last
        RECREATE line means the previous run never reached an exit. A caller
        killed mid-compose (the 09:35Z shape) is detected here, by the NEXT
        run, because the killed process itself can log nothing.

        #1299 — the journal alone is not enough any more. Since #1294 a
        journal line can be LOST while the run COMPLETES (a holder that
        refuses write handles sits on the log for the whole run): the
        journal then ends on `RECREATE` with no OUTCOME, and this detector
        called a healthy run "killed". Before declaring an interruption, the
        run's OWN capture is read: an OUTCOME there means "completed, the
        journal lost the line", and it is printed as such, never as
        interrupted. The capture is found by CONTENT (the capture carrying
        this journal's RECREATE line), never by file name — see
        Get-DrainDetachCaptureOutcome.
    #>
    if (-not (Test-Path -LiteralPath $LogPath)) { return }
    $lines = @()
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'SilentlyContinue'
    try { $lines = @(Get-Content -LiteralPath $LogPath) } finally { $ErrorActionPreference = $prevEap }
    $lastStart = -1
    $lastOutcome = -1
    # The child pid is NOT tracked in this loop: the START that names it is
    # the last one BEFORE the RECREATE, and a START that comes AFTER the
    # RECREATE belongs to the NEXT run. It is looked up backwards, below.
    for ($i = 0; $i -lt $lines.Count; $i++) {
        if ($lines[$i] -match 'RECREATE \(') { $lastStart = $i }
        elseif ($lines[$i] -match 'OUTCOME ') { $lastOutcome = $i }
    }
    if ($lastStart -gt $lastOutcome) {
        $ts = ''
        if ($lines[$lastStart] -match '^\[([^\]]+)\]') { $ts = $Matches[1] }
        # The child pid of THIS run: the last START pid BEFORE the RECREATE.
        $runPid = 0
        for ($i = $lastStart - 1; $i -ge 0; $i--) {
            if ($lines[$i] -match 'START pid (\d+)') { $runPid = [int]$Matches[1]; break }
        }
        # #1299: the journal may have lost the OUTCOME line while the run
        # completed. The run's own capture holds it.
        $recreateTail = Get-DrainLogMessageTail $lines[$lastStart]
        $captured = Get-DrainDetachCaptureOutcome -ChildPid $runPid -RecreateTail $recreateTail -SearchDirs @((Split-Path -Parent $LogPath), $DrainCaptureDir)
        if ($captured) {
            Write-DrainLog "PREVIOUS RUN COMPLETED (journal lost the OUTCOME line — the run's own capture says OUTCOME $($captured.Outcome)); the journal's last trace at $ts has no OUTCOME line, so it is NOT a killed run (see #1299)"
            return
        }
        Write-DrainLog "PREVIOUS RUN INTERRUPTED — last trace at $ts has no OUTCOME line (killed mid-compose? see #233)"
    }
}

function Invoke-DrainRollback {
    <#
        #233 AC1 — after a failed `docker compose up -d`, bring the previous
        container back up. Returns one of:
          'started'          — docker start issued, /health re-probed
          'already-running'  — compose failed before stopping anything
          'start-failed'     — docker start itself failed (escalate by hand)
          'inspect-failed'   — docker inspect could not answer
        Never throws: a rollback path that throws would hide the failure it
        is recovering from.
    #>
    # #1310 - $Doors is the run's #1295 door list. The rolled-back proxy
    # answers on whichever address is alive; one address (loopback) is
    # what logged "unreachable" while the proxy was serving.
    param([string]$Reason, [string]$Container, [string]$Url, [string[]]$Doors = @())
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $running = docker inspect --format '{{.State.Running}}' $Container 2>$null
        if ($LASTEXITCODE -ne 0) {
            Write-DrainLog "ROLLBACK ($Reason): docker inspect $Container failed — cannot tell if the old container is stopped"
            return 'inspect-failed'
        }
        if ($running -match 'true') {
            Write-DrainLog "ROLLBACK ($Reason): container '$Container' still running — compose failed before stopping it, nothing to roll back"
            return 'already-running'
        }
        $null = docker start $Container 2>$null   # echoes the name; keep the verdict a single string
        if ($LASTEXITCODE -ne 0) {
            Write-DrainLog "ROLLBACK ($Reason): docker start $Container FAILED (exit $LASTEXITCODE) — container left stopped, start it by hand"
            return 'start-failed'
        }
        # Give the proxy a moment to bind before probing; /health usually
        # answers within seconds of container start.
        $health = 'unreachable'
        $probeDoors1310 = @($Doors | Where-Object { -not [string]::IsNullOrWhiteSpace([string]$_) })
        if ($probeDoors1310.Count -eq 0) { $probeDoors1310 = @($Url) }
        foreach ($attempt in 1..3) {
            Start-Sleep -Seconds 3
            $afterDoc = Get-ClaudishProxyHealthFromDoors -Doors $probeDoors1310
            $after = if ($null -ne $afterDoc) { $afterDoc.ActiveStreams } else { $null }
            if ($null -ne $after) { $health = "ok (activeStreams=$after)"; break }
        }
        Write-DrainLog "ROLLBACK started $Container — health $health"
        return 'started'
    } catch {
        Write-DrainLog "ROLLBACK ($Reason): EXCEPTION — $($_.Exception.Message)"
        return 'inspect-failed'
    } finally { $ErrorActionPreference = $prevEap }
}

function Get-ClaudishPublishedPort {
    <#
        The HOST port the container publishes for 3000/tcp, or $null when
        docker cannot answer.

        Split out by #1295: the door list and the single-URL fallback must
        derive the port the SAME way, or the drain would probe a door list
        built for one container and a fallback built for another. The port is
        always the container's own (#110).
    #>
    param([string]$Container)
    try {
        $published = (docker port $Container 3000/tcp 2>$null | Select-Object -First 1)
        if ($published -and $published -match ':(\d+)\s*$') { return [int]$Matches[1] }
    } catch { }
    return $null
}

function Get-ClaudishProbeDoors {
    <#
        The ordered DOOR LIST for the container being drained (#1295): the
        watchdog's own Get-ClaudishProbeCandidates over the container's
        published port, so the drain and the watchdog can never disagree
        about which addresses a published port answers on.

        WHY A LIST AND NOT ONE URL. Resolution must happen PER CALL on the
        container actually being drained (#110): $ProxyUrl defaults to :3000
        (the hub), but sidecars publish other host ports (ai-01's listens on
        :3002), and a URL resolved at script/dot-source time binds to
        whatever $ContainerName held THEN. The port therefore always comes
        from `docker port`, never from the caller's URL.

        WHY MORE THAN ONE DOOR. Measured on po-2023, 2026-10-27: `wslrelay`
        owned BOTH loopback families and answered with a reset while
        `com.docker.backend` served the wildcard — the watchdog saw the LAN
        door and stayed quiet, the drain probed loopback ALONE, read $null
        ("no signal") and restarted UNDRAINED, cutting every in-flight
        stream. The same shape was measured again on po-2026 (30/11, #1239):
        4 of 5 restarts logged no signal, and one restarted with a stream in
        flight. The base-url.txt override (#wedge, 20/09) is the interim
        gesture on such a seat; this list is what removes the need for it.

        ORDER is the watchdog's, byte for byte: base-url.txt host when
        present, then localhost, then the host's LAN IPv4, de-duplicated.
        A seat whose first door answers keeps identical behaviour and never
        pays the extra probe.

        When docker cannot name the port there is exactly ONE door: the
        caller's fallback URL. That is the pre-#1295 behaviour, kept so a
        machine whose docker CLI is unavailable probes what it always probed
        instead of probing nothing.

        $HostEnumerator is the module's injectable host enumeration (the
        tests pin the order, the de-duplication and the fallback with it);
        $ProbeHome is where base-url.txt is looked up, defaulting to the
        script's own -ClaudishHome.

        AN EXPLICIT URL. $ExplicitUrl is empty on the derived path. When the
        caller passed one, it is expanded into doors only if its port is this
        container's published port -- a stale host is exactly what a
        start-up-resolved URL becomes before a proactive restart (po-2026,
        #1239), and the list must still be tried. It is then kept LAST when
        the derived list does not already carry it. A URL naming a DIFFERENT
        port describes another container and stays the only door: mixing
        ports is the #110 trap (a sidecar drained through the hub's :3000)
        and would read another proxy's counters.
    #>
    param(
        [string]$Container = $ContainerName,
        [string]$ExplicitUrl = '',
        [string]$FallbackUrl = $ProxyUrl,
        [string]$ProbeHome = $ClaudishHome,
        [scriptblock]$HostEnumerator = $null
    )
    $port = Get-ClaudishPublishedPort -Container $Container
    if ($null -eq $port) { return @($FallbackUrl) }
    if ($ExplicitUrl) {
        $samePort = ($ExplicitUrl -match ':(\d{1,5})\s*/?$') -and ([int]$Matches[1] -eq $port)
        if (-not $samePort) { return @($ExplicitUrl) }
    }
    $doors = @(Get-ClaudishProbeCandidates -ClaudishHome $ProbeHome -Port $port -HostEnumerator $HostEnumerator)
    if ($doors.Count -eq 0) { $doors = @($FallbackUrl) }
    if ($ExplicitUrl -and $doors -notcontains $ExplicitUrl) { $doors += $ExplicitUrl }
    return $doors
}

function Get-ClaudishProxyHealth {
    <#
        ONE /health read: both counters, from ONE body, on 200 AND on 503
        alike (#1265).

        /health answers 503 "stalled" while a stream is in flight without
        progress for the stall threshold -- and that body carries
        activeStreams and pendingRequests, the same as the 200 body.
        Invoke-WebRequest THROWS on every non-2xx status, so the two readers
        this function replaces swallowed the 503 as "no signal" ($null), and
        the drain restarted WITHOUT draining at the one moment streams were
        known to be in flight (the same shape cut 6 streams on ai-01's
        sidecar through the host autoheal, #1263).

        WHERE THE 503 BODY IS -- measured 29/11 on a stub answering 503 +
        JSON, under pwsh 7.6.10 and Windows PowerShell 5.1.26100:
          $_.ErrorDetails.Message          the body, on BOTH interpreters
                                           (raw on 5.1; re-indented but
                                           still valid JSON on pwsh 7)
          $_.Exception.Response.Content    pwsh 7: DISPOSED -- reading it
                                           throws "Cannot access a disposed
                                           object"
          $_.Exception.Response
            .GetResponseStream()           5.1: EMPTY -- the cmdlet already
                                           consumed it
        So there is one code path and no branch per interpreter; a body that
        is not JSON (an HTML error page arrives as its bare text) fails to
        parse and reads as no signal, as it should.

        Returns ActiveStreams, PendingRequests and Status when the proxy
        ANSWERED with JSON carrying activeStreams -- whatever the status.
        Returns $null ("no signal") when it did not answer at all (refused,
        timeout) or answered something else. The asymmetry between the two
        fields is deliberate: activeStreams ABSENT is a pre-#37 image and is
        no signal; pendingRequests ABSENT is a pre-#1262 image and means 0.
        Never throws.
    #>
    param([string]$Url = $ProxyUrl)
    $body = $null
    try {
        $body = (Invoke-WebRequest -Uri "$Url/health" -TimeoutSec 5 -UseBasicParsing).Content
    } catch {
        # A non-2xx status lands here: the answer exists, the cmdlet refused
        # to return it.
        if ($null -ne $_.ErrorDetails) { $body = $_.ErrorDetails.Message }
    }
    if ([string]::IsNullOrWhiteSpace([string]$body)) { return $null }
    try {
        $j = $body | ConvertFrom-Json
        if ($null -eq $j) { return $null }
        if ($null -eq $j.PSObject.Properties['activeStreams']) { return $null }
        if ($null -eq $j.activeStreams) { return $null }
        $pending = 0
        if ($null -ne $j.PSObject.Properties['pendingRequests'] -and $null -ne $j.pendingRequests) {
            $pending = [int]$j.pendingRequests
        }
        $status = ''
        if ($null -ne $j.PSObject.Properties['status'] -and $null -ne $j.status) { $status = [string]$j.status }
        return [pscustomobject]@{
            ActiveStreams   = [int]$j.activeStreams
            PendingRequests = $pending
            Status          = $status
        }
    } catch {
        return $null
    }
}

function Get-ClaudishProxyHealthFromDoors {
    <#
        The FIRST door that answers wins (#1295). Walks the ordered list and
        returns the first health document, with a Door property naming the URL
        that served it. Returns $null only when EVERY door is silent.

        Why per read, not once at t0: a door can die between two polls -- the
        wslrelay reset IS that -- and a drain that pinned the door it chose
        would take the death of one address for the death of the proxy, which
        is the undrained restart #1295 exists to remove. On the nominal path
        the first door answers and the later ones are never touched, so a
        healthy seat pays nothing.

        Never throws: Get-ClaudishProxyHealth already answers $null for
        everything that is not a JSON body carrying activeStreams, including
        a refused connection, a timeout and an HTML error page.
    #>
    param([string[]]$Doors = @($ProxyUrl))
    foreach ($door in @($Doors)) {
        if ([string]::IsNullOrWhiteSpace([string]$door)) { continue }
        $h = Get-ClaudishProxyHealth -Url $door
        if ($null -ne $h) {
            if ($null -eq $h.PSObject.Properties['Door']) {
                $h | Add-Member -NotePropertyName Door -NotePropertyValue $door
            }
            return $h
        }
    }
    return $null
}

function Get-ClaudishActiveStreams {
    <#
        Thin wrapper over the shared reader (#1265): the number of SSE
        responses currently streaming, or $null when the proxy cannot answer
        or predates PR #37. $null means "no signal" — callers must degrade to
        an undrained restart rather than block on a number that will never
        arrive. The drain loop itself reads Get-ClaudishProxyHealth, once per
        turn; this wrapper serves the one-counter callers (the rollback probe,
        the post-restart attestation) and hosts that dot-source this script.
    #>
    param([string]$Url = $ProxyUrl)
    $h = Get-ClaudishProxyHealth -Url $Url
    if ($null -eq $h) { return $null }
    return $h.ActiveStreams
}

function Get-ClaudishPendingRequests {
    <#
        Thin wrapper over the shared reader (#1265).

        The number of requests the proxy has ADMITTED but not yet answered:
        they are waiting for their first upstream byte. /health publishes it
        next to activeStreams (proxy-server.ts publishes both counters from
        the stream registry, where pendingRequests is incremented when a
        request is admitted and decremented when its handler chain ends).

        WHY A DRAIN NEEDS IT: a pending request has NO SSE response yet, so
        it does not appear in activeStreams. A drain that reads only
        activeStreams sees "zero in flight" while a client is still waiting
        for its first byte, restarts, and that client sees "Connection lost"
        with nothing ever served — the worst cut of all (#1262, reported by
        po-2027). The two counters together are the true zero.

        Returns the count, or $null when /health cannot be read at all (no
        signal — the caller decides). A proxy that answers but carries NO
        pendingRequests field is a pre-pending image: the field is ABSENT,
        which means 0, so an old image behaves exactly as before.

        The drain loop itself reads Get-ClaudishProxyHealth, ONCE per turn:
        both counters leave the same body, so they can no longer disagree,
        and the 503 "stalled" body is read like the 200 one (#1265).
    #>
    param([string]$Url = $ProxyUrl)
    $h = Get-ClaudishProxyHealth -Url $Url
    if ($null -eq $h) { return $null }
    return $h.PendingRequests
}

function Get-DrainFreezeProxyState {
    <#
        #306 review (ai-01, 03/10) — the FREEZE line must attest what the
        PROXY saw, not what the drain wrote. The drain writes the flag in its
        own ClaudishHome; the proxy reads it in homedir()/.claudish, which in
        a container is the bind mount of CLAUDISH_CONFIG_DIR — three
        independent settings decide whether those are the same directory, and
        a VM clock skew can expire a fresh flag on sight. /health now carries
        admissionFreeze ("flag" | "no-consent" | "no-flag" | "expired"); this
        probe returns it, or $null when the proxy cannot answer (/health
        down, non-JSON) — $null means "not honored", never "unknown, assume
        fine". A proxy that ANSWERS but carries no admissionFreeze field is
        a pre-#306 image and gets its own token "absent": that is the shape
        the first freeze-capable -Recreate meets on every machine, because
        it probes the container it is about to replace (review 03/10, D3 —
        reading the absent field as "flag" must turn a test red, it was the
        false-attestation vector of the first deploy).
    #>
    # #1310 - $Doors is the run's #1295 door list: the proxy that must see
    # the flag answers on whichever address is alive. A silent door is not
    # "not honored" - the next door is asked. $null only when every door is
    # silent.
    param([string]$Url = $ProxyUrl, [string[]]$Doors = @())
    $toTry = @($Doors | Where-Object { -not [string]::IsNullOrWhiteSpace([string]$_) })
    if ($toTry.Count -eq 0) { $toTry = @($Url) }
    foreach ($door in $toTry) {
        try {
            $r = Invoke-WebRequest -Uri "$door/health" -TimeoutSec 5 -UseBasicParsing
            $j = $r.Content | ConvertFrom-Json
            if ($null -eq $j.PSObject.Properties['admissionFreeze']) { return 'absent' }
            return [string]$j.admissionFreeze
        } catch {
            # this door did not answer a JSON body - the next one
        }
    }
    return $null
}

function Get-ProactiveMaxCut {
    <#
        #1291 - the elective restart's cap, from CLAUDISH_PROACTIVE_MAX_CUT.
        Returns Value (int) and Source ('env' | 'default' | 'invalid').
        Unset or blank -> the default. 0 -> 0, the kill switch: no cap, the
        behaviour before #1291. Anything that is not a non-negative integer
        ('1O', '-3', 'ten') -> the default, said as invalid so the caller can
        log it - a typo must not silently raise or lower what a night may cut.
        Pure: no environment, no log.
    #>
    param([string]$Raw, [int]$Default = 10)
    if ([string]::IsNullOrWhiteSpace($Raw)) { return [pscustomobject]@{ Value = $Default; Source = 'default' } }
    $n = 0
    if ([int]::TryParse($Raw.Trim(), [ref]$n) -and $n -ge 0) {
        return [pscustomobject]@{ Value = $n; Source = 'env' }
    }
    return [pscustomobject]@{ Value = $Default; Source = 'invalid' }
}

function Invoke-ClaudishDrainedRestartImpl {
    <#
        Restarts the container at the quietest moment it can find.

        Phase 1 — wait for a TRUE zero. The hub's floor is zero (92 364-sample
        population probe, 2026-08-25: min 0, 4.62% of samples at zero) and a
        zero arrives within 300s on 57.5% of restarts (73.4% within 600s).
        During $ObserveSec the target stays at -1, so ONLY an activeStreams==0
        sample breaks the loop — a zero-cost restart. Lulls are brief (mean
        5.9s), so we fire on the first zero sample without confirmation:
        confirming costs a whole lull.

        Phase 2 — adaptive fallback for the ~43% unfavorable draws. After
        $ObserveSec with no zero, the target becomes the observed $seenMin and
        each subsequent miss relaxes it by one every $RelaxSec, which bounds
        the wait: the restart lands at a below-average moment instead of a
        random one. Replaying the 2026-08-23 samples, this adaptive stage
        alone shaved per-restart cost from mean 5.19 (blind docker restart)
        to 3.65, worst 10 -> 6. Relaxing faster undoes the gain (mean 4.67).

        Budget: $MaxWaitSec defaults to 600 — 300s of true-zero wait, then
        ~300s of adaptive search. The 04:00 daily restart can afford 10 min.
    #>
    param(
        [string]$Reason = "unspecified",
        [string]$Container = $ContainerName,
        [string]$Url = $ProxyUrl,
        [int]$MaxWait = $MaxWaitSec,
        [int]$ObserveSec = 300,
        [int]$RelaxSec = 30,
        [int]$PollSec = 2,
        # A restart reloads NEITHER the image NOR .env: Docker restarts the
        # existing container, config and all. Deploying a rebuilt image or an
        # edited .env therefore needs a RECREATE, and without this switch the
        # only recreate available was an undrained `docker compose up -d` —
        # so every deployment cost every in-flight agent turn.
        [switch]$Recreate,
        # Interpolation env file for `docker compose up -d` ($Recreate only).
        [string]$EnvFile = "",
        [string]$ComposeDir = (Split-Path -Parent $PSScriptRoot),
        # #306 — home for the admission-freeze flag; same dynamic-default
        # pattern as $Container/$Url above (the watchdog restores the script
        # param around its dot-source precisely so these read right).
        [string]$FreezeClaudishHome = $ClaudishHome,
        # #1295 — home for the probe door list's base-url.txt lookup. Same
        # dynamic-default pattern as $FreezeClaudishHome (the suite points it
        # at a sandbox so no seat's real base-url.txt can steer a test).
        [string]$ProbeClaudishHome = $ClaudishHome,
        # #233 AC2 — auto-remove leftover Created-state compose twins instead
        # of refusing. Never removes a twin that ever ran.
        [switch]$RemoveCreatedTwins,
        # #716 — set comparison of armed cascades; see the guard below.
        [switch]$AllowCascadeChange,
        # #1395 — forwarded to the impl; the image guard's deliberate escape.
        [switch]$AllowImageChange,
        # #1466 — the gesture happens ONLY on an observed true zero (see the
        # wait loop). No zero within the budget: no docker verb, one OUTCOME
        # "aborted", $false.
        [switch]$RequireZero,
        # #368 — collector script for the pre-gesture failover-events tick.
        # Default reads the script-scope $DrainFailoverTickCollector (the
        # suite sets it to '' after dot-sourcing, skipping the tick).
        [string]$FailoverTickCollectorPath = $DrainFailoverTickCollector,
        # #1617 — the collector's scheduled task, the installation's
        # fingerprint: it decides which of the two `FAILOVER-TICK absent`
        # lines the tick writes when it finds no state.
        [string]$FailoverTickTaskName = $DrainFailoverTickTaskName,
        # #368 — hard bound on the tick: the drain must never wait on a
        # wedged collector invocation. Tests shrink it to prove the kill.
        [int]$FailoverTickTimeoutSec = 120,
        # #1617 — a recreate REFUSES when the collector's REMAINING lag
        # (measured by the PRE-PASS below: after its bounded catch-up) exceeds
        # this many minutes: that much of the [Failover] markers would not
        # survive the recreate (the founding measurement: the hub's tick
        # wrote `ok` on 09/12 11:44Z while 26 h of markers were unpersisted —
        # the collector had read ONE 30-min slice of a 26 h backlog). 0 or
        # negative disables the refusal entirely; the catch-up still runs.
        # Deliberate loss: -AllowFailoverLag.
        [int]$FailoverTickMaxLagMinutes = 120,
        # #1617 — wall budget for the catch-up, on top of each round's own
        # -FailoverTickTimeoutSec bound: rounds stop when the budget is spent,
        # when a round makes no watermark progress (a held watermark — the
        # collector's NOT-MEASURED semantics), or when the lag is within one
        # slice. The budget is asked at the catch-up's loop head, so the last
        # round launched can overshoot it: worst case budget + one round =
        # 240 + 120 = 360 s. The catch-up runs in the PRE-PASS — before the
        # drain wait, unfrozen, on a recreate only. After it the pre-gesture
        # tick is back to its #368 ONE-round shape (<= 120 s), the only part
        # of this feature that sits inside the freeze window.
        [int]$FailoverTickCatchupBudgetSec = 240,
        # #1617 — the deliberate-loss escape, like #716/#1395's consents: a
        # recreate over the lag threshold is REFUSED without it, never with
        # it. Forwarded to the -Detach child (the guard runs there).
        [switch]$AllowFailoverLag,
        # #1291 - cap on what an ELECTIVE restart may cut: the clients in
        # flight at the decision instant (streams + clients awaiting their
        # first byte). Above it, nothing is restarted: the function returns
        # $false, writes one OUTCOME "deferred" and leaves the detail in
        # $script:DrainDeferral for the caller to name. 0 (the default - so
        # for every caller that does not pass it) = no cap, the behaviour
        # before #1291. No /health signal also defers: an elective restart
        # does not cut an unknown number of clients.
        [int]$MaxCut = 0
    )

    # --env-file guard (incident 2026-09-07, EISDIR aftermath): docker compose
    # interpolates every ${VAR:-} in docker-compose.yml from its env file. The
    # hub's real values live OUTSIDE the compose dir (D:\claudish-shadow\.env),
    # so a bare `compose up -d` re-creates the container with every
    # CLAUDISH_FAILOVER_* empty — the cascades silently gutted, startup logs
    # `configured=0` instead of `configured=3`. Do NOT trust the compose dir's
    # own .env either: on the hub it holds only CLAUDISH_PROXY_KEY, so an
    # auto-detected "project .env" recreate would pass the guard and still gut
    # the cascades. -EnvFile is therefore REQUIRED with -Recreate, checked to
    # exist. Verified BEFORE the drain so a doomed recreate costs no
    # 10-minute drain wait.
    if ($Recreate) {
        Test-DrainPreviousRunInterrupted
        if (-not $EnvFile) {
            Write-DrainLog "RECREATE REFUSED ($Reason): -Recreate requires -EnvFile — docker compose interpolates every `$\{VAR:-\} from it, and the hub's real file lives outside the compose dir (incident 2026-09-07: bare recreate emptied every CLAUDISH_FAILOVER_*). Pass -EnvFile D:\claudish-shadow\.env on the hub."
            Write-DrainOutcome "refused" "${Reason}: -Recreate without -EnvFile — nothing stopped"
            return $false
        }
        if (-not (Test-Path -LiteralPath $EnvFile)) {
            Write-DrainLog "RECREATE REFUSED ($Reason): -EnvFile '$EnvFile' does not exist — nothing done (a recreate against a wrong or missing env file empties every CLAUDISH_FAILOVER_* variable)"
            Write-DrainOutcome "refused" "${Reason}: -EnvFile missing — nothing stopped"
            return $false
        }
        # #141 point 3, second surface: an env file can EXIST and still gut the
        # cascades — it merely lacks them (po-203 measured 16 in file vs 23 in
        # container: the 16 present mask the 7 that would be lost). If the file
        # carries no armed CLAUDISH_FAILOVER_* cascade while the live container
        # does, the recreate would wipe an armed state that exists nowhere
        # else. Refuse before spending the drain. An inspect MISS is no
        # signal, never "0 armed" (#372): the pre-#372 fail-open let a
        # recreate through against a container the drain could not even see —
        # ai-01, 2026-10-06: file=1, container=0, but that 0 was an ABSENT
        # container (the hub default probed on a sidecar machine), not an
        # unarmed one, and the guard could never refuse. The guard's whole
        # job is to compare against the container compose is about to
        # replace; when docker cannot produce it, stop.
        # #304 discrimination: only the four cascade-carrying names count as
        # armed ($script:ArmedCascadePattern). Knobs (ARM_AFTER,
        # SESSION_DWELL_MS, ...) and decorators (_LABEL/_RESET/_ACTIVE/...) are
        # injected since #304 — counting any FAILOVER name let a knob-only file
        # pass as "armed" and gut a live cascade undetected. #716 then reads the
        # pairs, not just the count: same cardinality, different cascade, is
        # the shape of an operator editing one line.
        $envMap = [ordered]@{}
        $contMap = [ordered]@{}
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        $inspectMissed = $false
        try {
            $envMap = Get-ArmedCascadeMap -Lines ([System.IO.File]::ReadAllLines($EnvFile))
            $contEnv = docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' $Container 2>$null
            if ($LASTEXITCODE -eq 0) {
                $contMap = Get-ArmedCascadeMap -Lines $contEnv
            } else {
                $inspectMissed = $true
            }
        } finally { $ErrorActionPreference = $prevEap }
        $envArmed = @($envMap.Keys).Count
        $contArmed = @($contMap.Keys).Count
        if ($inspectMissed) {
            Write-DrainLog "RECREATE REFUSED ($Reason): docker inspect could not read container '$Container' (exit $LASTEXITCODE — absent, or docker itself failed) — cannot verify its armed cascades; nothing stopped (#372)."
            Write-DrainOutcome "refused" "${Reason}: container '$Container' unreadable by inspect — nothing stopped"
            return $false
        }
        if ($contArmed -gt 0 -and $envArmed -eq 0) {
            Write-DrainLog "RECREATE REFUSED ($Reason): -EnvFile '$EnvFile' carries no armed CLAUDISH_FAILOVER_* while container '$Container' has $contArmed — the recreate would wipe an armed state that exists nowhere on disk. Recover it with install-sidecar.ps1 -RebuildEnvFromContainer, then retry (#141)."
            Write-DrainOutcome "refused" "${Reason}: env file carries no armed cascade while container has $contArmed — nothing stopped"
            return $false
        }
        # #716 — the same-cardinality swap. A file that removes or REWRITES a
        # name the container carries ships an armed state nobody asked for,
        # while the count-based log line reads like a pass. Refuse by default;
        # -AllowCascadeChange is the deliberate-edit escape. A pure addition is
        # allowed — widening a cascade is not a gutting.
        $cascadeDiff = Compare-ArmedCascadeSets -ContainerMap $contMap -FileMap $envMap
        if (@($cascadeDiff.Removed).Count -gt 0 -or @($cascadeDiff.Changed).Count -gt 0) {
            $what = @()
            if (@($cascadeDiff.Removed).Count -gt 0) { $what += "removes $(@($cascadeDiff.Removed) -join ', ')" }
            if (@($cascadeDiff.Changed).Count -gt 0) { $what += "rewrites $(@($cascadeDiff.Changed) -join ', ')" }
            $whatText = $what -join '; '
            if (-not $AllowCascadeChange) {
                Write-DrainLog "RECREATE REFUSED ($Reason): -EnvFile '$EnvFile' $whatText against container '$Container' (both sides carry $contArmed armed cascade(s) — a same-cardinality swap passes a count comparison). Nothing was stopped. Re-run with -AllowCascadeChange if the edit is deliberate (#716)."
                Write-DrainOutcome "refused" "${Reason}: env file $whatText — nothing stopped"
                return $false
            }
            Write-DrainLog "RECREATE ($Reason): -AllowCascadeChange — -EnvFile '$EnvFile' $whatText against container '$Container' (names only; values are never logged, #716). Deliberate edit, proceeding."
        }
        if (@($cascadeDiff.Added).Count -gt 0) {
            Write-DrainLog "RECREATE ($Reason): -EnvFile '$EnvFile' ADDS $(@($cascadeDiff.Added) -join ', ') — a pure addition, allowed without -AllowCascadeChange (#716)"
        }

        # #1411 — the compose PROJECT the live container belongs to is a
        # label, and `docker compose up -d` is scoped to the directory it runs
        # in: a recreate from the WRONG clone creates a second project's
        # container (no local override, no that-project .env) instead of
        # replacing the running one. Measured on po-2026 (03/12): the
        # watchdog's checkout is D:\Dev\claudish while the container was
        # created from C:\dev\claudish — the override there carries the config
        # and capture binds, and its .env carries CLAUDISH_RELAY_UPSTREAM, so
        # recreating from D: would silently bring the seat back as a HUB with
        # no captures. The #141/#716 guards cannot see it: both env files
        # carry the same PROXY_KEY and the same (empty) cascade set.
        #
        # Rules: a label we could not READ is no signal — refuse, the #372
        # precedent; an EMPTY label is a container compose did not create —
        # nothing to compare, the guard stays out of the way; a different
        # path is a refusal that names both. Paths are normalized (relative
        # resolved, trailing separators dropped) and compared
        # case-insensitively, as Windows path equality is.
        #
        # The template carries NO double quote, deliberately: Windows
        # PowerShell 5.1 strips the embedded quotes when it hands a
        # single-quoted argument to a native exe, so `{{index .Config.Labels
        # "…"}}` reaches docker as `{{index .Config.Labels …}}` and dies with
        # `function "com" not defined` (exit 64) — MEASURED on the live seat
        # 04/12: the -Detach child (always powershell.exe) refused its first
        # real recreate while the same line was green under pwsh 7 and green
        # against the suite's docker shim (the shim matches on text, so it
        # never saw the stripped argv). `{{json .Config.Labels}}` survives
        # both interpreters (measured, exit 0 on 5.1.26100 and 7.6.10).
        $wdExit = 0
        $contComposeDir = ''
        $contService = ''
        $prevEapWd = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try {
            # @(): a silent CLI must leave the variable EMPTY, never a $null
            # that turns the .Trim() below into "method on a null-valued
            # expression" (a throw here would surface as OUTCOME exception,
            # not as the refusal this guard owes).
            $wdLines = @(docker inspect --format '{{json .Config.Labels}}' $Container 2>$null)
            $wdExit = $LASTEXITCODE
            if ($wdExit -eq 0 -and $wdLines.Count -gt 0) {
                $labelJson = ([string]$wdLines[0]).Trim()
                if (-not [string]::IsNullOrWhiteSpace($labelJson) -and $labelJson -ne 'null') {
                    try {
                        $labels = $labelJson | ConvertFrom-Json
                        $wd = $labels.PSObject.Properties['com.docker.compose.project.working_dir']
                        if ($null -ne $wd) { $contComposeDir = [string]$wd.Value }
                        # #1395 — the compose SERVICE comes out of the SAME
                        # read. The image probe needs it, and a second read of
                        # the same label block would be a second source of
                        # truth for one value (#1411's pin: one read).
                        $svcLabel = $labels.PSObject.Properties['com.docker.compose.service']
                        if ($null -ne $svcLabel) { $contService = [string]$svcLabel.Value }
                    } catch {
                        # Unparseable label block: the same "could not read"
                        # verdict as a failed inspect — never a silent no-op.
                        $wdExit = -1
                    }
                }
            }
        } finally { $ErrorActionPreference = $prevEapWd }
        if ($wdExit -ne 0) {
            Write-DrainLog "RECREATE REFUSED ($Reason): docker inspect could not read the compose project label of container '$Container' (exit $wdExit) — cannot verify the recreate targets the same compose project; nothing stopped (#1411)."
            Write-DrainOutcome "refused" "${Reason}: compose project label unreadable — nothing stopped"
            return $false
        }
        $contComposeDir = ([string]$contComposeDir).Trim()
        if (-not [string]::IsNullOrWhiteSpace($contComposeDir) -and -not [string]::IsNullOrWhiteSpace($ComposeDir)) {
            $effDir = [System.IO.Path]::GetFullPath($ComposeDir).TrimEnd('\', '/')
            $contDir = [System.IO.Path]::GetFullPath($contComposeDir).TrimEnd('\', '/')
            if ($effDir -ne $contDir) {
                Write-DrainLog "RECREATE REFUSED ($Reason): -ComposeDir '$ComposeDir' is not the compose project of container '$Container' (label com.docker.compose.project.working_dir = '$contComposeDir'). A recreate from another directory would create a SECOND compose project — without that project's override or .env — instead of replacing the running container. Nothing was stopped. Pass -ComposeDir '$contComposeDir' (#1411)."
                Write-DrainOutcome "refused" "${Reason}: -ComposeDir '$ComposeDir' != container project '$contComposeDir' — nothing stopped"
                return $false
            }
        }

        # #1395 — the IMAGE guard, in the same "before anything is stopped"
        # class as the two cascade guards above. A recreate deploys whatever
        # image compose resolves AT THAT MOMENT: the hub's pin lived only in
        # $env:COMPOSE_FILE (a .tmp/deploy-<tag>.yml), so a recreate launched
        # from a shell without that variable deployed
        # `claudish-claudish-proxy:latest` — a 09/11 build — and rolled the
        # hub back three weeks of server fixes (measured 03/12 14:21Z; same
        # signature 26/11). The drain script is the ONE instrument every lane
        # deploys with: a refusal here is shared by the fleet, where a rule
        # each lane must remember is not (measured twice on the same seat).
        # The probe asks compose itself, in this very shell — so it measures
        # the deploy intent, pin included, not a guess.
        #
        # It runs AFTER the #1411 project check on purpose (ai-01 CR, 04/12):
        # the probe asks compose in $ComposeDir, which is only a statement
        # about the container being replaced once that directory has been
        # proven to be the container's own compose project.
        #
        # -AllowImageChange is the deliberate-edit escape, like #716's.
        if ($AllowImageChange) {
            Write-DrainLog "RECREATE ($Reason): -AllowImageChange — the deployed image may differ from the running one (deliberate, #1395)."
        } else {
            $imgProbe = Get-DrainDeployImageProbe -Container $Container -EnvFile $EnvFile -ComposeDir $ComposeDir -Service $contService
            if (-not $imgProbe.Ok) {
                Write-DrainLog "RECREATE REFUSED ($Reason): $($imgProbe.Refusal). Nothing was stopped. Re-run with -AllowImageChange if the image change is deliberate (#1395)."
                Write-DrainOutcome "refused" "${Reason}: $($imgProbe.Refusal) — nothing stopped"
                return $false
            }
            Write-DrainLog "RECREATE ($Reason): image unchanged — compose would deploy '$($imgProbe.CandidateName)' (image $($imgProbe.CandidateId)), which is the image container '$Container' runs (#1395)"
        }

        # #233 AC2 — leftover-twin preflight, BEFORE anything is stopped. An
        # interrupted `compose up` leaves a `<id>_claudish-proxy` twin behind
        # (Created state); its name conflict then fails every later recreate
        # AFTER compose has stopped the old container — on 2026-09-23 each
        # retry was a fresh outage and recovery waited on the 15-min watchdog.
        # Refuse by default and name the exact removal command; auto-removal
        # only via -RemoveCreatedTwins and only for twins that never ran.
        # (The --format deliberately separates fields with a SPACE, not "|":
        # PowerShell does not quote a "|" argument when handing it to a .cmd
        # shim, and cmd.exe re-parses it as a pipe operator — measured while
        # building this suite's docker.cmd shim. The real docker.exe is
        # unaffected either way.)
        $twinLines = @()
        $prevEap2 = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try {
            $psLines = docker ps -a --filter "name=$Container" --format '{{.Names}} {{.State}}' 2>$null
            if ($LASTEXITCODE -eq 0 -and $psLines) {
                # Only compose's own temporary shape is a twin: `<ID[:12]>_<name>`.
                # The name filter is a substring match, so a container that
                # merely CONTAINS the target name must not be reported — the
                # refusal below prints `docker rm <it>` as the fix.
                $twinRe = '^[0-9a-f]{12}_' + [regex]::Escape($Container) + '$'
                $twinLines = @($psLines | Where-Object { $_ -and ((($_.Trim() -split '\s+')[0]) -match $twinRe) })
            }
        } finally { $ErrorActionPreference = $prevEap2 }
        if ($twinLines.Count -gt 0) {
            $createdTwins = @($twinLines | Where-Object { (($_.Trim() -split '\s+')[1] -eq 'created') })
            $nonCreatedTwins = @($twinLines | Where-Object { (($_.Trim() -split '\s+')[1] -ne 'created') })
            if ($RemoveCreatedTwins -and $nonCreatedTwins.Count -eq 0) {
                foreach ($t in $createdTwins) {
                    $tname = ($t.Trim() -split '\s+')[0]
                    # `$null =`: docker rm echoes the name on stdout. Uncaptured,
                    # it joins this function's output and a later `return $false`
                    # reaches the caller as @('<twin>', $false) — truthy, so the
                    # standalone form exited 0 on a failed deploy.
                    $null = docker rm $tname 2>$null
                    if ($LASTEXITCODE -ne 0) {
                        Write-DrainLog "RECREATE REFUSED ($Reason): could not remove twin '$tname' (docker rm exit $LASTEXITCODE) — nothing stopped"
                        Write-DrainOutcome "refused" "${Reason}: twin removal failed — nothing stopped"
                        return $false
                    }
                    Write-DrainLog "RECREATE ($Reason): removed Created-state twin '$tname' (-RemoveCreatedTwins — never ran, holds no state)"
                }
            } else {
                if ($RemoveCreatedTwins -and $nonCreatedTwins.Count -gt 0) {
                    Write-DrainLog "RECREATE REFUSED ($Reason): -RemoveCreatedTwins only covers Created-state twins; non-Created twin(s) present — refusing"
                }
                foreach ($t in $twinLines) {
                    $tparts = $t.Trim() -split '\s+'
                    Write-DrainLog "RECREATE REFUSED ($Reason): leftover twin '$($tparts[0])' (state=$($tparts[1])) — remove it first: docker rm $($tparts[0])"
                }
                Write-DrainOutcome "refused" "${Reason}: leftover twin(s) present — nothing stopped"
                return $false
            }
        }
        Write-DrainLog "RECREATE ($Reason): interpolating from -EnvFile '$EnvFile' (armed cascades: file=$envArmed container=$contArmed)"
    }

    # Resolve the probe URL per call, from the container actually being
    # drained (#110): an explicit -Url wins; otherwise the container's
    # published 3000/tcp mapping overrides the :3000 default. Without this,
    # a dot-sourced call draining a sidecar probed the URL bound at
    # dot-source time (the hub's) and silently skipped the drain phase.
    #
    # #1295 -- the probe is a LIST, not one address. The watchdog already
    # probes the door list (Get-ClaudishProbeCandidates); the drain read one
    # door, so on a seat whose loopback forwarder is wedged the watchdog saw
    # the LAN door and the drain read "no signal" and restarted UNDRAINED.
    # $probeDoors[0] is the same URL the single-door rule has always derived
    # (base-url host when present, else localhost), so every later use of
    # $Url is unchanged. The gate on an explicit -Url lives in
    # Get-ClaudishProbeDoors (its port must be this container's, #110).
    $explicitUrl = ''
    if ($PSBoundParameters.ContainsKey('Url')) { $explicitUrl = $Url }
    $probeDoors = @(Get-ClaudishProbeDoors -Container $Container -ExplicitUrl $explicitUrl -FallbackUrl $Url -ProbeHome $ProbeClaudishHome)
    if (-not $explicitUrl -and $probeDoors.Count -gt 0 -and $probeDoors[0] -ne $Url) {
        $Url = $probeDoors[0]
        Write-DrainLog "DRAIN: probe URL derived from container '$Container' -> $Url"
    }
    if ($probeDoors.Count -gt 1) {
        Write-DrainLog "DRAIN: probe doors for container '$Container' — $($probeDoors -join ', ') (first door that answers wins, #1295)"
    }

    # #1617 — the lag PRE-PASS: on a recreate only, BEFORE the drain wait and
    # unfrozen. Like the three guards above (#141, #716, #1395), this refusal
    # must not spend a drain: the lag is measured here, the bounded catch-up
    # runs here, and a lag still over -FailoverTickMaxLagMinutes refuses here
    # — with nothing stopped and no wait spent. A plain restart runs no
    # catch-up at all: its worst case must stay inside the watchdog's PT15M
    # ExecutionTimeLimit (observe + adaptive + grace + settle, #925), and a
    # restart keeps the container log anyway. The pre-gesture tick below
    # stays the single #368 round for every gesture; its own ask of the same
    # refusal can only catch a lag that GREW during the wait.
    $script:DrainFailoverLagAnnounced = $false
    $script:DrainFailoverTickCatchupRounds = 0
    if ($Recreate) {
        Invoke-DrainFailoverLagPrepass -CollectorPath $FailoverTickCollectorPath -Container $Container `
            -ClaudishHome $FreezeClaudishHome -Doors $probeDoors -TimeoutSec $FailoverTickTimeoutSec `
            -CatchupBudgetSec $FailoverTickCatchupBudgetSec -TaskName $FailoverTickTaskName
        $lagRefusal = Get-DrainFailoverLagRefusal -Recreate -MaxLagMinutes $FailoverTickMaxLagMinutes -TaskName $FailoverTickTaskName
        if ($lagRefusal) {
            if ($AllowFailoverLag) {
                $script:DrainFailoverLagAnnounced = $true
                Write-DrainLog "RECREATE ($Reason): -AllowFailoverLag — $lagRefusal The unread [Failover] range is lost deliberately (#1617)."
            } else {
                Write-DrainLog "RECREATE REFUSED ($Reason): $lagRefusal Nothing was stopped, and no drain wait was spent. Re-run with -AllowFailoverLag if the loss is deliberate (#1617)."
                Write-DrainOutcome "refused" "${Reason}: failover-events lag $([int]$script:DrainFailoverTickLag) min over threshold at the pre-pass — nothing stopped, no drain wait spent"
                return $false
            }
        }
    }

    # #925 — the quietest-moment phase must always get a window when the
    # zero wait gives up. With ObserveSec >= MaxWait the target was set on
    # the very last observe poll and the loop exited without a single
    # adaptive sample: the proactive path (MaxWait 300 = ObserveSec 300)
    # announced "waiting for a moment at or below that" and restarted the
    # same second at the cap — 4 cap-hit nights, 3 in a row, 6-10 streams
    # cut. Clamp the observe budget to half the total so both phases get a
    # real share, and LOG the clamp (a silent retune is undebuggable from
    # drain.log alone). Chosen over raising the watchdog's MaxWait: the
    # scheduled-task ExecutionTimeLimit (PT15M) and the drain budget move
    # together (2026-08-26 silent non-restart) — raising MaxWait to 600
    # would push worst case past the limit; the clamp leaves every budget
    # invariant untouched (worst case stays observe + adaptive + grace +
    # settle < PT15M) and fixes EVERY caller with ObserveSec >= MaxWait,
    # not just the watchdog. The hang path (MaxWait 120) gains the same
    # dip-picking at observe 60 — strictly earlier than the cap, never
    # later: $MaxWait still gates the loop.
    # #1466 — no clamp under -RequireZero: that mode has no quietest-moment
    # phase to give a window to. $ObserveSec plays no part in it at all —
    # the whole budget is the zero wait.
    if ($ObserveSec -ge $MaxWait -and $MaxWait -gt 0 -and -not $RequireZero) {
        $clampedObserve = [int]($MaxWait / 2)
        Write-DrainLog "DRAIN ($Reason): ObserveSec ${ObserveSec}s >= MaxWait ${MaxWait}s — clamping observe to ${clampedObserve}s so the quietest-moment phase gets a window (#925)"
        $ObserveSec = $clampedObserve
    }

    # #1265 — ONE read per turn, both counters from the same body. The reader
    # answers on 200 and on 503 "stalled" alike; $null alone is "no signal".
    # #1295 — the read walks every door (the watchdog's ordered list): only a
    # list that is silent from end to end is "no signal".
    $health = Get-ClaudishProxyHealthFromDoors -Doors $probeDoors
    if ($null -eq $health -and $MaxCut -gt 0) {
        # #1291 - no counter at all. Uncapped, this is the undrained restart
        # below; capped, the number that would be cut is unknown, and
        # "unknown" is not "below the cap".
        $script:DrainDeferral = [pscustomobject]@{ NoSignal = $true; Streams = 0; Pending = 0; Quietest = $null; Cap = $MaxCut; Waited = 0 }
        Write-DrainLog "RESTART DEFERRED ($Reason): no activeStreams signal from any door ($($probeDoors -join ', ')) for container '$Container' - an elective restart does not cut an unknown number of clients (cap $MaxCut, #1291) - nothing restarted"
        Write-DrainOutcome "deferred" "${Reason}: no /health signal, cap $MaxCut - nothing restarted"
        return $false
    }
    if ($null -eq $health -and $RequireZero) {
        # #1466 — no counter at all, so no zero was ever observed. The
        # default path below restarts undrained; this one does nothing: a
        # gesture bound "only on a zero" has no zero to stand on, and a
        # silent /health is not a quiet proxy.
        Write-DrainLog "RESTART ABORTED ($Reason): no activeStreams signal from any door ($($probeDoors -join ', ')) for container '$Container' — no true zero was observed, nothing restarted (-RequireZero, #1466)"
        Write-DrainOutcome "aborted" "${Reason}: no /health signal from any door — no zero observed, nothing restarted"
        return $false
    }
    if ($null -eq $health) {
        Write-DrainLog "RESTART ($Reason): no activeStreams signal from any door ($($probeDoors -join ', ')) for container '$Container' (wrong port? proxy down? image predates #37?) — restarting without drain"
    } else {
        $active = $health.ActiveStreams
        $pending = $health.PendingRequests
        $stalledSaid = $false
        if ($health.Status -eq 'stalled') {
            # The proxy is stalled: streams are in flight and none has
            # progressed for the threshold. Its 503 carries the counters, so
            # the drain drains -- it does not take the 503 for a dead proxy.
            $stalledSaid = $true
            Write-DrainLog "RESTART ($Reason): proxy reports status=stalled (activeStreams=$active, pendingRequests=$pending) — its 503 carries the counters, draining as usual"
        }
        $initial = $active
        $waited = 0
        $seenMin = $active
        # -1 = still observing. Once set, it is the count we are willing to cut.
        $target = -1
        $sinceRelax = 0
        # #1310 point 2 — the wait budget is WALL TIME, not a poll count.
        # $waited counts $PollSec per poll, which UNDER-counts: a silent door
        # costs up to 5 s per read, so a 300 s budget could run 150 polls x
        # (2 s sleep + 5 s read) = 1050 s — past the PT15M ExecutionTimeLimit
        # #925 treats as an invariant. The stopwatch is the authority; $waited
        # stays the NOMINAL counter the log lines have always carried.
        # $wallLimit = $MaxWait + one poll interval + one read timeout: the
        # grace covers the read that was in flight when the nominal budget
        # expired, so a slow door cannot stretch the wait past the budget +
        # ONE read (it used to stretch it past budget x (1 + read/PollSec)).
        # The read timeout is the 5 s of Get-ClaudishProxyHealth.
        $drainClock = [System.Diagnostics.Stopwatch]::StartNew()
        $wallLimit = $MaxWait + $PollSec + 5
        while ($waited -lt $MaxWait -and $drainClock.Elapsed.TotalSeconds -lt $wallLimit) {
            if ($target -lt 0) {
                # Strict phase — the TRUE zero is the only zero: nothing
                # streaming AND nothing awaiting its first byte. Either
                # counter alone is not a zero (#1262): a pending request has
                # no SSE response yet, so it is invisible in activeStreams,
                # and a restart taken there cuts a client that never got
                # a single byte served.
                if ($active -le 0 -and $pending -le 0) { break }
            } else {
                # Give-up phase — the quietest-moment contract is UNCHANGED
                # (a moment at or below the quietest stream count): the
                # give-up is an explicit decision to accept cutting clients,
                # and it fires at the same instant as before. The clients
                # still awaiting their first byte are NAMED in the final
                # log below, so the cut is never silent.
                if ($active -le $target) { break }
            }

            Start-Sleep -Seconds $PollSec
            $waited += $PollSec
            $sinceRelax += $PollSec
            $health = Get-ClaudishProxyHealthFromDoors -Doors $probeDoors
            if ($null -eq $health) {
                if ($MaxCut -gt 0) {
                    # #1291 - the counter went away mid-drain. Same rule as
                    # the first read: an elective restart cuts nothing it
                    # cannot count.
                    $script:DrainDeferral = [pscustomobject]@{ NoSignal = $true; Streams = 0; Pending = 0; Quietest = $seenMin; Cap = $MaxCut; Waited = $waited }
                    # #1541 - one wall reading for both lines: the nominal
                    # waited counter under-counts a slow door (#1310), so
                    # the terminal line names the clock too.
                    $lostWallTag = " (wall $([int][math]::Floor($drainClock.Elapsed.TotalSeconds))s)"
                    Write-DrainLog "RESTART DEFERRED ($Reason): lost the activeStreams signal after ${waited}s - an elective restart does not cut an unknown number of clients (cap $MaxCut, #1291) - nothing restarted$lostWallTag"
                    Write-DrainOutcome "deferred" "${Reason}: /health signal lost after ${waited}s, cap $MaxCut - nothing restarted" $lostWallTag
                    return $false
                }
                if ($RequireZero) {
                    # #1466 — the counters went away mid-wait: from here on
                    # nobody can say whether a zero came (a zero seen BEFORE
                    # the loss would already have ended the wait). The
                    # default path proceeds, below; this one stops.
                    # #1541 - the same wall tag on the terminal line.
                    $lostWallTag = " (wall $([int][math]::Floor($drainClock.Elapsed.TotalSeconds))s)"
                    Write-DrainLog "RESTART ABORTED ($Reason): lost the activeStreams signal after ${waited}s — every door silent ($($probeDoors -join ', ')) — no true zero was observed, nothing restarted (-RequireZero, #1466)$lostWallTag"
                    Write-DrainOutcome "aborted" "${Reason}: /health signal lost after ${waited}s — no zero observed, nothing restarted" $lostWallTag
                    return $false
                }
                Write-DrainLog "RESTART ($Reason): lost the activeStreams signal after ${waited}s — every door silent ($($probeDoors -join ', ')) — proceeding (wall $([int][math]::Floor($drainClock.Elapsed.TotalSeconds))s)"
                $active = $null
                break
            }
            $active = $health.ActiveStreams
            $pending = $health.PendingRequests
            if (-not $stalledSaid -and $health.Status -eq 'stalled') {
                # Said once per drain, not once per poll.
                $stalledSaid = $true
                Write-DrainLog "RESTART ($Reason): proxy reports status=stalled after ${waited}s (activeStreams=$active, pendingRequests=$pending) — its 503 carries the counters, draining as usual"
            }
            if ($active -lt $seenMin) { $seenMin = $active }

            if ($RequireZero) {
                # #1466 — the strict phase for the WHOLE budget: there is no
                # quietest-moment give-up and no relax. A true zero ends the
                # wait right here, BEFORE the loop's own bound is asked
                # again, so a zero read on the very last poll counts. No
                # zero means the budget ends the loop, and what follows it
                # is the abort below.
                if ($active -le 0 -and $pending -le 0) { break }
            } elseif ($target -lt 0) {
                if ($waited -ge $ObserveSec) {
                    $target = $seenMin
                    $sinceRelax = 0
                    $pendingNote = ''
                    if ($pending -gt 0) { $pendingNote = " ($pending client(s) still awaiting their first byte)" }
                    Write-DrainLog "RESTART ($Reason): no zero within ${ObserveSec}s — giving up the zero wait, quietest was $seenMin stream(s)$pendingNote; waiting for a moment at or below that"
                }
            } elseif ($sinceRelax -ge $RelaxSec) {
                # Missed it. Relax by one so the wait ends on a chosen moment
                # rather than on the cap. Relaxing slowly is what pays: at one
                # step per poll the target outran the hub and the gain vanished
                # (4.67 vs 3.65 mean, replaying the 906 real samples).
                $target++
                $sinceRelax = 0
            }
        }
        # #1310 point 2 — the clock, not the poll count, ended the wait. The
        # nominal counter is kept for the log lines (it is what they have
        # always carried); the wall clock is what BOUNDS the wait.
        $wallSec = [int][math]::Floor($drainClock.Elapsed.TotalSeconds)
        $wallTag = " (wall ${wallSec}s)"
        if ($drainClock.Elapsed.TotalSeconds -ge $wallLimit -and $waited -lt $MaxWait) {
            # The clock ran out before the poll count did: a read cost more
            # than its poll interval (a silent door costs up to 5 s per read).
            Write-DrainLog "DRAIN ($Reason): wall-clock budget reached at ${wallSec}s (${waited} nominal poll(s) of $MaxWait) - a read cost more than its poll interval, the wait stops on the clock (#1310 point 2)"
        }
        if ($RequireZero) {
            # #1466 — the wait is over. It ended on a true-zero sample (the
            # loop broke on one) or on the budget ($MaxWait, or the wall
            # clock, #1310) with no zero: the LAST SAMPLE tells which — never
            # a flag, a poll count or a relaxed target. No zero: no gesture
            # at all. Nothing was armed yet (the admission freeze is taken
            # after the wait, below), so there is nothing to release either.
            # The predicate is the loop's own, on the sample it ended with.
            if (-not ($active -le 0 -and $pending -le 0)) {
                $pendingNote = ''
                if ($pending -gt 0) { $pendingNote = " + $pending client(s) awaiting their first byte" }
                Write-DrainLog "RESTART ABORTED ($Reason): started at $initial stream(s), waited ${waited}s, no true zero — quietest was $seenMin stream(s)$pendingNote — nothing restarted (-RequireZero, #1466)$wallTag"
                # #1541 - $wallTag on the terminal line: "within ${waited}s"
                # is the NOMINAL poll count, $wallSec the clock that ended
                # the wait (#1310). The two differ on a slow door.
                Write-DrainOutcome "aborted" "${Reason}: no zero within ${waited}s, quietest was $seenMin stream(s) — nothing restarted" $wallTag
                return $false
            }
        }
        # Decision instant: loop exit. Instrumented 2026-08-25 per the replay
        # study (msg 14:41/14:47) — the decision->action delay d dominates the
        # zero-loss rate (5.9s mean lulls), so we measure it instead of
        # inferring it: script share exactly, Docker share bounded.
        $decisionAt = Get-Date
        $decisionCount = $active
        # #1295 — the count line names the door that answered, so drain.log
        # says which address served the signal (the AC's whole point: a
        # "no signal" on one door and a count on another must never read the
        # same afterwards). Guarded by property existence: the suite shadows
        # the reader with a stub that carries no Door (Set-StrictMode-safe).
        $servedBy = ''
        if ($null -ne $health -and $null -ne $health.PSObject.Properties['Door']) {
            $servedBy = " via $($health.Door)"
        }
        $cutTotal = 0
        if ($null -ne $active) { $cutTotal = [int]$active + [int]$pending }
        if ($MaxCut -gt 0 -and $cutTotal -gt $MaxCut) {
            # #1291 - the give-up rule accepts cutting clients; an ELECTIVE
            # restart has no reason to. Measured on what THIS restart would
            # cut at the decision instant, not on the quietest sample: the
            # relaxed target may sit above it. Nothing is stopped - the caller
            # decides what a deferral means for it.
            $script:DrainDeferral = [pscustomobject]@{ NoSignal = $false; Streams = [int]$active; Pending = [int]$pending; Quietest = $seenMin; Cap = $MaxCut; Waited = $waited }
            $pendingCut = ''
            if ([int]$pending -gt 0) { $pendingCut = " + $pending client(s) awaiting their first byte" }
            Write-DrainLog "RESTART DEFERRED ($Reason): waited ${waited}s, $active stream(s)$pendingCut in flight - above the cap of $MaxCut (#1291) - nothing restarted (quietest seen: $seenMin)$wallTag"
            Write-DrainOutcome "deferred" "${Reason}: would cut $cutTotal client(s), cap $MaxCut - nothing restarted"
            return $false
        }
        # For the caller's record (#1321): what this gesture cuts.
        $script:DrainCutClients = if ($null -ne $active) { $cutTotal } else { $null }
        # #1709 — under -RequireZero the "no client interrupted" sentence is
        # withheld from this instant ('' = nothing withheld) and written at
        # the pre-verb sample instead; the else branch below says why.
        $zeroClaim = ''
        if ($null -eq $active) {
            # signal lost mid-drain; already logged
        } elseif ($active -gt 0) {
            Write-DrainLog "RESTART ($Reason): started at $initial stream(s), waited ${waited}s, restarting at $active in flight (quietest seen: $seenMin)$servedBy. Those $active clients will see 'Connection lost mid-response'.$wallTag"
        } elseif ($pending -gt 0) {
            # No stream was cut — but a client was waiting for its FIRST
            # byte: it sees 'Connection lost' with nothing served (#1262).
            # Naming it is the whole point: "0 in flight" would be a lie.
            Write-DrainLog "RESTART ($Reason): started at $initial stream(s), waited ${waited}s, 0 stream(s) but $pending client(s) awaiting their first byte$servedBy — those will see 'Connection lost' with nothing served."
        } else {
            # #1709 — under -RequireZero this sentence is a claim about the
            # GESTURE, and at the decision instant the gesture is still two
            # gates away: the action sample (#1541), then the pre-verb sample
            # below. Measured 13/12 on ai-01: 0 here and 0 at the action
            # sample, a client admitted 1.4 s later during the #368 tick, the
            # verb 4 s after that — and this line in the journal of a run
            # that cut its stream. Under the switch the line is written only
            # once the pre-verb sample is a zero too. Without the switch
            # nothing moves: the drain always lands, and the line stays the
            # wait's own summary, where it always stood.
            if ($RequireZero) {
                $zeroClaim = "RESTART ($Reason): started at $initial stream(s), waited ${waited}s, 0 in flight$servedBy — no client interrupted"
            } else {
                Write-DrainLog "RESTART ($Reason): started at $initial stream(s), waited ${waited}s, 0 in flight$servedBy — no client interrupted"
            }
        }
    }

    # Latency probe: last sample + clock just before the SIGTERM window.
    # decision->action (script share of d) is exact; the docker restart
    # brackets below bound the SIGTERM window (docker share of d).
    $preHealth = $null
    if ($null -ne $decisionCount) {
        # #1295 — same door list as the decision read, or the two would
        # measure different proxies on a seat with a wedged loopback.
        $preHealth = Get-ClaudishProxyHealthFromDoors -Doors $probeDoors
        $preRestartCount = if ($null -ne $preHealth) { $preHealth.ActiveStreams } else { $null }
        $preRestartAt = Get-Date
        $scriptDelayMs = [int](($preRestartAt - $decisionAt).TotalMilliseconds)
        Write-DrainLog "RESTART ($Reason): decision->action ${scriptDelayMs}ms; streams at decision $decisionCount, at action $($preRestartCount)"
        if ($RequireZero) {
            # #1541 — the action sample is a SECOND gate, not only a
            # measurement. "Only on a zero" is asked of the wait AND of the
            # instant the gesture is about to happen: a client admitted
            # between the decision read and this one (measured by po-2026: 0
            # at decision, 6 at action — and the gesture landed) is exactly
            # what that consent exists to refuse. The predicate is the wait's
            # own (#1262): a client awaiting its first byte is not a zero
            # either. Same abort as #1466 — the standalone form exits 2 on
            # it — and nothing was armed yet: the admission freeze is taken
            # below, so there is none to release.
            # A SILENT action sample aborts too: the wait's own lost-signal
            # branch does not read a dead door as a zero, and this is the
            # same ask. A single last refusal, milliseconds after a zero was
            # read, is not worth a cut nobody can see (the #1466 first-read
            # abort is the same rule).
            # NOT decided here, on purpose: a client admitted AFTER this
            # sample, during the tick below (on a consenting seat the freeze
            # shuts that window; elsewhere it stays open for the tick's
            # length) is the pre-verb sample's, read right before the verb
            # (#1709 — measured 13/12: a client admitted 1.4 s after a zero
            # read here, the verb 4 s later).
            $actionSilent = $null -eq $preHealth
            $actionActive = $null
            $actionPending = $null
            if (-not $actionSilent) {
                $actionActive = $preHealth.ActiveStreams
                $actionPending = $preHealth.PendingRequests
            }
            if ($actionSilent -or -not ($actionActive -le 0 -and $actionPending -le 0)) {
                $pendingNote = ''
                if ($null -ne $actionPending -and $actionPending -gt 0) { $pendingNote = " + $actionPending client(s) awaiting their first byte" }
                if ($actionSilent) {
                    Write-DrainLog "RESTART ABORTED ($Reason): waited ${waited}s for a true zero, read $decisionCount at decision — the action sample came back silent (no door answered: $($probeDoors -join ', ')) — nothing restarted (-RequireZero, #1541)$wallTag"
                    Write-DrainOutcome "aborted" "${Reason}: zero at decision, no /health signal at action — nothing restarted" $wallTag
                } else {
                    Write-DrainLog "RESTART ABORTED ($Reason): waited ${waited}s for a true zero, read $decisionCount at decision — the action sample read $actionActive stream(s)$pendingNote — nothing restarted (-RequireZero, #1541)$wallTag"
                    Write-DrainOutcome "aborted" "${Reason}: zero at decision, $actionActive stream(s) at action$pendingNote — nothing restarted" $wallTag
                }
                # #1321 - "what this gesture cuts" is unset when there is no
                # gesture (the decision instant above wrote the zero it read).
                $script:DrainCutClients = $null
                return $false
            }
        }
    }
    # #306 — opt-in admission freeze for the gesture window: new admissions
    # get 503 + Retry-After from the proxy while the restart runs. Consent-
    # gated (drain-freeze.enabled, token 'enabled'): a machine that never
    # opted in freezes nothing. Cleared by the WRAPPER's finally on every
    # exit; the proxy's own 900 s mtime expiry is the crashed-drain backstop.
    $script:DrainFreezeArmed = Enable-DrainAdmissionFreeze -ClaudishHome $FreezeClaudishHome
    $script:DrainFreezeConfirmed = $false
    if ($script:DrainFreezeArmed) {
        $script:DrainFreezeAt = Get-Date
        # #306 review — the FREEZE line must attest what the PROXY saw. The
        # flag we wrote lives in the drain's home; the proxy reads it through
        # the container's mount, and the two can differ (three independent
        # settings) or a VM clock skew can expire the flag on sight. Ask the
        # proxy itself, once, right here: on "flag" the window below is real;
        # anything else is recorded as NOT HONORED and the gesture carries on
        # unfrozen — exactly as today without consent. Never abort the restart
        # over it: an unfrozen restart is the status quo ante, not an outage.
        $proxyFreezeState = Get-DrainFreezeProxyState -Url $Url -Doors $probeDoors
        if ($proxyFreezeState -eq 'flag') {
            $script:DrainFreezeConfirmed = $true
            Write-DrainLog "FREEZE armed — proxy confirms"
        } else {
            $shown = if ($null -ne $proxyFreezeState) { $proxyFreezeState } else { 'no-signal' }
            # absent = the proxy ANSWERED but publishes no admissionFreeze —
            # a pre-#306 image, i.e. the very first freeze-capable recreate
            # on each machine. Mount mismatch is not the suspect there.
            $hint = if ($shown -eq 'absent') { 'proxy predates #306 — freeze takes effect on the NEXT deploy' } else { 'drain home and container mount differ?' }
            Write-DrainLog "FREEZE NOT HONORED (proxy=$shown) — $hint"
        }
    }

    # #368 — pre-gesture failover-events tick: the OLD container's log is
    # about to die (a recreate destroys it) or its failover state to reset
    # (any restart); persist the final markers first. Runs AFTER the freeze
    # arming so new admissions are already gated while the tick runs, and its
    # default 120 s bound fits the proxy's 900 s freeze expiry. Never blocks
    # the gesture — see Invoke-DrainFailoverEventsTick's own bounds.
    # #422 CR — normalize localhost -> 127.0.0.1 so a :3000 seat stays on the
    # collector's OWN default host. The derived $Url's host is the door list's
    # first host (base-url.txt, else localhost), while the collector defaults
    # to 127.0.0.1 — under
    # PS 5.1 localhost may resolve ::1 first (the wslrelay shape: ::1 listens
    # but is wedged while 127.0.0.1 serves), which is the very failure #422
    # fixes, reintroduced on the port that was exempt. An explicit non-localhost
    # -Url (LAN host) passes through unchanged.
    # #1310 - the tick takes ONE url, so it gets the door that last ANSWERED,
    # not the first of the list: on a seat whose loopback is dead and whose
    # LAN address serves, the first door gave the collector a url nothing
    # listens on. It reuses a document the drain has ALREADY read (the
    # pre-gesture sample, else the last drain sample) - no extra /health read
    # (#1265 pins one read per turn). No document read: the derived url.
    $tickDoor = $Url
    foreach ($readDoc in @($preHealth, $health)) {
        if ($null -ne $readDoc -and $null -ne $readDoc.PSObject.Properties['Door'] -and $readDoc.Door) {
            $tickDoor = [string]$readDoc.Door
            break
        }
    }
    $tickHealthUrl = "$tickDoor/health" -replace '^http://localhost:', 'http://127.0.0.1:'
    Invoke-DrainFailoverEventsTick -CollectorPath $FailoverTickCollectorPath -Container $Container `
        -ClaudishHome $FreezeClaudishHome -TimeoutSec $FailoverTickTimeoutSec -HealthUrl $tickHealthUrl `
        -TaskName $FailoverTickTaskName

    # #1617 — the lag refusal, asked a SECOND time here, inside the freeze
    # window and BEFORE the verb: "nothing stopped" is literal — the drain
    # wait cut no client, the gesture has not run, and the freeze the wrapper
    # clears on every exit covers this return. The pre-pass already refused
    # (or announced) every lag that was over the threshold before the wait,
    # so this one fires only on a lag that GREW past it during the wait: a
    # seat whose collector task does not run between two drains (the third
    # shape, named in the line). Same predicate, same wording, same switches.
    $lagRefusal = Get-DrainFailoverLagRefusal -Recreate:$Recreate -MaxLagMinutes $FailoverTickMaxLagMinutes -TaskName $FailoverTickTaskName
    if ($lagRefusal) {
        if ($AllowFailoverLag) {
            # Said once per run: the pre-pass already announced this loss.
            if (-not $script:DrainFailoverLagAnnounced) {
                Write-DrainLog "RECREATE ($Reason): -AllowFailoverLag — $lagRefusal The unread [Failover] range is lost deliberately (#1617)."
            }
        } else {
            Write-DrainLog "RECREATE REFUSED ($Reason): $lagRefusal The pre-pass measured this lag under the threshold; it grew past it during the drain wait. Nothing was stopped. Re-run with -AllowFailoverLag if the loss is deliberate (#1617)."
            Write-DrainOutcome "refused" "${Reason}: failover-events lag $([int]$script:DrainFailoverTickLag) min over threshold at the pre-gesture tick — nothing stopped"
            return $false
        }
    }

    $restartAt = Get-Date
    # No-op detection is CLOCK-FREE (review 2026-10-22): this StartedAt and the
    # one read after the verb both come from the Docker daemon, so a drift
    # between the WSL2 VM clock and the Windows host clock cancels — a genuine
    # restart can never read as a no-op because the VM lags.
    $prevEapNoOpBefore = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $startedAtBeforeRaw = [string](@(docker inspect --format '{{.State.StartedAt}}' $Container 2>$null) | Select-Object -First 1)
    } finally { $ErrorActionPreference = $prevEapNoOpBefore }
    if ($RequireZero) {
        # #1709 — the pre-verb sample: a THIRD gate, the same ask as #1541's,
        # asked one last time right before the verb. Between the action sample
        # and this point the drain arms the freeze, runs the #368 tick
        # (bounded by -FailoverTickTimeoutSec, 120 s at the default) and asks
        # the #1617 lag refusal — and on a seat without the admission freeze
        # nothing in there stops an admission. Measured 13/12 on ai-01
        # (sidecar, no-consent): the action sample read 0, a client was
        # admitted 1.4 s later during the tick, the verb landed 4 s after
        # that and cut its stream 33 s in — under a journal line that said
        # "no client interrupted". This closes the window #1541 left open on
        # purpose. What stays open is the milliseconds between this read and
        # the verb: the runbook says so, it does not promise a zero.
        # Same predicate as the action sample, the wait's own (#1262): a
        # stream or a client awaiting its first byte is not a zero, and a
        # SILENT sample aborts too (a dead door is not a zero). Same abort
        # family — hence the same exit 2 for the standalone form.
        # Unlike the action sample this gate sits AFTER the freeze is armed:
        # on a consenting seat the flag is on disk when the abort returns,
        # and the wrapper's finally releases it, exactly as it does for the
        # #1617 refusal right above. That refusal keeps precedence: a
        # recreate that would lose markers refuses before paying this read.
        # #1265 (ONE read per turn) is carried on purpose, not slipped past:
        # the default drain pays no pre-verb read (its count is pinned where
        # it always was); under -RequireZero the gesture costs ONE read more
        # than before — this one, counted in the suite.
        # Read AFTER the no-op bracket's StartedAt reading, so that only the
        # verb's own invocation separates the sample from the gesture. The
        # bracket now spans this read: a container restarted by someone else
        # during it would read as this verb's own restart — the exposure the
        # reading already had for the milliseconds up to the verb, widened by
        # one /health read, against a cut window widened by a whole
        # `docker inspect` call were the order the other way.
        $verbHealth = Get-ClaudishProxyHealthFromDoors -Doors $probeDoors
        $verbSampleAt = Get-Date
        $verbSilent = $null -eq $verbHealth
        $verbActive = $null
        $verbPending = $null
        if (-not $verbSilent) {
            $verbActive = $verbHealth.ActiveStreams
            $verbPending = $verbHealth.PendingRequests
        }
        $verbShown = if ($verbSilent) { 'no-signal' } else { $verbActive }
        # How long the window between the two gates stayed open — the tick's
        # seconds here, not the decision->action milliseconds.
        $verbDelayMs = [int](($verbSampleAt - $preRestartAt).TotalMilliseconds)
        Write-DrainLog "RESTART ($Reason): action->verb ${verbDelayMs}ms; streams at decision $decisionCount, at action $($preRestartCount), right before the verb $verbShown"
        if ($verbSilent -or -not ($verbActive -le 0 -and $verbPending -le 0)) {
            $pendingNote = ''
            if ($null -ne $verbPending -and $verbPending -gt 0) { $pendingNote = " + $verbPending client(s) awaiting their first byte" }
            if ($verbSilent) {
                Write-DrainLog "RESTART ABORTED ($Reason): waited ${waited}s for a true zero, read $decisionCount at decision and $($preRestartCount) at action — the pre-verb sample came back silent (no door answered: $($probeDoors -join ', ')) — nothing restarted (-RequireZero, #1709)$wallTag"
                Write-DrainOutcome "aborted" "${Reason}: zero at decision and at action, no /health signal right before the verb — nothing restarted" $wallTag
            } else {
                Write-DrainLog "RESTART ABORTED ($Reason): waited ${waited}s for a true zero, read $decisionCount at decision and $($preRestartCount) at action — the pre-verb sample read $verbActive stream(s)$pendingNote — nothing restarted (-RequireZero, #1709)$wallTag"
                Write-DrainOutcome "aborted" "${Reason}: zero at decision and at action, $verbActive stream(s) right before the verb$pendingNote — nothing restarted" $wallTag
            }
            # #1321 — no gesture: what it cuts is unset, as for the #1541 abort.
            $script:DrainCutClients = $null
            return $false
        }
        # The sentence the decision instant withheld under the switch: three
        # readings stand behind it now — decision, action, and this one.
        if ($zeroClaim) { Write-DrainLog $zeroClaim }
    }
    # -t must match stop_grace_period (120s, docker-compose.yml): the CLI flag
    # governs how long Docker waits between SIGTERM and SIGKILL, and without it
    # a docker-daemon default (10s) can truncate the graceful window #57 added.
    if ($Recreate) {
        Push-Location $ComposeDir
        try {
            $envArgs = @()
            if ($EnvFile) { $envArgs = @("--env-file", $EnvFile) }
            # #257 — under PS 5.1 with EAP 'Stop' in the caller's scope, compose
            # stderr lines become ErrorRecords and the 2>&1 pipeline terminates
            # with a RemoteException AFTER a successful recreate (hub, twice on
            # 2026-09-25): the post-restart /health attestation is skipped.
            $prevEap = $ErrorActionPreference
            $ErrorActionPreference = 'Continue'
            try {
                docker compose @envArgs up -d --timeout 120 2>&1 | ForEach-Object { Write-DrainLog "RECREATE ($Reason): $_" }
                $code = $LASTEXITCODE
            } finally { $ErrorActionPreference = $prevEap }
        } finally { Pop-Location }
        if ($code -ne 0) {
            Write-DrainLog "RECREATE ($Reason): docker compose up -d FAILED (exit $code) in $ComposeDir"
            # #233 AC1 — rollback. compose may already have stopped the old
            # container before failing (name conflict 2026-09-23, killed
            # caller). A failed deploy must leave the hub SERVING the previous
            # image, never stopped: recovery time otherwise falls to the
            # 15-min watchdog or a human.
            $rollback = Invoke-DrainRollback -Reason $Reason -Container $Container -Url $Url -Doors $probeDoors
            if ($rollback -eq 'started') {
                Write-DrainOutcome "failed" "${Reason}: compose exit $code — ROLLBACK started, hub serving previous image"
            } elseif ($rollback -eq 'already-running') {
                Write-DrainOutcome "failed" "${Reason}: compose exit $code — container still running, no rollback needed"
            } elseif ($rollback -eq 'start-failed') {
                Write-DrainOutcome "failed" "${Reason}: compose exit $code — ROLLBACK FAILED, container stopped: manual 'docker start $Container' needed"
            } else {
                Write-DrainOutcome "failed" "${Reason}: compose exit $code — rollback indeterminate ($rollback), verify container state by hand"
            }
            return $false
        }
        # #257 — `-Recreate` never builds: compose deploys whatever image it
        # already has, and a stale image deployed silently (2026-09-25, first
        # pass recreated on a 24 h-old image). Recording the deployed image's
        # build timestamp makes that visible in drain.log at attest time.
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try {
            # Capture BEFORE selecting: piping a native command into
            # `Select-Object -First` stops the pipeline early and kills the
            # process, and 5.1 then reports $LASTEXITCODE = -1 — the guard below
            # swallowed every attestation on the hub (measured 2026-09-25: two
            # recreates, zero 'deployed image' lines).
            $inspectOut = @(docker inspect --format '{{.Image}}' $Container 2>$null)
            $inspectCode = $LASTEXITCODE
            $imgSha = [string]($inspectOut | Select-Object -First 1)
            if ($inspectCode -eq 0 -and $imgSha) {
                $imgCreated = [string](@(docker image inspect --format '{{.Created}}' $imgSha 2>$null) | Select-Object -First 1)
                if ($imgSha.Length -ge 19) { $imgSha = $imgSha.Substring(7, 12) }
                Write-DrainLog "RECREATE ($Reason): deployed image ${imgSha} created ${imgCreated}"
            }
        } finally { $ErrorActionPreference = $prevEap }
        $verb = "docker compose up -d"
    } else {
        $null = docker restart -t 120 $Container 2>$null   # echoes the name; keep the result a single bool
        if ($LASTEXITCODE -ne 0) {
            Write-DrainLog "RESTART ($Reason): docker restart $Container FAILED (exit $LASTEXITCODE)"
            Write-DrainOutcome "failed" "${Reason}: docker restart exit $LASTEXITCODE"
            return $false
        }
        $verb = "docker restart"
    }
    $restartDoneAt = Get-Date
    $restartSecs = [int](($restartDoneAt - $restartAt).TotalSeconds)
    Write-DrainLog "RESTART ($Reason): $verb returned in ${restartSecs}s — SIGTERM delivered within this window"

    # No-op detection (measured 2026-10-22 01:27Z, hub; clock-free since the
    # 22/10 review): `-Recreate` runs `docker compose up -d`, which returns 0
    # WITHOUT touching the container when the compose file did not change —
    # and a config-only edit lives in a bind mount, which compose never
    # compares. That run wrote `OUTCOME success` while the process still held
    # the OLD config (StartedAt 7 h old, uptimeSec 25741, and the inbound key
    # it was meant to activate answered 401). A false success on a config
    # change is worse than a failure: nobody retries it. Docker stamps
    # `.State.StartedAt` at the current run's start, so identity between the
    # reading taken just before the verb and this one is the cheapest honest
    # instrument — same daemon clock on both sides, so no VM/host drift can
    # fake a verdict.
    $prevEapNoOp = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $startedAtAfterRaw = [string](@(docker inspect --format '{{.State.StartedAt}}' $Container 2>$null) | Select-Object -First 1)
    } finally { $ErrorActionPreference = $prevEapNoOp }
    $noOp = Test-ClaudishRestartWasNoOp -StartedAtBeforeRaw $startedAtBeforeRaw -StartedAtAfterRaw $startedAtAfterRaw
    if ($noOp -eq $true) {
        Write-DrainLog "RESTART ($Reason): $verb was a NO-OP — container StartedAt is unchanged before and after the gesture ('$startedAtAfterRaw'); the container was not restarted"
        Write-DrainOutcome "no-op" "${Reason}: $verb left the container untouched (StartedAt '$startedAtAfterRaw' identical before and after) — a config-only change in a bind mount is invisible to compose; use a plain drained 'docker restart' (no -Recreate), or make the compose file change"
        return $false
    }
    Start-Sleep -Seconds 20

    $afterHealth = Get-ClaudishProxyHealthFromDoors -Doors $probeDoors
    $after = if ($null -ne $afterHealth) { $afterHealth.ActiveStreams } else { $null }
    if ($null -eq $after) {
        Write-DrainLog "RESTART ($Reason): container restarted, but /health not answering yet after 20s (every door silent: $($probeDoors -join ', '))"
        Write-DrainOutcome "success" "${Reason}: $verb returned; /health not answering yet after 20s"
    } else {
        Write-DrainLog "RESTART ($Reason): container restarted, /health answering (activeStreams=$after, door $($afterHealth.Door))"
        Write-DrainOutcome "success" "${Reason}: $verb returned; /health answering (activeStreams=$after)"
    }
    # #1321 (CR) - set ONLY here, on the impl's one success return, so a caller
    # journals "performed" for a restart that happened and for nothing else.
    # Cleared on every wrapper entry, like the deferral and the cut count.
    $script:DrainPerformed = $true
    return $true
}

function Invoke-ClaudishDrainedRestart {
    <#
        #233 AC3 public wrapper. Every exit of the implementation writes a
        terminal OUTCOME line; this wrapper guarantees the exception path too
        — an unhandled throw now logs its outcome instead of dying with the
        same log shape as the interrupted 09:35Z run.
    #>
    param(
        [string]$Reason = "unspecified",
        [string]$Container = $ContainerName,
        [string]$Url = $ProxyUrl,
        [int]$MaxWait = $MaxWaitSec,
        [int]$ObserveSec = 300,
        [int]$RelaxSec = 30,
        [int]$PollSec = 2,
        [switch]$Recreate,
        [string]$EnvFile = "",
        [string]$ComposeDir = (Split-Path -Parent $PSScriptRoot),
        [string]$FreezeClaudishHome = $ClaudishHome,
        # #1295 — forwarded to the impl; see its own comment.
        [string]$ProbeClaudishHome = $ClaudishHome,
        [switch]$RemoveCreatedTwins,
        # #716 — forwarded to the impl; the guard's deliberate-edit escape.
        [switch]$AllowCascadeChange,
        # #1395 — forwarded to the impl; the image guard's deliberate escape.
        [switch]$AllowImageChange,
        # #1466 — forwarded to the impl: "only on a zero".
        [switch]$RequireZero,
        # #368 — forwarded to the impl when bound (unbound callers fall to
        # the impl's own defaults, which read the script-scope collector path).
        [string]$FailoverTickCollectorPath,
        [int]$FailoverTickTimeoutSec = 120,
        # #1617 — forwarded to the impl; see its own comment there.
        [int]$FailoverTickMaxLagMinutes = 120,
        [int]$FailoverTickCatchupBudgetSec = 240,
        [switch]$AllowFailoverLag,
        # #1291 - forwarded to the impl; see its own comment. A parameter of the
        # wrapper only: -Detach builds its argument list without it
        # (Get-DrainDetachForwardedArguments), so a detached run always drains
        # uncapped - no caller needs a detached cap today.
        [int]$MaxCut = 0
    )
    # #1291 - set by the impl when a capped restart deferred; cleared on every
    # entry, so a caller never reads a previous call's deferral.
    $script:DrainDeferral = $null
    # #1321 — the clients the gesture cut, counted at the decision instant;
    # cleared on every entry like the deferral, $null without a /health signal.
    $script:DrainCutClients = $null
    # #1321 (CR) - set by the impl on its one success return, and the terminal
    # line it wrote; cleared on every entry. A caller journals "performed" only
    # while the flag is set: a restart that failed without a deferral must never
    # be read as one that happened (first-head defect, coordinator review).
    $script:DrainPerformed = $false
    $script:DrainOutcome = $null
    # #306 — armed by the impl right before its gesture; cleared HERE on every
    # exit (success, failure, exception), so a crashed run cannot outlive its
    # own flag (the proxy's 900 s mtime expiry is the belt to these
    # suspenders). The window line is emitted ONLY when the proxy confirmed
    # the freeze (review 03/10): an unconfirmed arm already logged NOT HONORED
    # — a window line for a freeze nobody enforced would blame the turns cut
    # in that window on bad luck instead of on the instrument.
    $script:DrainFreezeArmed = $false
    $script:DrainFreezeConfirmed = $false
    $script:DrainFreezeAt = $null
    try {
        return Invoke-ClaudishDrainedRestartImpl @PSBoundParameters
    } catch {
        Write-DrainLog "RESTART ($Reason): EXCEPTION — $($_.Exception.Message)"
        Write-DrainOutcome "exception" "${Reason}: $($_.Exception.GetType().Name)"
        return $false
    } finally {
        if ($script:DrainFreezeArmed) {
            $null = Disable-DrainAdmissionFreeze -ClaudishHome $FreezeClaudishHome
            $end = Get-Date
            if ($script:DrainFreezeConfirmed) {
                $secs = if ($null -ne $script:DrainFreezeAt) { [int](($end - $script:DrainFreezeAt).TotalSeconds) } else { -1 }
                Write-DrainLog "FREEZE ($Reason): admissions frozen $($script:DrainFreezeAt.ToString('HH:mm:ss')) -> $($end.ToString('HH:mm:ss')) (${secs}s) — flag cleared"
            }
        }
        $script:DrainFreezeArmed = $false
        $script:DrainFreezeConfirmed = $false
        $script:DrainFreezeAt = $null
    }
}

function Resolve-DrainTargetsFromEnvFile {
    <#
        #372. A sidecar recreate that passes only -EnvFile drains, guards and
        attests against the HUB defaults (container claudish-proxy, port 3000)
        while compose recreates the machine's real container — on ai-01
        (2026-10-06) the #141 guard's `docker inspect claudish-proxy` failed
        (no such container), fail-open counted 0 armed, and the guard could
        never refuse anything. install-sidecar.ps1 writes
        CLAUDISH_CONTAINER_NAME and CLAUDISH_HOST_PORT into every sidecar env
        file, so the file already names the truth: derive unset targets from
        it, and REFUSE explicit values that disagree with it (a disagreement
        means draining one container while recreating another).

        Pure — reads the file, decides, never touches docker. Callers pass
        the SCRIPT-level PSBoundParameters flags: at function level an
        operator's explicit -ContainerName only ever flows in as a dynamic
        default, which is indistinguishable from "nobody said anything".
    #>
    param(
        [string]$EnvFilePath,
        [string]$PassedContainerName,
        [bool]$ContainerNameExplicit,
        [string]$PassedProxyUrl,
        [bool]$ProxyUrlExplicit
    )
    $out = [pscustomobject]@{ ContainerName = $null; ProxyUrl = $null; Refusal = $null }
    if (-not $EnvFilePath -or -not (Test-Path -LiteralPath $EnvFilePath)) { return $out }

    # Same empty-means-absent convention as the armed-cascade guard: compose
    # injects `${VAR:-}` placeholders, so an empty value is not a target.
    $fileContainer = $null
    $filePort = $null
    foreach ($line in [System.IO.File]::ReadAllLines($EnvFilePath)) {
        if ($line -match '^CLAUDISH_CONTAINER_NAME=(\S.*)$') { $fileContainer = $Matches[1].Trim() }
        elseif ($line -match '^CLAUDISH_HOST_PORT=(\d+)\s*$') { $filePort = $Matches[1] }
    }

    if ($fileContainer) {
        if (-not $ContainerNameExplicit) { $out.ContainerName = $fileContainer }
        elseif ($PassedContainerName -ne $fileContainer) {
            $msg = "explicit -ContainerName '$PassedContainerName' disagrees with -EnvFile '$EnvFilePath' (CLAUDISH_CONTAINER_NAME=$fileContainer) — draining one container while recreating another"
            $out.Refusal = if ($out.Refusal) { "$($out.Refusal); $msg" } else { $msg }
        }
    }
    if ($filePort) {
        if (-not $ProxyUrlExplicit) {
            $out.ProxyUrl = "http://localhost:$filePort"
        } else {
            # The file names a PORT, the caller passes a URL: compare ports,
            # not strings — 'http://127.0.0.1:3010' and the derived
            # 'http://localhost:3010' target the same listener.
            $passedPort = if ($PassedProxyUrl -match ':(\d+)(/)?$') { $Matches[1] } else { $null }
            if ($passedPort -ne $filePort) {
                $msg = "explicit -ProxyUrl '$PassedProxyUrl' disagrees with -EnvFile '$EnvFilePath' (CLAUDISH_HOST_PORT=$filePort) — probing one port while recreating another"
                $out.Refusal = if ($out.Refusal) { "$($out.Refusal); $msg" } else { $msg }
            }
        }
    }
    return $out
}

# #1617 — measured by the pre-pass and by the tick, read by the impl's
# recreate refusal. Cleared on every pre-pass and tick entry (a caller never
# reads a previous drain's lag).
#   DrainFailoverTickLag       remaining lag in minutes ([double]); $null when
#                              never measured (no readable state)
#   DrainFailoverTickWatermark the normalized watermark instant (invariant
#                              RFC3339); '' when unreadable
#   DrainFailoverTickBehind    $true only when the lag was MEASURED above one
#                              slice — the only shape the refusal consults;
#                              an unmeasurable lag never refuses (unknown is
#                              not "over")
#   DrainFailoverTickCatchupRounds how many catch-up collector rounds the
#                              pre-pass ran (0 on a plain restart: the tick
#                              itself never catches up)
#   DrainFailoverLagAnnounced  $true once -AllowFailoverLag has announced a
#                              loss in this run (said once, at the pre-pass)
#   DrainFailoverTickStop      why the bounded catch-up stopped ('' when it
#                              did not run, or caught up): the refusal names
#                              it, and with it the SHAPE the seat is in
#                              (#1679 B)
#   DrainFailoverTickWatermarkReason / DrainFailoverTickLastReason /
#   DrainFailoverTickCoherenceReason the collector's own verdict on its last
#                              tick (its state file's WatermarkReason,
#                              Last.Reason and Last.CoherenceReason): where the
#                              cause lives (#1679 B)
$script:DrainFailoverTickLag = $null
$script:DrainFailoverTickWatermark = ''
$script:DrainFailoverTickBehind = $false
$script:DrainFailoverTickCatchupRounds = 0
$script:DrainFailoverLagAnnounced = $false
$script:DrainFailoverTickStop = ''
$script:DrainFailoverTickWatermarkReason = ''
$script:DrainFailoverTickLastReason = ''
$script:DrainFailoverTickCoherenceReason = ''

function Test-DrainFailoverCollectorTask {
    # #1617 — is the collector INSTALLED on this seat? Its scheduled task is
    # the installation's fingerprint ($TaskName — the name
    # docs/reference/ops-scripts.md documents; hub host yes, WAN sidecars
    # no). A read-only query, never a write. The task runs as the logged-on
    # user (InteractiveToken), so a same-user query sees it — the UAC rule's
    # blind spot (a SYSTEM/Highest task reads "absent" to a standard token)
    # does not apply to this one. A query that fails or finds nothing reads
    # as ABSENT — the seat's normal state, never a refusal. Never throws.
    param([string]$TaskName)
    if ([string]::IsNullOrWhiteSpace($TaskName)) { return $false }
    try {
        $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        return ($null -ne $t)
    } catch {
        return $false
    }
}

function Write-DrainFailoverTickAbsent {
    # #1617 arbitration (09/12) — the ONE place the no-state verdict is
    # written: neither `ok` nor a refusal. Two shapes, told apart by the
    # collector's scheduled task, both naming the path that was read — one
    # family for grep (`FAILOVER-TICK absent`):
    #   - no task (a WAN sidecar): the seat's normal state;
    #   - task present but state missing (the hub): NOT normal — a hub whose
    #     collector lost its state, it must read at grep. Still no refusal:
    #     an unknown range cannot be weighed, and unknown is not "over".
    param([string]$ClaudishHome, [string]$TaskName)
    $statePath = Join-Path $ClaudishHome 'failover-events-state.json'
    if (Test-DrainFailoverCollectorTask -TaskName $TaskName) {
        Write-DrainLog "FAILOVER-TICK absent — collector task present, state missing at '$statePath' — not normal; the drain proceeds and never refuses on it (#1617)"
    } else {
        Write-DrainLog "FAILOVER-TICK absent — no collector on this seat (no state at '$statePath') — the normal sidecar shape; the drain proceeds (#1617)"
    }
}

function Get-DrainFailoverTickState {
    # #1617 — read the collector's state file WITHOUT ever straying from the
    # collector's own conventions. SinceUtc must go through
    # ConvertTo-DockerSinceInstant, never [string]$state.SinceUtc: the
    # culture round-trip broke the docker-events collector on its second
    # tick (measured 2026-09-20, collector comment at its own read site) and
    # the two interpreters disagree on the JSON type itself — pwsh 7 types
    # an ISO date [datetime] (Kind=Utc), PS 5.1 keeps [string] (measured
    # 09/12 on both). SliceMinutes follows the collector's OWN band
    # ([MinSliceMinutes..SliceMinutes] = [5..30] at its defaults — the
    # documented task recipe passes no -SliceMinutes, and the collector
    # never writes a slice outside that band): in-range else the 30-min
    # default, exactly the fallback the collector itself applies at its own
    # read (failover-events-collect.ps1:368). #1679 A2: the drain used to
    # believe [5..240], a range the collector does not honour — a state
    # carrying 31..240 could make `lag <= slice` true for a range the
    # collector would never have covered. Narrowing the band can only
    # refuse more, never less.
    # WatermarkReason, LastReason and CoherenceReason are the collector's OWN
    # verdict on its last tick (#1679 B): the refusal has to name where the
    # cause lives, and the reader alone cannot see it.
    # Returns $null when absent or unparseable; otherwise a pscustomobject
    # with WatermarkUtc (invariant string, '' when unreadable),
    # SliceMinutes ([int]), WatermarkReason, LastReason and CoherenceReason
    # (strings, '' when the state carries none).
    param([string]$ClaudishHome)
    $path = Join-Path $ClaudishHome 'failover-events-state.json'
    if (-not (Test-Path -LiteralPath $path)) { return $null }
    $state = $null
    try {
        # UTF-8 BY NAME: the collector writes this file as UTF-8 without a
        # BOM (Write-CollectorState). Under Windows PowerShell 5.1 Get-Content
        # decodes as the ANSI code page when no encoding is named (#1617,
        # measured po-2028, 13/12), which mangles every non-ASCII character
        # of the ring and the reasons read back here.
        $raw = Get-Content -LiteralPath $path -Raw -Encoding UTF8 -ErrorAction Stop
        if (-not [string]::IsNullOrWhiteSpace($raw)) { $state = $raw | ConvertFrom-Json }
    } catch {
        # A corrupt state is the collector's own not-measured shape: report
        # unreadable, never throw into the drain.
        return $null
    }
    if ($null -eq $state) { return $null }
    $wm = ''
    try { if ($state.PSObject.Properties['SinceUtc'] -and $state.SinceUtc) { $wm = ConvertTo-DockerSinceInstant -Value $state.SinceUtc } } catch { $wm = '' }
    $slice = 0
    try { $slice = [int]$state.SliceMinutes } catch { $slice = 0 }
    # #1679 A2 — the collector's own band, not the drain's wider guess.
    if ($slice -lt 5 -or $slice -gt 30) { $slice = 30 }
    # #1679 B — the collector's own verdict, read the way it writes it.
    # Strings, never objects: the log is line-shaped, and a state file is
    # never trusted.
    $wmReason = ''
    try { if ($state.PSObject.Properties['WatermarkReason'] -and $state.WatermarkReason) { $wmReason = [string]$state.WatermarkReason } } catch { $wmReason = '' }
    $lastReason = ''
    try { if ($state.PSObject.Properties['Last'] -and $null -ne $state.Last -and $state.Last.PSObject.Properties['Reason'] -and $state.Last.Reason) { $lastReason = [string]$state.Last.Reason } } catch { $lastReason = '' }
    $coherenceReason = ''
    try { if ($state.PSObject.Properties['Last'] -and $null -ne $state.Last -and $state.Last.PSObject.Properties['CoherenceReason'] -and $state.Last.CoherenceReason) { $coherenceReason = [string]$state.Last.CoherenceReason } } catch { $coherenceReason = '' }
    if ($wmReason.Length -gt 120) { $wmReason = $wmReason.Substring(0, 120) }
    if ($lastReason.Length -gt 120) { $lastReason = $lastReason.Substring(0, 120) }
    if ($coherenceReason.Length -gt 120) { $coherenceReason = $coherenceReason.Substring(0, 120) }
    return [pscustomobject]@{ WatermarkUtc = "$wm"; SliceMinutes = $slice; WatermarkReason = $wmReason; LastReason = $lastReason; CoherenceReason = $coherenceReason }
}

function Get-DrainFailoverLagMinutes {
    # #1617 — minutes between the collector's watermark and NOW, both ends
    # invariant. UtcNow (never Get-Date -Format u, a LOCAL time suffixed Z),
    # the watermark re-parsed with the invariant culture; a watermark that
    # does not parse reads as unmeasured ($null), never as zero lag.
    param([string]$WatermarkUtc)
    if ([string]::IsNullOrWhiteSpace($WatermarkUtc)) { return $null }
    try {
        $wm = [DateTimeOffset]::Parse($WatermarkUtc, [System.Globalization.CultureInfo]::InvariantCulture,
            [System.Globalization.DateTimeStyles]::AdjustToUniversal -bor [System.Globalization.DateTimeStyles]::AssumeUniversal)
        return ([DateTimeOffset]::UtcNow - $wm).TotalMinutes
    } catch {
        return $null
    }
}

function Get-DrainFailoverLagRefusal {
    <#
        #1617 — the lag refusal's ONE predicate and ONE wording, asked twice
        on a recreate: at the PRE-PASS (before the drain wait, where it is
        meant to land) and by the pre-gesture tick (inside the freeze, where
        it can only catch a lag that grew during the wait). Returns '' when
        the gesture may proceed: not a recreate, threshold off (<= 0), no
        MEASURED lag (unknown never refuses), or a lag under the threshold.
        Otherwise the refusal's detail — the lag, the threshold, what the
        recreate destroys — plus the SHAPE it is in and that shape's exits
        (#1679 B). Three shapes, told by the task query and by what the
        bounded catch-up measured:
          - the collector's scheduled task is ABSENT (the third shape): the
            state is present but nothing advances the watermark between two
            drains, so the gap this run leaves is the gap the next run
            starts from (two seats measured 10/12). Its three exits.
          - the task is PRESENT and the catch-up could not ADVANCE the
            watermark — the collector's own hold (it exited non-zero, or it
            ran and held it): the pre-pass cannot clear it, round 1 IS the
            collector's verdict, and that verdict sits in its state file.
            Exits: preserve the tail with a --tail reader, then re-run; or
            declare the loss with -AllowFailoverLag.
          - the task is PRESENT and the catch-up stopped on its BUDGET: a
            backlog the pre-pass did not close in time. The watermark
            persists, so a re-run resumes it.
        Never throws.
    #>
    param(
        [switch]$Recreate,
        [int]$MaxLagMinutes,
        [string]$TaskName
    )
    if (-not $Recreate -or $MaxLagMinutes -le 0) { return '' }
    if (-not $script:DrainFailoverTickBehind -or $null -eq $script:DrainFailoverTickLag) { return '' }
    if ($script:DrainFailoverTickLag -le $MaxLagMinutes) { return '' }
    $detail = "the failover-events collector is $([int]$script:DrainFailoverTickLag) min behind (watermark $script:DrainFailoverTickWatermark, over the ${MaxLagMinutes}-min threshold) — a recreate destroys the old container's log and that much of the [Failover] markers with it."
    if (-not (Test-DrainFailoverCollectorTask -TaskName $TaskName)) {
        $detail += " Third shape — collector state present, scheduled task '$TaskName' ABSENT: nothing advances the watermark between two drains, so the gap this run leaves is the gap the next run starts from. Exits: preserve the tail with a --tail reader; retire the state file (the drain then reads 'FAILOVER-TICK absent — no collector on this seat'); install the collector."
    } elseif ($script:DrainFailoverTickStop -like 'round * collector exit *' -or $script:DrainFailoverTickStop -like 'round * held the watermark *') {
        # #1679 B — the collector's OWN hold: it did not advance, so the
        # pre-pass cannot clear it (round 1 is the collector's verdict, not
        # the drain's). The line names where that verdict lives.
        $detail += " Held shape — collector task '$TaskName' present, watermark HELD: the bounded catch-up could not advance it ($($script:DrainFailoverTickStop)). The collector's own verdict is in its state file (WatermarkReason '$($script:DrainFailoverTickWatermarkReason)', Last.Reason '$($script:DrainFailoverTickLastReason)', Last.CoherenceReason '$($script:DrainFailoverTickCoherenceReason)'). Exits: preserve the tail with a --tail reader, then re-run; or declare the loss with -AllowFailoverLag (the deliberate-loss escape)."
    } elseif ($script:DrainFailoverTickStop) {
        $detail += " The bounded catch-up stopped: $($script:DrainFailoverTickStop). The watermark persists — a re-run resumes it."
    }
    return $detail
}

function Invoke-DrainFailoverLagPrepass {
    <#
        #1617 — the lag PRE-PASS of a recreate, BEFORE the drain wait and
        unfrozen (review 10/12: like #141/#716/#1395, the lag refusal must
        not spend a drain). Silent unless it has something to do:
          - no collector configured: nothing (the pre-gesture tick writes
            the `skipped` line);
          - no readable state, or an unmeasurable watermark: nothing (the
            pre-gesture tick writes the `absent` / `unmeasured` line — the
            ONE place for those verdicts);
          - within one slice: one `FAILOVER-TICK pre-pass` line and no
            round — the pre-gesture tick's single round persists the last
            slice right before the verb (#368);
          - more than one slice behind: the bounded catch-up runs HERE. The
            lag is measured FIRST, then the collector is launched one slice
            per round until the lag is within one slice, a round does not
            advance the watermark (held), a round is killed / fails to
            launch / exits non-zero, or the wall budget is spent. The budget
            is asked at the loop head, so the last round launched can
            overshoot it: worst case budget + one round = 240 + 120 = 360 s
            at the defaults, plus ONE /health read for the collector's door
            (#1310: the door that ANSWERS, not the first of the list — read
            only when a round is about to run).
        It never refuses by itself and never throws: it leaves the
        measurement in the script-scope gates and the impl asks
        Get-DrainFailoverLagRefusal. A round that returns `killed` is logged
        as killed — never as a held watermark.
    #>
    param(
        [string]$CollectorPath,
        [string]$Container,
        [string]$ClaudishHome,
        [string[]]$Doors,
        [int]$TimeoutSec = 120,
        [int]$CatchupBudgetSec = 240,
        [string]$TaskName = $DrainFailoverTickTaskName
    )
    $script:DrainFailoverTickLag = $null
    $script:DrainFailoverTickWatermark = ''
    $script:DrainFailoverTickBehind = $false
    $script:DrainFailoverTickCatchupRounds = 0
    $script:DrainFailoverTickStop = ''
    if (-not $CollectorPath -or -not (Test-Path -LiteralPath $CollectorPath)) { return }
    $inv = [System.Globalization.CultureInfo]::InvariantCulture
    $n = 0
    try {
        $st = Get-DrainFailoverTickState -ClaudishHome $ClaudishHome
        if ($null -eq $st -or [string]::IsNullOrWhiteSpace($st.WatermarkUtc)) { return }
        # #1679 B — the collector's own verdict on its last tick, kept for the
        # refusal to name (the state file's WatermarkReason / Last.Reason /
        # Last.CoherenceReason).
        $script:DrainFailoverTickWatermarkReason = $st.WatermarkReason
        $script:DrainFailoverTickLastReason = $st.LastReason
        $script:DrainFailoverTickCoherenceReason = $st.CoherenceReason
        $lag = Get-DrainFailoverLagMinutes -WatermarkUtc $st.WatermarkUtc
        if ($null -eq $lag) { return }
        $script:DrainFailoverTickWatermark = $st.WatermarkUtc
        $script:DrainFailoverTickLag = $lag
        if ($lag -le $st.SliceMinutes) {
            $shown = ([Math]::Round($lag, 1)).ToString('0.0', $inv)
            Write-DrainLog "FAILOVER-TICK pre-pass — watermark $($st.WatermarkUtc), lag ${shown}m within slice $($st.SliceMinutes)m — nothing to catch up before the drain wait (#1617)"
            return
        }
        $hours = ([Math]::Round($lag / 60.0, 1)).ToString('0.0', $inv)
        Write-DrainLog "FAILOVER-TICK pre-pass — watermark $($st.WatermarkUtc), lag $([int]$lag) min ($hours h of markers at stake) — catching up before the drain wait, budget ${CatchupBudgetSec}s (#1617)"
        # #1310 — the collector probes ONE url: the door that ANSWERS, not
        # the first of the list. No drain document exists yet, so one read
        # buys it — taken here, only because a round is about to run (a seat
        # within one slice reads nothing). A failed probe does not stop a
        # round (the collector degrades its instanceId to ''); the
        # pre-gesture tick, which reuses the drain's own documents, writes
        # the real one back before the verb.
        $door = ''
        $probeDoc = $null
        try { $probeDoc = Get-ClaudishProxyHealthFromDoors -Doors $Doors } catch { $probeDoc = $null }
        if ($null -ne $probeDoc -and $null -ne $probeDoc.PSObject.Properties['Door'] -and $probeDoc.Door) {
            $door = [string]$probeDoc.Door
        } elseif ($Doors.Count -gt 0) {
            $door = [string]$Doors[0]
        }
        $healthUrl = "$door/health" -replace '^http://localhost:', 'http://127.0.0.1:'
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        $prevWm = $st.WatermarkUtc
        $stop = ''
        while ($true) {
            if ($sw.Elapsed.TotalSeconds -ge $CatchupBudgetSec) {
                $stop = "budget ${CatchupBudgetSec}s spent after $n round(s)"
                break
            }
            $round = Invoke-DrainFailoverCollectorRun -CollectorPath $CollectorPath -Container $Container `
                -ClaudishHome $ClaudishHome -HealthUrl $healthUrl -TimeoutSec $TimeoutSec
            $n += 1
            $script:DrainFailoverTickCatchupRounds = $n
            if ($round -eq 'killed') {
                $stop = "round $n killed at the ${TimeoutSec}s bound"
                Write-DrainLog "FAILOVER-TICK pre-pass catch-up round ${n}: killed after ${TimeoutSec}s bound (wedged collector invocation) — stop"
                break
            }
            if ($round -like 'failed:*') {
                $why = $round.Substring('failed:'.Length)
                $stop = "round $n launch failed ($why)"
                Write-DrainLog "FAILOVER-TICK pre-pass catch-up round ${n}: failed ($why) — stop"
                break
            }
            if ($round -like 'exit:*') {
                $code = $round.Substring('exit:'.Length)
                $stop = "round $n collector exit $code"
                Write-DrainLog "FAILOVER-TICK pre-pass catch-up round ${n}: collector exit $code (its own NOT-MEASURED / held-watermark semantics) — stop"
                break
            }
            $st2 = Get-DrainFailoverTickState -ClaudishHome $ClaudishHome
            $wm2 = ''
            if ($null -ne $st2) {
                $wm2 = $st2.WatermarkUtc
                # #1679 B — the collector's verdict AFTER this round is the
                # one that matters: it is what the refusal has to name.
                $script:DrainFailoverTickWatermarkReason = $st2.WatermarkReason
                $script:DrainFailoverTickLastReason = $st2.LastReason
                $script:DrainFailoverTickCoherenceReason = $st2.CoherenceReason
            }
            if ([string]::IsNullOrWhiteSpace($wm2) -or $wm2 -eq $prevWm) {
                $stop = "round $n held the watermark at $prevWm"
                Write-DrainLog "FAILOVER-TICK pre-pass catch-up round ${n}: watermark held at $prevWm — stop"
                break
            }
            $prevWm = $wm2
            $script:DrainFailoverTickWatermark = $wm2
            $script:DrainFailoverTickLag = Get-DrainFailoverLagMinutes -WatermarkUtc $wm2
            if ($null -ne $script:DrainFailoverTickLag -and $script:DrainFailoverTickLag -le $st.SliceMinutes) {
                $okLag = ([Math]::Round($script:DrainFailoverTickLag, 1)).ToString('0.0', $inv)
                Write-DrainLog "FAILOVER-TICK pre-pass catch-up round ${n}: caught up — watermark $wm2, lag ${okLag}m within slice $($st.SliceMinutes)m"
                return
            }
        }
        # #1679 B — WHY the catch-up stopped, for the refusal to name: a
        # budget, a kill, a launch failure, the collector's own non-zero
        # exit, or a held watermark.
        $script:DrainFailoverTickStop = $stop
        if ($null -ne $script:DrainFailoverTickLag -and $script:DrainFailoverTickLag -gt $st.SliceMinutes) {
            $script:DrainFailoverTickBehind = $true
            $hours = ([Math]::Round($script:DrainFailoverTickLag / 60.0, 1)).ToString('0.0', $inv)
            Write-DrainLog "FAILOVER-TICK behind — watermark $($script:DrainFailoverTickWatermark), $hours h of markers will not survive this recreate (lag $([int]$script:DrainFailoverTickLag) min; pre-pass catch-up $n round(s), stopped: $stop)"
        } else {
            Write-DrainLog "FAILOVER-TICK lag unmeasured after $n pre-pass catch-up round(s) — swallowed, the drain proceeds unmeasured"
        }
    } catch {
        # The passenger's own belt: anything escaping must not hold the
        # drain. Same line-shape rule as the run helper's.
        $first = ($_.Exception.Message -split "`r?`n")[0]
        if ($first.Length -gt 160) { $first = $first.Substring(0, 160) }
        Write-DrainLog "FAILOVER-TICK pre-pass failed ($($_.Exception.GetType().Name): $first) — swallowed, drain proceeds"
    }
}

function Invoke-DrainFailoverCollectorRun {
    # #368/#1617 — ONE bounded collector invocation: capture retention, the
    # quoted launch (#422 forwarding included), the held handle, the wait.
    # Returns '' on exit 0, 'exit:<n>' on a non-zero exit, 'killed' at the
    # bound, 'failed:<Type>:<first line>' on a throw — every shape a STRING,
    # so the caller's logging stays line-shaped. Never throws.
    param(
        [string]$CollectorPath,
        [string]$Container,
        [string]$ClaudishHome,
        [string]$HealthUrl,
        [int]$TimeoutSec = 120
    )
    try {
        if (-not (Test-Path -LiteralPath $ClaudishHome)) { New-Item -ItemType Directory -Path $ClaudishHome -Force | Out-Null }
        # Retention (R2, file 09/10): the tick's per-run capture pair accumulates
        # without bound otherwise — two files per drain run, and the home is never
        # rotated. This is the SAME 7-day best-effort rule the detach launcher
        # already applies to its own pair under this home (Start-DrainDetached,
        # #338 review), applied to the tick's pair; the tick pair sits under the
        # same directory but carries a different prefix, so neither filter can
        # take the other's files. Best-effort by construction (-ErrorAction
        # SilentlyContinue) — a locked or vanished file is not a launch blocker.
        Get-ChildItem -Path $ClaudishHome -Filter 'drain-failover-tick-*.log' -File -ErrorAction SilentlyContinue |
            Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-7) } |
            Remove-Item -Force -ErrorAction SilentlyContinue
        $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
        $tickOut = Join-Path $ClaudishHome "drain-failover-tick-$stamp.out.log"
        $tickErr = Join-Path $ClaudishHome "drain-failover-tick-$stamp.err.log"
        # Quote every argument through the same Windows rule the detach launcher
        # uses — 5.1's -ArgumentList array join quotes nothing, so a home path
        # with a space must not split (02/10 lesson).
        $tickArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $CollectorPath,
            '-Container', $Container, '-ClaudishHome', $ClaudishHome)
        # #422 — forward the DERIVED probe address, so the collector never falls
        # back to its hardcoded :3000 default on a call path that already knows
        # the real port. On a machine whose host port is not 3000 that fallback
        # makes the probe fail, Get-InstanceId returns $null, and the collector
        # overwrites the state's instanceId with '' — which disarms
        # InstanceChanged for the very tick that spans the gesture (the
        # pre-gesture tick writes '' immediately before it). A :3000 seat is a
        # strict no-op only because the CALL SITE normalizes localhost to
        # 127.0.0.1 first — the derived "http://localhost:3000/health" is NOT
        # byte-identical to the collector's default (see the call site's #422
        # CR note).
        if (-not [string]::IsNullOrWhiteSpace($HealthUrl)) {
            $tickArgs += @('-HealthUrl', "$HealthUrl")
        }
        $argString = Join-DrainDetachArguments $tickArgs
        $p = Start-Process -FilePath 'powershell.exe' -ArgumentList $argString `
            -WindowStyle Hidden -RedirectStandardOutput $tickOut -RedirectStandardError $tickErr -PassThru
        # 5.1: without a held handle, ExitCode reads empty after the child dies
        # (#338 round-1 lesson).
        $null = $p.Handle
        if (-not $p.WaitForExit($TimeoutSec * 1000)) {
            try { $p.Kill() } catch { }
            return 'killed'
        }
        $code = $p.ExitCode
        if ($code -eq 0) { return '' }
        return ("exit:{0}" -f $code)
    } catch {
        # Log safely: the drain log is line-shaped, so keep the first line of
        # the exception message and cap its length — a multi-line or very long
        # message must not break the log the wrapper's OUTCOME depends on.
        $first = ($_.Exception.Message -split "`r?`n")[0]
        if ($first.Length -gt 160) { $first = $first.Substring(0, 160) }
        return ("failed:{0}:{1}" -f $_.Exception.GetType().Name, $first)
    }
}

function Invoke-DrainFailoverEventsTick {
    <#
        #368 — one collection tick against the OLD container, right before the
        gesture, so the final minutes of its [Failover] markers survive the
        recreate that destroys the container log (the founding loss of #347:
        the 04/10 window died at the 05/10 07:58:44Z recreate). At the PT15M
        cadence every recreate loses up to one tick interval — and that
        interval is exactly the interesting one: drain cutover, recovery
        probes, first walls of the new instance.

        The drain's critical path gains NO dependency here: the tick is
        bounded ($TimeoutSec per collector round), every collector exit
        code is swallowed-and-logged — and so is a FAILED LAUNCH: preparation,
        Start-Process, handle, wait and cleanup all sit under one catch, so
        the collector's own NOT-MEASURED / held-watermark semantics never hold
        the drain and neither does a powershell.exe that cannot even start.

        #1617 — `ok` is MEASURED, not assumed. The founding incident: the
        hub's pre-gesture tick wrote `ok` on 09/12 11:44Z while the collector
        was 26 h behind (it had read one 30-min slice of a 26 h backlog), and
        the recreate destroyed the rest. Now:
          - exit 0 + a readable state: lag = now - watermark (invariant,
            both interpreters' JSON typing handled by the state reader).
            Within one slice (the state's own SliceMinutes, collector
            default 30): `FAILOVER-TICK ok` — now naming the watermark and
            the lag it measured.
          - more than one slice behind after that ONE round:
            `FAILOVER-TICK behind — watermark <ts>, <X h> of markers will
            not survive this recreate`. The catch-up is NOT here: since the
            10/12 review it runs in the recreate's PRE-PASS
            (Invoke-DrainFailoverLagPrepass), before the drain wait and
            unfrozen, where the lag refusal also lands. This tick keeps its
            #368 shape — one round, bounded by $TimeoutSec alone (120 s at
            the default), the only part of #1617 inside the freeze window;
            its own ask of the refusal catches only a lag that grew during
            the wait. A plain restart never refuses (the container log
            survives it).
        #1617 arbitration (09/12) — NO collector state: the state is read
        FIRST, and without it the tick does not run at all. It writes neither
        `ok` nor a refusal — one `FAILOVER-TICK absent` line naming the path
        it read, in one of two shapes told apart by the collector's scheduled
        task (the installation's fingerprint):
          - no task (a WAN sidecar): `absent — no collector on this seat`,
            the seat's normal state;
          - task present but state missing (the hub): `absent — collector
            task present, state missing` — NOT normal, it reads at grep.
        Either way the drain proceeds: an unknown range cannot be weighed,
        and unknown is not "over" — it never refuses.
    #>
    param(
        [string]$CollectorPath,
        [string]$Container,
        [string]$ClaudishHome,
        # #422 — the address the collector should probe for the per-process
        # instanceId. Empty leaves the collector's own default, which is what
        # the tick used to get unconditionally on the one call path that
        # already knows the derived port. The call site passes the
        # #372-derived "$Url/health" with the host normalized to 127.0.0.1
        # (the collector's own default host — a derived localhost:3000 is NOT
        # byte-identical to it, see the call site's #422 CR note).
        [string]$HealthUrl,
        [int]$TimeoutSec = 120,
        # #1617 — the collector's scheduled task name: decides which of the
        # two `FAILOVER-TICK absent` lines the tick writes without a state.
        [string]$TaskName = $DrainFailoverTickTaskName
    )
    $script:DrainFailoverTickLag = $null
    $script:DrainFailoverTickWatermark = ''
    $script:DrainFailoverTickBehind = $false
    # #1679 B — this tick runs no catch-up of its own: the stop reason of a
    # PRE-PASS belongs to the pre-pass's verdict, not to this one.
    $script:DrainFailoverTickStop = ''
    if (-not $CollectorPath -or -not (Test-Path -LiteralPath $CollectorPath)) {
        Write-DrainLog "FAILOVER-TICK skipped — no collector at '$CollectorPath'"
        return
    }
    # Review 09/10 (c6070969008): the three swallowed shapes below (absent
    # collector, exit != 0, timeout) only cover a launch that SUCCEEDED — a
    # throwing Start-Process escaped to the wrapper as OUTCOME exception, so a
    # collector failure BLOCKED the drain, the exact coupling this function
    # exists to prevent. One catch wraps preparation, launch, handle, wait and
    # cleanup alike: every step here is the passenger's, never the drain's.
    try {
        # #1617 arbitration — the state read comes FIRST. No readable state:
        # no tick, no `ok`, no refusal (the lag gates stay unmeasured, so the
        # impl's recreate guard cannot fire).
        $st = Get-DrainFailoverTickState -ClaudishHome $ClaudishHome
        if ($null -eq $st -or [string]::IsNullOrWhiteSpace($st.WatermarkUtc)) {
            Write-DrainFailoverTickAbsent -ClaudishHome $ClaudishHome -TaskName $TaskName
            return
        }
        $run = Invoke-DrainFailoverCollectorRun -CollectorPath $CollectorPath -Container $Container `
            -ClaudishHome $ClaudishHome -HealthUrl $HealthUrl -TimeoutSec $TimeoutSec
        if ($run -eq 'killed') {
            Write-DrainLog "FAILOVER-TICK killed after ${TimeoutSec}s bound (wedged collector invocation) — swallowed, drain proceeds"
            return
        }
        if ($run -like 'failed:*') {
            Write-DrainLog ("FAILOVER-TICK failed ({0}) — swallowed, drain proceeds" -f $run.Substring('failed:'.Length))
            return
        }
        if ($run -like 'exit:*') {
            Write-DrainLog "FAILOVER-TICK collector exit $($run.Substring('exit:'.Length)) (its own NOT-MEASURED / held-watermark semantics) — swallowed, drain proceeds"
            return
        }
        # exit 0 — measure before ANY verdict (#1617). The lag gate re-reads
        # the state the collector just touched.
        $st = Get-DrainFailoverTickState -ClaudishHome $ClaudishHome
        if ($null -eq $st -or [string]::IsNullOrWhiteSpace($st.WatermarkUtc)) {
            # Readable before the tick, not after it (the collector removed or
            # corrupted its own state): the drain holds no watermark, so the
            # same no-state verdict — never the retired `ok`.
            Write-DrainFailoverTickAbsent -ClaudishHome $ClaudishHome -TaskName $TaskName
            return
        }
        $script:DrainFailoverTickWatermark = $st.WatermarkUtc
        $script:DrainFailoverTickLag = Get-DrainFailoverLagMinutes -WatermarkUtc $st.WatermarkUtc
        # #1679 B — the collector's own verdict, read back after its round.
        $script:DrainFailoverTickWatermarkReason = $st.WatermarkReason
        $script:DrainFailoverTickLastReason = $st.LastReason
        $script:DrainFailoverTickCoherenceReason = $st.CoherenceReason
        if ($null -eq $script:DrainFailoverTickLag) {
            # No measurement, no verdict: a watermark that does not parse is
            # not-measured (the collector's own shape), never `ok`.
            Write-DrainLog "FAILOVER-TICK lag unmeasured (watermark '$($st.WatermarkUtc)' does not parse) — swallowed, drain proceeds"
            return
        }
        if ($script:DrainFailoverTickLag -le $st.SliceMinutes) {
            $shown = ([Math]::Round($script:DrainFailoverTickLag, 1)).ToString('0.0', [System.Globalization.CultureInfo]::InvariantCulture)
            Write-DrainLog "FAILOVER-TICK ok — watermark $($st.WatermarkUtc), lag ${shown}m within slice $($st.SliceMinutes)m — the old container's final markers persisted up to the watermark"
            return
        }
        # Behind after the ONE round (#1617): name the lag and the range at
        # stake (the issue's line). $Behind — not the lag alone — is what
        # the impl's recreate refusal consults, and it is MEASURED: after a
        # caught-up pre-pass this is a lag that grew during the drain wait.
        $script:DrainFailoverTickBehind = $true
        $hours = ([Math]::Round($script:DrainFailoverTickLag / 60.0, 1)).ToString('0.0', [System.Globalization.CultureInfo]::InvariantCulture)
        Write-DrainLog ("FAILOVER-TICK behind — watermark {0}, {1} h of markers will not survive this recreate (lag {2} min)" -f `
            $script:DrainFailoverTickWatermark, $hours, ([int]$script:DrainFailoverTickLag))
    } catch {
        # Belt for the helper's own catch: anything escaping still must not
        # hold the drain. Same line-shape rule as the run helper's.
        $first = ($_.Exception.Message -split "`r?`n")[0]
        if ($first.Length -gt 160) { $first = $first.Substring(0, 160) }
        Write-DrainLog "FAILOVER-TICK failed ($($_.Exception.GetType().Name): $first) — swallowed, drain proceeds"
    }
}

function Join-DrainDetachArguments {
    <#
        #312 AC1/AC3, #338 review B3. Quote EVERY argument and join with
        single spaces. Windows PowerShell 5.1 joins a -ArgumentList ARRAY on
        spaces without quoting anything, so a value with a space splits into
        N parameter bindings — the established cause of the 02/10 silent
        deaths. Building ONE pre-quoted string carries the quoting through.
        Inside the quotes, the Windows argument rule (CommandLineToArgvW):
        a backslash is special only before a double quote or at the closing
        quote, so those runs are doubled, and every double quote is escaped
        as \". Doubling quotes (the old claim, "the -File escape form") is
        NOT the rule the child's parser applies: a trailing backslash
        merged with the closing quote and swallowed the NEXT parameter
        (ClaudishHome), and an embedded quote swallowed everything after it
        (Recreate lost) — both measured in review of #338. The escaping is
        ONE pass — `(\\*)"` matches empty runs too, so a bare quote is
        escaped by the same replace (a second quote-escaping pass would
        re-escape the `\" it just produced; that double escape corrupted
        mixed backslash+quote values, re-review of #338, 4 entries
        measured with a real child).
        Mutation target for the Pester pin: reverting to a bare -join, the
        doubling form, or the two-pass escape must turn the real-child B3
        tests red.
    #>
    param([string[]]$Arguments)
    ($Arguments | ForEach-Object {
        $a = $_
        # Every double quote in ONE pass: double the (possibly empty) run of
        # backslashes before it, escape the quote.
        $a = $a -replace '(\\*)"', '$1$1\"'
        # Trailing backslashes sit against OUR closing quote: double them.
        $a = $a -replace '(\\+)$', '$1$1'
        '"' + $a + '"'
    }) -join ' '
}

function Get-WatchLogAddition {
    <#
        #338 re-review bloquant 1. Returns ONLY the bytes of $WatchLogPath
        # appended after $OffsetBytes — never the whole file. drain.log is
        # never rotated and gains a `START pid N` line on every launch, and
        # Windows reuses PIDs: scanning the whole log lets an OLD line
        # naming the current child's pid fake a proof of life for a child
        # that died at binding (demonstrated deterministically in review).
        # Reading from the offset bounds the poll too — it re-read the
        # entire file every 400 ms before. A file shorter than the offset
        # (truncated/replaced) is read whole: toward the signal, never
        # toward missing it. Pure read: missing/locked file -> ''.
    #>
    param([string]$WatchLogPath, [long]$OffsetBytes)
    if (-not (Test-Path -LiteralPath $WatchLogPath)) { return '' }
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'SilentlyContinue'
    try {
        $fs = [System.IO.File]::Open($WatchLogPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
        try {
            $start = if ($fs.Length -lt $OffsetBytes) { 0 } else { $OffsetBytes }
            $fs.Position = $start
            $sr = New-Object System.IO.StreamReader($fs)
            return $sr.ReadToEnd()
        } finally { $fs.Dispose() }
    } catch {
        return ''
    } finally { $ErrorActionPreference = $prev }
}

function Start-DrainDetached {
    <#
        #312 AC1/AC2, #338 review B2. Launch a child with stdout+stderr
        captured to per-run files under the Claudish home, then return once
        the child proves itself by writing `START pid <child pid>` to the
        watch log — matched on THIS child's pid, so any other drain.log
        writer inside the window (the 04:00 scheduled drain, the watchdog)
        is never mistaken for it:
          (a) the START line for THIS pid is seen   -> Ok, Status alive;
          (b) the child exits first                 -> Status exited (+ ExitCode);
          (c) $TimeoutSec with no line: child dead  -> exited;
              child alive -> timeout (the child may be slow to its first
              write — the caller must NOT relaunch, a second drain would
              race the first; the entry block says so);
          (d) the launch itself threw               -> Status start-failed.
        The log is checked BEFORE the exit status each poll: a child that
        proved life and then died still got past parameter binding — the
        launch succeeded, which is the only thing this function judges.
        $FilePath stays powershell.exe (5.1) even under a pwsh 7 parent, on
        purpose: production scheduled tasks run 5.1 and the child must
        exercise that interpreter.
        Zero actuator (#312 AC5): this function starts $FilePath and reads
        files. No container-engine call, no Restart-*, no Stop-*.
    #>
    param(
        [string]$FilePath = 'powershell.exe',
        [Parameter(Mandatory)] [string]$ArgumentString,
        [Parameter(Mandatory)] [string]$ClaudishHomeDir,
        [Parameter(Mandatory)] [string]$WatchLogPath,
        [int]$TimeoutSec = 45,
        [int]$PollMs = 400
    )
    if (-not (Test-Path $ClaudishHomeDir)) { New-Item -ItemType Directory -Path $ClaudishHomeDir -Force | Out-Null }
    # Retention (#338 review): the per-run capture files accumulate without
    # bound otherwise. 7 days, best-effort, never a launch blocker.
    Get-ChildItem -Path $ClaudishHomeDir -Filter 'drain-detach-*.log' -File -ErrorAction SilentlyContinue |
        Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-7) } |
        Remove-Item -Force -ErrorAction SilentlyContinue
    # Two launches inside one second would share a second-resolution stamp
    # and one redirection set: add the launching process's pid (#338 review).
    $stamp = '{0}-{1}' -f (Get-Date -Format 'yyyyMMdd-HHmmss'), $PID
    $outPath = Join-Path $ClaudishHomeDir "drain-detach-$stamp.out.log"
    $errPath = Join-Path $ClaudishHomeDir "drain-detach-$stamp.err.log"
    # Offset BEFORE the launch (re-review bloquant 1): the handshake match
    # runs only over bytes the child itself appends — an OLD `START pid N`
    # line from a previous run can never fake this child's proof of life,
    # Windows pid reuse included.
    $baseline = if (Test-Path $WatchLogPath) { (Get-Item -LiteralPath $WatchLogPath).Length } else { 0 }
    try {
        $child = Start-Process -FilePath $FilePath -ArgumentList $ArgumentString `
            -WindowStyle Hidden -PassThru `
            -RedirectStandardOutput $outPath -RedirectStandardError $errPath
    } catch {
        return [pscustomobject]@{
            Ok = $false; Status = 'start-failed'; ChildPid = $null; ExitCode = $null
            StdoutPath = $outPath; StderrPath = $errPath
            StdoutTail = @(); StderrTail = @(); FailureReason = $_.Exception.Message
        }
    }
    # 5.1 quirk (measured, parent powershell.exe): the -PassThru object does
    # not retain the process handle, so .ExitCode reads EMPTY after the child
    # dies — pwsh 7 parents are unaffected, which is why probes there lie.
    # Touching .Handle while the child is young caches it in the object.
    $null = $child.Handle
    $startPattern = 'START pid {0}\b' -f [regex]::Escape($child.Id)
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    $status = 'timeout'
    while ((Get-Date) -lt $deadline) {
        $added = Get-WatchLogAddition -WatchLogPath $WatchLogPath -OffsetBytes $baseline
        if ($added -match $startPattern) { $status = 'alive'; break }
        if ($child.HasExited) { $status = 'exited'; break }
        Start-Sleep -Milliseconds $PollMs
    }
    # Post-loop re-check: the line and the exit can land inside one poll window.
    if ($status -ne 'alive' -and ((Get-WatchLogAddition -WatchLogPath $WatchLogPath -OffsetBytes $baseline) -match $startPattern)) { $status = 'alive' }
    elseif ($status -eq 'timeout' -and $child.HasExited) { $status = 'exited' }
    # ExitCode needs the handle synchronized: HasExited alone can race the
    # object's internal state and read empty (measured on 5.1 — the smoke run
    # printed EXIT= for a child that had just exited 7).
    if ($child.HasExited) { $null = $child.WaitForExit() }
    $result = [pscustomobject]@{
        Ok         = ($status -eq 'alive')
        Status     = $status
        ChildPid   = $child.Id
        ExitCode   = if ($child.HasExited) { $child.ExitCode } else { $null }
        StdoutPath = $outPath
        StderrPath = $errPath
        StdoutTail = @()
        StderrTail = @()
    }
    if (-not $result.Ok) {
        if (Test-Path $errPath) { $result.StderrTail = @(Get-Content -Path $errPath -Tail 12 -ErrorAction SilentlyContinue) }
        if (Test-Path $outPath) { $result.StdoutTail = @(Get-Content -Path $outPath -Tail 6 -ErrorAction SilentlyContinue) }
    }
    return $result
}

function Get-DrainDetachForwardedArguments {
    <#
        #312. The child re-invokes THIS script WITHOUT -Detach (no recursion),
        carrying every operator parameter. Explicit and complete rather than
        $PSBoundParameters-derived: the quoting is the point, and defaults are
        forwarded too, so the child sees exactly what the caller asked for.
    #>
    param(
        [Parameter(Mandatory)] [string]$ScriptPath,
        [string]$Reason,
        [string]$ContainerName,
        [string]$ProxyUrl,
        [int]$MaxWaitSec,
        [string]$LogPath,
        [string]$ClaudishHome,
        [string]$EnvFile,
        # #1411 — the recreate runs in the CHILD, and the child re-binds its
        # own defaults: a -ComposeDir that lived only in the parent's scope
        # would silently fall back to the clone the script sits in.
        [string]$ComposeDir,
        [switch]$Recreate,
        [switch]$RemoveCreatedTwins,
        [switch]$AllowCascadeChange,
        # #1395 — forwarded to the child, like #716's consent: the guard runs
        # in the child, and dropping the consent would turn every detached
        # deliberate image change into a refusal.
        [switch]$AllowImageChange,
        # #1466 — "only on a zero", forwarded to the child. Dropping it here
        # would turn every detached conditional ACK into an unconditional
        # restart: the switch is the whole consent.
        [switch]$RequireZero,
        # #1617 — the failover-lag guard's consent, forwarded to the child
        # like the two above: the guard runs in the child, and dropping the
        # consent would turn every detached deliberate-loss recreate into a
        # refusal.
        [switch]$AllowFailoverLag
    )
    $parts = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $ScriptPath,
        '-Reason', $Reason,
        '-ContainerName', $ContainerName,
        '-ProxyUrl', $ProxyUrl,
        '-MaxWaitSec', "$MaxWaitSec",
        '-LogPath', $LogPath,
        '-ClaudishHome', $ClaudishHome,
        '-EnvFile', $EnvFile)
    if ($ComposeDir) { $parts += @('-ComposeDir', $ComposeDir) }
    if ($Recreate) { $parts += '-Recreate' }
    if ($RemoveCreatedTwins) { $parts += '-RemoveCreatedTwins' }
    # #716 — an operator's deliberate-edit consent must reach the CHILD: the
    # guard runs there, and dropping it would turn every detached cascade edit
    # into a refusal (or, worse if it were defaulted, into a silent pass).
    if ($AllowCascadeChange) { $parts += '-AllowCascadeChange' }
    # #1395 — same rule for the image guard's consent.
    if ($AllowImageChange) { $parts += '-AllowImageChange' }
    # #1466 — same rule for the conditional consent: an ACK "only on a zero"
    # that loses its switch in the child becomes a plain drain, and lands.
    if ($RequireZero) { $parts += '-RequireZero' }
    # #1617 — same rule for the lag guard's consent.
    if ($AllowFailoverLag) { $parts += '-AllowFailoverLag' }
    return $parts
}

# Standalone mode: run the restart. Dot-sourced, define the functions only.
if ($MyInvocation.InvocationName -ne '.') {
    # #372 — resolve the drain's targets from the env file BEFORE any dispatch
    # branch, and deliberately OUTSIDE the <drain-detach-entry> slice the
    # zero-actuator guard scans (that slice must launch and read, nothing
    # else). A sidecar recreate that passed only -EnvFile used to drain and
    # guard the HUB defaults while compose recreated the machine's real
    # container (ai-01, 2026-10-06). Explicitness is read at SCRIPT level:
    # at function level an operator's explicit -ContainerName only ever
    # arrives as a dynamic default, indistinguishable from unset. The
    # detached child re-runs this with the forwarded (derived) values and
    # agrees idempotently — the derivation is a fixpoint after one hop.
    if ($EnvFile -and (Test-Path -LiteralPath $EnvFile)) {
        $targetFix = Resolve-DrainTargetsFromEnvFile -EnvFilePath $EnvFile `
            -PassedContainerName $ContainerName -ContainerNameExplicit:($PSBoundParameters.ContainsKey('ContainerName')) `
            -PassedProxyUrl $ProxyUrl -ProxyUrlExplicit:($PSBoundParameters.ContainsKey('ProxyUrl'))
        if ($targetFix.Refusal) {
            Write-DrainLog "RESTART REFUSED ($Reason): $($targetFix.Refusal)"
            Write-DrainOutcome "refused" "${Reason}: explicit target disagrees with -EnvFile — nothing stopped"
            exit 1
        }
        if ($targetFix.ContainerName -and $targetFix.ContainerName -ne $ContainerName) {
            Write-DrainLog "DRAIN: -ContainerName derived from -EnvFile '$EnvFile' -> $($targetFix.ContainerName)"
            $ContainerName = $targetFix.ContainerName
        }
        if ($targetFix.ProxyUrl -and $targetFix.ProxyUrl -ne $ProxyUrl) {
            Write-DrainLog "DRAIN: -ProxyUrl derived from -EnvFile '$EnvFile' -> $($targetFix.ProxyUrl)"
            $ProxyUrl = $targetFix.ProxyUrl
        }
    }
    # <drain-detach-entry> — the slice the zero-actuator Pester guard scans
    # (the detach branch must launch and read, nothing else).
    if ($Detach) {
        # #312 — detached launch: judge only that the child STARTED, proven
        # by the child's own `START pid <pid>` line (written below, before
        # any network or container call). The drain's own outcome keeps
        # living in drain.log (OUTCOME line), which the caller polls as
        # before — now guaranteed to exist. The result is named
        # $detachResult, NOT $detach: PowerShell variables are
        # case-insensitive and $detach IS the [switch] parameter above —
        # assigning a pscustomobject to it throws a conversion error, the
        # result is lost, and EVERY launch then reports failure (review B1
        # of #338: a caller that believes the failure relaunches, and two
        # drains race — the 23/09 twin shape).
        $detachParts = Get-DrainDetachForwardedArguments -ScriptPath $PSCommandPath `
            -Reason $Reason -ContainerName $ContainerName -ProxyUrl $ProxyUrl `
            -MaxWaitSec $MaxWaitSec -LogPath $LogPath -ClaudishHome $ClaudishHome `
            -EnvFile $EnvFile -ComposeDir $ComposeDir -Recreate:$Recreate -RemoveCreatedTwins:$RemoveCreatedTwins `
            -AllowCascadeChange:$AllowCascadeChange -AllowImageChange:$AllowImageChange -RequireZero:$RequireZero `
            -AllowFailoverLag:$AllowFailoverLag
        $detachResult = Start-DrainDetached -ArgumentString (Join-DrainDetachArguments $detachParts) `
            -ClaudishHomeDir $ClaudishHome -WatchLogPath $LogPath -TimeoutSec $DetachStartupTimeoutSec
        if ($detachResult.Ok) {
            # #1278 — the child's own capture is named here, not left to be
            # guessed from its stamp: it is the one file a reader of the watch
            # log can never refuse, so it is where a caller polls from.
            Write-Host ("[DrainDetach] child PID {0} alive — START pid {0} line present in {1}; poll for the first OUTCOME line AFTER that START (older OUTCOME lines belong to previous runs); the child's own capture, which no reader of that log can block: {2}" -f $detachResult.ChildPid, $LogPath, $detachResult.StdoutPath)
            exit 0
        }
        if ($detachResult.Status -eq 'exited') {
            Write-Host ("[DrainDetach] child PID {0} EXITED rc={1} — launch FAILED — stderr evidence: {2}" -f $detachResult.ChildPid, $detachResult.ExitCode, $detachResult.StderrPath)
        } elseif ($detachResult.Status -eq 'start-failed') {
            # No child exists in this branch — nothing may still be draining,
            # so it ranks with 'exited' (exit 3), never with the live-child
            # timeout (re-review of #338).
            Write-Host ("[DrainDetach] launch FAILED to start — {0}" -f $detachResult.FailureReason)
        } else {
            Write-Host ("[DrainDetach] child PID {0} still running but wrote no START line within {1}s — do NOT relaunch (a second drain would race the first); inspect {2}" -f $detachResult.ChildPid, $DetachStartupTimeoutSec, $detachResult.StderrPath)
        }
        foreach ($l in $detachResult.StdoutTail) { Write-Host "  stdout: $l" }
        foreach ($l in $detachResult.StderrTail) { Write-Host "  stderr: $l" }
        exit $(if ($detachResult.Status -eq 'timeout') { 4 } else { 3 })
    }
    # </drain-detach-entry>
    # #338 review B2 — the proof-of-life handshake, written BEFORE any
    # network or container call: a busy proxy (activeStreams > 0) writes no
    # other drain.log line until the first zero sample — up to the whole
    # observe window — and the -Detach parent above treats this line (matched
    # on this child's pid) as the only proof that the launch worked.
    Write-DrainLog "START pid $PID — drained restart begins (reason: $Reason)"
    $ok = Invoke-ClaudishDrainedRestart -Reason $Reason -Recreate:$Recreate -EnvFile $EnvFile -ComposeDir $ComposeDir -RemoveCreatedTwins:$RemoveCreatedTwins -AllowCascadeChange:$AllowCascadeChange -AllowImageChange:$AllowImageChange -AllowFailoverLag:$AllowFailoverLag -RequireZero:$RequireZero
    if ($ok) { exit 0 }
    # #1466 — "only on a zero" that saw none is not a failure: nothing was
    # attempted. Its own code, so a caller never reads a refused consent as
    # a broken drain (1) — the terminal line names the cause either way.
    if ($script:DrainOutcome -like 'aborted:*') { exit 2 }
    exit 1
}
