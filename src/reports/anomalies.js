import { record, integer, id, text, choose, fail, page, selectPage } from '../contract.js';
import { missing } from '../persistence/database.js';

export function list(db, raw) {
  record(raw, [], ['assignment', 'state', 'after', 'limit']);
  const { after, limit } = page(raw);
  const assignment = raw.assignment === undefined ? null : id(raw.assignment);
  const state = raw.state === undefined ? null : choose(raw.state, ['open', 'reviewed'], '状态');
  const rows = db.prepare(`
    SELECT * FROM anomalies WHERE number>? AND (? IS NULL OR assignment=?)
      AND (? IS NULL OR state=?) ORDER BY number LIMIT ?
  `).all(after, assignment, assignment, state, state, limit + 1);
  return selectPage(rows, limit, 'number');
}

export function conclude(db, at, raw, journal) {
  record(raw, ['number', 'note']);
  const number = integer(raw.number, '异常号', 1);
  const note = text(raw.note, '复核意见', 500);
  const row = missing(db.prepare('SELECT * FROM anomalies WHERE number=?').get(number));
  if (row.state === 'reviewed') {
    if (row.note !== note) fail('closed', '异常已经有不可变的复核意见');
    return { number, changed: false };
  }
  db.prepare("UPDATE anomalies SET state='reviewed',note=?,resolved=? WHERE number=?").run(note, at, number);
  journal.append(db, at, 'anomaly-reviewed', row.assignment, { number, note });
  return { number, changed: true };
}
