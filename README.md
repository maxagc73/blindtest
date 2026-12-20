# Blind test entre amis

Un blind test multijoueur qui se joue dans le navigateur, sur téléphone, tablette ou ordinateur.

- L'hôte crée une **room** et les autres la rejoignent avec un **code à 4 caractères**, un QR code ou un lien.
- Tout le monde peut ajouter une **playlist** (Deezer, et aussi YouTube ou Spotify en option).
- Deux façons de jouer :
  - **Même pièce** : seul l'appareil de l'hôte joue la musique (branche-le sur une enceinte) et les téléphones servent de manettes.
  - **En ligne** : chaque appareil joue l'extrait, et le départ est synchronisé sur l'horloge du serveur.
- On répond avec **4 ou 6 choix** (un seul essai) ou **en tapant** (essais illimités, les fautes de frappe sont tolérées).
- Le 1er qui trouve gagne **1000 pts**, chaque place suivante **100 de moins** (400 minimum). Une réponse en moins de 2 s rapporte un **bonus éclair de +200**.
- À la révélation, le **clip YouTube** démarre près du refrain (si une clé YouTube est configurée), avec des réactions emoji.
- Il y a un classement par partie, un **classement global de la room** sur plusieurs parties, des équipes en option et un récap des morceaux.

## Tester sur ton ordinateur

Il faut [Node.js](https://nodejs.org) version 18 ou plus récente.

```bash
npm install
npm start          # vraie version, avec Deezer
# ou
npm run dev        # mode démo : playlist d'exemple et petit synthé, sans Internet
```

Ouvre ensuite http://localhost:3000.

Pour jouer avec des téléphones branchés sur le même wifi, remplace `localhost` par l'adresse IP de ton ordinateur (par exemple http://192.168.1.20:3000).

```bash
npm test           # vérifie les règles : réponses, propositions, points
```

## Le mettre en ligne gratuitement (Render)

Cette méthode sert pour jouer à distance avec tes amis.

1. Crée un compte sur [GitHub](https://github.com) et mets-y ce dossier (bouton « Add file → Upload files » dans un nouveau dépôt).
2. Crée un compte sur [Render](https://render.com), puis clique sur **New → Web Service** et choisis ton dépôt GitHub.
3. Remplis les réglages :
   - **Region** : Frankfurt (EU). C'est important : Deezer ne propose pas les mêmes extraits selon le pays du serveur.
   - **Build command** : `npm install`
   - **Start command** : `npm start`
   - **Instance type** : Free
4. Clique sur **Deploy**. Au bout de quelques minutes, tu obtiens une adresse du type `https://ton-blindtest.onrender.com`.

Le fichier `render.yaml` contient déjà ces réglages, si tu préfères utiliser **New → Blueprint**.

Avec l'offre gratuite, le serveur se met en veille après une période sans visite. La première ouverture peut alors prendre environ une minute : ouvre le site un peu avant de jouer.

## Options (variables d'environnement)

Sur Render, elles se règlent dans **Environment → Add Environment Variable**.

| Variable | À quoi ça sert |
|---|---|
| `YOUTUBE_API_KEY` | Affiche le **clip au refrain** à la révélation et permet d'importer des **playlists YouTube**. Sans elle, le jeu affiche la pochette et rejoue l'extrait. |
| `SPOTIFY_CLIENT_ID` et `SPOTIFY_CLIENT_SECRET` | Permettent d'importer des **playlists Spotify**. Chaque titre est retrouvé sur Deezer pour l'extrait. Fonction expérimentale. |
| `DEMO_MUSIC=1` | Mode démo hors-ligne. |

**Obtenir une clé YouTube** (gratuit) : va sur [console.cloud.google.com](https://console.cloud.google.com), crée un projet, active **YouTube Data API v3**, puis ouvre *Identifiants → Créer des identifiants → Clé API*. Le quota gratuit permet environ 100 recherches de clip par jour, soit une dizaine de parties de 10 morceaux. Les clips déjà trouvés sont gardés en mémoire.

**Obtenir des identifiants Spotify** : va sur [developer.spotify.com/dashboard](https://developer.spotify.com/dashboard) et clique sur *Create app*. Tu trouveras le Client ID et le Client Secret dans les réglages de l'application.

## Bon à savoir

- **Les extraits Deezer durent 30 s.** Leur lien expire après quelques minutes, donc le serveur en redemande un frais avant chaque manche.
- **Tous les titres n'ont pas d'extrait.** Selon les droits et le pays, certains morceaux ne sont pas écoutables : ils sont ignorés à l'import, et remplacés automatiquement si l'un d'eux tombe en cours de partie.
- **Le refrain est estimé**, à environ 35 % de la durée du clip. Ça tombe juste la plupart du temps, mais pas toujours.
- **Sur iPhone**, le navigateur exige un premier toucher pour autoriser le son. Si la musique ne part pas, un bouton « Activer le son » apparaît.
- **Les rooms sont gardées en mémoire.** Si le serveur redémarre, elles sont perdues, ce qui suffit largement pour une soirée. Une room inactive est supprimée au bout de 3 h.
- **Si quelqu'un recharge la page**, il retrouve sa place dans la room. Si l'hôte part, un autre joueur devient hôte au bout de 30 s.

## Organisation du code

```
server/index.js    serveur web + temps réel (rooms, manches, scores)
server/game.js     règles : comparaison des réponses, propositions, points
server/music.js    import Deezer / YouTube / Spotify, extraits, clips
public/            le site (index.html, app.js, style.css)
data/sample-playlist.json   échantillon de ta playlist Deezer (mode démo et tests)
test/game.test.js  tests des règles
```
