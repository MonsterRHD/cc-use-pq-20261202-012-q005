import { mkdirSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { canonical, digest, record, secret, id, integer, fail, matches, sign } from '../contract.js';
import * as files from '../persistence/files.js';
import { ZERO } from '../persistence/journal.js';
import { envelope, verifyReceipt } from './wire.js';
import { send } from './transport.js';

export class Outbox {
  constructor(folder, configuration) {
    record(configuration, ['source','epoch','assignment','material','receiptMaterial']);
    this.identity = { source: id(configuration.source), epoch: integer(configuration.epoch,'代次',1),
      assignment: id(configuration.assignment) };
    secret(configuration.material);
    if (typeof configuration.receiptMaterial !== "string" || !/^[a-f0-9]{88}$/.test(configuration.receiptMaterial)) fail("receipt","回执公钥格式不符");
    this.receiptKey = configuration.receiptMaterial;
    this.material = configuration.material;
    this.folder = folder;
    if (!existsSync(folder)) mkdirSync(folder, { mode: 0o700 });
  }

  read(name) {
    return files.load(join(this.folder, name));
  }

  packetPath(seq) {
    return 'frame-' + String(seq).padStart(3,'0') + '.json';
  }

  receiptPath(seq) {
    return 'receipt-' + String(seq).padStart(3,'0') + '.json';
  }

  stored() {
    const names = readdirSync(this.folder).filter(name => /^frame-\d{3}\.json$/.test(name)).sort();
    const rows = names.map((name, i) => {
      const seq = i + 1;
      const raw = this.read(name);
      if (name !== this.packetPath(seq) || raw.value.seq !== seq ||
          raw.value.source !== this.identity.source || raw.value.epoch !== this.identity.epoch ||
          raw.value.assignment !== this.identity.assignment ||
          !matches(sign(secret(this.material),'telemetry',raw.value),raw.proof)) {
        fail('outbox', '本地帧链或登记不符');
      }
      return raw;
    });
    let prior = ZERO;
    for (const raw of rows) {
      if (raw.value.previous !== prior) fail('outbox','本地帧链断开');
      prior = digest(raw);
    }
    return rows;
  }

  append(stamp, readings) {
    const frames = this.stored();
    const seq = frames.length + 1;
    const value = { format: 1, ...this.identity, seq, stamp, readings,
      previous: frames.length ? digest(frames.at(-1)) : ZERO };
    if (frames.length && stamp < frames.at(-1).value.stamp) fail('time_order','观测时间不可回退');
    const raw = envelope(this.material,value);
    files.saveObject(join(this.folder,this.packetPath(seq)),raw);
    return { seq, checksum: digest(raw) };
  }

  validateProof(raw, acknowledgment) {
    if (!verifyReceipt(this.receiptKey, acknowledgment)) fail('receipt','中心回执签章不符');
    const value = acknowledgment.value;
    record(value, ['format','assignment','seq','checksum','state','duplicate','high','head','at','progressed']);
    integer(value.high,'连续位置',0,180);
    integer(value.at,'中心时刻');
    if (value.state==='accepted' && value.high<value.seq) fail('receipt','已接收回执的连续位置不符');
    if (value.assignment !== this.identity.assignment || value.seq !== raw.value.seq ||
        value.checksum !== digest(raw)) {
      fail('receipt','收到的中心回执不属于当前帧');
    }
    return value;
  }

  accepted(raw) {
    const path = join(this.folder,this.receiptPath(raw.value.seq));
    if (!existsSync(path)) return false;
    const found = files.load(path);
    return this.validateProof(raw,found).state === 'accepted';
  }

  report() {
    const frames = this.stored();
    const waiting = frames.filter(raw => !this.accepted(raw)).map(raw => raw.value.seq);
    return { identity: this.identity, total: frames.length, waiting };
  }

  async transmit(port, limit = 24) {
    integer(limit,'批量',1,180);
    const pending = this.stored().filter(raw => !this.accepted(raw)).slice(0,limit);
    const delivered = [];
    for (const raw of pending) {
      const confirmation = await send(port,raw);
      const value = this.validateProof(raw,confirmation);
      delivered.push({ seq: value.seq, state: value.state, high: value.high });
      if (value.state === 'accepted') {
        files.saveObject(join(this.folder,this.receiptPath(value.seq)),confirmation);
      } else if (value.state === 'conflict' || value.state === 'rejected') {
        break;
      }
    }
    return { delivered, ...this.report() };
  }
}
