# Attributions des composants et modèles embarqués

Les installateurs contiennent les composants natifs de CPAL, Whisper.cpp, sherpa-onnx et les poids listés ci-dessous. Les textes de licence correspondants sont livrés dans `licenses/` ; le modèle de segmentation sherpa contient aussi sa licence dans son archive officielle.

| Composant / poids | Source | Licence |
|---|---|---|
| whisper.cpp et poids Whisper multilingues | [ggerganov/whisper.cpp](https://github.com/ggerganov/whisper.cpp), [OpenAI Whisper](https://github.com/openai/whisper) | MIT |
| sherpa-onnx | [k2-fsa/sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) | Apache-2.0 |
| Modèle de segmentation pyannote 3.0 converti ONNX | [release officielle sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx/releases/tag/speaker-segmentation-models) | MIT, licence fournie avec le modèle |
| Modèle d’empreintes vocales ERes2Net | [ModelScope 3D-Speaker](https://github.com/modelscope/3D-Speaker) | Apache-2.0 |
| CPAL | [RustAudio/cpal](https://github.com/RustAudio/cpal) | Apache-2.0 / MIT |
| docx-rs | [bokuweb/docx-rs](https://github.com/bokuweb/docx-rs) | MIT |

Les poids de modèles et leurs manifestes sont préparés lors de la build Windows et ne sont pas stockés dans Git. Chaque release doit conserver les attributions et vérifier les conditions de redistribution des fichiers effectivement téléchargés.
