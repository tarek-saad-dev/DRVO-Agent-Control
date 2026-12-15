import test from 'node:test';
import assert from 'node:assert/strict';
import {updateIsIdle,extensionUpdateJob,holdForVersion,autoUpdateTarget} from '../../src/lib/inline-update.js';
test('maintenance rejects running and paused cycles, active sends, running orchestration, unknown state',()=>{
 const idle={engineBusy:false,orch:{run:'idle',tasks:{}},runs:{},inflight:{}};
 assert.equal(updateIsIdle(idle),true);
 for(const patch of [{engineBusy:true},{orch:null},{orch:{run:'running'}},{runs:{a:{status:'paused'}}},{runs:{a:{status:'running'}}},{inflight:{a:{}}},{orch:{run:'idle',tasks:{a:{status:'sending'}}}}])assert.equal(updateIsIdle({...idle,...patch}),false);
 assert.equal(holdForVersion({version:'0.4.4',id:'a'},'0.4.5'),null);
 assert.equal(holdForVersion({version:'0.4.4',id:'a'},'0.4.4').id,'a');
});
test('fixed local job endpoint, one attempt on uncertain request',async()=>{
 let count=0;const storage={get:async()=>({backendToken:'a'.repeat(32)})};
 await assert.rejects(extensionUpdateJob({id:'fixture',command:'install',chromeIdle:true},{storage,request:async(url,init)=>{count++;assert.equal(url,'http://127.0.0.1:47321/updates/extension/job');assert.equal(init.method,'POST');assert.equal(init.redirect,'error');throw Error('lost receipt');}}),/lost receipt/);
 assert.equal(count,1);
 await extensionUpdateJob(null,{storage,request:async(url,init)=>{assert.equal(init.method,'GET');return {ok:true,json:async()=>({state:'idle'})};}});
});

test('automatic updates only select a newer signed release and never repeat a candidate',()=>{
 const notice={latest:'v0.6.13',extension:{installed:'0.6.11',available:'0.6.13',update:true}};
 assert.equal(autoUpdateTarget(notice,'0.6.11',null),'0.6.13');
 assert.equal(autoUpdateTarget(notice,'0.6.11',{target:'0.6.13'}),null);
 assert.equal(autoUpdateTarget(notice,'0.6.13',null),null);
 assert.equal(autoUpdateTarget({...notice,latest:'v0.6.12'},'0.6.11',null),null);
 assert.equal(autoUpdateTarget({...notice,extension:{...notice.extension,update:false}},'0.6.11',null),null);
 assert.equal(autoUpdateTarget({...notice,extension:{...notice.extension,installed:'0.6.12'}},'0.6.11',null),null);
});
