// ============================================================================
// APPLY PONTE v6 (ponte-s4u-node) - aggiornamento automatico e AUTO-VERIFICANTE di ponte-s4u-node.mjs
// ----------------------------------------------------------------------------
// Uso (dalla radice del repository clonato):   node tools/apply-ponte-v6.mjs
//
// Il file NON viene mai corrotto in silenzio:
//   1. verifica che la base sia la versione attesa (md5 5f89a3198809e8d73faa1d7c6421251b)
//   2. ogni sostituzione deve trovare ESATTAMENTE una occorrenza
//   3. il risultato finale deve avere md5 eeb38d4f23478c786b128b9d51d4ef1d
// Qualsiasi verifica fallita = lo script esce SENZA scrivere nulla.
// Se la ponte v6 e' gia' applicata, non fa niente (idempotente).
// ============================================================================
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

const PATH = process.argv[2] || 'ponte-s4u-node.mjs';
const BASE_MD5 = '5f89a3198809e8d73faa1d7c6421251b';
const OUT_MD5 = 'eeb38d4f23478c786b128b9d51d4ef1d';
const OPS_MD5 = 'f9a7ac5b6e22426bae8876b0389056e7';
const OPS_B64 = `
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
fwG8lbbEvrr9DyFjinbjDwAA
`;

const md5 = (s) => createHash('md5').update(s).digest('hex');
const opsRaw = gunzipSync(Buffer.from(OPS_B64.replace(/\s+/g, ''), 'base64')).toString('utf8');
if (md5(opsRaw) !== OPS_MD5) {
  console.error('ERRORE: dati delle patch corrotti (md5 ' + md5(opsRaw) + ' != ' + OPS_MD5 + ').');
  console.error('Riscarica tools/apply-ponte-v6.mjs dal repository.');
  process.exit(1);
}
const OPS = JSON.parse(opsRaw);

let src = readFileSync(PATH, 'utf8');
const curMd5 = md5(src);
if (curMd5 === OUT_MD5) {
  console.log('ponte v6 gia\' applicata (md5 OK): niente da fare.');
  process.exit(0);
}
if (curMd5 !== BASE_MD5) {
  console.error('ERRORE: ' + PATH + ' non e\' la versione attesa (md5 ' + curMd5 + ' != ' + BASE_MD5 + ').');
  console.error('Se la ponte v6 e\' gia\' applicata, non serve rieseguire.');
  process.exit(1);
}
// applicazione SEQUENZIALE (in ordine, dal punto di inserimento precedente):
// ogni blocco viene cercato dopo la fine del precedente, come verificato dal
// generatore. Il controllo md5 finale garantisce che il risultato sia esatto.
let out = '', cur = 0, n = 0;
for (const op of OPS) {
  const at = src.indexOf(op.old, cur);
  if (at < 0) {
    console.error('FALLITA op ' + (n + 1) + ': blocco non trovato dopo l\'offset ' + cur + ' (vecchio testo: ' + String(op.old).slice(0, 50).replace(/\n/g, ' ') + '...)');
    process.exit(1);
  }
  out += src.slice(cur, at) + op.new;
  cur = at + op.old.length;
  n++;
}
out += src.slice(cur);
const outMd5 = md5(out);
if (outMd5 !== OUT_MD5) {
  console.error('ERRORE: risultato inatteso (md5 ' + outMd5 + ' != ' + OUT_MD5 + '): NON scrivo nulla.');
  process.exit(1);
}
writeFileSync(PATH, out);
console.log('OK: ' + PATH + ' aggiornato a ponte v6 (' + n + ' modifiche, md5 ' + outMd5 + ' verificato).');
