import { digest, canonical, sign, matches } from '../contract.js';
import { ZERO } from './journal.js';
import * as reconstruction from './reconstruct.js';
import * as receipts from '../reports/receipts.js';
import * as wire from '../ingest/wire.js';

function issue(group, code, reason) {
  return { group, code, reason };
}

function bySubject(db) {
  const result = new Map();
  for (const row of db.prepare('SELECT * FROM journal ORDER BY number').all()) {
    if (!result.has(row.subject)) result.set(row.subject, []);
    result.get(row.subject).push({ ...row, details: JSON.parse(row.details) });
  }
  return result;
}

function one(events, kind, predicate = () => true) {
  const matches = events.filter(entry => entry.kind === kind && predicate(entry.details));
  return matches.length === 1 ? matches[0] : null;
}

function equal(left, right) {
  return canonical(left) === canonical(right);
}

function registrations(db, events) {
  const findings = [];
  for (const plot of db.prepare('SELECT * FROM plots').all()) {
    const history = events.get(plot.code) ?? [];
    const created = one(history, 'plot-created');
    const closed = one(history, 'plot-closed');
    if (!created || created.at !== plot.opened || created.details.label !== plot.label ||
        (closed?.at ?? null) !== plot.closed) findings.push(issue('plot', plot.code, 'registration'));
  }
  for (const source of db.prepare('SELECT * FROM sources').all()) {
    const history = events.get(source.code) ?? [];
    const start = one(history, 'source-added');
    if (!start || !equal({ plot:start.details.plot,label:start.details.label,epoch:start.details.epoch }, { plot: source.plot, label: source.label, epoch: 1 }) ||
        start.at !== source.opened) findings.push(issue('source', source.code, 'registration'));
    const rows = db.prepare('SELECT * FROM credentials WHERE source=? ORDER BY epoch').all(source.code);
    if (rows.length !== source.epoch) findings.push(issue('source', source.code, 'epochs'));
    const retired = one(history, 'source-retired');
    if ((retired?.at ?? null) !== source.closed) findings.push(issue('source', source.code, 'retired'));
    for (const [offset, row] of rows.entries()) {
      const opening = offset === 0 ? start : one(history, 'source-rotated', value => value.epoch === row.epoch);
      if (row.epoch !== offset + 1 || opening?.at !== row.opened || opening?.details.commitment !== digest(row.secret) ||
          row.closed !== (rows[offset + 1]?.opened ?? source.closed)) {
        findings.push(issue('source', source.code, 'epoch-boundary'));
      }
    }
  }
  return findings;
}

function assignments(db, events) {
  const result = [];
  for (const row of db.prepare('SELECT * FROM assignments').all()) {
    const history = events.get(row.code) ?? [];
    const created = one(history, 'assignment-opened');
    const stopped = one(history, 'assignment-canceled');
    const expected = { source: row.source, plot: row.plot, epoch: row.epoch, starts: row.starts, ends: row.ends,
      channels: JSON.parse(row.channels), expected: row.expected };
    if (!created || !equal(created.details, expected) || created.at !== row.created ||
        (stopped?.at ?? null) !== row.canceled) result.push(issue('assignment', row.code, 'authorization'));
  }
  return result;
}

function stream(db, lane, history) {
  const results = [];
  const assignment = db.prepare('SELECT * FROM assignments WHERE code=?').get(lane.assignment);
  const material = db.prepare('SELECT secret FROM credentials WHERE source=? AND epoch=?').get(assignment.source, assignment.epoch);
  const packets = db.prepare('SELECT * FROM packets WHERE assignment=? ORDER BY seq').all(lane.assignment);
  let head = ZERO;
  let high = 0;
  let lastStamp = 0;
  for (const row of packets) {
    try {
      const parsed = JSON.parse(row.envelope);
      const { value, checksum } = wire.authenticate(material.secret, parsed);
      wire.validateScope(assignment, value, row.received);
      if (checksum !== row.checksum || value.seq !== row.seq || value.previous !== row.previous) {
        results.push(issue('packet', lane.assignment + '/' + row.seq, 'binding'));
      }
      const stored = one(history, 'packet-stored', item => item.seq === row.seq);
      const accepted = one(history, 'packet-accepted', item => item.seq === row.seq);
      if (!stored || stored.details.checksum !== row.checksum || stored.at !== row.received ||
          Boolean(accepted) !== (row.state === 'accepted') || (accepted && accepted.details.checksum !== checksum)) {
        results.push(issue('packet', lane.assignment + '/' + row.seq, 'event'));
      }
      const observations = db.prepare('SELECT channel,stamp,amount,quality,received FROM observations WHERE assignment=? AND seq=? ORDER BY channel')
        .all(lane.assignment, row.seq);
      if (row.state === 'accepted') {
        const facts = value.readings.map(item => ({ channel: item.channel, stamp: value.stamp, amount: item.value,
          quality: item.quality, received: row.received })).sort((a,b) => a.channel.localeCompare(b.channel));
        if (value.seq !== high + 1 || value.previous !== head || value.stamp < lastStamp || !equal(observations, facts)) {
          results.push(issue('packet', lane.assignment + '/' + row.seq, 'continuity'));
        }
        high = value.seq;
        head = checksum;
        lastStamp = value.stamp;
      } else if (observations.length) {
        results.push(issue('packet', lane.assignment + '/' + row.seq, 'unaccepted-observations'));
      }
    } catch {
      results.push(issue('packet', lane.assignment + '/' + row.seq, 'invalid'));
    }
  }
  if (lane.high !== high || lane.head !== head) results.push(issue('lane', lane.assignment, 'head'));
  const sealed = one(history, 'lane-sealed');
  if (Boolean(sealed) !== (lane.status === 'sealed') || (sealed && sealed.details.high !== lane.high)) {
    results.push(issue('lane', lane.assignment, 'seal'));
  }
  const conflict = history.some(entry => entry.kind === 'anomaly-opened' &&
    ['different-packet','broken-chain','time-order'].includes(entry.details.reason));
  if ((lane.status === 'blocked' && !conflict) || (lane.status === 'open' && conflict)) {
    results.push(issue('lane', lane.assignment, 'conflict'));
  }
  return results;
}

function anomalyEvidence(db, events) {
  const findings = [];
  for (const row of db.prepare('SELECT * FROM anomalies').all()) {
    const history = events.get(row.assignment) ?? [];
    const opened = one(history, 'anomaly-opened', one => one.number === row.number);
    const closed = one(history, 'anomaly-reviewed', one => one.number === row.number);
    if (!opened || opened.at !== row.observed || opened.details.checksum !== row.digest ||
        opened.details.seq !== row.seq || opened.details.reason !== row.reason ||
        (closed?.at ?? null) !== row.resolved || (closed?.details.note ?? null) !== row.note ||
        (row.state === 'reviewed') !== Boolean(closed)) {
      findings.push(issue('anomaly', String(row.number), 'evidence'));
    }
  }
  return findings;
}

function reports(db, events) {
  const result = [];
  for (const row of db.prepare('SELECT * FROM reports').all()) {
    const history = events.get(String(row.number)) ?? [];
    const created = one(history, 'report-published');
    const closed = one(history, 'report-withdrawn');
    const summary = JSON.parse(row.summary);
    if (!created || created.at !== row.created || created.details.checksum !== row.checksum ||
        digest(summary) !== row.checksum || summary.scope.plot !== row.plot ||
        summary.scope.starts !== row.starts || summary.scope.ends !== row.ends ||
        created.details.revision !== row.revision || created.details.prior !== row.prior) {
      result.push(issue('report', String(row.number), 'statement'));
    }
    for (const component of summary.assignments) {
      for (const item of component.evidence) {
        const source = db.prepare('SELECT checksum,state FROM packets WHERE assignment=? AND seq=?')
          .get(component.assignment, item.seq);
        if (!source || source.checksum !== item.checksum || source.state !== 'accepted') {
          result.push(issue('report', String(row.number), 'source'));
        }
      }
    }
    const successor = db.prepare('SELECT number FROM reports WHERE prior=?').get(row.number);
    if (closed && row.status !== 'withdrawn' || !closed && row.status !== (successor ? 'superseded' : 'published')) {
      result.push(issue('report', String(row.number), 'status'));
    }
  }
  return result;
}

export function inspect(db, journal) {
  const sqlite = db.prepare('PRAGMA integrity_check(1)').get().integrity_check === 'ok';
  const references = db.prepare('PRAGMA foreign_key_check').all().length === 0;
  let chain;
  try { chain = journal.verify(db); } catch { chain = { ok: false, reason: 'malformed' }; }
  const findings = [];
  if (sqlite && references && chain.ok) {
    try {
      const events = bySubject(db);
      findings.push(...registrations(db, events), ...assignments(db, events));
      for (const row of db.prepare('SELECT * FROM lanes').all()) {
        findings.push(...stream(db, row, events.get(row.assignment) ?? []));
      }
      findings.push(...anomalyEvidence(db, events), ...reports(db, events), ...reconstruction.compare(db,events), ...receipts.audit(db,events,journal));
    } catch {
      findings.push(issue('storage', 'internal', 'malformed'));
    }
  }
  const counts = Object.fromEntries(['plots','sources','assignments','packets','observations','anomalies','reports','receipts']
    .map(table => [table, db.prepare('SELECT count(*) AS value FROM '+table).get().value]));
  return { ok: sqlite && references && chain.ok && !findings.length, sqlite, references, chain, findings: findings.slice(0,100), counts };
}
