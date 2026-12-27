# Strata Air

Les players et les recorders de production d'un serveur Strata : de 1 à 8 voies (A à H), chacune
**player** ou **recorder**, chacune dans une colonne (Players, Recorders : 320 px ; Tout :
toutes les voies sur une rangée, qui se partagent la largeur, 320 px au moins). Chaque voie montre sa lettre, son type (PLAYER / RECORDER) et son statut (ON AIR, PLAYING,
PAUSED, CUED, READY, IDLE ; REC, READY, STANDBY). La roue de chaque voie règle son type ou sa
source.

- **Player** : une playlist de clips lue vers ses sorties du Core (SDI, ST 2110, NDI, flux réseau ;
  plusieurs à la fois), données au player dans *Réglages › Air › Canaux*. Pour chaque élément : point d'entrée et
  de sortie, et ce qui se passe à sa fin (NEXT enchaîne, LOOP reprend, CUE prépare le suivant en
  pause, STOP passe au noir le suivant prêt, HOLD reste sur la dernière image).
- **Recorder** : une source du Core enregistrée, avec un nom de clip, dans un ou
  plusieurs **profils vidéo du Core** à la fois (*Production › Profils* : codec, taille, cadence,
  débit, conteneur ; codec `profile:<id>`, extension et options ffmpeg données par le Core, un MOV
  ou un MP4 en fragments), ou les codecs d'Air : copie (le relais tel quel, `.ts`), H.264 50 Mb/s
  (`.ts`), ProRes 422 (`.mov` en fragments), DNxHR HQ (`.mxf`), XDCAM HD422 (`.mxf`). Le premier
  est le clip lu par les players. **Un clip se lit dans un player pendant qu'il s'enregistre**
  (suivi en direct pour un `.ts`, jusqu'où il est écrit pour les autres). Un profil retiré du Core
  n'est plus enregistré (la copie si plus rien).
- **Destinations** d'un recorder : le disque d'Air (toujours là) et les serveurs de stockage du
  Core permis à Air pour l'envoi (*Réglages › Air › Fichiers*, colonne Envoi), chacun avec ses
  profils. Réglages du recorder : la source, le nom de la prise, le profil d'enregistrement (son
  codec, son conteneur et son son, en lecture), ses serveurs de fichiers et la place qui reste. Le recorder en montre une ligne
  par destination choisie : icône et pastille d'état, nom, puces des profils (leur détail au
  survol), puis le temps qui reste au débit des profils (jauge), « Injoignable » ou la flèche
  d'envoi. Le « + » ouvre le choix : une case par destination, ses profils en puces ; ce qui n'est
  pas permis est grisé, avec un cadenas. Tout s'enregistre sur le disque d'Air (un profil demandé
  par un serveur seulement aussi) ; le clip fini, chaque fichier part vers ses serveurs par le Core
  (`POST /api/apps/air/sends`), son état est suivi (en cours, fait, erreur) et un toast dit la fin.
  L'état des serveurs (joignable, place libre et totale) est celui que mesure le Core
  (`health` des `sends` du runtime) : plein (moins de 10 min ou 1 %), presque plein (moins d'une
  heure ou 5 %), injoignable, inconnu. Les anciens `codecs` d'une voie sont les profils d'Air.
- **Rail** à gauche : les **voies**, ou les **clips** (le choix est gardé dans le navigateur). Les
  clips en grille, du plus récent : recherche, jour ; vignette, durée, REC pendant
  l'enregistrement, nom, source · heure, profil. À côté, le clip choisi : son image (la copie légère
  en préparation : son avancement), qui ouvre la **fenêtre de lecture** (celle du montage, en
  lecture seule : pistes, tête, transport, écoute), durée, date, source, profils, taille,
  **Envoyer vers…** et supprimer (chacun son droit). Plusieurs clips cochés (case au
  survol, Ctrl/Cmd + clic, Maj + clic, Ctrl + A sur le jour et la recherche ; Échap pour sortir ;
  pas ceux qui s'enregistrent) : envoyés, téléchargés (un profil pour tous, un fichier par clip) ou
  supprimés d'un coup (`POST /api/clips/delete`), leur résumé à côté.
- **Tous les fichiers, tels quels** : un player lit ce que lit le ffmpeg du serveur (ProRes, DNxHR,
  XDCAM, AVC-Intra, HEVC…), sans transcodage du fichier. **Le player sort au format du clip** :
  le format standard le plus proche de son fichier (taille d'après son petit côté : 2160, 1080 ou
  720, la SD en 1080 ; cadence 25, 29,97, 50 ou 59,94, la plus proche ; entrelacé en 1080), et ses
  canaux de son (toutes les pistes, voie pour voie, en nombre pair de 2 à 16). Deux éléments de
  formats différents : la sortie change à la coupe (le Core la rouvre). Une image fixe, un clip
  sans son ou rien de chargé : le format et le son du dernier élément restent ; au démarrage, ceux
  du premier élément de la playlist, sinon 1080i50 et 2 canaux. Un fichier dont le codec ne
  se lit pas n'entre pas dans la playlist (un avertissement le dit).
- **Une lecture fluide** : chaque image est écrite dans MXL à son instant, en 10 bits (le Core la
  lit trois images derrière), par un fil qui ne fait que cela, en temps réel
  (`STRATA_RT_PRIORITY` du Core). Entre ffmpeg et lui, une **réserve** de 600 ms d'images décodées
  (`STRATA_AIR_RESERVE_MS`, 200 à 2000 ; 320 Mo au plus par décodeur) : elle est du côté du fichier,
  sans latence à l'antenne, et un à-coup du disque ou du décodeur plus court qu'elle ne se voit
  pas. Un élément chargé est prêt quand elle est pleine. **Enchaînements sans gel** : le décodeur
  de ce qui suit (l'élément suivant, le même en boucle, celui de « suivant ») est lancé d'avance ;
  la coupe se fait d'une image à la suivante, son compris (jusqu'à trois décodeurs par player
  chargé, chacun avec sa réserve : 83 Mo en 1080i50, 166 Mo en 1080p50). Un élément demandé en pleine lecture
  sans être prêt (une recherche, un autre élément) : l'élément en cours reste à l'antenne jusqu'à
  ce qu'il le soit (une seconde au plus). Un fichier entrelacé garde ses trames par paires, trame
  du haut d'abord (un fichier trame du bas d'abord, DV ou SD, est remis dans l'ordre). **24 i/s** :
  un fichier à 24 ou 23,976 i/s sort à 25, chaque image une fois, 4 % plus vite (le son aussi, à
  la même hauteur), comme une diffusion PAL ; de même 30 à 29,97 et 60 à 59,94. Une autre cadence
  (variable, 15 i/s…) : des images sont répétées ou jetées.
- **Compteurs de fluidité** par player (`play.fluid` de `/api/state`, `fluid` de
  `/control/state`), cumulés depuis le démarrage d'Air : `late` (images écrites plus d'une image
  après leur instant), `repeated` (répétées faute d'image prête), `skipped` (grains sautés),
  `stalls` (fois où la réserve s'est vidée), `queue` / `queueMin` / `reserve` (la réserve de
  l'élément en cours, et son plus bas), `lateMaxMs`, `audioPad` (échantillons de silence mis faute
  de son), `realtime`. À côté du statut d'un player : un chiffre s'il a répété ou sauté des
  images ; le détail au survol.
- **Le direct** de chaque voie (image à 25 i/s ; à sa droite, l'écoute seule et le vumètre) ; une voie écoutée seule dans le
  navigateur (WebSocket `/api/live`), avec le volume du casque et CLEAR SOLO en haut. Un recorder
  écouté seul a son image calée sur le son. Une seule
  écoute à la fois : la fenêtre de montage la prend, et la rend en se fermant.
- **Playlist** : un onglet par conducteur (son nom, « MOS ») et « Playlist » (les clips mis à la
  main) au bout ; sans conducteur, pas d'onglets. Le point rouge marque l'onglet chargé dans le
  player (précédent, suivant et gang y restent), le trait celui qu'on regarde. Un clic choisit un
  élément (sans toucher au player), un double clic le charge (et son onglet) ; `Suppr` ou `⌫` l'enlève. Clic droit pour le modifier, le remplacer, le **déplacer** vers un autre onglet ou un
  autre player (« Déplacer vers › ») ou le supprimer ; on le glisse aussi sur une autre liste ou un
  autre onglet (pas l'élément à l'antenne). Clic droit sur l'image d'un player chargé : **Décharger**
  (pas pendant la lecture ; en pause, avec l'antenne).
  « + » ouvre
  **Ajouter** : une recherche, les clips d'Air, les vidéos de LiveCut et du **MAM** (celles que les
  plugins donnent au MOS du Core), les **serveurs de fichiers permis à Air pour la lecture**
  (*Réglages › Air › Fichiers*, colonne Lecture, à part de ceux de l'envoi : dossiers, recherche,
  aperçu ; le fichier choisi est copié dans les clips par le Core), et l'**import depuis le poste**
  (Importer : l'explorateur de fichiers, ou les glisser dans la fenêtre ; chaque envoi avec son
  avancement, les clips reçus vont dans la playlist) ; plusieurs à la fois, dans l'ordre choisi. La corbeille vide l'onglet (les vidéos d'un conducteur
  restent).
- **Montage d'un élément** : pistes image (V, avec ses vignettes) et son (A1, A2, avec leur forme d'onde), IN / OUT de
  l'image et du son, liés ou non (le son peut commencer après ou finir avant l'image : il est coupé
  hors de ses points, à l'antenne comme à l'écoute) ; la tête de lecture fait entendre le son,
  à la souris comme image par image ; nom et fin de l'élément. La copie légère d'un clip (pour le
  montage) se fait en tâche de fond dès qu'il est enregistré ou importé, en basse priorité, une à
  la fois, en une seule passe de ffmpeg : H.264 360p avec une image clé par seconde (la recherche
  tombe vite partout), AAC, la bande des vignettes, le son de la tête de lecture et ses crêtes.
  Celle d'un clip plus ancien (d'une version d'avant) sert encore et se refait dès qu'il est
  ouvert.
- **Conducteur** : la rédaction (MOS) envoie chaque vidéo au lecteur choisi parmi ceux de la régie
  du conducteur (sans choix : le premier de la régie), dans l'onglet du conducteur : par ordre
  alphabétique d'abord, puis l'ordre choisi à la main (glisser) reste ; une nouvelle va au bout.
  Ces vidéos ne s'enlèvent ni ne sortent de leur onglet à la main ; une vidéo prévue mais pas encore
  là (un élément sans objet, ou un objet pas prêt) est en pointillés, avec son titre et sa durée
  prévue (« Non fournie »), et se remplit toute seule. « + » ajoute une vidéo à l'onglet (marquée « + »,
  elle s'enlève). Remplacée dans le conducteur, une vidéo garde sa place ; retirée, elle sort
  (à l'antenne : quand elle a fini). Un conducteur supprimé ou parti vers une autre régie : son
  onglet part avec ses vidéos, même chargées ; seule celle à l'antenne reste, jusqu'à sa fin.
  Les vidéos d'un autre plugin sont importées du MAM telles quelles (l'original, pas le proxy).
  Air dit à la rédaction `READY` / `NOT READY` et `PLAY` / `STOP` pour chaque élément.
- **Charger** un élément demande la préparation de la voie ; le lancer, son antenne.
- **Gang** : les players en gang partent ensemble, à la même image (lecture, pause, stop, suivant,
  précédent) ; les recorders en gang enregistrent et s'arrêtent ensemble.
- **Programmation** d'un recorder : des enregistrements à heure fixe (une fois à une date, ou
  certains jours de la semaine), chacun activable, et un nouveau clip toutes les N minutes (sans
  perte : le suivant démarre avant l'arrêt du précédent).
- **Envoyer vers…** (clic droit sur un recorder, puis un de ses clips) : tous ses fichiers vers un serveur de
  stockage du Core. Les clips d'Air sont aussi des objets MOS (`air:<clip>`) : la rédaction les
  met dans ses conducteurs, le MAM les montre. Ce qui s'en lit dans une page (`proxy` de l'objet)
  est la copie légère (`/api/clips/<id>/proxy.mp4`) ; pas encore prête, elle est commencée et la
  réponse le dit (503, `Retry-After`, son avancement), la page attend avec un loader. La rédaction
  lit aussi, avec la session, ce qu'il faut pour monter le clip comme dans Air (`media`,
  `strip.jpg`, `scrub.pcm`, la copie et la vignette) : ces lectures seules (GET) répondent aux pages
  du même site (CORS, sans requête préalable).
- **IN / OUT** sur la barre de lecture d'un player : deux crochets à glisser (clic droit : effacé),
  hachuré au-delà ; la tête de lecture reste entre les deux. Elle avance à chaque image de l'écran
  (position du player relue à chaque image, recalée en douceur) et se glisse au pointeur ; de même
  dans la fenêtre d'un élément.
- Vignettes des clips ; compteurs à l'image près (temps écoulé, restant, enregistrement), le
  restant en rouge dans les 10 dernières secondes.
- **Droits par voie** : *Voie A* … *Voie H* (qui pilote quelle voie), en plus du droit de chaque geste
  (voir *Droits*).
- La place qui reste sur le disque des clips, en temps d'enregistrement, en haut.

## Clavier

`1`…`8` (ou un clic) choisit la voie. Player : `Espace` lecture / pause, `←` `↑` précédent,
`→` `↓` suivant, `J` −1 s, `K` pause, `L` lecture, `,` `.` une image, `I` `O` points d'entrée et de
sortie, `Suppr` enlève l'élément choisi. Recorder : `R` enregistrer, `Maj+R` arrêter. Toutes : `S`
écoute seule. Montage (comme LiveCut) : `K` ou `Espace` lecture / pause, `J` `L` (ou `↓` `↑`)
−10 s / +10 s, `←` `→` une image (`Maj` : 1 s), `F` `R` plus vite en avant / en arrière (×1,5,
×2, ×4), `M` écoute, `Début` `Fin` aller au IN / OUT, `I` `O` image, `Maj+I` `Maj+O` son,
`⌫` efface les points.

## Droits

Un droit par geste (`strata-app.toml`, donnés aux groupes dans *Réglages › Air › Accès*) ; le serveur
refuse sans lui (403), la page le cache ou le grise. Un administrateur les a tous.

| Droit | Ce qu'il permet |
|---|---|
| `air.play` | lecture (aussi d'un élément de la liste, chargé au passage), pause, stop, suivant, précédent, recherche |
| `air.cue` | charger, décharger |
| `air.playlist` | playlists et onglets, montage d'un élément, points IN / OUT |
| `air.gang` | lier des voies |
| `air.record`, `air.record.stop` | lancer, arrêter un enregistrement |
| `air.record.plan` | nom de la prise, découpe, programmation |
| `air.dest`, `air.profile` | serveurs d'un recorder ; profils (un serveur ajouté reçoit ce que la voie enregistre déjà) |
| `air.clips.import`, `.rename`, `.download`, `.send`, `.delete` | les clips |
| `air.setup` | type et source d'une voie |
| `air.ch.a` … `air.ch.h` | ses voies, en plus du droit du geste |

Prendre la main demande un droit d'antenne de la voie, quel qu'il soit. La clé du contrôle externe n'a
pas de droits : elle fait ce qu'elle faisait.

## Postes de travail

Chaque voie d'un poste porte deux droits (Core › Exploitation › Postes) : un player parmi les canaux
de sorties, un recorder parmi les entrées.

- **Antenne** (`X-Strata-Station-Outputs`, `-Inputs`) : lecture, pause, stop, suivant, précédent,
  recherche, IN / OUT en lecture, REC, arrêt ; « Lecture » sur un clip de la liste aussi, même s'il
  est chargé au passage.
- **Préparation** (`X-Strata-Station-Prep-Outputs`, `-Prep-Inputs`) : playlists, montage, réglages,
  gang, programmation d'une voie, charger et décharger (une voie à l'image : l'antenne en plus). Les
  clips ne sont à aucune voie : les importer, renommer, envoyer ou supprimer demande la préparation
  d'une voie au moins.

Sans l'un, le serveur refuse (403) ; sans l'un ni l'autre, la voie n'est pas montrée.

**Une seule main** : la première commande d'antenne d'un poste prend la voie ; un autre poste est
refusé (409, avec le nom de celui qui la tient) jusqu'à ce qu'il « prenne la main »
(`POST /api/channels/<voie>/hand`), sans rien changer à l'antenne. Sur un ordinateur non déclaré,
chaque personne compte pour un poste. Un gang n'entraîne pas les voies tenues par un autre. La main
est en mémoire : libre au redémarrage. `/api/state` dit pour chaque voie `air`, `prep` et `hand`.

Le MOS, les programmations et le contrôle externe ne passent pas par un poste : ils n'y sont pas
soumis et ne prennent pas la main.

## Contrôle externe (Companion, Stream Deck, automates)

Une API HTTP simple sous `/control/` (servie par le Core sans session), gardée par la clé de
*Réglages › Air › Contrôle* (vide : une nouvelle clé). La clé passe en
`Authorization: Bearer <clé>` ou en `?key=<clé>`.

```
GET       https://air.<serveur>/control/state                  l'état des voies (JSON)
GET|POST  https://air.<serveur>/control/<voie>/<commande>
```

Sans DNS : `http://<adresse du serveur>:18105/control/…`.

Commandes : `play`, `pause`, `stop`, `next`, `prev`, `load?index=2` (ou `cue`, à partir de 0),
`seek?ms=12000`, `in`, `out`, `clearIn`, `clearOut`, `unload` ; recorder : `rec`, `recStop`.
Une voie en gang entraîne les autres pour `play`, `pause`, `stop`, `next`, `prev`, et les
recorders en gang pour `rec`, `recStop`.

Exemple (Companion, action « HTTP GET ») :
`http://10.0.0.5:18105/control/A/play?key=0123…`

`state` répond, pour chaque voie : `id`, `kind`, `state` (`idle`, `cued`, `playing`, `paused`,
`held`, `stopped`), `item` (index), `clip` (nom), `posMs`, `leftMs`, `items`, `rec`
(`active`, `elapsedMs`…), `gang`, `format` (ce que sort un player : « 1080i50 »), `fluid` (ses
compteurs de fluidité).

Le type d'une voie ne change que quand elle ne lit ni n'enregistre rien.

## Réglages (dans le Core)

- *Réglages › Air › Canaux* : le nombre de voies (1 à 8 ; on ne retire pas une voie qui lit ou
  enregistre) ; puis l'image de chaque voie, son type, et :
  - un player : **ses sorties** (SDI, NDI, ST 2110…, le même flux vers chacune ; une sortie ne va
    qu'à un player), en lecture ;
  - un recorder : **sa source** (logo, nom, pastille), en lecture ; et ce qui lui est **permis** :
    ses profils et codecs, ses serveurs de stockage (deux listes à cocher, au moins un de chaque).

  Les sources et les sorties se choisissent **seulement dans le Core** (*Flux › Gestion des flux*) :
  à côté de chacune, un lien `…` mène à sa ligne (`<Core>/reglages/flux/gestion/sorties/plugins#in:air/<voie>`
  pour un recorder, `…/sorties/<2110|sdi|ndi|ip>#<sortie>` pour une sortie). La fenêtre d'une voie
  montre de même la source d'un recorder. Le Core lit et change la source de chaque recorder
  (`/strata/inputs`, refusé pendant l'enregistrement) et donne leurs sorties aux players
  (`/strata/outputs` : un canal par player, `Player A`…) ; *Réglages › Air › Flux* les montre.
  Rien ne change pendant la lecture ou l'enregistrement. Air y déclare les profils de ses recorders (champ `profile`) : *Production ›
  Profils* les dit « Utilisé par » Air.
- *Réglages › Air › Accès* : les sources qu'Air peut utiliser ; les droits (un par geste, et
  chaque voie ; voir *Droits*).
- *Réglages › Air › Contrôle* : la clé du contrôle externe.
- *Réglages › Air › Fichiers* : le disque des clips et sa limite ; les serveurs de fichiers où les
  players lisent, et ceux où les recorders et les envois écrivent (deux listes).
- *Exploitation › Postes* : les players et les recorders de chaque poste, par leurs flux.

## Ce que fait le Core

- Il envoie vers les sorties d'un player (`channel` dans `/api/apps/air/destinations`) les flux
  MXL qu'il écrit (`air/<voie>`, et son son `air/<voie>/audio`) ; une sortie prise par Air lui est
  réservée.
- Il sert le relais de chaque source (MPEG-TS) que les recorders copient.
- Il donne le dossier des clips (`STRATA_STORAGE_CLIPS`).
- Il dit quand le disque des clips est plein (`POST /strata/storage/full`, redit chaque minute ;
  `storage.clips.full` de `runtime` au démarrage) : les enregistrements en cours s'arrêtent comme
  par un opérateur, REC et les imports sont refusés (« disque plein », HTTP 507) jusqu'à ce qu'il
  dise le contraire ; rien n'est effacé, rien ne repart de lui-même.
- Il sert l'aperçu de chaque source (`proxy`) que montrent les recorders.
- Son MOS donne les objets des plugins (`mosReqAll` sur le port bas, en local) : le MAM d'Air. Le
  fichier est lu chez le plugin qui le donne, sur son port local, au nom de la personne.

## L'appli dans le Core

- Identifiant `air`, port 8105, release `air-<version>-linux-x86_64.tar.gz`. Core 0.5.153 au
  moins (les flux MXL gardent 500 ms).
- ffmpeg et ffprobe du système (ou `STRATA_FFMPEG`, `STRATA_FFPROBE`).
- Voies MOS (`/strata/mos/channels`, type `playout`) : les voies utilisées, avec leur type ; la fin d'un élément vient
  de ses métadonnées `urn:strata:air` (`<end>CUE</end>`, CUE par défaut) ; objets MOS
  (`/strata/mos/objects`) : les clips d'Air.

## Développer

```
cd web && npm install && npm run build && cd ..
STRATA_AIR_DEV=1 STRATA_APP_DATA=./data cargo run
```

Puis http://127.0.0.1:8105 (ou `npm run dev` dans `web/`, avec `AIR=http://127.0.0.1:8105`).

La fluidité des players s'essaie avec le vrai ffmpeg, à vitesse réelle (des clips de synthèse
dont chaque image porte son numéro : lecture, boucle, enchaînements, entrelacé, 29,97, 24 i/s,
décodeur retenu 400 ms, fichier qui s'enregistre, image fixe), sans MXL :

```
cargo test --release -- --ignored --test-threads=1 fluid
```

## Publier

Actions › Release › Run workflow avec la version (ex. `0.1.0`), ou une étiquette `v0.1.0`.
