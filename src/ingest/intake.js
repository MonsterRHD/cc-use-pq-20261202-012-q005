import { canonical, digest, fail, record, id, integer } from '../contract.js';
import * as schedule from '../registry/schedule.js';
import * as sources from '../registry/sources.js';
import * as wire from './wire.js';
import * as queue from './queue.js';

export function sweep(db, at, journal) {
  const rows = db.prepare("SELECT assignment FROM lanes WHERE status!='sealed' ORDER BY assignment").all();
  let sealed = 0;
  for (const entry of rows) {
    const assignment = schedule.lookup(db, entry.assignment);
    const reason = schedule.active(assignment, at);
    if (reason && queue.close(db, at, assignment, journal, reason)) sealed++;
  }
  return { sealed };
}

export function accept(db, at, raw, journal) {
  record(raw, ['value', 'proof']);
  const unverified = wire.packet(raw.value);
  const assignment = schedule.lookup(db, unverified.assignment);
  if (unverified.source !== assignment.source || unverified.epoch !== assignment.epoch) fail('scope', '身份与时段不符');
  const key = sources.material(db, assignment.source, assignment.epoch);
  const { value, checksum } = wire.authenticate(key.secret, raw);
  wire.validateScope(assignment, value, at);
  const prior = db.prepare('SELECT checksum,state FROM packets WHERE assignment=? AND seq=?').get(assignment.code, value.seq);
  const reason = schedule.active(assignment, at);
  if (reason && prior?.checksum !== checksum) fail('intake_closed', '观测接收权限已结束');
  const outcome = queue.enqueue(db, at, value, raw, checksum, journal);
  const progressed = outcome.state === 'conflict' ? [] : queue.drain(db, at, assignment.code, journal);
  const lane = queue.lane(db, assignment.code);
  const final = db.prepare('SELECT state FROM packets WHERE assignment=? AND seq=?').get(assignment.code, value.seq);
  const receipt = { format: 1, assignment: assignment.code, seq: value.seq, checksum,
    state: outcome.state === 'conflict' ? 'conflict' : final.state, duplicate: outcome.duplicate,
    high: lane.high, head: lane.head, at, progressed };
  const signed = wire.receipt(journal.secret, receipt);
  const saved = db.prepare('INSERT OR IGNORE INTO receipts(assignment,seq,checksum,payload,proof,at) VALUES (?,?,?,?,?,?)')
    .run(assignment.code,value.seq,checksum,canonical(receipt),signed.proof,at);
  if (saved.changes) journal.append(db,at,'receipt-issued',assignment.code,{
    number:Number(saved.lastInsertRowid), seq:value.seq, checksum, proofHash:digest(signed)
  });
  return signed;
}
