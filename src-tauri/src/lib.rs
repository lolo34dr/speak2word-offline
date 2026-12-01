use std::{
    io::{BufWriter, Write},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};

use chrono::Local;
use cpal::{
    SampleFormat, Stream, StreamConfig,
    traits::{DeviceTrait, HostTrait, StreamTrait},
};
use docx_rs::{Docx, Paragraph, Run};
use hound::{WavSpec, WavWriter};
use serde::{Deserialize, Serialize};
use sherpa_onnx::{
    FastClusteringConfig, OfflineSpeakerDiarization, OfflineSpeakerDiarizationConfig,
    OfflineSpeakerSegmentationModelConfig, OfflineSpeakerSegmentationPyannoteModelConfig,
    SpeakerEmbeddingExtractorConfig,
};
use tauri::{AppHandle, Emitter, Manager, State};
use whisper_rs::{
    FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters, WhisperState,
};

const SAMPLE_RATE: u32 = 16_000;
const LIVE_CHUNK_SECONDS: usize = 6;
const LIVE_CHUNK_SAMPLES: usize = SAMPLE_RATE as usize * LIVE_CHUNK_SECONDS;

#[derive(Clone, Debug, Serialize, Deserialize)]
struct TranscriptSegment {
    id: String,
    start: f64,
    end: f64,
    text: String,
    speaker: String,
}

#[derive(Clone, Serialize)]
struct SessionResult {
    audio_path: String,
    docx_path: String,
}

#[derive(Clone, Serialize)]
struct MicrophoneInfo {
    id: String,
    name: String,
    is_default: bool,
}

#[derive(Clone, Serialize)]
struct MicrophoneMeter {
    rms: f32,
    peak: f32,
    waveform: Vec<f32>,
}

enum AudioMessage {
    Samples(Vec<f32>),
    Stop,
}

enum TranscriptMessage {
    Chunk { offset: usize, length: usize },
    Stop,
}

struct ActiveSession {
    capture_stop: mpsc::Sender<()>,
    capture_worker: thread::JoinHandle<Result<(), String>>,
    sender: mpsc::Sender<AudioMessage>,
    worker: thread::JoinHandle<Result<SessionResult, String>>,
    result: SessionResult,
}

#[derive(Default)]
struct AppState {
    active: Mutex<Option<ActiveSession>>,
    finalizing: Arc<AtomicBool>,
    whisper: Mutex<Option<Arc<WhisperContext>>>,
}

fn whisper_model_path(app: &AppHandle) -> Result<PathBuf, String> {
    let relative = Path::new("models").join("ggml-base-q5_1.bin");
    if let Ok(resource_dir) = app.path().resource_dir() {
        let bundled = resource_dir.join(&relative);
        if bundled.is_file() {
            return Ok(bundled);
        }
    }
    let project_model = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(&relative);
    if project_model.is_file() {
        return Ok(project_model);
    }
    Err("Le modèle français hors ligne est absent. Réinstallez Speak2Word ou vérifiez son installation.".into())
}

fn load_whisper(app: &AppHandle, state: &AppState) -> Result<Arc<WhisperContext>, String> {
    let mut slot = state
        .whisper
        .lock()
        .map_err(|_| "État audio indisponible")?;
    if let Some(context) = slot.as_ref() {
        return Ok(Arc::clone(context));
    }
    let model = whisper_model_path(app)?;
    let context = WhisperContext::new_with_params(model, WhisperContextParameters::default())
        .map_err(|error| format!("Impossible de charger le modèle local : {error}"))?;
    let context = Arc::new(context);
    *slot = Some(Arc::clone(&context));
    Ok(context)
}

fn transcription_threads() -> i32 {
    thread::available_parallelism()
        .map(|n| {
            let cores = n.get();
            if cores <= 2 {
                cores as i32
            } else {
                (cores - 1).min(4) as i32
            }
        })
        .unwrap_or(1)
}

fn transcribe(
    state: &mut WhisperState,
    samples: &[f32],
    offset_samples: usize,
    fast_mode: bool,
) -> Result<Vec<TranscriptSegment>, String> {
    // Only skip digital silence: quiet speech must still reach the decoder.
    if samples.len() < SAMPLE_RATE as usize / 2 || samples.iter().all(|sample| *sample == 0.0) {
        return Ok(Vec::new());
    }
    let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
    params.set_language(Some("fr"));
    // A zero increment disables expensive temperature fallback passes.
    // Keep Whisper defaults in precision mode for difficult recordings.
    if fast_mode {
        params.set_temperature_inc(0.0);
    }
    params.set_n_threads(transcription_threads());
    params.set_no_context(true);
    params.set_print_progress(false);
    params.set_print_realtime(false);
    params.set_print_timestamps(false);
    params.set_single_segment(false);
    state
        .full(params, samples)
        .map_err(|error| format!("Erreur pendant la transcription : {error}"))?;

    let offset = offset_samples as f64 / SAMPLE_RATE as f64;
    Ok(state
        .as_iter()
        .filter_map(|segment| {
            let text = segment.to_str().ok()?.trim().to_owned();
            if text.is_empty() {
                return None;
            }
            Some(TranscriptSegment {
                id: uuid::Uuid::new_v4().to_string(),
                start: offset + segment.start_timestamp() as f64 / 100.0,
                end: offset + segment.end_timestamp() as f64 / 100.0,
                text,
                speaker: "Locuteur 1".into(),
            })
        })
        .collect())
}

fn write_docx(path: &Path, segments: &[TranscriptSegment]) -> Result<(), String> {
    let file = std::fs::File::create(path).map_err(|error| error.to_string())?;
    let mut document = Docx::new().add_paragraph(
        Paragraph::new().add_run(
            Run::new()
                .add_text("Transcription Speak2Word")
                .bold()
                .size(32),
        ),
    );
    document = document.add_paragraph(
        Paragraph::new().add_run(
            Run::new()
                .add_text(format!(
                    "Créée le {}",
                    Local::now().format("%d/%m/%Y à %H:%M")
                ))
                .size(20),
        ),
    );
    for segment in segments {
        document = document.add_paragraph(
            Paragraph::new().add_run(
                Run::new()
                    .add_text(format!(
                        "{} · {}",
                        format_time(segment.start),
                        segment.speaker
                    ))
                    .bold()
                    .size(22),
            ),
        );
        document = document.add_paragraph(
            Paragraph::new().add_run(Run::new().add_text(segment.text.clone()).size(22)),
        );
    }
    document
        .build()
        .pack(file)
        .map_err(|error| format!("Impossible de créer le document Word : {error}"))
}

fn format_time(seconds: f64) -> String {
    let value = seconds.max(0.0) as u64;
    format!("{:02}:{:02}", value / 60, value % 60)
}

fn diarization_model_path(app: &AppHandle, relative: &str) -> Option<PathBuf> {
    if let Ok(resource_dir) = app.path().resource_dir() {
        let bundled = resource_dir.join("models").join(relative);
        if bundled.is_file() {
            return Some(bundled);
        }
    }
    let local = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("models")
        .join(relative);
    local.is_file().then_some(local)
}

fn diarize(
    app: &AppHandle,
    audio_path: &Path,
    transcript: &mut [TranscriptSegment],
) -> Result<(), String> {
    let segmentation =
        diarization_model_path(app, "sherpa-onnx-pyannote-segmentation-3-0/model.int8.onnx")
            .ok_or_else(|| "Modèle de segmentation des locuteurs absent.".to_string())?;
    let embedding = diarization_model_path(
        app,
        "3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx",
    )
    .ok_or_else(|| "Modèle vocal des locuteurs absent.".to_string())?;

    let mut reader = hound::WavReader::open(audio_path).map_err(|error| error.to_string())?;
    let audio: Vec<f32> = reader
        .samples::<i16>()
        .map(|sample| sample.map(|value| value as f32 / i16::MAX as f32))
        .collect::<Result<_, _>>()
        .map_err(|error| error.to_string())?;

    let config = OfflineSpeakerDiarizationConfig {
        segmentation: OfflineSpeakerSegmentationModelConfig {
            pyannote: OfflineSpeakerSegmentationPyannoteModelConfig {
                model: Some(segmentation.to_string_lossy().into_owned()),
                window_shift_ratio: 0.1,
            },
            num_threads: 1,
            ..Default::default()
        },
        embedding: SpeakerEmbeddingExtractorConfig {
            model: Some(embedding.to_string_lossy().into_owned()),
            num_threads: 1,
            ..Default::default()
        },
        clustering: FastClusteringConfig {
            num_clusters: -1,
            threshold: 0.5,
            compute_confidence: true,
        },
        ..Default::default()
    };
    let diarizer = OfflineSpeakerDiarization::create(&config)
        .ok_or_else(|| "Le moteur de diarisation n’a pas pu être initialisé.".to_string())?;
    let _ = app.emit("diarization-progress", 0.0f32);
    let result = diarizer
        .process(&audio)
        .ok_or_else(|| "La diarisation n’a pas pu traiter l’enregistrement.".to_string())?;
    let _ = app.emit("diarization-progress", 1.0f32);

    let diarized = result.sort_by_start_time();
    let mut speaker_order = Vec::<i32>::new();
    for diarized_segment in &diarized {
        if !speaker_order.contains(&diarized_segment.speaker) {
            speaker_order.push(diarized_segment.speaker);
        }
    }
    for segment in transcript.iter_mut() {
        let mut overlap_by_speaker = std::collections::HashMap::<i32, f64>::new();
        for turn in &diarized {
            let overlap =
                (segment.end.min(turn.end as f64) - segment.start.max(turn.start as f64)).max(0.0);
            if overlap > 0.0 {
                *overlap_by_speaker.entry(turn.speaker).or_default() += overlap;
            }
        }
        if let Some((speaker, _)) = overlap_by_speaker
            .into_iter()
            .max_by(|a, b| a.1.total_cmp(&b.1))
        {
            let index = speaker_order
                .iter()
                .position(|candidate| *candidate == speaker)
                .unwrap_or(0);
            segment.speaker = format!("Locuteur {}", index + 1);
        }
    }
    Ok(())
}

fn session_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let mut root = app
        .path()
        .document_dir()
        .map_err(|error| error.to_string())?;
    root.push("Speak2Word");
    root.push("Sessions");
    std::fs::create_dir_all(&root).map_err(|error| error.to_string())?;
    root.push(format!(
        "{}_{}",
        Local::now().format("%Y-%m-%d_%H-%M-%S"),
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    ));
    std::fs::create_dir_all(&root).map_err(|error| error.to_string())?;
    Ok(root)
}

fn downsample<T>(
    input: &[T],
    channels: usize,
    source_rate: u32,
    phase: &mut u64,
    average_sum: &mut f32,
    average_count: &mut usize,
    convert: impl Fn(&T) -> f32,
) -> Vec<f32> {
    let mut output = Vec::with_capacity(input.len() / channels.max(1) / 2);
    let channels = channels.max(1);
    if source_rate < SAMPLE_RATE {
        for frame in input.chunks_exact(channels) {
            let value =
                (frame.iter().map(&convert).sum::<f32>() / channels as f32).clamp(-1.0, 1.0);
            *phase += SAMPLE_RATE as u64;
            while *phase >= source_rate as u64 {
                *phase -= source_rate as u64;
                output.push(value);
            }
        }
        return output;
    }
    for frame in input.chunks_exact(channels) {
        let value = frame.iter().map(&convert).sum::<f32>() / channels as f32;
        *average_sum += value;
        *average_count += 1;
        *phase += SAMPLE_RATE as u64;
        while *phase >= source_rate as u64 {
            *phase -= source_rate as u64;
            output.push((*average_sum / *average_count as f32).clamp(-1.0, 1.0));
            *average_sum = 0.0;
            *average_count = 0;
        }
    }
    output
}

fn list_microphones_impl() -> Result<Vec<MicrophoneInfo>, String> {
    let host = cpal::default_host();
    let devices = host
        .input_devices()
        .map_err(|error| format!("Impossible de lister les microphones : {error}"))?
        .collect::<Vec<_>>();
    let default_name = host
        .default_input_device()
        .and_then(|device| device.name().ok());
    let default_index = default_name.as_deref().and_then(|name| {
        devices
            .iter()
            .position(|device| device.name().ok().as_deref() == Some(name))
    });

    Ok(devices
        .into_iter()
        .enumerate()
        .map(|(index, device)| MicrophoneInfo {
            id: index.to_string(),
            name: device
                .name()
                .unwrap_or_else(|_| format!("Microphone {}", index + 1)),
            is_default: default_index == Some(index),
        })
        .collect())
}

fn make_microphone_meter(samples: &[f32]) -> MicrophoneMeter {
    const WAVEFORM_POINTS: usize = 64;

    let mut squared_sum = 0.0f64;
    let mut peak = 0.0f32;
    for sample in samples {
        let value = sample.clamp(-1.0, 1.0);
        squared_sum += f64::from(value) * f64::from(value);
        peak = peak.max(value.abs());
    }
    let rms = if samples.is_empty() {
        0.0
    } else {
        (squared_sum / samples.len() as f64).sqrt() as f32
    };
    let waveform = if samples.is_empty() {
        vec![0.0; WAVEFORM_POINTS]
    } else {
        (0..WAVEFORM_POINTS)
            .map(|point| {
                let index = point * samples.len() / WAVEFORM_POINTS;
                samples[index.min(samples.len() - 1)].clamp(-1.0, 1.0)
            })
            .collect()
    };

    MicrophoneMeter {
        rms,
        peak,
        waveform,
    }
}

fn queue_microphone_meter(
    samples: &[f32],
    buffered_samples: &mut Vec<f32>,
    last_sent: &mut Instant,
    sender: &mpsc::SyncSender<MicrophoneMeter>,
) {
    buffered_samples.extend_from_slice(samples);
    if last_sent.elapsed() < Duration::from_millis(50) {
        return;
    }

    let _ = sender.try_send(make_microphone_meter(buffered_samples));
    buffered_samples.clear();
    *last_sent = Instant::now();
}

fn spawn_capture_stream(
    sender: mpsc::Sender<AudioMessage>,
    meter_sender: mpsc::SyncSender<MicrophoneMeter>,
    app: AppHandle,
    microphone_id: String,
) -> Result<Stream, String> {
    let host = cpal::default_host();
    let device_index = microphone_id
        .parse::<usize>()
        .map_err(|_| "Microphone invalide. Actualisez la liste des périphériques.".to_string())?;
    let device = host
        .input_devices()
        .map_err(|error| format!("Impossible de lister les microphones : {error}"))?
        .enumerate()
        .find_map(|(index, device)| (index == device_index).then_some(device))
        .ok_or_else(|| {
            "Le microphone choisi n’est plus disponible. Actualisez la liste des périphériques."
                .to_string()
        })?;
    let supported = device
        .default_input_config()
        .map_err(|error| format!("Impossible d’ouvrir le microphone : {error}"))?;
    let sample_format = supported.sample_format();
    let config: StreamConfig = supported.into();
    let channels = config.channels as usize;
    let source_rate = config.sample_rate.0;
    let err_app = app.clone();
    let error_callback = move |error: cpal::StreamError| {
        let _ = err_app.emit("recording-error", error.to_string());
    };

    let stream = match sample_format {
        SampleFormat::F32 => {
            let mut phase = 0;
            let mut average_sum = 0.0;
            let mut average_count = 0;
            let meter_sender = meter_sender.clone();
            let mut meter_samples = Vec::with_capacity(SAMPLE_RATE as usize / 10);
            let mut last_meter_emit = Instant::now();
            device.build_input_stream(
                &config,
                move |data: &[f32], _| {
                    let samples = downsample(
                        data,
                        channels,
                        source_rate,
                        &mut phase,
                        &mut average_sum,
                        &mut average_count,
                        |x| *x,
                    );
                    if !samples.is_empty() {
                        queue_microphone_meter(
                            &samples,
                            &mut meter_samples,
                            &mut last_meter_emit,
                            &meter_sender,
                        );
                        let _ = sender.send(AudioMessage::Samples(samples));
                    }
                },
                error_callback,
                None,
            )
        }
        SampleFormat::I16 => {
            let mut phase = 0;
            let mut average_sum = 0.0;
            let mut average_count = 0;
            let meter_sender = meter_sender.clone();
            let mut meter_samples = Vec::with_capacity(SAMPLE_RATE as usize / 10);
            let mut last_meter_emit = Instant::now();
            device.build_input_stream(
                &config,
                move |data: &[i16], _| {
                    let samples = downsample(
                        data,
                        channels,
                        source_rate,
                        &mut phase,
                        &mut average_sum,
                        &mut average_count,
                        |x| *x as f32 / 32768.0,
                    );
                    if !samples.is_empty() {
                        queue_microphone_meter(
                            &samples,
                            &mut meter_samples,
                            &mut last_meter_emit,
                            &meter_sender,
                        );
                        let _ = sender.send(AudioMessage::Samples(samples));
                    }
                },
                error_callback,
                None,
            )
        }
        SampleFormat::U16 => {
            let mut phase = 0;
            let mut average_sum = 0.0;
            let mut average_count = 0;
            let meter_sender = meter_sender.clone();
            let mut meter_samples = Vec::with_capacity(SAMPLE_RATE as usize / 10);
            let mut last_meter_emit = Instant::now();
            device.build_input_stream(
                &config,
                move |data: &[u16], _| {
                    let samples = downsample(
                        data,
                        channels,
                        source_rate,
                        &mut phase,
                        &mut average_sum,
                        &mut average_count,
                        |x| *x as f32 / 32768.0 - 1.0,
                    );
                    if !samples.is_empty() {
                        queue_microphone_meter(
                            &samples,
                            &mut meter_samples,
                            &mut last_meter_emit,
                            &meter_sender,
                        );
                        let _ = sender.send(AudioMessage::Samples(samples));
                    }
                },
                error_callback,
                None,
            )
        }
        format => {
            return Err(format!(
                "Format de microphone non pris en charge : {format:?}"
            ));
        }
    }
    .map_err(|error| format!("Impossible de démarrer le microphone : {error}"))?;
    stream
        .play()
        .map_err(|error| format!("Impossible d’activer le microphone : {error}"))?;
    Ok(stream)
}

fn spawn_capture_worker(
    sender: mpsc::Sender<AudioMessage>,
    meter_sender: mpsc::SyncSender<MicrophoneMeter>,
    app: AppHandle,
    microphone_id: String,
) -> Result<(mpsc::Sender<()>, thread::JoinHandle<Result<(), String>>), String> {
    let (stop_sender, stop_receiver) = mpsc::channel();
    let (ready_sender, ready_receiver) = mpsc::sync_channel(1);
    let worker = thread::Builder::new()
        .name("speak2word-microphone-stream".into())
        .spawn(move || {
            let stream = match spawn_capture_stream(sender, meter_sender, app, microphone_id) {
                Ok(stream) => stream,
                Err(error) => {
                    let _ = ready_sender.send(Err(error.clone()));
                    return Err(error);
                }
            };
            let _ = ready_sender.send(Ok(()));
            let _ = stop_receiver.recv();
            drop(stream);
            Ok(())
        })
        .map_err(|error| error.to_string())?;

    match ready_receiver.recv() {
        Ok(Ok(())) => Ok((stop_sender, worker)),
        Ok(Err(error)) => {
            let _ = worker.join();
            Err(error)
        }
        Err(_) => {
            let _ = worker.join();
            Err("Le flux du microphone s’est arrêté avant de démarrer.".into())
        }
    }
}

fn run_audio_worker(
    receiver: mpsc::Receiver<AudioMessage>,
    app: AppHandle,
    context: Arc<WhisperContext>,
    root: PathBuf,
    fast_mode: bool,
) -> Result<SessionResult, String> {
    let audio_path = root.join("enregistrement.wav");
    let docx_path = root.join("transcription.docx");
    let spec = WavSpec {
        channels: 1,
        sample_rate: SAMPLE_RATE,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut writer = WavWriter::create(&audio_path, spec).map_err(|error| error.to_string())?;
    let mut pending = 0usize;
    let mut recorded_samples = 0usize;
    // Queue only file ranges, never full audio buffers. The worker catches up during capture.
    let (transcript_sender, transcript_receiver) = mpsc::channel();
    let transcription_audio = audio_path.clone();
    let journal_path = root.join("transcription-partielle.jsonl");
    let transcript_app = app.clone();
    let transcription_context = Arc::clone(&context);
    let transcriber = thread::Builder::new()
        .name("speak2word-transcription-worker".into())
        .spawn(move || {
            let mut state = transcription_context
                .create_state()
                .map_err(|error| error.to_string())?;
            let mut journal = BufWriter::new(std::fs::File::create(journal_path).map_err(|error| error.to_string())?);
            let mut transcript = Vec::new();
            while let Ok(message) = transcript_receiver.recv() {
                match message {
                    TranscriptMessage::Chunk { offset, length } => {
                        let mut reader = hound::WavReader::open(&transcription_audio)
                            .map_err(|error| error.to_string())?;
                        reader
                            .seek(u32::try_from(offset).map_err(|_| "Enregistrement trop long")?)
                            .map_err(|error| error.to_string())?;
                        let samples = reader
                            .samples::<i16>()
                            .take(length)
                            .map(|sample| sample.map(|value| value as f32 / i16::MAX as f32))
                            .collect::<Result<Vec<_>, _>>()
                            .map_err(|error| error.to_string())?;
                        if samples.len() != length {
                            return Err("Lecture audio incomplète : l’enregistrement reste disponible sur disque.".into());
                        }
                        let segments = transcribe(&mut state, &samples, offset, fast_mode)?;
                        for segment in &segments {
                            serde_json::to_writer(&mut journal, segment).map_err(|error| error.to_string())?;
                            journal.write_all(b"\n").map_err(|error| error.to_string())?;
                        }
                        journal.flush().map_err(|error| error.to_string())?;
                        if !segments.is_empty() {
                            let _ = transcript_app.emit("transcript-batch", &segments);
                            transcript.extend(segments);
                        }
                        let _ = transcript_app.emit("transcription-position", (offset + length) as f64 / SAMPLE_RATE as f64);
                    }
                    TranscriptMessage::Stop => break,
                }
            }
            Ok::<_, String>(transcript)
        })
        .map_err(|error| error.to_string())?;

    loop {
        match receiver.recv() {
            Ok(AudioMessage::Samples(samples)) => {
                for sample in &samples {
                    writer
                        .write_sample((sample.clamp(-1.0, 1.0) * i16::MAX as f32) as i16)
                        .map_err(|error| error.to_string())?;
                }
                pending += samples.len();
                while pending >= LIVE_CHUNK_SAMPLES {
                    pending -= LIVE_CHUNK_SAMPLES;
                    let offset = recorded_samples;
                    recorded_samples += LIVE_CHUNK_SAMPLES;
                    writer.flush().map_err(|error| error.to_string())?;
                    transcript_sender
                        .send(TranscriptMessage::Chunk {
                            offset,
                            length: LIVE_CHUNK_SAMPLES,
                        })
                        .map_err(|_| "Le moteur de transcription s’est arrêté.".to_string())?;
                }
            }
            Ok(AudioMessage::Stop) | Err(_) => break,
        }
    }

    writer.finalize().map_err(|error| error.to_string())?;
    if pending > 0 {
        transcript_sender
            .send(TranscriptMessage::Chunk {
                offset: recorded_samples,
                length: pending,
            })
            .map_err(|error| error.to_string())?;
    }
    transcript_sender
        .send(TranscriptMessage::Stop)
        .map_err(|error| error.to_string())?;
    let mut transcript = transcriber.join().map_err(|_| {
        "Le moteur de transcription s’est arrêté de manière inattendue.".to_string()
    })??;

    transcript.sort_by(|a, b| a.start.total_cmp(&b.start));
    let _ = app.emit("session-stage", "Distinction des voix…");
    match if transcript.is_empty() {
        Ok(())
    } else {
        diarize(&app, &audio_path, &mut transcript)
    } {
        Ok(()) => {}
        Err(error) => {
            let _ = app.emit("diarization-warning", error);
        }
    }
    let _ = app.emit("session-stage", "Création du document Word…");
    write_docx(&docx_path, &transcript)?;
    let _ = app.emit("transcript-finalized", transcript);
    Ok(SessionResult {
        audio_path: audio_path.to_string_lossy().into_owned(),
        docx_path: docx_path.to_string_lossy().into_owned(),
    })
}

fn start_recording_impl(
    app: AppHandle,
    state: State<'_, AppState>,
    microphone_id: String,
    fast_mode: bool,
) -> Result<(), String> {
    let mut active = state.active.lock().map_err(|_| "État audio indisponible")?;
    if active.is_some() {
        return Err("Un enregistrement est déjà en cours.".into());
    }
    if state.finalizing.load(Ordering::Acquire) {
        return Err("La session précédente est encore en cours de finalisation.".into());
    }
    let context = load_whisper(&app, &state)?;
    let root = session_dir(&app)?;
    let result = SessionResult {
        audio_path: root
            .join("enregistrement.wav")
            .to_string_lossy()
            .into_owned(),
        docx_path: root
            .join("transcription.docx")
            .to_string_lossy()
            .into_owned(),
    };
    let (sender, receiver) = mpsc::channel();
    let (meter_sender, meter_receiver) = mpsc::sync_channel(1);
    let meter_app = app.clone();
    thread::Builder::new()
        .name("speak2word-microphone-meter".into())
        .spawn(move || {
            while let Ok(meter) = meter_receiver.recv() {
                let _ = meter_app.emit("microphone-meter", meter);
            }
        })
        .map_err(|error| error.to_string())?;

    let worker_app = app.clone();
    let finalizing = Arc::clone(&state.finalizing);
    let worker = thread::Builder::new()
        .name("speak2word-audio-worker".into())
        .spawn(move || {
            let outcome = run_audio_worker(receiver, worker_app.clone(), context, root, fast_mode);
            match &outcome {
                Ok(result) => {
                    let _ = worker_app.emit("session-finalized", result.clone());
                }
                Err(error) => {
                    let _ = worker_app.emit("session-finalization-error", error.clone());
                }
            }
            finalizing.store(false, Ordering::Release);
            outcome
        })
        .map_err(|error| error.to_string())?;
    let (capture_stop, capture_worker) =
        match spawn_capture_worker(sender.clone(), meter_sender, app.clone(), microphone_id) {
            Ok(capture) => capture,
            Err(error) => {
                let _ = sender.send(AudioMessage::Stop);
                let _ = worker.join();
                return Err(error);
            }
        };
    *active = Some(ActiveSession {
        capture_stop,
        capture_worker,
        sender,
        worker,
        result,
    });
    let _ = app.emit("recording-started", ());
    Ok(())
}

fn stop_recording_impl(
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<SessionResult, String> {
    let active = state
        .active
        .lock()
        .map_err(|_| "État audio indisponible")?
        .take()
        .ok_or_else(|| "Aucun enregistrement n’est en cours.".to_string())?;
    state.finalizing.store(true, Ordering::Release);
    let ActiveSession {
        capture_stop,
        capture_worker,
        sender,
        worker,
        result,
    } = active;

    if capture_stop.send(()).is_err() {
        state.finalizing.store(false, Ordering::Release);
        return Err("Impossible d’arrêter le flux du microphone.".into());
    }
    match capture_worker.join() {
        Ok(Ok(())) => {}
        Ok(Err(error)) => {
            state.finalizing.store(false, Ordering::Release);
            return Err(error);
        }
        Err(_) => {
            state.finalizing.store(false, Ordering::Release);
            return Err("Le flux du microphone s’est arrêté de manière inattendue.".into());
        }
    }
    if sender.send(AudioMessage::Stop).is_err() {
        state.finalizing.store(false, Ordering::Release);
        return Err("Le traitement audio s’est déjà arrêté.".into());
    }
    drop(worker);
    let _ = app.emit("recording-stopped", ());
    Ok(result)
}

#[tauri::command]
async fn list_microphones() -> Result<Vec<MicrophoneInfo>, String> {
    tauri::async_runtime::spawn_blocking(list_microphones_impl)
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn start_recording(
    app: AppHandle,
    microphone_id: String,
    fast_mode: Option<bool>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        start_recording_impl(
            app.clone(),
            app.state(),
            microphone_id,
            fast_mode.unwrap_or(true),
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn stop_recording(app: AppHandle) -> Result<SessionResult, String> {
    tauri::async_runtime::spawn_blocking(move || stop_recording_impl(app.state(), app.clone()))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn export_docx(path: String, segments: Vec<TranscriptSegment>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || write_docx(Path::new(&path), &segments))
        .await
        .map_err(|error| error.to_string())?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(AppState::default())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .invoke_handler(tauri::generate_handler![
            list_microphones,
            start_recording,
            stop_recording,
            export_docx
        ])
        .run(tauri::generate_context!())
        .expect("erreur au lancement de Speak2Word");
}
