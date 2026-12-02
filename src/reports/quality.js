import { record, integer, id, page, selectPage, choose } from '../contract.js';
import * as schedule from '../registry/schedule.js';

function observationIndex(db,assignment,seq) {
  const rows=db.prepare('SELECT channel,amount,quality,stamp FROM observations WHERE assignment=? AND seq=? ORDER BY channel')
    .all(assignment,seq);
  return new Map(rows.map(one=>[one.channel,one]));
}

export function dashboard(db,raw) {
  record(raw,['assignment'],['after','limit','onlyProblems']);
  const assignment=schedule.lookup(db,raw.assignment);
  const {after,limit}=page(raw,180);
  const only=raw.onlyProblems===undefined?false:choose(raw.onlyProblems,[true,false],'仅问题');
  const expected=JSON.parse(assignment.channels);
  const packets=db.prepare('SELECT seq,state,reason FROM packets WHERE assignment=? ORDER BY seq').all(assignment.code);
  const index=new Map(packets.map(row=>[row.seq,row]));
  const items=[];
  for(let seq=after+1;seq<=assignment.expected;seq++) {
    const packet=index.get(seq);
    const observed=observationIndex(db,assignment.code,seq);
    const status=packet?.state??'missing';
    const channels=expected.map(channel=>{
      const item=observed.get(channel);
      if(status!=='accepted') return {channel,status:'unavailable',value:null};
      if(!item) return {channel,status:'omitted',value:null};
      if(item.quality!=='ok') return {channel,status:'uncertain',value:null};
      return {channel,status:'usable',value:item.amount};
    });
    const problems=status!=='accepted'||channels.some(item=>item.status!=='usable');
    if(!only||problems) items.push({seq,status,reason:packet?.reason??null,channels,problems});
    if(items.length>limit) break;
  }
  return {assignment:assignment.code,expected:assignment.expected,...selectPage(items,limit,'seq')};
}

export function overview(db,raw) {
  record(raw,['assignment']);
  const assignment=schedule.lookup(db,raw.assignment);
  const ranges=db.prepare('SELECT state,count(*) AS count FROM packets WHERE assignment=? GROUP BY state')
    .all(assignment.code);
  const counts=Object.fromEntries(ranges.map(row=>[row.state,row.count]));
  const channels=JSON.parse(assignment.channels).map(channel=>{
    const stored=db.prepare(`
      SELECT count(*) AS total,sum(CASE WHEN quality='ok' THEN 1 ELSE 0 END) AS usable
      FROM observations WHERE assignment=? AND channel=?
    `).get(assignment.code,channel);
    const accepted=counts.accepted??0;
    return {channel,expected:assignment.expected,usable:stored.usable??0,
      uncertain:stored.total-(stored.usable??0),omitted:accepted-stored.total,notAccepted:assignment.expected-accepted};
  });
  return {assignment:assignment.code,expected:assignment.expected,accepted:counts.accepted??0,
    waiting:counts.waiting??0,rejected:counts.rejected??0,
    absent:assignment.expected-ranges.reduce((sum,one)=>sum+one.count,0),channels};
}
