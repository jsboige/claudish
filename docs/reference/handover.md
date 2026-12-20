# Handover — passation de conversation sur rendez-vous

> Contrat, format du fichier de passation et mesures. La commande elle-même vit dans le
> **harnais global** (`~/.claude/commands/handover.md`, source roo-extensions) : elle doit
> toucher **toutes** les lanes de chaque machine, pas seulement celles de ce dépôt. Ce fichier
> porte le pourquoi (mesures), le format de la passation, et qui décide quoi.

## Pourquoi (mesures, pas intuition)

La demande vient du **mainteneur**, le 04/12 ~16:35Z : un **rendez-vous de handover par machine**
— toutes les lanes ferment leur cron et prévoient un handover à la même heure convenue, pour que
la tâche suivante reparte sur une conversation **fraîche** avec une seule commande générique, et
pour que le mainteneur sache quelle lane redémarrer. Le verbatim est conservé dans les
enregistrements intérieurs du cluster (dashboard `global`, post PROPOSAL du 04/12) ; on ne le
republie pas ici, ce dépôt étant public.

Trois faits mesurés le 04/12 justifient de le traiter :

1. **Des crons de lanes disparaissent sans bruit.** Deux le même jour : po-2025 (le récurrent de
   son cycle s'est arrêté — « aucun job », recréation refusée sans demande explicite) et po-2027
   (`CronList` vide en début de cycle, le job « every 6 hours at :47 » expiré). Un cron de session
   ne survit pas à sa session : la fermeture d'un cron n'est donc **pas gérée**, et sa disparition
   n'est visible qu'au `CronList` du cycle suivant. C'est le premier morceau du handover,
   indépendant de l'heure choisie.
2. **Les conversations surchargées se mesurent.** La table machine-par-workspace du hub (po-2025,
   12 h, 31 969 requêtes attribuées) montre un **plancher commun de 37 k tokens par requête**, des
   sessions de **12 h**, et **deux postes en split-brain** — deux conversations concurrentes dans
   le même workspace, avec **11,5 h** et **11,4 h** de chevauchement. Ce sont les **2ᵉ et 3ᵉ postes
   de la facture** : deux conversations concurrentes paient le plancher deux fois et réinjectent
   deux historiques.
3. **Le rythme de consommation du 04/12 est plusieurs fois le pic d'octobre** (calcul po-2025 du
   04/12, prix publics, pas la facture ; le détail chiffré reste dans les enregistrements
   intérieurs du cluster) ; 43,3 % (8 332 / 19 244, lecture 5 h de po-2025 du 04/12) des réponses sont servies sur le modèle PAYG de secours.

## Ce que le handover fait, et ce qu'il ne fait pas

| | Effet | Ne fait pas |
|---|---|---|
| Fermer une tâche | un état écrit et daté, un cron fermé, un rapport | ne remplace pas le commit : ce qui n'est pas poussé est perdu |
| Repartir | une session fraîche : plus d'historique réinjecté | ne baisse pas le plancher (contexte système + outils, ré-injecté à chaque tour) |
| Supprimer le double escompte | une seule conversation active par workspace | ne décide pas **quelles** lanes redémarrer |

Le plancher se traite ailleurs : compactage, contexte client, fenêtres de modèle. Le handover
traite l'historique et la concurrence, pas le socle.

**L'instrument qui dit quelles conversations redémarrer** existe déjà :
`scripts/compaction-census.py` — et sa forme par session (PR #1433 de po-2025, **ouverte à la
rédaction de cette page**, donc pas encore dans l'arbre par défaut) rend un verdict THRASH : au
moins deux condensations, au moins une par heure, au moins 30 requêtes. Le rendez-vous n'a pas à
inventer le ciblage : il lui faut le census.

## Le fichier de passation

Un fichier par lane, dans le répertoire mémoire du projet, **écrasé** à chaque clôture, avec son
pointeur dans `MEMORY.md`. Il est écrit par l'agent qui clôture, lu par l'agent qui reprend.

```markdown
---
name: handover-<lane>
description: Passation courante de la lane <lane> — l'agent qui reprend commence ici.
metadata:
  type: project
---

# Passation <lane> — <date UTC>

**Reprise** : /reprise. **Fenêtre** : <ISO-UTC ou « aucune »>. **Cron** : <id> (cadence <expr>).

## À faire, dans l'ordre
1. <action, cible, critère de fin>

## En vol
- PR #<n> (<sha court>) — <état de la review, ce qu'on attend>

## Bloqué
- <sujet> — condition de reprise : <signal observable>

## Geste de siège en attente
- <recreate drainé, fenêtre UAC, etc.> — <date/heure>

## Ce qui n'a pas été fait
- <et pourquoi>
```

Les trois dernières sections sont obligatoires : une passation sans « en vol » ni « bloqué » avec sa
condition de reprise est une passation incomplète, et l'agent qui reprend ne peut pas distinguer
« rien à faire » de « je ne sais pas ».

## Qui décide quoi

| Décision | Porteur | Forme |
|---|---|---|
| La fenêtre (heure) par machine | **mainteneur** | question sur le dashboard `global` (entrée `ASK-USER` de la lane), jamais dans le fil |
| Le calendrier flotte, la prise en charge des crons orphelins | **coordinateur** (po-2025, siège du hub depuis le 05/12) | dashboard global, annoncé |
| L'arrêt-pour-passation d'une lane mesurée saturée ou en thrashing | le **coordinateur** demande, **la lane** exécute | mention `machine:workspace` sur le dashboard `workspace`, plus un message de session Claude-Code sur la même machine (`docs/reference/lane-surveillance.md`) |
| Le relais des lanes arrêtées qui attendent le redémarrage | **coordinateur** | une seule entrée `ASK-USER` sur le `global`, une ligne par lane |
| La commande | **roo-extensions** | `~/.claude/commands/handover.md` (harnais global) |
| Le fichier de passation, le cron de la lane | **la lane** | le répertoire mémoire du projet + le cron de session |

**Règle de sécurité — la seule qu'un agent ne doit pas rater : rien ne se ferme sans une heure confirmée.** Chaque lane arme un one-shot à H−10 min de son créneau ; il ne ferme la lane **que si** `[HANDOVER-RDV CONFIRMÉ]` du coordinateur est sur le `global`, avec l'heure verbatim. Sinon il ne fait rien — une lane qui se ferme sans visite resterait morte.

Le « un seul gros job par machine, annoncé avec heures » est déjà une décision du coordinateur :
le rendez-vous de handover l'étend, il ne la remplace pas.

**L'arrêt-pour-passation ne ferme pas la session.** La lane écrit sa passation, supprime son cron
(`CronList` vide), poste son message final avec la phrase de reprise, et ne prend plus de tâche. La
session reste ouverte jusqu'à ce que le user la redémarre sur une conversation neuve ; le
coordinateur la porte entre-temps dans son entrée `ASK-USER` du `global`.

## Limites connues

- **Un cron de session vit tant que le processus de sa session vit** : un crash qui fige la
  session sans tuer son processus laisse le cron tirer (constaté par le user, 20/12). La session
  qui reprend est le siège quand même et ne l'attend pas ; l'ancienne cède à son prochain réveil
  (`[REPRISE]`, `docs/reference/lane-surveillance.md` § stop-for-handover). `/reprise` recrée le
  cron ; une lane qui démarre sans cron le dit dans son rapport. Ce que faisait la session
  précédente, ses crons encore armés et le siège désigné se lisent avec
  `python scripts/seat-takeover.py --workspace <dossier de la lane>` (lecture seule,
  `docs/reference/ops-scripts.md` § Seat takeover).
- **Une tâche planifiée extérieure** (tâche Windows, cron du hub) ne se ferme pas depuis
  `/handover` : c'est un geste à privilèges, avec dry-run préalable.
- **Le fichier de passation ne remplace pas le dashboard** : il porte l'état de la lane, pas le
  bilan de la flotte.
- **La fenêtre de handover ne se prouve pas** : rien ne mesure qu'une lane a « réussi » sa
  passation. Le premier indicateur sera le `CronList` du cycle suivant (un cron annoncé, un cron
  fermé), puis le census de condensations.
