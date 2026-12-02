import { record, id, integer, page, selectPage } from '../contract.js';
import { missing } from '../persistence/database.js';
import * as schedule from './schedule.js';

export function timeline(db,raw) {
  record(raw,['source'],['after','limit']);
  const source=missing(db.prepare('SELECT * FROM sources WHERE code=?').get(id(raw.source)));
  const {after,limit}=page(raw);
  const rows=db.prepare('SELECT epoch,opened,closed FROM credentials WHERE source=? AND epoch>? ORDER BY epoch LIMIT ?')
    .all(source.code,after,limit+1);
  const items=rows.map(row=>{
    const count=db.prepare(`
      SELECT count(*) AS assigned,coalesce(sum(expected),0) AS expected,
        coalesce(sum(high),0) AS accepted
      FROM assignments a JOIN lanes l ON l.assignment=a.code WHERE a.source=? AND a.epoch=?
    `).get(source.code,row.epoch);
    return {...row,...count,active:row.epoch===source.epoch&&row.closed===null&&source.closed===null};
  });
  return {source:source.code,plot:source.plot,...selectPage(items,limit,'epoch')};
}

function crossing(row,from,until) {
  return Math.max(row.starts,from)<Math.min(row.ends,until);
}

export function calendar(db,at,raw) {
  record(raw,['plot','starts','ends'],['after','limit']);
  const plot=id(raw.plot);
  missing(db.prepare('SELECT code FROM plots WHERE code=?').get(plot));
  const starts=integer(raw.starts,'开始');
  const ends=integer(raw.ends,'截止',starts+1,starts+86400);
  const after=raw.after===undefined?'':id(raw.after);
  const limit=integer(raw.limit??25,'页长',1,80);
  const rows=db.prepare(`
    SELECT s.code,s.label,s.opened,s.closed,s.epoch,
      (SELECT count(*) FROM assignments a WHERE a.source=s.code AND a.starts<? AND a.ends>?) AS windows
      FROM sources s WHERE s.plot=? AND s.code>? ORDER BY s.code LIMIT ?
  `).all(ends,starts,plot,after,limit+1);
  const items=[];
  for (const source of rows.slice(0,limit)) {
    const activeWindows=db.prepare(`
      SELECT a.*,l.high,l.status FROM assignments a JOIN lanes l ON a.code=l.assignment
      WHERE a.source=? AND a.starts<? AND a.ends>? ORDER BY a.starts,a.code
    `).all(source.code,ends,starts);
    const boundaries=[starts,ends];
    for (const entry of activeWindows) {
      boundaries.push(Math.max(starts,entry.starts));
      boundaries.push(Math.min(ends,entry.ends));
    }
    const sorted=[...new Set(boundaries)].sort((a,b)=>a-b);
    const spans=[];
    for (let index=1;index<sorted.length;index++) {
      const from=sorted[index-1];
      const until=sorted[index];
      const matched=activeWindows.filter(row=>crossing(row,from,until));
      spans.push({from,until,assignments:matched.map(row=>({code:row.code,epoch:row.epoch,
        complete:row.high===row.expected&&row.status==='sealed',
        active:schedule.active(schedule.lookup(db,row.code),at)===null})),unplanned:matched.length===0});
    }
    items.push({source:source.code,label:source.label,epoch:source.epoch,closed:source.closed,spans});
  }
  return {plot,starts,ends,items,next:rows.length>limit?rows[limit-1].code:null};
}
