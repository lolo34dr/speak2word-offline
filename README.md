# speak2word-offline

Speak to word, hors ligne.

# Speak2Word

Application de bureau Windows pour enregistrer le microphone, afficher une transcription locale au fil de l’enregistrement, distinguer les locuteurs et produire un document Word `.docx`.

## Principes

- Aucun service cloud pour l’audio ou le texte. Les mises à jour sont vérifiées à l’ouverture ou à la demande ; l’installation d’une mise à jour est confirmée par l’utilisateur.
- Aucun Python ni installation séparée de FFmpeg. Les moteurs natifs et les modèles sont inclus dans le paquet Windows.
- La capture écrit un WAV 16 kHz mono dans `Documents/Speak2Word/Sessions`. Le texte apparaît par blocs pendant la capture ; la diarisation est recalculée après l’arrêt et peut corriger les étiquettes provisoires.
- Un `.docx` est créé automatiquement à l’arrêt. L’export fonctionne sans Word installé.
- Le programme vise d’abord Windows 64 bits sans GPU dédié. Les modèles et le moteur utilisent le processeur ; les PC lents peuvent afficher un retard et la diarisation finale peut prendre du temps.

## Stack

- Rust + Tauri 2 pour le programme et le packaging.
- React + TypeScript pour l’interface.
- CPAL pour l’entrée microphone, `whisper-rs`/whisper.cpp pour la transcription en français et sherpa-onnx pour la diarisation locale.
- `docx-rs` pour produire les documents Word.

## Développement

Pré-requis développeur : Rust stable, Node.js 24, outils natifs requis par Tauri 2 et les dépendances système WebKitGTK sous Linux. Ces outils ne sont pas requis par l’utilisateur du paquet Windows.

```sh
npm ci
npm run prepare:model
npm run tauri dev
```

`prepare:model` récupère les poids depuis les dépôts officiels des moteurs pendant la préparation de la build, calcule leur SHA-256 et écrit `src-tauri/models/model-manifest.json`. Les fichiers de modèles volumineux ne sont pas versionnés dans Git ; le workflow de release les embarque dans l’installateur. L’application installée ne les télécharge pas.

Pour produire un installateur Windows depuis Windows :

```sh
npm ci
npm run prepare:model
npm run tauri build -- --bundles nsis
```

## Releases et mises à jour

La publication est déclenchée par un tag `v*` et créée dans GitHub Releases. Le workflow construit l’installateur NSIS par utilisateur, inclut les modèles, le runtime WebView2 hors ligne et le runtime C++ nécessaire. Il signe le paquet de mise à jour Tauri avec le secret de dépôt `TAURI_SIGNING_PRIVATE_KEY` ; ce secret ne doit jamais être commité. La vérification des mises à jour s’effectue au démarrage ou depuis le bouton de l’application.

## État

La version `v0.1.0` est publiée dans les [GitHub Releases](https://github.com/lolo34dr/speak2word-offline/releases/tag/v0.1.0). Le workflow Windows x64 a généré l’installateur NSIS et les artefacts signés de l’updater (`latest.json` et `.sig`). Le test d’une mise à jour depuis une version déjà installée reste à effectuer.

L’application publiée cible Windows 64 bits. Elle a été construite sans GPU dédié, mais ses performances sur les PC scolaires les moins puissants restent à valider sur du matériel réel. La vérification des licences applicables aux poids du modèle de diarisation reste également à effectuer avant les prochaines redistributions.
