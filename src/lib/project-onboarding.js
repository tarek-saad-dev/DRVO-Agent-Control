// Guided onboarding uses visible saved conversation URLs only.
import { classifyUrl, sameConversation } from './policy.js';
import { visibleChatProject } from './chat-project.js';

export function validateProjectChatBinding({registry,projects,agents,projectId,role,url}){
  const key=visibleChatProject(url);
  if(!projects[projectId]||projects[projectId].mock)throw Error('Choose a real DRVO project.');
  if(!key||!classifyUrl(url).ok)throw Error('Open a saved conversation inside a ChatGPT Project first.');
  if(!['supervisor','executor'].includes(role))throw Error('Choose a team role.');
  const reg=registry.find(a=>sameConversation(a.conversationUrl,url));
  if(reg&&(reg.targetId!=='chatgpt'||visibleChatProject(reg.conversationUrl)!==key))throw Error('Saved chat path changed. Refresh Status first.');
  const managed=reg&&agents[reg.id];
  if(managed&&(managed.session==='retired'||managed.projectId!==projectId||managed.role!==role))throw Error('This chat already has a different assignment.');
  const active=Object.values(agents).filter(a=>a.session!=='retired');
  const members=active.filter(a=>a.projectId===projectId);
  const lookup=new Map(registry.map(a=>[a.id,a]));
  for(const a of active){
    const saved=lookup.get(a.id);
    const memberKey=saved?.targetId==='chatgpt'?visibleChatProject(saved.conversationUrl):null;
    if(a.projectId===projectId&&memberKey!==key)throw Error('Team chats must belong to the same visible ChatGPT Project.');
    if(a.projectId!==projectId&&memberKey===key)throw Error('This ChatGPT Project is already connected to another DRVO project.');
  }
  const supervisors=members.filter(a=>a.role==='supervisor');
  if(role==='supervisor'&&supervisors.some(a=>a.id!==reg?.id))throw Error('This team already has a supervisor.');
  if(role==='executor'&&supervisors.length!==1)throw Error('Connect exactly one supervisor first.');
  const supervisorId=role==='executor'?supervisors[0].id:null;
  if(managed?.defaultSupervisorId&&managed.defaultSupervisorId!==supervisorId)throw Error('Worker already has a different supervisor.');
  return {registeredId:reg?.id||null,supervisorId,alreadyAssigned:!!managed};
}
export function onboardingPrompt({project,name,goal='',role,workers=[]}){
  return ['Project: '+project,'Your role: '+name+(role==='supervisor'?' (project supervisor)':' (worker agent)'),
    goal.trim()?'Owner objective: '+goal.trim():'',
    role==='supervisor'?(workers.length?'Planned team: '+workers.join(', '):'Suggest the smallest useful team and explain why each role is needed.'):'',
    role==='supervisor'?'Clarify the objective, propose bounded tasks and acceptance criteria, review worker evidence, and escalate scope or production risks to the owner.':'Work only within assigned scope. Report changes, tests, evidence, risks and blockers to the supervisor.',
    'Never invent results. The owner controls live submissions.'].filter(Boolean).join('\n');
}
