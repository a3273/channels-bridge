// PONTE SPORTS4U - versione Node.js (server HTTP sempre acceso).
//
// Per host che eseguono un processo Node (Hostless, Railway, Botkeep, Waifly, VPS).
// Fa gate + watch + playlist + segmenti Sports4U sempre dallo stesso IP.
//
// File unico per tre provider (repo sports4u, repo daddy e canali ntv): il
// parametro p= sceglie il provider, come nelle URL dei repo (/live?ch=...&p=...).
// Uso Sports4U (p=s4u; se p manca vale s4u, per compatibilita'):
//   http://<host>/?p=s4u&ch=SkySportBasket.it            -> playlist HLS
//   http://<host>/?p=s4u&seg=<url-segmento>              -> segmento video
// Uso Daddy:
//   http://<host>/?p=daddy&ch=869                        -> playlist HLS
//   http://<host>/?p=daddy&seg=<url-segmento>&r=<referer> -> segmento video
// Uso NTV (v3):
//   http://<host>/?p=ntv&ch=877                          -> playlist HLS
//   (i segmenti restano DIRETTI su chunk.tvnow247.today: e' il WORKER v2.7
//    che ora li rimappa sul proprio /seg = fixer/cache/retry attivi lì;
//    il ponte resta solo per le playlist = zero banda Hostless per i seg ntv)
// Con BRIDGE_TOKEN impostata (env), aggiungere &k=<token> a ogni richiesta.
//
// v9 (2026-12-27) - LA QUALITA' NON SI BUTTA VIA (720p/1080p -> H264 uguali):
//   - Sintomo: 'alcuni canali sono ancora H265 perche' hanno il 1080p'. Il
//     ponte sceglieva SEMPRE il primo feed/variante H264 (spesso 720p o meno)
//     e scartava il 1080p appena era H265: o si perdeva la qualita', o il
//     pezzo H265 restava tale. Ora:
//   - (1) FEED s4u: vince la QUALITA' (1080p H265 batte 720p H264): i pezzi
//         H265 vanno al PC col fixer (gia' attivo dalla v8) e tornano H264
//         ALLA STESSA risoluzione. H264 nativo solo a parita' di qualita'.
//   - (2) VARIANTE daddy: stessa regola nel master: si tiene la piu' alta
//         (H264 nativo se e' almeno alta quanto la migliore, altrimenti la
//         migliore anche se H265 -> fixer).
//   - (3) 'Range: bytes=0-' (aperto da zero) = il player vuole TUTTO il
//         pezzo: prima saltava il fixer (un 206 parziale non e' convertibile)
//         = pezzo H265 servito tale e quale alle app TV. Ora si chiede
//         l'intero 200 all'upstream e il pezzo passa dal fixer come gli altri.
//
// v8 (2026-12-26) - FIXER DI DEFAULT NEL CODICE (convergenza H265->PC):
//   - I segmenti s4u serviti dal ponte NON passano dal worker: se il fixer
//     vive solo nelle variabili del worker, questi flussi NON convergono mai
//     sul PC (stessa storia delle variabili perse: v2.5/v2.6 del worker).
//     Ora LOCAL_FIX_URL/LOCAL_FIX_TOKEN hanno un DEFAULT qui nel codice
//     (stesso tunnel del worker): env assente = default, env '' = SPENTO,
//     env impostata = quella. I pezzi H265 dei canali s4u vanno al PC e
//     tornano H264 senza TOCCARE NESSUNA CONFIGURAZIONE.
//   - Fixer: 413 (pezzo troppo grande) e 422 (senza video) NON mettono piu'
//     il fixer in pausa (non e' un guasto del PC); pausa 45s SOLO su errori
//     di rete/5xx (PC spento / tunnel giu').
//
// v7 (2026-12-25) - FIXER LOCALE H265->H264:
//   - Se le variabili LOCAL_FIX_URL + LOCAL_FIX_TOKEN sono impostate, ogni
//     segmento viene 'sbirciato' (primi 128KB): se il codec e' H265/HEVC il
//     pezzo intero va in POST al riparatore locale (PC di casa con ffmpeg,
//     stesso del worker: POST /fix?mode=auto, header x-fixer-token) e il
//     player riceve H264. I pezzi H264 NON toccano il fixer: si servono in
//     streaming esattamente come prima (peek di 128KB, poi pipe).
//   - Fixer offline (PC spento / tunnel giu'): pezzo originale servito + 60s
//     di pausa tra i tentativi. Contatori in /health (campo fixer).
//
// v6 (2026-12-23) - H264 GARANTITO + SEGMENTI SENZA TAGLI:
//   - DADDY MASTER: la playlist master viene scelta la variante H264
//     (CODECS avc1 o nessun codec dichiarato) invece della PRIMA in
//     lista, che puo' essere HEVC = player senza supporto H265 = schermo
//     nero. E' la 'tecnologia' di conversione lato ponte: i segmenti H264
//     esistono gia' nel master, si sceglie la variante giusta.
//   - SERVSEG TIMEOUT IDLE: prima un timer FISSO di 30s abortiva i
//     segmenti grandi ma lenti a meta' corpo (13MB a 400KB/s = 33s =
//     pezzo troncato = mini-scatti e freeze durante lo stream). Ora si
//     abortisce solo se NON arrivano byte per 15s (tetto totale 90s):
//     un pezzo che SCORRE, per quanto lento, non viene mai tagliato.
//
// v3 (2026-12-19) - NTV VIA PONTE + DADDY RESILIENTE:
//   - ?p=ntv&ch=<id>: resolve API chat.cfbu247.sbs -> playlist HLS. L'API NTV
//     conta gli SWITCH CANALE per IP ('too many channel switches' -> 429 ->
//     'temporarily banned'): dal ponte l'IP e' fisso e gli switch sono pochi,
//     con THROTTLE (min 3s tra switch, coda max 8s), cache token 30 minuti e
//     single-flight. La playlist torna con i segmenti DIRETTI (verificato: il
//     token nell'URL non richiede referer ne' IP fisso)
//   - daddy: alla caduta playlist (403/404 = token ?s= legato all'IP morto o
//     edge morto) si ri-risolve da ZERO fino a 2 volte con backoff 1.2s
//     (nuovo edge + nuovo token ad ogni tentativo)
//   - rimossi hdm1.net/wideiptv.top dalla whitelist daddy (fastpath eliminato)
//
// v2 (2026-12-19) - PONTI ROBUSTI:
//   - GET /health (o ?health=1): JSON con versione, uptime, stato gate/cache e
//     statistiche. Il worker lo pinga dal cron ogni 5 minuti: Hostless non si
//     addormenta e un ponte in cooldown torna attivo appena risponde
//   - streaming dei segmenti (pipe) invece del buffer intero: primo byte al
//     player prima, memoria costante sui pezzi da 13 MB, timeout 30s e abort
//     upstream se il client chiude la connessione
//   - single-flight su feeds/watch/daddy: richieste in parallelo = 1 chiamata
//     upstream, non N (la raffica alimenta i blocchi anti-burst)
//   - watch: su 401 gate_required scarta il gate e lo riguadagna (come il
//     browser e il worker), UNA volta
//   - prune daddy: i verdetti probe (403/404/410) restano validi 45s (gli URL
//     dei segmenti non cambiano tra una playlist e l'altra) e una prune pulita
//     salta la successiva entro 30s: da N probe per aggiornamento a ~2
//   - ?sf=N passa il feed sports4u scelto dal player; senza sf= si preferisce
//     il feed H264 sano (come il worker v12.3)
//   - getPlaylist: secondo feed di riserva se il primo e' 410 'provider ended'
//   - cache daddy scartata quando l'URL risolto muore (403/404/410): prima
//     restava KO fino a scadenza (10 minuti)
//   - timeout su tutte le fetch upstream (prima un socket appeso bloccava il
//     ponte per sempre)
//
// v10 (2026-12-30) - IL PONTE REGGE I CANALI A SINGHIOZZO (s4u + daddy + ntv):
//   - (1) CACHE PLAYLIST + GRAZIA. Ogni provider tiene in cache l'ultima
//         playlist buona: entro 3s (s4u) / 2,5s (daddy/ntv) si serve dalla
//         cache (anti-raffica), e se la fonte singhiozza (timeout, 410,
//         errore) si serve l'ultima buona entro la GRAZIA (s4u 25s, daddy
//         30s, ntv 15s): il player non vede l'errore e i segmenti recenti
//         sono ancora vivi. Oltre la grazia si risponde con l'errore vero.
//   - (2) S4U PIU' TENACE: getFeeds in cache 60s con memo 'nessun feed' 15s
//         (non ripete a vuoto la ricerca), e la playlist prova TUTTI i feed
//         (fino a 4) con 3 giri di biglietto per feed (backoff 0/0,7/1,4s);
//         su 403 (biglietto/edge rifiutato) si prende un biglietto nuovo.
//   - (3) WARM LOOP: ogni 15s (env WARM=0 per spegnerlo) il ponte riaggiorna
//         in background le playlist dei canali usati negli ultimi 3 minuti
//         (max 4 s4u, 3 daddy, 2 ntv) piu' eventuali canali fissi in
//         WARM_CHANNELS (es. "s4u:SkySportF1.it,daddy:869,ntv:877"). Cosi'
//         un canale che torna su viene trovato gia' caldo e il player riparte
//         al primo tentativo; il ping /health del worker tiene acceso il ponte.
//   - (4) DIAGNOSTICA: ?p=s4u&dbg=1&ch=<id> mostra i feed Sports4U trovati e
//         l'esito del tentativo (utile per i canali 'nessun feed'); /health
//         mostra cache, grazia e contatori warm.
//   - Env S4U_BASE (solo per test: default https://sports4u.st).
//
// v11 (2026-12-30) - TUTTI I CANALI S4U SEMPRE CALDI + CACHE BUONA PIU' LUNGA:
//   - (1) WARM S4U A GIRO: il ponte tiene in lista i 14 canali che il worker
//         usa via s4u (prov:'s4u') e ogni giro (15s) ne riaggiorna 5 in
//         background (env WARM_S4U_BATCH): giro completo in 45s. I canali s4u
//         usati ma non in lista si aggiungono da soli; lista sostituibile con
//         env WARM_S4U_CHANNELS="Canale1.it,Canale2.it".
//   - (2) GRAZIA S4U 25s -> 60s: la playlist buona resta servibile per 60s
//         (piu' del giro warm di 45s), cosi' una richiesta che arriva mentre
//         s4u singhiozza parte dalla copia buona. daddy 30s e ntv 15s restano.
//   - (3) FRENO 429: se s4u risponde 429 (troppe richieste) il warm s4u si
//         ferma per 60s (le richieste del player restano attive) e /health
//         mostra il contatore s4u429 (n, ultimo 429, pausa rimasta).
// v12 (2026-12-30) - FRENO ANCHE SUL 403 DI S4U:
//   - (1) s4u risponde 403 (IP del ponte bloccato/limitato) oppure 429
//         (troppe richieste): il giro automatico s4u si ferma (90s per il
//         403, 60s per il 429) invece di insistere ogni 15s. Le richieste
//         del player restano attive.
//   - (2) /health mostra s4u429 (n) e s4u403 (n, dove, quando) e
//         warm.s4uPauseS (secondi di pausa rimasti).
//   - (3) Il calcolo del 403 copre feeds, watch e playlist di s4u.
// v13 (2026-12-31) - FRENO ANCHE SUI KO DI RETE (fetch failed / timeout):
//   - (1) se il warm s4u fallisce 3 volte di fila (per esempio 'fetch failed'
//         o timeout, quando s4u non risponde dal ponte) il giro automatico
//         s4u si ferma con attese crescenti: 60s, 120s, 240s, 480s, max 600s.
//         Un successo azzera il conteggio. Le richieste del player restano
//         attive.
//   - (2) /health mostra warm.s4uFailStreak (KO di fila del warm s4u).
//
// Avvio: node ponte-s4u-node.mjs   (porta: env PORT, default 3000)
// Variabili: PORT, PUBLIC_URL, BRIDGE_TOKEN (opzionale: protegge il ponte),
//   LOCAL_FIX_URL + LOCAL_FIX_TOKEN (opzionale: riparatore H265->H264, stesso
//   server del worker resolvers).
// Non servono dipendenze: solo Node 18 o piu' recente.

import http from 'node:http';
import { webcrypto } from 'node:crypto';
import { Readable } from 'node:stream';

// Su Node 18 crypto non e' globale: usa quello di node:crypto.
const crypto = globalThis.crypto || webcrypto;

const BASE = String(process.env.S4U_BASE || 'https://sports4u.st').trim().replace(/\/+$/, '') || 'https://sports4u.st';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const PORT = parseInt(process.env.PORT || '3000', 10);
const BRIDGE_TOKEN = String(process.env.BRIDGE_TOKEN || '').trim();
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'Range, User-Agent, Referer, Origin, Accept',
  'access-control-expose-headers': 'Content-Length, Content-Range, Accept-Ranges',
};

// v7/v8: RIPARATORE LOCALE H265->H264 (stesso del worker resolvers).
// v8: DEFAULT NEL CODICE (env assente = default qui sotto; env '' = SPENTO;
// env impostata = quella del pannello). I segmenti s4u passano dal ponte, NON
// dal worker: senza questo default i loro flussi H265 non convergebbero MAI
// sul PC. Se cambi password: cambiala QUI, nel worker e nel avvia-fixer.bat.
const LOCAL_FIX_URL_DEF = 'https://fixer.miofixer.ccwu.cc';
const LOCAL_FIX_TOKEN_DEF = 'Fixer-2026-7Kq9xLm2';
// hasOwnProperty: env vuota ('') = SPENTO, non default (stessa semantica del worker)
const FIX_URL = (Object.prototype.hasOwnProperty.call(process.env, 'LOCAL_FIX_URL')
  ? String(process.env.LOCAL_FIX_URL) : LOCAL_FIX_URL_DEF).trim().replace(/\/+$/, '');
const FIX_TOKEN = (Object.prototype.hasOwnProperty.call(process.env, 'LOCAL_FIX_TOKEN')
  ? String(process.env.LOCAL_FIX_TOKEN) : LOCAL_FIX_TOKEN_DEF);
const FIXER_MAX_IN = 40 * 1024 * 1024;   // = MAX_INPUT del fixer
const fixStat = { sent: 0, fixed: 0, fail: 0 };
let fixDeadUntil = 0;   // fixer KO (rete/5xx): niente tentativi fino a qui (45s)

// Lettura del codec video da un segmento MPEG-TS (PMT: stream_type 0x1b =
// H264, 0x24 = H265). Copia identica di quella del worker/fixer.
function tsParseVideoCodec(b) {
  try {
    const nPkts = Math.min(Math.floor(b.length / 188), 140);
    const pmtPids = new Set();
    const has = { h264: false, h265: false, audio: false };
    const sections = [];
    for (let i = 0; i < nPkts; i++) {
      const o = i * 188;
      if (b[o] !== 0x47) continue;
      const afc = (b[o + 3] >> 4) & 0x3;
      if (afc === 0 || afc === 2) continue;
      if ((b[o + 1] & 0x40) !== 0x40) continue;
      let p = o + 4;
      if (afc === 3) p += 1 + b[p];
      if (p >= o + 188) continue;
      p += 1 + b[p];
      if (p + 8 > o + 188) continue;
      const pid = ((b[o + 1] & 0x1f) << 8) | b[o + 2];
      const secLen = ((b[p + 1] & 0x0f) << 8) | b[p + 2];
      if (pid === 0) {
        const end = Math.min(p + 3 + Math.max(0, secLen - 4), o + 188);
        for (let q = p + 8; q + 4 <= end; q += 4) {
          const prog = (b[q] << 8) | b[q + 1];
          const pmt = ((b[q + 2] & 0x1f) << 8) | b[q + 3];
          if (prog !== 0 && pmt) pmtPids.add(pmt);
        }
      } else sections.push({ pid, o: p, end: Math.min(p + 3 + Math.max(0, secLen - 4), o + 188) });
    }
    for (const sec of sections) {
      if (!pmtPids.has(sec.pid)) continue;
      let c = sec.o + 3 + 2 + 1 + 1 + 1 + 2;
      if (c + 2 > sec.end) continue;
      const pil = ((b[c] & 0x0f) << 8) | b[c + 1];
      c += 2 + pil;
      while (c + 5 <= sec.end) {
        const st = b[c];
        const esLen = ((b[c + 3] & 0x0f) << 8) | b[c + 4];
        if (st === 0x1b) has.h264 = true;
        else if (st === 0x24) has.h265 = true;
        else if (st === 0x0f || st === 0x11) has.audio = true;
        c += 5 + esLen;
      }
    }
    if (has.h264 && has.h265) return 'both';
    if (has.h264) return 'h264';
    if (has.h265) return 'h265';
    return 'unknown';
  } catch (e) { return 'unknown'; }
}

// v2: versione, statistiche e single-flight (richieste concorrenti sullo
// stesso canale = una sola chiamata upstream).
const PONTE_VER = 'ponte-s4u-node v15 (2026-12-31)';
const stats = { plS4u: 0, plDaddy: 0, plNtv: 0, seg: 0, segBytes: 0, err: 0, health: 0, grace: 0 };
// v11: contatore 429 di s4u (anti-burst) + pausa del warm s4u
// v12: anche 403 (IP bloccato/limitato da s4u) ferma il warm s4u per 90s
const s4u429 = { n: 0, lastAt: 0, where: '' };
const s4u403 = { n: 0, lastAt: 0, where: '' };
let s4uWarmPauseUntil = 0;
function noteLimit(code, where) {
  const now = Date.now();
  if (code === 429) { s4u429.n++; s4u429.lastAt = now; s4u429.where = String(where || ''); s4uWarmPauseUntil = now + 60000; }
  else if (code === 403) { s4u403.n++; s4u403.lastAt = now; s4u403.where = String(where || ''); s4uWarmPauseUntil = Math.max(s4uWarmPauseUntil, now + 90000); }
}
// v13: FRENO ANCHE SUI KO DI RETE. Se il warm s4u fallisce per errori di rete
// ('fetch failed', timeout) o di fonte, non insiste ogni 15s: dopo 3 KO di
// fila mette in pausa il warm s4u con attese crescenti (60s, 120s, 240s,
// 480s, max 600s). Un successo azzera il conteggio. Le richieste del player
// restano attive.
const s4uWarmFail = { streak: 0 };
function noteWarmS4u(ok, msg) {
  const now = Date.now();
  if (ok) { s4uWarmFail.streak = 0; return; }
  s4uWarmFail.streak++;
  if (s4uWarmFail.streak >= 3) {
    const k = Math.min(4, Math.floor((s4uWarmFail.streak - 3) / 2));
    const ms = Math.min(600000, 60000 * Math.pow(2, k));
    s4uWarmPauseUntil = Math.max(s4uWarmPauseUntil, now + ms);
  }
}
const inflight = new Map();   // chiave -> promessa in corso
function singleFlight(key, fn) {
  const cur = inflight.get(key);
  if (cur) return cur;
  const p = (async () => { try { return await fn(); } finally { inflight.delete(key); } })();
  inflight.set(key, p);
  return p;
}
function sendJSON(res, status, obj) {
  res.writeHead(status, Object.assign({}, CORS, {
    'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache',
  }));
  res.end(JSON.stringify(obj));
}

// --- cache in memoria -------------------------------------------------------
const gateCache = { clearance: '', until: 0 };
const feedsCache = new Map();   // channelId -> { feeds, t }
const ticketCache = new Map();  // ref -> { url, until }
const FEEDS_TTL = 60 * 1000;   // v10: era 120s
const TICKET_TTL = 100 * 1000;
// v10: cache playlist, grazia e memo 'nessun feed'
const S4U_PL_FRESH_MS = 1500;   // v15: era 3000 (segmenti s4u da 2s: il worker chiede ogni ~2s)
const S4U_PL_GRACE_MS = 20000;   // v15: era 60000 (playlist vecchia di 1 minuto = segmenti morti)
const s4uPlCache = new Map();      // channelId|sf -> { txt, base, playRef, t }
const feedsMissCache = new Map();  // channelId -> t ultimo 'nessun feed'
const FEEDS_MISS_TTL = 15000;
const DADDY_PL_FRESH_MS = 2500;
const DADDY_PL_GRACE_MS = 30000;
const daddyPlCache = new Map();    // id -> { txt, url, ref, t }
const NTV_PL_GRACE_MS = 15000;

// --- utility ----------------------------------------------------------------
const b64uToBytes = (s) => {
  s = String(s || '').replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return new Uint8Array(Buffer.from(s, 'base64'));
};
const bytesToB64u = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const bytesToHex = (b) => { let s = ''; for (const x of b) s += x.toString(16).padStart(2, '0'); return s; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function apiHeaders(playRef, extra) {
  return Object.assign({
    'User-Agent': UA, 'Accept': 'application/json',
    'Accept-Language': 'it-IT,it;q=0.9,en-US;q=0.8,en;q=0.7',
    'Referer': playRef, 'Origin': BASE,
    'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Site': 'same-origin',
    'sec-ch-ua': '"Chromium";v="124", "Not_A Brand";v="24", "Google Chrome";v="124"',
    'sec-ch-ua-mobile': '?0', 'sec-ch-ua-platform': '"Windows"',
  }, extra || {});
}
function edgeHeaders(playRef, extra) {
  return Object.assign({
    'User-Agent': UA, 'Accept': '*/*',
    'Accept-Language': 'it-IT,it;q=0.9,en-US;q=0.8,en;q=0.7',
    'Referer': playRef, 'Origin': BASE,
    'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Site': 'same-site',
  }, extra || {});
}

// --- gate (PBKDF2-SHA256 + HMAC, come il browser) ---------------------------
async function solvePow(salt, cost, max, prefix) {
  const pw = b64uToBytes(salt);
  const target = String(prefix || '').toLowerCase();
  const key = await crypto.subtle.importKey('raw', pw, 'PBKDF2', false, ['deriveBits']);
  for (let c = 0; c < max; c++) {
    const s4 = new Uint8Array(4);
    new DataView(s4.buffer).setUint32(0, c);
    const bits = new Uint8Array(await crypto.subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt: s4, iterations: cost }, key, 256));
    if (bytesToHex(bits.subarray(0, 16)) === target) return { c, key: bits };
  }
  return null;
}
function calc(seed, ops) {
  let n = seed >>> 0;
  for (const [op, r] of ops) {
    const rr = Number(r) >>> 0;
    if (op === 'x') n = (n ^ rr) >>> 0;
    else if (op === 'a') n = (n + rr) >>> 0;
    else if (op === 'm') n = Math.imul(n, rr | 1) >>> 0;
    else if (op === 'r') { const sh = rr & 31; if (sh) n = ((n << sh) | (n >>> (32 - sh))) >>> 0; }
  }
  return n;
}
async function earnGate(playRef) {
  const now = Date.now();
  if (gateCache.clearance && gateCache.until > now + 60 * 1000) return gateCache.clearance;
  let dbg = '';
  for (let t = 0; t < 3; t++) {
    if (t) await sleep(2500);
    try {
      const rc = await fetch(BASE + '/api/gate/challenge', {
        method: 'POST', headers: apiHeaders(playRef, { 'Content-Type': 'application/json' }), body: '{}',
        signal: AbortSignal.timeout(15000),
      });
      if (!rc.ok) { dbg += '|challenge HTTP ' + rc.status + ' ' + (await rc.text()).slice(0, 80); continue; }
      const d = (await rc.json()).data;
      if (!d || !d.salt || !d.prefix || !d.token) { dbg += '|challenge dati mancanti'; continue; }
      const t0 = Date.now();
      const sol = await solvePow(d.salt, d.cost || 1000, d.max || 400, d.prefix);
      if (!sol) { dbg += '|pow non risolto cost=' + d.cost + ' max=' + d.max; continue; }
      const lay = d.probe && d.probe.lay
        ? (d.probe.lay.w || 0) + 2 * (d.probe.lay.p || 0) + 2 * (d.probe.lay.b || 0) : 0;
      const sty = (d.probe && Array.isArray(d.probe.sty)) ? d.probe.sty.slice(0, 3) : [0, 0, 0];
      const cv = (d.probe && d.probe.calc) ? calc(d.probe.calc.seed || 0, d.probe.calc.ops || []) : 0;
      const msg = lay + '|' + sty[0] + ',' + sty[1] + ',' + sty[2] + '|' + cv + '|0';
      const hk = await crypto.subtle.importKey('raw', sol.key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const proof = new Uint8Array(await crypto.subtle.sign('HMAC', hk, new TextEncoder().encode(msg)));
      const ms = Math.max(120, (Date.now() - t0) + 60 + (sol.c % 200));
      const body = JSON.stringify({
        token: d.token, c: sol.c, key: bytesToB64u(sol.key), lay, sty, calc: cv, sig: 0, ms,
        proof: bytesToB64u(proof),
      });
      const rv = await fetch(BASE + '/api/gate/verify', {
        method: 'POST', headers: apiHeaders(playRef, { 'Content-Type': 'application/json' }), body,
        signal: AbortSignal.timeout(15000),
      });
      const vtxt = await rv.text();
      if (!rv.ok) { dbg += '|verify HTTP ' + rv.status + ' ' + vtxt.slice(0, 100); continue; }
      let vj = null; try { vj = JSON.parse(vtxt); } catch (e) { }
      const clearance = vj && vj.data && vj.data.clearance;
      if (!clearance) { dbg += '|verify senza clearance ' + vtxt.slice(0, 100); continue; }
      const ttl = (vj.data.ttl && vj.data.ttl > 60) ? vj.data.ttl : 1800;
      gateCache.clearance = clearance;
      gateCache.until = Date.now() + ttl * 1000;
      return clearance;
    } catch (e) { dbg += '|eccezione ' + (e && e.message ? e.message : String(e)); }
  }
  throw new Error('gate Sports4U non superato' + dbg);
}

// --- feed, watch, playlist --------------------------------------------------
async function getFeeds(channelId, noCache) {
  const now = Date.now();
  const e = feedsCache.get(channelId);
  if (!noCache && e && now - e.t < FEEDS_TTL) return e.feeds;
  // v2: single-flight: richieste parallele sullo stesso canale = 1 fetch
  return singleFlight('feeds:' + channelId, async () => {
    const e2 = feedsCache.get(channelId);
    if (!noCache && e2 && Date.now() - e2.t < FEEDS_TTL) return e2.feeds;
    // v10: un canale senza feed non viene richiesto a vuoto a ogni giro
    const miss = feedsMissCache.get(channelId);
    if (!noCache && miss && Date.now() - miss < FEEDS_MISS_TTL) {
      throw new Error('nessun feed Sports4U per ' + channelId + ' (nuovo controllo tra pochi secondi)');
    }
    const r = await fetch(BASE + '/api/streams/channels/' + encodeURIComponent(channelId) + '?lang=en&country=IT',
      { headers: { 'User-Agent': UA, 'Accept': 'application/json', 'Referer': BASE + '/', 'Origin': BASE }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) { if (r.status === 403 || r.status === 429) noteLimit(r.status, 'feeds ' + channelId); throw new Error('feed Sports4U HTTP ' + r.status); }
    const j = await r.json();
    const feeds = (j.data || []).filter((x) => x.ref).map((s) => ({
      ref: String(s.ref), streamId: String(s.streamId || ''), name: String(s.name || ''),
      quality: s.quality || '', hevc: !!s.hevc, health: (s.health && s.health.status) || 'unknown',
    }));
    if (!feeds.length) { feedsMissCache.set(channelId, Date.now()); throw new Error('nessun feed Sports4U per ' + channelId); }
    feedsMissCache.delete(channelId);
    feeds.sort((a, b) => feedRank(b) - feedRank(a));
    feedsCache.set(channelId, { feeds, t: Date.now() });
    return feeds;
  });
}
async function getTicket(feed, playRef, force) {
  const now = Date.now();
  const e = ticketCache.get(feed.ref);
  if (!force && e && e.until > now + 10000) return e.url;
  // v2: single-flight: il player chiede piu' segmenti in parallelo, ma serve
  // UN solo /api/watch per ref (la raffica alimenta il blocco anti-burst).
  return singleFlight('watch:' + feed.ref, async () => {
    const e2 = ticketCache.get(feed.ref);
    if (!force && e2 && e2.until > Date.now() + 10000) return e2.url;
    let r = await fetch(BASE + '/api/watch', {
      method: 'POST', headers: apiHeaders(playRef, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ ref: feed.ref, gate: await earnGate(playRef) }),
      signal: AbortSignal.timeout(15000),
    });
    // v2: 401 gate_required = clearance rifiutata: scarta e riguadagna (come
    // il browser e il worker), UNA volta.
    if (r.status === 401) {
      gateCache.clearance = ''; gateCache.until = 0;
      r = await fetch(BASE + '/api/watch', {
        method: 'POST', headers: apiHeaders(playRef, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ ref: feed.ref, gate: await earnGate(playRef) }),
        signal: AbortSignal.timeout(15000),
      });
    }
    // v10: 429 = troppe richieste (anti-burst): aspetta e riprova (max 2 volte)
    if (r.status === 429) noteLimit(429, 'watch ' + feed.ref);
    if (r.status === 403) noteLimit(403, 'watch ' + feed.ref);
    for (let a = 0; a < 2 && r.status === 429; a++) {
      await sleep(1500 + 500 * a);
      r = await fetch(BASE + '/api/watch', {
        method: 'POST', headers: apiHeaders(playRef, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ ref: feed.ref, gate: await earnGate(playRef) }),
        signal: AbortSignal.timeout(15000),
      });
      if (r.status === 429) noteLimit(429, 'watch ' + feed.ref);
      if (r.status === 403) noteLimit(403, 'watch ' + feed.ref);
    }
    if (!r.ok) throw new Error('watch Sports4U HTTP ' + r.status);
    const j = await r.json();
    const url = j && j.data && j.data.streamUrl;
    if (!url) throw new Error('watch Sports4U senza streamUrl');
    ticketCache.set(feed.ref, { url, until: Date.now() + TICKET_TTL });
    return url;
  });
}
function absEdge(raw) {
  if (/^https?:\/\//i.test(raw)) return [raw];
  const path = raw.startsWith('/') ? raw : '/' + raw;
  const out = [];
  for (let i = 1; i <= 10; i++) out.push('https://edge' + i + '.sports4u.st' + path);
  return out;
}
// v9: punteggio feed: health good, poi QUALITA' (uhd 60 / 1080p 50 / 720p 40 /
// hd 35 / raw 30 / altro 20), H264 nativo preferito SOLO a parita' (-2).
// Era -12: un feed 1080p H265 (48) finiva SOTTO un 720p H264 (40) e il 1080p
// spariva. Ora la qualita' vince e l'H265 finisce al fixer del PC (H264 uguale).
function feedRank(f) {
  return (f.health === 'good' ? 100 : 0)
    + (/uhd|2160/.test(String(f.quality)) ? 60 : /1080|fhd/.test(String(f.quality)) ? 50 :
       /720/.test(String(f.quality)) ? 40 : /\bhd\b/.test(String(f.quality)) ? 35 : /raw/.test(String(f.quality)) ? 30 : 20)
    + (f.hevc ? -2 : 0);
}
// v2: ?sf=N sceglie il feed N (come il worker); senza sf= si prende il feed
// SANO con la qualita' PIU' ALTA (v9: anche se H265 — il fixer del PC lo
// ridara' in H264 alla stessa risoluzione; prima si prendeva il primo H264
// = spesso 720p quando c'era il 1080p). Se il feed scelto e' 410 'provider
// ended' si prova il successivo (max 2).
function pickFeed(feeds, sfN) {
  if (sfN >= 1 && sfN <= feeds.length) return feeds[sfN - 1];
  const sani = feeds.filter((f) => !f.health || !/bad/i.test(f.health));
  const pool = (sani.length ? sani : feeds).slice().sort((a, b) => feedRank(b) - feedRank(a));
  return pool[0] || feeds[0];
}
// v10: la playlist s4u passa da cache (fresh 3s) + grazia (25s) + single-flight.
// force=true (warm loop) salta la cache 'fresh' e riaggiorna dalla fonte.
async function getPlaylist(channelId, sfN, force) {
  const key = String(channelId) + '|' + (sfN || 0);
  const cached = s4uPlCache.get(key);
  if (!force && cached && Date.now() - cached.t < S4U_PL_FRESH_MS) return { txt: cached.txt, base: cached.base, playRef: cached.playRef, cached: true };
  return singleFlight('s4upl:' + key, async () => {
    const c2 = s4uPlCache.get(key);
    if (!force && c2 && Date.now() - c2.t < S4U_PL_FRESH_MS) return { txt: c2.txt, base: c2.base, playRef: c2.playRef, cached: true };
    try {
      const res = await s4uFetchPlaylist(channelId, sfN);
      s4uPlCache.set(key, { txt: res.txt, base: res.base, playRef: res.playRef, t: Date.now() });
      if (s4uPlCache.size > 80) s4uPlCache.delete(s4uPlCache.keys().next().value);
      return res;
    } catch (e) {
      // v10: la fonte singhiozza ma la playlist recente e' ancora buona: servila
      const c3 = s4uPlCache.get(key);
      if (c3 && Date.now() - c3.t <= S4U_PL_GRACE_MS) {
        stats.grace++;
        return { txt: c3.txt, base: c3.base, playRef: c3.playRef, stale: true };
      }
      throw e;
    }
  });
}
async function s4uFetchPlaylist(channelId, sfN) {
  const deadline = Date.now() + 22000;   // v2: il worker aspetta max 25s
  const feeds = await getFeeds(channelId);
  const feed = pickFeed(feeds, sfN);
  // v10: tutti i feed (fino a 4), non solo 2
  const others = (sfN ? [] : feeds.filter((f) => f !== feed).slice(0, 3));
  let lastErr = '';
  // Il biglietto vale sull'edge indicato dall'URL restituito da watch: si prova
  // PRIMA quello, poi (se serve) gli altri edge. Sul 410 'provider ended' del
  // proprio edge si aspetta un attimo e si prende un biglietto nuovo: a volte
  // il provider riparte dopo pochi secondi (visto su Tennis e Max).
  for (const f of [feed].concat(others)) {
    const playRef = BASE + '/play/channel/' + encodeURIComponent(channelId) + '?copy=' + encodeURIComponent(f.streamId);
    for (let t = 0; t < 3; t++) {   // v10: 3 giri per feed (backoff 0/0,7/1,4s)
      if (Date.now() >= deadline) throw new Error('playlist Sports4U KO (tempo scaduto): ' + lastErr);
      if (t) await sleep(700 * t);
      let tk;
      try { tk = await getTicket(f, playRef, t > 0); }
      catch (e) { lastErr = e && e.message ? e.message : String(e); continue; }
      const cand = [tk].concat(absEdge(tk).filter((x) => x !== tk));
      let retry = false;
      for (const u of cand) {
        try {
          const r = await fetch(u, { headers: edgeHeaders(playRef), signal: AbortSignal.timeout(10000) });
          const txt = await r.text();
          if (r.ok && txt.includes('#EXTM3U')) return { txt, base: u, playRef };
          lastErr = 'HTTP ' + r.status + ' ' + txt.slice(0, 60).replace(/\s+/g, ' ');
          if (r.status === 403 || r.status === 429) noteLimit(r.status, 'playlist ' + channelId);
          if (r.status === 410) { retry = true; break; }   // v10: 'provider ended' = fonte, inutile provare gli altri edge: si riprova con un biglietto nuovo dopo l'attesa
          if (r.status === 403) { retry = true; continue; }   // v10: biglietto/edge rifiutato -> nuovo ticket
        } catch (e) { lastErr = e && e.message ? e.message : String(e); }
      }
      if (!retry) break;
    }
  }
  throw new Error('playlist Sports4U KO: ' + lastErr);
}

// --- DADDY (stesso IP per resolve, playlist e segmenti) ---------------------
const DADDY_WATCH_BASES = ['https://dlstreams.pk', 'https://thedaddy.pk', 'https://thedaddy.li'];
const DADDY_HOSTS = [
  'dembed.st','thedaddy.li','thedaddy.pk','wedd48c.top',
  'dlstreams.pk','reportswop.net','7odxv0l067ka.net',
  'daddylive.app','newkso.ru','enviromentalanimal.horse','soyspace.cyou',
  'ksohls.ru','iosplayer.ru','ilovetoplay.xyz','waterera.net',
  'livelive24.com','romponalis.st','hitsplay.fun','dvalna.ru','codepcplay.fun',
  'assetrage.net','tiestep.top','icelanders.st','epiembeds.online'
];
const daddyCache = new Map();   // id -> { url, ref, exp }
const daddyFail = new Map();   // id -> timestamp ultimo errore
const daddyFailTTL = 10 * 1000;
const DADDY_PL_ATTEMPTS = 3;    // v3: resolve+playlist, con re-resolve da zero
// v14.16b: traccia diagnostica per ?p=daddy&dbg=1&ch=<id>.
let daddyTrace = [];
function dt(msg) { if (daddyTrace.length < 120) daddyTrace.push(String(msg)); }

function daddyHostOk(host) {
  const h = String(host || '').toLowerCase();
  return DADDY_HOSTS.some((d) => h === d || h.endsWith('.' + d));
}
// v14.16: l'embed reportswop rifiuta Chrome/124 Windows (403): per Daddy usa Chrome 138.
const DADDY_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36';
function daddyNavHeaders(ref) {
  return {
    'User-Agent': DADDY_UA,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'it-IT,it;q=0.9,en-US;q=0.8,en;q=0.7',
    'Referer': ref,
    'Sec-Fetch-Dest': 'iframe', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'cross-site',
    'Upgrade-Insecure-Requests': '1'
  };
}
function daddyFetchHeaders(ref) {
  return {
    'User-Agent': DADDY_UA,
    'Accept': '*/*',
    'Accept-Language': 'it-IT,it;q=0.9,en-US;q=0.8,en;q=0.7',
    'Referer': ref,
    'Origin': ref.replace(/\/$/, ''),
    'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Site': 'cross-site',
    'Upgrade-Insecure-Requests': '1'
  };
}
function daddyFindM3u8(html) {
  const s = String(html || '').replace(/\\\//g, '/');
  const srcM = s.match(/(?:const|var|let)\s+SRC\s*=\s*["']([^"']+\.m3u8[^"']*)["']/i);
  if (srcM && /^https?:\/\//i.test(srcM[1])) return srcM[1].trim();
  const m = s.match(/https?:\/\/[^"'\s<>]+?\.m3u8[^"'\s<>]*/i);
  return m ? m[0].trim() : null;
}
// v14.16: decodifica window._econfig (4 parti, riordino [2,0,3,1],
// togli il 4o carattere di ogni parte, base64 -> JSON).
function econfigDecode(enc) {
  try {
    const s = Buffer.from(String(enc), 'base64').toString('latin1');
    const n = 4, order = [2, 0, 3, 1], cl = Math.ceil(s.length / n);
    const parts = [];
    for (let i = 0; i < n; i++) parts.push(s.slice(i * cl, (i + 1) * cl));
    const arr = new Array(n);
    for (let i = 0; i < n; i++) {
      const a = parts[i].slice(0, 3) + parts[i].slice(4);
      arr[order[i]] = Buffer.from(a, 'base64').toString('latin1');
    }
    const joined = arr.join('');
    let cfg = null;
    try { cfg = JSON.parse(joined); }
    catch (e1) { cfg = JSON.parse(Buffer.from(joined, 'base64').toString('utf8')); }
    const u = cfg.stream_url || cfg.stream_url_nop2p || cfg.url_nop2p || '';
    return /^https?:\/\//i.test(u) ? u.trim() : null;
  } catch (e) { return null; }
}
// v14.16: PLAYER 2 (cast) di Daddy -> iframe embed -> _econfig -> HLS.
// I segmenti richiedono il Referer dell'embed (es. https://reportswop.net/).
async function daddyPlayer2(id) {
  const now = Date.now();
  for (const base of DADDY_WATCH_BASES) {
    try {
      const r = await fetch(base + '/watch.php?id=' + id, { headers: daddyNavHeaders(base + '/'), redirect: 'follow', signal: AbortSignal.timeout(10000) });
      dt('watch ' + base + ' -> HTTP ' + r.status + ' ' + (r.url || ''));
      if (!r.ok) continue;
      const html = await r.text();
      let origin = base;
      try { if (r.url) origin = new URL(r.url).origin; } catch (e) {}
      const list = [];
      for (const m of html.matchAll(/data-url=["']([^"']+)["']/gi)) list.push(m[1]);
      const p2 = list.find((u) => /\/cast\/stream-\d+\.php/i.test(u)) || (origin + '/cast/stream-' + id + '.php');
      const pageUrl = /^https?:/i.test(p2) ? p2 : origin + (p2.startsWith('/') ? p2 : '/' + p2);
      const pr = await fetch(pageUrl, { headers: daddyNavHeaders(base + '/'), signal: AbortSignal.timeout(10000) });
      dt('cast ' + pageUrl + ' -> HTTP ' + pr.status);
      if (!pr.ok) continue;
      const ph = await pr.text();
      const ifm = ph.match(/<iframe[^>]+src=["']([^"']+)["']/i);
      if (!ifm) { dt('iframe non trovato (' + ph.length + ' byte)'); continue; }
      let iu = ifm[1];
      if (iu.startsWith('//')) iu = 'https:' + iu;
      else if (iu.startsWith('/')) iu = origin + iu;
      if (!/^https?:/i.test(iu)) { dt('iframe url non valido: ' + iu.slice(0, 90)); continue; }
      const ir = await fetch(iu, { headers: daddyNavHeaders(pageUrl), signal: AbortSignal.timeout(10000) });
      dt('embed ' + iu.slice(0, 100) + ' -> HTTP ' + ir.status);
      if (!ir.ok) continue;
      const ih = await ir.text();
      const em = ih.match(/window\._econfig\s*=\s*["']([^"']+)["']/);
      if (!em) { dt('_econfig assente (' + ih.length + ' byte)'); continue; }
      const url = econfigDecode(em[1]);
      if (!url) { dt('_econfig non decodificata'); continue; }
      dt('m3u8 ' + url.slice(0, 100));
      let ref = origin + '/';
      try { ref = new URL(iu).origin + '/'; } catch (e) {}
      return { url, ref, exp: now + 10 * 60 * 1000 };
    } catch (e) {
      dt('errore ' + base + ': ' + (e && e.message ? e.message : String(e)));
    }
  }
  return null;
}
async function resolveDaddy(id) {
  const now = Date.now();
  const c = daddyCache.get(id);
  if (c && c.exp > now) return c;
  if (now - (daddyFail.get(id) || 0) < daddyFailTTL) throw new Error('daddy risoluzione in pausa dopo errore');
  // v2: single-flight: richieste parallele dello stesso canale = una sola
  // catena di pagine watch/cast/embed verso Daddy.
  return singleFlight('daddy:' + id, async () => {
    const c2 = daddyCache.get(id);
    if (c2 && c2.exp > Date.now()) return c2;
    // v14.16: player 2 (cast/_econfig), unica via Daddy senza Turnstile.
    const cand = await daddyPlayer2(id);
    if (!cand) {
      daddyFail.set(id, Date.now());
      throw new Error('player 2 daddy non trovato per il canale ' + id);
    }
    try {
      await fetchDaddyPlaylist(cand.url, cand.ref);
    } catch (e) {
      daddyFail.set(id, Date.now());
      throw new Error('player 2 daddy KO: ' + (e && e.message ? e.message : String(e)));
    }
    daddyCache.set(id, cand);
    return cand;
  });
}
async function fetchDaddyPlaylist(url, ref) {
  const r = await fetch(url, { headers: daddyFetchHeaders(ref), signal: AbortSignal.timeout(12000) });
  const txt = await r.text();
  if (!r.ok || !txt.includes('#EXTM3U')) throw new Error('playlist daddy HTTP ' + r.status + ' ' + txt.slice(0, 60).replace(/\s+/g, ' '));
  if (/#EXT-X-STREAM-INF/i.test(txt)) {
    // v9: si tiene la variante PIU' ALTA (per risoluzione, o banda se manca la
    // risoluzione), anche se H265: il fixer del PC la ridara' in H264 alla
    // stessa qualita'. H264 nativo solo se e' almeno alto quanto il migliore.
    // (v6: prima si prendeva la PRIMA H264 in lista = spesso 720p o meno.)
    const lines = txt.split(/\r?\n/);
    const variants = [];
    let pending = null;
    for (const raw of lines) {
      const l = raw.trim();
      if (!l) continue;
      if (l.startsWith('#EXT-X-STREAM-INF')) { pending = l; continue; }
      if (l.startsWith('#')) continue;
      if (pending != null) {
        variants.push({ uri: l, line: pending, hevc: /(hevc|hvc1|hev1|h265|dvh)/i.test(pending) });
        pending = null;
      }
    }
    if (variants.length) {
      const qOf = (v) => { const rm = v.line.match(/RESOLUTION=(\d+)x(\d+)/);
        if (rm) return parseInt(rm[1], 10) * parseInt(rm[2], 10);
        const bw = v.line.match(/BANDWIDTH=(\d+)/); return bw ? parseInt(bw[1], 10) : 0; };
      const best = Math.max.apply(null, variants.map(qOf));
      const pick = variants.find((v) => !v.hevc && qOf(v) >= best)
        || variants.find((v) => qOf(v) === best)
        || variants[0];
      let abs; try { abs = new URL(pick.uri, url).toString(); } catch (e) { return { txt, url, ref }; }
      return fetchDaddyPlaylist(abs, ref);
    }
  }
  return { txt, url, ref };
}
// v14.16c: toglie dalla playlist i segmenti scaduti (403/404/410). Alcuni
// canali Daddy lasciano in lista pezzi vecchi che il player non carica e
// cosi' il video non parte (es. 869).
// v2: i verdetti probe restano validi PROBE_TTL (gli URL dei segmenti sono gli
// stessi tra una playlist e l'altra: si controllano solo i pezzi nuovi, ~2 per
// aggiornamento invece di tutti) e una prune senza caduti salta la successiva
// entro PRUNE_CLEAN_TTL.
const probeVerdicts = new Map();   // absUrl -> {ok, t}
const PROBE_TTL = 45 * 1000;
const pruneCleanAt = new Map();    // channelId -> t ultima prune pulita
const PRUNE_CLEAN_TTL = 30 * 1000;
const pruneStat = { runs: 0, dropped: 0, probes: 0, probeCached: 0, skipped: 0 };
async function probeSeg(u, url, ref) {
  let abs; try { abs = new URL(u, url).toString(); } catch (e) { return true; }
  const now = Date.now();
  const c = probeVerdicts.get(abs);
  if (c && now - c.t < PROBE_TTL) { pruneStat.probeCached++; return c.ok; }
  pruneStat.probes++;
  let ok = true;
  try {
    const r = await fetch(abs, {
      headers: Object.assign(daddyFetchHeaders(ref), { Range: 'bytes=0-0' }),
      signal: AbortSignal.timeout(3500),   // v5: era 6s. Il worker v17 rivalida in linea:
                                           // la prune non puo' trattenere la playlist per 6s
    });
    try { if (r.body) await r.body.cancel(); } catch (e) {}
    ok = r.status !== 403 && r.status !== 404 && r.status !== 410;
  } catch (e) { ok = true; }
  probeVerdicts.set(abs, { ok, t: Date.now() });
  if (probeVerdicts.size > 500) {
    const ks = Array.from(probeVerdicts.keys());
    for (let i = 0; i < ks.length - 250; i++) probeVerdicts.delete(ks[i]);
  }
  return ok;
}
async function pruneDaddyPlaylist(txt, url, ref, id) {
  const lines = txt.split(/\r?\n/);
  const headerRe = /^#(EXTM3U|EXT-X-(VERSION|MEDIA-SEQUENCE|TARGETDURATION|PLAYLIST-TYPE|INDEPENDENT-SEGMENTS|ALLOW-CACHE|START|DISCONTINUITY-SEQUENCE))/i;
  const head = [];
  const entries = [];
  let pre = [];
  let cur = null;
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (t.startsWith('#')) {
      if (!cur) {
        if (!entries.length && pre.length === 0 && headerRe.test(t)) head.push(t);
        else if (!cur && !/^#EXTINF/i.test(t)) pre.push(t);
        else cur = { pre, tags: [t], uri: null };
      } else {
        cur.tags.push(t);
      }
    } else {
      if (!cur) cur = { pre, tags: [], uri: null };
      cur.uri = t;
      entries.push(cur);
      pre = [];
      cur = null;
    }
  }
  if (!entries.length) return { txt, dropped: 0 };
  pruneStat.runs++;
  if (id && Date.now() - (pruneCleanAt.get(id) || 0) < PRUNE_CLEAN_TTL) {
    pruneStat.skipped++;
    return { txt, dropped: 0 };
  }
  const oks = await Promise.all(entries.map((e) => probeSeg(e.uri, url, ref)));
  const keep = entries.filter((e, i) => oks[i]);
  const dropped = entries.length - keep.length;
  if (!dropped || !keep.length) {
    if (!dropped && id) pruneCleanAt.set(id, Date.now());   // pulita: la prossima entro 30s si salta
    return { txt, dropped: 0 };
  }
  pruneStat.dropped += dropped;
  if (id) pruneCleanAt.delete(id);   // c'erano caduti: la prossima prune controlla davvero
  // media sequence: scala del numero di pezzi tolti in testa
  const firstKept = oks.findIndex((ok) => ok);
  const seqLine = head.findIndex((h) => /^#EXT-X-MEDIA-SEQUENCE:/i.test(h));
  if (seqLine >= 0) {
    const n = parseInt(head[seqLine].split(':')[1], 10);
    if (Number.isFinite(n)) head[seqLine] = '#EXT-X-MEDIA-SEQUENCE:' + (n + firstKept);
  }
  let first = true;
  const out = head.slice();
  for (const e of keep) {
    for (const p of e.pre) {
      if (first && /^#EXT-X-DISCONTINUITY$/i.test(p.trim())) continue;
      out.push(p);
    }
    for (const t of e.tags) out.push(t);
    out.push(e.uri);
    first = false;
  }
  return { txt: out.join('\n') + '\n', dropped };
}
// v10: cache (fresh 2,5s) + grazia (30s) + single-flight per la playlist daddy.
// force=true (warm loop) salta la cache 'fresh' e riaggiorna dalla fonte.
async function getDaddyPlaylist(channelId, force) {
  const id = String(channelId);
  const cached = daddyPlCache.get(id);
  if (!force && cached && Date.now() - cached.t < DADDY_PL_FRESH_MS) return { txt: cached.txt, url: cached.url, ref: cached.ref, cached: true };
  return singleFlight('daddypl:' + id, async () => {
    const c2 = daddyPlCache.get(id);
    if (!force && c2 && Date.now() - c2.t < DADDY_PL_FRESH_MS) return { txt: c2.txt, url: c2.url, ref: c2.ref, cached: true };
    try {
      const res = await daddyFetchPlaylistRetry(id);
      daddyPlCache.set(id, { txt: res.txt, url: res.url, ref: res.ref, t: Date.now() });
      if (daddyPlCache.size > 80) daddyPlCache.delete(daddyPlCache.keys().next().value);
      return res;
    } catch (e) {
      const c3 = daddyPlCache.get(id);
      if (c3 && Date.now() - c3.t <= DADDY_PL_GRACE_MS) {
        stats.grace++;
        return { txt: c3.txt, url: c3.url, ref: c3.ref, stale: true };
      }
      throw e;
    }
  });
}
async function daddyFetchPlaylistRetry(channelId) {
  const id = String(channelId);
  // v3: single-flight + cache daddy scartata quando l'URL risolto muore
  // (403/404/410). Su caduta playlist si ri-risolve da ZERO (nuovo edge +
  // nuovo token ?s=) fino a DADDY_PL_ATTEMPTS volte con backoff: il token
  // e' legato all'IP che ha aperto l'embed, quindi un re-resolve dallo
  // STESSO IP fisso del ponte guarisce quasi sempre.
  let lastErr = null;
  for (let t = 0; t < DADDY_PL_ATTEMPTS; t++) {
    if (t) await sleep(1200);
    let ent;
    try {
      ent = await resolveDaddy(id);
    } catch (e) {
      lastErr = e;
      daddyCache.delete(id); daddyFail.delete(id);
      continue;
    }
    try {
      return await fetchDaddyPlaylist(ent.url, ent.ref);
    } catch (e) {
      lastErr = e;
      daddyCache.delete(id); daddyFail.delete(id);   // URL morto: forza re-resolve
    }
  }
  throw new Error('daddy playlist KO dopo ' + DADDY_PL_ATTEMPTS + ' tentativi: ' + (lastErr && lastErr.message ? lastErr.message : String(lastErr)));
}

// --- NTV (IP fisso per il resolve; segmenti gia' diretti) ------------------
// L'API https://chat.cfbu247.sbs/api/resolve-dlstream/<id> conta gli switch
// canale PER IP: raffiche di ~10 switch -> 429 'too many channel switches'
// -> 403 'temporarily banned' (verificato 19/12/2026). Dal ponte l'IP e'
// fisso e gli switch sono pochissimi (cache 30' + single-flight), con
// THROTTLE (min 3s tra switch) per non incendiarli comunque. La playlist ha
// i segmenti GIA' DIRETTI su chunk.tvnow247.today: il token nell'URL li
// autorizza senza referer ne' IP fisso -> il ponte NON li proxia.
const NTV_API = 'https://chat.cfbu247.sbs/api/resolve-dlstream/';
const NTV_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const ntvTokenCache = new Map();   // id -> { m3u8, ref, t }
const NTV_TOKEN_TTL = 30 * 60 * 1000;
const ntvPlCache = new Map();      // id -> { txt, t }
const NTV_PL_SWR = 2000;           // v5: era 5s. Il worker v17 rivalida in linea a ogni ciclo
                                   // del player: playlist del ponte stantie = delay. 2s = fresca
                                   // sempre, con il single-flight che protegge la fonte.
// v4: gap switch 5s (era 3s) e coda fino a 12s: i ban 'too many channel
// switches' arrivavano gia' con l'uso normale (raffica di zapping)
const NTV_SWITCH_GAP = 5000;        // min 5s tra due switch canale
const NTV_SWITCH_QUEUE_MAX = 12000; // coda switch oltre 12s = rifiuto
// v4: BACKOFF ESPOENZIALE sul ban. Il 30s fisso teneva l'IP Hostless in un
// loop di ban (12 ban di fila il 19/12/2026: ogni risoluzione dopo la pausa
// ribannava subito). Ora: 30s -> 2m -> 5m -> 10m (tetto). Il contatore si
// azzera dopo 10 minuti dall'ultimo ban senza nuovi ban.
const NTV_BAN_STEPS = [30, 120, 300, 600];
const ntvStats = { resolve: 0, err: 0, ban: 0, throttled: 0, pl: 0 };
let ntvBanUntil = 0;                // pausa globale dopo 'temporarily banned'
let ntvBanCount = 0;                // ban consecutivi (per il backoff)
let ntvLastBanAt = 0;
let ntvNextSwitch = 0;
function ntvBanWaitMs() {
  const i = Math.min(ntvBanCount - 1, NTV_BAN_STEPS.length - 1);
  return NTV_BAN_STEPS[Math.max(0, i)] * 1000;
}
function ntvSwitchSlot() {
  // sincrona: nessuna race tra chiamate concorrenti. Coda oltre 12s = rifiuto
  const waitMs = Math.max(0, ntvNextSwitch - Date.now());
  if (waitMs > NTV_SWITCH_QUEUE_MAX) { ntvStats.throttled++; return null; }
  ntvNextSwitch = Math.max(Date.now(), ntvNextSwitch) + NTV_SWITCH_GAP;
  return waitMs;
}
async function ntvResolve(id) {
  const c = ntvTokenCache.get(id);
  if (c && Date.now() - c.t < NTV_TOKEN_TTL) return c;
  return singleFlight('ntvres:' + id, async () => {
    const c2 = ntvTokenCache.get(id);
    if (c2 && Date.now() - c2.t < NTV_TOKEN_TTL) return c2;
    if (Date.now() < ntvBanUntil) throw new Error('ntv in pausa ban: riprova tra ' + Math.ceil((ntvBanUntil - Date.now()) / 1000) + 's');
    const gap = ntvSwitchSlot();
    if (gap === null) throw new Error('ntv coda switch piena (troppi canali diversi in fretta)');
    if (gap) await sleep(gap);
    ntvStats.resolve++;
    let lastErr = '';
    for (let t = 0; t < 2; t++) {
      if (t) await sleep(2500);
      try {
        const r = await fetch(NTV_API + id, {
          headers: {
            'User-Agent': NTV_UA, 'Accept': '*/*',
            'Accept-Language': 'it-IT,it;q=0.9,en-US;q=0.8,en;q=0.7',
            'Referer': 'https://tvnow247.today/', 'Origin': 'https://tvnow247.today',
            'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Site': 'cross-site'
          },
          signal: AbortSignal.timeout(12000),
        });
        const body = await r.text();
        if (!r.ok) {
          let msg = ''; try { msg = (JSON.parse(body) || {}).error || ''; } catch (e) {}
          lastErr = 'HTTP ' + r.status + (msg ? ' (' + msg + ')' : '');
          if (r.status === 403 && /banned/i.test(msg)) {
            // v4: backoff esponenziale invece del 30s fisso
            ntvBanCount = Math.min(ntvBanCount + 1, NTV_BAN_STEPS.length + 4);
            ntvLastBanAt = Date.now();
            const waitMs = ntvBanWaitMs();
            ntvBanUntil = Date.now() + waitMs; ntvStats.ban++;
            throw new Error('ntv temporarily banned: pausa ' + Math.round(waitMs / 1000) + 's (ban consecutivi: ' + ntvBanCount + ')');
          }
          if (r.status === 429 || r.status >= 500) continue;   // un retry
          throw new Error('ntv resolve ' + lastErr);
        }
        const j = JSON.parse(body);
        const m3u8 = j.m3u8 || j.proxyPlaylistUrl || j.proxyPlayerUrl;
        if (!m3u8) { lastErr = 'risposta senza m3u8'; continue; }
        const ent = { m3u8: String(m3u8), ref: j.referer || 'https://tvnow247.today/', t: Date.now() };
        ntvTokenCache.set(id, ent);
        if (ntvTokenCache.size > 60) ntvTokenCache.delete(ntvTokenCache.keys().next().value);
        // v4: risoluzione riuscita -> il backoff si scarica gradualmente
        if (ntvBanCount > 0 && Date.now() - ntvLastBanAt > 10 * 60 * 1000) ntvBanCount = 0;
        return ent;
      } catch (e) {
        const m = String(e && e.message ? e.message : e);
        if (/banned|coda/.test(m)) throw e;
        lastErr = m;
      }
    }
    ntvStats.err++;
    throw new Error('ntv resolve KO: ' + lastErr);
  });
}
async function ntvPlaylist(id, force) {
  const cached = ntvPlCache.get(id);
  if (!force && cached && Date.now() - cached.t < NTV_PL_SWR) return cached.txt;
  return singleFlight('ntvpl:' + id, async () => {
    const c2 = ntvPlCache.get(id);
    if (!force && c2 && Date.now() - c2.t < NTV_PL_SWR) return c2.txt;
    try {
      const ent = await ntvResolve(id);
      const r = await fetch(ent.m3u8, {
        headers: {
          'User-Agent': NTV_UA, 'Accept': '*/*',
          'Accept-Language': 'it-IT,it;q=0.9',
          'Referer': ent.ref, 'Origin': ent.ref.replace(/\/$/, ''),
          'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Mode': 'cors'
        },
        signal: AbortSignal.timeout(12000),
      });
      const txt = await r.text();
      if (!r.ok || !txt.includes('#EXTM3U')) {
        ntvTokenCache.delete(id);   // token sporco: al prossimo giro re-risolve
        throw new Error('ntv playlist HTTP ' + r.status + ' ' + txt.slice(0, 60).replace(/\s+/g, ' '));
      }
      ntvStats.pl++;
      ntvPlCache.set(id, { txt, t: Date.now() });
      if (ntvPlCache.size > 60) ntvPlCache.delete(ntvPlCache.keys().next().value);
      return txt;
    } catch (e) {
      // v10: fonte singhiozza ma playlist recente ancora buona: servila
      const c3 = ntvPlCache.get(id);
      if (c3 && Date.now() - c3.t <= NTV_PL_GRACE_MS) { stats.grace++; return c3.txt; }
      throw e;
    }
  });
}

// --- v10: WARM LOOP (canali usati di recente) -------------------------------
// Un canale che 'a volte va e a volte no' torna su da solo: il giro warm lo
// riprova in background ogni 15s e, appena risponde, la playlist calda resta
// in cache (fino alla grazia). Il player non paga i tentativi a vuoto.
// v11: i canali s4u del worker sono TUTTI in lista fissa e si aggiornano a
// giro (WARM_S4U_BATCH per giro, default 5): 14 canali = giro completo 45s.
const WARM_ON = String(process.env.WARM || '1') !== '0';
// v14: WARM LEGGERO. Era 5 canali s4u ogni 15s = 20 richieste/min a sports4u,
// che lo bloccava (403/429) e bloccava anche il ponte per i player. Ora 2
// canali ogni 30s = 4 richieste/min; il giro completo resta ok (7 min).
const WARM_INTERVAL_MS = Math.max(5, parseInt(process.env.WARM_INTERVAL_S || '30', 10) || 30) * 1000;
const WARM_WINDOW_MS = 3 * 60 * 1000;
const WARM_EXTRA = String(process.env.WARM_CHANNELS || '').split(',').map((x) => x.trim()).filter(Boolean);
// v11: i 14 canali che il worker usa via s4u di default (prov:'s4u' in
// resolvers v2.24). Env WARM_S4U_CHANNELS li sostituisce (virgola).
const WARM_S4U_FIXED = String(process.env.WARM_S4U_CHANNELS || '').trim()
  ? String(process.env.WARM_S4U_CHANNELS).split(',').map((x) => x.trim()).filter(Boolean)
  : ['SkySport24.it', 'SkySportMotoGP.it', 'SkyCinemaUno.it', 'SkyCinemaAction.it', 'SkyCinemaComedy.it',
     'SkyCinemaRomance.it', 'SkyCinemaSuspense.it', 'SkyAtlantic.it', 'SkyUno.it', 'SkyArte.it',
     'Rai5.it', 'RaiNews24.it', 'Italia1.it', 'Nove.it'];
const WARM_S4U_BATCH = Math.min(20, Math.max(1, parseInt(process.env.WARM_S4U_BATCH || '2', 10) || 2));
let warmS4uCursor = 0;
const recentCh = new Map();   // 'prov|id' -> ultimo uso
const warmStat = { runs: 0, ok: 0, ko: 0, last: '', lastAt: 0 };
let warmRunning = false;
function markRecent(prov, id) {
  if (!prov || !id) return;
  recentCh.set(prov + '|' + String(id), Date.now());
  if (recentCh.size > 200) {
    const now = Date.now();
    for (const [kk, t] of recentCh) if (now - t > WARM_WINDOW_MS) recentCh.delete(kk);
  }
}
async function warmOnce() {
  warmStat.runs++;
  const now = Date.now();
  const byProv = { s4u: [], daddy: [], ntv: [] };
  for (const [k, t] of recentCh) {
    if (now - t > WARM_WINDOW_MS) { recentCh.delete(k); continue; }
    const i = k.indexOf('|'); const prov = k.slice(0, i), id = k.slice(i + 1);
    if (byProv[prov]) byProv[prov].push({ id, t });
  }
  for (const x of WARM_EXTRA) {
    const i = x.indexOf(':'); if (i < 1) continue;
    const prov = x.slice(0, i), id = x.slice(i + 1).trim();
    if (byProv[prov] && id && !byProv[prov].some((y) => y.id === id)) byProv[prov].push({ id, t: 0 });
  }
  for (const prov of ['s4u', 'daddy', 'ntv']) byProv[prov].sort((a, b) => b.t - a.t);
  const jobs = [];
  // v11: s4u = lista fissa del worker a giro + canali s4u usati ma non in lista.
  // Se s4u ha dato 429 da poco il warm s4u si ferma per la pausa (60s).
  if (now >= s4uWarmPauseUntil) {
    const s4uPool = [];
    const seen = new Set();
    for (const id of WARM_S4U_FIXED) if (id && !seen.has(id)) { seen.add(id); s4uPool.push(id); }
    for (const x of byProv.s4u) if (x.id && !seen.has(x.id)) { seen.add(x.id); s4uPool.push(x.id); }
    const nS4u = Math.min(WARM_S4U_BATCH, s4uPool.length);
    for (let k = 0; k < nS4u; k++) {
      const id = s4uPool[(warmS4uCursor + k) % s4uPool.length];
      jobs.push(['s4u', id, () => getPlaylist(id, 0, true)]);
    }
    if (s4uPool.length) warmS4uCursor = (warmS4uCursor + nS4u) % s4uPool.length;
  }
  for (const x of byProv.daddy.slice(0, 3)) jobs.push(['daddy', x.id, () => getDaddyPlaylist(x.id, true)]);
  for (const x of byProv.ntv.slice(0, 2)) jobs.push(['ntv', x.id, () => ntvPlaylist(x.id, true)]);
  if (!jobs.length) return;
  await Promise.all(jobs.map(([prov, id, fn]) => fn().then(() => {
    warmStat.ok++; if (prov === 's4u') noteWarmS4u(true);
  }).catch((e) => {
    const emsg = (e && e.message ? e.message : String(e)).slice(0, 140);
    warmStat.ko++; warmStat.last = prov + ' ' + id + ': ' + emsg; warmStat.lastAt = Date.now();
    if (prov === 's4u') noteWarmS4u(false, emsg);
  })));
}

// --- server -----------------------------------------------------------------
function sendText(res, status, text, headers) {
  res.writeHead(status, Object.assign({}, CORS, headers || {}, {
    'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache',
  }));
  res.end(text);
}
// v2: streaming del segmento (pipe) invece del buffer intero: primo byte al
// player prima e memoria costante anche sui pezzi da 13 MB. Timeout 30s e
// abort dell'upstream se il client chiude la connessione a meta'.
async function serveSeg(req, res, url, headers) {
  // v9: 'Range: bytes=0-' (aperto da zero) = il player vuole TUTTO il pezzo:
  // si chiede l'intero 200 all'upstream (lecito, RFC 7233) cosi' il pezzo puo'
  // passare dal fixer. Prima un 'bytes=0-' saltava la conversione e le app TV
  // ricevevano l'H265 tale e quale. Un range VERO (bytes=1000-) resta tale
  // (un 206 parziale non e' convertibile).
  const rangeFull = headers && headers.Range && /^bytes=0-\s*$/i.test(String(headers.Range));
  if (rangeFull) delete headers.Range;
  const clientRange = rangeFull ? '' : String(req.headers.range || '');
  const ac = new AbortController();
  let clientGone = false;
  const onGone = () => { clientGone = true; try { ac.abort(); } catch (e) {} };
  res.on('close', onGone);
  // v6: TIMEOUT IDLE-BASED. Prima: timer FISSO di 30s che abortiva anche i
  // segmenti grandi ma lenti a meta' corpo (13MB a 400KB/s = 33s) = pezzo
  // troncato = mini-scatti. Ora: 30s per gli header, poi si abortisce SOLO
  // se non arrivano byte per 15s (ogni chunk riarma il timer), tetto
  // totale 90s. Un pezzo che scorre, per quanto lento, non viene tagliato.
  const t0Seg = Date.now();
  const SEG_TOTAL_MS = 90000, SEG_IDLE_MS = 15000, SEG_HDR_MS = 30000;
  let timer = setTimeout(() => { try { ac.abort(); } catch (e) {} }, SEG_HDR_MS);
  const armIdle = () => {
    clearTimeout(timer);
    if (Date.now() - t0Seg >= SEG_TOTAL_MS) { try { ac.abort(); } catch (e) {} return; }
    timer = setTimeout(() => { try { ac.abort(); } catch (e) {} }, SEG_IDLE_MS);
  };
  try {
    const up = await fetch(url, { headers, signal: ac.signal });
    const h = Object.assign({}, CORS);
    h['content-type'] = up.headers.get('content-type') || 'video/mp2t';
    const len = up.headers.get('content-length');
    if (len) h['content-length'] = len;
    const cr = up.headers.get('content-range');
    if (cr) h['content-range'] = cr;
    h['accept-ranges'] = 'bytes';
    h['cache-control'] = 'no-cache';
    h['x-ponte'] = PONTE_VER;
    // v7: FIXER H264 (solo se configurato). Si sbirciano i primi 128KB: se il
    // codec e' H265 il pezzo intero va al riparatore locale e torna H264;
    // se e' H264 (il caso normale) si serve in streaming come sempre. Fixer
    // offline -> originale + 60s di pausa.
    if (FIX_URL && FIX_TOKEN && up.status === 200 && up.body && !clientRange
        && Date.now() > fixDeadUntil && parseInt(len || '0', 10) <= FIXER_MAX_IN) {
      try {
        const rd = up.body.getReader();
        const heads = []; let hn = 0;
        while (hn < 131072) {
          const { done, value } = await rd.read();
          if (done) break;
          heads.push(Buffer.from(value)); hn += value.length;
        }
        const headBuf = Buffer.concat(heads);
        const codec = headBuf.length >= 188 ? tsParseVideoCodec(headBuf) : 'unknown';
        if (codec === 'h265' || codec === 'both') {
          const rest = []; let rn = 0;
          while (true) {
            const { done, value } = await rd.read();
            if (done) break;
            rest.push(Buffer.from(value)); rn += value.length;
            if (rn > FIXER_MAX_IN) { try { rd.cancel(); } catch (e) {} break; }
          }
          const whole = Buffer.concat([headBuf].concat(rest));
          fixStat.sent++;
          let outBuf = null;
          let noFix = false;   // v8: 413/422 = pezzo non trattabile, NON e' un guasto del PC
          try {
            const fr = await fetch(FIX_URL + '/fix?mode=auto', {
              method: 'POST',
              headers: { 'x-fixer-token': FIX_TOKEN, 'content-type': 'video/mp2t' },
              body: whole, signal: AbortSignal.timeout(32000),
            });
            if (fr.status === 413 || fr.status === 422) noFix = true;
            else if (fr.ok) {
              const b = Buffer.from(await fr.arrayBuffer());
              if (b.length >= 188 && b[0] === 0x47) outBuf = b;
            }
          } catch (e) {}
          if (outBuf) {
            fixStat.fixed++;
            stats.seg++; stats.segBytes += whole.length;
            h['content-length'] = String(outBuf.length);
            h['x-fixer'] = 'h264';
            res.writeHead(200, h);
            res.end(outBuf);
            return;
          }
          fixStat.fail++;
          // v8: pausa SOLO per KO vero (rete/5xx/timeout = PC spento o tunnel
          // giu'); 413/422 (pezzo troppo grande / senza video) non avvelenano
          // la pausa: il pezzo dopo riprova subito.
          if (!noFix) fixDeadUntil = Date.now() + 45000;
          stats.seg++; stats.segBytes += whole.length;
          h['content-length'] = String(whole.length);
          res.writeHead(up.status, h);
          res.end(whole);
          return;
        }
        // H264 sano (o codec ignoto): streaming come sempre, prima i byte gia' letti
        stats.seg++;
        res.writeHead(up.status, h);
        if (headBuf.length) { try { res.write(headBuf); } catch (e) {} }
        let bytes = headBuf.length;
        await new Promise((resolve) => {
          armIdle();
          (async () => {
            try {
              while (!clientGone) {
                const { done, value } = await rd.read();
                if (done) break;
                armIdle();
                const c = Buffer.from(value);
                bytes += c.length;
                if (!res.write(c)) await new Promise((w) => res.once('drain', w));
              }
            } catch (e) {}
            try { res.end(); } catch (e) {}
            resolve();
          })();
        });
        stats.segBytes += bytes;
        return;
      } catch (e) {
        // peek fallita: il reader blocca il body, lo stream normale non si puo'
        // piu' fare su questa risposta: errore pulito, il player ritenta.
        stats.err++;
        if (!clientGone && !res.headersSent)
          sendText(res, 502, 'ponte seg fixer-peek: ' + (e && e.message ? e.message : String(e)));
        else { try { res.end(); } catch (e2) {} }
        return;
      }
    }
    res.writeHead(up.status, h);
    if (!up.body) return;
    stats.seg++;
    let node = null;
    try { node = Readable.fromWeb(up.body); } catch (e) { node = null; }
    if (!node) {  // Node molto vecchio: fallback a buffer (come prima)
      const buf = Buffer.from(await up.arrayBuffer());
      stats.segBytes += buf.length;
      res.end(buf);
      return;
    }
    let bytes = 0;
    await new Promise((resolve) => {
      armIdle();   // v6: dal primo byte in poi vale l'idle, non il fisso
      node.on('data', (c) => { bytes += c.length; armIdle(); });
      node.on('error', () => { try { res.end(); } catch (e) {} resolve(); });
      node.on('end', () => resolve());
      node.pipe(res);
    });
    stats.segBytes += bytes;
  } catch (e) {
    stats.err++;
    if (!clientGone && !res.headersSent) sendText(res, 502, 'ponte seg: ' + (e && e.message ? e.message : String(e)));
    else { try { res.end(); } catch (e2) {} }
  } finally {
    clearTimeout(timer);
    res.removeListener('close', onGone);
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); res.end(); return; }
  const here = new URL(req.url, 'http://localhost');
  if (BRIDGE_TOKEN && here.searchParams.get('k') !== BRIDGE_TOKEN) {
    sendText(res, 403, 'token ponte mancante o errato');
    return;
  }
  // v2: /health per il ping keep-warm del worker (nessuna chiamata upstream,
  // costa solo il round trip). Accetta anche ?health=1 sugli host che
  // riscrivono i percorsi.
  if (here.pathname === '/health' || here.searchParams.get('health') === '1') {
    stats.health++;
    const now = Date.now();
    sendJSON(res, 200, {
      ok: true, ver: PONTE_VER, node: process.version,
      uptimeS: Math.round(process.uptime()),
      gate: { ok: !!gateCache.clearance && gateCache.until > now, remainS: Math.max(0, Math.round((gateCache.until - now) / 1000)) },
      feeds: feedsCache.size, tickets: ticketCache.size,
      plCache: { s4u: s4uPlCache.size, daddy: daddyPlCache.size, ntv: ntvPlCache.size, feedsMiss: feedsMissCache.size },
      warm: { on: WARM_ON, intervalS: WARM_INTERVAL_MS / 1000, recent: recentCh.size, extra: WARM_EXTRA.length, running: warmRunning,
        s4uList: WARM_S4U_FIXED.length, s4uBatch: WARM_S4U_BATCH, s4uCursor: warmS4uCursor, s4uPauseS: Math.max(0, Math.round((s4uWarmPauseUntil - now) / 1000)),
        s4uFailStreak: s4uWarmFail.streak,
        runs: warmStat.runs, ok: warmStat.ok, ko: warmStat.ko, last: warmStat.last, lastAgoS: warmStat.lastAt ? Math.round((now - warmStat.lastAt) / 1000) : null },
      s4u429: { n: s4u429.n, lastAgoS: s4u429.lastAt ? Math.round((now - s4u429.lastAt) / 1000) : null, where: s4u429.where || '' },
      s4u403: { n: s4u403.n, lastAgoS: s4u403.lastAt ? Math.round((now - s4u403.lastAt) / 1000) : null, where: s4u403.where || '' },
      daddy: daddyCache.size, daddyFail: daddyFail.size,
      ntv: { token: ntvTokenCache.size, pl: ntvPlCache.size, ban: ntvStats.ban, throttled: ntvStats.throttled,
        banRemainS: Math.max(0, Math.round((ntvBanUntil - Date.now()) / 1000)), banBackoff: ntvBanCount },
      prune: pruneStat, stats,
      fixer: { on: !!(FIX_URL && FIX_TOKEN), url: FIX_URL || 'SPENTO (LOCAL_FIX_URL vuota)',
        sent: fixStat.sent, fixed: fixStat.fixed,
        fail: fixStat.fail, offlineS: Math.max(0, Math.ceil((fixDeadUntil - Date.now()) / 1000)) },
    });
    return;
  }
  const ch = here.searchParams.get('ch');
  const seg = here.searchParams.get('seg');
  const p = here.searchParams.get('p') || '';
  const tokQ = BRIDGE_TOKEN ? '&k=' + encodeURIComponent(BRIDGE_TOKEN) : '';
  // Indirizzo pubblico del ponte (per i link ?seg=...): usa PUBLIC_URL se
  // impostata, altrimenti ricava schema e host dalla richiesta/proxy.
  const PUBLIC = String(process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  const proto = String(req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http')).split(',')[0].trim();
  const prefix0 = PUBLIC || (proto + '://' + (req.headers['x-forwarded-host'] || req.headers.host || 'localhost'));

  // v10: diagnostica s4u: ?p=s4u&dbg=1&ch=<canale> (o dbg=<canale>) mostra i
  // feed trovati e l'esito del tentativo (utile per 'nessun feed' / 410).
  if (p === 's4u' && here.searchParams.get('dbg')) {
    const id = String(here.searchParams.get('dbg') === '1' ? (ch || '') : (here.searchParams.get('dbg') || ch || '')).trim();
    const lines = [PONTE_VER + ' | s4u dbg ' + id];
    let head = '';
    try {
      feedsCache.delete(id); feedsMissCache.delete(id);
      const feeds = await getFeeds(id, true);
      lines.push('feed trovati: ' + feeds.length);
      feeds.forEach((f, i) => lines.push('  #' + (i + 1) + ' ' + f.name + ' | ' + f.quality + (f.hevc ? ' HEVC' : ' H264') + ' | health=' + f.health + ' | streamId=' + f.streamId));
      const t0 = Date.now();
      const r = await getPlaylist(id, 0, true);
      head = 'DBG OK (' + (Date.now() - t0) + 'ms, ' + r.txt.length + ' byte' + (r.stale ? ', in grazia' : '') + ')\n';
    } catch (e) {
      head = 'DBG ERRORE: ' + (e && e.message ? e.message : String(e)) + '\n';
    }
    sendText(res, 200, head + lines.join('\n') + '\n');
    return;
  }

  if (p === 'daddy' && here.searchParams.get('dbg')) {
    const id = String(here.searchParams.get('dbg') === '1' ? (ch || '') : (here.searchParams.get('dbg') || ch || '')).trim();
    daddyTrace = [];
    dt(PONTE_VER + ' | node ' + process.version);
    daddyCache.delete(id); daddyFail.delete(id);
    let head = '';
    try {
      const { txt, url, ref } = await getDaddyPlaylist(id);
      dt('playlist OK (' + txt.length + ' byte) da ' + String(url).slice(0, 100) + ' ref ' + ref);
      head = 'DBG OK\n';
    } catch (e) {
      head = 'DBG ERRORE: ' + (e && e.message ? e.message : String(e)) + '\n';
    }
    try {
      const ipr = await fetch('https://api.ipify.org?format=json', { signal: AbortSignal.timeout(6000) });
      dt('ip uscita: ' + (await ipr.text()).slice(0, 60));
    } catch (e) { dt('ip uscita: ? ' + (e && e.message)); }
    sendText(res, 200, head + daddyTrace.join('\n') + '\n');
    return;
  }

  if (ch && p === 'daddy') {
    try {
      markRecent('daddy', String(ch));
      daddyTrace = [];
      const { txt: rawTxt, url, ref } = await getDaddyPlaylist(ch);
      const pruned = await pruneDaddyPlaylist(rawTxt, url, ref, String(ch));
      const txt = pruned.txt;
      if (pruned.dropped) dt('segmenti scaduti tolti: ' + pruned.dropped + '/' + (pruned.dropped + txt.split(/\r?\n/).filter((l) => l && !l.startsWith('#')).length));
      const rq = '&r=' + encodeURIComponent(ref);
      const mkSeg = (raw) => {
        let abs; try { abs = new URL(raw, url).toString(); } catch (e) { return raw; }
        return prefix0 + '/?p=daddy&seg=' + encodeURIComponent(abs) + rq + tokQ;
      };
      const out = txt.split(/\r?\n/).map((line) => {
        const l = line.trim();
        if (!l) return line;
        if (l.startsWith('#')) {
          return line.replace(/URI="([^"]+)"/g, (m0, u) => 'URI="' + mkSeg(u) + '"');
        }
        return mkSeg(l);
      }).join('\n');
      stats.plDaddy++;
      res.writeHead(200, Object.assign({}, CORS, {
        'content-type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'cache-control': 'no-cache, no-store, must-revalidate',
      }));
      res.end(out);
    } catch (e) {
      stats.err++;
      sendText(res, 200, 'ponte daddy ERRORE: ' + (e && e.message ? e.message : String(e)));
    }
    return;
  }

  if (seg && p === 'daddy') {
    let segHost = '';
    try { segHost = new URL(seg).hostname.toLowerCase(); } catch (e) {}
    if (!/^https:\/\//i.test(seg) || !daddyHostOk(segHost)) { sendText(res, 403, 'url segmento non consentito'); return; }
    let ref = 'https://dembed.st/';
    try {
      const ru = new URL(here.searchParams.get('r') || '');
      if (ru.protocol === 'https:' && daddyHostOk(ru.hostname)) ref = ru.origin + '/';
    } catch (e) {}
    const headers = daddyFetchHeaders(ref);
    if (req.headers.range) headers['Range'] = req.headers.range;
    await serveSeg(req, res, seg, headers);
    return;
  }

  if (ch && p === 'ntv') {
    try {
      markRecent('ntv', String(ch));
      const txt = await ntvPlaylist(String(ch));
      stats.plNtv++;
      res.writeHead(200, Object.assign({}, CORS, {
        'content-type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'cache-control': 'no-cache, no-store, must-revalidate',
      }));
      // segmenti gia' DIRETTI (chunk.tvnow247.today): nessuna riscrittura
      res.end(txt);
    } catch (e) {
      stats.err++;
      sendText(res, 200, 'ponte ntv ERRORE: ' + (e && e.message ? e.message : String(e)));
    }
    return;
  }

  if (ch) {
    try {
      markRecent('s4u', String(ch));
      // v2: ?sf=N sceglie il feed (passthrough del worker)
      const sfN = parseInt(here.searchParams.get('sf') || '0', 10) || 0;
      const { txt, base } = await getPlaylist(ch, sfN);
      stats.plS4u++;
      const prefix = prefix0;
      const out = txt.split(/\r?\n/).map((line) => {
        const l = line.trim();
        if (!l || l.startsWith('#')) return line;
        let abs;
        try { abs = new URL(l, base).toString(); } catch (e) { return line; }
        return prefix + '/?p=s4u&seg=' + encodeURIComponent(abs) + tokQ;
      }).join('\n');
      res.writeHead(200, Object.assign({}, CORS, {
        'content-type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'cache-control': 'no-cache, no-store, must-revalidate',
      }));
      res.end(out);
    } catch (e) {
      stats.err++;
      // 200 + testo: alcuni host (Hostless) sostituiscono i 502 con una pagina
      // generica, cosi' il messaggio d'errore vero arriva comunque al worker.
      sendText(res, 200, 'ponte s4u ERRORE: ' + (e && e.message ? e.message : String(e)));
    }
    return;
  }

  if (seg) {
    if (!/^https:\/\/edge\d+\.sports4u\.st\//i.test(seg)) { sendText(res, 403, 'url segmento non consentito'); return; }
    const m = seg.match(/\/p\/[^/]+\/([^/]+)\//);
    const refId = m ? m[1] : '';
    let playRef = BASE + '/';
    for (const [cid, ent] of feedsCache) {
      const f = ent.feeds.find((x) => x.ref === refId);
      if (f) { playRef = BASE + '/play/channel/' + encodeURIComponent(cid) + '?copy=' + encodeURIComponent(f.streamId); markRecent('s4u', cid); break; }
    }
    const headers = edgeHeaders(playRef);
    if (req.headers.range) headers['Range'] = req.headers.range;
    await serveSeg(req, res, seg, headers);
    return;
  }

  sendText(res, 200, 'Ponte Sports4U/Daddy/NTV attivo (' + PONTE_VER + ').\nUso: ?p=s4u&ch=<canale> (es. SkySportBasket.it)[&sf=N], ?p=daddy&ch=<id> (es. 869), ?p=ntv&ch=<id> (es. 877), ?seg=<url segmento>, /health, ?p=s4u&dbg=1&ch=<canale>, ?p=daddy&dbg=1&ch=<id>');
});

if (WARM_ON) {
  const tm = setInterval(() => {
    if (warmRunning) return;
    warmRunning = true;
    warmOnce().catch(() => {}).finally(() => { warmRunning = false; });
  }, WARM_INTERVAL_MS);
  if (tm.unref) tm.unref();   // non tiene vivo il processo da solo
}

server.listen(PORT, '0.0.0.0', () => {
  console.log('ponte s4u su porta ' + PORT + ' | ' + PONTE_VER + ' | warm ' + (WARM_ON ? ('ogni ' + (WARM_INTERVAL_MS / 1000) + 's | s4u fissi ' + WARM_S4U_FIXED.length + ' a giro di ' + WARM_S4U_BATCH + ' | grazia s4u ' + Math.round(S4U_PL_GRACE_MS / 1000) + 's' + (WARM_EXTRA.length ? ' + ' + WARM_EXTRA.length + ' da env' : '')) : 'SPENTO'));
  // v8: il fixer e' la convergenza H265->PC per i seg serviti dal ponte (s4u):
  // se e' spento per sbaglio (env LOCAL_FIX_URL vuota) qui si vede SUBITO.
  if (FIX_URL && FIX_TOKEN) console.log('[fixer] convergenza H265->H264 ATTIVA: ' + FIX_URL + ' (token ' + (Object.prototype.hasOwnProperty.call(process.env, 'LOCAL_FIX_TOKEN') ? 'env' : 'default nel codice') + ')');
  else console.log('[fixer] SPENTO (LOCAL_FIX_URL vuota): i seg H265 s4u NON passeranno dal PC');
});
