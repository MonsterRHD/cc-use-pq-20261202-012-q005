import { record, id, integer, text, choose, distinct, canonical, fail, selectPage } from '../contract.js';
import { missing } from '../persistence/database.js';
import { ZERO } from '../persistence/journal.js';
import * as sources from './sources.js';
import * as plots from './plots.js';

export const CHANNELS = ['air-index', 'soil-index', 'light-index'];
export const MAX_EXPECTED = 180;
export const GRACE = 120;

export function lookup(db, code) {
  return missing(db.prepare(`
    SELECT a.*,s.closed AS source_closed,s.epoch AS source_epoch,p.closed AS plot_closed,c.closed AS credential_closed
    FROM assignments a JOIN sources s ON a.source=s.code JOIN plots p ON a.plot=p.code
    JOIN credentials c ON a.source=c.source AND a.epoch=c.epoch WHERE a.code=?
  `).get(id(code)), '没有对应观测试段');
}

function publicRow(row) {
  return { code: row.code, source: row.source, plot: row.plot, epoch: row.epoch, starts: row.starts, ends: row.ends,
    expected: row.expected, channels: JSON.parse(row.channels), canceled: row.canceled };
}

export function open(db, at, raw, journal) {
  record(raw, ['assignment', 'source', 'starts', 'ends', 'channels', 'expected']);
  const code = id(raw.assignment);
  const origin = sources.source(db, raw.source);
  const plot = plots.lookup(db, origin.plot);
  if (origin.closed !== null || plot.closed !== null) fail('closed', '采集端或观测区已关闭');
  const starts = integer(raw.starts, '开始', at, at + 86400 * 30);
  const ends = integer(raw.ends, '结束', starts + 1, starts + 86400);
  const channels = distinct(raw.channels, one => choose(one, CHANNELS, '观测量'));
  const expected = integer(raw.expected, '预期帧数', 1, MAX_EXPECTED);
  const same = db.prepare('SELECT code FROM assignments WHERE code=? OR (source=? AND canceled IS NULL AND starts<? AND ends>?)')
    .get(code, origin.code, ends, starts);
  if (same) fail('overlap', '采集端已有冲突时段或相同编号');
  db.prepare('INSERT INTO assignments VALUES (?,?,?,?,?,?,?,?,NULL,?)')
    .run(code, origin.code, origin.plot, origin.epoch, starts, ends, canonical(channels), at, expected);
  db.prepare('INSERT INTO lanes(assignment,head) VALUES (?,?)').run(code, ZERO);
  const info = { source: origin.code, plot: origin.plot, epoch: origin.epoch, starts, ends, channels, expected };
  journal.append(db, at, 'assignment-opened', code, info);
  return { assignment: code, ...info };
}

export function cancel(db, at, raw, journal) {
  record(raw, ['assignment', 'reason']);
  const row = lookup(db, raw.assignment);
  const reason = text(raw.reason);
  if (row.canceled !== null) return { assignment: row.code, changed: false };
  db.prepare('UPDATE assignments SET canceled=? WHERE code=?').run(at, row.code);
  journal.append(db, at, 'assignment-canceled', row.code, { reason });
  return { assignment: row.code, changed: true };
}

export function active(row, at) {
  if (row.canceled !== null) return 'assignment-canceled';
  if (row.plot_closed !== null || row.source_closed !== null) return 'source-closed';
  if (row.credential_closed !== null || row.epoch !== row.source_epoch) return 'credential-closed';
  if (at >= row.ends + GRACE) return 'intake-expired';
  return null;
}

export function list(db, raw) {
  record(raw, [], ['after', 'limit', 'plot']);
  const after = raw.after === undefined ? '' : id(raw.after);
  const limit = integer(raw.limit ?? 25, '页长', 1, 100);
  const filter = raw.plot === undefined ? null : id(raw.plot);
  const rows = db.prepare('SELECT * FROM assignments WHERE code>? AND (? IS NULL OR plot=?) ORDER BY code LIMIT ?')
    .all(after, filter, filter, limit + 1);
  return selectPage(rows.map(publicRow), limit, 'code');
}
