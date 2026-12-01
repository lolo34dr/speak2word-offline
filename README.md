<p align="center">
  <img src="src-tauri/icons/icon.png" alt="Speak2Word" width="112">
</p>

<h1 align="center">Speak2Word</h1>

<p align="center">
  Enregistrez une conversation, suivez sa transcription en direct,<br>
  puis retrouvez-la dans un document Word. Vos fichiers restent sur votre PC.
</p>

<p align="center">
  <a href="#demarrage-rapide">Démarrage rapide</a>
  &nbsp;·&nbsp;
  <a href="#fonctionnalites">Fonctionnalités</a>
  &nbsp;·&nbsp;
  <a href="#developpement">Développement</a>
  &nbsp;·&nbsp;
  <a href="https://github.com/lolo34dr/speak2word-offline/issues">Signaler un problème</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Audio-trait%C3%A9%20localement-176c52?style=flat-square" alt="Audio traité localement">
  <img src="https://img.shields.io/badge/Plateforme-Windows%20x64-0078d4?style=flat-square" alt="Windows 64 bits">
  <img src="https://img.shields.io/badge/Python-non%20requis-e5b35c?style=flat-square" alt="Python non requis">
</p>

---

## Pourquoi Speak2Word

Je voulais pouvoir enregistrer un cours, une réunion ou un entretien sans envoyer l’audio à un service en ligne. Speak2Word affiche le texte pendant la captation, puis enregistre l’audio et la transcription sur l’ordinateur.

<a id="demarrage-rapide"></a>

## Démarrage rapide

1. Installez Speak2Word sur un PC Windows 64 bits, puis ouvrez l’application. Les modèles et les composants nécessaires sont inclus : aucune installation de Python ou de FFmpeg n’est requise.
2. Cliquez sur **Démarrer** et parlez normalement. La transcription française apparaît par blocs pendant l’enregistrement.
3. Cliquez sur **Terminer**. Speak2Word finalise le texte et la distinction des voix, puis crée le fichier audio et un document Word.
4. Relisez le texte, corrigez les noms des locuteurs si besoin, puis cliquez sur **Exporter Word** pour enregistrer le document corrigé.

Chaque session est rangée dans `Documents/Speak2Word/Sessions`, avec un fichier `enregistrement.wav` et un fichier `transcription.docx`.

<a id="fonctionnalites"></a>

## Fonctionnalités

- **Transcription en direct** : les phrases s’affichent pendant que le micro continue d’enregistrer.
- **Distinction des locuteurs** : les voix sont estimées après la captation ; les étiquettes peuvent ensuite être corrigées.
- **Export Word** : un `.docx` est créé automatiquement à la fin de la session et peut être réexporté après correction. Word n’est pas nécessaire pour générer le document.
- **Traitement local** : la transcription, la diarisation et la création du document s’effectuent sur le PC. L’audio et le texte ne sont pas envoyés sur Internet.
- **Installation autonome** : pas de Python, de GPU dédié ou d’installation séparée de FFmpeg.

## À savoir

- Speak2Word cible Windows 64 bits.
- L’application utilise le processeur. Sur un PC peu puissant, la transcription peut prendre du retard ; l’enregistrement continue et les passages en attente sont traités ensuite. La distinction des voix peut aussi demander du temps après l’arrêt.
- Le modèle de diarisation est un composant tiers : consultez sa licence avant de redistribuer l’application.

<a id="developpement"></a>

## Développement

Speak2Word utilise Rust et Tauri 2 pour l’application de bureau, React et TypeScript pour l’interface, CPAL pour le microphone, whisper.cpp pour la transcription, sherpa-onnx pour la diarisation et `docx-rs` pour les documents Word.

Il faut Node.js 24 et Rust stable. Sous Linux, Tauri nécessite également ses dépendances système, dont WebKitGTK. Ces prérequis sont destinés au développement ; ils ne sont pas à installer par les utilisateurs de l’application.

```sh
npm ci
npm run prepare:model
npm run tauri dev
```

`prepare:model` récupère les modèles pour la préparation du projet. Les modèles sont ensuite inclus dans l’application installée : Speak2Word n’a pas besoin de les télécharger pour transcrire.
