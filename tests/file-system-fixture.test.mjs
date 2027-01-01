import {skipForEnvironment} from './runtime.mjs';
// The helpers the tests clean up with are held to what they say.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {removeTree,removeLink,temporaryDirectory,removeTemporaryDirectories} from './file-system-fixture.mjs';

const link=(target,at)=>{try{fs.symlinkSync(target,at,process.platform==='win32'?'junction':'dir');return true;}catch{return false;}};

// A link given to removeTree is removed as a link: what it leads to stays,
// with its files and its own links. A directory is removed with what it
// holds, and what the links in it lead to stays too.
test('removeTree removes a link as a link, and a directory without what its links lead to',t=>{
  const base=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-fixture-'));
  t.after(()=>{removeLink(path.join(base,'link'));removeLink(path.join(base,'target','inner-link'));removeLink(path.join(base,'tree','out'));fs.rmSync(base,{recursive:true,force:true});});
  const target=path.join(base,'target');
  fs.mkdirSync(path.join(target,'inner'),{recursive:true});
  fs.writeFileSync(path.join(target,'file.txt'),'kept');fs.writeFileSync(path.join(target,'inner','deep.txt'),'kept');
  if(!link(path.join(target,'inner'),path.join(target,'inner-link'))||!link(target,path.join(base,'link'))){skipForEnvironment(t,import.meta.url,'neither a symbolic link nor a junction can be made here');return;}
  removeTree(path.join(base,'link'));
  assert.equal(fs.lstatSync(path.join(base,'link'),{throwIfNoEntry:false}),undefined);
  assert.deepEqual(fs.readdirSync(target).sort(),['file.txt','inner','inner-link']);
  assert.ok(fs.lstatSync(path.join(target,'inner-link')).isSymbolicLink());
  assert.equal(fs.readFileSync(path.join(target,'inner','deep.txt'),'utf8'),'kept');
  const tree=path.join(base,'tree');
  fs.mkdirSync(path.join(tree,'sub'),{recursive:true});fs.writeFileSync(path.join(tree,'sub','own.txt'),'gone');
  assert.ok(link(target,path.join(tree,'out')));
  removeTree(tree);
  assert.equal(fs.existsSync(tree),false);
  assert.equal(fs.readFileSync(path.join(target,'file.txt'),'utf8'),'kept');
  removeTree(tree);
});

// A temporary directory is removed when its file's tests end.
test('temporary directories are removed when asked',()=>{
  const made=temporaryDirectory(path.join(fs.realpathSync.native(os.tmpdir()),'elnor-fixture-'));
  fs.writeFileSync(path.join(made,'file.txt'),'x');
  removeTemporaryDirectories();
  assert.equal(fs.existsSync(made),false);
});
