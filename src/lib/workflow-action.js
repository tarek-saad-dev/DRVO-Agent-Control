// A read-only view of existing orchestration gates. Never change run state implicitly.
export function workflowAction(state,root){
  const next=state.nextActions?.[root.id]||{};
  const unit=state.tasks[next.unitId];
  if(['accepted','cancelled'].includes(state.rootStatus?.[root.id]))return {kind:'done',text:next.text};
  if(!unit){
    if(root.missionPaused)return {kind:'mission',taskId:root.id,text:'This workflow is paused.'};
    const child=(root.children||[]).map(id=>state.tasks[id]).find(t=>t?.missionPaused&&state.nextActions?.[t.id]?.resumeMission);
    if(next.resumeMission&&child)return {kind:'mission',taskId:child.id,text:'A workflow step is paused: '+child.title};
    return {kind:'details',text:next.text||'No next instruction ready.'};
  }
  const action={unitId:unit.id,agentId:unit.agentId,text:next.text||unit.status};
  // Record an already-sent result even while paused.
  if(unit.status==='awaiting-response'&&next.record)return {...action,kind:'record'};
  if(['needs-review','sending','dispatching','failed','cancelled','blocked'].includes(unit.status))return {...action,kind:'details'};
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
