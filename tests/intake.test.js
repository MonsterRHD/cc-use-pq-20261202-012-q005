import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { scenario, chain, seal, network } from './support.js';
import { canonical, digest } from '../src/contract.js';
import { envelope } from '../src/ingest/wire.js';
import { ZERO } from '../src/persistence/journal.js';
import { send } from '../src/ingest/transport.js';

function code(expected) {
  return error=>error.code===expected;
}

test('out-of-order packet remains unavailable until predecessors arrive', t=>{
  const f=scenario(t);
  const [first,second,third]=chain(f,3);
  let result=f.center.submit(third);
  assert.equal(result.value.state,'waiting');
  assert.equal(result.value.high,0);
  assert.deepEqual(result.value.progressed,[]);
  assert.deepEqual(f.apply('observations',{assignment:'morning'}).items,[]);
  const wait=f.apply('lane',{assignment:'morning'});
  assert.deepEqual(wait.pending,[3]);
  assert.deepEqual(wait.missing,[1,2]);
  const proof=f.apply('statement');
  f.restart();
  result=f.center.submit(first);
  assert.equal(result.value.high,1);
  assert.deepEqual(result.value.progressed,[1]);
  assert.equal(f.apply('verify-statement',proof).valid,true);
  f.at+=2;
  result=f.center.submit(second);
  assert.deepEqual(result.value.progressed,[2,3]);
  assert.equal(result.value.high,3);
  assert.equal(result.value.head,digest(third));
  const actual=f.apply('observations',{assignment:'morning'});
  assert.equal(actual.items.length,3);
  assert.deepEqual(actual.items.map(row=>row.seq),[1,2,3]);
  assert.equal(f.apply('inspect').ok,true);
});

test('identical retry returns the current persisted state without duplicate observations',t=>{
  const f=scenario(t);
  const frames=chain(f,3);
  f.center.submit(frames[2]);
  const old=f.center.submit(frames[2]);
  assert.equal(old.value.duplicate,true);
  assert.equal(old.value.state,'waiting');
  f.center.submit(frames[0]);
  f.center.submit(frames[1]);
  const completed=f.center.submit(frames[2]);
  assert.equal(completed.value.duplicate,true);
  assert.equal(completed.value.state,'accepted');
  assert.equal(completed.value.high,3);
  assert.deepEqual(completed.value.progressed,[]);
  const state=f.apply('inspect');
  assert.equal(state.counts.observations,6);
  assert.equal(state.counts.packets,3);
  assert.equal(f.apply('verify-receipt',completed).valid,true);
  assert.equal(f.apply('verify-receipt',old).state,'waiting');
  assert.equal(state.ok,true);
});

test('signed conflicting evidence stops the affected lane and preserves original records',t=>{
  const f=scenario(t);
  const first=f.frame(1);
  const firstReceipt=f.center.submit(first);
  const alternative=f.frame(1,ZERO,{readings:[{channel:'air-index',value:555,quality:'ok'}]});
  const conflict=f.center.submit(alternative);
  assert.equal(conflict.value.state,'conflict');
  assert.equal(conflict.value.high,1);
  assert.equal(conflict.value.head,digest(first));
  assert.equal(f.apply('lane',{assignment:'morning'}).status,'blocked');
  assert.throws(()=>f.center.submit(f.frame(2,digest(first))),code('lane_closed'));
  assert.equal(f.center.submit(first).value.state,'accepted');
  const anomalies=f.apply('anomalies',{assignment:'morning'});
  assert.equal(anomalies.items.length,1);
  assert.equal(anomalies.items[0].reason,'different-packet');
  const item=anomalies.items[0];
  f.apply('review-anomaly',{number:item.number,note:'原始证据仍保留'});
  assert.throws(()=>f.apply('review-anomaly',{number:item.number,note:'另写意见'}),code('closed'));
  assert.equal(f.apply('verify-receipt',firstReceipt).valid,true);
  assert.equal(f.apply('inspect').ok,true);
  seal(f);
  assert.equal(f.apply('lane',{assignment:'morning'}).status,'sealed');
  assert.equal(f.apply('inspect').ok,true);
});

test('chain mismatch is recognized only when the missing predecessor is supplied',t=>{
  const f=scenario(t);
  const first=f.frame(1);
  const second=f.frame(2,'a'.repeat(64));
  const third=f.frame(3,digest(second));
  assert.equal(f.center.submit(second).value.state,'waiting');
  assert.equal(f.center.submit(third).value.high,0);
  const result=f.center.submit(first);
  assert.equal(result.value.high,1);
  assert.deepEqual(result.value.progressed,[1]);
  const items=f.apply('packets',{assignment:'morning'}).items;
  assert.deepEqual(items.map(one=>one.state),['accepted','rejected','waiting']);
  assert.equal(items[1].reason,'broken-chain');
  assert.equal(f.apply('anomalies',{}).items[0].reason,'broken-chain');
  assert.equal(f.apply('inspect').ok,true);
  seal(f);
  assert.equal(f.apply('packets',{assignment:'morning'}).items[2].reason,'intake-expired');
  assert.equal(f.apply('inspect').ok,true);
});

test('time order and assignment boundaries use observation time, not receive order',t=>{
  const f=scenario(t,3);
  f.at+=20;
  const first=f.frame(1,ZERO,{stamp:f.at-3});
  const second=f.frame(2,digest(first),{stamp:f.at-5});
  f.center.submit(second);
  f.center.submit(first);
  assert.equal(f.apply('lane',{assignment:'morning'}).status,'blocked');
  assert.equal(f.apply('anomalies',{}).items[0].reason,'time-order');
  const earlier=f.frame(1,ZERO,{stamp:2999999});
  assert.throws(()=>f.center.submit(earlier),code('time_scope'));
  const future=f.frame(3,digest(second),{stamp:f.at+1});
  assert.throws(()=>f.center.submit(future),code('time_scope'));
  const late=f.frame(3,digest(second),{stamp:3000060});
  assert.throws(()=>f.center.submit(late),code('time_scope'));
  assert.equal(f.apply('inspect').counts.observations,2);
});

test('credential and routing metadata remain bound to each assignment',t=>{
  const f=scenario(t);
  f.add('another');
  f.assignment('other','another',2);
  const input=f.frame(1);
  const wrong=f.frame(1,ZERO,{source:'another',assignment:'morning'});
  assert.throws(()=>f.center.submit(wrong),code('scope'));
  const changed=structuredClone(input);
  changed.value.readings[0].value++;
  assert.throws(()=>f.center.submit(changed),code('authentication'));
  assert.throws(()=>f.center.submit(f.frame(1,ZERO,{epoch:2})),code('scope'));
  const other=f.frame(1,ZERO,{source:'another',assignment:'other'});
  f.center.submit(other);
  f.center.submit(input);
  assert.equal(f.apply('lane',{assignment:'other'}).high,1);
  assert.equal(f.apply('lane',{assignment:'morning'}).high,1);
  assert.notEqual(digest(input),digest(other));
  assert.equal(f.apply('inspect').ok,true);
});

test('receiving outside a bounded pending window does not create anything',t=>{
  const f=scenario(t,50);
  const far=f.frame(25,'a'.repeat(64));
  assert.throws(()=>f.center.submit(far),code('ahead'));
  assert.equal(f.apply('inspect').counts.packets,0);
  const allowed=f.frame(24,'a'.repeat(64));
  assert.equal(f.center.submit(allowed).value.state,'waiting');
  const state=f.apply('lane',{assignment:'morning'});
  assert.equal(state.high,0);
  assert.equal(state.missing.length,49);
  assert.deepEqual(state.pending,[24]);
});

test('rotating source freezes unfinished old assignment',t=>{
  const f=scenario(t);
  const [first,second,third]=chain(f,3);
  f.center.submit(first);
  f.center.submit(third);
  const old=f.keys.station;
  const material=randomBytes(32).toString('hex');
  assert.equal(f.apply('rotate-source',{source:'station',material}).epoch,2);
  const current=f.apply('lane',{assignment:'morning'});
  assert.equal(current.status,'sealed');
  assert.equal(current.high,1);
  assert.throws(()=>f.center.submit(second),code('intake_closed'));
  assert.equal(f.center.submit(first).value.duplicate,true);
  f.at+=61;
  f.keys.station=material;
  f.assignment('next','station',1);
  const next=f.frame(1,ZERO,{assignment:'next',epoch:2});
  assert.throws(()=>f.center.submit(envelope(old,next.value)),code('authentication'));
  assert.equal(f.center.submit(next).value.high,1);
  const history=f.apply('source-timeline',{source:'station'});
  assert.deepEqual(history.items.map(row=>[row.epoch,row.accepted,row.active]),[[1,1,false],[2,1,true]]);
  assert.equal(f.apply('inspect').ok,true);
});

test('attempt after cutoff advances the persisted clock even when refused',t=>{
  const f=scenario(t);
  const [first,second]=chain(f,2);
  f.center.submit(first);
  f.at=3000180;
  assert.throws(()=>f.center.submit(second),code('intake_closed'));
  f.at=3000050;
  assert.throws(()=>f.center.submit(second),code('intake_closed'));
  assert.equal(f.apply('lane',{assignment:'morning'}).status,'sealed');
  assert.equal(f.apply('monitor',{}).at,3000180);
});

test('real loopback requests apply the same durable receipt rules',async t=>{
  const f=scenario(t);
  const {port}=await network(f,t);
  const frames=chain(f,3);
  const out=await Promise.all([send(port,frames[1]),send(port,frames[0]),send(port,frames[0])]);
  assert.equal(out.filter(one=>one.value.seq===1).length,2);
  const last=await send(port,frames[2]);
  assert.equal(last.value.high,3);
  assert.equal(f.apply('verify-receipt',last).valid,true);
  assert.equal(f.apply('inspect').counts.packets,3);
});
