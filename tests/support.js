import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Fixture } from '../src/demo.js';
import { digest } from '../src/contract.js';
import { ZERO } from '../src/persistence/journal.js';
import { createServer, listen } from '../src/ingest/transport.js';

export function scenario(t, expected=3, change={}) {
  const folder=mkdtempSync(join(tmpdir(),'fw-test-'));
  const fixture=new Fixture(folder);
  t.after(()=>{
    fixture.center.close();
    rmSync(folder,{recursive:true,force:true});
  });
  fixture.assignment('morning','station',expected,change);
  return fixture;
}

export function chain(fixture, count, change={}) {
  const values=[];
  for(let i=1;i<=count;i++) {
    const value=fixture.frame(i,values.length?digest(values.at(-1)):ZERO,change);
    values.push(value);
  }
  return values;
}

export function seal(fixture) {
  fixture.at=3000180;
  return fixture.apply('sweep',{});
}

export function publish(fixture,scope=fixture.scope(), prior) {
  const preview=fixture.apply('preview',scope);
  const request={...scope,expectChecksum:preview.checksum};
  if(prior!==undefined) request.prior=prior;
  return fixture.apply('publish-report',request);
}

export async function network(fixture,t) {
  const server=createServer(fixture.center);
  const port=await listen(server);
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  return {server,port};
}
