import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const modelDir = path.join(root, "src-tauri", "models");
const manifest = [];

async function download(url, filename, minimumBytes, expectedSha256 = null) {
  const destination = path.join(modelDir, filename);
  const temp = `${destination}.download`;
  console.log(`Téléchargement de ${filename} depuis ${new URL(url).host}…`);
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok || !response.body) throw new Error(`Échec HTTP ${response.status} pour ${filename}.`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(temp));
  const details = await stat(temp);
  if (details.size < minimumBytes) throw new Error(`Fichier reçu invalide pour ${filename} (${details.size} octets).`);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(temp)) hash.update(chunk);
  const sha256 = hash.digest("hex");
  if (expectedSha256 && sha256 !== expectedSha256) {
    await rm(temp, { force: true });
    throw new Error(`Le SHA-256 de ${filename} ne correspond pas à la version attendue.`);
  }
  await rename(temp, destination);
  manifest.push({ name: filename, source: url, bytes: details.size, sha256 });
  return destination;
}

function extractTarBz2(archive, directory) {
  return new Promise((resolve, reject) => {
    const child = spawn("tar", ["-xjf", archive, "-C", directory], { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`tar a terminé avec le code ${code}`)));
  });
}

await mkdir(modelDir, { recursive: true });
await download(
  "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base-q5_1.bin",
  "ggml-base-q5_1.bin",
  20_000_000,
);
const segmentationArchive = await download(
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2",
  "speaker-segmentation.tar.bz2",
  1_000_000,
  "24615ee884c897d9d2ba09bb4d30da6bb1b15e685065962db5b02e76e4996488",
);
await extractTarBz2(segmentationArchive, modelDir);
await rm(segmentationArchive);
manifest.pop();
const segmentationDir = path.join(modelDir, "sherpa-onnx-pyannote-segmentation-3-0");
const segmentationModel = path.join(segmentationDir, "model.int8.onnx");
const segmentationInfo = await stat(segmentationModel);
if (segmentationInfo.size < 1_000_000) throw new Error("Le modèle de segmentation sherpa-onnx est absent ou invalide.");
const segmentationHash = createHash("sha256");
for await (const chunk of createReadStream(segmentationModel)) segmentationHash.update(chunk);
manifest.push({
  name: "sherpa-onnx-pyannote-segmentation-3-0/model.int8.onnx",
  source: "https://github.com/k2-fsa/sherpa-onnx/releases/tag/speaker-segmentation-models",
  bytes: segmentationInfo.size,
  sha256: segmentationHash.digest("hex"),
});
for (const name of await readdir(segmentationDir)) {
  if (!["model.int8.onnx", "LICENSE", "README.md"].includes(name)) {
    await rm(path.join(segmentationDir, name), { recursive: true, force: true });
  }
}
await download(
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx",
  "3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx",
  1_000_000,
  "f1ee61be04000b50392a63442e5dd9feaea7e81dddd494d3647cf1c3d88a1498",
);
await writeFile(path.join(modelDir, "model-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Modèles prêts (${(manifest.reduce((sum, item) => sum + item.bytes, 0) / 1_000_000).toFixed(0)} Mo au total).`);
