// A read-only view of existing orchestration gates. Never change run state implicitly.
export function workflowAction(state,root){
  const next=state.nextActions?.[root.id]||{};
  const unit=state.tasks[next.unitId];
  if(state.rootStatus?.[root.id]==='accepted')return {kind:'done',text:next.text};
  if(state.rootStatus?.[root.id]==='cancelled'){
    // Stop prevents new work, but cannot recall a submitted message.
    const roots=new Set([root.id,...(root.children||[])]);
    const pending=Object.values(state.tasks).filter(t=>roots.has(t.rootId)&&['needs-review','awaiting-response','sending','dispatching'].includes(t.status));
    const u=pending.find(t=>t.status==='needs-review')||pending.find(t=>t.status==='awaiting-response')||pending[0];
    if(!u)return {kind:'done',text:next.text};
    const action={unitId:u.id,agentId:u.agentId};
    if(u.status==='needs-review')return {...action,kind:'recover',text:'Workflow stopped — resolve the previous unknown submission.'};
    if(u.status==='awaiting-response')return {...action,kind:'record',text:'Workflow stopped — record the previously sent response.'};
    return {...action,kind:'details',text:'Workflow stopped — previous submission is still in progress.'};
  }
  if(!unit){
    if(root.missionPaused)return {kind:'mission',taskId:root.id,text:'This workflow is paused.'};
    const child=(root.children||[]).map(id=>state.tasks[id]).find(t=>t?.missionPaused&&state.nextActions?.[t.id]?.resumeMission);
    if(next.resumeMission&&child)return {kind:'mission',taskId:child.id,text:'A workflow step is paused: '+child.title};
    return {kind:'details',text:next.text||'No next instruction ready.'};
  }
  const action={unitId:unit.id,agentId:unit.agentId,text:next.text||unit.status};
  // Record an already-sent result even while paused.
  if(unit.status==='awaiting-response'&&next.record)return {...action,kind:'record'};
  if(unit.status==='needs-review')return {...action,kind:'recover'};
  if(['sending','dispatching','failed','cancelled','blocked'].includes(unit.status))return {...action,kind:'details'};
  const a=state.agents[unit.agentId], p=state.projects[unit.projectId], own=state.tasks[unit.rootId];
  if(['paused','stopped'].includes(state.run))return {...action,kind:'global',text:'All task work is '+state.run+'.'};
  if(p?.paused)return {...action,kind:'project',projectId:p.id,text:'This project is paused.'};
  const parent=state.tasks[own?.parentTaskId];
  if(root.missionPaused||parent?.missionPaused)return {...action,kind:'mission',taskId:parent?.id||root.id,text:'This workflow is paused.'};
  if(own?.missionPaused||next.resumeMission)return {...action,kind:'mission',taskId:own?.id||root.id,text:'This mission is paused.'};
  if(a?.session==='paused')return {...action,kind:'details',text:'The selected agent is paused: '+(a.pausedReason||'operator pause')+'.'};
  if(unit.status==='awaiting-operator'&&unit.prepared)return {...action,kind:'send'};
  if(unit.status==='queued'&&a?.session==='active'&&!a.availability?.ok&&!unit.waitingOn?.length&&['tab-closed','tab-loading','tab-discarded','unknown'].includes(a.availability?.reason))return {...action,kind:'open',text:'Open the saved chat to prepare its next instruction.'};
  return {...action,kind:'details'};
}
