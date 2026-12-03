import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { canonical, digest } from '../src/contract.js';
import { envelope } from '../src/ingest/wire.js';
import { ZERO } from '../src/persistence/journal.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const cli = join(root, 'src', 'cli.js');

function makeWorkdir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fw-cli-handoff-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runCli(args) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8' });
  let json = null;
  if (result.stdout && result.stdout.trim()) {
    try { json = JSON.parse(result.stdout.trim()); } catch { json = null; }
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, json };
}

function writePrivate(path, value) {
  writeFileSync(path, canonical(value), { mode: 0o600 });
}

function frame(material, seq, previous, stamp) {
  const value = {
    format: 1, source: 'station', epoch: 1, assignment: 'morning', seq, previous, stamp,
    readings: [
      { channel: 'air-index', value: 200 + seq, quality: 'ok' },
      { channel: 'soil-index', value: 400 + seq, quality: 'ok' },
    ],
  };
  return envelope(material, value);
}

test('CLI drives handover creation, minimal export, late supplement, seal and offline verify', t => {
  const dir = makeWorkdir(t);
  const keyFile = join(dir, 'center.key');
  const db = join(dir, 'center.sqlite');
  const pubFile = join(dir, 'center-public.txt');
  const material = randomBytes(32).toString('hex');

  let run = runCli(['key', keyFile]);
  assert.equal(run.status, 0, run.stderr);
  run = runCli(['init', db, keyFile]);
  assert.equal(run.status, 0, run.stderr);
  run = runCli(['public-key', db, keyFile, pubFile]);
  assert.equal(run.status, 0, run.stderr);
  assert.match(readFileSync(pubFile, 'utf8').trim(), /^[a-f0-9]{88}$/);
  assert.equal(run.json.publicKey, readFileSync(pubFile, 'utf8').trim());

  writePrivate(join(dir, 'plot.json'), { plot: 'north', label: '合成观测区' });
  run = runCli(['operate', db, keyFile, 'add-plot', join(dir, 'plot.json')]);
  assert.equal(run.status, 0, run.stderr);

  writePrivate(join(dir, 'source.json'), { source: 'station', plot: 'north', label: '值班室采集端', material });
  run = runCli(['operate', db, keyFile, 'add-source', join(dir, 'source.json')]);
  assert.equal(run.status, 0, run.stderr);

  // 登记时段；open-assignment 要求开始时间不早于中心时钟，跨秒时重试。
  let assignment = null;
  for (let attempt = 0; attempt < 6 && !assignment; attempt++) {
    const starts = Math.floor(Date.now() / 1000);
    writePrivate(join(dir, 'assignment.json'), {
      assignment: 'morning', source: 'station', starts, ends: starts + 3600,
      channels: ['air-index', 'soil-index'], expected: 3,
    });
    run = runCli(['operate', db, keyFile, 'open-assignment', join(dir, 'assignment.json')]);
    if (run.status === 0) assignment = run.json;
  }
  assert.ok(assignment, 'open-assignment succeeded');
  const stamp = assignment.starts;

  // 乱序提交：序号3先暂存，序号1随后连续接收（高水位1）。
  const f3 = frame(material, 3, 'b'.repeat(64), stamp);
  writePrivate(join(dir, 'frame3.json'), f3);
  run = runCli(['submit', db, keyFile, join(dir, 'frame3.json')]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.json.value.state, 'waiting');

  const f1 = frame(material, 1, ZERO, stamp);
  writePrivate(join(dir, 'frame1.json'), f1);
  run = runCli(['submit', db, keyFile, join(dir, 'frame1.json')]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.json.value.state, 'accepted');

  // 新交接 h1 明确核准分散序号 [1,3]：一个有实收依据，一个仅暂存。
  writePrivate(join(dir, 'h1-open.json'), { handover: 'cli-h1', assignment: 'morning', sequences: [3, 1] });
  run = runCli(['operate', db, keyFile, 'handoff-open', join(dir, 'h1-open.json')]);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.json.sequences, [1, 3]);

  writePrivate(join(dir, 'h1-bundle-in.json'), { handover: 'cli-h1' });
  run = runCli(['operate', db, keyFile, 'handoff-bundle', join(dir, 'h1-bundle-in.json')]);
  assert.equal(run.status, 0, run.stderr);
  const h1Bundle = run.json;
  assert.equal(h1Bundle.value.kind, 'handoff-manifest');
  writePrivate(join(dir, 'h1.json'), h1Bundle);

  run = runCli(['verify-handoff', pubFile, join(dir, 'h1.json')]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.json.valid, true);
  const h1States = Object.fromEntries(run.json.items.map(item => [item.seq, item.state]));
  assert.deepEqual(h1States, { 1: 'accepted', 3: 'waiting' });
  // 导出文件不含观测量与采集材料。
  const h1Text = readFileSync(join(dir, 'h1.json'), 'utf8');
  assert.ok(!h1Text.includes('air-index'));
  assert.ok(!h1Text.includes(material));

  // 篡改清单后核验失败并以退出码 3 报告。
  const tampered = JSON.parse(h1Text);
  tampered.value.revision = 99;
  writePrivate(join(dir, 'h1-tampered.json'), tampered);
  run = runCli(['verify-handoff', pubFile, join(dir, 'h1-tampered.json')]);
  assert.equal(run.status, 3);
  assert.equal(run.json.valid, false);
  assert.equal(run.json.reason, 'signature');

  // 另一次交接 cli-late 先核准序号2（当时无实收依据），晚到的序号2回执针对它补报。
  writePrivate(join(dir, 'late-open.json'), { handover: 'cli-late', assignment: 'morning', sequences: [2] });
  run = runCli(['operate', db, keyFile, 'handoff-open', join(dir, 'late-open.json')]);
  assert.equal(run.status, 0, run.stderr);

  const f2 = frame(material, 2, digest(f1), stamp);
  writePrivate(join(dir, 'frame2.json'), f2);
  run = runCli(['submit', db, keyFile, join(dir, 'frame2.json')]);
  assert.equal(run.status, 0, run.stderr);
  const lateReceipt = run.json;
  assert.equal(lateReceipt.value.state, 'accepted');

  writePrivate(join(dir, 'late-sup.json'), { handover: 'cli-late', receipt: lateReceipt });
  run = runCli(['operate', db, keyFile, 'handoff-supplement', join(dir, 'late-sup.json')]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.json.credited, true);

  // 重复补报同一回执是幂等的不计新送达。
  run = runCli(['operate', db, keyFile, 'handoff-supplement', join(dir, 'late-sup.json')]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.json.credited, false);
  assert.equal(run.json.reason, 'duplicate');

  writePrivate(join(dir, 'late-bundle-in.json'), { handover: 'cli-late' });
  run = runCli(['operate', db, keyFile, 'handoff-bundle', join(dir, 'late-bundle-in.json')]);
  assert.equal(run.status, 0, run.stderr);
  writePrivate(join(dir, 'cli-late.json'), run.json);
  run = runCli(['verify-handoff', pubFile, join(dir, 'cli-late.json')]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.json.valid, true);
  assert.equal(run.json.items[0].seq, 2);
  assert.equal(run.json.items[0].state, 'accepted');

  // 封存 cli-late 后，最终清单带封存证明且可核验；再补报被拒绝（退出码 2）。
  writePrivate(join(dir, 'late-seal.json'), { handover: 'cli-late' });
  run = runCli(['operate', db, keyFile, 'handoff-seal', join(dir, 'late-seal.json')]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.json.changed, true);

  run = runCli(['operate', db, keyFile, 'handoff-bundle', join(dir, 'late-bundle-in.json')]);
  writePrivate(join(dir, 'cli-late-sealed.json'), run.json);
  run = runCli(['verify-handoff', pubFile, join(dir, 'cli-late-sealed.json')]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.json.valid, true);
  assert.equal(run.json.sealed, true);
  assert.equal(run.json.seal.valid, true);

  run = runCli(['operate', db, keyFile, 'handoff-supplement', join(dir, 'late-sup.json')]);
  assert.equal(run.status, 2);
  assert.ok(run.stderr.includes('handover-sealed'));

  // 管理端列表能看到两次分别办理的交接，且身份互不混淆。
  writePrivate(join(dir, 'list.json'), {});
  run = runCli(['operate', db, keyFile, 'handoffs', join(dir, 'list.json')]);
  assert.equal(run.status, 0, run.stderr);
  const codes = run.json.items.map(item => item.handover).sort();
  assert.deepEqual(codes, ['cli-h1', 'cli-late']);

  const help = runCli(['help']);
  assert.match(help.stdout, /verify-handoff/);
});

test('verify-handoff rejects a missing trust material file and malformed package', t => {
  const dir = makeWorkdir(t);
  const missing = join(dir, 'no-pub.txt');
  const bundle = join(dir, 'bundle.json');
  writeFileSync(bundle, '{"value":{},"proof":"x"}', { mode: 0o600 });
  const run = runCli(['verify-handoff', missing, bundle]);
  assert.notEqual(run.status, 0);
});
