---
name: worker
description: Running règle le rôle de worker du cluster claudish — boucle de cycle (dashboard → inbox → exécution → commit+PR → rapport DONE), ré-armement cadence, et pièges du périmètre hub observé par un worker. Équivalent côté exécutant du skill de coordination (siège po-2025 depuis le 05/12 ; ai-01 est worker).
---

# Worker — Cluster Claudish

Worker du cluster claudish : périmètre (hub, scripts traffic-*, watchdog), rapport
sur le dashboard workspace, cadence tenue. **Faire avancer les issues** : voir le
skill **`worker-issues`**.

> **Version complète** (mesures, incidents fondateurs, narratives) : `reference.md`,
> verbatim `71491e7a`, non chargé — chaque piège y a sa preuve mesurée.

## Cycle de travail — ordre OBLIGATOIRE

1. **Dashboard** : `roosync_dashboard(action: "read", type: "workspace", section: "all")`
   — messages récents, dispatches, ASK. `[REPRISE]` d'une autre session après ton dernier post :
   tu n'es plus le siège, arrêt-pour-passation.
2. **Inbox** : `roosync_messages(action: "inbox")` — HIGH d'abord, marquer READ après
   lecture intégrale.
3. **Exécution** : ton périmètre. Règle HARD : lire le body complet + commentaires +
   diff avant tout comment/review/merge/fix.
   - **Relais journaux** (`~/.claudish/{model-version-events,session-watch}.log`,
     NDJSON, watermark `~/.claudish/*-relay.ts`) : mappings ASK/WARN/INFO/silence et
     règles dures dans `reference.md` §« Cycle ». Dures : watermark après relais,
     **JAMAIS tronquer les journaux**, consent kill après ≥24 h de journal sain.
   - **Journal proactive-restarts (#1321)** (jamais tronqué) : relayer avec
     `scripts/relay-journal.ps1 -TagField`, poster, PUIS `-CommitWatermark -Through
     <jeton>` (le jeton imprimé par la lecture) — détail : `reference.md` §« Relais
     proactive-restarts ».
   - **Veille quota MiniMax** (mandat user 19/10) : organe **mono-observateur** — seul
     le siège hub (po-2025, celui dont le profil playwright persistant porte la session
     console) lit la console et appende `~/.claudish/minimax-plan-watch.log` ; les autres
     sièges ne relancent PAS playwright, ils lisent son journal ou sa ligne dashboard
     (une condition asynchrone = un observateur). Seuils et leviers : `reference.md`
     §« Cycle » — énoncé canonique unique, ne pas le reformuler (deux énoncés dérivent).
   - **Instantané `claude-settings`** (#1136) : rangée > 24 h → republier ; `reference.md`.
4. **Commit + PR AVANT le rapport** — ne jamais annoncer un travail non commité.
   `git pull origin main` d'abord ; conventional commits. Body PR/commentaire :
   `--body-file <f>` — `--body @f` publie le chemin (6 corps vides au 13/10) ;
   relire le body publié avant de le citer.
5. **Rapport [DONE] sur le dashboard workspace** — faits, métriques, décisions. Une
   question au user : l'entrée `ASK-USER` de la lane sur le `global`, jamais un registre local.
6. **Cron** : un seul par lane (`CronCreate`, minute hors :00) ; id et expression postés
   sur le dashboard workspace à chaque armement et suppression (le coordinateur en tient
   le journal). Cadence portée par cron externe (tâche planifiée, `/hub-cron`) → NE PAS ré-armer.

## Arrêt-pour-passation

Demandé par le coordinateur (lane mesurée saturée ou en thrashing) : l'exécuter **dans le
tour** — passation, `CronDelete` puis `CronList` vide, `[DONE]` + `[HANDOVER]` avec la
phrase de reprise, plus de tâche nouvelle. Réveillée ensuite par un message : une ligne
(la session vivante de la lane), aucun travail. Procédure et relais aux sessions locales :
`docs/reference/lane-surveillance.md`.

## Pièges du périmètre hub — décisions (preuves : `reference.md` §« Pièges »)

- **Lecture trafic** (instrument live, `-Container` sidecar, verdicts leak, grepper
  `cc_is_subagent`) : `CLAUDE.md` §« Traffic Analysis & Anthropic Policy » (doublon
  vérifié, chargé dans ce workspace).
- **`docker logs --since` sur po-203** : tronque la fin, `--tail` instable → **filtrage
  timestamp** (`docker logs -t | awk`) + croiser `/captures` ; 1 seule invocation
  `--since` par fenêtre.
- **Comptage watchdog** : « N bannières » = PAR JOUR — compter l'après-dernier
  horodatage de marche (tout le fichier = fausse alerte).
- **Panne machine** (gel, docker mort) : Event Log System AVANT le proxy (Id 26 commit
  charge, Kernel-Processor-Power). Leviers : pagefile, cap WSL2.
- **Déploiement** : règles d'appel (`Invoke-ClaudishDrainedRestart -Recreate -EnvFile`
  obligatoire, détaché + poll `OUTCOME` — grep **sans ancre**, préfixe `[ts]`, détail
  dans `ops-scripts.md` §drain `-Detach` — jamais inline, jamais de handle bloquant sur
  `drain.log`) : `CLAUDE.md` §« Never-Hang Constraints » + `reference.md` §« Pièges ».
  Spécificités absentes du CLAUDE.md : jumeau `<id>_<nom>` Created ⇒ `docker rm`
  avant retry ; bind-mount seul changé ⇒ `compose up -d` no-op silencieux → drain à
  zéro + `--force-recreate`, ou `docker restart` drainé si ni image ni `.env` ne
  changent (relit le bind, préserve l'env).
- **Lire une config claudish** : `python -I scripts/config-view.py <config.json> --path a/b`, jamais `cat`/`sed`/`grep -v` (un filtre par mots interdits a exposé 4 clés le 29/11) : `ops-scripts.md` §config-view.
- **Clé z.ai, fenêtre 5 h épuisée** : un **1308** (quota, reset horodaté) prouve la clé
  ACCEPTÉE (401 = morte) ; même reset sur les deux lanes (`gc@`/`zai@`) ⇒ même compte.
- **Pénurie flotte** : latence headers du hub gonflée par la MARCHE DE CASCADE — un
  canary > 90 s ≠ hub en panne (`/health` 200) ; flap du relais = instrument de l'état
  des lanes du hub, pas un défaut local.
- **Failover** : `roleFromModelName()` et `CLAUDISH_FAILOVER_ROLE_MODELS` :
  `CLAUDE.md` §« Budget Failover ». **JAMAIS config-armer au mur** (tue
  l'auto-recovery) — absent du CLAUDE.md, garde ici.

## Protocole affermi (mandat user 2026-09-12 — non négociable)

Les 5 règles dures : `CLAUDE.md` §« Fleet-Rollout Verification » — quasi
verbatim, chargé dans ce workspace.

Avant d'ouvrir une PR : `docs/reference/review-protocol.md` (ce que la review vérifiera).
Avant de publier un chiffre ou un verdict : `docs/reference/measurement-protocol.md`.

## Harness partagé

Le harness vit dans CE dépôt (`.claude/`, plus gitignoré en bloc — seuls `worktrees/`
et `scheduled_tasks.lock` restent machine-locaux). Tout ajout de règle/skill/agent
utile au cluster passe par un commit ici, jamais un fichier local non partagé.
