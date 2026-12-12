import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require=createRequire(import.meta.url);
const {inspectCommit}=require('../../backend/dist/github-evidence.js');
const {allowed}=require('../../backend/dist/auth.js');
const sha='a'.repeat(40);
test('registered repository only, exact SHA, and no source claims beyond existence',async()=>{
  let calls=0;
  const read=async path=>{calls++;if(path==='/repos/owner/repo/commits/'+sha)return {sha};assert.equal(path,'/repos/owner/repo/actions/runs?head_sha='+sha+'&per_page=5');return {total_count:0,workflow_runs:[]};};
  assert.equal((await inspectCommit('owner/repo',sha,false,read)).status,'unverified');
  assert.equal(calls,0);
  const result=await inspectCommit('owner/repo',sha,true,read);
  assert.equal(result.status,'commit-exists');assert.equal(result.sha,sha);assert.equal(result.source,'github-api');
  assert.equal(calls,2);assert.equal(result.ci.status,'no-runs');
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

test('exact-commit observed workflow runs are bounded; mismatched identities remain unavailable',async()=>{
  const run={id:42,name:'Clean build',head_sha:sha,repository:{full_name:'owner/repo'},status:'completed',conclusion:'failure'};
  const read=listing=>async path=>path.includes('/commits/')?{sha}:listing;
  const observed=await inspectCommit('owner/repo',sha,true,read({total_count:12,workflow_runs:[run]}));
  assert.equal(observed.ci.status,'runs-observed');
  assert.equal(observed.ci.total,12);
  assert.deepEqual(observed.ci.runs,[{id:42,name:'Clean build',status:'completed',conclusion:'failure'}]);
  for(const wrong of [{...run,head_sha:'b'.repeat(40)},{...run,repository:{full_name:'other/repo'}}]){
    const rejected=await inspectCommit('owner/repo',sha,true,read({total_count:1,workflow_runs:[wrong]}));
    assert.equal(rejected.status,'commit-exists');assert.equal(rejected.ci.status,'unavailable');assert.equal(rejected.ci.runs.length,0);
  }
  const blocked=await inspectCommit('owner/repo',sha,true,async path=>{if(path.includes('/commits/'))return {sha};throw Error('unavailable');});
  assert.equal(blocked.ci.status,'unavailable');
  assert.equal(blocked.status,'commit-exists');
});
