import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ask, save } from "@tauri-apps/plugin-dialog";
import { check } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import "./App.css";

type Segment = { id: string; start: number; end: number; text: string; speaker: string };
type SessionResult = { audio_path: string; docx_path: string };
type Microphone = { id: string; name: string; is_default: boolean };
type MicrophoneMeter = { rms: number; peak: number; waveform: number[] };

const fmt = (seconds: number) => {
  const value = Math.max(0, Math.floor(seconds));
  return `${String(Math.floor(value / 60)).padStart(2, "0")}:${String(value % 60).padStart(2, "0")}`;
};

function MicrophoneScope({ active }: { active: boolean }) {
  const [trace, setTrace] = useState<number[]>(() => Array(256).fill(0));
  const [level, setLevel] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void listen<MicrophoneMeter>("microphone-meter", ({ payload }) => {
      const incoming = payload.waveform;
      setTrace((current) => [...current.slice(incoming.length), ...incoming].slice(-256));
      setLevel(payload.rms);
    }).then((stop) => {
      if (cancelled) stop();
      else unlisten = stop;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!active) {
      setLevel(0);
      setTrace(Array(256).fill(0));
    }
  }, [active]);

  const points = trace
    .map((sample, index) => `${(index / (trace.length - 1)) * 100},${50 - sample * 38}`)
    .join(" ");
  const levelWidth = Math.min(100, Math.round(level * 400));

  return (
    <section className={`audio-scope ${active ? "active" : ""}`} aria-label="Signal réel du microphone">
      <div className="scope-heading">
        <div className="scope-title">
          <span className="scope-indicator" />
          <span>{active ? "SIGNAL MICRO EN DIRECT" : "VISUALISATION MICRO"}</span>
        </div>
        <strong>{active ? `${Math.round(level * 100)} %` : "PRÊT"}</strong>
      </div>
      <svg className="scope-graph" viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label="Forme d’onde mesurée sur le microphone">
        <path className="scope-grid" d="M0 25H100 M0 50H100 M0 75H100 M25 0V100 M50 0V100 M75 0V100" />
        <polygon className="scope-fill" points={`0,50 ${points} 100,50`} />
        <polyline className="scope-wave" points={points} />
      </svg>
      <div className="scope-level" aria-label={`Niveau moyen ${levelWidth} pour cent`}>
        <span style={{ width: `${levelWidth}%` }} />
      </div>
      <div className="scope-caption"><span>Faible</span><span>Niveau sonore entrant</span><span>Fort</span></div>
    </section>
  );
}


const TranscriptRow = memo(function TranscriptRow({ segment, controlsDisabled, editSegment, renameSpeaker }: {
  segment: Segment;
  controlsDisabled: boolean;
  editSegment: (id: string, text: string) => void;
  renameSpeaker: (oldName: string, newName: string) => void;
}) {
  return (
                  <article className="segment">
                    <div className="segment-meta">
                      <input
                        className="speaker-tag"
                        aria-label="Nom du locuteur"
                        value={segment.speaker}
                        disabled={controlsDisabled}
                        onChange={(event) => renameSpeaker(segment.speaker, event.target.value)}
                      />
                      <time>{fmt(segment.start)}</time>
                    </div>
                    <textarea
                      aria-label={`Texte de ${segment.speaker}`}
                      value={segment.text}
                      disabled={controlsDisabled}
                      onChange={(event) => editSegment(segment.id, event.target.value)}
                      rows={Math.min(4, Math.max(1, Math.ceil(segment.text.length / 72)))}
                    />
                  </article>
  );
});

export default function App() {
  const [recording, setRecording] = useState(false);
  const [fastMode, setFastMode] = useState(true);
  const [starting, setStarting] = useState(false);
  const [finalizing, setFinalizing] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [processedSeconds, setProcessedSeconds] = useState(0);
  const [segments, setSegments] = useState<Segment[]>([]);
  const [transcriptPage, setTranscriptPage] = useState<number | null>(null);
  const pageCount = Math.max(1, Math.ceil(segments.length / 100));
  const currentPage = Math.min(transcriptPage ?? pageCount - 1, pageCount - 1);
  const visibleSegments = useMemo(() => segments.slice(currentPage * 100, (currentPage + 1) * 100), [segments, currentPage]);
  const [status, setStatus] = useState("Prêt à enregistrer");
  const [notice, setNotice] = useState("");
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [microphones, setMicrophones] = useState<Microphone[]>([]);
  const [selectedMicrophone, setSelectedMicrophone] = useState("");
  const [microphonesLoading, setMicrophonesLoading] = useState(true);
  const [refreshingMicrophones, setRefreshingMicrophones] = useState(false);

  useEffect(() => {
    if (!recording) return;
    const started = performance.now();
    const timer = window.setInterval(() => setElapsed(Math.floor((performance.now() - started) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [recording]);

  useEffect(() => {
    let cancelled = false;
    const cleanup: Array<() => void> = [];
    const subscribe = async <T,>(event: string, handler: (payload: T) => void) => {
      const unlisten = await listen<T>(event, ({ payload }) => handler(payload));
      if (cancelled) unlisten();
      else cleanup.push(unlisten);
    };

    void subscribe<Segment[]>("transcript-batch", (items) => {
      setSegments((existing) => [...existing, ...items]);
    });
    void subscribe<number>("transcription-position", setProcessedSeconds);
    void subscribe<string>("session-stage", setStatus);
    void subscribe<Segment[]>("transcript-finalized", (items) => setSegments(items));
    void subscribe<string>("diarization-warning", (error) => {
      setNotice(`Transcription terminée ; distinction des voix indisponible : ${error}`);
    });
    void subscribe<string>("recording-error", (error) => {
      setRecording(false);
      setStatus("Le microphone s’est arrêté");
      setNotice(`Erreur microphone : ${error}`);
    });
    void subscribe("transcription-lagging", () => setStatus("Enregistrement maintenu · transcription en rattrapage"));
    void subscribe("transcription-catching-up", () => setStatus("Rattrapage des passages en attente…"));
    void subscribe<SessionResult>("session-finalized", (result) => {
      setFinalizing(false);
      setStatus("Session enregistrée");
      setNotice(`Audio : ${result.audio_path} · Document Word : ${result.docx_path}`);
    });
    void subscribe<string>("session-finalization-error", (error) => {
      setFinalizing(false);
      setStatus("La session n’a pas pu être finalisée");
      setNotice(error);
    });

    return () => {
      cancelled = true;
      cleanup.forEach((unlisten) => unlisten());
    };
  }, []);

  useEffect(() => {
    void refreshMicrophones();
  }, []);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const update = await check();
        if (!active || !update) return;
        const accepted = await ask(`La version ${update.version} est disponible. Voulez-vous l’installer maintenant ?`, {
          title: "Mise à jour Speak2Word",
          kind: "info",
          okLabel: "Installer",
          cancelLabel: "Plus tard",
        });
        if (!active || !accepted) return;
        setNotice(`Installation de la version ${update.version}…`);
        await update.downloadAndInstall();
        await relaunch();
      } catch {
        // Hors ligne, une vérification qui échoue ne gêne pas l’utilisation.
      }
    })();
    return () => { active = false; };
  }, []);

  const speakerCount = useMemo(() => new Set(segments.map((segment) => segment.speaker)).size, [segments]);

  async function refreshMicrophones() {
    setRefreshingMicrophones(true);
    try {
      const devices = await invoke<Microphone[]>("list_microphones");
      setMicrophones(devices);
      setSelectedMicrophone((current) => {
        if (devices.some((device) => device.id === current)) return current;
        return devices.find((device) => device.is_default)?.id ?? devices[0]?.id ?? "";
      });
      if (!devices.length) setNotice("Aucun microphone d’entrée n’a été détecté.");
      else setNotice("");
    } catch (error) {
      setMicrophones([]);
      setSelectedMicrophone("");
      setNotice(`Impossible de lister les microphones : ${String(error)}`);
    } finally {
      setMicrophonesLoading(false);
      setRefreshingMicrophones(false);
    }
  }

  async function start() {
    if (!selectedMicrophone) {
      setNotice("Choisissez un microphone avant de démarrer.");
      return;
    }
    setStarting(true);
    setNotice("");
    setSegments([]);
    setTranscriptPage(null);
    setElapsed(0);
    setProcessedSeconds(0);
    setStatus("Ouverture du microphone et chargement du modèle…");
    try {
      await invoke("start_recording", { microphoneId: selectedMicrophone, fastMode });
      setRecording(true);
      setStatus("Enregistrement et transcription en cours");
    } catch (error) {
      setStatus("Impossible de démarrer");
      setNotice(String(error));
    } finally {
      setStarting(false);
    }
  }

  async function stop() {
    setRecording(false);
    setFinalizing(true);
    setStatus("Micro arrêté · finalisation en arrière-plan");
    setNotice("La transcription et le document sont en cours de finalisation. L’application reste disponible.");
    try {
      await invoke<SessionResult>("stop_recording");
    } catch (error) {
      setFinalizing(false);
      setStatus("La session n’a pas pu être arrêtée");
      setNotice(String(error));
    }
  }

  async function exportDocx() {
    if (!segments.length) return;
    const path = await save({
      title: "Exporter la transcription",
      defaultPath: "transcription.docx",
      filters: [{ name: "Document Word", extensions: ["docx"] }],
    });
    if (!path) return;
    try {
      await invoke("export_docx", { path, segments });
      setNotice("Document Word exporté.");
    } catch (error) {
      setNotice(String(error));
    }
  }

  async function checkForUpdates() {
    setCheckingUpdate(true);
    setNotice("");
    try {
      const update = await check();
      if (!update) {
        setNotice("Vous utilisez déjà la dernière version.");
        return;
      }
      setNotice(`Téléchargement de la version ${update.version}…`);
      await update.downloadAndInstall();
      await relaunch();
    } catch (error) {
      setNotice(`Vérification des mises à jour impossible : ${String(error)}`);
    } finally {
      setCheckingUpdate(false);
    }
  }

  const editSegment = useCallback((id: string, text: string) => {
    setSegments((all) => all.map((segment) => (segment.id === id ? { ...segment, text } : segment)));
  }, []);

  const renameSpeaker = useCallback((oldName: string, newName: string) => {
    setSegments((all) => all.map((segment) => (
      segment.speaker === oldName ? { ...segment, speaker: newName } : segment
    )));
  }, []);

  const controlsDisabled = recording || starting || finalizing;

  return (
    <main className="app-shell">
      <header className="topbar">
        <div className="brand">
          <img className="brand-logo" src="/speak2word-logo.svg" alt="" />
          <div className="brand-copy"><strong>Speak2Word</strong><small>La parole, en texte.</small></div>
        </div>
        <div className="header-actions">
          <button className="update-button" onClick={checkForUpdates} disabled={checkingUpdate || controlsDisabled}>
            {checkingUpdate ? "Vérification…" : "Mise à jour"}
          </button>
          <div className="local-badge"><span className="shield">✓</span> Traitement local <i /></div>
        </div>
      </header>

      <section className="intro">
        <div>
          <div className="eyebrow">ESPACE DE TRANSCRIPTION</div>
          <h1>Votre voix, <em>vos mots.</em></h1>
          <p>Enregistrez et suivez votre transcription en direct. Vos fichiers restent sur cet ordinateur.</p>
        </div>
        <div className="model-chip"><span className="model-dot" /><div><b>Modèle hors ligne</b><small>Français · CPU</small></div></div>
      </section>

      {notice && <div className="notice" role="status">{notice}</div>}

      <section className="workspace">
        <aside className="record-card">
          <div className="card-heading">
            <div><span className="eyebrow">CAPTURE AUDIO</span><h2>Enregistrement</h2></div>
            <div className={`live-pill ${recording ? "active" : finalizing ? "processing" : ""}`}>
              <i />{recording ? "EN DIRECT" : finalizing ? "FINALISATION" : "PRÊT"}
            </div>
          </div>

          <div className="microphone-picker">
            <label htmlFor="microphone-select">Microphone d’entrée</label>
            <div className="microphone-picker-row">
              <select
                id="microphone-select"
                value={selectedMicrophone}
                onChange={(event) => setSelectedMicrophone(event.target.value)}
                disabled={controlsDisabled || microphonesLoading || microphones.length === 0}
              >
                {microphones.length === 0
                  ? <option value="">{microphonesLoading ? "Recherche des microphones…" : "Aucun microphone détecté"}</option>
                  : microphones.map((microphone) => (
                    <option key={microphone.id} value={microphone.id}>
                      {microphone.name}{microphone.is_default ? " · par défaut" : ""}
                    </option>
                  ))}
              </select>
              <button
                className="refresh-microphones"
                type="button"
                onClick={refreshMicrophones}
                disabled={controlsDisabled || refreshingMicrophones}
                aria-label="Actualiser la liste des microphones"
                title="Actualiser la liste"
              >
                {refreshingMicrophones ? "…" : "↻"}
              </button>
            </div>
          </div>

          <div className="transcription-mode">
            <label htmlFor="transcription-mode">Priorité de transcription</label>
            <select id="transcription-mode" value={fastMode ? "fast" : "precision"}
              disabled={controlsDisabled} onChange={(event) => setFastMode(event.target.value === "fast")}>
              <option value="fast">Rapide</option>
              <option value="precision">Précision</option>
            </select>
            <small>{fastMode
              ? "Limite les tentatives sur les passages difficiles. Peut être moins précis dans le bruit."
              : "Autorise davantage de tentatives sur les passages difficiles. Le texte peut arriver plus tard."}</small>
          </div>
          <MicrophoneScope active={recording} />

          <div className="record-summary">
            <div className={`record-orb ${recording ? "recording" : ""}`} aria-hidden="true">
              <div className="orb-inner"><span className="mic-icon">⌁</span></div><div className="orb-ring" />
            </div>
            <div className="record-readout">
              <div className="timer">{fmt(elapsed)}</div>
              <div className="record-status">{status}</div>
            </div>
          </div>

          <div className="record-actions">
            {recording ? (
              <button className="stop-button" onClick={stop}>
                <span className="stop-square" />Terminer l’enregistrement
              </button>
            ) : (
              <button
                className="primary-button"
                onClick={start}
                disabled={starting || finalizing || microphonesLoading || !selectedMicrophone}
              >
                <span className={finalizing ? "loading-ring" : "record-dot"} />
                {starting ? "Préparation…" : finalizing ? "Finalisation…" : "Démarrer"}
              </button>
            )}
          </div>
          {(recording || finalizing) && <div className="processing-progress" role="status">
            <span>Audio transcrit : {fmt(processedSeconds)}</span>
            <span>{Math.max(0, Math.floor(elapsed - processedSeconds)) > 6
              ? fmt(elapsed - processedSeconds) + " en attente"
              : "Traitement en cours"}</span>
          </div>}
          <div className="privacy-note"><span>●</span> Audio enregistré sur cet appareil</div>

          <div className="session-stats">
            <div><small>DURÉE</small><b>{fmt(elapsed)}</b></div>
            <div><small>SEGMENTS</small><b>{segments.length}</b></div>
            <div><small>VOIX</small><b>{speakerCount || "—"}</b></div>
          </div>
        </aside>

        <section className="transcript-card">
          <div className="transcript-header">
            <div><span className="eyebrow">VOTRE SESSION</span><h2>Transcription</h2></div>
            <div className="transcript-tools">
              <span className={`sync-state ${recording ? "syncing" : finalizing ? "processing" : ""}`}>
                <i />{recording ? "Écoute active" : finalizing ? "Traitement en arrière-plan" : "Sauvegarde locale"}
              </span>
              <button className="export-button" onClick={exportDocx} disabled={!segments.length || controlsDisabled}>
                ↧ <span>Exporter Word</span>
              </button>
            </div>
          </div>
          <div className="transcript-body">
            {segments.length === 0 ? (
              <div className="empty-state">
                <div className="empty-icon">✳</div>
                <h3>{finalizing ? "La session se termine" : "Votre transcription apparaîtra ici"}</h3>
                <p>
                  {finalizing
                    ? "Le micro est arrêté. Les derniers passages et le document sont traités en arrière-plan."
                    : <>Appuyez sur <b>Démarrer</b> et parlez normalement.<br />Les mots s’afficheront par blocs pendant la captation.</>}
                </p>
                <div className="empty-rule"><span /> TRANSCRIPTION LOCALE <span /></div>
              </div>
            ) : (
              <div className="segments">
                {visibleSegments.map((segment) => (
                  <TranscriptRow key={segment.id} segment={segment} controlsDisabled={controlsDisabled} editSegment={editSegment} renameSpeaker={renameSpeaker} />
                ))}
                {recording && <div className="partial-line"><span className="caret" /> écoute en cours…</div>}
              </div>
            )}
          </div>
          {pageCount > 1 && <nav className="transcript-pages" aria-label="Pages de transcription">
            <button disabled={currentPage === 0} onClick={() => setTranscriptPage(currentPage - 1)}>← Précédent</button>
            <span>Page {currentPage + 1} / {pageCount}</span>
            <button disabled={currentPage === pageCount - 1} onClick={() => setTranscriptPage(currentPage + 1)}>Suivant →</button>
            <button onClick={() => setTranscriptPage(null)} disabled={transcriptPage === null}>Suivre le direct</button>
          </nav>}
          <footer className="transcript-footer">
            <span><i className="lock-icon">●</i> Aucun envoi vers Internet</span>
            <span>{segments.length} prise{segments.length > 1 ? "s" : ""} de parole</span>
          </footer>
        </section>
      </section>

      <footer className="app-footer">
        <span>Speak2Word <b>1.1.2</b></span>
        <span>Conçu pour fonctionner hors ligne <i /></span>
      </footer>
    </main>
  );
}
