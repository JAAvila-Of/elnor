import test from 'node:test';
import assert from 'node:assert/strict';
import {ORIGIN_KINDS,createContentSecurityPolicy,createPolicyAdditions} from '../src/content-security-policy.mjs';
import {csp} from '../src/server.mjs';

const tail="object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

test('without declarations the policy is the previous constant',()=>{
  assert.equal(createContentSecurityPolicy(),"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'none'; "+tail);
});

test('declared origins follow self in a fixed directive order',()=>{
  const policy=createContentSecurityPolicy({origins:{font:['https://fonts.gstatic.com'],image:['data:','https://img.example.com'],
    media:['https://media.example.com'],connect:['https://api.example.com']}});
  assert.equal(policy,"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: https://img.example.com; font-src 'self' https://fonts.gstatic.com; media-src https://media.example.com; connect-src https://api.example.com; "+tail);
});

test('script and style origins are appended after self',()=>{
  const policy=createContentSecurityPolicy({origins:{script:['https://cdn.example.com'],style:['https://fonts.googleapis.com']}});
  assert.match(policy,/script-src 'self' https:\/\/cdn\.example\.com; style-src 'self' https:\/\/fonts\.googleapis\.com;/);
  assert.doesNotMatch(policy,/media-src/);
});

test('the development channel adds connect self before declared origins',()=>{
  assert.match(createContentSecurityPolicy({connectSelf:true}),/connect-src 'self';/);
  assert.match(createContentSecurityPolicy({connectSelf:true,origins:{connect:['https://api.example.com']}}),/connect-src 'self' https:\/\/api\.example\.com;/);
});

test('origin kinds are fixed and ordered',()=>{
  assert.deepEqual(ORIGIN_KINDS,['script','style','font','image','media','connect']);
});

test('the Studio server keeps exporting the default policy',()=>{
  assert.equal(csp,createContentSecurityPolicy());
});

test('policy additions list what a host page must allow, per directive',()=>{
  const additions=createPolicyAdditions({origins:{script:['https://cdn.example.com'],image:['data:'],connect:['https://api.example.com']},
    scriptHashes:["'sha256-x'"],self:['script','font']});
  assert.deepEqual(additions,{'script-src':["'self'",'https://cdn.example.com',"'sha256-x'"],'img-src':['data:'],'font-src':["'self'"],
    'connect-src':['https://api.example.com']});
  assert.deepEqual(createPolicyAdditions({}),{});
});
