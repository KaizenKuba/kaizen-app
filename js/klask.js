// Sterowanie klaśnięciem: bez rozpoznawania mowy, bez modelu i bez internetu.
// Mikrofon mierzy tylko głośność. Klaśnięcie (albo głośne, krótkie „hop!”) = nagły skok głośności ponad tło.
// Próg dopasowuje się sam do hałasu w pomieszczeniu. Mowa narasta wolniej, więc nie wyzwala;
// gdy mówi lektor albo grają bipy apki, próg jest dwa razy wyższy.
import { getAudioContext, isSpeaking } from './audio.js';

const BLOK = 512;             // próbek na jeden pomiar szczytu (~11 ms)
const POLL_MS = 11;           // ≈ czas jednego bloku (do długości historii)
const GAP_MS = 1000;          // po klaśnięciu chwila przerwy (echo, odbicia, podwójne klaśnięcie)
const QUIET_MS = 200;         // tyle przed klaśnięciem musi być wyraźnie ciszej
const MIN_PROG = 0.1;         // najniższy próg (cisza w pokoju)
const RAZY_TLO = 5;           // klaśnięcie = co najmniej 5× głośniej niż tło
const SKOK = 3;               // i co najmniej 3× głośniej niż chwilę wcześniej
const ZANIK_MS = 140;         // klaśnięcie gaśnie szybko: w tym czasie spada poniżej 35% szczytu (mowa trwa dłużej)

let stream = null, source = null, node = null, timer = 0, statusCb = () => {}, onClapCb = null;
let restarting = false;
export let status = 'off';
export const stan = { poziom: 0, prog: MIN_PROG };   // do podglądu (pasek w „Sprawdź klaśnięcie”)
function setStatus(s, err = '') { status = s; statusCb(s, err); }
export function onStatus(cb) { statusCb = cb; }

/** Czysta logika wykrywania (bez mikrofonu) – testy: test/klask.test.mjs. krok() dostaje szczyt głośności z każdego bloku próbek (~11 ms). */
export class Detektor {
  constructor() { this.hist = []; this.tlo = 0.02; this.lastClap = -Infinity; this.kand = null; this.prog = MIN_PROG; }
  krok(peak, now, mowi = false) {
    const przed = this.hist.length ? Math.max(...this.hist) : 1;
    this.hist.push(peak); if (this.hist.length > QUIET_MS / POLL_MS) this.hist.shift();
    let prog = Math.max(MIN_PROG, this.tlo * RAZY_TLO);
    if (mowi) prog *= 2;
    this.prog = prog;
    const k = this.kand;
    if (k) {
      if (peak > k.szczyt) k.szczyt = peak;
      if (peak < k.szczyt * 0.35) { this.kand = null; this.lastClap = now; return true; }   // szybko zgasło = klaśnięcie
      if (now - k.t > ZANIK_MS) this.kand = null;                                           // trwa za długo = mowa/hałas
      return false;
    }
    if (peak >= prog && peak >= przed * SKOK && now - this.lastClap >= GAP_MS) { this.kand = { szczyt: peak, t: now }; return false; }
    // tło: powoli idzie za głośnością (szybciej w dół)
    this.tlo += (Math.min(peak, 0.5) - this.tlo) * (peak < this.tlo ? 0.05 : 0.01);
    return false;
  }
}

export async function listen(onClap) {
  onClapCb = onClap;
  if (status === 'listening' || status === 'loading') return;
  try {
    setStatus('loading');
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    });
    const ctx = getAudioContext();
    if (ctx.state !== 'running') await ctx.resume().catch(() => {});
    source = ctx.createMediaStreamSource(stream);
    // ScriptProcessor dostaje KAŻDĄ próbkę (bez dziur między odczytami) – krótki trzask klaśnięcia nie umknie
    node = ctx.createScriptProcessor(1024, 1, 1);
    const det = new Detektor();
    const sr = ctx.sampleRate;
    let probki = 0, lastAudio = Date.now(), lastSignal = Date.now();
    node.onaudioprocess = (e) => {
      lastAudio = Date.now();
      const data = e.inputBuffer.getChannelData(0);
      for (let o = 0; o < data.length; o += BLOK) {
        let peak = 0;
        const end = Math.min(o + BLOK, data.length);
        for (let i = o; i < end; i++) { const v = data[i] < 0 ? -data[i] : data[i]; if (v > peak) peak = v; }
        probki += end - o;
        if (peak > 0) lastSignal = lastAudio;
        if (det.krok(peak, probki / sr * 1000, isSpeaking())) onClapCb?.();
        stan.poziom = peak; stan.prog = det.prog;
      }
    };
    source.connect(node);
    node.connect(ctx.destination);   // bez tego Safari nie wywołuje onaudioprocess (węzeł nic nie gra)
    // iPad potrafi wyciszyć mikrofon (np. po lektorze albo powrocie do apki) – wtedy włączamy go od nowa
    stream.getAudioTracks().forEach(t => { t.onended = restart; t.onmute = () => setTimeout(() => { if (t.muted) restart(); }, 1000); });
    timer = setInterval(() => {
      if (ctx.state !== 'running') ctx.resume().catch(() => {});
      const now = Date.now();
      if (now - lastAudio > 3000 || now - lastSignal > 3000) restart();   // dźwięk przestał płynąć albo same zera
    }, 1000);
    setStatus('listening');
  } catch (e) {
    stop();
    setStatus('error', e && e.name === 'NotAllowedError' ? 'Brak zgody na mikrofon' : (e?.message || 'Błąd mikrofonu'));
  }
}

async function restart() {
  if (restarting || status !== 'listening') return;
  restarting = true;
  try { stop(); await listen(onClapCb); } finally { restarting = false; }
}

export function stop() {
  clearInterval(timer);
  try { node?.disconnect(); source?.disconnect(); } catch { /* już rozłączone */ }
  if (node) node.onaudioprocess = null;
  stream?.getTracks().forEach(t => { t.onended = t.onmute = null; t.stop(); });
  stream = source = node = null;
  stan.poziom = 0;
  if (status !== 'error') setStatus('off');
}
