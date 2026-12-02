import { record, digest, canonical, integer, text, fail, sign, matches, page, selectPage } from '../contract.js';
import { missing } from '../persistence/database.js';
import * as coverage from './coverage.js';

function latest(db, scope) {
  return db.prepare('SELECT * FROM reports WHERE plot=? AND starts=? AND ends=? ORDER BY revision DESC LIMIT 1')
    .get(scope.plot, scope.starts, scope.ends);
}

function descriptor(row) {
  return { number: row.number, plot: row.plot, starts: row.starts, ends: row.ends, revision: row.revision,
    checksum: row.checksum, created: row.created, status: row.status, prior: row.prior };
}

function saved(db, number) {
  return missing(db.prepare('SELECT * FROM reports WHERE number=?').get(integer(number, '报告号', 1)));
}

export function create(db, at, raw, journal) {
  record(raw, ['plot', 'starts', 'ends', 'expectChecksum'], ['prior']);
  const cut = coverage.scope(db, { plot: raw.plot, starts: raw.starts, ends: raw.ends });
  if (cut.ends > at) fail('time', '报告区间尚未结束');
  const summary = coverage.collect(db, cut);
  const checksum = digest(summary);
  if (checksum !== raw.expectChecksum) fail('stale', '观测证据或复核记录已改变，请重新预览');
  const before = latest(db, cut);
  const intended = raw.prior === undefined ? null : integer(raw.prior, '上一份报告号', 1);
  if ((before?.number ?? null) !== intended) fail('revision', '必须从最新已发布报告承接');
  if (before && before.checksum === checksum) return descriptor(before);
  if (summary.state !== 'complete') fail('coverage', '接收证据不完整，不能发布可用报告');
  const revision = (before?.revision ?? 0) + 1;
  if (before?.status === 'published') {
    db.prepare("UPDATE reports SET status='superseded' WHERE number=?").run(before.number);
  }
  const inserted = db.prepare(`
    INSERT INTO reports(plot,starts,ends,revision,summary,checksum,created,status,prior)
      VALUES(?,?,?,?,?,?,?,'published',?)
  `).run(cut.plot, cut.starts, cut.ends, revision, canonical(summary), checksum, at, intended);
  const number = Number(inserted.lastInsertRowid);
  journal.append(db, at, 'report-published', String(number), { ...cut, revision, checksum, prior: intended });
  return descriptor(saved(db, number));
}

export function withdraw(db, at, raw, journal) {
  record(raw, ['report', 'note']);
  const row = saved(db, raw.report);
  const note = text(raw.note, '撤下说明');
  if (row.status !== 'published') return { number: row.number, changed: false, status: row.status };
  db.prepare("UPDATE reports SET status='withdrawn' WHERE number=?").run(row.number);
  journal.append(db, at, 'report-withdrawn', String(row.number), { note });
  return { number: row.number, changed: true, status: 'withdrawn' };
}

export function view(db, raw) {
  record(raw, ['report']);
  const row = saved(db, raw.report);
  return { ...descriptor(row), summary: JSON.parse(row.summary) };
}

export function list(db, raw) {
  record(raw, [], ['plot', 'after', 'limit']);
  const { after, limit } = page(raw);
  const plot = raw.plot ?? null;
  const rows = db.prepare('SELECT * FROM reports WHERE number>? AND (? IS NULL OR plot=?) ORDER BY number LIMIT ?')
    .all(after, plot, plot, limit + 1);
  return selectPage(rows.map(descriptor), limit, 'number');
}

export function issue(db, raw, journal) {
  record(raw, ['report']);
  const row = saved(db, raw.report);
  const value = { format: 1, number: row.number, revision: row.revision, plot: row.plot,
    starts: row.starts, ends: row.ends, created: row.created, checksum: row.checksum };
  return { value, proof: sign(journal.secret, 'report', value) };
}

export function verify(db, raw, journal) {
  record(raw, ['value', 'proof']);
  if (!matches(sign(journal.secret, 'report', raw.value), raw.proof)) return { valid: false, reason: 'signature' };
  const expected = issue(db, { report: raw.value.number }, journal).value;
  const row = saved(db, raw.value.number);
  return { valid: canonical(expected) === canonical(raw.value) && digest(JSON.parse(row.summary)) === row.checksum,
    status: row.status };
}
