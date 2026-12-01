import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ask, save } from "@tauri-apps/plugin-dialog";
import { check } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import "./App.css";

type Segment = { id: string; start: number; end: number; text: string; speaker: string };
type LivePayload = { start: number; end: number; text: string; speaker?: string };
type SessionResult = { audio_path: string; docx_path: string };

const fmt = (seconds: number) => {
  const s = Math.max(0, Math.floor(seconds));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};

export default function App() {
  const [recording, setRecording] = useState(false);
  const [busy, setBusy] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [segments, setSegments] = useState<Segment[]>([]);
  const [status, setStatus] = useState("Prêt à enregistrer");
  const [notice, setNotice] = useState("");
  const [checkingUpdate, setCheckingUpdate] = useState(false);

  useEffect(() => {
    if (!recording) return;
    const timer = window.setInterval(() => setElapsed((n) => n + 1), 1000);
    return () => window.clearInterval(timer);
  }, [recording]);

  useEffect(() => {
    const cleanup: Array<() => void> = [];
    listen<LivePayload>("transcript-update", (event) => {
      const item = event.payload;
      setSegments((existing) => [
        ...existing,
        { id: crypto.randomUUID(), start: item.start, end: item.end, text: item.text, speaker: item.speaker ?? "Locuteur 1" },
      ]);
      setStatus("Transcription en direct");
    }).then((fn) => cleanup.push(fn));
    listen<Segment[]>("transcript-finalized", (event) => setSegments(event.payload)).then((fn) => cleanup.push(fn));
    listen<string>("diarization-warning", (event) => setNotice(`Transcription terminée ; distinction des voix indisponible : ${event.payload}`)).then((fn) => cleanup.push(fn));
    listen<string>("recording-error", (event) => setNotice(`Erreur microphone : ${event.payload}`)).then((fn) => cleanup.push(fn));
    listen("transcription-lagging", () => setStatus("Le micro continue ; transcription en rattrapage")).then((fn) => cleanup.push(fn));
    listen("transcription-catching-up", () => setStatus("Rattrapage des passages en attente…")).then((fn) => cleanup.push(fn));
    return () => cleanup.forEach((fn) => fn());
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

  const speakers = useMemo(() => new Set(segments.map((s) => s.speaker)).size, [segments]);

  async function start() {
    setNotice("");
    setSegments([]);
    setElapsed(0);
    try {
      await invoke("start_recording");
      setRecording(true);
      setStatus("Enregistrement et transcription en cours");
    } catch (error) {
      setNotice(String(error));
      setStatus("Impossible de démarrer");
    }
  }

  async function stop() {
    setBusy(true);
    setRecording(false);
    setStatus("Finalisation de la transcription et du document…");
    try {
      const result = await invoke<SessionResult>("stop_recording");
      setStatus("Session enregistrée");
      setNotice(`Audio : ${result.audio_path} · Document Word : ${result.docx_path}`);
      console.info("Session files", result.audio_path, result.docx_path);
    } catch (error) {
      setStatus("La session n’a pas pu être finalisée");
      setNotice(String(error));
    } finally {
      setBusy(false);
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

  function editSegment(id: string, text: string) {
    setSegments((all) => all.map((s) => (s.id === id ? { ...s, text } : s)));
  }

  function renameSpeaker(oldName: string, newName: string) {
    setSegments((all) => all.map((s) => (s.speaker === oldName ? { ...s, speaker: newName } : s)));
  }

  return (
    <main className="app-shell">
      <header className="topbar">
        <div className="brand"><div className="brand-mark">s<span>2</span>w</div><div><strong>Speak2Word</strong><small>La parole, en texte.</small></div></div>
        <div className="header-actions"><button className="update-button" onClick={checkForUpdates} disabled={checkingUpdate}>{checkingUpdate ? "Vérification…" : "Mise à jour"}</button><div className="local-badge"><span className="shield">✓</span> Traitement local <i /></div></div>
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
          <div className="card-heading"><div><span className="eyebrow">CAPTURE AUDIO</span><h2>Enregistrement</h2></div><div className={`live-pill ${recording ? "active" : ""}`}><i />{recording ? "EN DIRECT" : "PRÊT"}</div></div>

          <div className={`record-orb ${recording ? "recording" : ""}`}><div className="orb-inner"><span className="mic-icon">⌁</span></div><div className="orb-ring" /></div>
          <div className="timer">{fmt(elapsed)}</div>
          <div className="record-status">{status}</div>
          <div className="waveform" aria-hidden="true">{Array.from({ length: 42 }, (_, i) => <span key={i} style={{ "--h": `${18 + ((i * 37 + 13) % 70)}%` } as React.CSSProperties} />)}</div>

          <div className="record-actions">
            {!recording ? <button className="primary-button" onClick={start} disabled={busy}><span className="record-dot" />{busy ? "Patientez…" : "Démarrer"}</button> : <button className="stop-button" onClick={stop} disabled={busy}><span className="stop-square" />{busy ? "Finalisation…" : "Terminer"}</button>}
          </div>
          <div className="privacy-note"><span>▣</span> Audio enregistré sur cet appareil</div>

          <div className="session-stats"><div><small>DURÉE</small><b>{fmt(elapsed)}</b></div><div><small>SEGMENTS</small><b>{segments.length}</b></div><div><small>VOIX</small><b>{speakers || "—"}</b></div></div>
        </aside>

        <section className="transcript-card">
          <div className="transcript-header"><div><span className="eyebrow">VOTRE SESSION</span><h2>Transcription</h2></div><div className="transcript-tools"><span className={`sync-state ${recording ? "syncing" : ""}`}><i />{recording ? "Écoute active" : "Sauvegarde locale"}</span><button className="export-button" onClick={exportDocx} disabled={!segments.length}>↧ <span>Exporter Word</span></button></div></div>
          <div className="transcript-body">
            {segments.length === 0 ? <div className="empty-state"><div className="empty-icon">✳</div><h3>Votre transcription apparaîtra ici</h3><p>Appuyez sur <b>Démarrer</b> et parlez normalement.<br />Les mots s’afficheront au fil de l’enregistrement.</p><div className="empty-rule"><span /> TRANSCRIPTION LOCALE <span /></div></div> : <div className="segments">{segments.map((segment) => <article className="segment" key={segment.id}><div className="segment-meta"><input className="speaker-tag" aria-label="Nom du locuteur" value={segment.speaker} disabled={recording || busy} onChange={(e) => renameSpeaker(segment.speaker, e.target.value)} /><time>{fmt(segment.start)}</time></div><textarea aria-label={`Texte de ${segment.speaker}`} value={segment.text} disabled={recording || busy} onChange={(e) => editSegment(segment.id, e.target.value)} rows={Math.min(4, Math.max(1, Math.ceil(segment.text.length / 72)))} /></article>)}{recording && <div className="partial-line"><span className="caret" /> écoute en cours…</div>}</div>}
          </div>
          <footer className="transcript-footer"><span><i className="lock-icon">●</i> Aucun envoi vers Internet</span><span>{segments.length} prise{segments.length > 1 ? "s" : ""} de parole</span></footer>
        </section>
      </section>

      <footer className="app-footer"><span>Speak2Word <b>0.1.0</b></span><span>Conçu pour fonctionner hors ligne <i /></span></footer>
    </main>
  );
}
