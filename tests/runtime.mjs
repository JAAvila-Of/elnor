import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

// A node:test skip option for tests that check Node or V8 behavior rather than
// Elnor's. Under Bun the reason is reported; under Node the test runs.
export const skipUnderBun = reason => ({skip: process.versions.bun ? reason : false});

// Bun's JUnit output omits the reason supplied to t.skip(). Record the
// tests whose local prerequisites actually failed during this run.
export function skipForEnvironment(t,url,reason){
  const log=process.env.ELNOR_BUN_SKIP_LOG;
  if(process.versions.bun&&log){
    const file=path.basename(fileURLToPath(url));
    fs.appendFileSync(log,JSON.stringify({file,name:t.name,reason})+'\n');
  }
  t.skip(reason);
}
