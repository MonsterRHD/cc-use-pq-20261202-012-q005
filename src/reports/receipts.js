import { record, id, integer, hashValue, page, selectPage, fail, canonical, digest } from '../contract.js';
import { missing } from '../persistence/database.js';
import { receiptPublic, verifyReceipt } from '../ingest/wire.js';

function value(row) {
  return { value: JSON.parse(row.payload), proof: row.proof };
}

export function list(db, raw) {
  record(raw, ['assignment'], ['seq','after','limit']);
  const assignment = id(raw.assignment);
  missing(db.prepare('SELECT code FROM assignments WHERE code=?').get(assignment));
  const { after, limit } = page(raw);
  const seq = raw.seq === undefined ? null : integer(raw.seq,'序号',1,180);
  const rows = db.prepare(`
    SELECT number,seq,checksum,payload,proof FROM receipts
    WHERE assignment=? AND number>? AND (? IS NULL OR seq=?) ORDER BY number LIMIT ?
  `).all(assignment,after,seq,seq,limit+1);
  return selectPage(rows.map(row => ({ number:row.number, seq:row.seq, ...value(row) })),limit,'number');
}

export function verify(db, raw, journal) {
  record(raw,['value','proof']);
  if (!verifyReceipt(receiptPublic(journal.secret),raw)) return { valid:false,reason:'signature' };
  const payload = record(raw.value,['format','assignment','seq','checksum','state','duplicate','high','head','at','progressed']);
  integer(payload.format,'格式',1,1);
  id(payload.assignment);
  integer(payload.seq,'序号',1,180);
  hashValue(payload.checksum);
  const row = db.prepare('SELECT * FROM receipts WHERE assignment=? AND seq=? AND checksum=? AND payload=?')
    .get(payload.assignment,payload.seq,payload.checksum,canonical(payload));
  if (!row || row.proof !== raw.proof) return { valid:false,reason:'record' };
  return { valid:true, number:row.number, state:payload.state, high:payload.high, at:row.at };
}

export function audit(db, events, journal) {
  const findings = [];
  const pub = receiptPublic(journal.secret);
  const seen = new Set();
  for (const row of db.prepare('SELECT * FROM receipts ORDER BY number').all()) {
    const raw = value(row);
    const receipt = raw.value;
    const key = row.assignment + '/' + row.number;
    seen.add(row.assignment + ':' + row.number);
    const relevant = (events.get(row.assignment) ?? []).filter(e => e.kind === 'receipt-issued' && e.details.number === row.number);
    const proof = relevant[0];
    if (relevant.length !== 1 || !verifyReceipt(pub,raw) || receipt.assignment !== row.assignment ||
        receipt.seq !== row.seq || receipt.checksum !== row.checksum || receipt.at !== row.at ||
        proof.at !== row.at || proof.details.proofHash !== digest(raw)) {
      findings.push({group:'receipt',code:key,reason:'signature'});
      continue;
    }
    const prior = (events.get(row.assignment) ?? []).filter(e => e.number < proof.number && e.kind === 'packet-accepted');
    const last = prior.at(-1);
    if (receipt.high !== prior.length || receipt.head !== (last?.details.checksum ?? '0'.repeat(64))) {
      findings.push({group:'receipt',code:key,reason:'watermark'});
    }
  }
  for (const [assignment, history] of events) {
    for (const item of history.filter(one => one.kind === 'receipt-issued')) {
      if (!seen.has(assignment + ':' + item.details.number)) {
        findings.push({group:'receipt',code:assignment,reason:'missing'});
      }
    }
  }
  return findings;
}
