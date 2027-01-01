import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {getSystemErrorMap} from 'node:util';
import {fsErrorCode,fsErrorMessage} from '../src/fs-errors.mjs';
import {sourcePath} from '../src/source-identity.mjs';
import {unreadableSurfaceDiagnostic,unreadableModuleDiagnostic} from '../src/component-imports.mjs';

// Node and Bun give a failed file system call the same errno, but Bun spells
// some codes otherwise (EUNKNOWN for UNKNOWN) and echoes the path as it was
// passed, where Node gives it with the platform's separators. These are the
// errors Bun 1.4.5 gives, made by hand so that either runtime meets both.
const errnoOf=name=>[...getSystemErrorMap()].find(([,[known]])=>known===name)[0];
const systemError=(code,errno,syscall,file,message)=>Object.assign(new Error(message),{code,errno,syscall,path:file});
const elsewhere=path.join(os.tmpdir(),'elnor-fs-errors','ui','Locked.eln');
const forward=elsewhere.replaceAll('\\','/');

test('a system error is named by its errno, whatever the runtime spells its code',()=>{
  const unknown=errnoOf('UNKNOWN');
  assert.equal(fsErrorCode(systemError('EUNKNOWN',unknown,'realpath','\\\\localhost\\no-share\\x',"EUNKNOWN: unknown error, realpath '\\\\localhost\\no-share\\x'")),'UNKNOWN');
  assert.equal(fsErrorCode(systemError('UNKNOWN',unknown,'realpath','\\\\localhost\\no-share\\x',"UNKNOWN: unknown error, realpath '\\\\localhost\\no-share\\x'")),'UNKNOWN');
  assert.equal(fsErrorCode(systemError('EPERM',errnoOf('EPERM'),'open',forward,'')),'EPERM');
  // An error that is no system error keeps its own code.
  assert.equal(fsErrorCode(Object.assign(new Error('x'),{code:'ELN-PARSE'})),'ELN-PARSE');
});

test('a system error says why, at the path resolved, whatever the runtime echoes',()=>{
  const expected=`EPERM: operation not permitted, open '${path.resolve(elsewhere)}'`;
  const bun=systemError('EPERM',errnoOf('EPERM'),'open',forward,`EPERM: operation not permitted, open '${forward}'`);
  const node=systemError('EPERM',errnoOf('EPERM'),'open',path.resolve(forward),`EPERM: operation not permitted, open '${path.resolve(forward)}'`);
  assert.equal(fsErrorMessage(bun),expected);
  assert.equal(fsErrorMessage(node),expected);
  const unknown=systemError('EUNKNOWN',errnoOf('UNKNOWN'),'open','\\\\localhost\\no-share\\x',"EUNKNOWN: unknown error, open '\\\\localhost\\no-share\\x'");
  assert.equal(fsErrorMessage(unknown),`UNKNOWN: unknown error, open '${path.resolve('\\\\localhost\\no-share\\x')}'`);
  // An error that is no system error keeps its own message.
  assert.equal(fsErrorMessage(new Error('Conflicting source versions')),'Conflicting source versions');
});

test('a read that fails says the same by either spelling of its path',t=>{
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-fs-errors-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const missing=path.join(root,'gone','Locked.eln'),messages=[];
  for(const file of [missing,missing.replaceAll('\\','/')]){
    try{fs.readFileSync(file,'utf8');assert.fail('read');}catch(error){messages.push(fsErrorMessage(error));}
  }
  assert.deepEqual(messages,Array(2).fill(`ENOENT: no such file or directory, open '${missing}'`));
});

test('an unreadable import is reported by the same text from either runtime',()=>{
  const origin={importer:path.join(os.tmpdir(),'ui','m.ts'),specifier:'./Locked.eln',start:28,length:12,line:1};
  const bun=systemError('EPERM',errnoOf('EPERM'),'open',forward,`EPERM: operation not permitted, open '${forward}'`);
  assert.equal(unreadableSurfaceDiagnostic(origin,bun).message,`Cannot read component import './Locked.eln': EPERM: operation not permitted, open '${path.resolve(elsewhere)}'`);
  assert.equal(unreadableModuleDiagnostic({...origin,specifier:'./locked.ts'},bun).message,
    `Cannot read local module './locked.ts': EPERM: operation not permitted, open '${path.resolve(elsewhere)}'`);
});

test('sourcePath keeps a path the system gives UNKNOWN for, by either spelling',t=>{
  const real=fs.realpathSync.native,unknown=errnoOf('UNKNOWN');
  t.after(()=>{fs.realpathSync.native=real;});
  const file=path.join(os.tmpdir(),'elnor-no-such-share','lib','helper.ts');
  for(const code of ['UNKNOWN','EUNKNOWN']){
    fs.realpathSync.native=current=>{throw systemError(code,unknown,'realpath',current,`${code}: unknown error, realpath '${current}'`);};
    assert.equal(sourcePath(file),path.resolve(file),code);
  }
  // Any other error still escapes.
  fs.realpathSync.native=current=>{throw systemError('EIO',errnoOf('EIO'),'realpath',current,`EIO: i/o error, realpath '${current}'`);};
  assert.throws(()=>sourcePath(file),{code:'EIO'});
});
