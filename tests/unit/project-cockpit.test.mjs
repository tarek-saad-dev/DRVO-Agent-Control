import test from 'node:test';
import assert from 'node:assert/strict';
import {discoverProjectTeams,validateNewTeam,validateTeamSetup,boardLane,projectTeamMap,indexBoardUnits} from '../../src/lib/project-cockpit.js';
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

test('existing team can be completed without reassigning roles or replacing a different supervisor',()=>{
 const roster=[chat('worker'),chat('supervisor'),chat('new-worker'),chat('other-supervisor')];
 const snapshot={agents:{worker:{projectId:'existing',role:'executor',session:'active',defaultSupervisorId:'supervisor'},supervisor:{projectId:'existing',role:'supervisor',session:'active'}}};
 const group=discoverProjectTeams(roster,snapshot)[0];
 const result=validateTeamSetup(group,'supervisor',['worker','new-worker']);
 assert.equal(result.projectId,'existing');assert.equal(result.supervisor.assigned,true);assert.equal(result.workers[1].assigned,false);
 assert.throws(()=>validateTeamSetup(group,'other-supervisor',['worker']));
 assert.throws(()=>validateTeamSetup(group,'worker',['new-worker']));
 const split=discoverProjectTeams(roster,{agents:{...snapshot.agents,'new-worker':{projectId:'other',role:'executor',session:'active'}}})[0];
 assert.throws(()=>validateTeamSetup(split,'supervisor',['new-worker']));
});

test('team map never displays foreign or retired supervisors as valid links',()=>{
 const agents={s:{id:'s',projectId:'p',role:'supervisor'},w:{id:'w',projectId:'p',role:'executor',defaultSupervisorId:'s'},x:{id:'x',projectId:'p',role:'executor',defaultSupervisorId:'foreign'},y:{id:'y',projectId:'p',role:'executor',defaultSupervisorId:'old'},foreign:{id:'foreign',projectId:'q',role:'supervisor'},old:{id:'old',projectId:'p',role:'supervisor',session:'retired'}};
 const m=projectTeamMap(agents,'p');assert.deepEqual(m.supervisors.map(g=>[g.supervisor.id,g.workers.map(a=>a.id)]),[['s',['w']]]);assert.deepEqual(m.unassigned.map(a=>a.id),['x','y']);
});
test('board aggregates child review states under the parent and keeps paused tasks out of Ready',()=>{
 const tasks={g:{id:'g',rootId:'g',projectId:'p',kind:'group'},r:{id:'r',rootId:'r',parentTaskId:'g',projectId:'p',kind:'work'},v:{id:'v',rootId:'r',projectId:'p',kind:'review',status:'sending'}};
 const indexed=indexBoardUnits(tasks);assert.equal(boardLane('in-progress',indexed.get('g')),'review');assert.equal(boardLane('paused'),'attention');assert.equal(indexed.get('r').length,2);
});
