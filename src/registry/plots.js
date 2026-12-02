import { record, id, text, fail, integer, selectPage } from '../contract.js';
import { missing } from '../persistence/database.js';

export function lookup(db, code) {
  return missing(db.prepare('SELECT * FROM plots WHERE code=?').get(id(code)), '没有对应观测区');
}

export function create(db, at, raw, journal) {
  record(raw, ['plot', 'label']);
  const code = id(raw.plot);
  const label = text(raw.label);
  if (db.prepare('SELECT code FROM plots WHERE code=?').get(code)) fail('exists', '观测区已登记');
  db.prepare('INSERT INTO plots VALUES (?,?,?,NULL)').run(code, label, at);
  journal.append(db, at, 'plot-created', code, { label });
  return { plot: code, label };
}

export function close(db, at, raw, journal) {
  record(raw, ['plot', 'reason']);
  const plot = lookup(db, raw.plot);
  const reason = text(raw.reason);
  if (plot.closed !== null) return { plot: plot.code, changed: false };
  db.prepare('UPDATE plots SET closed=? WHERE code=?').run(at, plot.code);
  journal.append(db, at, 'plot-closed', plot.code, { reason });
  return { plot: plot.code, changed: true };
}

export function list(db, raw) {
  record(raw, [], ['after', 'limit']);
  const after = raw.after === undefined ? '' : id(raw.after);
  const limit = integer(raw.limit ?? 25, '页长', 1, 100);
  return selectPage(db.prepare('SELECT * FROM plots WHERE code>? ORDER BY code LIMIT ?').all(after, limit + 1), limit, 'code');
}
