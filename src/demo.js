import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Center } from './center.js';
import { Outbox } from './ingest/outbox.js';
import { createServer, listen, send } from './ingest/transport.js';
import { envelope } from './ingest/wire.js';
import { digest } from './contract.js';
import { ZERO } from './persistence/journal.js';

export class Fixture {
  constructor(folder, start = 3000000) {
    this.folder = folder;
    this.at = start;
    this.key = randomBytes(32).toString('hex');
    this.path = join(folder,'center.sqlite');
    this.open(true);
    this.apply('add-plot',{plot:'north',label:'合成观测区'});
    this.keys = {};
    this.add('station');
  }

  open(create = false) {
    this.center = new Center(this.path,this.key,() => this.at,create);
  }

  restart() {
    this.center.close();
    this.open();
  }

  apply(action,body) { return this.center.operate(action,body); }

  add(source,plot='north') {
    this.keys[source] = randomBytes(32).toString('hex');
    return this.apply('add-source',{source,plot,label:source,material:this.keys[source]});
  }

  assignment(code='morning',source='station',expected=3,change={}) {
    return this.apply('open-assignment',{assignment:code,source,starts:this.at,ends:this.at+60,
      channels:['air-index','soil-index'],expected,...change});
  }

  frame(seq,previous=ZERO,change={}) {
    const source=change.source ?? 'station';
    const value={format:1,source,epoch:1,assignment:'morning',seq,previous,
      stamp:this.at,readings:[{channel:'air-index',value:200+seq,quality:'ok'},
        {channel:'soil-index',value:400+seq,quality:'ok'}],...change};
    return envelope(this.keys[source],value);
  }

  scope(starts=3000000,ends=3000060,plot='north') {
    return {plot,starts,ends};
  }

  outbox(folder='outbox',source='station',assignment='morning',epoch=1) {
    return new Outbox(join(this.folder,folder),{source,assignment,epoch,
      material:this.keys[source],receiptMaterial:this.apply('receipt-key').publicKey});
  }
}

function ensure(value,message) {
  if (!value) throw new Error(message);
}

export async function demo() {
  const folder=mkdtempSync(join(tmpdir(),'fieldwatch-'));
  const fixture=new Fixture(folder);
  const server=createServer(fixture.center);
  try {
    const port=await listen(server);
    fixture.assignment();
    const first=fixture.frame(1);
    const second=fixture.frame(2,digest(first));
    const third=fixture.frame(3,digest(second));
    const lost=await send(port,third);
    ensure(lost.value.state==='waiting','乱序未等待');
    const before=fixture.apply('preview',fixture.scope());
    ensure(before.summary.state==='incomplete','缺包没有阻止报告');
    await send(port,first);
    await send(port,second);
    const repeated=await send(port,third);
    ensure(repeated.value.duplicate && repeated.value.high===3,'恢复后没有补齐');
    fixture.at+=181;
    fixture.apply('sweep',{});
    const ready=fixture.apply('preview',fixture.scope());
    ensure(ready.summary.state==='complete','完整证据未就绪');
    const published=fixture.apply('publish-report',{...fixture.scope(),expectChecksum:ready.checksum});
    const proof=fixture.apply('report-proof',{report:published.number});
    ensure(fixture.apply('verify-report',proof).valid,'报告签章不能核对');
    const audit=fixture.apply('inspect');
    ensure(audit.ok,'账本无法独立核查');
    return { high:repeated.value.high, report:published.number, complete:true, audit:audit.counts };
  } finally {
    await new Promise(resolve=>server.close(resolve));
    fixture.center.close();
    rmSync(folder,{recursive:true,force:true});
  }
}
