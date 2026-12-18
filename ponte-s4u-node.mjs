// PONTE SPORTS4U - versione Node.js (server HTTP sempre acceso).
//
// Per host che eseguono un processo Node (Hostless, Railway, Botkeep, Waifly, VPS).
// Fa gate + watch + playlist + segmenti Sports4U sempre dallo stesso IP.
//
// File unico per due provider (repo sports4u e repo daddy): il parametro p=
// sceglie il provider, come nelle URL dei repo (/live?ch=...&p=...).
// Uso Sports4U (p=s4u; se p manca vale s4u, per compatibilita'):
//   http://<host>/?p=s4u&ch=SkySportBasket.it            -> playlist HLS
//   http://<host>/?p=s4u&seg=<url-segmento>              -> segmento video
// Uso Daddy:
//   http://<host>/?p=daddy&ch=869                        -> playlist HLS
//   http://<host>/?p=daddy&seg=<url-segmento>&r=<referer> -> segmento video
// Con BRIDGE_TOKEN impostata (env), aggiungere &k=<token> a ogni richiesta.
//
// Avvio: node ponte-s4u-node.mjs   (porta: env PORT, default 3000)
// Variabili: PORT, PUBLIC_URL, BRIDGE_TOKEN (opzionale: protegge il ponte).
// Non servono dipendenze: solo Node 18 o piu' recente.

import http from 'node:http';
import { webcrypto } from 'node:crypto';

// Su Node 18 crypto non e' globale: usa quello di node:crypto.
const crypto = globalThis.crypto || webcrypto;

const BASE = 'https://sports4u.st';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const PORT = parseInt(process.env.PORT || '3000', 10);
const BRIDGE_TOKEN = String(process.env.BRIDGE_TOKEN || '').trim();
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'Range, User-Agent, Referer, Origin, Accept',
  'access-control-expose-headers': 'Content-Length, Content-Range, Accept-Ranges',
};

// --- cache in memoria -------------------------------------------------------
const gateCache = { clearance: '', until: 0 };
const feedsCache = new Map();   // channelId -> { feeds, t }
const ticketCache = new Map();  // ref -> { url, until }
const FEEDS_TTL = 120 * 1000;
const TICKET_TTL = 100 * 1000;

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
async function getFeeds(channelId) {
  const now = Date.now();
  const e = feedsCache.get(channelId);
  if (e && now - e.t < FEEDS_TTL) return e.feeds;
  const r = await fetch(BASE + '/api/streams/channels/' + encodeURIComponent(channelId) + '?lang=en&country=IT',
    { headers: { 'User-Agent': UA, 'Accept': 'application/json', 'Referer': BASE + '/', 'Origin': BASE } });
  if (!r.ok) throw new Error('feed Sports4U HTTP ' + r.status);
  const j = await r.json();
  const feeds = (j.data || []).filter((x) => x.ref).map((s) => ({
    ref: String(s.ref), streamId: String(s.streamId || ''), name: String(s.name || ''),
    quality: s.quality || '', hevc: !!s.hevc, health: (s.health && s.health.status) || 'unknown',
  }));
  if (!feeds.length) throw new Error('nessun feed Sports4U per ' + channelId);
  const rank = (f) => (f.health === 'good' ? 100 : 0)
    + (/uhd|2160/.test(String(f.quality)) ? 60 : /1080|fhd/.test(String(f.quality)) ? 50 :
       /720/.test(String(f.quality)) ? 40 : /\bhd\b/.test(String(f.quality)) ? 35 : /raw/.test(String(f.quality)) ? 30 : 20)
    + (f.hevc ? -12 : 0);
  feeds.sort((a, b) => rank(b) - rank(a));
  feedsCache.set(channelId, { feeds, t: now });
  return feeds;
}
async function getTicket(feed, playRef, force) {
  const now = Date.now();
  const e = ticketCache.get(feed.ref);
  if (!force && e && e.until > now + 10000) return e.url;
  const clearance = await earnGate(playRef);
  const r = await fetch(BASE + '/api/watch', {
    method: 'POST', headers: apiHeaders(playRef, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ ref: feed.ref, gate: clearance }),
  });
  if (!r.ok) throw new Error('watch Sports4U HTTP ' + r.status);
  const j = await r.json();
  const url = j && j.data && j.data.streamUrl;
  if (!url) throw new Error('watch Sports4U senza streamUrl');
  ticketCache.set(feed.ref, { url, until: now + TICKET_TTL });
  return url;
}
function absEdge(raw) {
  if (/^https?:\/\//i.test(raw)) return [raw];
  const path = raw.startsWith('/') ? raw : '/' + raw;
  const out = [];
  for (let i = 1; i <= 10; i++) out.push('https://edge' + i + '.sports4u.st' + path);
  return out;
}
async function getPlaylist(channelId) {
  const feeds = await getFeeds(channelId);
  const feed = feeds[0];
  const playRef = BASE + '/play/channel/' + encodeURIComponent(channelId) + '?copy=' + encodeURIComponent(feed.streamId);
  let lastErr = '';
  // Il biglietto vale sull'edge indicato dall'URL restituito da watch: si prova
  // PRIMA quello, poi (se serve) gli altri edge. Sul 410 'provider ended' del
  // proprio edge si aspetta un attimo e si prende un biglietto nuovo: a volte
  // il provider riparte dopo pochi secondi (visto su Tennis e Max).
  for (let t = 0; t < 4; t++) {
    if (t) await sleep(1000 * t);
    let tk;
    try { tk = await getTicket(feed, playRef, t > 0); }
    catch (e) { lastErr = e && e.message ? e.message : String(e); continue; }
    const cand = [tk].concat(absEdge(tk).filter((x) => x !== tk));
    let retry = false;
    for (const u of cand) {
      try {
        const r = await fetch(u, { headers: edgeHeaders(playRef) });
        const txt = await r.text();
        if (r.ok && txt.includes('#EXTM3U')) return { txt, base: u, playRef };
        lastErr = 'HTTP ' + r.status + ' ' + txt.slice(0, 60).replace(/\s+/g, ' ');
        if (r.status === 410) {
          retry = true;
          if (u === tk) break; // l'edge del biglietto dice 'provider ended'
          continue;
        }
      } catch (e) { lastErr = e && e.message ? e.message : String(e); }
    }
    if (!retry) break;
  }
  throw new Error('playlist Sports4U KO: ' + lastErr);
}

// --- DADDY (stesso IP per resolve, playlist e segmenti) ---------------------
const DADDY_WATCH_BASES = ['https://dlstreams.pk', 'https://thedaddy.pk', 'https://thedaddy.li'];
const DADDY_HOSTS = [
  'hdm1.net','wideiptv.top','dembed.st','thedaddy.li','thedaddy.pk','wedd48c.top',
  'dlstreams.pk','dlstreams.top','reportswop.net','7odxv0l067ka.net',
  'newkso.ru','enviromentalanimal.horse','soyspace.cyou','dlstreams.top','ksohls.ru',
  'daddylive.app','dlive.sx','iosplayer.ru','ilovetoplay.xyz','waterera.net',
  'livelive24.com','romponalis.st','hitsplay.fun','dvalna.ru','codepcplay.fun',
  'assetrage.net','tiestep.top','icelanders.st','epiembeds.online'
];
const daddyCache = new Map();   // id -> { url, ref, exp }
const daddyFail = new Map();   // id -> timestamp ultimo errore
const daddyFailTTL = 10 * 1000;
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
      const r = await fetch(base + '/watch.php?id=' + id, { headers: daddyNavHeaders(base + '/'), redirect: 'follow' });
      dt('watch ' + base + ' -> HTTP ' + r.status + ' ' + (r.url || ''));
      if (!r.ok) continue;
      const html = await r.text();
      let origin = base;
      try { if (r.url) origin = new URL(r.url).origin; } catch (e) {}
      const list = [];
      for (const m of html.matchAll(/data-url=["']([^"']+)["']/gi)) list.push(m[1]);
      const p2 = list.find((u) => /\/cast\/stream-\d+\.php/i.test(u)) || (origin + '/cast/stream-' + id + '.php');
      const pageUrl = /^https?:/i.test(p2) ? p2 : origin + (p2.startsWith('/') ? p2 : '/' + p2);
      const pr = await fetch(pageUrl, { headers: daddyNavHeaders(base + '/') });
      dt('cast ' + pageUrl + ' -> HTTP ' + pr.status);
      if (!pr.ok) continue;
      const ph = await pr.text();
      const ifm = ph.match(/<iframe[^>]+src=["']([^"']+)["']/i);
      if (!ifm) { dt('iframe non trovato (' + ph.length + ' byte)'); continue; }
      let iu = ifm[1];
      if (iu.startsWith('//')) iu = 'https:' + iu;
      else if (iu.startsWith('/')) iu = origin + iu;
      if (!/^https?:/i.test(iu)) { dt('iframe url non valido: ' + iu.slice(0, 90)); continue; }
      const ir = await fetch(iu, { headers: daddyNavHeaders(pageUrl) });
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
  // v14.16: player 2 (cast/_econfig), unica via Daddy senza Turnstile.
  const cand = await daddyPlayer2(id);
  if (!cand) {
    daddyFail.set(id, now);
    throw new Error('player 2 daddy non trovato per il canale ' + id);
  }
  try {
    await fetchDaddyPlaylist(cand.url, cand.ref);
  } catch (e) {
    daddyFail.set(id, now);
    throw new Error('player 2 daddy KO: ' + (e && e.message ? e.message : String(e)));
  }
  daddyCache.set(id, cand);
  return cand;
}
async function fetchDaddyPlaylist(url, ref) {
  const r = await fetch(url, { headers: daddyFetchHeaders(ref) });
  const txt = await r.text();
  if (!r.ok || !txt.includes('#EXTM3U')) throw new Error('playlist daddy HTTP ' + r.status + ' ' + txt.slice(0, 60).replace(/\s+/g, ' '));
  if (/#EXT-X-STREAM-INF/i.test(txt)) {
    // master: prendi la prima variante e restituisci quella
    const lines = txt.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j].trim();
        if (!l || l.startsWith('#')) continue;
        let abs; try { abs = new URL(l, url).toString(); } catch (e) { return { txt, url, ref }; }
        return fetchDaddyPlaylist(abs, ref);
      }
    }
  }
  return { txt, url, ref };
}
// v14.16c: toglie dalla playlist i segmenti scaduti (403/404/410). Alcuni
// canali Daddy lasciano in lista pezzi vecchi che il player non carica e
// cosi' il video non parte (es. 869).
async function pruneDaddyPlaylist(txt, url, ref) {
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
  const probe = async (u) => {
    let abs; try { abs = new URL(u, url).toString(); } catch (e) { return true; }
    try {
      const r = await fetch(abs, {
        headers: Object.assign(daddyFetchHeaders(ref), { Range: 'bytes=0-0' }),
        signal: AbortSignal.timeout(6000),
      });
      try { if (r.body) await r.body.cancel(); } catch (e) {}
      return r.status !== 403 && r.status !== 404 && r.status !== 410;
    } catch (e) { return true; }
  };
  const oks = await Promise.all(entries.map((e) => probe(e.uri)));
  const keep = entries.filter((e, i) => oks[i]);
  const dropped = entries.length - keep.length;
  if (!dropped || !keep.length) return { txt, dropped: 0 };
  // media sequence: scala del numero di pezzi tolti in testa
  const firstKept = entries.findIndex((e) => oks[entries.indexOf(e)]);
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
async function getDaddyPlaylist(channelId) {
  const ent = await resolveDaddy(channelId);
  return fetchDaddyPlaylist(ent.url, ent.ref);
}

// --- server -----------------------------------------------------------------
function sendText(res, status, text, headers) {
  res.writeHead(status, Object.assign({}, CORS, headers || {}, {
    'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache',
  }));
  res.end(text);
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); res.end(); return; }
  const here = new URL(req.url, 'http://localhost');
  if (BRIDGE_TOKEN && here.searchParams.get('k') !== BRIDGE_TOKEN) {
    sendText(res, 403, 'token ponte mancante o errato');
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

  if (p === 'daddy' && here.searchParams.get('dbg')) {
    const id = String(here.searchParams.get('dbg') === '1' ? (ch || '') : (here.searchParams.get('dbg') || ch || '')).trim();
    daddyTrace = [];
    dt('node ' + process.version);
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
      daddyTrace = [];
      const { txt: rawTxt, url, ref } = await getDaddyPlaylist(ch);
      const pruned = await pruneDaddyPlaylist(rawTxt, url, ref);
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
      res.writeHead(200, Object.assign({}, CORS, {
        'content-type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'cache-control': 'no-cache, no-store, must-revalidate',
      }));
      res.end(out);
    } catch (e) {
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
    try {
      const up = await fetch(seg, { headers });
      const h = Object.assign({}, CORS);
      h['content-type'] = up.headers.get('content-type') || 'video/mp2t';
      const len = up.headers.get('content-length');
      if (len) h['content-length'] = len;
      const cr = up.headers.get('content-range');
      if (cr) h['content-range'] = cr;
      h['accept-ranges'] = 'bytes';
      h['cache-control'] = 'no-cache';
      res.writeHead(up.status, h);
      const buf = Buffer.from(await up.arrayBuffer());
      res.end(buf);
    } catch (e) {
      sendText(res, 500, 'ponte daddy seg: ' + (e && e.message ? e.message : String(e)));
    }
    return;
  }

  if (ch) {
    try {
      const { txt, base } = await getPlaylist(ch);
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
      if (f) { playRef = BASE + '/play/channel/' + encodeURIComponent(cid) + '?copy=' + encodeURIComponent(f.streamId); break; }
    }
    const headers = edgeHeaders(playRef);
    if (req.headers.range) headers['Range'] = req.headers.range;
    try {
      const up = await fetch(seg, { headers });
      const h = Object.assign({}, CORS);
      h['content-type'] = up.headers.get('content-type') || 'video/mp2t';
      const len = up.headers.get('content-length');
      if (len) h['content-length'] = len;
      const cr = up.headers.get('content-range');
      if (cr) h['content-range'] = cr;
      h['accept-ranges'] = 'bytes';
      h['cache-control'] = 'no-cache';
      res.writeHead(up.status, h);
      const buf = Buffer.from(await up.arrayBuffer());
      res.end(buf);
    } catch (e) {
      sendText(res, 500, 'ponte s4u seg: ' + (e && e.message ? e.message : String(e)));
    }
    return;
  }

  sendText(res, 200, 'Ponte Sports4U/Daddy attivo.\nUso: ?p=s4u&ch=<canale> (es. SkySportBasket.it), ?p=daddy&ch=<id> (es. 869), ?seg=<url segmento>');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('ponte s4u su porta ' + PORT);
});
