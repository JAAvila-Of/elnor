import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {checkBunSkips} from '../scripts/bun-skips.mjs';

const script=fileURLToPath(new URL('../scripts/test-bun.mjs',import.meta.url));

test('Bun verification checks the identity of skips even when the count stays the same',()=>{
  const skipped=(file,name)=>`<testcase name="${name}" file="tests\\${file}.test.mjs"><skipped /></testcase>`;
  const suite=(extra='')=>`<testsuites skipped="${extra?2:1}">
    ${skipped('authoring-session','the default authoring port is not rejected by fetch before network dispatch')}
    ${extra}</testsuites>`;
  checkBunSkips(suite(),'','win32');
  assert.throws(()=>checkBunSkips(suite().replace('authoring-session','another'),'','win32'),/Unexpected Bun skip/);
  assert.throws(()=>checkBunSkips(suite(),'','linux'),/Missing expected/);
  assert.throws(()=>checkBunSkips(suite().replace('skipped="1"','skipped="2"'),'','win32'),/Incomplete/);
  const disposal=skipped('action-group-differential','managed lowering matches native async: await using failures chain SuppressedError');
  assert.throws(()=>checkBunSkips(suite(disposal),'','win32'),/Unexpected Bun skip/);
  const xml=suite(skipped('links','links &amp; permissions'));
  assert.throws(()=>checkBunSkips(xml,'','win32'),/Unexpected Bun skip/);
  checkBunSkips(xml,JSON.stringify({file:'links.test.mjs',name:'links & permissions',reason:'no links'}),'win32');
});

test('test:bun stops with a clear message when the pinned Bun does not run',t=>{
  // npm ci --ignore-scripts leaves the bun package's placeholder in place of the binary.
  // The stand-in is not named bun.exe: Microsoft Defender quarantines an unsigned
  // bun.exe that Node starts from a temporary directory (Behavior:Win32/SuspBunActivity.A).
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'elnor-placeholder-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const placeholder=path.join(directory,'placeholder');fs.writeFileSync(placeholder,'#!/bin/sh\necho placeholder\nexit 1\n');
  const result=spawnSync(process.execPath,[script],{encoding:'utf8',env:{...process.env,ELNOR_BUN:placeholder}});
  assert.equal(result.status,1);
  assert.match(result.stderr,/pinned Bun does not run/);assert.match(result.stderr,/npm run setup:bun/);
  assert.doesNotMatch(result.stderr,/TypeError/);
});
