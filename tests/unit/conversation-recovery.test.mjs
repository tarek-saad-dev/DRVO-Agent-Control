import test from 'node:test';
import assert from 'node:assert/strict';
import {createConversationRecovery} from '../../src/lib/conversation-recovery.js';
const url='https://chatgpt.com/g/g-p-test/c/conversation-123';
const agent={id:'a',targetId:'chatgpt',conversationId:'conversation-123',conversationUrl:url,tabId:1};
function fixture(initial=[],allowed=true){
 const tabs=new Map(initial.map(t=>[t.id,t])); let opens=0,focuses=0;
 const adapter={
  getTab:async id=>tabs.get(id)||null,
  hasPermission:async()=>allowed,
  findTabsByCanonicalUrl:async()=>[...tabs.values()],
  focusTab:async()=>{focuses++},
  openConversation:async u=>{opens++; const t={id:100+opens,pendingUrl:u,status:'loading'};tabs.set(t.id,t);return t;}
 };
 return {adapter,tabs,counts:()=>[opens,focuses]};
}
test('closed or changed tab opens saved URL once; concurrent clicks coalesce',async()=>{
 const f=fixture([{id:1,url:'https://chatgpt.com/c/something-else',status:'complete'}]);
 const recover=createConversationRecovery(f.adapter),records=[];
 const [a,b]=await Promise.all([recover(agent,x=>records.push(x)),recover(agent,x=>records.push(x))]);
 assert.deepEqual(a,b);assert.equal(a.connection,'tab-loading');assert.deepEqual(f.counts(),[1,0]);assert.equal(records.length,1);
 assert.equal(f.tabs.get(1).url,'https://chatgpt.com/c/something-else');
 assert.equal(f.tabs.get(a.tabId).pendingUrl,url);
 const c=await recover(agent,()=>{});assert.equal(c.tabId,a.tabId);assert.deepEqual(f.counts(),[1,1]);
});
test('reuse moved conversation and wake discarded tab without duplicate or navigation',async()=>{
 const moved='https://chatgpt.com/c/conversation-123';
 const f=fixture([{id:2,url:moved,status:'complete'}]);
 const recover=createConversationRecovery(f.adapter);
 const a=await recover(agent,()=>{});assert.equal(a.connection,'connected');assert.equal(a.conversationUrl,moved);
 f.tabs.get(2).discarded=true;
 const b=await recover(agent,()=>{});assert.equal(b.connection,'tab-loading');assert.deepEqual(f.counts(),[0,2]);
});
test('permission, invalid identity, duplicate and redirect fail closed',async()=>{
 const deny=fixture([],false);await assert.rejects(createConversationRecovery(deny.adapter)(agent,()=>{}),/permission-denied/);assert.deepEqual(deny.counts(),[0,0]);
 await assert.rejects(createConversationRecovery(deny.adapter)({...agent,conversationId:'wrong'},()=>{}),/invalid-url/);
 const duplicate=fixture([{id:2,url,status:'complete'},{id:3,url,status:'complete'}]);
 await assert.rejects(createConversationRecovery(duplicate.adapter)(agent,()=>{}),/tab-ambiguous/);assert.deepEqual(duplicate.counts(),[0,0]);
 const redirect=fixture([]);redirect.adapter.openConversation=async()=>({id:5});redirect.tabs.set(5,{id:5,url:'https://chatgpt.com/',status:'complete'});
 await assert.rejects(createConversationRecovery(redirect.adapter)(agent,()=>{}),/url-changed/);
});
