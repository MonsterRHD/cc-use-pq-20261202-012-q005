import { canonical, digest, fail, id, integer, page, record, selectPage } from '../contract.js';
import { missing } from '../persistence/database.js';
import { ZERO } from '../persistence/journal.js';
import { MAX_AHEAD } from './wire.js';

export function lane(db, code) {
  return missing(db.prepare('SELECT * FROM lanes WHERE assignment=?').get(id(code)));
}

export function anomaly(db, at, code, seq, reason, checksum, journal) {
  const inserted = db.prepare(`
     INSERT OR IGNORE INTO anomalies(assignment,seq,reason,observed,digest) VALUES(?,?,?,?,?)
  `).run(code, seq, reason, at, checksum);
  if (inserted.changes) journal.append(db, at, 'anomaly-opened', code,
    { number: Number(inserted.lastInsertRowid), seq, reason, checksum });
}

export function stop(db, at, code, seq, reason, checksum, journal) {
  anomaly(db, at, code, seq, reason, checksum, journal);
  db.prepare("UPDATE lanes SET status='blocked' WHERE assignment=?").run(code);
}

export function enqueue(db, at, value, raw, checksum, journal) {
  const state = lane(db, value.assignment);
  const prior = db.prepare('SELECT * FROM packets WHERE assignment=? AND seq=?').get(value.assignment, value.seq);
  if (prior) {
    if (prior.checksum === checksum) return { state: prior.state, duplicate: true };
    stop(db, at, value.assignment, value.seq, 'different-packet', checksum, journal);
    return { state: 'conflict', duplicate: false };
  }
  if (state.status !== 'open') fail('lane_closed', '该时段已停止接纳新帧');
  if (value.seq > state.high + MAX_AHEAD) fail('ahead', '请先补齐较早序号');
  db.prepare('INSERT INTO packets VALUES (?,?,?,?,?,?,?,NULL)')
    .run(value.assignment, value.seq, checksum, value.previous, canonical(raw), at, 'waiting');
  journal.append(db, at, 'packet-stored', value.assignment,
    { seq: value.seq, checksum, previous: value.previous });
  return { state: 'waiting', duplicate: false };
}

export function materialize(db, entry, value) {
  const insert = db.prepare('INSERT INTO observations VALUES (?,?,?,?,?,?,?)');
  for (const one of value.readings) {
    insert.run(value.assignment, value.seq, one.channel, value.stamp, one.value, one.quality, entry.received);
  }
  db.prepare("UPDATE packets SET state='accepted' WHERE assignment=? AND seq=?").run(value.assignment, value.seq);
  db.prepare('UPDATE lanes SET high=?,head=? WHERE assignment=?').run(value.seq, entry.checksum, value.assignment);
}

export function drain(db, at, code, journal) {
  let state = lane(db, code);
  const accepted = [];
  while (state.status === 'open') {
    const entry = db.prepare('SELECT * FROM packets WHERE assignment=? AND seq=?').get(code, state.high + 1);
    if (!entry || entry.state !== 'waiting') break;
    const value = JSON.parse(entry.envelope).value;
    const older = state.high ? db.prepare('SELECT envelope FROM packets WHERE assignment=? AND seq=?')
      .get(code, state.high) : null;
    const priorStamp = older ? JSON.parse(older.envelope).value.stamp : 0;
    const reason = state.head !== entry.previous ? 'broken-chain' : value.stamp < priorStamp ? 'time-order' : null;
    if (reason) {
      db.prepare("UPDATE packets SET state='rejected',reason=? WHERE assignment=? AND seq=?").run(reason, code, entry.seq);
      stop(db, at, code, entry.seq, reason, entry.checksum, journal);
      break;
    }
    materialize(db, entry, value);
    journal.append(db, at, 'packet-accepted', code, { seq: entry.seq, checksum: entry.checksum });
    accepted.push(entry.seq);
    state = lane(db, code);
  }
  return accepted;
}

export function close(db, at, assignment, journal, reason) {
  const state = lane(db, assignment.code);
  if (state.status === 'sealed') return false;
  const pending = db.prepare("SELECT seq,checksum FROM packets WHERE assignment=? AND state='waiting'").all(assignment.code);
  for (const row of pending) {
    db.prepare("UPDATE packets SET state='rejected',reason=? WHERE assignment=? AND seq=?")
      .run(reason, assignment.code, row.seq);
    anomaly(db, at, assignment.code, row.seq, 'unresolved-gap', row.checksum, journal);
  }
  db.prepare("UPDATE lanes SET status='sealed' WHERE assignment=?").run(assignment.code);
  if (state.high < assignment.expected) {
    anomaly(db, at, assignment.code, state.high + 1, 'missing-tail',
      digest({ high: state.high, expected: assignment.expected }), journal);
  }
  journal.append(db, at, 'lane-sealed', assignment.code, { high: state.high, reason });
  return true;
}

export function status(db, raw) {
  record(raw, ['assignment']);
  const state = lane(db, raw.assignment);
  const expected = db.prepare('SELECT expected FROM assignments WHERE code=?').get(state.assignment).expected;
  const stored = db.prepare('SELECT seq,state FROM packets WHERE assignment=? ORDER BY seq').all(state.assignment);
  const seen = new Set(stored.map(one => one.seq));
  const missingSeq = Array.from({ length: expected }, (_, i) => i + 1).filter(i => !seen.has(i));
  return { ...state, expected, missing: missingSeq, pending: stored.filter(one => one.state === 'waiting').map(one => one.seq) };
}

export function history(db, raw) {
  record(raw, ['assignment'], ['after', 'limit']);
  const state = lane(db, raw.assignment);
  const { after, limit } = page(raw);
  const rows = db.prepare('SELECT seq,checksum,received,state,reason FROM packets WHERE assignment=? AND seq>? ORDER BY seq LIMIT ?')
    .all(state.assignment, after, limit + 1);
  return selectPage(rows, limit, 'seq');
}
