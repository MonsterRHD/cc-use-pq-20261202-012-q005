import test from 'node:test';
import assert from 'node:assert/strict';
import { scenario, chain, seal, publish } from './support.js';
import { digest } from '../src/contract.js';
import { ZERO } from '../src/persistence/journal.js';
import { verifyBundle } from '../src/reports/bundle.js';

function code(expected) {
  return error=>error.code===expected;
}

test('complete data stays unavailable until grace has ended',t=>{
  const f=scenario(t);
  for(const frame of chain(f,3)) f.center.submit(frame);
  const early=f.apply('preview',f.scope());
  assert.equal(early.summary.state,'incomplete');
  assert.ok(early.summary.assignments[0].reasons.includes('not-sealed'));
  assert.throws(()=>f.apply('publish-report',{...f.scope(),expectChecksum:early.checksum}),code('time'));
  f.at=3000061;
  assert.throws(()=>f.apply('publish-report',{...f.scope(),expectChecksum:early.checksum}),code('coverage'));
  seal(f);
  assert.throws(()=>f.apply('publish-report',{...f.scope(),expectChecksum:early.checksum}),code('stale'));
  const final=f.apply('preview',f.scope());
  assert.equal(final.summary.state,'complete');
  assert.deepEqual(final.summary.metrics.find(one=>one.channel==='air-index').value,
    {count:3,min:201,max:203,sum:606});
  assert.equal(final.summary.metrics.find(one=>one.channel==='light-index').usable,false);
  const result=publish(f);
  assert.equal(result.revision,1);
  assert.equal(f.apply('historical-report',{report:result.number}).valid,true);
  assert.equal(f.apply('inspect').ok,true);
});

test('one missing sample prevents complete report though other source succeeded',t=>{
  const f=scenario(t,3);
  f.add('second');
  f.assignment('extra','second',2);
  const [a,b,c]=chain(f,3);
  f.center.submit(a);
  f.center.submit(c);
  const frames=chain(f,2,{source:'second',assignment:'extra'});
  for(const frame of frames) f.center.submit(frame);
  seal(f);
  const report=f.apply('preview',f.scope()).summary;
  assert.equal(report.assignments.length,2);
  assert.equal(report.state,'incomplete');
  assert.equal(report.assignments.find(row=>row.assignment==='extra').accepted,2);
  const morning=report.assignments.find(row=>row.assignment==='morning');
  assert.equal(morning.accepted,1);
  assert.ok(morning.reasons.includes('missing-packets'));
  const aggregate=report.metrics.find(one=>one.channel==='air-index');
  assert.equal(aggregate.contributors,2);
  assert.equal(aggregate.usable,false);
  assert.equal(aggregate.value,null);
  assert.throws(()=>publish(f),code('coverage'));
  assert.equal(f.apply('inspect').counts.reports,0);
});

test('missing and uncertain readings are distinct from a missing packet',t=>{
  const f=scenario(t,3);
  const a=f.frame(1);
  const b=f.frame(2,digest(a),{readings:[
    {channel:'air-index',value:250,quality:'uncertain'},
  ]});
  const c=f.frame(3,digest(b));
  for(const packet of [a,b,c]) f.center.submit(packet);
  seal(f);
  const report=f.apply('quality-overview',{assignment:'morning'});
  assert.equal(report.accepted,3);
  assert.equal(report.absent,0);
  assert.deepEqual(report.channels.map(row=>[row.channel,row.usable,row.uncertain,row.omitted,row.notAccepted]),
    [['air-index',2,1,0,0],['soil-index',2,0,1,0]]);
  const view=f.apply('quality',{assignment:'morning',onlyProblems:true,limit:1});
  assert.equal(view.items.length,1);
  assert.equal(view.items[0].seq,2);
  assert.deepEqual(view.items[0].channels.map(row=>row.status),['uncertain','omitted']);
  const summary=f.apply('preview',f.scope()).summary;
  assert.equal(summary.state,'incomplete');
  assert.equal(summary.assignments[0].accepted,3);
  assert.ok(summary.assignments[0].reasons.includes('unusable-soil-index'));
  assert.throws(()=>publish(f),code('coverage'));
  assert.equal(f.apply('inspect').ok,true);
});

test('reviewing a conflict does not make the original stream trustworthy',t=>{
  const f=scenario(t,1);
  const first=f.frame(1);
  f.center.submit(first);
  const alt=f.frame(1,ZERO,{readings:[{channel:'air-index',value:20,quality:'ok'}]});
  f.center.submit(alt);
  seal(f);
  const anomaly=f.apply('anomalies',{}).items[0];
  f.apply('review-anomaly',{number:anomaly.number,note:'已记录，不能确定哪项观测准确'});
  const summary=f.apply('preview',f.scope()).summary;
  assert.equal(summary.assignments[0].accepted,1);
  assert.equal(summary.assignments[0].anomalies[0].state,'reviewed');
  assert.ok(summary.assignments[0].reasons.includes('chain-conflict'));
  assert.throws(()=>publish(f),code('coverage'));
});

test('scope that cuts through a scheduled window is explicitly incomplete',t=>{
  const f=scenario(t,2);
  const a=f.frame(1);
  f.at+=30;
  const b=f.frame(2,digest(a));
  f.center.submit(a);
  f.center.submit(b);
  seal(f);
  const partial=f.apply('preview',f.scope(3000020,3000060)).summary;
  assert.equal(partial.state,'incomplete');
  assert.ok(partial.assignments[0].reasons.includes('partial-assignment'));
  assert.equal(partial.assignments[0].channels[0].accepted,1);
  assert.equal(partial.assignments[0].channels[0].value,null);
  assert.equal(publish(f).number,1);
});

test('public bundle contains only bounded report and source evidence, no signing secret',t=>{
  const f=scenario(t,2);
  const [a,b]=chain(f,2);
  f.center.submit(b);
  f.center.submit(a);
  seal(f);
  const report=publish(f);
  const bundle=f.apply('report-bundle',{report:report.number});
  const pub=f.apply('receipt-key').publicKey;
  assert.notEqual(pub,f.key);
  assert.ok(!JSON.stringify(bundle).includes(f.key));
  assert.ok(!JSON.stringify(bundle).includes(f.keys.station));
  let verified=verifyBundle(pub,bundle);
  assert.equal(verified.valid,true);
  assert.equal(verified.independentReceiptCount,1);
  assert.equal(verified.currentStatus,'unknown-offline');
  assert.equal(f.center.submit(b).value.state,'accepted');
  const updated=f.apply('report-bundle',{report:report.number});
  verified=verifyBundle(pub,updated);
  assert.equal(verified.independentReceiptCount,2);
  assert.equal(verified.checksum,bundle.value.checksum);
  const changed=structuredClone(updated);
  changed.value.summary.metrics[0].value.sum++;
  assert.equal(verifyBundle(pub,changed).valid,false);
  f.apply('withdraw-report',{report:report.number,note:'停止后续使用'});
  assert.equal(f.apply('report',{report:report.number}).status,'withdrawn');
  assert.equal(verifyBundle(pub,bundle).valid,true);
  assert.equal(f.apply('historical-report',{report:report.number}).valid,true);
});

test('historical report can be independently recalculated after registry expands',t=>{
  const f=scenario(t,2);
  for(const packet of chain(f,2)) f.center.submit(packet);
  seal(f);
  const row=publish(f);
  const proof=f.apply('report-proof',{report:row.number});
  f.add('next');
  f.assignment('fresh','next',1);
  f.center.submit(f.frame(1,ZERO,{source:'next',assignment:'fresh'}));
  assert.equal(f.apply('verify-report',proof).valid,true);
  const old=f.apply('historical-report',{report:row.number});
  assert.equal(old.report,row.number);
  assert.equal(old.checksum,row.checksum);
  assert.equal(old.valid,true);
  assert.throws(()=>f.apply('compare-reports',{left:row.number,right:row.number}),code('revision'));
  const source=f.apply('report-source',{report:row.number,assignment:'morning'});
  assert.equal(source.frames.length,2);
  assert.equal(source.head,f.apply('lane',{assignment:'morning'}).head);
});

test('audited snapshot cannot silently accept changed materialized observations',t=>{
  const f=scenario(t,1);
  f.center.submit(f.frame(1));
  seal(f);
  const row=publish(f);
  f.center.store.transaction(db=>{
    db.prepare("UPDATE observations SET amount=111 WHERE channel='air-index'").run();
  });
  const audit=f.apply('inspect');
  assert.equal(audit.ok,false);
  assert.equal(audit.chain.ok,true);
  assert.ok(audit.findings.some(item=>item.reason==='continuity'));
  assert.equal(f.apply('historical-report',{report:row.number}).valid,true);
});

test('diagnosis reconstructs stored and accepted separately at a previous cut',t=>{
  const f=scenario(t,3);
  const frames=chain(f,3);
  f.center.submit(frames[2]);
  const old=f.apply('statement').value.number;
  f.at+=3;
  f.center.submit(frames[0]);
  f.center.submit(frames[1]);
  const snapshot=f.apply('diagnose',{assignment:'morning',through:old});
  assert.equal(snapshot.high,0);
  assert.deepEqual(snapshot.missing,[{from:1,through:2}]);
  assert.deepEqual(snapshot.unapplied,[{from:1,through:3}]);
  assert.deepEqual(snapshot.waiting,[3]);
  const current=f.apply('diagnose',{assignment:'morning'});
  assert.equal(current.high,3);
  assert.deepEqual(current.missing,[]);
  assert.equal(current.recovered.find(one=>one.seq===3).delay,3);
  const evidence=f.apply('evidence-index',{assignment:'morning',seq:3});
  assert.equal(evidence.packet.state,'accepted');
  assert.ok(evidence.events.some(item=>item.kind==='packet-accepted'));
  assert.equal(evidence.acknowledgements[0].state,'waiting');
});
