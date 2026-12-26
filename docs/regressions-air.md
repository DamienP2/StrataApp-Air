# Air : audit des fonctions avant la refonte (maquette validée)

Chaque fonction d'Air avant la refonte, et où elle se trouve après. Rien n'est retiré : la nouvelle
disposition range les mêmes commandes autrement. Preuve : `e2e` = `web/e2e/air.e2e.mjs` (Playwright,
appli réelle + faux Core `web/e2e/fakecore.py`, 46 essais passés), `rs` = `cargo test`, `cap` = capture.

50 fonctions, toutes gardées. L’interface reprend les composants de la maquette (`web/src/cols/`, partagés avec `web/maquettes/air/`).

Captures de comparaison maquette / appli : `node web/e2e/media.mjs <médias>` puis `node web/e2e/demo.mjs <url> <médias> <captures>`.

Lancer l'essai : le faux Core (`python3 web/e2e/fakecore.py 18999 <dossier des serveurs>`), Air
(`STRATA_AIR_DEV=1 STRATA_CORE_URL=http://127.0.0.1:18999 STRATA_APP_BIND=127.0.0.1:18105 …`), puis
`node web/e2e/air.e2e.mjs http://127.0.0.1:18105 <captures> <fichiers à envoyer>`.

## Coquille

| # | Fonction | Après | Preuve |
|---|---|---|---|
| A1 | Barre du haut : Air, poste, casque (volume, CLEAR SOLO), heure du serveur, thème, compte | vue au centre, poste à côté (maquette) | [x] e2e A1, K8 · cap 01 |
| A2 | Rail : Tout, Players, Recorders, Enregistrements (gardé au rechargement) | rail de la maquette (`Rail`, partagé) | [x] e2e A2 (6 / 4 / 2 colonnes, rechargement) |
| A3 | Alerte MXL absent | icône d’alerte dans la barre du haut (info-bulle) | [x] e2e A3 |
| A4 | Toasts de fin d'envoi | inchangés | [x] `SentToasts` inchangé (RecDest.tsx), rs `a_finished_clip_goes_to_its_servers` |
| A5 | Une voie en grand (bouton, Échap, clic à côté) | bouton plein écran de l’en-tête, + touche F | [x] e2e A5 · cap 11 |
| A6 | Clic hors d'une voie : plus de voie choisie | inchangé | [x] e2e A6 |
| A7 | Voies du poste | celles qu'il commande ou prépare | [x] rs `preparing_and_going_on_air_are_two_rights` |
| A8 | Page Canaux dans les réglages du Core (`/canaux`) | inchangée | [x] e2e A8 |

## Clavier

| # | Fonction | Preuve |
|---|---|---|
| K1 | 1 à 8 : choisir une voie | [x] e2e K1 |
| K2 | Espace : lecture / pause | [x] e2e K2 |
| K3 | Flèches : suivant / précédent | [x] e2e K3 |
| K4 | J K L | [x] e2e K4 |
| K5 | , . : image par image | [x] gestionnaire du clavier inchangé (App.tsx) |
| K6 | I / O : points (aussi dans Modifier et Son ; à l’antenne : voir P18) | [x] e2e K6 |
| K7 | R, Maj+R : REC, arrêt | [x] gestionnaire inchangé (App.tsx) |
| K8 | S : écoute | [x] e2e K8 |
| K9 | Suppr / Retour : retirer l'élément choisi | [x] e2e K9 |
| K10 | Sans l'antenne, ou voie tenue par un autre poste : rien pour l'antenne | [x] `inHand` (App.tsx) |

## Player

| # | Fonction | Après | Preuve |
|---|---|---|---|
| P1 | Lettre, PLAYER, statut (ON AIR, PLAYING, PAUSED, HOLD, CUED, READY, IDLE, WAITING), fluidité, erreur au survol | lettre par type (A–D, recorders A–B) ; statut à côté du nom sous l’image ; fluidité dans l’en-tête | [x] cap 06 (pastille à côté du nom) |
| P2 | Image en direct, légende, aperçu d'un point | moniteur | [x] cap 06 |
| P3 | Vumètre et casque | à droite du moniteur | [x] cap 01 |
| P4 | Clic droit sur l'image : Décharger | inchangé (image) | [x] e2e P4 |
| P5 | Temps restant (rouge sous 10 s), écoulé | temps restant au premier plan ; Écoulé / Durée dessous | [x] e2e P5 · cap 06 |
| P6 | Barre : clic / glissé, à l'antenne avec Alt (cadenas) | barre sous le temps (IN → OUT) ; en lecture (PLAYING) verrouillée, cadenas, curseur neutre, plus d’Alt ; libre à l’arrêt, en pause, CUED ; le serveur refuse un déplacement en lecture (409) ; J sans effet en lecture | [x] e2e P6 · rs `the_timeline_is_locked_while_playing` · cap 12 |
| P7 | IN / OUT : glissés, clic droit efface | Modifier (ciseaux du transport ou de la ligne, menu « … » › Modifier…) : poignées de la piste image, clic droit ou × efface | [x] e2e K6/P7 |
| P8 | Boutons IN, OUT, aller au IN / OUT | Modifier : MARK IN / MARK OUT (boutons, touches I / O), champs tapés, aller au IN / OUT, Lire IN → OUT, Réinitialiser ; ouvert à la position du player | [x] e2e K6/P8 |
| P9 | Précédent, lecture / pause, stop, suivant, gang | transport d’une ligne (+ ciseaux, casque) ; gang : menu de la voie (clic sur la lettre) › Lien | [x] e2e P9 ×2 |
| P10 | Réglages de la voie (type, source / sortie en lecture) | menu de la voie (clic sur la lettre ou clic droit sur l’en-tête) › Réglages de la voie… ; la sortie y est montrée | [x] e2e P10 |
| P11 | Onglets : conducteurs (MOS), playlists, en cours, +, renommer / dupliquer / supprimer, dépôt sur un onglet | onglets à liseret ; menu : clic droit sur l’onglet | [x] e2e P11 |
| P12 | Lignes : n°, en cours, poignée, vignette, nom, REC, manquant, attendu (MOS), ajouté, IN→OUT, mode, durée | lignes de la maquette (durée · qualité) ; mode : menu du badge ; IN→OUT : ciseaux allumés, durée retaillée ; poignée : la ligne entière se glisse ; n° : ordre de la liste | [x] e2e P12 · cap 10 |
| P13 | Choisir, charger (double clic), glisser (ordre, autre onglet, autre player), menu (Lecture, Charger, Modifier, Monter, Descendre, Dupliquer, Remplacer, Déplacer vers, Retirer) | bouton « … » de la ligne (et clic droit) | [x] e2e P13 ×3 · cap 08 |
| P14 | Ajouter, vider la playlist (garde le conducteur) | « n médias · Ajouter » ; vider : menu de l’onglet | [x] e2e P14 |
| P15 | Modifier (Editor : IN/OUT, son, nom, mode de fin) | ciseaux (transport, ligne) et menu « … » › Modifier… : aperçu, nom, MARK IN / OUT, Supprimer. Le son et le mode de fin en sont sortis : P17 | [x] e2e P15 ×2 · cap 07 |
| P16 | Fenêtre Ajouter : recherche, Tout / Air / LiveCut / MAM, plusieurs, double clic, remplacer, import MAM, Importer, glisser-déposer, PAS PRÊT, REC | même fenêtre, + serveurs de lecture, + progression des envois | [x] e2e P16 ×5 · cap 02 à 05 |
| P17 | Le son à part (points de A1 / A2, délier, lier, touches I / O) et le mode de fin, avant dans Modifier | menu « … » de la ligne › Son… (la même fenêtre, sur les pistes du son ; I / O y remplacent Maj+I / Maj+O) et › Fin du clip… (aussi le badge de la ligne) | [x] e2e P17 · cap 13 |
| P18 | Modifier pendant la lecture | la sortie continue (ni coupure, ni saut, ni rechargement) ; nom : tout de suite ; IN et points du son : au prochain chargement ; OUT : tout de suite s’il est à 3 s ou plus devant la tête, sinon au prochain chargement ; un clip prêt (CUED, STOPPED) se replace à son nouveau IN | [x] e2e P18 · rs `points_changed_on_air_never_move_the_picture` · cap 14 |
| P19 | Supprimer (le fichier) et Retirer (de la playlist) | refusés (409) pour un clip en lecture, en pause ou tenu (HOLD), sur tous les players : Modifier, menus, Suppr, Vider (le garde), Enregistrements, API | [x] e2e P19 |
| P20 | Supprimer dans Modifier | après confirmation, droit sur les clips | [x] e2e P20 · cap 15 |

## Recorder

| # | Fonction | Après | Preuve |
|---|---|---|---|
| R1 | Statut REC, DISQUE PLEIN, READY, STANDBY | à côté du nom de la prise, sous l’image | [x] e2e R2 · cap 10 |
| R2 | Image, point rouge, source, vumètre, casque | moniteur ; source : Réglages › Source vidéo (liste) ; casque à droite du REC | [x] e2e R2 · cap 10 |
| R3 | Format, temps enregistré | « Enregistré » au premier plan, Source TC, Disponible ; format : info-bulle du nom, Profil | [x] cap 10 |
| R4 | Destinations : Air + serveurs, profils, état, place, envoi ; choix (cases, profils, cadenas) | Réglages › Profil d’enregistrement, Serveur de fichiers (liste : cases et profils) + espace libre | [x] e2e R4 ×2 · cap 09 |
| R5 | Nom du clip | Réglages › Nom de la prise | [x] e2e R5 |
| R6 | REC, stop, gang, programmation (une fois / jours, découpe) | bouton REC / STOP ; gang et programmation : menu de la voie (clic sur la lettre) | [x] e2e R6 |
| R7 | Clic droit : derniers clips → envoyer, télécharger, renommer, supprimer | inchangé (clic droit sur la colonne) ; aussi onglet Prises | [x] e2e R7 |
| R8 | En grand : destinations, enregistrements (envoyer, télécharger) | onglets Réglages / Prises (aussi en colonne) ; menu d’une prise | [x] e2e R8 |
| R9 | Réglages de la voie | menu de la voie › Réglages de la voie… ; bouton réglages : onglet Réglages | [x] e2e P10 (même fenêtre) |
| R10 | Voie non permise : grisée | inchangé | [x] classe `locked` inchangée |

## Enregistrements

| # | Fonction | Preuve |
|---|---|---|
| C1 | Grille, recherche, jour (icône calendrier), sélection (Ctrl, Maj, Ctrl+A, Échap), Renommer, Supprimer ; lecture, envoyer, télécharger : bouton « … » du panneau (et clic droit sur une carte) | [x] e2e C1 · cap 12 |

## Serveur

| # | Fonction | Preuve |
|---|---|---|
| S1 | API `/api/*`, `/control/*`, MOS, sorties, entrées, plein, envois : routes et réponses gardées (champs ajoutés seulement) | [x] `cargo test --release` (67 tests), clippy, fmt |
| S2 | Import d'un fichier (`POST /api/clips?name=`) : même API, écrit à part puis renommé | [x] e2e P16 Importer (et erreur d’un faux fichier) |
| S3 | `/strata/outputs` dit le flux MXL de chaque player (`flow` : `air/A`…), écrit dès qu’un élément est chargé, même sans destination | [x] e2e F1 · rs `a_player_without_an_output_writes_its_flow` · essayé avec la vraie libmxl |
| S4 | `/api/state` rend les points du son (`audioInMs`, `audioOutMs`), perdus avant à chaque enregistrement de la playlist | [x] e2e P17 |
