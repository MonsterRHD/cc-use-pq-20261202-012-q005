import { record, integer, fail, canonical } from '../contract.js';
import { missing } from '../persistence/database.js';

function fetch(db, number) {
  const row=missing(db.prepare('SELECT * FROM reports WHERE number=?').get(integer(number,'报告号',1)));
  return { row, summary:JSON.parse(row.summary) };
}

function marks(summary) {
  return new Map(summary.assignments.map(assignment => [assignment.assignment,assignment]));
}

function changes(left, right) {
  const before=marks(left);
  const after=marks(right);
  const keys=Array.from(new Set([...before.keys(),...after.keys()])).sort();
  const result=[];
  for (const key of keys) {
    const original=before.get(key);
    const replacement=after.get(key);
    if (!original || !replacement) {
      result.push({assignment:key,kind:original?'removed':'added',before:original?.accepted??null,after:replacement?.accepted??null});
    } else if (canonical(original)!==canonical(replacement)) {
      const old=new Map(original.evidence.map(one=>[one.seq,one.checksum]));
      const current=new Map(replacement.evidence.map(one=>[one.seq,one.checksum]));
      const changed=[...current].filter(([seq,value])=>old.get(seq)!==value).map(([seq])=>seq);
      const removed=[...old.keys()].filter(seq=>!current.has(seq));
      result.push({assignment:key,kind:'changed',changed,removed,before:original.reasons,after:replacement.reasons});
    }
  }
  return result;
}

export function compare(db, raw) {
  record(raw,['left','right']);
  const a=fetch(db,raw.left);
  const b=fetch(db,raw.right);
  if (a.row.plot!==b.row.plot || a.row.starts!==b.row.starts || a.row.ends!==b.row.ends) {
    fail('scope','报告的观测区间不同');
  }
  if (a.row.revision>=b.row.revision) fail('revision','报告次序不符');
  return {
    scope:a.summary.scope,
    left:{number:a.row.number,status:a.row.status,checksum:a.row.checksum},
    right:{number:b.row.number,status:b.row.status,checksum:b.row.checksum},
    assignments:changes(a.summary,b.summary),
    metrics:a.summary.metrics.map(original=>{
      const current=b.summary.metrics.find(one=>one.channel===original.channel);
      return {channel:original.channel,before:original.value,after:current?.value??null};
    })
  };
}

export function sourceProof(db, raw) {
  record(raw,['report','assignment']);
  const {row,summary}=fetch(db,raw.report);
  const entry=missing(summary.assignments.find(one=>one.assignment===raw.assignment),'报告未包含该时段');
  return {number:row.number,checksum:row.checksum,status:row.status,
    assignment:entry.assignment,epoch:entry.epoch,bounds:entry.bounds,head:entry.evidence.at(-1)?.checksum??null,
    frames:entry.evidence,usable:entry.reasons.length===0};
}
