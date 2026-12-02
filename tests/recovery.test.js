import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync, statSync, readFileSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { scenario, chain, seal, network, publish } from './support.js';
import * as recovery from '../src/ingest/recovery.js';
import * as archive from '../src/persistence/archive.js';
import * as files from '../src/persistence/files.js';
import { send } from '../src/ingest/transport.js';
import { digest, canonical, parse } from '../src/contract.js';

const sample=[{channel:'air-index',value:210,quality:'ok'}, {channel:'soil-index',value:410,quality:'ok'}];
const condition=expected=>error=>error.code===expected;

test('actual outbox records survive lost acknowledgment and can resume',async t=>{
  const f=scenario(t,3);
  const edge=f.outbox();
  edge.append(f.at,sample);
  edge.append(f.at,sample);
  edge.append(f.at,sample);
  const {port}=await network(f,t);
  const first=await send(port,edge.stored()[0]);
  assert.equal(first.value.state,'accepted');
  assert.deepEqual(edge.report().waiting,[1,2,3]);
  const partial=await edge.transmit(port,2);
  assert.deepEqual(partial.delivered.map(one=>one.seq),[1,2]);
  assert.equal(partial.total,3);
  assert.deepEqual(partial.waiting,[3]);
  const reopened=f.outbox();
  const done=await reopened.transmit(port);
  assert.deepEqual(done.waiting,[]);
  assert.equal(reopened.stored().length,3);
  assert.equal(f.apply('inspect').counts.observations,6);
  const report=recovery.audit(reopened);
  assert.equal(report.ok,true);
  assert.equal(report.knownHigh,3);
  assert.deepEqual(report.evidence.map(item=>item.state),['accepted','accepted','accepted']);
  assert.equal(statSync(join(edge.folder,edge.receiptPath(1))).mode&0o777,0o600);
});

test('manually recovered authentic receipt must correspond to a stored local packet',t=>{
  const f=scenario(t,2);
  const sender=f.outbox();
  sender.append(f.at,sample);
  sender.append(f.at+1,sample);
  f.at++;
  const [a,b]=sender.stored();
  const early=f.center.submit(b);
  assert.equal(recovery.bind(sender,early).bound,false);
  assert.deepEqual(sender.report().waiting,[1,2]);
  const accepted=f.center.submit(a);
  assert.equal(recovery.bind(sender,accepted).bound,true);
  assert.equal(recovery.bind(sender,accepted).prior,true);
  const alternative=f.frame(2,digest(a));
  assert.notEqual(digest(alternative),digest(b));
  const conflicted=f.center.submit(alternative);
  assert.throws(()=>recovery.bind(sender,conflicted),condition('receipt'));
  const proof=f.center.submit(b);
  assert.equal(recovery.bind(sender,proof).bound,true);
  assert.deepEqual(sender.report().waiting,[]);
  const exchange=recovery.handoff(sender,{limit:1});
  assert.equal(exchange.next,1);
  assert.equal(exchange.items[0].confirmation.value.checksum,digest(a));
  const later=recovery.handoff(sender,{after:exchange.next});
  assert.equal(later.next,null);
  assert.equal(later.items[0].confirmation.value.seq,2);
});

test('outbox cannot accidentally allocate another sequence to an earlier timestamp',t=>{
  const f=scenario(t,2);
  f.at+=10;
  const sender=f.outbox();
  const first=sender.append(f.at,sample);
  assert.throws(()=>sender.append(f.at-1,sample),condition('time_order'));
  const second=sender.append(f.at+1,sample);
  assert.equal(second.seq,2);
  assert.equal(sender.stored()[1].value.previous,first.checksum);
  const input=join(sender.folder,sender.packetPath(1));
  const saved=readFileSync(input);
  unlinkSync(input);
  assert.throws(()=>sender.stored(),condition('outbox'));
  files.save(input,saved);
  assert.equal(sender.stored().length,2);
});

test('receipt proofs cannot be read as accepted with another configured report key',t=>{
  const f=scenario(t);
  const sender=f.outbox();
  sender.append(f.at,sample);
  const receipt=f.center.submit(sender.stored()[0]);
  const foreign=structuredClone(receipt);
  foreign.value.high=3;
  assert.throws(()=>recovery.bind(sender,foreign),condition('receipt'));
  assert.equal(recovery.bind(sender,receipt).bound,true);
  const location=join(sender.folder,sender.receiptPath(1));
  unlinkSync(location);
  files.saveObject(location,foreign);
  assert.equal(recovery.audit(sender).ok,false);
  assert.throws(()=>sender.report(),condition('receipt'));
});

test('archive is immutable across progression and can be reattested',async t=>{
  const f=scenario(t,3);
  const frames=chain(f,3);
  f.center.submit(frames[0]);
  const location=join(f.folder,'before.sqlite');
  const original=await archive.freeze(f.center,location);
  assert.equal(statSync(location).mode&0o777,0o600);
  const verified=archive.verify(f.center,location,original);
  assert.equal(verified.valid,true);
  assert.equal(verified.counts.packets,1);
  const before=readFileSync(location);
  f.center.submit(frames[1]);
  f.center.submit(frames[2]);
  seal(f);
  publish(f);
  assert.equal(archive.verify(f.center,location,original).valid,true);
  assert.deepEqual(archive.attest(f.center,location),original);
  assert.deepEqual(readFileSync(location),before);
  const later=join(f.folder,'after.sqlite');
  await archive.freeze(f.center,later);
  assert.equal(archive.verify(f.center,later,original).valid,false);
  await assert.rejects(archive.freeze(f.center,location),condition('exists'));
});

test('ledger integrity detects removed source records and altered credentials',t=>{
  const f=scenario(t);
  const old=f.apply('statement');
  f.center.store.transaction(db=>{
    db.prepare('UPDATE credentials SET secret=? WHERE source=?').run(randomBytes(32).toString('hex'),'station');
  });
  const checked=f.apply('inspect');
  assert.equal(checked.ok,false);
  assert.equal(checked.chain.ok,true);
  assert.ok(checked.findings.some(row=>row.reason==='epoch-boundary'));
  assert.equal(f.apply('verify-statement',old).valid,true);
});

test('calendar exposes unplanned gaps and independent source versions',t=>{
  const f=scenario(t,1,{starts:3000005,ends:3000020});
  f.add('backup');
  f.assignment('short','backup',1,{starts:3000010,ends:3000030});
  const calendar=f.apply('calendar',{plot:'north',starts:3000000,ends:3000030,limit:1});
  assert.equal(calendar.items[0].source,'backup');
  assert.equal(calendar.items[0].spans[0].unplanned,true);
  assert.equal(calendar.items[0].spans[0].until,3000010);
  const other=f.apply('calendar',{plot:'north',starts:3000000,ends:3000030,after:calendar.next});
  assert.equal(other.items[0].source,'station');
  assert.deepEqual(other.items[0].spans.map(span=>span.unplanned),[true,false,true]);
  f.at+=8;
  f.center.submit(f.frame(1));
  seal(f);
  const updated=f.apply('calendar',{plot:'north',starts:3000000,ends:3000030});
  assert.equal(updated.items.find(one=>one.source==='station').spans[1].assignments[0].complete,true);
});

test('private file and canonical contract reject ambiguous or untrusted encoding',t=>{
  const f=scenario(t);
  assert.throws(()=>parse('{"a":1,"a":2}'),condition('encoding'));
  assert.throws(()=>parse('{"x": 1}'),condition('encoding'));
  assert.throws(()=>parse('{"x":2.1}'),condition('shape'));
  assert.throws(()=>parse(Buffer.from([255])),condition('encoding'));
  const path=join(f.folder,'object.json');
  files.saveObject(path,{b:2,a:1});
  assert.equal(readFileSync(path,'utf8'),'{"a":1,"b":2}');
  assert.deepEqual(files.load(path),{a:1,b:2});
  assert.throws(()=>files.saveObject(path,{a:2}),condition('exists'));
  assert.equal(readFileSync(path,'utf8'),'{"a":1,"b":2}');
});
