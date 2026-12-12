import { test } from 'node:test';
import assert from 'node:assert/strict';
import { visibleChatProject,chatProjectRelation,assertChatProjectPair,chatProjectLabel } from '../../src/lib/chat-project.js';
const p='g-p-'+'a'.repeat(32),q='g-p-'+'b'.repeat(32);
const url=(project,id,slug='')=>'https://chatgpt.com/g/'+project+slug+'/c/'+id;
const worker=url(p,'12345678-worker','-my-project'),sup=url(p,'87654321-supervisor','-renamed');
test('distinct real conversations with the same visible project ID match even after a slug change',()=>{
  assert.equal(visibleChatProject(worker),p);
  assert.equal(chatProjectRelation(worker,sup),'matching-path');
  assert.equal(assertChatProjectPair(worker,sup),'matching-path');
  assert.equal(chatProjectRelation(worker,url(q,'87654321-supervisor')),'different-project');
  assert.throws(()=>assertChatProjectPair(worker,url(q,'87654321-supervisor')),/supervisor-chat-project-mismatch/);
});
test('same conversation is refused even when project paths or host aliases differ',()=>{
  const same='https://chat.openai.com/c/12345678-worker';
  assert.equal(chatProjectRelation(worker,same),'same-chat');
  assert.throws(()=>assertChatProjectPair(worker,same),/supervisor-conversation-must-differ/);
});
test('ordinary conversations, custom GPTs, invalid or missing URL do not prove project membership',()=>{
  for(const candidate of ['https://chatgpt.com/c/87654321-supervisor','https://chatgpt.com/g/g-12345678-custom-gpt/c/87654321-supervisor','https://chatgpt.com.evil.test/g/'+p+'/c/87654321-supervisor','https://chatgpt.com/g/g-p-short/c/87654321-supervisor',undefined]){
    assert.equal(visibleChatProject(candidate),null);
    assert.equal(chatProjectRelation(worker,candidate),'unknown');
    assert.equal(assertChatProjectPair(worker,candidate),'unknown');
  }
  assert.match(chatProjectLabel('unknown'),/not confirmed/);
});
