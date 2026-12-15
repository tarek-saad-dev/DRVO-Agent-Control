import test from 'node:test';
import assert from 'node:assert/strict';
import {readiness,summary} from '../../tools/release-readiness.mjs';
import {REPO} from '../../tools/update-release.mjs';
const commit='a'.repeat(40);
const run={id:42,head_sha:commit,head_branch:'main',head_repository:{full_name:REPO},event:'push',status:'completed',conclusion:'success'};
const candidate={state:'ready-to-sign',commit,version:'0.6.12',buildId:42};
function fixture({build=run,check={...run,id:43},latest=build,receipt=null,published=false}={}){
 let reads=0,preflight=0,approvals=0;
 const request=async args=>{
   assert.equal(args[0],'api');
   if(args[1].includes('build-runtime-artifacts.yml')) return JSON.stringify({workflow_runs:[++reads===1?build:latest]});
   assert.ok(args[1].includes('clean-build.yml'));
   return JSON.stringify({workflow_runs:[check]});
 };
 const publisher=async opts=>{preflight++;assert.equal(opts.publish,false);assert.equal(opts.approvedCommit,commit);assert.equal(opts.request,request);return published?{...candidate,state:'already-published'}:candidate;};
 const approval=async (c,r)=>{approvals++;assert.deepEqual(c,candidate);assert.equal(r,request);return {pr:50,body:'EXACT OWNER RECEIPT',receipt};};
 return {deps:{request,publisher,approval},counts:()=>[preflight,approvals]};
}
test('ready only after both exact main checks; receipt is displayed, never posted',async()=>{
 const f=fixture();const r=await readiness(commit,f.deps);
 assert.equal(r.state,'awaiting-owner-approval');assert.deepEqual(f.counts(),[1,1]);
 assert.match(summary(r),/EXACT OWNER RECEIPT/);assert.match(summary(r),/not an approval/);
});
test('failed, in-progress or unrelated main runs cannot produce a receipt',async()=>{
 for(const check of [{...run,conclusion:'failure'},{...run,status:'in_progress'},{...run,head_sha:'b'.repeat(40)},{...run,event:'pull_request'}]){
   const f=fixture({check});assert.equal((await readiness(commit,f.deps)).state,'awaiting-successful-main-checks');assert.deepEqual(f.counts(),[0,0]);
 }
 const f=fixture({build:{...run,head_sha:'b'.repeat(40)}});assert.equal((await readiness(commit,f.deps)).state,'not-current-release-build');
});
test('superseded build is not offered for approval',async()=>{
 const f=fixture({latest:{...run,id:44}});assert.equal((await readiness(commit,f.deps)).state,'not-current-release-build');
});
test('already approved and published versions do not ask for another receipt',async()=>{
 const f=fixture({receipt:8});const r=await readiness(commit,f.deps);assert.equal(r.state,'awaiting-signer');assert.doesNotMatch(summary(r),/EXACT OWNER RECEIPT/);
 const p=fixture({published:true});assert.equal((await readiness(commit,p.deps)).state,'already-published');assert.deepEqual(p.counts(),[1,0]);
});
