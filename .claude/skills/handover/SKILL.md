---
name: handover
description: Passation de conversation d'une lane, sur rendez-vous — `/handover` ferme la tâche courante (ledger, commit+PR, fichier de passation, cron fermé, DONE) ; `/handover reprise` ouvre la suivante depuis la passation et réarme son cron ; `/handover fenetre <ISO-UTC>` inscrit l'heure convenue. C'est la commande unique que le mainteneur tape sur chaque lane pour repartir sur une conversation fraîche.
---

# Handover — passation de conversation sur rendez-vous

Une conversation qui dure s'alourdit : son historique est ré-injecté à chaque tour, et deux
conversations concurrentes sur le même workspace paient le plancher **deux fois** (mesuré le
04/12 : 11,5 h de chevauchement sur le 2ᵉ poste de la facture). `/handover` termine une tâche
**proprement** et permet à la suivante de repartir **fraîche**, en une commande.

Ce qu'il ne fait pas : baisser le plancher commun d'une requête (contexte système + outils
ré-injecté à chaque tour). Il baisse l'historique réinjecté et supprime le double escompte.
Mesures, format du fichier de passation, répartition des rôles : `docs/reference/handover.md`.

**Trois modes** (`$ARGUMENTS`) : **clôture** (défaut) · **reprise** · **fenetre <ISO-UTC>**.

## Mode fenetre — inscrire le rendez-vous

1. Écrire l'heure dans le fichier de passation (champ `fenetre:`), en UTC, une seule valeur.
2. `CronList`, puis recréer chaque cron de la session avec un prompt qui dit : « si l'heure
   courante est à moins d'une heure de la fenêtre, exécuter `/handover` (clôture) au lieu d'un
   cycle de travail ». Un cron se réarme **dans la session, par l'agent principal** — jamais
   délégué à un sous-agent.
3. Publier l'heure et l'ID du cron sur le dashboard `machine`. Une fenêtre par machine : elle se
   convient avec le coordinateur et s'annonce sur `global` ; une lane ne la choisit pas seule.

## Mode clôture — `/handover` (défaut), en fin de tâche

Ordre obligatoire :

1. **Ledger turn-local** : chaque obligation est **done**, **blocked** (avec sa condition de
   reprise) ou **handed-off**. Aucun quatrième état — le silence n'est pas une décision.
2. **Commit + PR avant tout rapport** ; postcondition de fin de cycle (clone sur la branche par
   défaut, index propre, gitlinks épinglés). Aucune suppression sans preuve de préservation.
3. **Écrire le fichier de passation** — un par lane, dans le répertoire mémoire du projet, écrasé
   à chaque clôture ; en ajouter le pointeur dans `MEMORY.md`. Le format est dans
   `docs/reference/handover.md`. Il porte l'**état**, pas l'intention : ce qui est en vol (sha de
   PR, review en attente), ce qui est bloqué et **à quelle condition ça reprend**, le prochain geste.
4. **Fermer le cron** : `CronList` puis `CronDelete` sur chaque job de cette session ; noter les
   ids supprimés dans la passation. Une tâche planifiée extérieure ne se touche pas ici (geste à
   privilèges : dry-run d'abord).
5. **Rapport DONE** sur le dashboard `workspace`, avec la ligne « passation écrite ; cron fermé ;
   pour repartir : `/handover reprise` ».
6. **Rendre la main** : une phrase au mainteneur, rien d'autre. La conversation peut être fermée.

## Mode reprise — `/handover reprise`, premier message de la tâche suivante

1. Lire le fichier de passation, puis `MEMORY.md` ; reprendre à « À faire, dans l'ordre ».
2. Démarrage standard : dashboard `workspace` (section `all`), inbox, état git du clone.
3. **Réarmer le cron** de la lane dans cette session (cadence lue dans la passation) et publier
   son ID sur le dashboard `machine`.
4. Exécuter la première action ; le cycle continue selon le skill de la lane (worker,
   claudish-coordinate…).

## Invariants

- **Jamais de question bloquante** : une décision qui exige le mainteneur va au registre des
  questions ; une décision tranchable se tranche et se consigne.
- **Un cron est session-only** : une session fermée l'emporte. Une lane qui démarre sans cron le
  recrée en mode reprise — et **le dit** dans son rapport.
- **La passation ne remplace pas le commit** : ce qui n'est pas poussé est perdu, la passation
  n'est pas une sauvegarde.
- **Le rendez-vous est une fenêtre par machine**, décidée ailleurs ; `/handover` ne la fixe pas.
