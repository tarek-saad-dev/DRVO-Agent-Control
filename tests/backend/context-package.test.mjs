import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

function fixture({ projectId = 'p1', agentId = 'a', missing = false } = {}) {
  const source=readFileSync(new URL('../../backend/dist/tasks.js',import.meta.url),'utf8');
  const start=source.indexOf('async function contextPackage('),end=source.indexOf('async function executionCandidate(',start);
  assert.ok(start>=0&&end>start);
  const calls=[], context={};
  const q=async (_pool,sql,args)=>{
    calls.push({sql,args});
    if(sql.includes('FROM core.Agents a JOIN core.Projects'))return [{name:'Agent',projectId:'p1',pname:'Project'}];
    if(sql.includes('SELECT TOP 1 TaskId'))return [{TaskId:'task'}];
    if(sql.includes('memory.AgentCheckpoints'))return [{Summary:'checkpoint'}];
    if(sql.includes('memory.ConversationSummaries'))return [{Summary:'summary'}];
    if(sql.includes('FROM chat.Messages m JOIN'))return [{Content:'reply'}];
    return [];
  };
  const scalar=()=>null;
  Object.assign(context,{db_1:{q,T:{id:scalar,str:scalar,int:scalar}},manage_1:{Bad:Error},
    taskDetail:async()=>missing?null:{task:{projectId,agentId,title:'task'},criteria:[],dependencies:[],reviews:[]},
    relevanceTerms:()=>[]});
  runInNewContext(source.slice(start,end),context);
  return {calls,run:(id='task',limit=9000)=>context.contextPackage({},'a',id,5,limit)};
}

test('context rejects unrelated tasks before querying saved history',async()=>{
  for(const options of [{projectId:'p2'},{agentId:'other'},{missing:true}]){
    const f=fixture(options);
    await assert.rejects(f.run(),/task-context-outside-agent-scope/);
    assert.equal(f.calls.length,1);
  }
});

test('context scopes history, messages, files and default task to the active project',async()=>{
  const f=fixture();
  const result=await f.run(null);
  assert.equal(result.taskId,'task');
  assert.match(result.text,/checkpoint/);
  assert.match(result.text,/summary/);
  assert.match(result.text,/reply/);
  for(const fragment of ['SELECT TOP 1 TaskId','memory.AgentCheckpoints','collab.AgentMessages','chat.Attachments','memory.ConversationSummaries','FROM chat.Messages m JOIN']){
    const call=f.calls.find(c=>c.sql.includes(fragment));
    assert.ok(call,fragment);
    assert.match(call.sql,/ProjectId\s*=\s*@p/);
    assert.equal(call.args.p[1],'p1');
  }
  const short=await f.run('task',20);
  assert.equal(short.text.length,20);
  assert.equal(short.truncated,true);
});
