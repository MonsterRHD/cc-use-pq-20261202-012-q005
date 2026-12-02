import { record, id, secret, digest, text, fail, integer, selectPage } from '../contract.js';
import { missing } from '../persistence/database.js';
import * as plots from './plots.js';

export function source(db, code) {
  return missing(db.prepare('SELECT * FROM sources WHERE code=?').get(id(code)), '没有对应采集端');
}

export function material(db, code, epoch) {
  return missing(db.prepare('SELECT * FROM credentials WHERE source=? AND epoch=?').get(id(code), integer(epoch, '代次', 1)));
}

function fresh(db, key) {
  secret(key);
  if (db.prepare('SELECT 1 FROM credentials WHERE secret=?').get(key)) fail('material', '须提供新独立材料');
}

export function add(db, at, raw, journal) {
  record(raw, ['source', 'plot', 'label', 'material']);
  const code = id(raw.source);
  const plot = plots.lookup(db, raw.plot);
  const label = text(raw.label);
  if (plot.closed !== null) fail('closed', '观测区已关闭');
  fresh(db, raw.material);
  if (db.prepare('SELECT code FROM sources WHERE code=?').get(code)) fail('exists', '采集端已登记');
  db.prepare('INSERT INTO sources VALUES (?,?,?,?,NULL,1)').run(code, label, plot.code, at);
  db.prepare('INSERT INTO credentials VALUES (?,?,?, ?,NULL)').run(code, 1, raw.material, at);
  journal.append(db, at, 'source-added', code, { plot: plot.code, label, epoch: 1, commitment:digest(raw.material) });
  return { source: code, epoch: 1 };
}

export function rotate(db, at, raw, journal) {
  record(raw, ['source', 'material']);
  const origin = source(db, raw.source);
  if (origin.closed !== null) fail('closed', '采集端已关闭');
  fresh(db, raw.material);
  const epoch = origin.epoch + 1;
  db.prepare('UPDATE credentials SET closed=? WHERE source=? AND epoch=?').run(at, origin.code, origin.epoch);
  db.prepare('INSERT INTO credentials VALUES (?,?,?,?,NULL)').run(origin.code, epoch, raw.material, at);
  db.prepare('UPDATE sources SET epoch=? WHERE code=?').run(epoch, origin.code);
  journal.append(db, at, 'source-rotated', origin.code, { epoch, commitment:digest(raw.material) });
  return { source: origin.code, epoch };
}

export function retire(db, at, raw, journal) {
  record(raw, ['source', 'reason']);
  const origin = source(db, raw.source);
  const reason = text(raw.reason);
  if (origin.closed !== null) return { source: origin.code, changed: false };
  db.prepare('UPDATE sources SET closed=? WHERE code=?').run(at, origin.code);
  db.prepare('UPDATE credentials SET closed=? WHERE source=? AND epoch=?').run(at, origin.code, origin.epoch);
  journal.append(db, at, 'source-retired', origin.code, { epoch: origin.epoch, reason });
  return { source: origin.code, changed: true };
}

export function list(db, raw) {
  record(raw, [], ['after', 'limit', 'plot']);
  const after = raw.after === undefined ? '' : id(raw.after);
  const limit = integer(raw.limit ?? 25, '页长', 1, 100);
  const filter = raw.plot === undefined ? null : id(raw.plot);
  const items = db.prepare('SELECT * FROM sources WHERE code>? AND (? IS NULL OR plot=?) ORDER BY code LIMIT ?')
    .all(after, filter, filter, limit + 1);
  return selectPage(items, limit, 'code');
}
