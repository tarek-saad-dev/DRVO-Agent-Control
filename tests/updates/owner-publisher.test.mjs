import test from 'node:test';
import assert from 'node:assert/strict';
import {approvalText,isOwnerApproval,findApproval,ownerTick} from '../../tools/owner-release-publisher.mjs';
import {REPO} from '../../tools/update-release.mjs';
const commit='a'.repeat(40),candidate={commit,version:'0.4.8',buildId:42,state:'ready-to-sign'};
const artifacts=['drvo-platform-neutral','drvo-windows-backend'].map((name,i)=>({name,id:10+i,expired:false,digest:'sha256:'+String(i+1).repeat(64),workflow_run:{id:42,head_sha:commit,head_branch:'main'}}));
const body=approvalText(candidate,artifacts), at='2026-01-02T00:00:00Z';
const receipt={id:8,user:{id:241674641,login:'tarek-saad-dev',type:'User'},author_association:'OWNER',body,created_at:at,updated_at:at};
const run={id:42,head_sha:commit,head_branch:'main',head_repository:{full_name:REPO},event:'push',status:'completed',conclusion:'success',updated_at:at};
function fixture(comments=[receipt]){
 const data=new Map([
 ['/commits/'+commit+'/pulls?per_page=100',[{number:18,merge_commit_sha:commit,merged_at:at,base:{ref:'main',repo:{full_name:REPO}}}]],
 ['/actions/runs/42',run],['/actions/runs/42/artifacts?per_page=100',{total_count:2,artifacts}],
 ['/issues/18/comments?per_page=100',comments],
 ['/actions/workflows/build-runtime-artifacts.yml/runs?branch=main&event=push&per_page=50',{workflow_runs:[run]}]]);
 const request=async args=>{assert.equal(args[0],'api');const value=data.get(args[1].slice(('repos/'+REPO).length));assert.notEqual(value,undefined);return JSON.stringify(value);};
 return {data,request};
}
test('exact unedited owner receipt; bots, collaborators, edited and stale comments cannot approve',()=>{
 assert.equal(isOwnerApproval(receipt,body,at,at),true);
 for(const c of [{...receipt,user:{...receipt.user,id:99}}, {...receipt,user:{...receipt.user,type:'Bot'}},
 {...receipt,author_association:'COLLABORATOR'}, {...receipt,updated_at:'2026-01-03T00:00:00Z'},
 {...receipt,body:body+' '},{...receipt,created_at:'2026-01-01T00:00:00Z',updated_at:'2026-01-01T00:00:00Z'}]) assert.equal(isOwnerApproval(c,body,at,at),false);
 assert.notEqual(approvalText(candidate,[artifacts[0],{...artifacts[1],id:99}]),body);
 assert.throws(()=>approvalText(candidate,[artifacts[0],{...artifacts[1],expired:true}]),/Invalid approved artifact/);
});
test('no receipt means no publication and published version is a no-op',async()=>{
 const f=fixture([]);let calls=0;
 const result=await ownerTick({publish:true,request:f.request,publisher:async opts=>{calls++;assert.equal(opts.publish,false);return candidate;}});
 assert.equal(result.state,'awaiting-owner-approval');assert.equal(calls,1);
 const done=await ownerTick({publish:true,request:f.request,publisher:async()=>({...candidate,state:'already-published'})});assert.equal(done.state,'already-published');
});
test('authorization is tied to exact merged PR, artifact set and receipt; revocation stops',async()=>{
 const f=fixture();
 assert.equal((await findApproval(candidate,f.request)).receipt,8);
 let calls=0;
 await assert.rejects(ownerTick({publish:true,request:f.request,publisher:async opts=>{
   calls++;if(!opts.publish)return candidate;
   await opts.authorizeCandidate(candidate);
   f.data.set('/issues/18/comments?per_page=100',[]);
   await opts.authorizeCandidate(candidate);
 }}),/Approval changed/);assert.equal(calls,2);
});
