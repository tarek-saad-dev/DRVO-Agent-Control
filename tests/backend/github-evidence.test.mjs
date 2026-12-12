import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require=createRequire(import.meta.url);
const {inspectCommit}=require('../../backend/dist/github-evidence.js');
const {allowed}=require('../../backend/dist/auth.js');
const sha='a'.repeat(40);
test('registered repository only, exact SHA, and no source claims beyond existence',async()=>{
  let calls=0;
  const read=async path=>{calls++;assert.equal(path,'/repos/owner/repo/commits/'+sha);return {sha};};
  assert.equal((await inspectCommit('owner/repo',sha,false,read)).status,'unverified');
  assert.equal(calls,0);
  const result=await inspectCommit('owner/repo',sha,true,read);
  assert.equal(result.status,'commit-exists');assert.equal(result.sha,sha);assert.equal(result.source,'github-api');
  assert.equal(calls,1);
  assert.equal((await inspectCommit('owner/repo',sha,true,async()=>({sha:'b'.repeat(40)}))).status,'unverified');
  assert.equal((await inspectCommit('owner/repo',sha,true,async()=>{throw Error('private');})).status,'unverified');
  await assert.rejects(()=>inspectCommit('../repo',sha,true,read),/exact-repo/);
  await assert.rejects(()=>inspectCommit('owner/repo','abcdef0',true,read),/exact-repo/);
});
test('paired extension may use fixed evidence read but cannot write or call arbitrary repositories endpoint',()=>{
  assert.equal(allowed('ext','GET','/evidence/github/commit'),true);
  assert.equal(allowed('ext','POST','/evidence/github/commit'),false);
  assert.equal(allowed('ext','GET','/repos'),false);
});
