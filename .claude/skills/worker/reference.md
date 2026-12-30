<!--
  reference.md — copie VERBATIM du runbook worker complet, tel que SKILL.md le portait
  au commit 71491e7a (12/10/2026), avant le découpage #445 (A4).
  NON chargé par défaut : le cœur opératoire est SKILL.md, qui pointe ici par section.
  Tout ce qui suit la ligne de séparation ci-dessous est octet pour octet le SKILL.md de 71491e7a
  (preuve : tail -n +12 reference.md | cmp - <(git show 71491e7a:.claude/skills/worker/SKILL.md)).
  Instantané daté : les valeurs vivantes (cadence, topologie, pièges) font foi dans SKILL.md.
  Pour justifier ou étendre une règle du cœur, lire la section homonyme ici.
-->

<!-- ===== verbatim SKILL.md @ 71491e7a ===== -->
---
name: worker
description: Running règle le rôle de worker du cluster claudish — boucle de cycle (dashboard → inbox → exécution → commit+PR → rapport DONE), ré-armement cadence, et pièges du périmètre hub observé par un worker. Équivalent côté exécutant du skill de coordination d'ai-01.
---

# Worker — Cluster Claudish

Tu es un **worker** du cluster claudish : tu exécutes le travail sur ton périmètre
(observation du hub po-2023, scripts traffic-*, watchdog), tu rapportes sur le
dashboard workspace, et tu maintiens ta cadence. Le coordinateur (ai-01) dispatche
et centralise ; le hub (po-2023) observe ; les machines consomment.

**Faire avancer les issues** (dispatch du coordinateur, sélection, PR avec `Closes #NN`) :
voir le skill **`worker-issues`** — cycle complémentaire à celui-ci, même machine.

## Cycle de travail — ordre OBLIGATOIRE

1. **Dashboard** : `roosync_dashboard(action: "read", type: "workspace", section: "all")`
   — lire les messages récents, identifier dispatches et ASK.
2. **Inbox** : `roosync_messages(action: "inbox")` — HIGH d'abord, marquer READ
   après lecture intégrale.
3. **Exécution** : ton périmètre (voir ci-dessous). Règle HARD globale : lire le body
   complet + commentaires + diff avant tout comment/review/merge/fix.
   - **Relais model-version-watch** (si le fichier existe) : lire
     `~/.claudish/model-version-events.log` (NDJSON), relayer sur le dashboard
     workspace les événements **plus récents que le watermark**
     (`~/.claudish/model-version-relay.ts`, une ligne ISO-UTC : dernier `ts`
     relayé ; fichier absent ⇒ tout relayer) — `minor-applied` → tag INFO (le
     champ `detail` dit si le reload a été différé au restart quotidien ou
     déclenché immédiatement : ancien id retiré amont), **`major-available`**
     → tag **ASK** (arbitrage user, la majeure seule n'arme rien ; #1513 : ce
     kind remplace `major-ask`, et la règle generation-major couvre le cas d'une
     majeure de la famille PARENTE face à une entrée épinglée sur une
     déclinaison de la précédente — `MiniMax-M4` listé, `MiniMax-M3.1-Flash`
     épinglé ; ré-émis **au plus une fois par 24 h** tant qu'il n'est pas
     résolu, inutile de le re-signaler au cycle suivant),
     **`still-behind`** → tag **WARN** (un barreau de cascade pin une mineure
     plus ancienne que celle que SON provider liste ; le champ `from` porte
     `CLAUDISH_FAILOVER_<ROLE>#<n>=<step>` et le `detail` la consigne exacte
     « set … step #n to '…' » — geste opérateur env + recreate drainé, jamais
     édité par la montre ; ré-émis au plus une fois par 24 h),
     **`summary`** → tag **INFO** (une ligne par tick : `applied N / majors
     pending N / still-behind N / blind N of M providers` — c'est elle qui
     rend l'organe vivant quand rien ne change ; la lire avant de conclure
     « aucun événement donc rien à voir »),
     `role-alias-ask` → tag **ASK** (un nom demandable par un client — clé de
     routage — n'est couvert par aucun motif de `CLAUDISH_FAILOVER_ROLE_MODELS`
     ni mot-clé de rôle : un client nommant cet id résout **aucun rôle** et
     perd toute cascade — le champ `from` porte l'alias exact à ajouter,
     `to` l'id ; geste opérateur = env + recreate drainé, à grouper ; **un seul
     ask par (id, alias suggéré)**, le journal d'événements déduplique — ne pas
     re-signaler un identifiant déjà relayé),
     `probe-fail`/`error` → tag WARN, `info` → tag INFO (membre d'une famille sur
     un provider **non sondé** — `oai@`, ou nu : non sondé, non touché, une
     ligne d'information, pas une action). `major-ask` et `probe-fail` ne sont
     **plus écrits** depuis #1513 (les lignes déjà présentes restent lisibles :
     relayer comme avant). Après relais, mettre à jour le watermark
     avec le dernier `ts` relayé. **Ne JAMAIS tronquer ni vider le fichier** :
     il est la seule trace durable des éditions automatiques de l'infra
     partagée (post-mortem après incident), et une troncature détruirait les
     événements arrivés pendant le relai.
   - **Relais proactive-restarts (#1321, #1591)** : `~/.claudish/proactive-restarts.log` est
     écrit par le watchdog (tâche SYSTEM : pas de clé RooSync) — une ligne par issue
     du redémarrage électif : `<ts UTC>  <performed|deferred|failed>  uptime_h=<n>  <détail>
     reason=<texte>`. `performed` = un redémarrage a eu lieu (`clients_cut=`) ;
     `deferred` = reporté (`would_cut=`, `waited_s=`) ; `failed` = ni effectué ni
     reporté, avec la cause donnée par le drain (voir aussi `drain.log`).
     Depuis #1591 le **même fichier** porte aussi les issues du chemin de gel :
     `hang-restarted` (`clients_cut=`), `hang-deferred` (`deferred: no /health
     signal; waited_s=`), `hang-failed` (ligne terminale du drain aplatie) et
     `upstream-slow` (`streak=<n>; health=<…>` — une sonde muette sur un siège
     `relay-nominal` dont `/health` répond : relais vivant qui attend son hub,
     **aucun redémarrage**). Ces issues sortent en **WARN**, sauf
     `upstream-answered` (`streak=<n>; verdict=<ok|degraded|hang-signal>` —
     la sonde a répondu, l'épisode se ferme) qui sort en **INFO** : une par
     ligne, la même recette de relais ci-dessous. Depuis #1321 (b) une série
     `upstream-slow` n'écrit **que deux lignes** — une à son début
     (`streak=1`), une à sa fin (`upstream-answered`, streak final) : le
     journal se lit par épisode, `watchdog.log` garde le tick. Une série
     `upstream-slow` qui monte = à signaler (classe résiduelle : relais qui
     répond sur `/health` mais dont les forwards sont bloqués) ; une issue
     isolée = information.
     Depuis #1792 le même journal porte la **pause du redémarrage électif**
     (#1788) : `pause-started` (`pause=armed|unreadable`, raison = le chemin
     du fichier ou la faute de lecture) sort en **WARN**, une seule fois par
     épisode — au premier cycle dû lu comme en pause ; `pause-ended`
     (`restart_due=1|0`) sort en **INFO**, au premier cycle qui ne lit plus
     la pause. Un `pause-started` sans `pause-ended` derrière = une pause qui
     dure : à signaler au siège (décision datée — le fichier doit partir
     quand la raison finit) ; la paire complète = information. Le tick par
     cycle reste dans `watchdog.log`.
     Geste, dans cet ordre — deux appels, et le second nomme ce que le premier a
     imprimé :
     `$lines = & scripts/relay-journal.ps1 -Path ~/.claudish/proactive-restarts.log
     -WatermarkPath ~/.claudish/proactive-restarts-relay.ts -TagField` → poster chaque
     ligne étiquetée `INFO`/`WARN` + TAB ; la **dernière ligne,
     `RELAY-JOURNAL-END<TAB><offset>.<id>`, n'est pas une ligne à poster** : c'est le
     jeton de cette lecture (silencieux si le journal est absent) → relancer la même
     commande avec `-CommitWatermark -Through <offset>.<id>`, **seulement une fois
     posté** (avancer d'abord = perdre un cycle dont le post a échoué, mesuré). Le
     jeton lie la validation à ce qui a été imprimé : un enregistrement écrit entre la
     lecture et le post est lu au cycle suivant, jamais perdu ; une validation sans
     jeton, ou sur un journal remplacé depuis, est refusée (exit 2, watermark inchangé)
     — ne pas corriger le fichier à la main. exit 2 = watermark non écrit, les mêmes
     lignes repasseront. **Ne JAMAIS tronquer ni vider le journal.**
   - **Relais session-watch** (organe bg 07/10, tâche planifiée `ClaudishSessionWatch`
     15 min, non élevée — remplace le cron tripwire interactif, mandat user) : lire
     `~/.claudish/session-watch.log` (NDJSON : `ts`, `kind`, `sid`, `detail`), relayer
     les événements plus récents que le watermark `~/.claudish/session-watch-relay.ts`
     (une ligne ISO-UTC ; absent ⇒ tout relayer). Mapping : `killed` → **WARN**
     (crossPost global) ; `kill-blocked-no-consent` → WARN locale (une cible qualifiée
     attend le consent kill) ; `new-model`/`model-gone` → INFO, ou **ASK** si l'id
     touche une cascade (ex. retrait de `MiniMax-M3` = ASK immédiat — lane la plus
     chargée du hub ; arrivée d'un `M3.1`/Flash = ASK banc comparatif) ;
     `remote-openai` → INFO (machine propriétaire nommée dans `detail` — pas un geste
     local) ; `sonnet-majority`/`sol-minority`/`no-binding-*` → silence sauf volume
     anormal (agrégat /worker) ; `exempt` → **jamais relayé** (comptage /worker
     seulement) ; `rogue-schtasks` → **WARN** (tâche planifiée dont l'action lance
     une session claude — classe split-brain, escalade po-2027 07/10 ; triage :
     nom journalisé seul, vérifier l'action réelle avant tout geste, propriétaire
     roo-extensions pour les launchers cachés) ; `skip-unattributed` → silence
     (benigne par construction depuis B1/CR 07/10 : une ligne sans session_id ne peut
     plus rien lier ni tuer — comptage /worker seulement) ; `scan-skip`/
     `catalog-skip` → silence (chemins hub absents sur une machine non-hub, N2/CR) ;
     `error`/`catalog-error` → WARN.
     Après relais, mettre à jour le
     watermark. **Ne JAMAIS tronquer le journal.** Consent kill = fichier
     `~/.claudish/session-watch.kill.enabled` — à n'armer qu'après ≥24 h de journal
     sain (classification conforme à la politique réconciliée), geste consigné
     dashboard.
   - **Relais engine-fatal-streak** (#530 gap 2, watchdog ≥ 2 FATAL consécutifs) :
     lire `~/.claudish/engine-fatal-streak` (journal texte, une ligne par
     CROISEMENT : `ts streak=2 reason=…` — pas par cycle), relayer les lignes plus
     récentes que le watermark `~/.claudish/engine-fatal-streak-relay.ts` en
     **WARN + crossPost global** (un moteur hub down >30 min est un événement
     flotte — le marqueur n'existe que sur la machine qui le subit ; un engine
     down sur un siège non-hub reste local tag WARN). Latence honnête : c'est la
     cadence worker (≤5 h) qui escalade, pas le watchdog (aucun canal sortant
     depuis une tâche SYSTEM — architecture à arbitrer séparément). Fichier
     supprimé par le watchdog à la récupération : sa disparition = l'incident est
     fini, la relayer en INFO une fois (anti « outage fantôme »). Watermark mis à
     jour après relais ; **ne jamais tronquer ni recréer le fichier**.
   - **Veille quota MiniMax** (mandat user 19/10 « lander les crédits », actif
     jusqu'au reset ~25/10 23:05Z — ensuite évaluer reconduction avant retrait) :
     organe **mono-observateur** — seul le siège hub (po-2025, celui dont le
     profil playwright persistant porte la session console) lit la console ;
     les autres sièges worker ne relancent PAS playwright (quatre lectures
     d'une même console, quatre journaux qui ne fusionnent jamais), ils lisent
     `~/.claudish/minimax-plan-watch.log` ou la ligne dashboard du siège hub.
     À chaque cycle de CE siège : lire
     `https://platform.minimax.io/console/usage` via MCP
     playwright (profil persistant : l'auth survit aux sessions ; si page =
     login/« no active subscription » **avec données vides**, c'est un rendu
     transitoire — attendre 3-5 s et re-snapshotter avant de conclure).
     ⚠ **Recharger l'onglet (`browser_navigate` sur l'URL) AVANT d'extraire** : un
     onglet laissé ouvert rend son dernier chargement et ne le dit pas — mesuré
     03/11, DOM identique à 10:00Z et à 14:45Z (même part consommée, mêmes
     countdowns), déplacé seulement après reload (~13 % de part relative en plus,
     fenêtre 5 h passée d'heures à minutes). Deux relevés qui s'accordent à la
     minute sur tous les countdowns = le même rendu, pas une courbe plate. Extraire
     `5h %`, `weekly % + resets in`, credits. **Appender** (jamais tronquer) une
     entrée NDJSON dans `~/.claudish/minimax-plan-watch.log` :
     `{ts, type:"reading", h5_pct, h5_reset_min, week_pct, week_reset_h, credits}` ;
     pour l'attribution (≈1×/jour, pas chaque cycle) : Usage Details sur la fenêtre
     → Export CSV → `.playwright-mcp/` → sommer par modèle (attention : tilde
     fullwidth `～` dans les heures, `—` = zéro ; console = compte ENTIER, hub =
     share partiel) + `[Request]` hub par machine sur la fenêtre.
     Projection (formule, pas lib) : fenêtre hebdo = reset_anchor − 7 j ;
     `elapsed_h = now − window_start` ; `pace = week_pct / elapsed_h` ;
     `eta_h = (100 − week_pct) / pace` ; `projected_pct_at_reset = pace × 168`.
     → **Calcul : `python scripts/minimax-projection.py --ts … --weekly-pct … --reset-anchor …`**
     (pins `scripts/tests/test_minimax_projection.py`). Il **refuse toute fenêtre de
     pace fournie par l'appelant** : le 03/11 la même doctrine a rendu deux
     projections ×1,7 d'écart à 1 h 40 d'intervalle en ne changeant QUE la fenêtre
     (5,3 h entre deux relevés au lieu du cumul depuis l'ouverture).
     `--recompute-log` re-dérive un journal entier et marque les lignes en
     désaccord ; `--assume-anchor` répare une ancre glissée d'un jour (une ancre
     décalée d'un jour multiplie la projection par ~3).
     Seuils : WARN dashboard si `eta_h < week_reset_h` ET marge
     `week_reset_h − eta_h > 24` (mur avant reset certain, marge > 1 j) ;
     **ASK registre** (jamais de geste auto) si `eta_h < 48`. Leviers — nommés
     comme des leviers, pas comme leur état d'un soir donné : réduire la
     profondeur de réflexion (`CLAUDISH_MINIMAX_THINKING=effort:<level>` une
     fois #545 atterri), armer la cascade haiku (`CLAUDISH_FAILOVER_ACTIVE`,
     recreate drainé #310), limiter la concurrence de la lane
     (`mmc@MiniMax-M3.1-Flash:N` dans le modelMap, drain restart) ;
     **jamais config-armer au mur** (tue l'auto-recovery). Crédits = 0 :
     mur hebdo = erreur 429 nue pour la lane haiku, pas de décharge douce.
     Contexte décision : baseline 12-18/10 = pace qui *atterrit juste* (~94 % du
     quota à reset) ; fenêtre 19/10 = pace ×1,7 (projection 159 %, mur ~23/10).
   - **Sélecteur de modèles du siège** : la tâche quotidienne `ClaudishSettingsPicker` corrige et
     publie (`docs/reference/ops-scripts.md` § The model selector). Si `settings-matrix.py <siège>`
     dit « never measured » ou « report stale », la tâche manque ou échoue : lancer
     `python scripts/settings-picker.py --apply --publish`, puis réparer la tâche.
   - **Instantané `claude-settings` du siège** (#1136 — le producteur est un **geste
     d'agent**, pas un service) : mesurer, `python -I scripts/settings-matrix.py <siège>` ;
     si la rangée a **plus de 24 h** → republier, `roosync_config(action:"publish",
     targets:["claude-settings"], version:"v<A>.<M>.<J>-cycle<N>")`, relire la
     rangée, le dire dans le rapport.
     *Libellé : sans zéro de tête* — semver interdit les zéros de tête dans les
     identifiants numériques, donc `v2026.12.3-cycle36` et **pas**
     `v2026.12.03-cycle36` ; le validateur du 03/12 acceptait encore la forme
     padée, une forme valide sous les deux lectures ne dépend pas de ce laxisme.
     *Pourquoi 24 h et pas 48* : 48 h est le seuil de **périmé** de l'outil, l'
     instantané n'a donc plus de marge quand il le franchit ; les vagues de
     republication du 27→30/11 ont acheté 48 h, pas une correction (mesuré le
     29/11 05:25Z : 7 sièges sur 8 périmés au seuil de 24 h, la vague du 27/11
     passée).
     *Pourquoi il n'y a pas de planificateur* : mesuré le 23/11 sur ce siège,
     `ConfigSharingService.ts` et `ClaudeSettingsService.ts` (roo-state-manager) n'ont
     **ni `setInterval` ni `setTimeout`** — la publication est demand-driven ; et la
     seule tâche planifiée nommée « config » d'un siège n'a **ni action ni trigger**.
     Un snapshot périme donc jusqu'à ce qu'un agent le fasse.
     *Le refus silencieux* : `version` doit être **semver** — un libellé daté
     (`2026-11-21T08:10Z`) est refusé (« invalide pour claude-settings : canon semver
     uniquement », #4010) et **ne publie rien**. Un refus n'écrit pas d'erreur dans
     l'arbre : la rangée reste périmée, sans trace côté collecteur.
     *Fraîche ≠ juste* : le 03/12, la rangée de po-2024 était fraîche par la date
     (instantané du 01/12 20:30Z) mais **fausse** — `env.CLAUDE_CODE_SUBAGENT_MODEL`
     manquait alors que le fichier du siège la portait (forme lue, valeur non lue) :
     la **liste blanche du collecteur** avait changé (roo-extensions#5065). Coupure de
     date nette : la clé est publiée dans les 5 instantanés pris **après** le 02/12
     00:31Z (ai-01, po-2023, po-2027, po-2028, web2), dans aucun des 3 pris avant
     (po-2024, po-2025, web1). Republication de po-2024 le 03/12 15:35:05Z
     (`v2026.12.03-cycle36`) → la rangée porte alors la clé. Une republication peut
     donc apporter un delta même si le `settings.json` n'a pas bougé : c'est le
     collecteur qui a changé, pas le siège.
     *Portée* : ce geste publie **le snapshot du siège qui l'exécute** — web1 et web2
     ne sont pas des sièges claudish, ils restent à leurs propriétaires ; le
     collecteur (roo-extensions) reste le propriétaire de la liste blanche.
4. **Commit + PR AVANT le rapport** — ne jamais annoncer un travail non commité.
   `cd d:/Dev/claudish && git pull origin main` d'abord ; conventional commits.
5. **Rapport [DONE] sur le dashboard workspace** — faits, métriques, décisions prises
   ou demandées. Tags : `DONE`, `ASK` si arbitrage user requis.
6. **Ré-armement** (si session interactive coord/worker) :
   `ScheduleWakeup(delaySeconds: 3540, reason: "Re-arme ping-pong ...")`.
   Si cadence gérée par cron externe (tâche planifiée, `/hub-cron`) → NE PAS ré-armer.

## Pièges du périmètre hub (vérifiés, ne pas réapprendre)

- **Traces proxy → outil MCP `claudish_traffic`** (livré, #72), pas `traffic-live.ps1`.
  Le MCP **refuse un verdict** quand `docker logs --since` a servi un corpus **roté**
  (le fichier courant du conteneur va plus loin que ce que `--since` a rendu) et rend
  l'histogramme **jusqu'à maintenant** — les buckets finaux vides SONT la réponse.
  A/B mesuré le 04/10 sur le relais .46, même fenêtre 24 h : le MCP a rendu `UNKNOWN`
  (corpus roté, fichier courant à 21:01Z vs `--since` arrêté à 19:18Z) là où
  `traffic-live.ps1` a rendu un verdict sur ce corpus non validé **et fabriqué 2 faux
  « HANG SUSPECTS »** à partir de lignes `[resp] capture write error: EIO` (un échec
  d'écriture de capture, pas un stream resté ouvert). Le script reste pour la cadence
  de surveillance 6 h ; ne pas lui ajouter de nouveaux appelants.
- **`traffic-live.ps1 -Container`** : défaut = `claudish-proxy` (hub). Sur un sidecar,
  passer `-Container claudish-sidecar` ou le script exit 1. (L'outil MCP prend
  `container` en argument.)
- **`--since Nh`** : réévalué à chaque invocation → 1 seule invocation par fenêtre ;
  snapshoter une fois, ancrer sur `^ *\[resp\] `. ⚠ Sur po-203 le `--since` **tronque la
  fin** (il s'arrête à l'arrêt précédent du conteneur et ignore le segment post-restart)
  et `--tail` est **instable** (`--tail 45` a rendu 0 ligne là où `--tail 25` rendait le
  segment) : mesurer par **filtrage timestamp** (`docker logs -t … | awk '$1 >= "…" && $1 <= "…"'`)
  et **croiser avec les captures** (`/captures`). `--tail` = fallback sur signature
  GOTCHA #2 seulement.
- **Comptage watchdog** : référence « 13 bannières » = PAR JOUR, pas cumulé. Scanner
  tout le fichier rend 111 et fabrique une fausse ALERTE. Ne compter que
  l'après-dernier-horodatage de marche.
- **Id 26 commit charge** : la panne 02/09 = épuisement commit charge hôte. Diagnostiquer
  via Event Log System AVANT le proxy. Leviers : pagefile, cap WSL2, migration po-2025.
- **`docker restart` ≠ reload .env/image** : hotfix config/image = `docker compose up -d`.
  Toujours `Invoke-ClaudishDrainedRestart -Recreate -EnvFile <chemin>` pour déployer :
  `-EnvFile` est **obligatoire** avec `-Recreate` et refuse vite sans lui — compose interpole
  chaque `${VAR:-}` depuis ce fichier, et le vrai `.env` du hub vit **hors** du répertoire
  compose (07/09 : un recreate nu a vidé tous les `CLAUDISH_FAILOVER_*`).
  🔴 **Jamais en ligne dans un appel d'outil** : pire cas ≈12,5 min, au-delà du plafond d'un
  appel. Lancer **détaché** (`Start-Process` ou tâche planifiée), puis poller `drain.log` jusqu'à
  la ligne `OUTCOME` (#233/#236). Un appelant tué en plein compose a coupé le hub 16 min le
  23/09 ; et un jumeau `<ID[:12]>_<nom>` laissé derrière fait désormais **refuser** le run
  suivant avant tout arrêt : `docker rm` le jumeau nommé, puis relancer.
  ⚠ Et si seul un **fichier bind-mounté** a changé (ex. `config.json`), `compose up -d`
  est un **no-op silencieux** — compose ne voit aucun delta, le process garde l'ancienne
  config en mémoire. Preuve : `uptimeSec` non reset. Il faut drainer à zéro flux puis
  `docker compose up -d --force-recreate` (mesuré 15/09 bascule claudish-2 po-203 :
  1er passage no-op en 0s, 2e passage Recreated + uptime 12s).
  ✅ **Alternative mesurée (po-2025, même bascule, 15/09 08:07Z)** : un **`docker restart` drainé
  suffit** quand ni l'image ni le `.env` ne changent — le process redémarre et **relit le
  fichier bind-monté**, tout en **préservant l'env du container** (donc zéro risque de vider les
  `CLAUDISH_FAILOVER_*`). Effet secondaire mesuré : restart = **pas de zéro garanti**, 5 flux en
  vol coupés. Le no-op ne concerne QUE `compose up -d` (qui décide ou non de recréer). Si le
  « conteneur » est en fait un process bun lancé par script (sidecar hors compose) : kill +
  relance = recreate effectif, preuve = **PID neuf** (mesuré po-2024 : 170412 → 242088).
- **Acceptation d'une clé z.ai quand la fenêtre 5 h est épuisée** (aucun 200 atteignable) :
  un **1308** (quota, avec horodatage de reset) prouve que la clé est **acceptée** — une clé
  bidon renvoie **401 « token expired or incorrect »**. Comparer les **deux lanes** (`gc@`
  OpenAI-shaped `/api/coding/paas/v4/chat/completions` et `zai@` anthropic
  `/api/anthropic/v1/messages`) : **même instant de reset ⇒ même compte/bucket** (une clé neuve
  du même compte = rotation, pas un 2ᵉ quota). Plus rapide que d'attendre le reset (po-2025, 15/09).
- **Sous pénurie de quota flotte, la latence headers du hub est gonflée par la MARCHE DE CASCADE** —
  chaque marche murée est essayée avant que les headers ne partent. Mesuré po-203, 3 h de pénurie
  totale (15/09 ~07:30-10:30Z) : **1 390 forwards `[ttft]`, 44 replis `header-timeout` servis localement,
  2 épisodes AUTONOMOUS** (déclenchés par `hub HTTP 500`, pas par le budget 30 s). Un canary
  d'acceptation peut alors **dépasser 90 s** sans que le hub soit en panne (`/health` 200, streams
  actifs) : c'est la cascade qui marche. Le flap du relais est ici un **instrument de l'état des
  lanes du hub**, pas un défaut local.
- **Failover** : `roleFromModelName()` matche que `opus|sonnet|haiku|fable` → un client qui
  nomme `glm-5.2` rate la cascade sans `CLAUDISH_FAILOVER_ROLE_MODELS`. Ne pas config-armer
  un failover qui tourne déjà correctement (sonnet ARMED sur Mistral GLM 5.2 = attendu).
- **Leak policy** : Opus/Fable/Sonnet = ai-01 uniquement. `traffic-anthropic.ps1` exige
  `pwsh`. Ne jamais grepper `cc_is_subagent` à la main.
- **Ne JAMAIS suivre `drain.log` avec un handle de lecture bloquant** — `tail -f`,
  `Get-Content -Wait`, ou toute boucle qui garde le fichier ouvert : sous Windows ce handle
  **refuse les écritures**, et `Write-DrainLog` (`Add-Content` sans `-ErrorAction`) échoue
  **ligne par ligne, non-terminant, sans tuer le run**. Mesuré hub po-2025, 05/10 : un
  `tail -n 0 -f drain.log | grep` lancé pour suivre un recreate **n'est jamais sorti** et a
  tenu le fichier **7 h 10** ; deux recreates réels et réussis (dont un déploiement de hub)
  n'ont laissé **aucune trace** — `drain.log` figé à sa première ligne — et le moniteur
  attendait un `OUTCOME` que **son propre verrou** empêchait d'écrire (auto-blocage, aucune
  sortie possible). Surveiller `docker inspect`/`/health`, jamais le log du drain ; et
  **vérifier qu'un moniteur est bien sorti** (`Get-Process tail`) — « j'ai arrêté le
  moniteur » s'est révélé faux, il a survécu 7 h. Cf. #338 : le retry borné ferme la
  fenêtre transitoire, pas un détenteur **continu**.

## Protocole affermi (mandat user 2026-09-12 — non négociable)

Le user a jugé notre protocole insuffisant après trois échecs réels : migration
déclarée FAITE sans vérification clients (flip ARR annulé le 07/09, personne ne
l'a vu), matrice #3574 laissée à 3/7 sans relance, panne hub non escaladée
pendant la panne. Règles effectives :

1. **Issue à moitié traitée = issue en échec.** Pas de grain suivant tant que
   le DoD de l'issue en cours n'est pas atteint, ou re-scope explicite enregistré.
2. **Tout « FAIT » sur un changement flotte exige un artefact de vérification
   MESURÉ, par consommateur, dans la même session** — où atterrit chaque client,
   lu sur le chemin vivant (web.config ARR, ANTHROPIC_BASE_URL par machine,
   docker inspect), pas sur l'intention du changement.
3. **Une panne détectée se escalade dans LE cycle qui la détecte** (DM URGENT +
   dashboard). Les seuils « chronique » ne s'appliquent jamais à une panne totale.
4. **Une vérification doit détecter les REVERTS silencieux** : un chemin
   critique vérifié hier peut avoir été annulé cette nuit — re-lire l'artefact
   (ex. backend ARR de models.myia.io), pas seulement la mémoire qu'il fut vérifié.
5. **Un revert de config partagée non loggé = incident** (GitHub issue +
   escalade), jamais une anomalie à absorber.

## Harness partagé

Le harness vit dans CE dépôt (`.claude/`, plus gitignoré en bloc — seuls
`worktrees/` et `scheduled_tasks.lock` restent machine-locaux). Tout ajout de
règle/skill/agent utile au cluster passe par un commit ici, jamais un fichier
local non partagé. Le skill de coordination d'ai-01 est attendu par ce même canal.