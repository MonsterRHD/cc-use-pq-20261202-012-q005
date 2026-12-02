import { canonical, fail, record, id, integer, digest } from '../contract.js';
import * as files from '../persistence/files.js';
import { join } from 'node:path';
import { existsSync } from 'node:fs';

export function audit(outbox) {
  const frames=outbox.stored();
  const evidence=[];
  const problems=[];
  let high=0;
  for (const raw of frames) {
    const n=raw.value.seq;
    const path=join(outbox.folder,outbox.receiptPath(n));
    if (!existsSync(path)) {
      evidence.push({seq:n,state:'not-confirmed'});
      continue;
    }
    try {
      const proof=files.load(path);
      const value=outbox.validateProof(raw,proof);
      if (value.state!=='accepted'||value.high<n) {
        problems.push({seq:n,reason:'not-accepted'});
      } else {
        high=Math.max(high,value.high);
        evidence.push({seq:n,state:'accepted',at:value.at,checksum:value.checksum});
      }
    } catch(error) {
      problems.push({seq:n,reason:error.code??'invalid'});
    }
  }
  if (high>frames.length) problems.push({reason:'local-prefix-incomplete',high});
  return {ok:problems.length===0,identity:outbox.identity,frames:frames.length,knownHigh:high,evidence,problems};
}

export function bind(outbox, raw) {
  record(raw,['value','proof']);
  const number=integer(raw.value.seq,'序号',1,180);
  const pending=outbox.stored()[number-1];
  if (!pending) fail('unavailable','本机没有对应原始帧');
  const value=outbox.validateProof(pending,raw);
  if (value.state!=='accepted'||value.high<number) {
    return {seq:number,bound:false,state:value.state};
  }
  const path=join(outbox.folder,outbox.receiptPath(number));
  if (existsSync(path)) {
    const old=outbox.validateProof(pending,files.load(path));
    return {seq:number,bound:false,state:old.state,prior:true};
  }
  files.saveObject(path,raw);
  return {seq:number,bound:true,state:'accepted'};
}

export function handoff(outbox,raw) {
  record(raw,[],['after','limit']);
  const after=integer(raw.after??0,'起点',0,180);
  const limit=integer(raw.limit??20,'批量',1,100);
  const frames=outbox.stored();
  const selection=frames.filter(frame=>frame.value.seq>after).slice(0,limit);
  const items=selection.map(frame=>{
    const path=join(outbox.folder,outbox.receiptPath(frame.value.seq));
    const confirmation=existsSync(path)?files.load(path):null;
    if (confirmation) outbox.validateProof(frame,confirmation);
    return {seq:frame.value.seq,checksum:digest(frame),frame,confirmation};
  });
  return {format:1,identity:outbox.identity,items,next:selection.length&&selection.at(-1).value.seq<frames.length?
    selection.at(-1).value.seq:null};
}
