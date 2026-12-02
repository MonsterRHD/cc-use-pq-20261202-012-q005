import { record, id, integer, choose, digest } from '../contract.js';
import { missing } from '../persistence/database.js';
import * as schedule from '../registry/schedule.js';
import { reconstructLane } from '../persistence/reconstruct.js';

function reasons(bits,expected) {
  const missing=[];
  let left=null;
  for (let seq=1;seq<=expected;seq++) {
    if (!bits.has(seq)) {
      if (left===null) left=seq;
    } else if (left!==null) {
      missing.push({from:left,through:seq-1});
      left=null;
    }
  }
  if (left!==null) missing.push({from:left,through:expected});
  return missing;
}

export function diagnosis(db,at,raw,journal) {
  record(raw,['assignment'],['through']);
  const assignment=schedule.lookup(db,raw.assignment);
  const current=journal.verify(db);
  if (!current.ok) return {ok:false,reason:'journal'};
  const through=integer(raw.through??current.number,'审查截点',0,current.number);
  const history=db.prepare('SELECT * FROM journal WHERE subject=? AND number<=? ORDER BY number')
    .all(assignment.code,through).map(row=>({...row,details:JSON.parse(row.details)}));
  if (!history.some(one=>one.kind==='assignment-opened')) return {ok:false,reason:'not-enrolled'};
  const state=reconstructLane(history,assignment.expected);
  if (!state.ok) return state;
  const stored=new Set(state.stored.keys());
  const applied=new Set(state.accepted);
  const waits=Array.from(stored).filter(seq=>!applied.has(seq)&&!state.stopped.has(seq)).sort((a,b)=>a-b);
  const recovered=history.filter(one=>one.kind==='packet-accepted').map(one=>{
    const arrived=state.stored.get(one.details.seq).at;
    return {seq:one.details.seq,stored:arrived,accepted:one.at,delay:one.at-arrived};
  });
  return {
    ok:true, assignment:assignment.code, through, head:state.head, high:state.high,
    laneStatus:state.status, expected:assignment.expected, stored:stored.size, waiting:waits,
    missing:reasons(stored,assignment.expected), unapplied:reasons(applied,assignment.expected),
    stopped:[...state.stopped].map(([seq,reason])=>({seq,reason})), recovered,
    intakeNow:schedule.active(assignment,at)
  };
}

export function evidenceIndex(db,raw) {
  record(raw,['assignment','seq']);
  const assignment=schedule.lookup(db,raw.assignment);
  const seq=integer(raw.seq,'帧序号',1,assignment.expected);
  const packet=db.prepare('SELECT seq,checksum,state,reason,received FROM packets WHERE assignment=? AND seq=?').get(assignment.code,seq);
  const eventRows=db.prepare('SELECT number,at,kind,details,signature FROM journal WHERE subject=? ORDER BY number')
    .all(assignment.code);
  const history=eventRows.map(row=>({...row,details:JSON.parse(row.details)}))
    .filter(row=>row.details.seq===seq);
  const acknowledgements=db.prepare('SELECT number,at,checksum,payload,proof FROM receipts WHERE assignment=? AND seq=? ORDER BY number')
    .all(assignment.code,seq).map(row=>({number:row.number,at:row.at,checksum:row.checksum,state:JSON.parse(row.payload).state}));
  return {assignment:assignment.code,seq,packet:packet??null,events:history,acknowledgements,
    evidence:history.length?digest(history):null};
}
