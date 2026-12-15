import test from 'node:test';
import assert from 'node:assert/strict';
import {updateIsIdle,extensionUpdateJob,holdForVersion,shouldReopenWorkspace,openWorkspaceWindow,autoUpdateTarget} from '../../src/lib/inline-update.js';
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

test('only verified target and fresh explicit restart intent reopen Workspace',()=>{
 const now=1000000,pending={from:'0.6.13',to:'0.6.14',reopenWorkspace:true,reopenAt:now-500};
 const args={pending,running:'0.6.14',healthy:true,now};
 assert.equal(shouldReopenWorkspace(args),true);
 assert.equal(shouldReopenWorkspace({...args,healthy:false}),false);
 assert.equal(shouldReopenWorkspace({...args,running:'0.6.13'}),false);
 assert.equal(shouldReopenWorkspace({...args,pending:null}),false);
 assert.equal(shouldReopenWorkspace({...args,now:now+600001}),false);
 assert.equal(shouldReopenWorkspace({...args,pending:{from:'0.6.13',to:'0.6.14'}}),false);
 assert.equal(shouldReopenWorkspace({pending:{from:'0.6.12',to:'0.6.13'},hold:{version:'0.6.12'},running:'0.6.13',healthy:true,now}),true);
});
test('Workspace opener focuses existing context or creates exactly one same-profile popup',async()=>{
 const calls=[],url='chrome-extension://fixture/src/ui/sidepanel.html?view=workspace';
 let contexts=[];
 const runtime={getURL:p=>'chrome-extension://fixture/'+p,getContexts:async filter=>{assert.deepEqual(filter,{contextTypes:['TAB'],documentUrls:[url]});return contexts;}};
 const windows={create:async x=>calls.push(['create',x]),update:async (...x)=>calls.push(['focus',...x])};
 await openWorkspaceWindow({runtime,windows});
 assert.deepEqual(calls,[['create',{url,type:'popup',width:1440,height:900}]]);
 contexts=[{windowId:42}];await openWorkspaceWindow({runtime,windows});
 assert.deepEqual(calls[1],['focus',42,{focused:true}]);assert.equal(calls.length,2);
});

test('automatic updates only select a newer signed release and never repeat a candidate',()=>{
 const notice={latest:'v0.6.14',extension:{installed:'0.6.13',available:'0.6.14',update:true}};
 assert.equal(autoUpdateTarget(notice,'0.6.13',null),'0.6.14');
 assert.equal(autoUpdateTarget(notice,'0.6.13',{target:'0.6.14'}),null);
 assert.equal(autoUpdateTarget(notice,'0.6.14',null),null);
 assert.equal(autoUpdateTarget({...notice,latest:'v0.6.12'},'0.6.13',null),null);
 assert.equal(autoUpdateTarget({...notice,extension:{...notice.extension,update:false}},'0.6.13',null),null);
 assert.equal(autoUpdateTarget({...notice,extension:{...notice.extension,installed:'0.6.12'}},'0.6.13',null),null);
});
