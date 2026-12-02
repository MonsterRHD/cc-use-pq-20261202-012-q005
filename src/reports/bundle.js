import { record, integer, canonical, digest, id, hashValue, fail } from '../contract.js';
import { missing } from '../persistence/database.js';
import { receipt, receiptPublic, verifyReceipt } from '../ingest/wire.js';
import * as historical from './historical.js';

export function prepare(db,raw,journal) {
  record(raw,['report']);
  const number=integer(raw.report,'报告号',1);
  const row=missing(db.prepare('SELECT * FROM reports WHERE number=?').get(number));
  const checked=historical.review(db,{report:number},journal);
  if (!checked.valid) fail('integrity','已发布报告不能按原始事实复核');
  const summary=JSON.parse(row.summary);
  const entries=summary.assignments.map(one=>({
    assignment:one.assignment, epoch:one.epoch, accepted:one.accepted,
    evidence:one.evidence.map(frame=> {
      const signed=db.prepare(`
        SELECT payload,proof FROM receipts WHERE assignment=? AND seq=? AND checksum=?
          AND json_extract(payload,'$.state')='accepted'
        ORDER BY number LIMIT 1
      `).get(one.assignment,frame.seq,frame.checksum);
      return {seq:frame.seq,checksum:frame.checksum,receipt:signed?{value:JSON.parse(signed.payload),proof:signed.proof}:null};
    })
  }));
  const value={format:1,kind:'report-bundle',number,revision:row.revision,issued:row.created,summary,
    checksum:row.checksum,entries};
  return receipt(journal.secret,value);
}

function validateFrame(publicKey,frame,assignment) {
  record(frame,['seq','checksum','receipt']);
  integer(frame.seq,'序号',1,180);
  hashValue(frame.checksum);
  if (frame.receipt===null) return false;
  if (!verifyReceipt(publicKey,frame.receipt)) fail('bundle','单帧回执签章不符');
  const actual=frame.receipt.value;
  if (actual.assignment!==assignment||actual.seq!==frame.seq||
      actual.checksum!==frame.checksum||actual.state!=='accepted'||actual.high<frame.seq) {
    fail('bundle','单帧回执与报告引用不相符');
  }
  return true;
}

function verifyEntry(publicKey,entry,expected) {
  record(entry,['assignment','epoch','accepted','evidence']);
  id(entry.assignment);
  integer(entry.epoch,'代次',1);
  integer(entry.accepted,'确认数',0,180);
  if (entry.assignment!==expected.assignment||entry.epoch!==expected.epoch||
      entry.accepted!==expected.accepted||!Array.isArray(entry.evidence)||
      entry.evidence.length!==expected.evidence.length) fail('bundle','时段引用范围不符');
  let confirmed=0;
  for (const [index,frame] of entry.evidence.entries()) {
    if (frame.seq!==expected.evidence[index].seq||frame.checksum!==expected.evidence[index].checksum) {
      fail('bundle','帧引用发生改变');
    }
    if (validateFrame(publicKey,frame,entry.assignment)) confirmed++;
  }
  return {assignment:entry.assignment,accepted:entry.accepted,independentReceipts:confirmed};
}

export function verifyBundle(publicKey,raw) {
  if (!verifyReceipt(publicKey,raw)) return {valid:false,reason:'signature'};
  const value=record(raw.value,['format','kind','number','revision','issued','summary','checksum','entries']);
  integer(value.format,'格式',1,1);
  integer(value.number,'报告号',1);
  integer(value.revision,'修订',1);
  integer(value.issued,'时间');
  if (value.kind!=='report-bundle'||digest(value.summary)!==value.checksum) return {valid:false,reason:'report'};
  if (!Array.isArray(value.entries)||!Array.isArray(value.summary.assignments)||
      value.entries.length!==value.summary.assignments.length) return {valid:false,reason:'scope'};
  try {
    const groups=value.entries.map((entry,index)=>verifyEntry(publicKey,entry,value.summary.assignments[index]));
    return {valid:true,number:value.number,checksum:value.checksum,groups,independentReceiptCount:
      groups.reduce((n,group)=>n+group.independentReceipts,0), currentStatus:'unknown-offline'};
  } catch {
    return {valid:false,reason:'binding'};
  }
}
