# Webcam → OBS

Utilise la caméra d'un téléphone (ou de n'importe quel appareil avec Chrome) comme source vidéo dans OBS,
en Wi-Fi local, sans application à installer sur le téléphone.

- **Fluide** : l'encodeur garde la cadence d'images et baisse plutôt la netteté si le Wi-Fi faiblit.
  Pendant une coupure, OBS garde la dernière image (jamais d'écran noir).
- **Faible latence** : vidéo en WebRTC directement du téléphone vers OBS, tampon de lecture réglé au minimum.
- **Reconnexion automatique** : serveur redémarré, Wi-Fi coupé, téléphone mis en veille, page rechargée, OBS relancé…
  tout reprend tout seul, en général en 1 à 2 secondes.
- **Qualité réglable** depuis le téléphone : caméra avant/arrière, résolution, images/s, débit, codec, micro, lampe.
- Plusieurs téléphones possibles, chacun avec son nom de caméra.

## Installation (Windows, une seule fois)

1. Installez **Node.js LTS** : https://nodejs.org (bouton « LTS », installation par défaut).
2. Décompressez ce dossier où vous voulez (ex. `Documents\webcam-obs`).
3. Double-cliquez sur **`autoriser-pare-feu.bat`** et acceptez la demande administrateur.
   Cela autorise le téléphone à joindre le PC (ports 8080 et 8443).

## Utilisation

1. Double-cliquez sur **`start.bat`**. Une fenêtre noire s'ouvre (le serveur) ainsi que le **tableau de bord** dans votre navigateur.
   Laissez la fenêtre noire ouverte.
2. Sur le téléphone, connecté au **même Wi-Fi**, scannez le QR code du tableau de bord (ou tapez l'adresse `https://…:8443/send`).
   - La première fois, Chrome affiche « Votre connexion n'est pas privée » : c'est normal, le certificat est créé par votre PC.
     Touchez **Paramètres avancés** → **Continuer vers le site**, puis **Autoriser** la caméra.
3. Dans OBS : **Sources → + → Navigateur**, URL `http://localhost:8080/view?cam=telephone`,
   largeur/hauteur = résolution choisie (ex. 1280 × 720 ou 1920 × 1080).
   - Ne cochez pas « Arrêter la source quand elle n'est pas visible ».
   - Pour le son du téléphone : activez « Micro » sur le téléphone, ajoutez `&audio=1` à l'URL et cochez « Contrôler l'audio via OBS ».

Sur le téléphone, gardez la page ouverte au premier plan : l'écran reste allumé automatiquement.
Si vous changez d'appli ou verrouillez l'écran, Android coupe la caméra ; elle reprend dès que vous revenez sur la page.

### Options de l'URL OBS

| Option | Effet |
|---|---|
| `cam=nom` | Caméra à afficher (même nom que sur le téléphone) |
| `fit=cover` | Remplit tout le cadre (rogne les bords) |
| `mirror=1` | Effet miroir |
| `audio=1` | Joue le son du téléphone |
| `status=1` | Affiche l'état de la connexion et les statistiques (pour régler, à retirer ensuite) |
| `placeholder=1` | Affiche « En attente de la caméra » tant qu'aucune image n'est arrivée |

### Plusieurs téléphones

Donnez un nom différent à chaque caméra sur le téléphone (ex. `face`, `cote`) et créez une source navigateur par nom :
`http://localhost:8080/view?cam=face`, `http://localhost:8080/view?cam=cote`.

## Conseils pour un flux sans coupure

- Wi-Fi **5 GHz** plutôt que 2,4 GHz, et le PC **en Ethernet** si possible.
- Si l'image saccade : baissez le **débit max** (3 Mb/s) ou la résolution (720p). Le réglage « Garder la fluidité » est celui par défaut.
- La ligne de statistiques sur le téléphone indique « limité par : Wi-Fi » ou « processeur » quand la qualité est réduite.
- **H.264** est le codec par défaut (encodage matériel sur la plupart des téléphones, moins de chauffe).
  Si l'image ne s'affiche pas dans OBS, essayez **VP8**.
- Branchez le téléphone sur un chargeur pour les longues sessions.

## Dépannage

| Problème | Solution |
|---|---|
| Le téléphone n'ouvre pas la page | Même Wi-Fi ? Lancez `autoriser-pare-feu.bat`. Essayez l'autre adresse listée dans le tableau de bord. Certains Wi-Fi « invité » isolent les appareils entre eux. |
| « La caméra exige HTTPS » | Utilisez l'adresse en `https://…:8443`, pas `http://`. |
| Caméra refusée | Cadenas à gauche de l'adresse → Autorisations → Caméra → Autoriser, puis rechargez. |
| OBS reste vide | Vérifiez que le nom `cam=` est identique sur le téléphone et dans OBS. Ajoutez `&status=1` pour voir l'état. |
| « Le port 8080 est déjà utilisé » | Le serveur tourne déjà, ou changez les ports dans `config.json` (et relancez `autoriser-pare-feu.bat` après l'avoir modifié). |
| Nouvel avertissement de certificat | Normal si l'adresse IP du PC a changé : le serveur recrée le certificat. |

## Fonctionnement

- `server.js` : serveur Node.js. HTTPS (8443) pour la page caméra, HTTP (8080) pour OBS et le tableau de bord,
  WebSocket `/ws` pour la signalisation WebRTC. Le certificat auto-signé est créé dans `certs/` et réutilisé.
- `public/send.*` : page caméra. Une connexion WebRTC par affichage OBS, reconnexion ICE automatique,
  reprise de la caméra après mise en veille, verrou d'écran allumé.
- `public/view.*` : page OBS. Double tampon vidéo (pas de noir pendant les reconnexions), surveillance des images
  reçues et demande de reconnexion si le flux se fige.
- `test/e2e.js` : test automatique (Chrome) des scénarios de coupure : `npm install` puis `node test/e2e.js`.
