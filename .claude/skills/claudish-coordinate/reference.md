<!--
  reference.md — copie VERBATIM du runbook coordinateur complet, tel que SKILL.md le portait
  au commit 45622fc6 (12/10/2026), avant le découpage #445 (A3).
  NON chargé par défaut : le cœur opératoire est SKILL.md, qui pointe ici par section.
  Tout ce qui suit la ligne de séparation ci-dessous est octet pour octet le SKILL.md de 45622fc6
  (preuve : tail -n +12 reference.md | cmp - <(git show 45622fc6:.claude/skills/claudish-coordinate/SKILL.md)).
  Instantané daté : les valeurs vivantes (cadence, workers, topologie) font foi dans SKILL.md.
  Pour justifier ou étendre une règle du cœur, lire la section homonyme ici.
-->

<!-- ===== verbatim SKILL.md @ 45622fc6 ===== -->
---
name: claudish-coordinate
description: Cycle de coordination du workspace claudish sur myia-ai-01 (rôle coordinateur, cadence 12h sous Opus). Dispatche une file profonde (~10 grains ordonnés, avec repli) à chacun des 4 workers et fait avancer les issues, review/merge exigeants, lit dashboard + inbox, sonde le hub et le sidecar, contrôle le trafic et la leak-policy Anthropic, fait le point PRs, présente les arbitrages au user, publie un bilan [DONE]. À invoquer au réveil du cron ou quand le user demande un tour de coordination claudish.
---

# Cycle de coordination claudish — myia-ai-01

> **Siège po-2025 (depuis le 05/12 ; sorti de SKILL.md le 20/12, budget #445)** : cron `7 */5 * * *`, heure
> locale ; cadence 2 h (05/12) → 3 h (13/12) → 5 h (15/12), sur la parole du user : « On passe tous les claudish à 5h ».

**Cadence :** **12h** via `CronCreate` (`37 */12 * * *`, heure locale : 00:37 et 12:37), **sous Opus**.

⚠️ **Cette valeur suit le budget Anthropic et a changé neuf fois** : 12h → 24h le 01/09
(famine annoncée pour le jeudi, reset vendredi 03h), puis 24h → **5h** le soir même (reset Anthropic
couvrant ~2 jours), puis 5h → **12h** le 03/09, puis 12h → **6h** le 06/09, puis 6h → **3h** le
14/09, puis 3h → **5h** le 18/09, puis 5h → **6h** le 02/10, puis 6h → **12h** le 05/10 — toutes sur demande du user. **Ne jamais la changer de sa propre
initiative** — elle est un arbitrage de dépense qui appartient au user.

🔎 **Piège de lecture du delta en Phase 0** : avec `*/N`, les créneaux sont des heures fixes, pas un
intervalle depuis le dernier tour. `*/5` donnait 0,5,10,15,20 — donc un saut de **4h** entre 20:37 et
00:37, qui ressemble à un double-fire sans en être un. `*/6` (0, 6, 12, 18) et `*/3` (0, 3, 6, …, 21)
n'ont pas ce défaut : 24 étant divisible par 6 et par 3, tous les écarts valent la cadence. Mesuré le
03/09, revérifié le 06/09.

🔴 **La Phase 0 ré-arme à la valeur écrite ICI.** Une cadence périmée dans ce fichier se réinstalle
donc toute seule au premier cron perdu, en silence. Patcher ce paragraphe **dans le même geste** que
le `CronCreate`, jamais après.

📌 **Tranché le 06/09 (~16:40 locale)** : demande user directe « réarmer un cron de coordination
6h », formulée alors que la Phase 0 venait de constater le cron **absent** — le job `ea077f32` du
cycle 25 n'avait pas survécu. Cron `51a80d37` armé à `37 */6 * * *` et ce paragraphe patché dans le
même geste. Historique : 03/09 (~01:30) réponse user « ralentir » → 12h immédiat, sans attendre la
fermeture de la fenêtre d'abondance (04/09 03:00). Même règle à chaque fois : ne pas décider seul,
mais ne pas laisser une cadence courir à côté du budget par simple oubli.

📌 **Tranché le 14/09 (~14:15 locale)** : demande user directe « passe ton cron à 3h le temps d'aller
au bout de cette histoire » — contexte : audit de consommation (une session CoursIA = 93 % de la
facture Anthropic, rampe de verbosité ×3-4 démarrée le 12/09 ~18:00Z). Cron `9a0570fa` armé à
`37 */3 * * *`, ce paragraphe et la ligne de cadence patchés dans le même geste. Le user a
parallèlement relevé de 20k le seuil de condensation de CoursIA (« ça empirera les coûts mais libère
la pression sur les condensations ») et averti CoursIA, qui collabore à l'audit — **effet de bord
précieux : c'est une expérience naturelle sur le taux de compaction, à surveiller dans l'audit**.

📌 **Tranché le 18/09 (~13:25 locale)** : demande user directe « Reprends et réarme un cron de 5h stp,
cette fois-ci sous Opus », formulée alors que la Phase 0 constatait le cron **absent** (`df787f61`
perdu après le cycle 08:07Z — dernier [DONE] coordinateur, ~5 h de trou). Cron `6acc6058` armé à
`37 */5 * * *`, ce paragraphe et la ligne de cadence patchés dans le même geste. « Sous Opus » = la
session qui porte le cron tourne sous `claude-opus-5[1m]` : **le cron n'a pas de paramètre de modèle,
il hérite du modèle de la session** — donc réarmer depuis une session Sonnet reviendrait à annuler la
demande en silence. Vérifier le modèle de session avant tout réarmement.

📌 **Tranché le 02/10 (~01:50 locale)** : demande user directe « Tu peux passer ton cron à 6h stp ? »,
reçue en fin de cycle, juste après le [DONE]. Le cron `430a7cf3` est armé à `37 */6 * * *` depuis une
session `claude-opus-5-5[1m]`, et l'ancien `fda62aed` (`*/5`) est annulé. Ce paragraphe et la ligne
de cadence ont été patchés dans le même geste. Le prompt garde le mandat du 18/09 en clair.
L'armement a eu lieu 73 min après le créneau 00:37 : un tir de rattrapage immédiat est donc possible
(voir l'avertissement plus bas). Si c'est le cas, mener ce cycle économiquement.

📌 **Tranché le 05/10 (~13:40 locale)** : demande user directe, en plein cycle : « Est-ce que tu pourrais
ralentir de moitié ton cron tout en dispatchant des deep queues aux workers ? ». Le contexte : le forfait
Claude hebdomadaire était à 57 % le lundi, et la console annonçait l'épuisement pour mercredi soir
(registre #45, reco (b) = ralentir à 12 h, donc reco suivie). Le cron `00c08a92` est armé à
`37 */12 * * *` depuis une session `claude-opus-5-5[1m]`, l'ancien `9eb7a0dc` (`*/6`) est annulé, et
ce paragraphe, la ligne de cadence et le gabarit de Phase 0 ont été patchés dans le même geste.
**Contrepartie exigée dans la même phrase : des files profondes** (Phase 4c). Avec 12 h entre deux
passages, une file de 5-6 grains s'épuise avant mon retour et le worker se remet à piocher : c'est
exactement ce que le mandat du 04/10 voulait supprimer. 24 est divisible par 12, donc pas de piège
de delta. L'armement a eu lieu 1 h après le créneau 12:37 : un tir de rattrapage reste possible.

📌 **Tranché le 24/10 (~09:40 locale)** — dixième changement, 12h → **6h**. Demande user directe : « Reprends stp et raccourci un peu tes crons car tu as pas mal de PRs en attente stp », puis « 6h me parait un bon compromis ». Le motif n'est plus le budget mais **la latence de review** : la file de PRs attendait 12 h entre deux passages, et un worker bloqué sur « attend TON push » ou sur un merge ne produit plus. Le cron `47c14611` est armé à `37 */6 * * *` depuis une session `claude-opus-5-5[1m]`, et l'ancien `365c1601` (`*/12`) est annulé. La ligne de cadence et le gabarit de Phase 0 de SKILL.md ont été patchés dans le même geste. Les valeurs de cet instantané (ligne « Cadence » en tête) restent celles du 12/10 : c'est SKILL.md qui fait foi. 24 est divisible par 6, donc pas de piège de delta. Les files profondes restent dues : 6 h ne les rend pas superflues, puisqu'un worker tire au moins aussi souvent (po-2023 : 5 h, d'après son [DONE] du 23/10).

📌 **Tranché le 22/11 (~09:45 locale)**, 4 h → **6 h**. Demande user directe : « Par ailleurs tu peux ralentir un peu ton cron pour reculer le mur Opus? ». Le motif est de nouveau la dépense : chaque cycle du coordinateur tourne sous Opus, et reculer le mur Opus de la semaine passe par moins de cycles. Entre-temps : 8 h le 04/11 (« passe stp sur un cycle de 8h pour économiser les tokens Anthropic »), 4 h le 19/11 (reprise de la coordination). Le cron `234a2fcb` est armé à `37 */6 * * *` dans la même session, et l'ancien `0a951d3e` (`*/4`) est annulé. Le prompt du cron, la ligne de cadence et le gabarit de Phase 0 de SKILL.md ont été patchés dans le même geste. 24 est divisible par 6 : pas de piège de delta.

🔴 **MANDAT COORDINATEUR (user, 18/09 ~13:30 locale)** — verbatim : « J'attends de toi que tu endosses
ton rôle de coordinateur et que tu fasses avancer les issues en dispatchant du travail à tes désormais
3 workers, tout en faisant des reviews et des merges exigeants. OK pour le mandat, après quelques jours
de flottements ? » Conséquences opératoires, à tenir **chaque cycle** :
1. **Aucun cycle idle** — un cycle qui ne fait que sonder l'infra et publier un [DONE] de surveillance
   est un cycle raté. La surveillance est le socle, pas le livrable.
2. **Dispatch explicite aux workers** (`po-2023`, `po-2024`, `po-2025`, et `po-2026` depuis fin septembre) :
   chaque worker sort du cycle avec une **file profonde**, cible **~10 grains cohérents et ordonnés,
   dont des grains de repli**, chacun nommé, borné et rattaché à une issue (mandats user du 04/10 et
   du 05/10, voir Phase 4c). Un worker qui
   signale « file vide » est un défaut de dispatch, pas un état acceptable (po-2024 l'a signalé le 18/09 11:18Z).
3. **Reviews et merges exigeants** — lecture intégrale (body, commentaires, reviews avec `state`, diff),
   `Closes #NN` vérifié, et refus assumé quand le grain ne tient pas. « Exigeant » veut dire que le
   merge n'est pas l'issue par défaut d'une PR.
4. Le mandat couvre les **« quelques jours de flottements »** que le user nomme : la période 14-18/09
   où les cycles étaient devenus de la surveillance pure. Ne pas y retourner.

`ScheduleWakeup` est clampé à 1h max : il ne peut **pas** porter ce cycle. Ne pas en armer un par-dessus.
⚠️ **Armer le cron juste APRÈS un créneau déclenche un tir de rattrapage immédiat.** Mesuré le
06/09 : cron armé à 18:40 locale, soit 3 min après le créneau 18:37 — il a tiré à **19:07**, hors
grille (00:37/06:37/12:37/18:37), au premier moment d'inactivité après la clôture du cycle précédent.
Le cycle suivant démarre donc avec **~25 min de delta**, pas 6 h. Ce n'est pas un double-fire : c'est
le créneau manqué servi en retard. Conséquence opératoire : **mener ce cycle-là économiquement** —
sonder l'infra, traiter ce que le tour précédent a laissé (typiquement les messages non lus), et ne
pas refaire les analyses lourdes sur une fenêtre qui n'a pas bougé. Le dire dans le bilan.


---

## Identité et périmètre

| | |
|---|---|
| **Machine** | `myia-ai-01` — rôle **coordinateur** (décision 14/08) |
| **Pair** | `myia-po-2023` — rôle **exécutant**. `po-203` et `po-2023` sont **la même boîte** ; `po-2023` est le nom canonique (acté 27/08). ⚠️ **Il ne tient plus le hub depuis la bascule du 05/09** — voir Topologie |
| **Périmètre** | workspace `claudish` **uniquement**. Ignorer les dispatchs des autres workspaces (CoursIA, roo-extensions) |
| **Ne pas confondre** | `/coordinate` (roo-extensions, flotte RooSync, Project #67) est un **autre** mandat |

## Topologie (vérifiée 2026-09-06 — **bascule du 05/09, l'ancienne valait jusqu'au 05/09 12:06Z**)

🔴 **`192.168.0.46:3000` n'est plus le hub.** Depuis le cutover du 05/09 c'est un **relais**, et le
hub canonique est **po-2025**. Ce fichier a porté « Hub : .46 (po-2023) » pendant tout le cycle 24 :
un cycle qui sonde `.46` en croyant sonder le hub lit la santé du mauvais maillon et attribue les
pannes à la mauvaise machine. Même piège que la cadence — **une valeur périmée ici se propage en silence.**

- **Hub canonique** : `http://192.168.0.50:3000` (**po-2025**), depuis le 05/09 12:24:15Z.
- **Relais** : `http://192.168.0.46:3000` (po-2023) → po-2025 via forwarder TCP hôte `:18182`. ⚠️ **Ce n'est plus mon ancrage depuis le 07/09** — le double-hop est supprimé des deux côtés : `ANTHROPIC_BASE_URL` du client = `http://192.168.0.50:3000` (`settings.json`, écrit par le user à 21:26:02Z, GO flotte « Go pour tout le monde ») **et** `CLAUDISH_RELAY_UPSTREAM` du sidecar = `.50` (recreate 23:12:14Z). Le `.46` reste sondé comme **maillon de flotte** (c'est l'ancrage de po-2023/2026/2027) et comme cible de rollback, pas comme chemin de mon trafic. Gain mesuré : **17 replis `header-timeout` en 6 h avant → 0 après**.
- **Sidecar local** : `localhost:3002`, container **`claudish-sidecar`**, image `claudish-claudish-proxy`.
- **Captures locales** : `D:\claudish-captures` → `/captures` dans le container.
- **Code** : `d:\claudish` (fork `jsboige/claudish`).

⚠️ **Sonder les DEUX maillons, jamais un seul** : un `/health` vert sur `.46` ne dit rien de po-2025,
et l'inverse non plus. Il y a **deux couches d'hystérésis indépendantes** (mon sidecar → relais, relais → hub).

🔴 **Le hub n'est pas un corpus complet — le trou est RÉEL, mais il vaut 32, pas 169** (cycle 25,
2026-09-06). Tout ce que le relais sert **localement** (AUTONOMOUS *et* repli par requête sur
header-timeout) ne parvient jamais aux captures du hub. po-2023 l'a chiffré sur la fenêtre
12:25→19:28Z du 05/09 : **32 Opus servies localement pour `machine=myia-ai-01`** (première 15:28:31Z,
dernière 19:23:20Z), plus **0 requête Opus locale non-ai-01** — un contrôle négatif de politique qui
vaut d'être noté. Un verdict de leak-policy rendu depuis le hub seul est **valide sur le corpus hub**
et muet sur ces fenêtres. po-2025 a adopté la formulation « sur corpus hub » et ne revendique plus la
couverture totale ; le verdict flotte complet = captures hub **+** attribution locale du relais.

⚠️ **Correction du cycle 24, à lire comme un piège de méthode.** J'ai publié ici un résidu de
**+169** (1329 transcripts contre 1160 hub) avec le signe inversé, et je l'ai attribué au trou du
relais. **Les deux moitiés étaient fausses.** Sur ma fenêtre exacte, po-2025 recompte **1336 demandes
Opus/Fable, 100 % `machine=myia-ai-01`**, contre mes 1329 : `hub ≥ transcripts` **tient**, l'écart
vaut **+7** (retries et échecs, exactement ce que la règle prédit). Le +169 était un artefact de
**leur** fenêtre — leur comptage publié s'exécutait à ~17:57Z et coupait 90 min avant ma borne.
Trois leçons, dans l'ordre où elles mordent :

1. **Comparer deux nombres exige de vérifier qu'ils couvrent la même fenêtre**, y compris quand
   l'autre l'a nommée. « Sur ta fenêtre exacte » dans un rapport ne prouve pas que le calcul l'a
   respectée.
2. **La règle de sens a fonctionné.** `hub ≥ transcripts` a signalé le défaut ; j'ai cherché mon
   erreur, ne l'ai pas trouvée, et j'ai eu raison de publier l'anomalie **en la qualifiant
   d'hypothèse** plutôt que de la taire ou de l'affirmer. C'est la vérification croisée qui a
   tranché, pas le raisonnement.
3. **Une explication plausible qui couvre l'écart n'est pas sa cause.** Le trou du relais existait
   bel et bien, l'ordre de grandeur annoncé par po-2023 (~175 servages locaux sur une autre fenêtre)
   semblait coller — et il valait **32**. Un candidat qui explique la magnitude n'est pas validé
   pour autant : demander le comptage, pas seulement l'ordre de grandeur.

---

## Le cycle

### Phase 0 — Cron : garde-fou d'entrée

`CronList`. Si le job `/claudish-coordinate` est absent → le ré-armer **immédiatement** :

```
CronCreate(cron: "37 */12 * * *",
           prompt: "Cycle de coordination du workspace claudish (myia-ai-01, rôle coordinateur). Lis d:\claudish\.claude\skills\claudish-coordinate\SKILL.md et exécute intégralement le cycle qu'il décrit, phases 0 à 7. Mandat user du 18/09 : endosser le rôle de coordinateur — faire avancer les issues en dispatchant une file PROFONDE (~10 grains ordonnés, avec grains de repli) à chacun des 4 workers (po-2023, po-2024, po-2025, po-2026 — mandats user 04/10 et 05/10, Phase 4c), et faire des reviews/merges exigeants. Aucun cycle idle.",
           recurring: true)
```

**Le prompt du cron pointe le fichier, pas `/claudish-coordinate`** — et ce n'est pas cosmétique : un skill créé en cours de session n'est **pas** hot-loadé (vérifié 28/08, `Unknown skill`), et le cron étant session-only, redémarrer pour l'enregistrer le détruirait. La forme par chemin marche dans les deux états.

Le job est **session-only** et **auto-expire à 7 jours**. Une continuation de contexte le perd
silencieusement — **vérifié en direct le 30/08** : `CronList` le donnait présent à ma Phase 7 du
cycle 6, et `No scheduled jobs` quelques minutes plus tard, sans que rien ne le signale.

🔴 **Et c'est un garde-fou qui ne peut pas se déclencher tout seul.** Phase 0 ne s'exécute que si un
cycle démarre ; un cycle ne démarre que si le cron tire. **Quand le cron meurt, le mécanisme censé
détecter sa mort est précisément celui qui vient de mourir.** Seul un événement externe rompt
l'impasse — le 30/08, c'est le user qui a dit « réarme ton cron ». Ne jamais compter sur Phase 0
pour rattraper une perte de cron : elle rattrape une perte *pendant* un cycle, pas la perte du
déclencheur. La seule parade réelle est que le user ou un pair le remarque.

**Cycle manuel avec un tir déjà en attente : recréer le job retire ce tir (#445, mesuré 09/11).**
Le cycle précédent a tourné de 22:31 à ~00:50 locale, à cheval sur le créneau 00:37. Le user a demandé
un nouveau cycle à 00:57 ; `CronList` affichait alors `next run Nov 9 1:06am`, soit un tir servi en retard
pour le créneau de 00:37. Sans geste, ce tir serait arrivé ~9 min après le début du cycle manuel : un
second cycle Opus sur une fenêtre qui n'a pas bougé. `CronDelete` + `CronCreate` avec la même expression
et le même prompt : `CronList` affiche ensuite `next run Nov 9 9:07am`, prochain créneau normal. Les
heures listées portent ~30 min de décalage sur `:37` (01:06, 09:07) : c'est le décalage du harnais, pas
une autre expression. Ce qui est mesuré, c'est l'heure affichée par `CronList`. L'absence du tir de 01:06 se
confirme au cycle suivant, par l'absence d'un cycle entre la fin de celui-ci et 09:07. Ne s'applique pas
quand aucun tir n'est en attente : recréer le job ne change alors rien.

### Phase 1 — Contexte

```
roosync_dashboard(action:"read", type:"workspace", section:"all")   # jamais section:"status" seul
roosync_messages(action:"inbox", status:"unread", from:":claudish", limit:20)   # DMs des lanes claudish
roosync_messages(action:"inbox", status:"unread", priority:"URGENT", limit:20)  # filet : URGENT de toute lane
```

Lire l'inbox **avant** d'écrire quoi que ce soit qui suppose une attente : un go attendu peut déjà y dormir.

**Filtrée, pas brute (#445, mesure du 23/10 sur ai-01).** L'inbox brute `status:"all", limit:20` rendait ~25 KB sur 187 non lus ; `from:":claudish"` en rendait **3** (~2 KB) — les trois DMs à traiter. Le filet `priority:"URGENT"` couvre le DM urgent d'une autre lane (0 ce jour-là). Un appel `deep:true` filtré, après traitement, a rendu 0 lui aussi : contrôle faible (deux zéros), le rappel après la Phase 2 reste dû. Marquer lu **un par un** (`mark_read`) : `bulk_mark_read` avec `workspace` est refusé (assertion d'identité), et sans `workspace` son rayon sur les autres lanes d'ai-01 n'est pas établi — il n'existe pas de `mark_unread`.

Ce que la brute contenait (24/10, même siège) : **40 non lus `HIGH`**, les 10 échantillonnés tous `[MENTION]` — des notifications **machine-wide** (`À : myia-ai-01`, expéditeur sans workspace), dont celles des fils d'autres lanes d'ai-01 (ex. web1 → `workspace-roo-extensions`, adressé à Maintenance). L'état lu est **par workspace** : le même message affichait `Lu par : myia-ai-01:Argumentum, myia-ai-01:CoursIA-2` et restait non lu pour claudish. Une `[MENTION]` sur notre propre dashboard double l'intercom déjà lu ligne 1 ; `from:":claudish"` l'exclut par construction (expéditeur = machine seule).

**Trou mesuré le 08/11 : `from:":claudish"` exclut aussi un DM qu'une AUTRE lane adresse à `myia-ai-01:claudish`.** Deux DM `HIGH` de `myia-ai-01:myia-open-webui` (21:51Z et 21:54Z, le volet claudish du dossier EPF, échéance lundi midi) sont restés invisibles pendant tout un cycle. Les deux filets les manquaient : le premier filtre sur l'expéditeur, le second ne garde que `URGENT`. C'est le user qui les a signalés. Le troisième appel `priority:"HIGH"` les rend, mélangés aux `[MENTION]` machine-wide (23 non lus ce soir-là) : on trie sur la colonne **À**. Seuls les messages adressés à `myia-ai-01:claudish` se traitent et se marquent lus, un par un. Les messages adressés à `myia-ai-01` seul restent non lus, car ils appartiennent aux autres lanes.

⚠️ **L'index inbox démarre froid et ment.** Reproduit sur ai-01 le 28/08 sous test contrôlé : deux appels **à paramètres identiques** (`status:"all", limit:20`), même machine, même workspace, 5 min d'écart → **14 messages** puis **130**. Le premier appel avait masqué 12 messages du 27/08, dont plusieurs HIGH de po-2023. Corrobore le signalement de po-2025 (`0` puis `103`) et écarte l'hypothèse d'un artefact de `limit`.

**Conséquence opératoire : ne jamais conclure « aucun message » sur le premier appel.** Rappeler l'inbox une seconde fois après quelques minutes (typiquement en fin de Phase 2, l'infra servant de temporisation) et comparer le `Total` avant de statuer.

### Phase 2 — Santé infra

```bash
curl -s --max-time 6 http://192.168.0.50:3000/health     # HUB (po-2025) — mon amont réel
curl -s --max-time 6 http://192.168.0.46:3000/health     # RELAIS (po-2023) — maillon de flotte, PAS le hub
curl -s --max-time 5 http://localhost:3002/health        # sidecar
docker ps --format '{{.Names}}\t{{.Status}}'
docker image inspect claudish-claudish-proxy --format 'created={{.Created}}'
```

Lecture :
- `uptimeSec` **près de zéro** = vrai redémarrage. Un `uptimeSec` qui *recule* sans repartir de zéro = pas d'un restart mais d'un pas NTP.
- 🔴 **Un redémarrage de conteneur se diagnostique à l'échelle de l'HÔTE, jamais depuis le conteneur seul.**
  `ExitCode=0`, `OOMKilled=false`, `RestartCount=0` et « non recréé » sont **exactement** ce que produit
  un daemon qui arrête tout proprement : ils ne discriminent **rien**. Le 30/08 j'en ai conclu « `docker
  restart` délibéré sans auteur » et j'ai envoyé po-2023 enquêter sur sa propre tâche ; les **38**
  conteneurs de l'hôte avaient un `StartedAt` tenant dans **0,4 s**. Toujours commencer par :
  ```bash
  docker ps -q | xargs -r docker inspect --format '{{.State.StartedAt}}  {{.Name}}' | sort
  ```
  Groupés = événement daemon/hôte → remonter à l'hôte (`(Get-CimInstance Win32_OperatingSystem).LastBootUpTime`,
  puis System log ids `41` Kernel-Power / `6008` / `1074`, et le provider `nvlddmkm` — ai-01 fait tourner
  vLLM sur GPU : 189 événements pilote en 1,5 s ont provoqué un hard hang le 30/08, `Bugcheck=0`, sans dump).
  Isolé = action ciblée, et **seulement là** la question « qui ? » a un sens.
- Sidecar `/health` **sans** `activeStreams` = image antérieure à #37 → court-circuit 429 et failover absents.
- Un fichier récent dans `D:\claudish-captures` prouve seulement que la requête a été **servie localement**, ce qui recouvre **deux** cas : (a) le sidecar était en AUTONOMOUS, (b) un échec de forward **isolé**, servi localement au compteur `[1/3]` (corpus antérieurs à #1526 : `[1/2]`), sans jamais franchir l'hystérésis — le sidecar est resté NOMINAL. **Une capture ne prouve donc PAS un basculement.** Corrigé le 28/08 après m'être trompé sur ce point dans ce runbook même : la capture de 03:17:51Z était un `AbortError` isolé en pleine santé du hub.
- **Le discriminant est le log, jamais le fichier.** Trancher avec :
  ```bash
  docker logs claudish-sidecar --since 14h --timestamps 2>&1 | grep -E "\[Relay\] (upstream|forward failed)"
  ```
  **Compter les épisodes, pas seulement les repérer** : un `DOWN` isolé et quatorze bascules en
  47 min ne se lisent pas pareil. Le 28/08 19:47:30Z→20:42:51Z : **14 `DOWN` / 14 `NOMINAL`**, chaque
  `DOWN` tombant **21-33 s** après le retour précédent — soit les deux premières sondes suivantes.
  Mécanique : `HEARTBEAT_INTERVAL_MS=10_000`, `HEARTBEAT_TIMEOUT_MS=4_000`, `FAIL_THRESHOLD=2` au
  moment de cette mesure (3 depuis #1526)
  (`relay.ts`) → 20 s suffisaient, 20-30 s désormais. **Ce n'était pas une mort du hub** : la sonde profonde (appel modèle
  complet jusqu'à `message_stop`) a réussi 14 fois dans la même fenêtre, le hub servait ma session
  en continu et répondait à po-2023 à 19:55:36Z. Une bascule mesure la **latence/joignabilité** du
  hub, pas sa vie. Ne pas rapporter « le hub est tombé N fois ».
  ⚠️ **Un épisode peut naître de l'hôte LOCAL, pas du hub.** Le heartbeat tourne dans un conteneur
  sur cette machine : ses timers subissent l'hôte avant le réseau. Une machine qui se dégrade produit
  des `DOWN` indiscernables de ceux d'un hub lent. Avant d'attribuer au hub, vérifier l'hôte sur la
  **même fenêtre**. Ne pas remplacer une attribution fausse par une autre : si rien n'est prouvé,
  écrire « attribution hub non établie », pas « c'était l'hôte ».
  **Causes externes connues à écarter d'abord** : le **restart quotidien drainé du hub à 02:00Z**
  (conteneur reparti ~02:02:47Z) encadre un épisode de ~75 s — attendu, bénin, à ne PAS compter.
  **La compaction nocturne du hub est une fenêtre récurrente de charge** : `compaction.log` (visible
  sur le partage SMB) montre un run **chaque nuit de 00:47:02Z à ~02:04-03:05Z** (7z de ~22 Go →
  ~270 Mo, mesuré 12/09 : 2 h 18, 13/09 : 1 h 17). Les deux épisodes AUTONOMOUS du sidecar ai-01 du
  14/09 (01:03:12Z, 71 s ; 02:02:06Z, 64 s) tombent dans cette fenêtre — le premier a pour candidat
  la charge I/O de la compaction (timing concordant, **non prouvé**), le second le restart drainé.
  Avant d'ouvrir une enquête sur un épisode 00:47→03:05Z : lire `compaction.log`, vérifier que le run
  couvre l'heure de l'épisode, et qualifier « candidat compaction, non prouvé » plutôt qu'attribuer.
  `DOWN after N failure(s) → AUTONOMOUS` (N = `FAIL_THRESHOLD`, 3 depuis #1526) puis `healthy again → NOMINAL` borne un vrai épisode ; `served LOCALLY [1/3 before AUTONOMOUS]` (corpus antérieurs : `[1/2]`) est un incident isolé sans basculement. Rapprocher ensuite chaque épisode d'une cause externe (deploy, restart drainé, crash backend Docker, reboot hôte) — un épisode **sans** cause identifiée est le seul qui mérite une enquête.

**Matrice `settings.json` de la flotte (mandat user 20/10, « une bonne dizaine de fois »).** Le coordinateur doit savoir ce que contient le `~/.claude/settings.json` de chaque machine du roster.

- **Incident fondateur, 20/10.** C'est le user, pas moi, qui a trouvé sur po-2028 une `ANTHROPIC_API_KEY` renseignée. Le client envoie alors cette clé au lieu de sa propre authentification, et le hub refuse chaque tour natif : #296 forme B, 403 « no Anthropic credential to send ». po-2028 n'avait **jamais** publié d'instantané, et web2 porte la même clé (instantané du 13/10).
- **Instrument, à chaque cycle :** `python scripts/settings-matrix.py --shared "$ROOSYNC_SHARED_PATH"`. Il lit le dernier instantané RooSync `claude-settings` de chaque machine.
- **Ligne `selector`** (user 30/12 : « pas mal de machines parlent toujours dans le sélecteur de Sonnet 4.6 »)
  : la liste que Claude Code montre vraiment sur ce siège, publiée chaque jour par `settings-picker.py`
  (`docs/reference/ops-scripts.md` § The model selector). `never measured`, `report stale` ou
  `client settings off canon` = DM au siège dans le même tir. Un drapeau d'instantané, lui, n'est pas une
  mesure : le croiser avec la ligne de forme postée par la lane.
  - Il signale : non couvert, instantané de plus de 48 h, `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN` renseignée, valeur hors canon, valeurs divergentes entre machines.
  - **Canon décidé** (constante `CANON` du script, à tenir à jour au fil des décisions) : `CLAUDE_CODE_AUTO_COMPACT_WINDOW` vaut `240000` sur la flotte depuis le 23/12 (user : « J'ai remonté le contexte max de 230k à 240k pour diminuer un tout petitpeu les effets de saturation » ; `230000` du 05/11 au 23/12, #871 ; `250000` du 23/10 au 05/11), **sous** la limite de Swift (`swift-1.5-27b`, 262 144 tokens, embarqué comme lane haiku), avec la marge d'un tour. L'ancien canon `263000` la dépassait de 856 tokens : la compaction ne pouvait jamais se déclencher avant la sortie de fenêtre (user 23/10, Q58 : « erreur grossière, oui tu redescends »). ai-01 seul est légèrement plus haut, à `300000` (`330000` avant le 05/11), et c'est voulu (user 20/10). Un écart au canon est un drapeau, même s'il est majoritaire.
  - **Un drapeau d'instantané n'est pas une mesure (12/11).** Mon bilan du 11/11 donnait ai-01 à `330000` d'après l'instantané, et mon `[ASK]` du 12/11 listait po-2023 à `330000` sur le rapport d'un pair et po-2028 à `250000`. Les relevés live postés en réponse ont trouvé ai-01 à `300000`, et po-2023, po-2024, po-2025 et po-2028 à `230000`. Seul po-2027 (`330000`) était réellement hors canon. Coût : 5 réponses de lanes sur 4 sièges, dont 3 écarts déjà résorbés. Avant tout `[ASK]` sur un écart, relire le fichier (ai-01) ou demander la ligne live à la lane, puis n'escalader que l'écart confirmé.
  - Une clé sensible n'apparaît que par son nom et `set`/`empty`/`unset`. Le marqueur `<set:len=…:sha256=…>` de RSM n'est jamais recopié.
- **Angle mort de l'instantané** (mesuré sur ai-01 le 20/10 : 12 noms `env` absents sur 25, dont `CLAUDE_CODE_SUBAGENT_MODEL`, la présence de `ANTHROPIC_CUSTOM_HEADERS` et les `*_NAME`/`*_DESCRIPTION`).
  - Le correctif est demandé à roo-extensions, propriétaire de RSM.
  - En attendant, chaque lane claudish publie son instantané, puis poste la sortie de la ligne ci-dessous. Elle donne les noms de clés, les valeurs des seules clés de modèle et l'état des trois clés sensibles ; jamais une valeur, une longueur, un préfixe ou une empreinte.

  ```bash
  python -I -c "import json,os,re;d=json.load(open(os.path.expanduser('~/.claude/settings.json'),encoding='utf-8-sig'));e=d.get('env') or {};S={'ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','ANTHROPIC_CUSTOM_HEADERS'};C=re.compile(r'CLAUDE_CODE_(SUBAGENT_MODEL|AUTO_COMPACT_WINDOW)|ANTHROPIC_(DEFAULT_[A-Z]+_MODEL|CUSTOM_MODEL_OPTION)(_NAME|_DESCRIPTION)?');print('top:',sorted(d));[print(k,'=',json.dumps(e[k],ensure_ascii=False) if C.fullmatch(k) else (('present-empty' if e[k]=='' else 'present-set') if k in S else '(name only)')) for k in sorted(e)];[print(k,': absent') for k in sorted(S-set(e))]"
  ```

- **Toute modification d'un `settings.json`** est annoncée avant, avec une sauvegarde, puis suivie d'une republication de l'instantané. Une modification non annoncée est un incident.
- Le **repoint de `ANTHROPIC_BASE_URL`** reste un remplacement d'une seule ligne, fait par l'opérateur de la machine (01/10). La matrice détaillée vit sur le dashboard interne : le dépôt est **public**, jamais d'adresse interne dans une issue.

### Phase L — Pouls par lane (#1337 point 3)

Deuxième série quotidienne du verdict maîtrise/blocage (la première est le magasin de `lane-matrix.py`). Au **premier tir de chaque jour UTC**, pour chacun des **3 derniers jours clos** D :

1. Deux `roosync_dashboard` `action:"census"`, `aggregate:true`, tags `DONE`/`BLOCKED`/`DEGRADED`, sans `type` (toute la flotte) : l'un avec `since` = minuit UTC de D, l'autre avec `since` = minuit UTC de D+1. **Les deux à la même passe**, chaque réponse enregistrée dans `.tmp/`.
2. `python -I scripts/lane-pulse.py record --since <minuit D> --until <minuit D+1> --from <D.json> --from-until <D+1.json>` : une ligne d'agrégats par jour dans `~/.claudish/lane-pulse.jsonl` (local, hors git) — `total`, `byTag`, `byAuthor` (`machine:workspace` → n), rien d'autre.
3. `python -I scripts/lane-pulse.py read --days 7` sert la série ; `--lane machine:workspace` ajoute le compte d'une lane.

Pourquoi des jours clos seulement, et pourquoi deux lectures : le census ne compte que les **rangées archivées** et son agrégat ne croise pas auteur × jour. Mesuré le 14/12 : lu vers 01Z avec `since` = ce minuit, il a répondu `total: 0` — les cycles du jour étaient encore dans les vues vivantes des dashboards. Une série du jour même compterait les dashboards qui condensent et taireait les lanes calmes. Les rangées du jour D sont donc le premier comptage moins le second, par auteur comme par étiquette.

- **Un refus n'écrit rien** (exit 2) : fenêtre qui n'est pas minuit → minuit + 24 h, deux lectures qui ne s'emboîtent pas, archive qui a bougé entre les deux (le total ou une étiquette diffère du tally du jour). **Relire la paire**, jamais forcer la ligne. Contrat complet de l'instrument : `docs/reference/traffic-analysis.md` §Scripts, rangée `lane-pulse.py`.
- **L'enveloppe fait partie de la réponse** : chaque fichier `.json` est l'objet entier rendu par l'outil, tel que servi — `success: true`, `pgCensusWindow: "complete"` et `censusCounts`. Sans l'un de ces champs, l'entrée est refusée (un objet de comptages nu aussi : il ne porte pas la preuve de sa fenêtre). Une carte absente, ou qui n'est pas un objet, est refusée ; un jour complet dont le compte est zéro reste enregistré.
- **Une lecture est un plancher qui ne fait que monter** : des rangées archivées plus tard relèvent la prochaine lecture du jour. D'où les 3 derniers jours clos à chaque passe ; `read` garde la plus récente par jour.
- **Σ`byTag` peut dépasser `total`** (une rangée porte deux étiquettes) ; un zéro est absent de la ligne, jamais écrit.
- **Le pouls n'est pas l'activité d'une lane** : il compte des rangées `DONE`/`BLOCKED`/`DEGRADED` archivées. Une lane que `read --lane` dit `absente` n'a pas de rangée comptée ; c'est dit `absente`, jamais `0`, et ce n'est pas une lane arrêtée.
- Le fichier est local au siège qui enregistre. Le point (4) de #1337 (lecture croisée avec le magasin des séries, dans `lane-daily-report.py` / `fleet-dashboard.py`) n'est pas construit.

### Phase 3 — Trafic et leak-policy

```
claudish_traffic(container:"claudish-sidecar", since:"6h", bucket_minutes:60)   # MCP roo-state-manager
```

**Instrument par défaut depuis le 05/10 (#72, PR #330)** : l'outil MCP refuse un verdict sur un corpus
roté (`UNKNOWN` au lieu d'un faux NOMINAL), rend l'histogramme jusqu'à maintenant et sépare
cron/interactif par machine. Mesuré le 04/10 sur le relais .46, même fenêtre : `traffic-live.ps1` a rendu
un verdict sur ce corpus non validé **et fabriqué 2 faux HANG SUSPECTS** à partir de lignes
`[resp] capture write error: EIO`. Sur le sidecar, ses `[Request]` comptent **uniquement le servi
local** (replis `header-timeout` + AUTONOMOUS) — le relayé n'émet pas de `[Request]`. Le script reste
documenté ci-dessous pour mémoire et pour le cron de surveillance 6 h qui l'appelle encore.

⚠️ **`-Hours N` n'est pas la fenêtre obtenue.** `--since` étant écarté par le GOTCHA #2, la fenêtre est
approximée par `--tail Hours×8000` — le débit du **hub** en pointe. Sur ce sidecar (~170 lignes/jour),
`-Hours 12` a rendu **186,6 h** (8 jours) sous un en-tête « last 12h ». PR #69 affiche le span réel ;
en attendant, lire la ligne de span, jamais l'en-tête. po-2023 a re-mesuré : `--since` fonctionne
aujourd'hui des deux côtés, le contournement a survécu deux mois à sa cause.

Le `-Container` est **obligatoire ici** : le défaut du script est `claudish-proxy` (le nom du hub), et sur ai-01 il sortirait `No such container` avec exit 1.

🔴 **Le log du sidecar ai-01 a ROTATIONNÉ, et Docker sert le vieux fichier À LA PLACE du courant.**
Diagnostiqué 2026-09-06 (cycle 25) — **remplace l'attribution « skew d'horloge ~81 s » du cycle 24,
qui était fausse.** Le driver `json-file` a deux fichiers : l'ancien s'arrête à **2026-09-05T21:45:05Z**
(le crash hôte), le courant va jusqu'à maintenant. Docker ne les concatène pas — selon la façon dont
on lit, on obtient l'un **ou** l'autre, sans le moindre avertissement :

| Lecture | Fichier servi | Verdict |
|---|---|---|
| `--tail N`, **N ≲ 800** | **courant** — jusqu'à la seconde présente | ✅ **le seul mode fiable** |
| `--tail N`, N ≳ 1000 | **ancien** (915 lignes, fin 21:45:05Z) | ❌ silencieusement périmé |
| `--since <durée>` | **ancien** | ❌ silencieusement périmé |
| dump complet (sans `--tail`) | **ancien** | ❌ silencieusement périmé |

**Règle opératoire : sur ce conteneur, lire UNIQUEMENT avec `--tail N`, N ≤ 800.**
⚠️ **Attribution corrigée le 07/09** : po-203 a restarté son conteneur **deux fois** (16:27Z reboot,
19:40Z rotation clé) et son `--since` est resté intact des deux fois — « la recréation de conteneur »
n'est donc PAS le facteur. Le clivage mesuré est **po-2025 + ai-01 (défectueux) vs po-203 (sain)**,
les trois hôtes ayant rebooté le 06/09 ; la cause (version Docker Desktop, distro WSL2, log-driver,
disque ?) reste non identifiée. La règle opératoire ci-dessus tient inchangée sur ai-01 : le défaut
s'y est reproduit après **chaque** restart (16:25Z, 18:19Z, 22:07Z — 3 époques, 3 fois `--since` vide).
 Un `--since`, un
dump nu ou un `--tail` trop généreux rendent un segment mort daté d'avant-hier, qui *ressemble* à une
queue de log normale.

⚠️ **Le piège se referme sur les deux extrémités du raisonnement, vérifié en direct ce cycle** :
1. J'ai d'abord conclu « le log est **mort** depuis le restart » — dump complet et `--since`
   s'arrêtaient tous deux à 21:45:05Z alors que le conteneur servait et écrivait des captures. Un
   `--tail 3` a rendu des lignes de **10:46Z le jour même** : la conclusion était fausse, et je
   l'aurais publiée sans ce test.
2. Puis j'ai compté 14 `forward failed` et 17 `AUTONOMOUS` sur un `--tail 2000` — **c'étaient les
   épisodes de l'ancien fichier**, présentés comme ceux du jour. Le même `grep` sur `--tail 800`
   donne **1 épisode et 10 replis**. Un compte tiré du mauvais segment est faux sans jamais avoir
   l'air suspect.

Ne trancher qu'après avoir **borné la fenêtre effectivement lue** : `--tail N | awk 'NR==1{f=$1} END{print f" -> "$1}'`.

🔴 **Conséquence sur `claudish_traffic` (MCP roo-state-manager) : il rend un FAUX NÉGATIF ici.** Il
collecte via `docker logs --timestamps --since <durée>` → donc l'ancien fichier → et a conclu
« **NOMINAL (silent): 0 requests in window on a reachable container. Silence is not a failure** »
alors que **10 requêtes avaient été servies localement** sur la fenêtre. Son garde-fou « GAP: traffic
STOPPED at <ts> » **ne s'est pas déclenché** : il a signalé « 5m missing at the head » mais rien sur
le fait que sa ligne la plus récente avait **13,4 h de retard** sur l'heure courante. Signalé à
roo-extensions (propriétaire de l'outil) — relayer, ne pas instruire. En attendant, **ne pas prendre
son verdict NOMINAL pour argent comptant sur ai-01** : le croiser avec `--tail 800` et avec les
captures.

Ce que ce défaut a déjà coûté : le 05/09 j'ai publié « le sidecar tourne juste sous le seuil de 30 s »
depuis un `--tail 12`. **Rétracté.** Aucune mesure de latence post-reboot n'était disponible ce jour-là.

🔴 **Ne JAMAIS rendre un verdict de leak-policy depuis les logs du sidecar.** En NOMINAL le relais
retourne avant `logRequest` : le log local est **structurellement muet sur mon propre trafic**, et
`ANTHROPIC_BASE_URL` pointe le hub — donc rien de ce que j'émets ne passe par mon sidecar. Le 28/08
j'ai publié « 0 modèle Anthropic facturable côté ai-01 » en citant ces logs, **quinze lignes après**
avoir écrit dans le même rapport que le relais NOMINAL ne journalise rien. Mesure hub réelle sur la
même période : **581 Opus natives depuis `machine=myia-ai-01` en 3 h**. Un zéro local mesure ma
cécité, pas ma consommation. **La seule source valide est le hub** — ⚠️ **po-2025 depuis le 05/09,
plus po-2023**, et ce hub a désormais un **trou connu** (voir Topologie : +169 le 05/09, tout ce que le
relais sert localement lui échappe). Le hub reste la meilleure source ; il n'est plus une source
exhaustive. Ce que je peux produire
ici et que le hub ne peut pas : la **ventilation par lane**, depuis les transcripts de
`~/.claude/projects/*/`.

🟢 **Depuis le 08/09, le corpus du hub est lisible DIRECTEMENT depuis ai-01** — le verdict de
leak-policy ne dépend plus d'un rapport de po-2025. Deux chemins, **lecture seule, aucun geste** :

| chemin | contenu | usage |
|---|---|---|
| `\\192.168.0.50\d$\claudish-captures` | captures **vivantes** du hub | verdict du jour |
| `<gdrive>\Backups-Cloud\claudish\captures-YYYY-MM-DD.7z` | 93 jours d'archives nocturnes | historique, comparaisons |

⚠️ **Le discriminant « facturé Anthropic » est le backend qui a SERVI, pas le modèle demandé.**
`resp-*-native-*.sse` = api.anthropic.com ; tout le reste est du forfait. Un `claude-sonnet-5`
demandé par six machines est servi `openai-glm-5.3` — **zéro** réponse `native-sonnet`/`native-haiku`
dans tout le corpus. Lire le nom demandé comme une facture Anthropic est le faux positif type.
Le champ d'attribution est dans les **300 premiers octets** de chaque `req-*.json` :
`{"ts":…,"src":…,"machine":…,"model":…` — jamais besoin du corps.

Trois pièges mesurés le 08/09 :
1. **Les captures ne contiennent aucun retour ligne réel** : `7z e -so … | grep` tente de charger
   17 Go **comme une seule ligne** (4,2 Go de RSS, zéro sortie). Lire par blocs binaires.
2. **Le compteur `rNNNN` se réinitialise à chaque redémarrage du proxy** (26 462 fichiers pour des
   index n'allant qu'à 14 020) : apparier `req`↔`resp` par index seul donne 3-4 candidats,
   **l'horodatage tranche**.
3. **Le nom d'archive ne porte pas la machine** : le jour du cutover, deux machines ont déposé
   `captures-2026-09-05.7z` et GDrive a renommé l'une en `(1)`. Identifier par le **contenu**
   (l'archive du hub porte plusieurs tags `X-Claudish-Machine`). C'est l'argument de `-ArchivePrefix`.

🔴 **Le verdict sur le corpus vivant coûte au hub (mesure du 28/11).** Mes deux lancements de
`native-consumption.py --leak-policy` sur `\\192.168.0.50\d$\claudish-captures` (`--workers` par défaut :
16 lecteurs SMB en parallèle) ont **tous deux** coïncidé avec des sondes de santé ratées sur mon sidecar :

- 27/11, lancement 12:14:34Z : 5 échecs de 12:14:58 à 12:21:38Z ;
- 28/11, lancements 00:25Z et 00:29Z (précédés d'un `ls` du dossier entier) : AUTONOMOUS à 00:27:33Z et
  00:31:17Z, 64 s au second, 4 requêtes servies en local, `/health` du hub sans réponse en 10 s.

Entre les deux, de 21:40Z à 00:23Z : **0 échec**, alors qu'un autre lecteur plus léger (`payg-by-role.py`)
tournait à 21:40Z. Le hub n'a pas redémarré (même `instanceId`). Après l'arrêt du run vers 00:35Z, 0 échec.
**Cause SUPPOSÉE**, en attente de la vue hôte de po-2025 (file 28a, grain 2). Règle en attendant :
**un seul run par cycle, jamais relancé après un timeout, jamais de `ls` du dossier entier**. Un verdict
non rendu se déclare au bilan ; c'est moins grave que de faire basculer la flotte en AUTONOMOUS.

🔴 **Lots bornés, 3ᵉ mesure (28/11 12Z) : la durée du lot compte, et un lot long peut finir en redémarrage du hub.**
Deux lots `--since/--until` successifs, commande de la Phase 3 sans autre option :

- 1 h (11-12Z) : de 12:18:38 à 12:19:44Z, soit **66 s**, et **0 échec** de sonde sur mon sidecar ;
- 5 h (06-11Z) : de 12:20:00 à 12:27:01Z, soit **7 min 01 s**.
  - Timeouts de heartbeat vers `.50` de 12:20:10 à 12:26:20Z.
  - Deux épisodes AUTONOMOUS : 12:20:40,754 → 12:21:48,690Z (68 s) et 12:24:00,794 → 12:26:06,014Z (125 s).
  - 14 requêtes servies en local.
  - Puis **le hub redémarre** : instance `a7fea051` née vers 12:26:23Z, même révision, `proxyKeyPreviousHits` remis à 0.

Le hub était déjà à `eventLoopBlockedMs5m` = 7 422 avant les lots, et il est à 6 992 sur le processus neuf.
La **cause reste SUPPOSÉE**, et l'auteur du redémarrage est demandé à po-2025. Les deux lots ont rendu un verdict valide
(exit 0, tout apparié, `sub=0`).

Règle :

- **un lot ≤ 1 h par cycle**, toujours avec `--until` ;
- jamais relancé ;
- jamais pendant une fenêtre de mesure annoncée (#1124, #1209) ;
- toute perturbation se déclare **dans le cycle**, bornée à la ms, pour que les lanes qui mesurent l'excluent.

Couvrir 6 h du jour demande donc six cycles. Les jours passés se lisent dans les archives `.7z` (tableau ci-dessus), qui ne touchent pas le disque vivant du hub.

**Contrôle de complétude obligatoire** : en-têtes extraits == fichiers `req-*` annoncés par `7z l`.
🔴 **Limite à déclarer avec tout chiffre** : ce corpus ne voit que ce qui **atteint le hub**. Écrire
« aucun trafic Anthropic ailleurs **à travers claudish** », jamais « aucun trafic Anthropic ailleurs ».

4. **Le seau `machine=""` est un angle mort de conception, pas du bruit de scan.** `forwardToUpstream`
   (`fork/server/relay.ts` ~l. 160-170) **préserve** `X-Claudish-Machine` mais ne le **pose** jamais :
   un client qui n'émet pas l'en-tête (SDK avec une simple `base_url`) atteint le hub non attribué,
   quelle que soit sa machine. Mesuré le 08/09 : **990 req sans machine** sur 12 988.
   ➜ **Avant de publier un verdict leak-policy, vérifier que ce seau ne contient aucun Opus** — c'est
   ce contrôle, et lui seul, qui rend le verdict valide malgré l'angle mort. Détail :
   memory `relay-preserves-machine-header-never-stamps-it`.

**Deux pièges d'instrument, rencontrés tous les deux le 29/08 :**

1. **Compter les lignes n'est pas compter les requêtes.** Une lane contient `<uuid>.jsonl` *et* des
   `agent-*.jsonl` de sous-agents, qui **rejouent les mêmes `message.id`**. Ratio mesuré : **2,46**
   (7845 lignes → 3192 requêtes). Mon `805` publié était un comptage de lignes ; dédupliqué il vaut
   **310**, contre **315** aux logs du hub. Toujours terminer par
   `| grep -oE '"id":"msg_[A-Za-z0-9]+"' | sort -u | wc -l`.
2. **Le transcript écrit `"model":"claude-opus-5"`, SANS le suffixe `[1m]`** — celui-ci n'est qu'un
   alias de `settings.json`. Un motif portant le suffixe rend **0 sur 201 842 lignes, en silence**.
   Établir le motif par `grep -rhoE '"model":"[^"]*"' --include='*.jsonl' . | sort | uniq -c | sort -rn`
   **avant** de compter, jamais de mémoire.

**Sens attendu de l'écart : hub ≥ transcripts** — le hub compte retries et échecs, le transcript
n'enregistre que les réponses abouties. Un total transcript **au-dessus** du hub est un défaut de
méthode, pas une découverte. C'est ce renversement de signe qui aurait dû m'alerter sur le 805.

**Politique de dépense Opus (user, 31/08) — c'est elle qui définit ce qu'est un leak ici.**

Opus est **cantonné aux 5 lanes coordinatrices d'ai-01** :

| lane | raison |
|---|---|
| `CoursIA` | projet flagship |
| `roo-extensions` | le harnais |
| `2025-Epita-Intelligence-Symbolique` | doit lander bientôt, se distille dans CoursIA puis passe le relais |
| `Argumentum` | pré-release qui s'éternise |
| `d--claudish` | coordination (ce workspace) |

**Lanes promues par le user (autorisées, à compter mais pas à signaler)** : `Maintenance`
sur ai-01 (08/09, SAV du matin) · **`CoursIA-3` sur po-2024** (04/10, registre #44 : « Oui
elle a le droit »). Cette dernière est la première lane Opus **hors ai-01**. Son identifiant de poste paie,
sur le même forfait hebdomadaire. Signature : `machine=myia-po-2024`, `device_id8=0b9b0d8c`. Le détail
est dans la memory `opus-spend-policy-five-lanes`.

**Tout le reste = Sonnet/GLM ou Haiku/MiniMax avec leurs failover respectifs** (quelques `gpt sol`
sur po-2025). L'enveloppe est **élastique** : elle dépend des crédits hebdo, et **il n'existe pas de
sonde fiable sur tous les providers** — donc ne jamais présenter un plafond comme mesuré. Une lane
peut être promue **ponctuellement** « pour sortir la tête de l'eau » : une 6e lane Opus n'est donc
pas automatiquement une faute, mais elle doit être **signalée et datée**.

🔎 **Le leak à surveiller ici n'est PAS `cc_is_subagent=true`** (ça, c'est la fuite inter-machines).
C'est **l'Opus non désiré sur une lane d'ai-01** : lane qu'on a oublié de rétrograder, ou
**contamination via l'UI Claude Code, qui propage volontiers un changement de modèle** d'une session
à l'autre.

**Signature à chercher** — une bascule, pas un mélange : la lane tourne 100 % GLM/DeepSeek pendant
des jours, puis passe **100 % Opus** à partir d'une heure donnée et n'y revient plus. Détection :

```bash
cd /c/Users/MYIA/.claude/projects
for d in */; do
  n=$(grep -rhE '"timestamp":"<JOUR>T' --include='*.jsonl' "$d" 2>/dev/null       | grep '"model":"claude-opus-5"'       | grep -oE '"id":"msg_[A-Za-z0-9]+"' | sort -u | wc -l)
  [ "$n" -gt 0 ] && echo "$n|$d"
done | sort -t'|' -rn        # toute lane hors des 5 = à investiguer
```
puis ventiler par heure (`model` × heure) pour distinguer **bascule** de trafic mixte, et compter
les `agent-*.jsonl` : **0 fichier agent = session interactive**, donc contamination UI et non
sous-agent rogue.

🔴 **Burst ou mur : `upstream-errors.log` tranche, et la cascade ne couvre QUE le mur.**

Un 429 rendu au client n'est pas un argument d'armement de cascade tant qu'on n'a pas lu son
**corps**. `isQuotaExhaustion` est délibérément plus étroit que le retry : un 429 n'arme la cascade
que si le corps nomme un mur de quota/plan/crédit. Le discriminant est dans
`D:\claudish-captures\upstream-errors.log`, une ligne JSON par réponse upstream non-ok :

| code | corps | nature | cascade ? |
|---|---|---|---|
| `1308` | `Usage limit reached for 5 hour. Your limit will reset at …` | **mur** | ✅ arme |
| `1302` | `Rate limit reached for requests` | **burst** de concurrence | ❌ n'arme pas |

Mesuré le 06/09 à 16:54:49Z : 2 requêtes mortes sur `1302` après « ladder exhausted after 5 retries /
60.0s asleep ». **Armer la cascade ne les aurait pas sauvées.** Le dashboard flotte présentait
jusque-là « 2 tours perdus → armer la cascade » comme un seul dossier ; il notait pourtant lui-même
que les 2 pertes du 05/09 étaient « un 429 burst, un 429 mur plan » — soit **une sur deux** couverte.

Chaîne causale complète de l'épisode 06/09, lisible de bout en bout : repli `header-timeout after
30000ms` → 2 requêtes servies **localement** à 66 ms d'écart → concurrence locale → `1302` → échelle
épuisée en 60 s → 429 au client. Le déclencheur est la **lenteur du chemin relais** (4 replis en
3 min), l'amplificateur est **notre propre concurrence**. Deux leviers réels, dont **aucun n'est la
cascade**. Rapporter « N requêtes rendues en 429 », pas « N agents morts » : des requêtes ont réussi
9 s plus tard, et la récupération éventuelle du SDK au-dessus n'est pas visible d'ici.

**Rien de « hard » n'est demandé pour l'instant** (verbatim user). Signaler, dater, suivre d'un
cycle sur l'autre. Le vrai correctif est le **routage intelligent déjà spécifié** — question directe
au LLM sur les capacités nécessaires avant chaque condensation, puis switch — à implémenter *quand
on sera prêt*, pas maintenant.

Cas fondateur : lane `qdrant`, 31/08 — 0 Opus du 29/08 au 31/08 08h, puis 100 % Opus à 09h, 11h
et 17h (31 req dédup, 1,5 % du jour). Session interactive, 0 `agent-*`.

**Leak-policy Anthropic** (Opus / Fable / Sonnet) : `ai-01` = `[OK]` · `po-2025` = `[REVIEW]`, workflow Safari/agent-sdk possiblement autorisé → **demander au user avant de parler de fuite** · toute autre machine = `[LEAK]`. La signature d'une vraie fuite est `cc_is_subagent=true`, qui vit **dans le corps de la requête**, pas dans stdout : `docker logs` seul ne peut pas la voir.

### Phase 4 — Dépôt et PRs

```bash
git fetch origin && git status -sb && git log --oneline origin/main -5
gh pr list --repo jsboige/claudish --state open --json number,title,headRefName,createdAt
```

- Comparer `main` local à `origin/main` : le pair merge de son côté, un diff contre une ref non fetchée est un diff contre le passé.
- **Chercher les collisions** : tous les agents poussent sous `jsboige`. Deux PRs qui touchent les mêmes fichiers = doublon probable (cas #63/#64, 27-28/08). Comparer les `files`, pas les titres.
- **Avant tout merge/review** : lire le body complet, tous les commentaires, toutes les reviews avec leur `state`, et le diff. Ne pas merger sur un `CHANGES_REQUESTED` non adressé. Il n'y a **aucun gate CI** sur ce dépôt (le seul check est un no-op) : « en attente de CI » est un faux bloqueur, les tests locaux font foi.
- **Mise à jour 08/11 (#921, #934)** : la phrase ci-dessus est périmée. Le job `test` du workflow `Test` est **bloquant** depuis #934 (`continue-on-error` retiré, `test ${PIPESTATUS[0]} -eq 0` derrière le `tee`) : un fail rend le check rouge, donc sa conclusion fait foi pour « 0 fail » sur une PR basée sur `main`. Avant #934, le badge était `success` même avec des échecs (07/11 : #906 à 2980 pass / 1 fail sous un check vert). Le compteur reste utile pour une chose : vérifier qu'un nouveau pin est **compté** (2997 → 3000 sur #932). Piège : chaque PR tire **deux** workflows, et `claude-code` (Claude Code PR Assistant) conclut `success` même sur un commit rouge. Sélectionner par nom de check ou par `--workflow Test`, jamais par SHA seul.
- **Mise à jour 11/11 (#982)** : un second job bloquant, `typecheck`, tourne le script racine. Il ne gate que packages/cli : la moitié macos-bridge (`bun --cwd packages/macos-bridge run typecheck`) affiche l'aide de `bun run` et sort en 0 sans rien vérifier (bun 1.3.13 mesuré ici, 1.4.x par po-2028). Lancé pour de vrai, le bridge est rouge (TS6306 + 155 TS6059). Suivi : #981. Un « typecheck exit 0 » antérieur au 11/11 ne couvre donc que cli.
- **Compter les runs verts (#983, 11/11)** : « Re-run failed jobs » ne relance que les jobs en échec et **recopie** les résultats verts des autres, avec les mêmes `started_at`/`completed_at` dans l'API jobs ; `gh pr checks` les affiche comme des passes. Sur #983, l'AC « 3 verts macOS » en comptait 2 recopiés. Une exécution réelle se compte par `started_at` distinct (`gh api repos/jsboige/claudish/actions/runs/<id>/attempts/<n>/jobs`), jamais par numéro de tentative.

### Phase 4c — Dispatch : une file de grains par worker (mandat user 04/10)

Verbatim : « il faudrait que tu mandates plusieurs grains à chaque worker par cycle de coordination ».
Hypothèse du user : en juillet, la gestion **mandatait explicitement 5 ou 6 grains cohérents à chaque lane
entre deux coordinations**, au lieu de laisser le worker piocher ses grains « plus péniblement ». C'est
ce qui donnait sa fluidité à la production. Un premier indice existe : mesure du 15/09 sur la lane CoursIA,
**56 dispatchs sortants par jour en juillet contre 8 en septembre**. Un second indice date du 04/10 :
CoursIA mergeait **~23 PR par issue fermée en juillet, contre ~3 en septembre**. Le grain est passé de
« une PR » à « une issue, une PR, une review ». L'enquête en cours est **#328** (G6 = la mesure de cette
phase sur claudish), à relire avant de changer cette phase.

Avec un seul grain par cycle, chaque aller-retour de review immobilise le worker jusqu'au cycle
suivant. Avec une file, il enchaîne le grain suivant pendant que le précédent attend ma review.

**File profonde (mandat user 05/10, avec le passage à 12 h).** Verbatim : « ralentir de moitié ton cron
tout en dispatchant des deep queues aux workers ». Entre deux de mes passages, un worker fait ~2 à 4
cycles (mesuré le 05/10 entre 05:10Z et 11:30Z : 1 à 4 grains livrés par worker). Une file de 5-6 grains
s'épuise donc avant mon retour, et le worker se remet à piocher. Une file profonde couvre la fenêtre de
12 h même quand un grain bloque.

Règles de la file :
- **~10 grains par worker, ordonnés, en deux étages.** Les **6-7 premiers** sont la file principale : retours
  de review d'abord, puis les grains de sa zone par priorité. Les **3-4 derniers** sont des **grains de
  repli**, à prendre quand un grain principal bloque (attente de review, de mesure, de déploiement, d'un
  user) : des grains autonomes, sans dépendance à un merge ni à une fenêtre, souvent des mesures ou de la
  documentation. Un worker ne laisse jamais une heure passer à attendre : il note `[BLOCKED] #NN — attend X`
  et passe au grain suivant.
- Chaque grain donne son issue, son livrable vérifiable (AC) et sa taille.
  Le worker les prend dans l'ordre et poste `[CLAIMED] #NN` au moment où il commence chacun d'eux.
- **Cohérents** : une même zone de code ou une même famille d'issues par worker, pour qu'il garde son contexte
  chargé. Deux files ne touchent pas les mêmes fichiers : comparer les zones avant de poster.
- **Indépendants du merge des autres** autant que possible. Un grain qui dépend d'une PR non mergée se met
  en fin de file, jamais en PR empilée (une PR empilée blanchit du code non relu).
- **Retour de review prioritaire** : une PR du worker sous CR passe en tête de sa file, avec « attend TON push ».
- **Une file se renouvelle, elle ne s'empile pas.** À chaque cycle, relire ce qui a été fait, retirer
  ce qui est obsolète, compléter jusqu'à ~10. Le message de dispatch republie la file entière, pas un delta.
- Au bilan (Phase 6), compter par worker les **grains dispatchés et les grains livrés** depuis le cycle
  précédent : c'est la mesure de l'intervention elle-même.

**Convergence upstream : un souci permanent (mandat user 19/12, Epic #641).** Verbatim : « il faut tâcher
de garder la sync possible, quitte à devoir refactoriser un peu notre travail. Ca peut se faire dans la durée
avec tes siblings, mais ça doit être un souci permanent de ne pas laisser la dérive compliquer la sync ».

- **Chaque cycle complet** : `git fetch upstream`, puis `python -P -B scripts/sync-cost.py --fork origin/main
  --upstream upstream/main`, lancé **depuis la racine du dépôt** (sortie dans `.tmp/`, code de sortie lu
  à part, jamais à travers `head`/`tail`). Les trois chiffres qui comptent : commits du fork en avance,
  commits d'upstream en avance, conflits (avec leur répartition contenu / add-add / modify-delete /
  emplacement). Une ligne de tendance sur #641 quand un chiffre bouge ; aucune ligne quand rien ne bouge.
- **Un grain upstream dans chaque file** (Phase 4c ci-dessus) tant que #641 est ouverte.
- **Règle des fichiers chauds (#641 D4)** : un correctif qui arrive sur `main` dans un fichier chaud reçoit sa
  ligne de report sur l'Epic dans le même cycle — `docs/reference/review-protocol.md` § Merging.

**Mandat à échéance courte : réveiller, ne pas seulement poster (#1089, 16/11).** Le 15/11, le user a
demandé de consommer le surplus MiniMax hebdo avant le reset (~00:00Z). Le mandat est parti à 23:13Z par
dashboard seulement. Les lanes tournent sur des crons de 4 à 6 h : huit d'entre elles ne l'ont vu qu'après le
reset, et toutes ont nommé le même correctif. Règle : quand l'échéance d'un mandat tombe avant le prochain
tir des lanes, le post part avec un `[WAKE-CLAUDE] <machine>:<workspace>` vers chaque siège exécuteur **sans
session vivante**, dans le même tour. On ne réveille pas une lane qui a déjà une session ouverte : le 07/09,
un réveil a fait naître une session rivale (deux instances d'une même lane). Le routage `machine:workspace`
du listener est rapporté correct par les lanes (#2186). Le dashboard reste le point de rendez-vous ; le
réveil ne fait qu'ouvrir la session qui ira le lire.

### Phase 4b — Relevé des consoles fournisseurs (depuis le 01/10)

Le user a connecté et ouvert lui-même, dans le **Playwright Edge** d'ai-01, un onglet d'usage par fournisseur, 11 au total : forfaits et pay-as-you-go. **Les URLs font foi, mot pour mot, dans `C:\Users\MYIA\.claudish-browser\provider-consoles-urls.json`.** Ne jamais les deviner ni les modifier : mes URLs devinées menaient à des accueils, des 404 ou des redirections.

- **Lecture** : `provider-consoles-reader.py`, lancé **détaché** (`Start-Process`). Une tâche d'outil en arrière-plan meurt à sa limite de temps et ferme la fenêtre du user avec elle (vécu le 01/10). Le lecteur écrit `readings/tab-NN-<nom>.txt` toutes les 30 s et `readings/_pass.txt` (`opened N extra E read M ctx.pages P`). **Un relevé ne vaut que si (1) `opened` = le nombre d'entrées de la config en service (11 à la passe du 19/12 12:26Z, Qwen remise ; 10 pendant l'essai sans Qwen du 19/12, 05:25 → 12:21Z) ; (2) aucun `readings/tab-NN-*.txt` d'une entrée de la config ne porte une ligne `ERROR` ou `CLOSED` (lignes du lecteur après `AT` / `URL`, jamais une sous-chaîne d'une ligne de page) ; (3) le `AT` de `_pass.txt` comme celui de chacun de ces fichiers est postérieur au lancement de la passe jugée.** La config est lue une fois au lancement : (1) attrape un lecteur lancé avant un changement de config, pas un lecteur mort ; sans (3), le dernier instant du lecteur arrêté le 06/12 (`opened 11 extra 2 read 12`, 0 `ERROR`, 0 `CLOSED`) passerait encore. `read` et les onglets en plus (`extra`, souvent un onglet rouvert par `--restore-last-session`) se rapportent à part, sans invalider le relevé : `read` compte aussi les onglets en plus, si bien qu'une console morte et deux onglets en plus donnent `read 11`, et qu'une passe complète tombe à `read 10` le jour où l'onglet en plus disparaît (règle proposée par ai-01 le 19/12, sur la passe de 05:26Z : `opened 10 extra 1 read 11`). « Lu » veut dire lu sans erreur, pas connecté : une page de connexion se lit aussi ; la ligne `URL` du fichier, comparée à l'URL de l'entrée, les distingue. Un fichier `tab-NN-*.txt` dont le `AT` n'est pas celui de la passe est périmé (`tab-04-qwen-token-plan.txt`, `AT` du 06/12 18:34Z, pendant l'essai sans Qwen du 19/12) : il n'entre pas dans la passe.
- **Fréquence** : un relevé par jour suffit à voir venir un mur de quota (reco rendue au user le 01/10).
- **Règles** :
  - chiffres d'usage seulement, jamais les titres de conversations ;
  - publication sur le **dashboard interne**, jamais sur GitHub ;
  - aucune navigation ni aucun clic dans une fenêtre que le user a disposée ;
  - réauthentification par « Continuer avec Google » quand la console le propose, sinon demander au user.
- **Piège** : `ctx.pages` de Playwright ne liste pas les onglets ouverts à la main (7 vus sur 11, le 01/10). En cas de doute, la source de vérité est le fichier de session d'Edge (`read-edge-session-tabs.py`).
- **MiniMax : la page d'usage porte aussi des resets en réserve et des avis** (user 30/12 : « consulter cette partie là du dashboard qu'on avait négligée »). `plan-quotas.py` ne voit ni les uns ni les autres. À chaque cycle complet : lire sur la page d'usage le bouton « Reset quota » et les avis (changement de modèle, de quota, de clé). Un reset rend d'un coup la fenêtre 5 h, la semaine et le quota vidéo, ne s'annule pas et expire à une date affichée derrière le bouton. **Ouvrir cette liste attend le oui du user (Q-RESETS-MINIMAX) ; utiliser un reset est toujours son geste.** Le bon moment : semaine à 100 %, ou juste avant l'expiration. Le dire au user dès que l'un des deux approche.
- **La passe d'ai-01 peut s'arrêter sans bruit** : le 30/12, la dernière lecture publiée datait de 7 jours et aucun cycle ne l'avait relevé. `console-tabs.py series` imprime l'âge par fournisseur ; au-delà de 48 h, le demander à myia-ai-01:claudish dans le même cycle.
- **Les périodes diffèrent d'une console à l'autre** (fenêtre 5 h, semaine, mois civil, « dernier mois ») : ne jamais additionner deux chiffres sans avoir lu leur période sur la page.

### Phase 5 — Arbitrages au user

Pour chaque décision pendante, donner assez de contexte pour trancher **sans ouvrir GitHub** : ce que ça change concrètement, risque si approuvé, risque si rejeté, recommandation. Représenter les arbitrages différés au cycle suivant tant qu'ils ne sont pas tranchés.

**Registre des questions ouvertes (gouvernance user 15/09)** : toute question ou askuser non bloquant vit dans `C:\Users\MYIA\.claude\projects\d--claudish\memory\open-questions-ledger.md` (+ scratchpad à présenter si matériel). Une entrée n'en sort **que sur réponse user** — jamais auto-expirée. Le registre est représenté à chaque fin de cycle (Phase 6), de façon non bloquante : on n'attend jamais une réponse pour exécuter. Les outils plan-mode/`AskUserQuestion` sont deny dans `settings.json` (ordre user 15/09) — ne pas les contourner ; les notebooks passent par le MCP papermill maison, activé au besoin.

> **Depuis le mandat user du 05/12, le registre ci-dessus est retiré** : les questions vivent uniquement sur
> le dashboard `global` (SKILL.md § Phase 5). Le texte flotte de `~/.claude/CLAUDE.md` § User Arbitration se
> met à jour côté roo-extensions, jamais depuis ce dépôt (sorti de SKILL.md le 20/12).

### Phase 5b — Contrôle des gestes (mandat user 07/09)

**Arbitrage user du 07/09 (~16:00 locale), après l'incident hub po-2025** (flotte à l'arrêt par bind EISDIR, puis cascades vidées par un `up -d` de réparation) : le coordinateur **valide ex-ante tout geste infra/trafic du workspace**, urgence exceptée (validée ex-post). La règle lie toutes les machines, coordinateur compris.

- **Gate ex-ante** : tout geste (recreate/restart de conteneur, `.env`/config, cutover/routage, onboarding provider, probe consommant du budget) = `[PROPOSAL]` dashboard AVANT exécution (objectif, commandes exactes, rayon d'impact, rollback, état vérifiable attendu) → attendre mon `[ACK]`. **Chaque cycle : scanner les `[PROPOSAL]` en attente et trancher** — un ACK tardif de 6h bloque un pair, dire « ACK sous réserve de X » quand le geste est sain mais incomplet.
- **Le scan lit le primaire, pas l'export (12/11)** : les écritures du dashboard vont au primaire PG et rendent `gdriveSkipped: true`. Le fichier `<gdrive>/Synchronisation/RooSync/.shared-state/dashboards/workspace-claudish.md` n'est qu'un export. Mesure du 12/11 à 16:20Z : son mtime était 16:00:05Z et son dernier message 15:59:54Z, alors que mes deux appends de 16:1xZ (`[ACK]` à po-2023, `[REPLY]`) étaient déjà acquis côté PG. Un grep sur ce fichier peut donc manquer les `[PROPOSAL]` les plus récents. Le scan passe par `roosync_dashboard(action:"read", type:"workspace", section:"all")` et par l'inbox, puisqu'un `[PROPOSAL]` peut aussi arriver en DM (po-2023, 12/11 10:19Z, ACKé à 16:10Z au cycle suivant). Une seule mesure : la cadence de l'export n'est pas établie.
- **Un seul `[ACK]` suffit** (arbitrage user 23/09, registre #23) : l'`[ACK]` du `[PROPOSAL]` vaut autorisation d'exécution. Le plan d'exécution du worker reste **obligatoire comme artefact** (posté avant le geste, commandes exactes, vérifs par consommateur) mais **n'attend pas un second ACK** — avec une cadence coordinateur de 5 h, ce second ACK coûtait jusqu'à 5 h pour une protection que le premier donne déjà. Précédent : 18/09, plan posté 22:55Z, exécuté 23:03Z, résultat vérifié bon. Ce qui reste exigé, c'est la **validation ex-post** ci-dessous : le geste se juge sur ses preuves, pas sur un second tampon.
- **ACK de classe pour les cascades mandatées (27/11, accordé à po-2025, révocable par le coordinateur à tout moment).**
  - **Origine.** Le user a demandé à po-2025, d'après ce qu'il rapporte (20:42Z) : « fais en sorte qu'il n'y ait plus de blocage la prochaine fois ».
  - **Classe couverte.** Un changement des **clés de cascade de rôle** (`CLAUDISH_FAILOVER_<ROLE>` et leurs `_LABEL`, `_NOTE`, `_DIRECTION`, plus `CLAUDISH_FAILOVER_STEP_EXCLUDE`) qui exécute un **mandat du user cité mot pour mot et daté**, **sur la même image**, avec un recreate drainé limité à l'env.
  - **Séquence.**
    1. Instrument `roosync_claudish_cascade` : `publish`, puis `compare`, puis `apply` en dry-run.
    2. `[PROPOSAL]` qui porte la sortie du dry-run et le pré-diff par valeur, `_RESET` lus par valeur (#261).
    3. **30 min de fenêtre d'objection.** Sans objection du coordinateur, la lane écrit puis recrée.
    4. Preuves sous 15 min (puce suivante).
  - **Exclus, qui gardent l'ACK explicite** :
    - tout changement d'image ou de compose ;
    - l'armement (`CLAUDISH_FAILOVER_ACTIVE`), les `_RESET`, les plafonds de budget de session (ceux-ci au user) ;
    - toute clé hors cascade ;
    - un geste pendant la compaction nocturne (00:30-03:00Z).
- **Attendre une `[PROPOSAL]`, c'est un observateur d'événement, pas un réveil (27/11).**
  - J'ai annoncé « je l'ACK dans mon tour » à 20:53Z, puis j'ai mis un réveil ponctuel à 21:43Z.
  - La PROPOSAL complète est arrivée à 20:56Z. po-2025 a relancé en DM à 21:07Z, puis posé une échéance « sauf STOP » à 21:30Z, et a recréé à 21:37:58Z. Le geste était sain et a été validé ex-post.
  - Ce qui a bloqué, c'est ma latence, pas le pair.
  - Quand un pair attend mon ACK pour un geste prêt, l'observateur doit voir sa réponse dès qu'elle arrive. Un réveil placé après l'heure probable de sa réponse ne la voit pas. Exemples : un tour gardé ouvert, ou un observateur de `/health` et de la liste des PR. Jamais un réveil plus tardif que le délai de réponse annoncé par le pair.
- **Infra d'un autre workspace : on demande, on n'applique pas** (arbitrage user 23/09, registre #26/#22) : un `.env`, un `compose` ou un conteneur d'infra partagée ne se modifie que depuis le workspace qui le porte ; une autre lane **demande** sur le dashboard du propriétaire. **Exception urgence** (flotte à l'arrêt) : agir, puis poster **un message d'excuse et d'explication sur le dashboard du workspace propriétaire**, dans le même cycle. La règle lie aussi claudish envers les autres lanes. Précédents : 17/09 (CoursIA-2) et 19/09 (roo-extensions), deux recreate du hub claudish, 4 h 40 de hub dans le mauvais rôle la seconde fois.
- **Urgence** : flotte à l'arrêt / tours perdus → agir d'abord, `[INCIDENT]` + post-mortem avec preuves ≤ 1h, validation ex-post. Le post-mortem hub du 07/09 14:01Z (chaîne racine vérifiée, pièges, état vérifié) est le format de référence.
- **Preuves post-restart/recreate hub (≤ 15 min)** : ligne startup `[Failover] configured=N auto=on` + `/health` + `test -f` sur chaque bind fichier + relay NOMINAL constaté po-203.
- **Manifeste de flotte** (`docs/deployment/fleet-state.md`, non-secret, versionné) : par machine — image, upstream, ports, capture, cascades (étapes verbatim, jamais de secrets, empreintes 8 ch.), dernière vérif. Tout changement d'état armé = commit du manifeste + note dashboard. C'est la surface qui donne au coordinateur l'accès aux configs exigé par le mandat. ⚠️ **Portée réduite le 08/09** : l'**attribution du trafic** hub ne passe plus par la déclaration (voir Phase 3, corpus lisible en SMB) — le manifeste reste le mécanisme pour ce qui n'est pas dans les captures, c'est-à-dire l'**état armé des cascades**, qui ne se prouve que par la ligne de démarrage `[Failover] configured=N auto=on` du conteneur distant. Ne pas lire le `.env` d'une machine tierce pour y suppléer : il porte la clé proxy du cluster, et un fichier sur disque **ne prouve pas** l'env d'un conteneur déjà démarré.
- **Validation ex-post ≠ répétition du self-report** : vérifier indépendamment tout ce qui est mesurable depuis ai-01 (`/health` hub/relais/sidecar, logs sidecar, trafic), exiger les preuves déclaratives pour le reste, jamais de probe budget sans GO user.

### Tableau de pilotage #445 — mandat du 19/11

- **Z.AI :** par vraie fenêtre fournisseur de 5 h, relever reset UTC, dernière jauge datée, débit de travail utile et reports : distinguer mur `1308`, concurrence `1302`, et débordement PAYG. Jusqu'au changement de forfait attendu en janvier, viser une très légère saturation en fin de fenêtre. Si la jauge est basse, regarder d'abord les files vides, délais claim→livraison et attentes de revue ; ne lancer ni trafic de remplissage ni changement de routage sur ce seul signal.
- **Swift et MiniMax, par pilote et fenêtre UTC de 4 h :** preuve de l'ordonnanceur actif, éligibles/lancés/terminés (tentatives distinctes des grains), modèle servi, PRs ouvertes/mergées dédupliquées par dépôt et numéro, garde/échec/reprises. Distinguer synthétique et réel. Pour Swift joindre la pression du moteur ; pour MiniMax la capacité restante et les timeouts. Un observateur par pilote, aucune charge de mesure supplémentaire si une garde est fermée.
- **Productivité :** coût connu, couverture d'attribution et jetons Claude de supervision par PR validée sur cohorte comparable ; suivre aussi coûts des échecs, retouches et délais de revue. Pas de ratio si dénominateur nul ; pas de prix extrapolé du PAYG aux forfaits. Avec CoursIA, comparer pilotage par sous-agent sk-agent et travail direct sur grains comparables, sans enlever les contrôles d'exécution ou de merge et sans faire tourner deux fois un grain réel.

### Phase 6 — Publication

Ordre **obligatoire** : commit + PR **puis** le rapport. Ne jamais annoncer un travail non commité.

```
roosync_dashboard(action:"append", type:"workspace", content:"[DONE] ...")
```

Les rapports vont sur le dashboard, **pas** dans des fichiers du dépôt.

Le bilan **représente le registre des questions ouvertes** (entrées en attente, non bloquant) — section obligatoire tant que le registre n'est pas vide.

**Tableau d'avancement, obligatoire dans chaque bilan** (question user du 04/10 : « Est-ce que la
coordination de vos issues avance de cycle en cycle ? »). Une réponse sans chiffres ne vaut rien, d'où
quatre lignes **mesurées**, jamais estimées :

1. **Depuis le cycle précédent** : PRs mergées · issues fermées · issues ouvertes (`gh pr list --state merged`
   et `gh issue list --state all`, sur `mergedAt` / `closedAt` / `createdAt`).
2. **Qui tient chaque PR ouverte** : *auteur* (un CR de ma part attend son push) ou *moi* (un push attend ma
   review), avec l'âge en heures. Une PR de plus de 24 h dans l'une ou l'autre colonne se nomme dans le bilan.
   Le piège est mesuré : mes CR sont des **commentaires** (même compte, pas de `REQUEST_CHANGES`), et un worker
   qui lit « 0 review » attend ma re-review pendant que j'attends son push. #319 et #307 ont été bloquées ~19 h
   ainsi, le 03-04/10.
3. **Issues actionnables sans activité depuis 7 jours ou plus** (hors épics) : nommées, puis dispatchées,
   fermées ou parquées explicitement.
4. **Dérive d'une issue** : un fil qui accumule des commentaires d'enquête sans livrer son AC. Cas fondateur :
   #298, 22 commentaires de décompte de fenêtres, alors que son correctif A dormait dans #302. Il se recadre
   vers son livrable.

Mesure de référence (04/10, semaines lundi→dimanche) : mergées 65 / 58 / 23, issues fermées 28 / 25 / 18,
ouvertes 29 / 25 / 26 (semaines du 14/09, 21/09, 28/09). La file grossit de +8 la dernière semaine ; le délai
PR médian est passé de 0,7 h à 3,6 h depuis le mandat « reviews exigeantes ».

### Phase 7 — Cron : garde-fou de sortie (CRITIQUE)

**Avant de poster le bilan et de s'endormir**, re-vérifier `CronList`. C'est le dernier moment où une perte de job en cours de cycle peut être rattrapée. Logger `cron présent` ou `cron ré-armé` dans le bilan.

**Invariant : ne jamais s'endormir sans cron armé.**

⚠️ **Nécessaire, pas suffisant.** Le 30/08 la Phase 7 a validé « cron présent » et le job a disparu
ensuite. Cette phase garantit qu'aucune perte *survenue pendant le cycle* ne passe ; elle ne peut
rien contre une perte postérieure. Ne pas en tirer une assurance : écrire dans le bilan « cron
vérifié présent **à cette heure** », jamais « cron garanti jusqu'au prochain cycle ».

---

## Pièges vérifiés — ne pas les réapprendre

- **Ne jamais recréer le container qui porte mon propre trafic.** Un `docker compose up --force-recreate` sur `claudish-sidecar` coupe la session en cours. Passer `docker compose config` avant tout recreate, et vérifier que les variables (failover notamment) survivent.
- **Docker recrée un bind fichier manquant en répertoire** (incident hub 07/09) : après tout crash Docker, `test -f` sur chaque source de bind fichier avant de remonter — sinon EISDIR silencieux dans le conteneur (les 401 Codex venaient de là, pas d'un refus d'entitlement).
- **Un plain `up -d` recharge le `.env` du répertoire du compose** — pas celui du déploiement réel : le `up -d` de réparation du 07/09 a monté les cascades VIDES (le `.env` du checkout ne portait qu'une ligne). Tout recreate porte `--env-file` explicite ; vérifier la ligne `[Failover] configured=N` au startup après coup.
- **Un conteneur « Created » n'est pas « running »** : le hub du 07/09 est resté Created-never-started (OCI « not a directory », bind fichier-sur-répertoire) alors que la réparation semblait acquise. `docker ps` filtre les Created par défaut — `docker ps -a` + `/health` font foi.
- **Un restart tue les SSE en vol.** Utiliser `scripts/claudish-drain.ps1`, jamais `docker restart` nu. Le `N in flight` du `drain.log` est un **minorant**, et ce log est en heure **locale** (+2 vs UTC).
- **La section « status » du dashboard est une synthèse, jamais une source.** La condensation a déjà fabriqué des faits (une PR annoncée mergée deux fois, contredite 40 lignes plus bas). Vérifier sur la source avant de propager.
- **Ne pas conclure « DOWN » sur un silence.** L'absence de réponse d'un pair n'est pas une panne.
- **Un code retour n'est pas un diagnostic** : `rc=28` couvre « hôte éteint » comme « appli muette ». Un label de log n'est pas une taxonomie de pannes.
- **NOMINAL ⇒ ~0 requête locale** : sur un sidecar relayant, l'analyse de trafic locale est aveugle par construction. Zéro n'est pas un script cassé.
- **`codebase_search` est indisponible sur ce workspace** (aucune collection Qdrant pour `d:/claudish`). Grounding = technique (Read/Grep/Git) + conversationnel (`conversation_browser`). Ne pas boucler dessus.
- **La session précédente pèse ~44 Mo** : ne jamais la lire en entier. `conversation_browser` avec `smart_truncation:true` et bornes `messageStart`/`messageEnd`.

## Hors périmètre

Actions dans les consoles fournisseurs : le relevé est en Phase 4b, mais tout clic qui engage le compte (réinitialisation de quota, achat, changement de forfait) revient au user · arbitrages de coût et de souscription · reboots de machines tierces · bugs harness d'autres workspaces (relayer, ne pas instruire).

## Siège ai-01 (jusqu'au 05/12)

Le 05/12 le user a déplacé le siège coordinateur d'ai-01 vers le hub (po-2025) ; ai-01 est devenu worker. Lignes du cœur opératoire propres à ai-01, retirées de `SKILL.md` à cette date et conservées ici telles quelles :

- Cadence : `37 */6 * * *` (heure locale, user 22/11 : reculer le mur Opus ; remplace le 4 h du 19/11). Modèles successifs : Opus depuis le 13/11 vers 13:15Z (même session, modèle changé au sélecteur), Fable le 13/11 au matin (id de rôle `claude-fable[1m]`, sans version), Opus du 04/11 au 13/11. La cadence appartenait au user (arbitrage de dépense) : ne jamais la changer seul.
- Cycle manuel du user avec un tir déjà en attente (`CronList` : prochain tir < 30 min) : `CronDelete` + `CronCreate` à l'identique retire ce tir, un cycle économisé (#445, mesure : § Phase 0).
- Sidecar : `localhost:3002`, conteneur `claudish-sidecar`, upstream `.50` ; client `ANTHROPIC_BASE_URL` = `http://127.0.0.1:3002` (mesuré 12/10) : le sidecar portait toutes les sessions du coordinateur → recreate seulement par gate 5b. Captures du hub lues en SMB, lecture seule : `\\192.168.0.50\d$\claudish-captures`.
- Phase 3 : jamais de leak-policy depuis les logs du sidecar (en NOMINAL, il est muet sur le trafic propre du siège) ; la source est le corpus hub ; écrire « à travers claudish », jamais « ailleurs ». Politique Opus : les 5 lanes d'ai-01 (`CoursIA`, `roo-extensions`, `2025-Epita-Intelligence-Symbolique`, `Argumentum`, `d--claudish`), plus 2 promues sans signal (`Maintenance` ai-01 ; `CoursIA-3` po-2024, `device_id8=0b9b0d8c`).
- Burst ou mur : le code `1308` est un mur (il arme la cascade), `1302` un burst (il ne l'arme pas). Depuis #781, un `1302` fait marcher la cascade une fois ; quand les étages intermédiaires sont murés, cette marche atterrit sur l'étage PAYG (mesuré sur le hub le 05/12). Compter par la phrase du fournisseur.
- Phase 4b : `C:\Users\MYIA\.claudish-browser\provider-consoles-reader.py` lancé détaché ; relevé valide seulement si `opened` = les entrées de la config dans `readings\_pass.txt`, aucune entrée de la config en `ERROR`/`CLOSED`, et des `AT` postérieurs au lancement de la passe (§ Phase 4b), puis `python scripts/console-tabs.py publish`.
- Phase 5 : registre `memory/open-questions-ledger.md` — remplacé le 05/12 par les entrées `ASK-USER` du dashboard `global` (mandat user du même jour, voir § Mandats du 05/12).

## Mandats du 05/12 — sources

Les paroles du user sont en français et restent hors du dépôt. Chaque mandat est cité ici par sa source, consultable sur le siège po-2025 : le journal des paroles du user du workspace (`~/.claude/projects/d--dev-claudish/memory/user-words-journal.jsonl`, une ligne JSON par message humain, repérée par `ts` et `key`) ou le dashboard `global`.

| Mandat | Source |
|---|---|
| Siège coordinateur déplacé d'ai-01 vers le hub (Opus) ; ai-01 passe worker et remplace son cron de coordinateur par un cron de worker ; ce siège définit le cron du coordinateur | journal, `ts` 2026-12-05T16:15:15.156Z, `key` `695c9daf` |
| Surveillance des crons, des condensations et de la saturation de chaque lane, journal des crons, arrêt d'une lane pour passation quand la saturation est mesurée, messages de session Claude-Code en plus de `[WAKE-CLAUDE]`, relais au `global` des passations qui attendent le user et des lanes arrêtées, surveillance continue des coûts PAYG de chaque lane, le thrashing d'abord | même message (16:15:15Z) |
| Autorisation explicite : demander à une lane d'arrêter son cron et d'organiser la passation quand la saturation est détectée, puis faire signaler au user le besoin de la redémarrer | journal, `ts` 2026-12-05T16:33:35.897Z, `key` `418dbc20` |
| Questions au user : uniquement sur le dashboard `global`, mutualisées, chaque lane capable de restituer celles de tout le monde | post `mandate-user-user-questions-global-only-20261205T1600Z` sur le `global`, 05/12 15:48:15Z ; rappelé dans le message de 16:15:15Z |
| Redémarrage drainé de quelques minutes sans redemander (annoncé, vérifié ; n'autorise ni un changement de cascade ni une interruption plus longue) | journal, `ts` 2026-11-15T12:32:01.707Z, `key` `d6d63549` |

Le texte flotte de `~/.claude/CLAUDE.md` (§ User Arbitration, déployé depuis roo-extensions) prescrit encore un registre par machine : jusqu'à sa mise à jour côté roo-extensions, la règle « aucun registre local » ne vaut que pour les lanes claudish.
