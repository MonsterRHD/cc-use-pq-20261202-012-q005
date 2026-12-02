import { record, id, integer, fail, digest } from '../contract.js';
import * as plots from '../registry/plots.js';
import { CHANNELS } from '../registry/schedule.js';

export function scope(db, raw) {
  record(raw, ['plot', 'starts', 'ends']);
  const plot = plots.lookup(db, raw.plot).code;
  const starts = integer(raw.starts, '开始时间');
  const ends = integer(raw.ends, '结束时间', starts + 1, starts + 86400);
  return { plot, starts, ends };
}

function units(db, cut) {
  return db.prepare(`
    SELECT a.*,l.high,l.head,l.status FROM assignments a JOIN lanes l ON a.code=l.assignment
      WHERE a.plot=? AND a.starts<? AND a.ends>? ORDER BY a.code
  `).all(cut.plot, cut.ends, cut.starts);
}

function summarizeChannel(records, channel, reasons) {
  const selected = records.filter(one => one.channel === channel);
  const valid = selected.filter(one => one.quality === 'ok');
  const counts = valid.map(one => one.amount);
  return { channel, accepted: selected.length, valid: valid.length, uncertain: selected.length - valid.length,
    value: reasons.length || !valid.length ? null : {
      min: Math.min(...counts), max: Math.max(...counts), sum: counts.reduce((a, b) => a + b, 0),
      count: counts.length
    }, reasons };
}

export function sourceCoverage(db, entry, cut) {
  const channels = JSON.parse(entry.channels);
  const selected = db.prepare(`
    SELECT o.* FROM observations o WHERE assignment=? AND stamp>=? AND stamp<?
      ORDER BY seq,channel
  `).all(entry.code, cut.starts, cut.ends);
  const unresolved = db.prepare('SELECT number,seq,reason,state FROM anomalies WHERE assignment=? ORDER BY number')
    .all(entry.code);
  const missing = entry.expected - entry.high;
  const partial = entry.starts < cut.starts || entry.ends > cut.ends;
  const reasons = [];
  if (missing) reasons.push('missing-packets');
  if (partial) reasons.push('partial-assignment');
  if (unresolved.some(one => ['different-packet', 'broken-chain', 'time-order'].includes(one.reason))) {
    reasons.push('chain-conflict');
  }
  if (entry.status === 'open') reasons.push('not-sealed');
  for (const channel of channels) {
    if (selected.filter(one => one.channel === channel && one.quality === 'ok').length !== entry.expected) reasons.push('unusable-' + channel);
  }
  const evidence = db.prepare("SELECT seq,checksum FROM packets WHERE assignment=? AND state='accepted' ORDER BY seq")
    .all(entry.code);
  return { assignment: entry.code, source: entry.source, epoch: entry.epoch, expected: entry.expected,
    accepted: entry.high, state: entry.status, bounds: { starts: entry.starts, ends: entry.ends }, reasons,
    channels: channels.map(channel => summarizeChannel(selected, channel, reasons)),
    evidence, anomalies: unresolved.map(one => ({ ...one })) };
}

export function collect(db, cut) {
  const assignments = units(db, cut).map(entry => sourceCoverage(db, entry, cut));
  const metrics = CHANNELS.map(channel => {
    const participating = assignments.flatMap(entry => entry.channels.filter(one => one.channel === channel));
    const usable = participating.length > 0 && participating.every(one => one.value !== null);
    const totals = participating.map(one => one.value).filter(Boolean);
    return { channel, contributors: participating.length, usable, value: usable ? {
      count: totals.reduce((a, one) => a + one.count, 0),
      sum: totals.reduce((a, one) => a + one.sum, 0),
      min: Math.min(...totals.map(one => one.min)), max: Math.max(...totals.map(one => one.max))
    } : null };
  });
  const state = assignments.length && assignments.every(one => !one.reasons.length) ? 'complete' : 'incomplete';
  return { format: 1, scope: cut, state, assignments, metrics };
}

export function preview(db, raw) {
  const cut = scope(db, raw);
  const summary = collect(db, cut);
  return { summary, checksum: digest(summary) };
}
