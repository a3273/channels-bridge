// PONTE SPORTS4U - versione Node.js (server HTTP sempre acceso).
//
// Per host che eseguono un processo Node (Hostless, Railway, Botkeep, Waifly, VPS).
// Fa gate + watch + playlist + segmenti Sports4U sempre dallo stesso IP.
//
// Uso:
//   http://<host>/?ch=SkySportBasket.it    -> playlist HLS
//   http://<host>/?seg=<url-segmento>      -> segmento video
//
// Avvio: node ponte-s4u-node.mjs   (porta: env PORT, default 3000)
// Non servono dipendenze: solo Node 18 o piu' recente.

import http from 'node:http';
import { webcrypto } from 'node:crypto';

// Su Node 18 crypto non e' globale: usa quello di node:crypto.
const crypto = globalThis.crypto || webcrypto;

const BASE = 'https://sports4u.st';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const PORT = parseInt(process.env.PORT || '3000', 10);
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
  const ch = here.searchParams.get('ch');
  const seg = here.searchParams.get('seg');

  if (ch) {
    try {
      const { txt, base } = await getPlaylist(ch);
      // Indirizzo pubblico del ponte (per i link ?seg=...): usa PUBLIC_URL se
      // impostata, altrimenti ricava schema e host dalla richiesta/proxy.
      const PUBLIC = String(process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
      const proto = String(req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http')).split(',')[0].trim();
      const prefix = PUBLIC || (proto + '://' + (req.headers['x-forwarded-host'] || req.headers.host || 'localhost'));
      const out = txt.split(/\r?\n/).map((line) => {
        const l = line.trim();
        if (!l || l.startsWith('#')) return line;
        let abs;
        try { abs = new URL(l, base).toString(); } catch (e) { return line; }
        return prefix + '/?seg=' + encodeURIComponent(abs);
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

  sendText(res, 200, 'Ponte Sports4U attivo.\nUso: ?ch=<canale> (es. SkySportBasket.it) oppure ?seg=<url segmento>');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('ponte s4u su porta ' + PORT);
});
