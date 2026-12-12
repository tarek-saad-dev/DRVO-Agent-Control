import test from 'node:test';
import assert from 'node:assert/strict';
import {discoverProjectTeams,validateNewTeam,boardLane} from '../../src/lib/project-cockpit.js';
const p='g-p-'+'a'.repeat(32),q='g-p-'+'b'.repeat(32);
const chat=(id,key=p)=>({id,name:id,project:'Cut Salon',targetId:'chatgpt',conversationUrl:'https://chatgpt.com/g/'+key+'-cut/c/'+id+'-12345678'});
test('discovery ignores display names, unknown URLs and preserves exact project isolation',()=>{
 const groups=discoverProjectTeams([chat('worker'),chat('supervisor'),chat('other',q),{...chat('unknown'),conversationUrl:'https://chatgpt.com/c/unknown-12345678'}],{agents:{}});
 assert.equal(groups.length,2);
 const g=groups.find(g=>g.key===p);assert.equal(g.chats.length,2);
 assert.equal(validateNewTeam(g,'supervisor',['worker']).workers[0].id,'worker');
 assert.throws(()=>validateNewTeam(g,'supervisor',['other']));
 assert.throws(()=>validateNewTeam(g,'supervisor',['supervisor']));
 assert.throws(()=>validateNewTeam(g,'supervisor',['worker','worker']));
});
test('existing project assignment is not silently moved or duplicated',()=>{
 const g=discoverProjectTeams([chat('worker'),chat('supervisor')],{agents:{worker:{projectId:'existing',session:'active'}}})[0];
 assert.deepEqual(g.projectIds,['existing']);assert.throws(()=>validateNewTeam(g,'supervisor',['worker']));
});
test('board never calls claims done; review and unknown results stay visible',()=>{
 assert.equal(boardLane('accepted'),'done');
 assert.equal(boardLane('in-progress',[{kind:'review',status:'awaiting-response'}]),'review');
 assert.equal(boardLane('in-progress',[{kind:'work',status:'needs-review'}]),'attention');
 assert.equal(boardLane('queued'),'ready');
 assert.equal(boardLane('cancelled'),'attention');
});
