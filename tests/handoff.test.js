import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { scenario, chain, network } from './support.js';
import * as recovery from '../src/ingest/recovery.js';
import * as files from '../src/persistence/files.js';
import { canonical, digest } from '../src/contract.js';
import { receipt, receiptPublic } from '../src/ingest/wire.js';
import { verifyHandoff } from '../src/audit/handoff.js';
import { verifyHandoff as verifyHandoffViaReports } from '../src/reports/handoff.js';
import * as handoffTop from '../src/handoff.js';

const sample = [{ channel: 'air-index', value: 210, quality: 'ok' },
  { channel: 'soil-index', value: 410, quality: 'ok' }];
const code = expected => error => error.code === expected;

function publicKey(f) {
  return f.apply('receipt-key').publicKey;
}

test('one handover explicitly approves dispersed sequences and offline verification gives the three receipt states', t => {
  const f = scenario(t, 5);
  const pub = publicKey(f);
  const frames = chain(f, 4);
  // 乱序到达：序号3仅暂存；序号1随后连续接收；序号2、4 从未到达。
  const waiting3 = f.center.submit(frames[2]);
  assert.equal(waiting3.value.state, 'waiting');
  const accepted1 = f.center.submit(frames[0]);
  assert.equal(accepted1.value.state, 'accepted');
  assert.equal(accepted1.value.high, 1);

  const opened = f.apply('handoff-open', { handover: 'h1', assignment: 'morning', sequences: [1, 3, 2, 4] });
  assert.deepEqual(opened.sequences, [1, 2, 3, 4]);
  assert.equal(opened.revision, 1);

  const bundle = f.apply('handoff-bundle', { handover: 'h1' });
  const verified = verifyHandoff(pub, bundle);
  assert.equal(verified.valid, true);
  assert.equal(verified.handover, 'h1');
  assert.equal(verified.assignment, 'morning');
  assert.deepEqual(verified.sequences, [1, 2, 3, 4]);
  const bySeq = Object.fromEntries(verified.items.map(item => [item.seq, item]));
  assert.equal(bySeq[1].state, 'accepted');
  assert.equal(bySeq[1].basis, 'accepted-receipt');
  assert.equal(bySeq[2].state, 'none');
  assert.equal(bySeq[2].basis, 'no-receipt-basis');
  assert.equal(bySeq[3].state, 'waiting');
  assert.equal(bySeq[3].basis, 'waiting-receipt');
  assert.equal(bySeq[4].state, 'none');
  assert.deepEqual(verified.counts, { total: 4, accepted: 1, waiting: 1, none: 2, rejected: 0, conflict: 0 });

  // 导出只含获准序号与必要承诺：没有原始帧、观测量、采集材料或其它交接身份。
  const json = JSON.stringify(bundle);
  assert.ok(!json.includes('air-index'));
  assert.ok(!json.includes('soil-index'));
  assert.ok(!json.includes('readings'));
  assert.ok(!json.includes(f.key));
  assert.ok(!json.includes(f.keys.station));
  assert.ok(!json.includes(canonical(frames[1])));
  assert.ok(!json.includes(digest(frames[1]))); // 序号2当时无任何中心承诺
  assert.equal(bundle.value.items.length, 4);
  assert.deepEqual(bundle.value.items.map(item => item.seq), [1, 2, 3, 4]);
  assert.ok(verifyHandoffViaReports(pub, bundle).valid);
  assert.equal(handoffTop.verifyHandoff, verifyHandoff);

  // 错误的中心公开材料不能核验。
  const foreignPub = receiptPublic(Buffer.from(randomBytes(32).toString('hex'), 'hex'));
  assert.equal(verifyHandoff(foreignPub, bundle).valid, false);
  assert.equal(verifyHandoff(foreignPub, bundle).reason, 'signature');

  // 改动清单任一字段都会破坏中心签章。
  const tampered = structuredClone(bundle);
  tampered.value.items[1].state = 'accepted';
  const tamperedResult = verifyHandoff(pub, tampered);
  assert.equal(tamperedResult.valid, false);
  assert.equal(tamperedResult.reason, 'signature');
});

test('a forged outer signature with a bad inner receipt is rejected at evidence check', t => {
  const f = scenario(t, 2);
  const pub = publicKey(f);
  const [a] = chain(f, 1);
  f.center.submit(a);
  f.apply('handoff-open', { handover: 'h1', assignment: 'morning', sequences: [1] });
  const bundle = f.apply('handoff-bundle', { handover: 'h1' });
  // 管理员持有中心材料，可以重签外层清单；但把内嵌回执改成无效签章后必须被证据核验拦下。
  const forgedValue = structuredClone(bundle.value);
  forgedValue.items[0].receipt.proof = '0'.repeat(128);
  const forged = receipt(Buffer.from(f.key, 'hex'), forgedValue);
  const result = verifyHandoff(pub, forged);
  assert.equal(result.valid, false);
  assert.equal(result.reason, 'evidence');
});

test('late genuine receipts supplement only the named handover and never count twice', t => {
  const f = scenario(t, 4);
  const pub = publicKey(f);
  const frames = chain(f, 3);
  f.center.submit(frames[2]); // 序号3暂存
  f.center.submit(frames[0]); // 序号1接收，高水位1

  f.apply('handoff-open', { handover: 'h1', assignment: 'morning', sequences: [1, 2, 3] });
  const earlyBundle = f.apply('handoff-bundle', { handover: 'h1' });
  const early = verifyHandoff(pub, earlyBundle);
  assert.equal(early.items.find(item => item.seq === 2).state, 'none');
  assert.equal(early.items.find(item => item.seq === 3).state, 'waiting');

  // 中转人晚拿到序号2的真实接收确认（补送序号2后连锁补齐2、3）。
  const late2 = f.center.submit(frames[1]);
  assert.equal(late2.value.state, 'accepted');
  assert.equal(late2.value.high, 3);

  const sup = f.apply('handoff-supplement', { handover: 'h1', receipt: late2 });
  assert.equal(sup.credited, true);
  assert.equal(sup.seq, 2);
  assert.equal(sup.revision, 2);
  assert.equal(sup.artifact.value.kind, 'handoff-supplement');
  assert.equal(verifyHandoff(pub, sup.artifact).valid, true);
  const proof = f.apply('handoff-supplement-proof', { handover: 'h1', number: sup.number });
  assert.equal(verifyHandoff(pub, proof).kind, 'handoff-supplement');

  const updated = verifyHandoff(pub, f.apply('handoff-bundle', { handover: 'h1' }));
  assert.equal(updated.valid, true);
  const seq2 = updated.items.find(item => item.seq === 2);
  assert.equal(seq2.state, 'accepted');
  assert.equal(seq2.basis, 'accepted-receipt');
  assert.equal(updated.supplements.entries, 1);
  assert.deepEqual(updated.counts, { total: 3, accepted: 2, waiting: 1, none: 0, rejected: 0, conflict: 0 });

  // 同一回执重复补报不计新送达；开立时已固化的基线回执再报也不计。
  const replay = f.apply('handoff-supplement', { handover: 'h1', receipt: late2 });
  assert.equal(replay.credited, false);
  assert.equal(replay.reason, 'duplicate');
  const baseline1 = f.apply('handoff-bundle', { handover: 'h1' }).value.items
    .find(item => item.seq === 1).receipt;
  const replayBaseline = f.apply('handoff-supplement', { handover: 'h1', receipt: baseline1 });
  assert.equal(replayBaseline.credited, false);
  assert.equal(replayBaseline.reason, 'already-in-manifest');

  // 另一次交接 h2 只核准序号4；序号2的签收属于 h1 的范围，不能拿来给 h2 履约。
  f.apply('handoff-open', { handover: 'h2', assignment: 'morning', sequences: [4] });
  assert.throws(() => f.apply('handoff-supplement', { handover: 'h2', receipt: late2 }), code('scope'));
  const h2Bundle = f.apply('handoff-bundle', { handover: 'h2' });
  const h2Verified = verifyHandoff(pub, h2Bundle);
  assert.equal(h2Verified.valid, true);
  assert.deepEqual(h2Verified.sequences, [4]);
  assert.equal(h2Verified.items[0].state, 'none');

  // 两次交接身份互不串入导出。
  assert.ok(JSON.stringify(h2Bundle).includes('h2'));
  assert.ok(!JSON.stringify(h2Bundle).includes('h1'));
  assert.ok(!JSON.stringify(f.apply('handoff-bundle', { handover: 'h1' })).includes('h2'));

  // 早先导出的清单是冻结快照：补报前的 h1 文件仍显示序号2无实收依据。
  const frozen = verifyHandoff(pub, earlyBundle);
  assert.equal(frozen.items.find(item => item.seq === 2).state, 'none');
  assert.equal(frozen.revision, 1);
});

test('sealing freezes a handover, issues a verifiable seal proof and blocks later supplements', t => {
  const f = scenario(t, 2);
  const pub = publicKey(f);
  const [a, b] = chain(f, 2);
  f.center.submit(a);
  f.center.submit(b);
  f.apply('handoff-open', { handover: 'h1', assignment: 'morning', sequences: [1, 2] });
  const bundle = f.apply('handoff-bundle', { handover: 'h1' });
  assert.deepEqual(verifyHandoff(pub, bundle).items.map(item => item.state), ['accepted', 'accepted']);

  const sealed = f.apply('handoff-seal', { handover: 'h1' });
  assert.equal(sealed.changed, true);
  assert.equal(sealed.status, 'sealed');
  assert.equal(sealed.artifact.value.kind, 'handoff-seal');

  const sealedBundle = verifyHandoff(pub, f.apply('handoff-bundle', { handover: 'h1' }));
  assert.equal(sealedBundle.valid, true);
  assert.equal(sealedBundle.sealed, true);
  assert.equal(sealedBundle.seal.valid, true);
  assert.equal(sealedBundle.revision, 2);
  const sealProof = f.apply('handoff-seal-proof', { handover: 'h1' });
  assert.equal(verifyHandoff(pub, sealProof).valid, true);

  // 封存后即使拿到新的真实回执也不能再针对本次交接补报。
  const retryA = f.center.submit(a);
  assert.equal(retryA.value.duplicate, true);
  assert.throws(() => f.apply('handoff-supplement', { handover: 'h1', receipt: retryA }),
    code('handover-sealed'));
  const again = f.apply('handoff-seal', { handover: 'h1' });
  assert.equal(again.changed, false);

  const listed = f.apply('handoffs', {});
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0].status, 'sealed');
  assert.deepEqual(listed.items[0].sequences, [1, 2]);
  const view = f.apply('handoff', { handover: 'h1' });
  assert.equal(view.status, 'sealed');
  assert.equal(view.items.length, 2);
  assert.equal(view.supplements.length, 0);

  // 随清单附上独立封存证书的多文件核验同样成立。
  const combined = verifyHandoff(pub, [f.apply('handoff-bundle', { handover: 'h1' }), sealProof]);
  assert.equal(combined.valid, true);
  assert.equal(combined.seal.present, true);
});

test('a later handover with more material never rewrites an earlier adjudication', t => {
  const f = scenario(t, 3);
  const pub = publicKey(f);
  const frames = chain(f, 3);
  f.center.submit(frames[0]);
  f.apply('handoff-open', { handover: 'h1', assignment: 'morning', sequences: [1] });
  const h1Exported = f.apply('handoff-bundle', { handover: 'h1' });

  f.center.submit(frames[1]);
  f.center.submit(frames[2]);
  f.apply('handoff-open', { handover: 'h2', assignment: 'morning', sequences: [1, 2, 3] });

  const h1Again = f.apply('handoff-bundle', { handover: 'h1' });
  assert.equal(h1Again.value.revision, 1);
  assert.deepEqual(h1Again.value.sequences, [1]);
  const h1 = verifyHandoff(pub, h1Again);
  assert.deepEqual(h1.sequences, [1]);
  assert.equal(h1.items[0].state, 'accepted');
  assert.equal(verifyHandoff(pub, h1Exported).items[0].state, 'accepted');

  const h2 = verifyHandoff(pub, f.apply('handoff-bundle', { handover: 'h2' }));
  assert.deepEqual(h2.items.map(item => item.state), ['accepted', 'accepted', 'accepted']);
  assert.equal(f.apply('handoffs', { assignment: 'morning' }).items.length, 2);
  assert.equal(f.apply('handoffs', { assignment: 'missing-window' }).items.length, 0);

  // 重复交接编号与越界序号都被拒绝。
  assert.throws(() => f.apply('handoff-open', { handover: 'h1', assignment: 'morning', sequences: [1] }),
    code('exists'));
  assert.throws(() => f.apply('handoff-open', { handover: 'h3', assignment: 'morning', sequences: [0] }),
    code('value'));
  assert.throws(() => f.apply('handoff-open', { handover: 'h3', assignment: 'morning', sequences: [1, 1] }),
    code('value'));
  assert.throws(() => f.apply('handoff-open', { handover: 'h3', assignment: 'unknown', sequences: [1] }),
    code('unknown'));
});

test('ordinary outbox send and retry keep working while receipts are reported into a handover', async t => {
  const f = scenario(t, 3);
  const pub = publicKey(f);
  const edge = f.outbox();
  edge.append(f.at, sample);
  edge.append(f.at, sample);
  edge.append(f.at, sample);

  // 交接在中心尚未收到任何帧时开立：三个获准序号都没有实收依据。
  f.apply('handoff-open', { handover: 'weekly-1', assignment: 'morning', sequences: [1, 2, 3] });
  const before = verifyHandoff(pub, f.apply('handoff-bundle', { handover: 'weekly-1' }));
  assert.deepEqual(before.items.map(item => item.state), ['none', 'none', 'none']);

  const { port } = await network(f, t);
  const sent = await edge.transmit(port, 3);
  assert.deepEqual(sent.waiting, []);
  assert.equal(recovery.audit(edge).ok, true);

  // 中转人把本机保存的真实中心回执逐张针对本次交接补报。
  for (let seq = 1; seq <= 3; seq++) {
    const receipt = files.load(join(edge.folder, edge.receiptPath(seq)));
    const result = f.apply('handoff-supplement', { handover: 'weekly-1', receipt });
    assert.equal(result.credited, true, '序号 ' + seq + ' 应首次计入本次交接');
  }
  const after = verifyHandoff(pub, f.apply('handoff-bundle', { handover: 'weekly-1' }));
  assert.deepEqual(after.items.map(item => item.state), ['accepted', 'accepted', 'accepted']);
  assert.equal(after.counts.accepted, 3);

  // 普通采集端不参与离线审核，仍可重复发送与重试。
  const retry = await edge.transmit(port);
  assert.deepEqual(retry.waiting, []);
  assert.equal(edge.stored().length, 3);

  const json = JSON.stringify(f.apply('handoff-bundle', { handover: 'weekly-1' }));
  assert.ok(!json.includes('air-index'));
  assert.ok(!json.includes('soil-index'));
});

test('offline verifier accepts a manifest plus standalone supplement and seal files together', t => {
  const f = scenario(t, 2);
  const pub = publicKey(f);
  const [a, b] = chain(f, 2);
  const ra = f.center.submit(a);
  assert.equal(ra.value.state, 'accepted');
  f.apply('handoff-open', { handover: 'mix', assignment: 'morning', sequences: [1, 2] });
  // 开立时序号2尚未到达：旧清单只含序号1的基线回执。
  const openedBundle = f.apply('handoff-bundle', { handover: 'mix' });
  assert.equal(verifyHandoff(pub, openedBundle).items.find(item => item.seq === 2).state, 'none');
  // 序号2的真实接收确认晚到，针对本次交接补报，再封存。
  const rb = f.center.submit(b);
  assert.equal(rb.value.state, 'accepted');
  const sup = f.apply('handoff-supplement', { handover: 'mix', receipt: rb });
  assert.equal(sup.credited, true);
  f.apply('handoff-seal', { handover: 'mix' });
  const finalManifest = f.apply('handoff-bundle', { handover: 'mix' });
  const seal = f.apply('handoff-seal-proof', { handover: 'mix' });
  // 旧清单（未封存、序号2无依据）+ 独立后补证书 + 封存证书，作为一组文件核验。
  const setResult = verifyHandoff(pub, [openedBundle, sup.artifact, seal]);
  assert.equal(setResult.valid, true);
  assert.equal(setResult.sealed, true);
  assert.deepEqual(setResult.items.map(item => item.state), ['accepted', 'accepted']);
  // 最终自包含清单本身也可单独核验。
  assert.equal(verifyHandoff(pub, finalManifest).valid, true);
  assert.deepEqual(verifyHandoff(pub, finalManifest).items.map(item => item.state), ['accepted', 'accepted']);
});

test('alternative action and module names route to the same handover workflow', t => {
  const f = scenario(t, 1);
  const pub = publicKey(f);
  f.center.submit(chain(f, 1)[0]);
  const created = f.apply('publish-handoff', { handover: 'alias-1', assignment: 'morning', sequences: [1] });
  assert.equal(created.status, 'open');
  const bundle = f.apply('handoff-issue', { handover: 'alias-1' });
  assert.equal(verifyHandoff(pub, bundle).valid, true);
  assert.throws(() => f.apply('open-handoff', { handover: 'alias-1', assignment: 'morning', sequences: [1] }),
    code('exists'));
  const sealed = f.apply('close-handoff', { handover: 'alias-1' });
  assert.equal(sealed.changed, true);
  assert.equal(f.apply('handoff', { handover: 'alias-1' }).status, 'sealed');
  assert.equal(handoffTop.createHandoff, handoffTop.open);
  assert.equal(handoffTop.verifyHandoffBundle, verifyHandoff);
});
