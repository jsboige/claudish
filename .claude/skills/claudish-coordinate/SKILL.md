---
name: claudish-coordinate
description: Cycle de coordination claudish sur myia-po-2025 (siège du hub, coordinateur depuis le 05/12, cron 2 h) — veille des lanes (crons, condensations, saturation, PAYG) et arrêt-pour-passation, files profondes aux workers, reviews/merges exigeants, santé hub/relais, trafic et leak-policy, relais au global de ce qui attend le user, bilan [DONE]. À invoquer au réveil du cron ou sur demande du user.
---

# Cycle de coordination claudish — myia-po-2025 (siège du hub)

> **Siège po-2025 seulement** : sur toute autre machine, ne pas exécuter ce skill, prendre `worker`.
> **Cœur opératoire.** Mesures, incidents et historiques : [`reference.md`](reference.md), **non chargé** ; le
> lire par section pour justifier ou étendre une règle (l'ancien siège ai-01 : reference.md § Siège ai-01).
> **Budget de ce fichier : ≤ 16 Kio** (EPIC #445, gate `harness-budget.test.ts`) : un ajout = une ligne ici + son détail dans `reference.md`.

## Cadence et mandats

- **Cron `7 */2 * * *`** (heure locale), armé le 05/12 quand le user a déplacé le siège coordinateur sur
  le hub. **Tir léger** à chaque réveil : phases 0, 1,
  2, L, 7. **Cycle complet** (phases 3 à 6 en plus) si le dernier cycle complet date de plus de 6 h, ou sur
  demande du user.
- **Un seul cron sur le siège.** Avant de réarmer depuis une autre session, faire confirmer le retrait de
  l'ancien par la session qui le porte (arme d'abord, l'autre cède ensuite). Un changement de cadence :
  `CronCreate` **et** patch de ce fichier dans le même geste.
- **Le modèle est le choix du user** (Opus depuis le 05/12). Le cron hérite du modèle de la session qui
  l'arme : vérifier le modèle avant tout réarmement.
- Armé juste après un créneau, le cron **tire en rattrapage** (pas un double-fire) : le dire au bilan.

**Mandat coordinateur (user, 18/09 — verbatim : reference.md § Cadence)** — faire avancer les issues en
dispatchant du travail aux workers, avec des reviews et merges exigeants :
1. **Aucun cycle idle** : la surveillance est le socle, pas le livrable.
2. **Une file profonde par worker** (Phase 4c). Un worker en « file vide » = défaut de dispatch.
3. **Reviews et merges exigeants** : le merge n'est pas l'issue par défaut d'une PR.

**Mandat veille des lanes (user, 05/12 ; sources : reference.md § Mandats du 05/12)** — surveiller crons,
condensations et saturation de chaque lane, demander l'arrêt-pour-passation d'une lane mesurée saturée,
relayer au `global` ce qui attend le user, et surveiller le PAYG de chaque lane en continu, le thrashing
d'abord. Procédure : `docs/reference/lane-surveillance.md`.

**Mandat tokens (user, 12/10, EPIC #445)** — chaque cycle avance au moins un grain de #445 ; tout levier
nomme le contrôle qu'il touche (en principe aucun : on vise la redondance).

## Identité, périmètre, topologie

| | |
|---|---|
| Machine | `myia-po-2025` : le hub **et** le coordinateur |
| Workers | `ai-01` (relit les PR de ce siège : le producteur ne se relit pas), `po-2023`, `po-2024`, `po-2027` (hub par le WAN), `po-2028` · `po-2026` file courte |
| WAN | `models.myia.io` : IIS po-2023 → `.50:3000` ; porte po-2027 + crons hors site |
| Périmètre | workspace `claudish` ; la veille des lanes **mesure** toute la flotte, elle n'agit dans aucune autre lane |
| Hub | conteneur local `claudish-proxy`, port publié `:3000` ; mes propres sessions passent par lui → tout recreate est **drainé** (`scripts/claudish-drain.ps1`) |
| Relais | `http://192.168.0.46:3000` (po-2023) — maillon de flotte, pas le hub |
| Captures | corpus du hub, local : `D:\claudish-captures` (+ `upstream-errors.log`) · archives `<gdrive>\Backups-Cloud\claudish\captures-YYYY-MM-DD.7z` |

Sonder **hub ET relais** : deux hystérésis indépendantes. Une valeur périmée ici se propage en silence : la
corriger dans le geste qui la rend fausse.

## Le cycle

Protocoles (à lire au moment d'agir) : review/merge → `docs/reference/review-protocol.md` · chiffre ou
verdict → `docs/reference/measurement-protocol.md` · relais/hub → `docs/reference/relay-diagnosis-protocol.md`.

### Phase 0 — Cron (entrée)

`CronList`. Si le job est absent, le réarmer **immédiatement** :

```
CronCreate(cron: "7 */2 * * *",
           prompt: "Cycle de coordination claudish (myia-po-2025, siège du hub). Lis d:\dev\claudish\.claude\skills\claudish-coordinate\SKILL.md et exécute le cycle : tir léger (phases 0, 1, 2, L, 7), cycle complet si le dernier date de plus de 6 h. Aucun cycle idle.",
           recurring: true)
```

Le prompt pointe le **fichier** : un skill créé en session n'est pas hot-loadé. Le job est session-only et
peut disparaître sans signal ; seul le user ou un pair voit la perte du déclencheur.

### Phase 1 — Contexte

```
roosync_dashboard(action:"read", type:"workspace", section:"all")   # jamais section:"status" seul
roosync_messages(action:"inbox", status:"unread", from:":claudish", limit:20)   # DMs des lanes claudish
roosync_messages(action:"inbox", status:"unread", priority:"URGENT", limit:20)  # filet : URGENT de toute lane
roosync_messages(action:"inbox", status:"unread", priority:"HIGH", limit:30)    # filet : HIGH d'une AUTRE lane adressé à `:claudish`
```

- Lire l'inbox **avant** d'écrire une attente : un go attendu peut y dormir. DM traité → `mark_read` un par
  un ; jamais `bulk_mark_read`. L'index démarre froid : rappeler après la Phase 2 avant de conclure « rien ».
- Messages de session Claude-Code reçus des autres sessions de cette machine : les traiter dans le tour.

### Phase 2 — Santé infra

```bash
curl -s --max-time 6 http://127.0.0.1:3000/health        # HUB (local)
curl -s --max-time 6 http://192.168.0.46:3000/health     # RELAIS (pas le hub)
curl -s -m 8 -o /dev/null -w '%{http_code}\n' https://models.myia.io/health  # WAN
docker ps --format '{{.Names}}\t{{.Status}}'
```

- `uptimeSec` ≈ 0 = restart. **Un restart se diagnostique à l'échelle de l'hôte** ; causes à écarter
  d'abord : compaction nocturne (~00:47Z → 02-03Z), restart proactif du watchdog (03:00-06:00 locale),
  deploys et recreates annoncés. Seul un épisode sans cause mérite une enquête.
- **L'état de la cascade se lit par valeur**, jamais en dumpant l'env : `docker exec claudish-proxy sh -c
  'printf "%s\n" "$CLAUDISH_FAILOVER_SONNET"'` (une variable nommée, non secrète, à la fois).
- `settings.json` de chaque machine (user 20/10) : `scripts/settings-matrix.py` + la ligne de forme postée
  par chaque lane ; un drapeau d'instantané n'est pas une mesure (reference.md).

### Phase L — Veille des lanes (chaque tir)

Procédure, seuils et canaux : `docs/reference/lane-surveillance.md`. À chaque tir :

1. **Journal des crons** — `CronList` ici ; ids postés par chaque lane (armement, suppression) ; transcripts
   locaux de la machine. Le journal vit dans la fiche mémoire `lane-cron-journal` du siège. Défauts à
   relever : lane sans cron qui devrait en avoir, deux crons sur une lane, cron qui tire après un arrêt
   annoncé.
2. **Condensations et saturation** — `python -I scripts/compaction-census.py --per-session
   D:/claudish-captures <depuis> <jusqu'à>` (format `2026-12-05T16-00-00`, tirets), en arrière-plan,
   sortie dans `.tmp/`, **un seul lecteur de captures à la fois**. Session → siège : `Primary working
   directory:` dans la capture. **THRASH ou SAT (depuis #1467)**, et plancher nettement au-dessus de celui
   d'une session neuve de la même lane sur **deux tranches consécutives** (sinon plancher structurel : le
   levier est l'amincissement, pas l'arrêt) → arrêt-pour-passation demandé à la lane (mention
   `machine:workspace` + message de session si elle tourne ici), vérifié par effet, puis porté au relais.
3. **Qui paie** — `python scripts/payg-by-role.py --hours 2` et les lignes `[Failover] WALK` du log du hub.
   Les refus z.ai se classent par la **phrase** du fournisseur dans `upstream-errors.log` (« Rate limit
   reached for requests » = simultanéité, « Usage limit reached for 5 hour » = fenêtre 5 h), jamais par
   `code=` dans `docker logs`. Une part PAYG qui monte s'escalade **dans le cycle** (`global` `ASK-USER`,
   levier proposé) ; aucun changement de cascade ni de qui paie sans accord explicite du user.
4. **Relais au `global`** — une seule entrée `ASK-USER` titrée « Relais coordinateur : lanes arrêtées et
   gestes en attente du user », distincte de celle des questions de la lane, mise à jour sur changement.
5. **Pouls par lane** (#1337 point 3) — au premier tir de chaque jour UTC, pour chacun des **3 derniers
   jours clos** D : deux `roosync_dashboard` `action:"census"`, `aggregate:true`, tags
   `DONE`/`BLOCKED`/`DEGRADED`, sans `type` (toute la flotte), `since:` minuit UTC de D puis de D+1,
   chaque réponse enregistrée dans `.tmp/`, puis `python -I scripts/lane-pulse.py record --since
   <minuit D> --until <minuit D+1> --from <D.json> --from-until <D+1.json>` : une ligne d'agrégats par
   jour dans `~/.claudish/lane-pulse.jsonl` (local, hors git). Jours clos seulement : le census ne
   compte que les rangées archivées (mesuré 14/12 : `total: 0` à 01Z pour le jour en cours).
   `record` refuse et n'écrit rien si l'archive a bougé entre les deux lectures — relire la paire.
   `read --days 7` sert la série. Contrat : `docs/reference/traffic-analysis.md` §Scripts.

### Phase 3 — Trafic et leak-policy (cycle complet)

`claudish_traffic(container:"claudish-proxy", since:"6h", bucket_minutes:60)` (MCP, #72) par défaut ; il
rend `UNKNOWN` sur un corpus roté : croiser avec `--tail N` (N ≤ 800) et borner la fenêtre.

- **Verdict leak-policy** : `python scripts/native-consumption.py --leak-policy --since <J>T<HH> --until <+1 h>
  --captures-dir D:/claudish-captures`, **un lot ≤ 1 h par cycle, jamais relancé**. Facturé = backend qui a
  servi (`resp-*-native-*`). **Exit 3 = verdict refusé** (reference.md § Phase 3). Depuis #1452 l'axe lane
  compte des **sessions** (`lanes=<dossier>:<sessions>s/<requêtes>r`, chaque session sous son dossier
  dominant ; le dossier est un attribut) : un seau à `0s` n'est qu'un passage, et `sessions (top 3)` donne
  le mélange de dossiers des plus grosses sessions.
- **Politique Opus** (user 31/08, 20/10) : Opus réservé aux lanes d'ai-01, plus les exceptions datées
  (CoursIA-3 po-2024 ; ce siège coordinateur sous Opus, décision user du 05/12). Signaler un Opus qui
  **dure** ailleurs, pas un usage ponctuel. Signature d'un leak, boucle de détection : reference.md § Phase 3.
- `cc_is_subagent=true` vit dans le corps de la requête (capture), pas dans `docker logs`.

### Phase 4 — Dépôt et PRs

```bash
git fetch origin && git status -sb && git log --oneline origin/main -5
gh pr list --repo jsboige/claudish --state open --json number,title,headRefName,createdAt,files
```

- Comparer avec `origin/main` fetché. **Collisions** : tous poussent sous `jsboige`, comparer les `files`.
- **Avant review ou merge** :
  - `Closes #NN` dans le body **et** dans les commits de branche (`git log origin/main..<branche>`) ;
  - rejouer en local ; les checks `test` (#934) et `typecheck` (#982) du workflow `Test` font foi pour la
    suite bun et le typecheck cli (ni Pester, ni `test:scripts:py` : `scripts/` se rejoue ici, sous pwsh 7
    et 5.1) ; PR sans run `pull_request` → `gh workflow run test.yml --ref <branche>` ;
  - un AC « N runs verts » compte les exécutions par `started_at` (reference.md § Phase 4) ;
  - une mutation sur chaque garde ajoutée.
  - Pas de merge sur un CR non adressé. Mes CR sont des **commentaires** : « attend TON push » dans la file.
- **Les PR produites par ce siège** se relisent par ai-01 (ou un autre worker) ; je ne fusionne qu'après ce
  verdict.

### Phase 4c — Dispatch : file profonde par worker

Ce qui entre dans la file : `docs/reference/coordination-program.md`. Contexte et mesures : reference.md § Phase 4c.

- **~10 grains ordonnés par worker** : 6-7 principaux (retours de review d'abord, puis sa zone) + 3-4 **de
  repli**, sans dépendance à un merge ni à une fenêtre. Grain bloqué → `[BLOCKED] #NN — attend X`.
- Chaque grain porte son issue, un AC vérifiable et sa taille. `[CLAIMED] #NN` au démarrage. Un grain qui
  tient seul : gabarit `.github/ISSUE_TEMPLATE/grain.md` (`docs/reference/delegation-protocol.md`).
- **Cohérence** : une zone par worker ; deux files ne portent ni le même grain ni les mêmes fichiers. Pas
  de PR empilée. La file **se renouvelle** en entier (corps d'abord dans `.tmp/q<id>-<w>.md`).
- **Joindre une lane vite** : échelle des canaux de `lane-surveillance.md` (message de session ici, DM ou
  mention, `[WAKE-CLAUDE]` = `claude -p` headless neuf, jamais la conversation interactive).
- Au bilan : grains dispatchés vs livrés, par worker.

### Phase 4b — Consoles fournisseurs (1 relevé/jour suffit)

`python scripts/console-tabs.py series` (relevé consolidé, copie Drive partagée en repli ; consoles en
**lecture seule**) ; relevé MiniMax de ce siège (mono-observateur). La passe quotidienne
(`provider-consoles-reader.py`, valide si `read` = 11, puis `console-tabs.py publish`) reste sur ai-01,
worker depuis le 05/12 : un grain récurrent de sa file. Chiffres d'usage, **dashboard interne seulement** ;
jamais une URL devinée ni un clic dans les fenêtres du user. URLs, réauthentification : reference.md § Phase 4b.

### Phase 5 — Questions au user

Uniquement sur le dashboard **`global`** (mandat user posté sur le `global` le 05/12 à 15:48Z) : une entrée
`ASK-USER` par lane, mise à jour sur changement, format en 5 champs (ce qui se passe, ce qui est demandé, ce
qui arrive sans réponse, recommandation, échéance) avec l'âge. Toute lane restitue celles de tout le monde en
lisant le `global`. Aucun registre local dans les lanes claudish (le texte flotte de `~/.claude/CLAUDE.md`
§ User Arbitration se met à jour côté roo-extensions).

### Phase 5b — Contrôle des gestes (mandat user 07/09)

- **Gate ex-ante** : tout geste infra ou trafic d'une lane claudish (recreate, `.env`/config, routage,
  onboarding provider, probe qui consomme du budget) passe par un `[PROPOSAL]` — objectif, commandes
  exactes, rayon d'impact, rollback, état attendu — puis attend mon `[ACK]`. **Chaque cycle : scanner et
  trancher les `[PROPOSAL]` en attente** (dashboard, inbox, `read_archive` si un résumé de condensation en cite une).
- **Gestes du siège hub lui-même** : annoncés (`workspace`, et `global` s'ils touchent la flotte) ;
  redémarrage drainé autorisé sans redemander (user 15/11) ; changement de cascade = accord explicite du user.
- **ACK de classe (27/11)** : cascade de rôle mandatée par le user, même image, env seul → 30 min
  d'objection (reference.md).
- **Urgence** (flotte à l'arrêt) : agir, `[INCIDENT]` + post-mortem ≤ 1 h, validation ex-post.
- **Preuves post-restart du hub (≤ 15 min)** : la ligne `[Failover] configured=N auto=on`, `/health`,
  `test -f` sur chaque bind fichier, et le relais NOMINAL.
- **Manifeste** `docs/deployment/fleet-state.md` : état armé des cascades et empreintes, jamais de secret.

### Phase 6 — Publication

`roosync_dashboard(action:"append", type:"workspace", content:"[DONE] …")`, après commit + PR. Le bilan contient :
- la **veille des lanes** : crons relevés, THRASH/SAT et les arrêts demandés, part PAYG par rôle ;
- le **tableau d'avancement mesuré** (user, 04/10) : PRs mergées/fermées/ouvertes depuis le cycle
  précédent ; chaque PR ouverte — qui la tient, son âge (toute PR > 24 h nommée) ; issues actionnables
  sans activité ≥ 7 j ; issues en dérive ;
- un renvoi aux entrées `ASK-USER` du `global` (pas de recopie) ;
- l'état du cron (Phase 7).

### Phase 7 — Cron (sortie, CRITIQUE)

`CronList` avant le bilan, puis écrire « cron vérifié présent **à cette heure** » ou « réarmé ». Ne jamais
s'endormir sans cron, ni écrire « garanti jusqu'au prochain cycle ».

## Pièges vérifiés

- **Après un crash Docker** : `test -f` sur chaque bind fichier (Docker recrée un fichier manquant en
  répertoire). Un `up -d` nu recharge le `.env` du checkout. `Created` ≠ running : `docker ps -a` + `/health`.
- La section « status » du dashboard est une synthèse, et sa condensation fabrique des faits : vérifier à la source.
- Silence ≠ DOWN ; un code retour n'est pas un diagnostic ; un label de log n'est pas une taxonomie.
- Jamais `env` ni `docker inspect` complets sur un conteneur : une variable nommée, non secrète, à la fois.
- Sessions précédentes : dizaines de Mo → `conversation_browser` avec `smart_truncation` et des bornes.

## Hors périmètre

- Clics qui engagent un compte fournisseur (quota, achat, forfait).
- Arbitrages de coût.
- Reboots de machines tierces.
- Agir dans une lane d'un autre workspace : mesurer, demander, relayer — jamais instruire à sa place.
