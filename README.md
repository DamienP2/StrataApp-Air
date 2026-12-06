# Strata Air

Les players et les recorders de production d'un serveur Strata : six voies, A à F, chacune
**player** ou **recorder**, en colonnes ou en rangées au choix de chacun.

- **Player** : une playlist de clips lue vers une sortie du Core (SDI, ST 2110, NDI, flux réseau),
  choisie parmi celles données à Air et rangées par régie. Pour chaque élément : point d'entrée et
  de sortie, et ce qui se passe à sa fin (NEXT enchaîne, LOOP reprend, CUE prépare le suivant en
  pause, STOP passe au noir le suivant prêt, HOLD reste sur la dernière image).
- **Recorder** : une source du Core enregistrée, avec un nom de clip et des marques, dans un ou
  plusieurs codecs à la fois : copie (le relais tel quel, `.ts`), H.264 50 Mb/s (`.ts`),
  ProRes 422 (`.mov` en fragments), DNxHR HQ (`.mxf`), XDCAM HD422 (`.mxf`). Le premier est le
  clip lu par les players. **Un clip se lit dans un player pendant qu'il s'enregistre** (suivi en
  direct pour un `.ts`, jusqu'où il est écrit pour les autres).
- **Le direct** de chaque voie (image à 25 i/s, vumètre) ; une voie en grand ; une voie écoutée
  seule dans le navigateur (WebSocket `/api/live`).
- **Playlist** : clic droit sur un élément pour le modifier (nom, IN, OUT, fin), le remplacer ou le
  supprimer ; « + » ajoute un clip d'Air, une vidéo du **MAM** (les vidéos que les plugins donnent
  au MOS du Core, LiveCut…), ou un fichier importé.
- La place qui reste sur le disque des clips, en temps d'enregistrement, en haut.

Le type d'une voie ne change que quand elle ne lit ni n'enregistre rien.

## Réglages (dans le Core)

- *Réglages › Air* : le format des players (1080i50 par défaut) et leurs canaux de son.
- *Réglages › Air › Accès* : les sorties et les sources qu'Air peut utiliser ; les droits
  (piloter les players, enregistrer, changer le type, la sortie et la source, gérer les clips).
- *Réglages › Air › Stockage* : le disque des clips et sa limite.
- *Production › Régies* : les sorties d'Air de chaque régie (le choix de la sortie d'un player les
  range ainsi).

## Ce que fait le Core

- Il envoie vers la sortie choisie les flux MXL que chaque player écrit (`air/<voie>`, et son son
  `air/<voie>/audio`) ; une sortie prise par Air lui est réservée.
- Il sert le relais de chaque source (MPEG-TS) que les recorders copient.
- Il donne le dossier des clips (`STRATA_STORAGE_CLIPS`).
- Il sert l'aperçu de chaque source (`proxy`) que montrent les recorders.
- Son MOS donne les objets des plugins (`mosReqAll` sur le port bas, en local) : le MAM d'Air. Le
  fichier est lu chez le plugin qui le donne, sur son port local, au nom de la personne.

## L'appli dans le Core

- Identifiant `air`, port 8105, release `air-<version>-linux-x86_64.tar.gz`.
- ffmpeg et ffprobe du système (ou `STRATA_FFMPEG`, `STRATA_FFPROBE`).
- Voies MOS (`/strata/mos/channels`, type `playout`) : A à F.

## Développer

```
cd web && npm install && npm run build && cd ..
STRATA_AIR_DEV=1 STRATA_APP_DATA=./data cargo run
```

Puis http://127.0.0.1:8105 (ou `npm run dev` dans `web/`, avec `AIR=http://127.0.0.1:8105`).

## Publier

Actions › Release › Run workflow avec la version (ex. `0.1.0`), ou une étiquette `v0.1.0`.
