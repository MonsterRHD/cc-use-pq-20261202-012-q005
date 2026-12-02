import { canonical, digest } from '../contract.js';

function contact(group,code,reason) {
  return { group, code, reason };
}

export function reconstructLane(events, expected) {
  const stored = new Map();
  const accepted = [];
  const stopped = new Map();
  let status = 'open';
  let high = 0;
  let head = '0'.repeat(64);
  for (const entry of events) {
    const fact = entry.details;
    if (entry.kind === 'packet-stored') {
      if (status !== 'open' || stored.has(fact.seq) || fact.seq > expected ||
          fact.seq <= high || fact.seq > high+24) {
        return { ok:false, reason:'storage-order', event:entry.number };
      }
      stored.set(fact.seq,{ checksum:fact.checksum, previous:fact.previous, at:entry.at });
    } else if (entry.kind === 'packet-accepted') {
      const found = stored.get(fact.seq);
      if (status !== 'open' || fact.seq !== high+1 || !found || found.previous !== head || found.checksum !== fact.checksum) {
        return { ok:false, reason:'application-order', event:entry.number };
      }
      high = fact.seq;
      head = fact.checksum;
      accepted.push(fact.seq);
    } else if (entry.kind === 'anomaly-opened') {
      if (['different-packet','broken-chain','time-order'].includes(fact.reason)) {
        if (!stored.has(fact.seq) || status === 'sealed') {
          return { ok:false, reason:'conflict-order', event:entry.number };
        }
        if (fact.reason !== 'different-packet') stopped.set(fact.seq,fact.reason);
        status='blocked';
      }
    } else if (entry.kind === 'lane-sealed') {
      if (status === 'sealed' || fact.high !== high) return {ok:false,reason:'seal-order',event:entry.number};
      for (const seq of stored.keys()) {
        if (seq>high && !stopped.has(seq)) stopped.set(seq,fact.reason);
      }
      status='sealed';
    }
  }
  return { ok:true, high, head, status, stored, accepted, stopped };
}

export function compare(db, eventIndex) {
  const findings=[];
  for (const assignment of db.prepare('SELECT * FROM assignments ORDER BY code').all()) {
    const history=eventIndex.get(assignment.code) ?? [];
    const lane=db.prepare('SELECT * FROM lanes WHERE assignment=?').get(assignment.code);
    if (!lane) {
      findings.push(contact('lane',assignment.code,'missing'));
      continue;
    }
    const state=reconstructLane(history,assignment.expected);
    if (!state.ok || state.high!==lane.high || state.head!==lane.head || state.status!==lane.status) {
      findings.push(contact('lane',assignment.code,state.reason ?? 'projection'));
      continue;
    }
    const packets=db.prepare('SELECT * FROM packets WHERE assignment=? ORDER BY seq').all(assignment.code);
    if (state.stored.size!==packets.length) findings.push(contact('lane',assignment.code,'packet-count'));
    for (const row of packets) {
      const fact=state.stored.get(row.seq);
      const predicted=state.accepted.includes(row.seq) ? 'accepted' : state.stopped.has(row.seq) ? 'rejected' : 'waiting';
      if (!fact || row.received!==fact.at || row.checksum!==fact.checksum ||
          row.previous!==fact.previous || row.state!==predicted || row.reason!==(state.stopped.get(row.seq) ?? null)) {
        findings.push(contact('packet',assignment.code+'/'+row.seq,'event-projection'));
      }
    }
  }
  for (const [code, history] of eventIndex) {
    const groups={
      'plot-created':['plots','code'], 'source-added':['sources','code'], 'assignment-opened':['assignments','code'],
      'report-published':['reports','number']
    };
    for (const entry of history) {
      if (!Object.hasOwn(groups,entry.kind)) continue;
      const [table,col]=groups[entry.kind];
      if (!db.prepare('SELECT 1 FROM '+table+' WHERE '+col+'=?').get(code)) findings.push(contact(table,code,'missing-record'));
    }
  }
  return findings;
}
