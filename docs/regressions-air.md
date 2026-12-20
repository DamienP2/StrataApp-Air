# Air : audit des fonctions avant la refonte (maquette validée)

Chaque fonction d'Air avant la refonte, et où elle se trouve après. Rien n'est retiré : la nouvelle
disposition range les mêmes commandes autrement. Preuve : `e2e` = `web/e2e/air.e2e.mjs` (Playwright,
appli réelle + faux Core `web/e2e/fakecore.py`, 37 essais passés), `rs` = `cargo test`, `cap` = capture.

47 fonctions, toutes gardées.

Lancer l'essai : le faux Core (`python3 web/e2e/fakecore.py 18999 <dossier des serveurs>`), Air
(`STRATA_AIR_DEV=1 STRATA_CORE_URL=http://127.0.0.1:18999 STRATA_APP_BIND=127.0.0.1:18105 …`), puis
`node web/e2e/air.e2e.mjs http://127.0.0.1:18105 <captures> <fichiers à envoyer>`.

## Coquille

| # | Fonction | Après | Preuve |
|---|---|---|---|
| A1 | Barre du haut : Air, poste, casque (volume, CLEAR SOLO), heure du serveur, thème, compte | inchangée | [x] e2e A1, K8 · cap 01 |
| A2 | Rail : Tout, Players, Recorders, Enregistrements (gardé au rechargement) | inchangé (`.air-rail`) | [x] e2e A2 (6 / 4 / 2 colonnes, rechargement) |
| A3 | Alerte MXL absent | inchangée | [x] e2e A3 |
| A4 | Toasts de fin d'envoi | inchangés | [x] `SentToasts` inchangé (RecDest.tsx), rs `a_finished_clip_goes_to_its_servers` |
| A5 | Une voie en grand (bouton, Échap, clic à côté) | inchangé | [x] e2e A5 · cap 11 |
| A6 | Clic hors d'une voie : plus de voie choisie | inchangé | [x] e2e A6 |
| A7 | Voies du poste (régies) | inchangé | [x] `visible()` inchangé (App.tsx) |
| A8 | Page Canaux dans les réglages du Core (`/canaux`) | inchangée | [x] e2e A8 |

## Clavier

| # | Fonction | Preuve |
|---|---|---|
| K1 | 1 à 8 : choisir une voie | [x] e2e K1 |
| K2 | Espace : lecture / pause | [x] e2e K2 |
| K3 | Flèches : suivant / précédent | [x] e2e K3 |
| K4 | J K L | [x] e2e K4 |
| K5 | , . : image par image | [x] gestionnaire du clavier inchangé (App.tsx) |
| K6 | I / O : points | [x] e2e K6 |
| K7 | R, Maj+R : REC, arrêt | [x] gestionnaire inchangé (App.tsx) |
| K8 | S : écoute | [x] e2e K8 |
| K9 | Suppr / Retour : retirer l'élément choisi | [x] e2e K9 |
| K10 | Hors de sa régie : rien pour l'antenne | [x] gestionnaire inchangé (App.tsx) |

## Player

| # | Fonction | Après | Preuve |
|---|---|---|---|
| P1 | Lettre, PLAYER, statut (ON AIR, PLAYING, PAUSED, HOLD, CUED, READY, IDLE, WAITING), fluidité, erreur au survol | en-tête de colonne | [x] cap 06 (pastille à côté du nom) |
| P2 | Image en direct, légende, aperçu d'un point | moniteur | [x] cap 06 |
| P3 | Vumètre et casque | à droite du moniteur | [x] cap 01 |
| P4 | Clic droit sur l'image : Décharger | inchangé | [x] e2e P4 |
| P5 | Temps restant (rouge sous 10 s), écoulé | temps restant au premier plan ; Écoulé / Durée dessous | [x] e2e P5 · cap 06 |
| P6 | Barre : clic / glissé, à l'antenne avec Alt (cadenas) | inchangée | [x] e2e P6 |
| P7 | IN / OUT sur la barre : glissés (image, son), clic droit efface | inchangé | [x] même code (Channel.tsx), cap 06 |
| P8 | Boutons IN, OUT, aller au IN / OUT | ligne IN / OUT | [x] e2e K6/P8 |
| P9 | Précédent, lecture / pause, stop, suivant, gang | transport (+ Retaillage) | [x] e2e P9 |
| P10 | Réglages de la voie (type, source en lecture) | roue de l'en-tête | [x] e2e P10 |
| P11 | Onglets : conducteurs (MOS), playlists, en cours, +, renommer / dupliquer / supprimer, dépôt sur un onglet | onglets à liseret | [x] e2e P11 |
| P12 | Lignes : n°, en cours, poignée, vignette, nom, REC, manquant, attendu (MOS), ajouté, IN→OUT en grand, mode, durée | lignes à vignette | [x] e2e P12 · cap 10 |
| P13 | Choisir, charger (double clic), glisser (ordre, autre onglet, autre player), menu (modes, Modifier, Remplacer, Déplacer vers, Supprimer) | inchangé (+ bouton …) | [x] e2e P13 (double clic, menu, glisser vers B) · cap 08 |
| P14 | Ajouter, vider la playlist (garde le conducteur) | barre « n médias · Ajouter » | [x] e2e P14 |
| P15 | Modifier (Editor : IN/OUT, son, nom) | Retaillage (ciseaux) et menu | [x] e2e P15 · cap 07 |
| P16 | Fenêtre Ajouter : recherche, Tout / Air / LiveCut / MAM, plusieurs, double clic, remplacer, import MAM, Importer, glisser-déposer, PAS PRÊT, REC | même fenêtre, + serveurs de lecture, + progression des envois | [x] e2e P16 ×5 · cap 02 à 05 |

## Recorder

| # | Fonction | Après | Preuve |
|---|---|---|---|
| R1 | Statut REC, DISQUE PLEIN, READY, STANDBY | en-tête | [x] cap 10 |
| R2 | Image, point rouge, source, vumètre, casque | moniteur | [x] cap 10 |
| R3 | Format, temps enregistré | « Enregistré » au premier plan | [x] cap 10 |
| R4 | Destinations : Air + serveurs, profils, état, place, envoi ; choix (cases, profils, cadenas) | Réglages › Serveurs de fichiers | [x] e2e R4 ×2 · cap 09 |
| R5 | Nom du clip | Réglages › Nom de la prise | [x] e2e R5 |
| R6 | REC, stop, gang, programmation (une fois / jours, découpe) | transport | [x] e2e R6 |
| R7 | Clic droit : derniers clips → envoyer, télécharger, renommer, supprimer | inchangé | [x] e2e R7 |
| R8 | En grand : destinations, enregistrements (envoyer, télécharger) | onglet Prises (aussi en colonne) | [x] e2e R8 |
| R9 | Réglages de la voie | roue de l'en-tête | [x] e2e P10 (même fenêtre) |
| R10 | Voie non permise : grisée | inchangé | [x] classe `locked` inchangée |

## Enregistrements

| # | Fonction | Preuve |
|---|---|---|
| C1 | Grille, recherche, jour, sélection (Ctrl, Maj, Ctrl+A, Échap), lecture, envoyer, télécharger, supprimer, modifier | [x] e2e C1 · cap 12 |

## Serveur

| # | Fonction | Preuve |
|---|---|---|
| S1 | API `/api/*`, `/control/*`, MOS, sorties, entrées, plein, envois : routes et réponses gardées (champs ajoutés seulement) | [x] `cargo test --release` (64 tests), clippy, fmt |
| S2 | Import d'un fichier (`POST /api/clips?name=`) : même API, écrit à part puis renommé | [x] e2e P16 Importer (et erreur d’un faux fichier) |
