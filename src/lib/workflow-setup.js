// A workflow is an existing orchestrator group with a supervisor-owned plan.
// No new task store, tab creation, live submit or change to agent assignment.
import { chatProjectRelation } from './chat-project.js';
import { sameConversation } from './policy.js';
import { supports } from '../adapters/capabilities.js';

export function workflowCandidates(registry, state, projectId, role){
  if(!state?.projects?.[projectId]||state.projects[projectId].mock)return [];
  const byId=new Map(registry.map(a=>[a.id,a]));
  return Object.values(state.agents||{}).filter(a=>a.projectId===projectId&&a.role===role&&a.session!=='retired')
    .flatMap(a=>{
      const reg=byId.get(a.id);
      return reg?.targetId==='chatgpt'?[{id:a.id,name:reg.name,url:reg.conversationUrl}]:[];
    });
}

export function resolveWorkflowChat(candidates, selection){
  const v=String(selection||'').trim();
  const matches=candidates.filter(a=>a.id===v||sameConversation(a.url,v));
  if(matches.length!==1)throw Error('Choose a registered chat with the required role in this project.');
  return matches[0];
}

export function buildWorkflowSpec({registry,state,projectId,supervisor,worker,title,goal,strategy='fast'}){
  const sv=resolveWorkflowChat(workflowCandidates(registry,state,projectId,'supervisor'),supervisor);
  const wk=resolveWorkflowChat(workflowCandidates(registry,state,projectId,'executor'),worker);
  if(chatProjectRelation(sv.url,wk.url)!=='matching-path')throw Error('Use two distinct saved chats inside the same ChatGPT Project.');
  const n=String(title||'').trim(), objective=String(goal||'').trim();
  if(!n||n.length>120||!objective||objective.length>500)throw Error('Enter a title (up to 120 characters) and a goal (up to 500 characters).');
  const strategies={
    fast:'Core first. Avoid duplicated or irrelevant checks; keep required safety, integration and production checks.',
    balanced:'Balance implementation speed and evidence; test affected behavior and essential integration.',
    thorough:'Use targeted implementation, integration, recovery and independent verification where applicable.'
  };
  if(!Object.hasOwn(strategies,strategy))throw Error('Invalid execution strategy.');
  return {
    projectId,title:n,executorId:wk.id,supervisorId:sv.id,plan:true,
    mission:{objective,scope:'Deliver only the owner objective in the selected project.',outOfScope:'Unrelated work, unauthorized production changes and destructive operations.',
      instructions:strategies[strategy],authority:'Supervisor: plan bounded work, set acceptance criteria, review evidence, correct failures and stop when the objective is verified.'},
    automatic:[sv,wk].every(a=>['autonomousExecution','readResponse','unattendedSubmission'].every(cap=>supports(state.agents[a.id].adapterId,cap)))
  };
}
