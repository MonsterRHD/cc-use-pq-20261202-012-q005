import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

function walk(folder) {
  for (const entry of readdirSync(folder,{withFileTypes:true})) {
    const file=join(folder,entry.name);
    if (entry.isDirectory()) walk(file);
    else if (entry.name.endsWith('.js')) {
      const result=spawnSync(process.execPath,['--check',file],{stdio:'inherit'});
      if (result.status !== 0) process.exit(result.status || 1);
    }
  }
}
walk('src');
walk('tests');
