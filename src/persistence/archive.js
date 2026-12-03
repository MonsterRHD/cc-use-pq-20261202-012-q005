import { DatabaseSync, backup } from 'node:sqlite';
import { mkdtempSync, rmSync, lstatSync, openSync, closeSync, fsyncSync, linkSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import { inspect } from './integrity.js';
import { SCHEMA_VERSION } from './schema.js';
import { record, integer, hashValue, sign, matches, fail, canonical } from '../contract.js';
import { readPrivate } from './files.js';

function identity(info) {
  return [info.dev,info.ino,info.size,info.mtimeMs].join('/');
}

function copyState(path,journal) {
  const target=resolve(path);
  const before=lstatSync(target);
  if (before.size>64*1024*1024) fail('archive','独立快照超过检查范围');
  const checksum=createHash('sha256').update(readPrivate(target,64*1024*1024)).digest('hex');
  const db=new DatabaseSync(target,{readOnly:true});
  try {
    db.exec('PRAGMA trusted_schema=OFF');
    if (db.prepare('PRAGMA user_version').get().user_version!==SCHEMA_VERSION) fail('archive','备份版本不符');
    const checked=inspect(db,journal);
    const after=lstatSync(target);
    if (identity(before)!==identity(after)) fail('archive','检查过程中快照改变');
    return {...checked,checksum,size:before.size};
  } finally { db.close(); }
}

function details(state) {
  if (!state.ok) fail('archive_integrity','账本一致性检查未通过');
  return {format:1,size:state.size,checksum:state.checksum,head:state.chain.head,events:state.chain.number};
}

function signed(journal,value) {
  return {value,proof:sign(journal.secret,'archive',value)};
}

export async function freeze(center,path) {
  const target=resolve(path);
  const folder=mkdtempSync(join(dirname(target),'.fieldwatch-copy-'));
  const temp=join(folder,'ledger.sqlite');
  try {
    await backup(center.store.sql,temp);
    const fd=openSync(temp,'r+');
    try {
      const {fchmodSync}=await import('node:fs');
      fchmodSync(fd,0o600);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    const value=details(copyState(temp,center.journal));
    try {linkSync(temp,target);} catch(error) {
      if (error.code==='EEXIST') fail('exists','快照路径已存在');
      throw error;
    }
    return signed(center.journal,value);
  } finally {
    rmSync(folder,{recursive:true,force:true});
  }
}

export function verify(center,path,raw) {
  record(raw,['value','proof']);
  const value=record(raw.value,['format','size','checksum','head','events']);
  integer(value.format,'版本',1,1);
  integer(value.size,'字节',1);
  integer(value.events);
  hashValue(value.checksum);
  hashValue(value.head);
  if (!matches(sign(center.journal.secret,'archive',value),raw.proof)) {
    return {valid:false,reason:'signature'};
  }
  const state=copyState(path,center.journal);
  if (!state.ok) return {valid:false,reason:'integrity',findings:state.findings};
  return {valid:canonical(details(state))===canonical(value),counts:state.counts,events:state.chain.number};
}

export function attest(center,path) {
  return signed(center.journal,details(copyState(path,center.journal)));
}
