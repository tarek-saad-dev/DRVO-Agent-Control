// Workspace (wide window): centralized control of projects, agents, tasks, reviews, communication
// and history. Renders the orchestrator snapshot published by the service worker; every change goes
// through the service worker. One project is shown at a time — information is never mixed.
import { ADAPTERS, CAPABILITIES, capabilityCell } from '../adapters/capabilities.js';
import { STOP_TEXT } from '../lib/auto-continue.js';
import { isLiveTarget } from '../lib/policy.js';
import { initProjectOnboarding } from './project-onboarding-ui.js';
import { workflowCandidates, buildWorkflowSpec } from '../lib/workflow-setup.js';
import { workflowAction } from '../lib/workflow-action.js';
import { usesPlanPacket } from '../orchestrator/mission-plan.js';
import { discoverProjectTeams, teamSetupOptions, validateTeamSetup, boardLane, projectTeamMap, indexBoardUnits } from '../lib/project-cockpit.js';

const AGENT_CONN_LABEL = {
  connected: 'connected', 'tab-closed': 'tab closed', 'url-changed': 'conversation changed',
  ambiguous: 'duplicate tabs', unknown: 'not open', 'tab-loading': 'loading', 'tab-discarded': 'tab asleep',
};

const STATUS_LABEL = {
  accepted: 'Accepted', 'in-progress': 'In progress', blocked: 'Blocked', 'awaiting-approval': 'Awaiting approval',
  'needs-review': 'Needs your decision', cancelled: 'Cancelled', planning: 'Planning', queued: 'Queued', 'rework-limit': 'Rework limit',
};
const CRIT_LABEL = { open: 'open', claimed: 'claimed (unverified)', 'under-review': 'under review', verified: 'verified', rework: 'rework' };

export function initWorkspaceUI({ call, el, state, showErr, setStatus, loadInstruction, importSupervisionPacket, openSupervisorInbox, createMissionDialog, navigateWorkspace, renderProjectAutoPilot }) {
  const $ = (id) => document.getElementById(id);
  let selProject = null;
  let view = 'tasks';
  let boardMode = false;
  let setupBusy = false;
  let taskDraftProject = null;
  let taskPending = false;
  let postDraftProject = null;
  let postPending = false;
  let renderedInputs = null;
  const hist = { cursor: null, items: [], generation: 0, loading: false };
  const open = new Set(); // expanded task cards
  const snap = () => state.orch;
  const act = (p, okMsg) => p.then((r) => { if (okMsg) setStatus(okMsg, 'ok'); return r; }).catch(showErr);
  const agentName = (id) => (id === 'operator' ? 'Operator' : snap()?.agents[id]?.name || state.agents.find((a) => a.id === id)?.name || id);
  const isLive = (agentId) => { const a = snap()?.agents[agentId]; return !!a && !a.adapterId.startsWith('mock'); };
  const csv = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
  const lines = (s) => String(s || '').split('\n').map((x) => x.trim()).filter(Boolean);

  // ---------- small dialog helper (in-page <dialog>, not a browser prompt) ----------
  function dialog(title, fields, onSave) {
    const dlg = $('dlg');
    const body = $('dlg-body');
    body.replaceChildren(el('h3', null, title));
    const inputs = {};
    for (const f of fields) {
      if (f.type === 'note') { body.append(el('p', { class: 'muted small' }, f.label)); continue; }
      let input;
      if (f.type === 'textarea') input = el('textarea', { rows: f.rows || 3, 'data-testid': `dlg-${f.name}` });
      else if (f.type === 'select') input = el('select', { 'data-testid': `dlg-${f.name}` }, ...f.options.map(([v, l]) => el('option', { value: v }, l)));
      else if (f.type === 'checks') {
        input = el('div', { class: 'checks', 'data-testid': `dlg-${f.name}` }, ...f.options.map(([v, l, on]) => el('label', { class: 'check' }, el('input', { type: 'checkbox', value: v, checked: on || undefined }), l)));
      } else input = el('input', { type: f.type || 'text', 'data-testid': `dlg-${f.name}` });
      if (f.value != null && f.type !== 'checks') input.value = f.value;
      inputs[f.name] = input;
      body.append(el('label', null, f.label, input));
    }
    $('dlg-ok').disabled = false;
    $('dlg-ok').textContent = 'Save';
    dlg.onclose = () => {
      if (dlg.returnValue !== 'ok') return;
      const v = {};
      for (const [k, i] of Object.entries(inputs)) v[k] = i.classList.contains('checks') ? [...i.querySelectorAll('input:checked')].map((x) => x.value) : i.value;
      onSave(v);
    };
    dlg.returnValue = '';
    dlg.showModal();
  }

  // ---------- header ----------
  function renderHeader(s) {
    const run = s?.run || 'idle';
    $('orch-run').textContent = run === 'stopped' && s.stopReason ? `stopped (${s.stopReason})` : run;
    $('orch-run').className = `pill${run === 'running' ? ' busy' : run === 'stopped' || run === 'paused' ? ' warnp' : ''}`;
    $('orch-start').disabled = run === 'running' || !Object.keys(s?.agents || {}).length;
    $('orch-start').textContent = run === 'stopped' ? 'Start again' : 'Start';
    $('orch-pause').disabled = !['running', 'idle'].includes(run);
    $('orch-resume').disabled = run !== 'paused';
    $('orch-stop').disabled = run === 'stopped';
    const on = !!state.settings.liveEnabled;
    $('live-badge').textContent = on ? (state.settings.liveAutoConfirm?'Live sends ON · auto-confirm enabled':'Live sends ON · confirmation required') : 'Live sends OFF';
    $('live-badge').className = `pill ${on ? 'warnp' : ''}`;
    const hasDemo = Object.keys(s?.projects || {}).some((id) => id.startsWith('demo-'));
    $('orch-load-demo').disabled = run === 'running' || hasDemo;
    $('orch-delete-demo').disabled = run === 'running' || !hasDemo;
  }

  // ---------- project cockpit ----------
  function selectProject(id) {
    if(id!==selProject && (taskDraftProject || taskPending)){
      const note='Save or discard the task draft in '+(snap()?.projects[taskDraftProject]?.name||'the current project')+' before switching projects.';
      $('cockpit-feedback').textContent=note;
      $('task-form-feedback').textContent=note;
      focusProjectPage();$('advanced-workspace').open=true;
      if(view!=='tasks')document.querySelector('[data-view="tasks"]').click();
      $('task-form-box').open=true;
      $('task-form-box').scrollIntoView({block:'center'});
      return false;
    }
    if(id!==selProject && (postDraftProject || postPending)){
      const note='Post or discard the communication draft in '+(snap()?.projects[postDraftProject]?.name||'the current project')+' before switching projects.';
      $('cockpit-feedback').textContent=note;
      $('post-form-feedback').textContent=note;
      focusProjectPage();$('advanced-workspace').open=true;
      if(view!=='comms')document.querySelector('[data-view="comms"]').click();
      $('post-form').scrollIntoView({block:'center'});
      return false;
    }
    if(id!==selProject){selProject=id;hist.cursor=null;open.clear();}
    return true;
  }
  function focusProjectPage(){if(document.body.dataset.workspaceScreen!=='advanced')navigateWorkspace('project');}
  function openProject(id, target = null) {
    if(!snap()?.projects[id] || !selectProject(id))return false;
    focusProjectPage();
    $('advanced-workspace').open = true;
    if(view!=='tasks')document.querySelector('[data-view="tasks"]').click();
    else render();
    $(target||(document.body.dataset.workspaceScreen==='project'?'focused-project-header':'h-team')).scrollIntoView({block:'start'});
    return true;
  }
  const onboarding=initProjectOnboarding({call,el,state,onProjectReady:id=>openProject(id),
    existingTeams:()=>discoverProjectTeams(state.agents,snap()).filter(g=>g.projectIds.length===1||(!g.projectIds.length&&g.chats.length>=2&&teamSetupOptions(g).supervisors.length&&teamSetupOptions(g).workers.length)).map(g=>({key:g.key,name:g.name==='Default'?'ChatGPT project · '+g.key.slice(-6):g.name,count:g.chats.length})),
    onExistingTeam:key=>{
      const g=discoverProjectTeams(state.agents,snap()).find(x=>x.key===key);
      if(!g||g.projectIds.length>1)return false;
      return g.projectIds.length===1?openProject(g.projectIds[0]):openSetup(key);
    }});
  function newProject(){onboarding.open();}
  let workflowSaving=false;
  const workflowDialog=$('workflow-setup');
  $('workflow-setup-close').addEventListener('click',()=>{if(!workflowSaving)workflowDialog.close();});
  workflowDialog.addEventListener('cancel',e=>{if(workflowSaving)e.preventDefault();});
  function openWorkflow(projectId){
    const s=snap(), p=s?.projects[projectId];
    if(!p||p.mock||workflowDialog.open)return;
    const supervisor=workflowCandidates(state.agents,s,projectId,'supervisor');
    const worker=workflowCandidates(state.agents,s,projectId,'executor');
    const feedback=$('workflow-setup-feedback');
    feedback.textContent='';
    const select=(choices,id)=>el('select',{'data-testid':id},el('option',{value:''},'Choose saved conversation'),...choices.map(a=>el('option',{value:a.id},a.name)));
    const sv=select(supervisor,'workflow-supervisor'),wk=select(worker,'workflow-worker');
    if(supervisor.length===1)sv.value=supervisor[0].id;
    if(worker.length===1)wk.value=worker[0].id;
    const linkS=el('input',{type:'url',placeholder:'Saved supervisor URL (optional)',dir:'ltr','data-testid':'workflow-supervisor-link'});
    const linkW=el('input',{type:'url',placeholder:'Saved worker URL (optional)',dir:'ltr','data-testid':'workflow-worker-link'});
    const title=el('input',{required:true,maxlength:120,dir:'auto','data-testid':'workflow-title'});title.value=p.name;
    const goal=el('textarea',{required:true,maxlength:500,rows:4,dir:'auto',placeholder:'What should this team achieve?','data-testid':'workflow-goal'});
    const strategy=el('select',{'data-testid':'workflow-strategy'},el('option',{value:'fast'},'Fast — core first, essential checks'),el('option',{value:'balanced'},'Balanced'),el('option',{value:'thorough'},'Thorough'));
    const submit=el('button',{type:'submit',class:'primary','data-testid':'workflow-prepare'},'Prepare objective');
    const advanced=el('details',{class:'onboarding-optional'},el('summary',null,'Name, strategy & conversation links'),
      el('label',null,'Workflow name',title),el('label',null,'Execution strategy',strategy),el('label',null,'Saved supervisor URL (optional)',linkS),el('label',null,'Saved worker URL (optional)',linkW));
    title.addEventListener('invalid',()=>{advanced.open=true;});
    const form=el('form',{class:'onboarding-form'},
      el('label',null,'Objective',goal),
      el('div',{class:'objective-team-picker'},el('label',null,'Supervisor',sv),el('label',null,'Worker',wk)),
      el('p',{class:'small muted'},'Your saved conversations are listed even when closed.'),advanced,
      el('p',{class:'small muted'},'The supervisor receives the planning step first. Existing execution settings and safeguards determine how prepared instructions are handled.'),
      submit);
    submit.disabled=!supervisor.length||!worker.length;
    if(submit.disabled)form.insertBefore(el('p',{class:'small warn-text'},'Connect a supervisor and a worker in Project team first.'),submit);
    form.addEventListener('submit',async e=>{
      e.preventDefault();if(workflowSaving)return;
      const input={projectId,supervisor:linkS.value.trim()||sv.value,worker:linkW.value.trim()||wk.value,title:title.value,goal:goal.value,strategy:strategy.value};
      try{buildWorkflowSpec({...input,registry:state.agents,state:snap()});}
      catch(err){feedback.textContent=err.message;return;}
      workflowSaving=true;form.inert=true;$('workflow-setup-close').disabled=true;feedback.textContent='Preparing…';
      try{
        const result=await call('prepareWorkflow',input);
        state.orch=await call('orchStatus');
        workflowDialog.close();
        openProject(projectId,'h-team');
        setStatus('Objective prepared. See its current execution status in the project.','ok');
      }catch(err){feedback.textContent=err.message;}
      finally{workflowSaving=false;form.inert=false;$('workflow-setup-close').disabled=false;}
    });
    $('workflow-setup-body').replaceChildren(form);workflowDialog.showModal();goal.focus();
  }
  $('new-workflow').addEventListener('click',()=>{if(selProject)openWorkflow(selProject);});
  let directBusy=false;
  const direct=$('workflow-send');
  $('workflow-send-close').addEventListener('click',()=>{if(!directBusy)direct.close();});
  direct.addEventListener('cancel',e=>{if(directBusy)e.preventDefault();});
  function confirmWorkflowSend(unitId){
    const u=snap()?.tasks[unitId];
    if(!u||u.status!=='awaiting-operator'||!u.prepared||direct.open||directBusy)return;
    const reg=state.agents.find(a=>a.id===u.agentId);
    if(!reg||reg.review)return setStatus('Resolve the chat identity or previous unknown submission first.','warn');
    const text=u.prepared, agentId=u.agentId;
    const feedback=$('workflow-send-feedback');
    const send=el('button',{class:'primary','data-testid':'workflow-send-confirm',disabled:!state.settings.liveEnabled||!state.livePerm},'Confirm & send once');
    feedback.textContent='';
    $('workflow-send-body').replaceChildren(
      el('p',null,'Destination: '+reg.name),
      el('p',{class:'small muted'},reg.conversationUrl),
      el('pre',{class:'workflow-message','data-testid':'workflow-send-preview'},text),
      el('p',{class:'small muted'},state.settings.liveEnabled&&state.livePerm?'This confirms this exact message, once.':'Live sending is disabled or site access is missing. Review Settings.'),
      send);
    send.addEventListener('click',async()=>{
      if(directBusy)return;
      // Do not load, select or modify the separate command controller draft.
      directBusy=true;send.disabled=true;$('workflow-send-close').disabled=true;feedback.textContent='Validating…';
      try{
        const fresh=await call('orchStatus'),current=fresh.tasks[unitId];
        if(!current||current.agentId!==agentId||current.status!=='awaiting-operator'||current.prepared!==text)throw Error('Instruction changed. Close and review the new step.');
        const root=fresh.tasks[current.rootId];
        const action=workflowAction(fresh,root);
        if(action.kind!=='send'||action.unitId!==unitId)throw Error(action.text||'Step is not ready.');
        const r=await call('send',{agentId,unitId,command:text,preparedText:text,liveConfirmed:true});
        feedback.textContent=r.status==='verified'?'Sent once and verified. Record the response when available.':(r.message||r.code||r.status);
        if(r.status==='verified')setStatus('Workflow message sent once and verified.','ok');
        state.orch=await call('orchStatus');render();
      }catch(e){feedback.textContent=e.message;}
      finally{directBusy=false;$('workflow-send-close').disabled=false;}
      // No retry button in this dialog, including after an unknown outcome.
    });
    direct.showModal();
  }
  function workflowActionButton(action,root){
    const button=(label,fn)=>el('button',{class:'primary','data-testid':'workflow-next',onclick:fn},label);
    switch(action.kind){
      case 'done':return null;
      case 'send':return button('Review & send',()=>confirmWorkflowSend(action.unitId));
      case 'record':return button('Record response',()=>{const u=snap()?.tasks[action.unitId];if(u?.status==='awaiting-response')recordResult(u);});
      case 'recover':return button('Resolve unknown send',()=>{
        const u=snap()?.tasks[action.unitId];
        if(u?.status!=='needs-review')return;
        dialog('Resolve previous submission',[
          {type:'note',label:'Check the exact saved chat for '+agentName(u.agentId)+'. This records your observation only; no message will be sent.'},
          {name:'decision',label:'What happened?',type:'select',options:[['','Choose after checking the chat'],['completed','The message was sent — record its response next'],['failed','The message was not sent — mark failed']]},
        ],v=>{
          if(!['completed','failed'].includes(v.decision))return setStatus('No decision recorded.','warn');
          return act(call('orchResolve',{taskId:u.id,decision:v.decision}).then(ok=>{
            if(!ok)throw Error('Submission state changed. Review the workflow again.');
          }),'Submission outcome recorded. No message resent.');
        });
      });
      case 'open':return button('Open next chat',()=>act(call('focusAgentTab',{agentId:action.agentId})));
      // Global resume has cross-project effects; show a separate explicit choice
      // instead of silently resuming on behalf of this workflow.
      case 'global':return button('Review global controls',()=>{navigateWorkspace('advanced');$('advanced-workspace').open=true;$('orch-run').scrollIntoView({block:'center'});});
      case 'project':return button('Resume this project',()=>act(call('orchResumeProject',{projectId:action.projectId})));
      case 'mission':return button(action.taskId===root.id?'Resume workflow':'Resume this mission',()=>act(call('setMissionPaused',{taskId:action.taskId,paused:false})));
      default:return button('View details',()=>openTask(snap()?.tasks[snap()?.tasks[action.unitId]?.rootId]||root));
    }
  }
  function renderWorkflowOverview(s){
    const node=$('workflow-overview');
    const groups=Object.values(s.tasks).filter(t=>t.id===t.rootId&&t.id.startsWith('wf-')&&t.kind==='group'&&t.projectId===selProject);
    node.hidden=!groups.length;
    node.replaceChildren(...groups.map(root=>{
      const progress=s.progress.tasks[root.id]||{percent:0,verified:0,items:0};
      const next=workflowAction(s,root);
      const active=s.tasks[s.tasks[next.unitId]?.rootId]||root;
      const peer=(id,role,cls='')=>el('div',{class:'workflow-peer '+cls},el('div',null,el('div',{class:'small muted'},role),el('strong',null,agentName(id))),
        state.agents.some(a=>a.id===id)?el('button',{class:'ghost',onclick:()=>act(call('focusAgentTab',{agentId:id}))},'Open chat'):null);
      return el('article',{class:'workflow-card','data-testid':'workflow-card','data-workflow-id':root.id},
        el('div',{class:'row'},el('strong',null,root.title),el('span',{class:'pill'},STATUS_LABEL[s.rootStatus[root.id]]||s.rootStatus[root.id]||'Queued')),
        peer(root.supervisorId,'SUPERVISOR'),
        el('progress',{value:progress.verified,max:Math.max(1,progress.items),'aria-label':'Verified acceptance criteria'}),
        el('div',{class:'small muted','data-testid':'workflow-progress'},progress.items?progress.verified+'/'+progress.items+' verified criteria · '+progress.percent+'%':'Plan pending — no verified criteria yet'),
        peer(root.agentId,'WORKER','workflow-worker'),
        el('div',{class:'small'},active===root?'Planning and coordination':active.title),
        el('div',{class:'small muted'},next.text||'No instruction ready.'),
        workflowActionButton(next,root),
        !['accepted','cancelled'].includes(s.rootStatus[root.id])?el('div',{class:'row'},
          next.kind==='mission'&&next.taskId===root.id?null:el('button',{class:'ghost','data-testid':'workflow-pause',onclick:()=>act(call('setMissionPaused',{taskId:root.id,paused:!root.missionPaused}))},root.missionPaused?'Resume workflow':'Pause workflow'),
          el('button',{class:'ghost danger','data-testid':'workflow-stop',onclick:()=>dialog('Stop workflow',[{type:'note',label:'Cancel only this workflow’s unsent steps. Messages already sent cannot be recalled. Their outcomes remain recorded.'}],()=>act(call('cancelTask',{taskId:root.id}),'Workflow stopped.'))},'Stop workflow')):null);
    }));
  }
  $('onboarding-add-chat').addEventListener('click',()=>{if(selProject)onboarding.open(selProject);});
  $('focused-project-back').addEventListener('click',()=>navigateWorkspace('projects'));
  function openSetup(key, preferredWorker = null) {
    const group = discoverProjectTeams(state.agents, snap()).find(g=>g.key===key);
    if (!group || group.projectIds.length>1 || setupBusy) return false;
    const options=teamSetupOptions(group);
    if (!options.supervisors.length || !options.workers.length || group.chats.length<2) return false;
    const currentName=snap()?.projects?.[options.projectId]?.name;
    const preferredSupervisor=options.supervisors.find(a=>a.assigned && a.id!==preferredWorker)?.id||'';
    // The previous setup result must never represent a newly opened setup.
    const feedback=$('cockpit-feedback');
    feedback.textContent='';
    feedback.dataset.setupState='editing';
    dialog('Set up project team', [
      {type:'note',label:options.projectId?'Add missing team links to '+currentName+'. Existing roles and other supervisor links are preserved.':'Choose existing chats. DRVO creates one local project and links its workers. No messages are sent.'},
      ...(!options.projectId?[{name:'name',label:'Project name',value:group.name==='Default'?'':group.name}]:[]),
      {name:'supervisor',label:'Supervisor chat',type:'select',options:[['','Choose supervisor'],...options.supervisors.filter(a=>a.id!==preferredWorker).map(a=>[a.id,a.name+(a.assigned?' · assigned':'')])],value:preferredSupervisor},
      {name:'workers',label:'Worker chats',type:'checks',options:options.workers.map(a=>[a.id,a.name,a.id===preferredWorker])},
    ],async v=>{
      if(setupBusy)return;
      setupBusy=true;
      let projectId=options.projectId;
      feedback.dataset.setupState='saving';
      feedback.textContent='Saving team setup…';
      let saved=false;
      render();
      try {
        const current=discoverProjectTeams(state.agents,await call('orchStatus')).find(g=>g.key===key);
        const team=validateTeamSetup(current,v.supervisor,v.workers);
        if(team.projectId!==options.projectId)throw Error('Project assignment changed. Reopen setup.');
        if(!projectId){
          const name=v.name.trim();
          if(!name || name.length>80)throw Error('Enter a project name of 1–80 characters.');
          projectId=(await call('createProject',{name})).id;
        }
        const assign=async(a,role)=>{
          if(!a.assigned)await call('assignAgent',{agentId:a.id,projectId,role,expectedUnassigned:true,expectedChatProject:key});
        };
        await assign(team.supervisor,'supervisor');
        for(const worker of team.workers){
          await assign(worker,'executor');
          if(worker.defaultSupervisorId!==team.supervisor.id)await call('setAgentSupervisor',{agentId:worker.id,supervisorId:team.supervisor.id});
        }
        saved=true;
      }catch(e){
        feedback.dataset.setupState='error';
        feedback.textContent=(projectId?'Setup not completed. Review the existing team and retry missing links. ':'Setup not completed. ')+e.message;
        showErr(e);
      }finally{
        try{
          state.orch=await call('orchStatus');
          if(saved){
            feedback.dataset.setupState='saved';
            feedback.textContent='Team saved. No messages sent.';
            setStatus(feedback.textContent,'ok');
          }
        }catch(e){
          feedback.dataset.setupState='error';
          if(saved)feedback.textContent='Team saved, but refresh failed. Refresh Status before changing links again.';
          saved=false;
          showErr(e);
        }finally{
          setupBusy=false;
          render();
        }
        if(projectId && saved)openProject(projectId,'h-team');
        else $('project-cockpit').scrollIntoView({block:'start'});
      }
    });
    const picker=document.querySelector('[data-testid="dlg-supervisor"]');
    const checks=[...document.querySelectorAll('[data-testid="dlg-workers"] input[type="checkbox"]')];
    function updateChoices(){
      const sv=picker.value;
      for(const input of checks){
        const worker=options.workers.find(a=>a.id===input.value);
        input.disabled=input.value===sv || !!(worker.defaultSupervisorId && worker.defaultSupervisorId!==sv);
        if(input.disabled)input.checked=false;
      }
      $('dlg-ok').disabled=!sv || !checks.some(input=>input.checked&&!input.disabled);
    }
    picker.addEventListener('change',updateChoices);
    for(const input of checks)input.addEventListener('change',updateChoices);
    updateChoices();
    return true;
  }
  function renderCockpit(s) {
    const projects=Object.values(s.projects).filter(p=>!p.mock);
    const agents=Object.values(s.agents).filter(a=>a.session!=='retired');
    const registry=new Map(state.agents.map(a=>[a.id,a]));
    const roots=Object.values(s.tasks).filter(t=>t.id===t.rootId&&!t.parentTaskId&&['work','group'].includes(t.kind));
    const units=indexBoardUnits(s.tasks);
    const lane=t=>boardLane(s.rootStatus[t.id],units.get(t.id));
    const liveProjectIds=new Set(projects.map(p=>p.id));
    const liveRoots=roots.filter(t=>liveProjectIds.has(t.projectId));
    const connectionIssues=state.agents.filter(a=>a.review||a.connection!=='connected');
    const actionTasks=liveRoots.filter(t=>!['accepted','cancelled'].includes(s.rootStatus[t.id])&&(s.nextActions[t.id]?.actor==='operator'||lane(t)==='attention'));
    const needsAttention=connectionIssues.length+actionTasks.length;
    $('cockpit-stats').replaceChildren(...[
      ['Projects',projects.length],['Connected chats',state.agents.filter(a=>a.connection==='connected').length+'/'+state.agents.length],
      ['Waiting review / approval',liveRoots.filter(t=>lane(t)==='review').length],
      ['Needs attention',needsAttention],
    ].map(([label,n])=>el('div',{class:'cockpit-stat'},el('strong',null,String(n)),el('span',{class:'muted small'},label))));
    const cards=projects.map(p=>{
      const team=agents.filter(a=>a.projectId===p.id);
      const tasks=liveRoots.filter(t=>t.projectId===p.id);
      const progress=s.progress.projects[p.id]||{percent:0,verified:0,items:0};
      return el('article',{class:'cockpit-item','data-testid':'cockpit-project'},
        el('h3',null,p.name),el('div',{class:'small muted'},team.filter(a=>a.role==='executor').length+' workers · '+team.filter(a=>a.role==='supervisor').length+' supervisors'),
        el('div',{class:'small'},tasks.filter(t=>!['accepted','cancelled'].includes(s.rootStatus[t.id])).length+' open tasks · '+tasks.filter(t=>lane(t)==='review').length+' awaiting review'),
        el('div',{class:'bar'},el('span',{style:'width:'+progress.percent+'%'})),el('div',{class:'small muted'},progress.verified+'/'+progress.items+' verified criteria'),
        el('div',{class:'row'},el('button',{class:'primary',onclick:()=>openProject(p.id)},'Open project'),el('button',{class:'ghost',onclick:()=>openProject(p.id,'h-team')},'Team'),el('button',{class:'ghost',onclick:()=>onboarding.open(p.id)},team.some(a=>a.role==='supervisor')?'Add chat':'Continue setup'),el('button',{class:'ghost',onclick:()=>openWorkflow(p.id)},'New workflow'),el('button',{class:'ghost legacy-task-shortcut',onclick:()=>{if(openProject(p.id)){$('task-form-box').open=true;$('tf-title').focus();}}},'New task')));
    });
    $('cockpit-projects').replaceChildren(...(cards.length?cards:[el('p',{class:'muted small'},'No projects yet. Select + New project to start from scratch, or connect an existing team below.')]));
    const suggestions=discoverProjectTeams(state.agents,s).filter(g=>g.chats.some(a=>!a.assigned || a.role==='executor'&&!a.defaultSupervisorId));
    $('cockpit-discovery').replaceChildren(...(suggestions.length?suggestions.map(g=>el('article',{class:'cockpit-item','data-testid':'cockpit-discovered'},
      el('h3',null,g.name==='Default'?'ChatGPT project · '+g.key.slice(-6):g.name),el('div',{class:'small muted'},g.chats.length+' registered chats · '+g.chats.filter(a=>!a.assigned).length+' not assigned'),
      el('div',{class:'small'},g.chats.slice(0,5).map(a=>a.name).join(' · ')),
      g.projectIds.length>1?el('p',{class:'small warn-text'},'Chats already assigned to different local projects. Review manually.'):
      g.chats.length>=2&&teamSetupOptions(g).supervisors.length&&teamSetupOptions(g).workers.length?el('button',{class:'primary',disabled:setupBusy,onclick:()=>openSetup(g.key)},g.projectIds.length?'Complete team':'Set up team'):
      el('button',{class:'ghost',onclick:()=>{navigateWorkspace('agents');$('add-box').open=true;$('add-box').scrollIntoView({block:'start'});}},'Register supervisor chat')
    )):[el('p',{class:'muted small'},'No unassigned chats with a visible ChatGPT Project path. Register chats inside their actual project, or assign manually.')]));
    const supervisors=agents.filter(a=>a.role==='supervisor'&&registry.has(a.id)&&projects.some(p=>p.id===a.projectId));
    $('cockpit-attention').replaceChildren(...(needsAttention?[
      ...actionTasks.slice(0,6).map(t=>el('article',{class:'cockpit-item','data-testid':'cockpit-action-task'},el('h3',null,t.title),el('div',{class:'small muted'},s.projects[t.projectId]?.name+' · '+agentName(t.agentId)),el('div',{class:'small'},s.nextActions[t.id]?.text||STATUS_LABEL[s.rootStatus[t.id]]||s.rootStatus[t.id]),el('button',{class:'ghost',onclick:()=>openTask(t)},'View task'))),
      ...connectionIssues.slice(0,6).map(a=>el('article',{class:'cockpit-item','data-testid':'cockpit-action-agent'},el('h3',null,a.name),el('div',{class:'small'},a.review?'Submission needs review':AGENT_CONN_LABEL[a.connection]||'Connection unknown'),el('button',{class:'ghost',onclick:()=>act(call('focusAgentTab',{agentId:a.id}))},'Open saved chat'))),
      ...(actionTasks.length>6||connectionIssues.length>6?[el('a',{href:'#h-queues'},'See all warnings and pending actions')]:[])
    ]:[el('p',{class:'muted small'},'Nothing needs your attention right now.')]));
    $('cockpit-supervisors').replaceChildren(...(supervisors.length?supervisors.map(a=>{
      const team=agents.filter(w=>w.projectId===a.projectId&&w.defaultSupervisorId===a.id);
      const review=liveRoots.filter(t=>t.supervisorId===a.id&&lane(t)==='review').length;
      return el('article',{class:'cockpit-item'},el('h3',null,a.name),el('div',{class:'small muted'},s.projects[a.projectId]?.name+' · '+team.length+' linked workers'),el('div',{class:'small'},review+' tasks awaiting review'),el('div',{class:'row'},el('button',{class:'primary',onclick:()=>openSupervisorInbox(a.id)},'Open inbox'),el('button',{class:'ghost',onclick:()=>act(call('focusAgentTab',{agentId:a.id}))},'Open chat')));
    }):[el('p',{class:'muted small'},'Choose a supervisor chat during team setup. Its review inbox will appear here.')]));
  }
  function openTask(t) {
    if(!selectProject(t.projectId))return;
    boardMode=false;
    open.add(t.id);
    openProject(t.projectId);
    [...$('orch-projects').querySelectorAll('[data-task-id]')].find(n=>n.dataset.taskId===t.id)?.scrollIntoView({block:'center'});
  }
  function renderProjectControl(s,p) {
    const node=$('project-quick-control');
    if(!p||p.mock){node.hidden=true;node.replaceChildren();return;}
    node.hidden=false;
    const team=Object.values(s.agents).filter(a=>a.projectId===p.id&&a.session!=='retired');
    const registry=new Map(state.agents.map(a=>[a.id,a]));
    const live=team.filter(a=>isLiveTarget(registry.get(a.id)?.targetId));
    const enabled=live.filter(a=>state.autopilot?.config?.[a.id]?.enabled).length;
    const ready=live.filter(a=>registry.get(a.id)?.connection==='connected').length;
    const tasks=Object.values(s.tasks).filter(t=>t.id===t.rootId&&!t.parentTaskId&&t.projectId===p.id&&['work','group'].includes(t.kind)&&!['accepted','cancelled'].includes(s.rootStatus[t.id]));
    const pr=s.progress.projects[p.id]||{percent:0,verified:0,items:0};
    const oldSettings=node.querySelector('[data-testid="project-auto-settings"]');
    const settingsOpen=oldSettings?.dataset.projectId===p.id&&oldSettings.open;
    const settings=live.length?el('details',{class:'project-auto-settings',open:!!settingsOpen,dataset:{projectId:p.id},'data-testid':'project-auto-settings'},
      el('summary',null,'Auto Pilot settings · '+enabled+'/'+live.length+' enabled'),
      el('p',{class:'small muted'},'These are the existing per-agent controls. Changing one can activate prepared work, subject to the existing execution safeguards.'),
      ...live.map(a=>el('div',{class:'project-auto-agent','data-agent-id':a.id},
        el('strong',null,a.name),el('span',{class:'small muted'},(a.role==='supervisor'?'Supervisor':'Worker')+' · '+(registry.get(a.id).environment||'Test')),
        renderProjectAutoPilot(registry.get(a.id))))):null;
    const knownGroups=discoverProjectTeams(state.agents,s).filter(g=>g.projectIds.length===1&&g.projectIds[0]===p.id&&g.chats.some(a=>!a.assigned||a.role==='executor'&&!a.defaultSupervisorId)&&teamSetupOptions(g).supervisors.length&&teamSetupOptions(g).workers.length);
    const linkKnown=knownGroups.length===1?el('button',{class:'ghost','data-testid':'project-link-registered',onclick:()=>{if(!openSetup(knownGroups[0].key))setStatus('Team is no longer available. Refresh and try again.','warn');}},'Link registered chats'):null;
    node.replaceChildren(
      el('div',{class:'project-quick-top'},el('div',null,el('strong',null,p.paused?'Project paused':'Task engine: '+(s.run||'idle')),el('div',{class:'small muted'},ready+'/'+live.length+' chats connected · Auto Pilot '+enabled+'/'+live.length+' enabled'),el('div',{class:'small muted'},state.settings.liveEnabled?'Live sends enabled globally':'Live sends disabled globally')),
        el('button',{class:'ghost','data-testid':'project-quick-pause',onclick:()=>act(call(p.paused?'orchResumeProject':'orchPauseProject',{projectId:p.id}))},p.paused?'Resume project':'Pause project')),
      el('div',{class:'bar'},el('span',{style:'width:'+pr.percent+'%'})),
      el('div',{class:'small muted'},pr.items?pr.verified+'/'+pr.items+' criteria verified · '+pr.percent+'%':'No verified criteria yet'),
      el('div',{class:'project-quick-objectives'},...(tasks.length?tasks.map(root=>el('div',{class:'project-quick-objective'},
        el('div',null,el('strong',null,root.title),el('div',{class:'small muted'},s.nextActions[root.id]?.text||STATUS_LABEL[s.rootStatus[root.id]]||'No next action')),
        el('button',{class:'ghost',onclick:()=>openTask(root)},'View task'))):[el('p',{class:'small muted'},'No active objective. Create one using New objective above.')])),
      settings,
      el('div',{class:'row'},linkKnown,el('button',{class:'ghost',onclick:()=>{$('h-orch').scrollIntoView({block:'start'});}},'All tasks')));
  }
  function renderTeamMap(s) {
    const map=projectTeamMap(s.agents,selProject);
    const registry=new Map(state.agents.map(a=>[a.id,a]));
    const status=a=>{
      const reg=registry.get(a.id),cfg=state.autopilot?.config?.[a.id],rt=state.autopilot?.runtime?.[a.id];
      return el('div',{class:'project-member-status'},
        el('span',{class:'small muted'},s.agentStates[a.id]||'Unknown'),
        reg?el('span',{class:'small muted'},'Chat: '+(AGENT_CONN_LABEL[reg.connection]||'unknown')):null,
        isLiveTarget(reg?.targetId)?el('span',{class:'pill'},cfg?.enabled?'Auto Pilot on':'Auto Pilot off'):null,
        rt?.lastError?el('span',{class:'small warn-text'},'Auto Pilot: '+rt.lastError):null);
    };
    const worker=(a)=>el('div',{class:'cockpit-member','data-testid':'cockpit-team-worker','data-worker-id':a.id},
      el('strong',null,a.name),status(a),
      el('div',{class:'row'},registry.has(a.id)?el('button',{class:'ghost',onclick:()=>act(call('focusAgentTab',{agentId:a.id}))},'Open chat'):null,
      registry.has(a.id)&&map.supervisors.some(g=>g.supervisor.id===a.defaultSupervisorId&&registry.has(g.supervisor.id))?el('button',{class:'primary','data-testid':'cockpit-new-mission',onclick:()=>createMissionDialog(a.id)},'New mission'):null));
    $('cockpit-team-add').disabled=!selProject;
    const groups=map.supervisors.map(({supervisor:a,workers})=>el('section',{class:'cockpit-supervisor','data-testid':'cockpit-team-supervisor','data-supervisor-id':a.id},
      el('div',{class:'cockpit-supervisor-head'},el('div',{class:'small muted'},'SUPERVISOR · '+workers.length+' linked workers'),el('strong',null,a.name),status(a),
        el('div',{class:'row'},registry.has(a.id)?el('button',{class:'primary',onclick:()=>openSupervisorInbox(a.id)},'Inbox'):null,registry.has(a.id)?el('button',{class:'ghost',onclick:()=>act(call('focusAgentTab',{agentId:a.id}))},'Open chat'):null)),
      el('div',{class:'cockpit-branches'},...(workers.length?workers.map(worker):[el('p',{class:'small muted'},'No linked workers yet.')]))));
    if(map.unassigned.length)groups.push(el('section',{class:'cockpit-supervisor unassigned','data-testid':'cockpit-team-unassigned'},el('div',{class:'small muted'},'WORKERS WITHOUT A LINKED SUPERVISOR'),el('div',{class:'cockpit-branches'},...map.unassigned.map(worker))));
    if(!groups.length&&selProject)groups.push(el('div',{class:'cockpit-item'},el('strong',null,'Start with a supervisor'),el('p',{class:'small muted'},'Connect a real ChatGPT conversation. You can add workers later.'),el('button',{class:'primary',onclick:()=>onboarding.open(selProject)},'Set up supervisor')));
    $('cockpit-team-map').replaceChildren(...groups);
  }
  function renderBoard(s,list) {
    const lanes=[['ready','Ready'],['working','In progress'],['review','Waiting review / approval'],['attention','Attention / cancelled'],['done','Done']];
    const units=indexBoardUnits(s.tasks);
    $('cockpit-board').hidden=!boardMode;
    $('orch-projects').hidden=boardMode;
    $('cockpit-board-toggle').setAttribute('aria-pressed',String(boardMode));
    $('cockpit-board-toggle').textContent=boardMode?'List view':'Board view';
    if(!boardMode)return;
    $('cockpit-board').replaceChildren(...lanes.map(([id,label])=>{
      const items=list.filter(t=>boardLane(s.rootStatus[t.id],units.get(t.id))===id);
      return el('section',{class:'cockpit-lane','data-testid':'cockpit-lane'},el('h3',null,label+' · '+items.length),...items.map(t=>el('button',{class:'ghost',onclick:()=>openTask(t)},t.title,el('small',null,agentName(t.agentId)+' · '+(STATUS_LABEL[s.rootStatus[t.id]]||s.rootStatus[t.id])))));
    }));
  }

  // ---------- projects ----------
  function renderProjects(s) {
    const projects = Object.values(s?.projects || {}).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    if (!projects.some((p) => p.id === selProject)) {
      if(taskDraftProject){$('task-form-feedback').textContent='The draft project is unavailable. Discard the draft before creating work elsewhere.';}
      if(postDraftProject){$('post-form-feedback').textContent='The draft project is unavailable. Discard the communication draft before posting elsewhere.';}
      selProject = projects[0]?.id || null;
    }
    $('project-list').replaceChildren(...(projects.length ? projects.map((p) => {
      const pr = s.progress.projects[p.id] || { verified: 0, items: 0, percent: 0, claimed: 0, underReview: 0 };
      return el('li', { class: `project${p.id === selProject ? ' sel' : ''}`, 'data-testid': 'orch-project', 'data-project-id': p.id, onclick: (e) => { if (e.target.tagName !== 'BUTTON') { if(selectProject(p.id))render(); } } },
        el('div', { class: 'project-h' },
          el('strong', null, p.name, ' ', p.mock ? el('span', { class: 'mock-badge' }, 'MOCK') : null, p.paused ? el('span', { class: 'mock-badge' }, 'PAUSED') : null),
          el('button', { class: 'ghost', 'data-testid': 'orch-project-toggle', onclick: () => act(call(p.paused ? 'orchResumeProject' : 'orchPauseProject', { projectId: p.id })) }, p.paused ? 'Resume' : 'Pause')),
        el('div', { class: 'bar', title: `${pr.percent}% verified` }, el('span', { style: `width:${pr.percent}%` })),
        el('div', { class: 'small muted', 'data-testid': 'orch-project-progress' }, `${pr.percent}% verified · ${pr.verified}/${pr.items} criteria${pr.claimed + pr.underReview ? ` · ${pr.claimed + pr.underReview} awaiting verification` : ''}`));
    }) : [el('li', { class: 'muted small' }, 'No projects yet.')]));
  }

  // ---------- project agents ----------
  function renderTeam(s) {
    const team = Object.values(s?.agents || {}).filter((a) => a.projectId === selProject && a.session !== 'retired');
    $('team-list').replaceChildren(...(team.length ? team.map((a) => {
      const reg = state.agents.find((r) => r.id === a.id);
      const live = !a.adapterId.startsWith('mock');
      return el('li', { class: 'agent', 'data-testid': 'team-agent', 'data-agent-id': a.id },
        el('div', { class: 'row', style: 'margin:0;justify-content:space-between' },
          el('span', { class: 'name' }, a.name, el('span', { class: `env role-${a.role}` }, a.role)),
          el('span', { class: 'st small', 'data-testid': 'agent-state' }, s.agentStates[a.id])),
        el('div', { class: 'meta' }, `${ADAPTERS[a.adapterId]?.category || a.adapterId}${live ? ` · ${reg?.connection || 'unknown'}` : ''}${a.conversations?.length ? ` · conversation #${a.conversations.length + 1}` : ''}`),
        live && reg ? el('div', { class: 'meta' }, reg.conversationUrl) : null,
        a.role === 'executor' ? el('div', { class: 'meta', 'data-testid': 'default-supervisor' }, 'Default supervisor: ' + (a.defaultSupervisorId ? agentName(a.defaultSupervisorId) + (s.agents[a.defaultSupervisorId]?.session === 'retired' ? ' (retired — change required)' : '') : 'None')) : null,
        el('div', { class: 'row', style: 'margin:0' },
          a.session === 'paused'
            ? el('button', { class: 'ghost', 'data-testid': 'agent-resume', onclick: () => act(call('orchResume', { agentId: a.id }).then((ok) => ok === false && setStatus('Resolve the blocking condition (needs-review / context) first.', 'warn'))) }, 'Resume')
            : el('button', { class: 'ghost', 'data-testid': 'agent-pause', onclick: () => act(call('orchPause', { agentId: a.id })) }, 'Pause'),
          live && reg ? el('button', { class: 'ghost', onclick: () => act(call('focusAgentTab', { agentId: a.id })) }, 'Show tab') : null,
          a.role === 'executor' ? el('button', { class: 'ghost', 'data-testid': 'agent-supervisor', onclick: () => supervisorDialog(s, a) }, 'Set supervisor') : null,
          el('button', { class: 'ghost', 'data-testid': 'agent-handover', onclick: () => showHandover(a.id) }, 'Handover'),
          live && reg ? el('button', { class: 'ghost', 'data-testid': 'agent-replace', onclick: () => replaceConversation(a) }, 'Replace conversation') : null));
    }) : [el('li', { class: 'muted small' }, selProject ? 'No agents in this project yet. Assign a registered conversation below.' : 'Create a project first.')]));
    const sel = $('assign-agent');
    const keep = sel.value;
    const candidates = state.agents.filter((r) => { const o = s?.agents[r.id]; return !o || o.session === 'retired' || o.projectId !== selProject; });
          sel.replaceChildren(...candidates.map((r) => el('option', { value: r.id }, `${r.name} · ${r.targetId === 'chatgpt' ? 'ChatGPT' : r.targetId === 'freebuff' ? 'Freebuff' : r.targetId === 'gemini' ? 'Gemini' : 'mock'}${s?.agents[r.id]?.projectId ? ` (in ${s.projects[s.agents[r.id].projectId]?.name})` : ''}`)));
    if (candidates.some((c) => c.id === keep)) sel.value = keep;
    $('assign-submit').disabled = !selProject || !candidates.length;
  }

  function supervisorDialog(s, a) {
    const candidates = Object.values(s.agents).filter((x) => x.id !== a.id && x.projectId === a.projectId && x.role === 'supervisor' && x.session !== 'retired');
    dialog('Default supervisor — ' + a.name, [
      { type: 'note', label: 'Applies to new tasks using the worker default. Existing tasks are unchanged. Live results and sends remain operator-mediated.' },
      { name: 'supervisor', label: 'Supervisor', type: 'select', options: [['', 'None'], ...candidates.map((x) => [x.id, x.name])], value: candidates.some((x) => x.id === a.defaultSupervisorId) ? a.defaultSupervisorId : '' },
    ], (v) => act(call('setAgentSupervisor', { agentId: a.id, supervisorId: v.supervisor || null }), 'Default supervisor saved.'));
  }

  async function showHandover(agentId) {
    try {
      const r = await call('handover', { agentId });
      const pre = $('handover');
      pre.textContent = r.text;
      pre.hidden = false;
      pre.scrollIntoView({ block: 'nearest' });
      setStatus(`Handover for ${agentName(agentId)} generated (${r.text.length} chars).`, 'ok');
    } catch (e) { showErr(e); }
  }

  async function replaceConversation(a) {
    const tabs = await chrome.tabs.query({});
    const taken = new Set(state.agents.map((r) => r.conversationId));
    const opts = tabs.map((t) => [t, /\/c\/([A-Za-z0-9-]{8,})$/.exec(new URL(t.url || 'about:blank').pathname)]).filter(([t, m]) => m && /chatgpt\.com|chat\.openai\.com/.test(t.url) && !taken.has(m[1]));
    if (!opts.length) return setStatus('Open the replacement ChatGPT conversation in a tab first (start it with the handover text), then try again.', 'warn');
    dialog(`Replace the conversation of ${a.name}`, [
      { type: 'note', label: 'The agent keeps its identity, project, tasks and history. DRVO prepares the complete handover as the first instruction for the new conversation (you confirm the send).' },
      { name: 'tab', label: 'New conversation tab', type: 'select', options: opts.map(([t]) => [String(t.id), `${t.title || ''} — ${t.url}`]) },
      { name: 'reason', label: 'Reason', value: 'conversation too long' },
    ], (v) => act(call('replaceConversation', { agentId: a.id, tabId: Number(v.tab), reason: v.reason }), 'Conversation replaced; the handover is prepared for your send.'));
  }

  // ---------- tasks ----------
  function roots(s) {
    return Object.values(s?.tasks || {}).filter((t) => t.projectId === selProject && t.id === t.rootId && (t.kind === 'work' || t.kind === 'group') && !t.parentTaskId).sort((a, b) => a.seq - b.seq);
  }

  function actionButtons(s, root, next) {
    const out = [];
    const u = next.unitId ? s.tasks[next.unitId] : null;
    if (u?.status === 'awaiting-operator') {
      out.push(el('button', { class: 'primary', 'data-testid': 'act-load', onclick: () => loadInstruction(u.id) }, 'Load instruction into controller'));
      out.push(el('button', { class: 'ghost', 'data-testid': 'act-manual', title: 'You sent this text yourself, outside DRVO', onclick: () => act(call('operatorSentManually', { unitId: u.id, agentId: u.agentId }), 'Recorded as sent manually.') }, 'I sent it manually'));
    } else if (u?.status === 'awaiting-response' && next.record) out.push(el('button', { class: 'primary', 'data-testid': 'act-record', onclick: () => recordResult(u) }, u.kind === 'review' ? 'Record review verdict' : u.kind === 'comm' ? 'Record answer' : u.kind === 'plan' ? 'Record plan' : u.kind === 'context' ? 'Confirm handover received' : 'Record result'));
    else if (u?.status === 'awaiting-approval') out.push(el('button', { class: 'primary', 'data-testid': 'act-approve', onclick: () => act(call('orchApprove', { taskId: u.id })) }, 'Approve'));
    else if (next.rereview) out.push(el('button', { 'data-testid': 'act-rereview', onclick: () => act(call('requestReview', { taskId: root.id })) }, 'Request review'));
    else if (next.criteria) out.push(el('button', { 'data-testid': 'act-verify', onclick: () => verifyDialog(root, next.criteria) }, 'Verify…'));
    else if (next.blockerId) out.push(el('button', { 'data-testid': 'act-unblock', onclick: () => dialog('Resolve blocker', [{ name: 'res', label: 'Resolution' }], (v) => act(call('resolveBlocker', { taskId: root.id, blockerId: next.blockerId, resolution: v.res }))) }, 'Resolve blocker'));
    const nr = Object.values(s.tasks).find((t) => t.rootId === root.id && t.status === 'needs-review');
    if (nr) out.push(el('button', { 'data-testid': 'act-resolve-done', onclick: () => act(call('orchResolve', { taskId: nr.id, decision: 'completed' })) }, 'It was sent (mark done)'), el('button', { class: 'ghost', onclick: () => act(call('orchResolve', { taskId: nr.id, decision: 'failed' })) }, 'It was not sent'));
    return out;
  }

  function taskCard(s, root, depth = 0) {
    const st = s.rootStatus[root.id];
    const pr = s.progress.tasks[root.id] || { verified: 0, items: 0, percent: 0, claimed: 0, underReview: 0, rework: 0 };
    const next = s.nextActions[root.id] || { text: '' };
    const isGroup = root.kind === 'group';
    const units = Object.values(s.tasks).filter((t) => t.rootId === root.id && t.kind !== 'group').sort((a, b) => a.seq - b.seq);
    const expanded = open.has(root.id);
    const card = el('div', { class: `task depth${depth}`, 'data-testid': 'task', 'data-task-id': root.id, 'data-status': st },
      el('div', { class: 'task-h' },
        el('button', { class: 'ghost caret', 'aria-expanded': String(expanded), 'data-testid': 'task-toggle', onclick: () => { expanded ? open.delete(root.id) : open.add(root.id); render(); } }, expanded ? '▾' : '▸'),
        el('strong', null, root.title),
        el('span', { class: `pill st-${st}`, 'data-testid': 'task-status' }, STATUS_LABEL[st] || st),
        el('span', { class: 'spacer' }),
        el('span', { class: 'small muted', 'data-testid': 'task-progress' }, `${pr.verified}/${pr.items} verified${pr.claimed + pr.underReview ? ` · ${pr.claimed + pr.underReview} awaiting verification` : ''}${pr.rework ? ` · ${pr.rework} rework` : ''}`)),
      el('div', { class: 'bar' }, el('span', { style: `width:${pr.percent}%` })),
      el('div', { class: 'small muted' }, `Executor: ${agentName(root.agentId)}${root.supervisorId ? ` · Supervisor: ${agentName(root.supervisorId)}` : ' · no supervisor (you verify)'}${root.dependsOn?.length ? ` · depends on: ${root.dependsOn.map((d) => s.tasks[d]?.title || d).join(', ')}` : ''}${root.writes?.length ? ` · changes: ${root.writes.join(', ')}` : ''}${root.needsContracts?.length ? ` · needs: ${root.needsContracts.join(', ')}` : ''}`),
      el('div', { class: 'next', 'data-testid': 'next-action' }, el('span', { class: 'muted' }, 'Next: '), next.text, ...actionButtons(s, root, next)));
    if (root.lastSupervisorDecision) card.append(el('div', { class: 'small', 'data-testid': 'last-supervisor-decision' }, el('strong', null, 'Supervisor: ' + root.lastSupervisorDecision.action), ' — ' + root.lastSupervisorDecision.notes));
    if (!expanded) return card;
    if (root.mission) card.append(el('details', { class: 'small', 'data-testid': 'mission-contract' },
      el('summary', null, 'Owner mission v' + root.mission.version),
      ...Object.entries(root.mission).filter(([key]) => key !== 'version').map(([key, value]) => el('div', { class: 'pre' }, key + ': ' + value)),
      ...(root.missionHistory || []).map((r) => el('details', null, el('summary', null, 'Previous v' + r.mission.version + ' — ' + r.reason), el('div', { class: 'pre' }, JSON.stringify(r.mission, null, 2)))),
      !isGroup && !root.parentTaskId ? el('button', { class: 'ghost', 'data-testid': 'revise-mission', onclick: () => reviseMissionDialog(root) }, 'Revise before work starts…') : null));
    if (root.requirements) card.append(el('details', { class: 'small' }, el('summary', null, 'Original requirements'), el('div', { class: 'pre' }, root.requirements)));
    if (!isGroup) {
      card.append(el('ul', { class: 'list small crit', 'data-testid': 'criteria' }, ...root.criteria.map((c) => {
        const last = c.evidence.filter((e) => !e.superseded && ['supervisor-review', 'operator', 'supervisor-rework'].includes(e.kind)).at(-1);
        return el('li', { 'data-testid': 'criterion', 'data-state': c.state, title: c.evidence.map((e) => `${new Date(e.at).toLocaleString()} ${e.kind} by ${agentName(e.by)}: ${e.note || ''}`).join('\n') },
          el('span', { class: `cs cs-${c.state}` }, CRIT_LABEL[c.state]), ' ', c.text,
          last ? el('span', { class: 'muted' }, ` — ${last.kind === 'operator' ? 'you' : agentName(last.by)}: ${String(last.note || '').slice(0, 80)}`) : null,
          el('span', { class: 'muted' }, ` (${c.evidence.length} evidence)`));
      })));
      card.append(el('div', { class: 'row small' },
        el('button', { class: 'ghost', 'data-testid': 'crit-verify', onclick: () => verifyDialog(root) }, 'Verify criteria…'),
        el('button', { class: 'ghost', 'data-testid': 'crit-reopen', onclick: () => reopenDialog(root) }, 'Return to rework…'),
        el('button', { class: 'ghost', onclick: () => refsDialog(root) }, 'Add files/commits/tests…')));
      const refs = Object.entries(root.refs || {}).filter(([, v]) => v.length).map(([k, v]) => `${k}: ${v.join(', ')}`).join(' · ');
      if (refs || root.tests?.length) card.append(el('div', { class: 'small muted', 'data-testid': 'refs' }, refs, root.tests?.length ? ` · tests: ${root.tests.map((t) => `${t.name}=${t.result}`).join(', ')}` : ''));
    } else {
      const kids = root.children.map((c) => s.tasks[c]).filter(Boolean);
      card.append(el('div', { class: 'subtasks', 'data-testid': 'subtasks' }, ...kids.map((k) => taskCard(s, k, depth + 1))));
    }
    const blockers = (root.blockers || []).filter((b) => !b.resolvedAt);
    card.append(el('div', { class: 'small' }, blockers.length ? el('div', { class: 'warn-text' }, 'Blockers: ', blockers.map((b) => b.text).join('; ')) : null,
      el('div', { class: 'row' },
        el('button', { class: 'ghost', 'data-testid': 'add-blocker', onclick: () => dialog('Add blocker', [{ name: 't', label: 'What blocks this task?' }], (v) => v.t && act(call('addBlocker', { taskId: root.id, text: v.t }))) }, 'Add blocker'),
        el('button', { class: 'ghost', 'data-testid': 'task-edit', onclick: () => editDialog(s, root) }, 'Edit'),
        el('button', { class: 'ghost danger', 'data-testid': 'task-cancel', onclick: (e) => { if (e.target.dataset.armed !== '1') { e.target.dataset.armed = '1'; e.target.textContent = 'Confirm cancel'; return; } act(call('cancelTask', { taskId: root.id }).then((r) => setStatus(`Cancelled ${r.cancelled.length} unsent step(s)${r.inflight.length ? `; ${r.inflight.length} already sent will finish and be recorded` : ''}.`, 'ok'))); } }, 'Cancel task'))));
    if (units.length) {
      card.append(el('details', { class: 'small' }, el('summary', null, `Execution history (${units.length} steps)`),
        el('table', { class: 'tbl' }, el('thead', null, el('tr', null, el('th', null, 'Step'), el('th', null, 'Agent'), el('th', null, 'Status'), el('th', null, 'Sends'))),
          el('tbody', null, ...units.map((u) => el('tr', { 'data-testid': 'orch-task', 'data-task-id': u.id, 'data-status': u.status },
            el('td', { title: u.prepared || u.command }, `${u.kind}${u.round ? ` r${u.round}` : ''}`), el('td', null, agentName(u.agentId)),
            el('td', { class: `st-${u.status}` }, u.status + (u.waitingOn?.length && u.status === 'queued' ? ` (waiting: ${u.waitingOn.join(', ')})` : '') + (u.blockedReason ? ` (${u.blockedReason})` : '')),
            el('td', null, String((root.commands || []).filter((c) => c.unitId === u.id && c.outcome === 'verified').length || u.attempts))))))));
    }
    return card;
  }

  function verifyDialog(root, preselect = []) {
    const opts = root.criteria.filter((c) => c.state !== 'verified').map((c) => [c.id, `${c.text} (${CRIT_LABEL[c.state]})`, preselect.includes(c.id)]);
    if (!opts.length) return setStatus('All criteria are already verified.', 'ok');
    dialog(`Verify criteria — ${root.title}`, [
      { name: 'ids', label: 'Criteria you checked', type: 'checks', options: opts },
      { name: 'note', label: 'Evidence (required): what you checked', type: 'textarea' },
      { name: 'ref', label: 'Reference (PR, commit, test run, reply time)' },
    ], (v) => act(call('verifyCriteria', { taskId: root.id, ids: v.ids, note: v.note, ref: v.ref || null }), 'Criteria verified with evidence.'));
  }

  function reopenDialog(root) {
    const opts = root.criteria.filter((c) => c.state !== 'open').map((c) => [c.id, `${c.text} (${CRIT_LABEL[c.state]})`]);
    if (!opts.length) return setStatus('Nothing to return to rework.', 'warn');
    dialog(`Return criteria to rework — ${root.title}`, [
      { name: 'ids', label: 'Criteria', type: 'checks', options: opts },
      { name: 'note', label: 'Rework notes', type: 'textarea' },
    ], (v) => act(call('reopenCriteria', { taskId: root.id, ids: v.ids, note: v.note || 'reopened by operator' }), 'Returned to rework; a rework round is queued.'));
  }

  function refsDialog(root) {
    dialog(`Files, commits and tests — ${root.title}`, [
      { name: 'repos', label: 'Repositories (comma separated)' }, { name: 'branches', label: 'Branches' }, { name: 'commits', label: 'Commits' },
      { name: 'prs', label: 'Pull requests' }, { name: 'files', label: 'Files' },
      { name: 'tests', label: 'Test results, one per line: name: PASS|FAIL', type: 'textarea' },
    ], (v) => act(call('addRefs', { taskId: root.id, refs: { repos: csv(v.repos), branches: csv(v.branches), commits: csv(v.commits), prs: csv(v.prs), files: csv(v.files) }, tests: parseTests(v.tests) })));
  }

  const parseTests = (txt) => lines(txt).map((l) => { const m = l.match(/^(.+?):\s*(PASS|FAIL)/i); return m ? { name: m[1].trim(), result: m[2].toUpperCase() } : null; }).filter(Boolean);

  function reviseMissionDialog(root) {
    const fields = [['objective', 'Objective'], ['scope', 'In scope'], ['outOfScope', 'Out of scope'], ['instructions', 'Owner instructions'], ['authority', 'Supervisor authority']];
    dialog('Revise mission v' + root.mission.version, [
      { type: 'note', label: 'Only before any instruction is prepared or sent. After work starts, create a new task for scope changes. Prior versions are retained.' },
      ...fields.map(([name, label]) => ({ name, label, type: 'textarea', value: root.mission[name] })),
      { name: 'reason', label: 'Reason for change (required)' },
    ], (v) => act(call('reviseMission', { taskId: root.id, mission: Object.fromEntries(fields.map(([name]) => [name, v[name]])), expectedVersion: root.mission.version, reason: v.reason }), 'Mission revised.'));
  }

  function editDialog(s, root) {
    const team = Object.values(s.agents).filter((a) => a.projectId === root.projectId && a.session !== 'retired');
    dialog(`Edit — ${root.title}`, [
      { name: 'title', label: 'Title', value: root.title },
      { name: 'requirements', label: 'Original requirements', type: 'textarea', value: root.requirements || '' },
      ...(root.kind === 'work' ? [{ name: 'add', label: 'Add acceptance criteria (one per line)', type: 'textarea' }] : []),
      { name: 'exec', label: 'Executor', type: 'select', options: team.map((a) => [a.id, a.name]), value: root.agentId },
      { name: 'sup', label: 'Supervisor', type: 'select', options: [['', '— none (you verify) —'], ...team.map((a) => [a.id, a.name])], value: root.supervisorId || '' },
    ], (v) => {
      const patch = { title: v.title, requirements: v.requirements };
      if (v.add) patch.addCriteria = lines(v.add);
      if (v.exec !== root.agentId) patch.executorId = v.exec;
      if ((v.sup || null) !== (root.supervisorId || null)) patch.supervisorId = v.sup || null;
      act(call('updateTask', { taskId: root.id, patch }), 'Task updated.');
    });
  }

  /** Operator records what a live agent answered (DRVO never reads ChatGPT replies). */
  function recordResult(u) {
    const s = snap();
    const root = s.tasks[u.rootId];
    if (root.mission && (['work','review'].includes(u.kind)||usesPlanPacket(u,root))) {
      return importSupervisionPacket(u.id);
    }
    if (u.kind === 'review') {
      const crit = root.criteria.filter((c) => (u.reviewCriteria || []).includes(c.id));
      return dialog(`Review verdict from ${agentName(u.agentId)} — ${root.title}`, [
        { name: 'verdict', label: 'Verdict', type: 'select', options: [['approved', 'Approved'], ['rework', 'Rework requested']] },
        { name: 'rework', label: 'Criteria that need rework (only for Rework; none = all reviewed)', type: 'checks', options: crit.map((c) => [c.id, c.text]) },
        { name: 'notes', label: 'Supervisor notes', type: 'textarea' },
        { name: 'evidence', label: 'Evidence (required): e.g. reply time / quote reference', value: `Supervisor reply ${new Date().toLocaleTimeString()}` },
      ], (v) => act(call('operatorResult', { unitId: u.id, result: { verdict: v.verdict, reworkCriteria: v.verdict === 'rework' && v.rework.length ? v.rework : null, notes: v.notes, evidence: v.evidence } }), 'Review recorded.'));
    }
    if (u.kind === 'comm') return dialog(`Answer from ${agentName(u.agentId)}`, [{ name: 'answer', label: 'Answer (summarize what the agent replied)', type: 'textarea' }], (v) => act(call('operatorResult', { unitId: u.id, result: { answer: v.answer } }), 'Answer shared with the requesting agent.'));
    if (u.kind === 'plan') return dialog(`Plan from ${agentName(u.agentId)}`, [{ name: 'sub', label: 'Subtasks, one per line: key: Title | criterion; criterion | after: key | writes: db:x | needs: contract', type: 'textarea', rows: 6 }], (v) => act(call('operatorResult', { unitId: u.id, result: { subtasks: parseSubtasks(v.sub) } }), 'Plan recorded; subtasks created.'));
    if (u.kind === 'context') return act(call('operatorResult', { unitId: u.id, result: {} }), 'Handover confirmed.');
    const crit = u.checklist.map((i) => root.criteria.find((c) => c.text === i.text)).filter(Boolean);
    dialog(`Result from ${agentName(u.agentId)} — ${root.title}`, [
      { type: 'note', label: 'Record what the agent reported. Claimed criteria are NOT progress until a supervisor review or your verification.' },
      { name: 'claimed', label: 'Criteria the agent reports complete', type: 'checks', options: crit.map((c) => [c.id, c.text]) },
      { name: 'summary', label: 'Summary / evidence offered by the agent', type: 'textarea' },
      { name: 'commits', label: 'Commits (comma separated)' }, { name: 'prs', label: 'Pull requests' }, { name: 'branches', label: 'Branches' }, { name: 'files', label: 'Files' },
      { name: 'tests', label: 'Test results, one per line: name: PASS|FAIL', type: 'textarea' },
      { name: 'decisions', label: 'Technical decisions to share with the project (one per line)', type: 'textarea' },
    ], (v) => act(call('operatorResult', { unitId: u.id, result: { claimed: v.claimed, summary: v.summary, refs: { commits: csv(v.commits), prs: csv(v.prs), branches: csv(v.branches), files: csv(v.files) }, tests: parseTests(v.tests), decisions: lines(v.decisions) } }), 'Result recorded.'));
  }

  function parseSubtasks(txt) {
    return lines(txt).map((l) => {
      const m = l.match(/^([\w-]+):\s*(.+)$/);
      if (!m) return null;
      const [title, crit = '', ...opts] = m[2].split('|').map((x) => x.trim());
      const st = { key: m[1], title, criteria: crit.split(';').map((x) => x.trim()).filter(Boolean), after: [], writes: [], needsContracts: [] };
      for (const o of opts) { const k = o.match(/^(after|writes|needs):\s*(.*)$/); if (k) st[k[1] === 'needs' ? 'needsContracts' : k[1]] = csv(k[2]); }
      return st;
    }).filter(Boolean);
  }

  function renderTasks(s) {
    const list = roots(s);
    renderBoard(s,list);
    if(boardMode) $('orch-projects').replaceChildren();
    else $('orch-projects').replaceChildren(...(list.length ? list.map((r) => taskCard(s, r)) : [el('p', { class: 'muted' }, selProject ? 'No tasks yet.' : 'Select or create a project.')]));
    // task form selects
    const team = Object.values(s?.agents || {}).filter((a) => a.projectId === selProject && a.session !== 'retired');
    const fill = (sel, opts) => {
      if(JSON.stringify([...sel.options].map(o=>[o.value,o.textContent]))===JSON.stringify(opts))return;
      const keep = [...sel.selectedOptions].map(o=>o.value);
      sel.replaceChildren(...opts.map(([v,l])=>el('option',{value:v},l)));
      if(sel.multiple){for(const o of sel.options)o.selected=keep.includes(o.value);}
      else if(opts.some(([v])=>keep.includes(v)))sel.value=keep[0];
      else sel.selectedIndex=0;
    };
    const workers=team.filter(a=>a.role==='executor');
    fill($('tf-exec'), [['','Choose worker'],...workers.map(a=>[a.id,a.name])]);
    fill($('tf-sup'), [['@default','Use worker’s default supervisor'],['','No supervisor (you verify)'],...team.filter(a=>a.role==='supervisor').map(a=>[a.id,a.name])]);
    fill($('tf-deps'), Object.values(s?.tasks || {}).filter((t) => t.projectId === selProject && t.id === t.rootId && (t.kind === 'work' || t.kind === 'group')).map((t) => [t.id, t.title]));
    $('tf-create').disabled = taskPending || !selProject || !workers.length || !!(taskDraftProject&&taskDraftProject!==selProject);
    $('tf-discard').disabled=taskPending||!taskDraftProject;
    $('task-form-project').textContent=taskDraftProject?'Draft: '+(s.projects[taskDraftProject]?.name||'Unavailable project'):'Project: '+(s.projects[selProject]?.name||'Choose a project');
  }

  // ---------- communication ----------
  function renderComms(s) {
    const p = s?.projects[selProject];
    $('decisions').replaceChildren(...((p?.decisions || []).slice().reverse().map((d) => el('li', { 'data-testid': 'decision' }, el('span', { class: 'muted' }, `${new Date(d.at).toLocaleString()} · ${agentName(d.by)}: `), d.text))));
    if (!p?.decisions?.length) $('decisions').append(el('li', { class: 'muted' }, 'None'));
    const contracts = Object.values(p?.contracts || {});
    $('contracts').replaceChildren(...(contracts.length ? contracts.map((c) => el('li', { 'data-testid': 'contract', 'data-state': c.state },
      el('strong', null, `${c.name} v${c.version}`), ` · ${c.state} · by ${agentName(c.by)}`, el('div', { class: 'pre' }, c.body),
      c.state === 'proposed' ? el('button', { class: 'ghost', 'data-testid': 'contract-agree', onclick: () => act(call('agreeContract', { projectId: selProject, name: c.name })) }, 'Agree') : null)) : [el('li', { class: 'muted' }, 'None')]));
    const msgs = (s?.comms || []).filter((m) => m.projectId === selProject && !['decision', 'contract'].includes(m.kind)).slice(-60).reverse();
    $('comms').replaceChildren(...(msgs.length ? msgs.map((m) => el('li', { 'data-testid': 'comm', 'data-kind': m.kind, 'data-state': m.state },
      el('span', { class: 'muted' }, `${new Date(m.at).toLocaleTimeString()} · ${m.kind} · ${agentName(m.from)}${m.to ? ` → ${agentName(m.to)}` : ''}${m.kind === 'request' ? ` · ${m.state}` : ''}: `), m.body)) : [el('li', { class: 'muted' }, 'No messages')]));
    const to = $('pf-to');
    const keep = to.value;
    const team = Object.values(s?.agents || {}).filter((a) => a.projectId === selProject && a.session !== 'retired');
    to.replaceChildren(...team.map((a) => el('option', { value: a.id }, a.name)));
    if (team.some((a) => a.id === keep)) to.value = keep;
    const kind = $('pf-kind').value;
    to.hidden = kind !== 'request';
    $('pf-name').hidden = kind !== 'contract';
    $('pf-post').disabled = postPending || !selProject || !!(postDraftProject && postDraftProject!==selProject);
    $('pf-discard').disabled=postPending||!postDraftProject;
    $('post-form-project').textContent=(postDraftProject?'Draft: ':'Project: ')+(s.projects[postDraftProject||selProject]?.name||'Unavailable project');
  }

  // ---------- conflicts & delivery ----------
  function renderDelivery(s) {
    const cs = Object.values(s?.conflicts || {}).filter((c) => c.projectId === selProject);
    $('conflicts').replaceChildren(...(cs.length ? cs.map((c) => el('li', { 'data-testid': 'conflict', 'data-state': c.state },
      el('strong', null, c.resource), ` · ${c.type} · ${c.state}${c.resolution ? ` (${c.resolution})` : ''}: ${c.note}`,
      c.state === 'open' ? el('span', null,
        c.type === 'resource' ? el('button', { class: 'ghost', 'data-testid': 'conflict-serialize', onclick: () => act(call('resolveConflict', { conflictId: c.id, resolution: 'serialize', note: 'run one after the other' })) }, 'Run one after the other') : null,
        el('button', { class: 'ghost', 'data-testid': 'conflict-accept', onclick: () => act(call('resolveConflict', { conflictId: c.id, resolution: 'accepted', note: 'operator accepted; shared-resource lock still applies' })) }, 'Accept')) : null)) : [el('li', { class: 'muted' }, 'No conflicts detected.')]));
    const d = s?.delivery?.[selProject];
    $('delivery').replaceChildren(d ? el('div', { 'data-testid': 'delivery-state', 'data-ready': String(d.ready) },
      el('div', null, d.ready ? '✓ Ready for delivery: every task accepted, no open conflicts or requests.' : `Not ready: ${d.outstanding.length} task(s) outstanding, ${d.openConflicts} open conflict(s), ${d.openRequests} open request(s).`),
      el('ul', { class: 'list small' }, ...d.outstanding.map((o) => el('li', null, `${o.title} — ${o.next}`)))) : '');
  }

  // ---------- queues ----------
  function renderQueues(s) {
    const T = s?.tasks || {};
    // Agent warnings are listed separately from task warnings: they are operator-level problems
    // (review flags, lost connections, stopped Auto runs), never orchestration task states.
    const agentWarnings = [];
    for (const a of state.agents || []) {
      if (a.review) agentWarnings.push(`${a.name}: needs review — ${a.review.reason}`);
      else if (a.connection !== 'connected') agentWarnings.push(`${a.name}: not connected (${AGENT_CONN_LABEL[a.connection] || a.connection}) — use Show conversation to reopen the saved tab`);
      const run = state.ac?.runs?.[a.id];
      if (run && !['running', 'paused'].includes(run.status) && run.stopReason && !['operator', 'disabled', 'cycle-limit'].includes(run.stopReason)) {
        agentWarnings.push(`${a.name}: Auto ${run.mode === 'continue' ? 'Continue' : 'Prepare'} stopped — ${STOP_TEXT[run.stopReason] || run.stopReason}`);
      }
    }
    $('q-agents').replaceChildren(...(agentWarnings.length ? agentWarnings.map((w) => el('li', { 'data-testid': 'q-agent-warning' }, w)) : [el('li', { class: 'muted' }, 'None')]));
    const title = (u) => { const r = T[u.rootId]; const g = r?.parentTaskId ? T[r.parentTaskId] : null; return `${g ? `${g.title} › ` : ''}${r?.title || u.title}`; };
    const pname = (u) => s.projects[u.projectId]?.name || '';
    const ops = (s?.awaitingOperator || []).map((x) => T[x.taskId]).filter(Boolean);
    $('q-operator').replaceChildren(...(ops.length ? ops.map((u) => el('li', { 'data-testid': 'q-op', 'data-task-id': u.id },
      `${pname(u)} · ${agentName(u.agentId)} · ${u.kind}: ${title(u)} `,
      u.status === 'awaiting-operator' ? el('button', { class: 'ghost', 'data-testid': 'q-load', onclick: () => loadInstruction(u.id) }, 'Load') : el('button', { class: 'ghost', 'data-testid': 'q-record', onclick: () => recordResult(u) }, 'Record'))) : [el('li', { class: 'muted' }, 'None')]));
    const appr = (s?.pendingApprovals || []).map((p) => T[p.taskId]).filter(Boolean);
    $('orch-approvals').replaceChildren(...(appr.length ? appr.map((t) => el('li', { 'data-testid': 'orch-approval', 'data-task-id': t.id },
      `${pname(t)} · ${title(t)} — ${t.status === 'needs-review' ? 'unknown outcome' : 'approval required before it starts'} `,
      t.status === 'awaiting-approval'
        ? el('button', { class: 'ghost', 'data-testid': 'orch-approve', onclick: () => act(call('orchApprove', { taskId: t.id })) }, 'Approve')
        : el('span', null,
          el('button', { class: 'ghost', 'data-testid': 'orch-resolve-done', onclick: () => act(call('orchResolve', { taskId: t.id, decision: 'completed' })) }, 'Mark done'),
          el('button', { class: 'ghost', onclick: () => act(call('orchResolve', { taskId: t.id, decision: 'failed' })) }, 'Mark failed')))) : [el('li', { class: 'muted' }, 'None')]));
    const revs = (s?.pendingReviews || []).map((r) => T[r.taskId]).filter(Boolean);
    $('q-reviews').replaceChildren(...(revs.length ? revs.map((u) => el('li', { 'data-testid': 'q-review', 'data-task-id': u.id }, `${pname(u)} · ${agentName(u.agentId)}: ${title(u)} (${u.status})`)) : [el('li', { class: 'muted' }, 'None')]));
    const blocked = (s?.blocked || []).map((b) => T[b.taskId]).filter(Boolean);
    $('orch-blocked').replaceChildren(...(blocked.length ? blocked.map((t) => el('li', { 'data-testid': 'orch-blocked-task', 'data-task-id': t.id }, `${pname(t)} · ${title(t)} — ${t.blockedReason}`)) : [el('li', { class: 'muted' }, 'None')]));
    const ov = s?.progress?.overall;
    $('orch-overall').textContent = ov ? `All projects: ${ov.verified}/${ov.items} acceptance criteria verified (${ov.percent}%). Progress counts only criteria verified by a supervisor review or by you, with evidence — never messages, turns, time or executor claims.` : '';
  }

  // ---------- checkpoints ----------
  function renderCheckpoints(s) {
    const agents = Object.values(s?.agents || {}).filter((a) => a.projectId === selProject);
    $('orch-contexts').replaceChildren(...(agents.length ? agents.map((a) => {
      const c = s.contexts[a.id] || {};
      const last = c.checkpoints?.at(-1);
      return el('tr', { 'data-testid': 'orch-context', 'data-agent-id': a.id },
        el('td', null, a.name),
        el('td', null, last ? `${new Date(last.at).toLocaleTimeString()} · ${last.reason} · ${last.tasks} task(s)` : '—', ' ', el('button', { class: 'ghost', 'data-testid': 'ctx-handover', onclick: () => showHandover(a.id) }, 'View handover')),
        el('td', null, `${(a.conversations?.length || 0) + 1}${a.conversations?.length ? ` (previous: ${a.conversations.length})` : ''}`));
    }) : [el('tr', null, el('td', { class: 'muted' }, 'No agents in this project'))]));
  }

  // ---------- capability matrix ----------
  function renderCaps() {
    const ids = Object.keys(ADAPTERS);
    $('caps').replaceChildren(el('table', { class: 'tbl caps' },
      el('thead', null, el('tr', null, el('th', null, 'Capability'), ...ids.map((id) => el('th', { title: ADAPTERS[id].label }, `${ADAPTERS[id].category}${ADAPTERS[id].category === 'Local Mock Adapter' ? ` (${id === 'mock-page' ? 'pages' : 'virtual'})` : ''}`)))),
      el('tbody', null, ...CAPABILITIES.map((c) => el('tr', null, el('td', null, c.label),
        ...ids.map((id) => { const cell = capabilityCell(id, c.id); return el('td', { class: `cap-${cell.cls}`, title: cell.note || '', 'data-testid': 'cap-cell', 'data-adapter': id, 'data-cap': c.id, 'data-available': String(cell.available) }, cell.text); })))),
    ), el('div', { class: 'muted small' }, 'ChatGPT conversations are never driven automatically: DRVO prepares and records; you confirm every send and enter results. Official API adapter: optional interface only — not configured, no credentials, no paid execution.'));
  }

  // ---------- history ----------
  async function loadHistory(reset = true) {
    if (!reset && hist.loading) return;
    if (reset) {
      hist.cursor=null;
      hist.items=[];
      // Remove old results synchronously; a late response must never enter a newer query.
      $('hist').replaceChildren(el('li',{class:'muted'},'Loading history…'));
      $('hist-more').hidden=true;
    }
    const generation=++hist.generation;
    hist.loading=true;
    $('hist-more').disabled=true;
    const filter = { text: $('hist-text').value || null, cls: $('hist-cls').value || null, limit: 40, before: hist.cursor };
    if ($('hist-scope').value === 'project' && selProject) filter.projectId = selProject;
    try {
      const r = await call('historyQuery', filter);
      if(generation!==hist.generation) return;
      hist.items.push(...r.items);
      hist.cursor = r.nextCursor;
      $('hist').replaceChildren(...hist.items.map((e) => el('li', { class: e.level, 'data-testid': 'hist-item', 'data-cls': e.cls },
        el('span', { class: 't' }, new Date(e.t).toLocaleString(), ' '), e.cls === 'audit' ? el('span', { class: 'mock-badge' }, 'AUDIT') : null, ' ',
        `${e.type}${e.scope.agentId ? ` [${agentName(e.scope.agentId)}]` : ''}${e.scope.taskId ? ` {${e.scope.taskId}}` : ''}: ${e.msg}${e.count > 1 ? ` (×${e.count})` : ''}`)));
      if (!hist.items.length) $('hist').append(el('li', { class: 'muted' }, 'No matching records.'));
      $('hist-more').hidden = !hist.cursor;
      const st = await call('historyStats');
      if(generation!==hist.generation) return;
      $('hist-stats').textContent = `${st.audit} audit · ${st.diag} diagnostic · ${(st.bytes / 1024).toFixed(1)} KB`;
    } catch (e) {
      if(generation===hist.generation) {
        if(reset) $('hist').replaceChildren(el('li',{class:'muted'},'History search failed.'));
        showErr(e);
      }
    } finally {
      if(generation===hist.generation) {
        hist.loading=false;
        $('hist-more').disabled=false;
      }
    }
  }

  async function exportAudit() {
    try {
      const doc = await call('historyExport', { projectId: $('hist-scope').value === 'project' ? selProject : null });
      const a = el('a', { href: URL.createObjectURL(new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' })), download: `drvo-audit-${new Date().toISOString().slice(0, 10)}.json` });
      document.body.append(a); a.click(); a.remove();
      setStatus(`Exported ${doc.count} audit records.`, 'ok');
    } catch (e) { showErr(e); }
  }

  async function loadRetention() {
    try {
      const st = await call('historyStats');
      $('ret-diag').value = st.retention.diagMaxEntries;
      $('ret-age').value = st.retention.diagMaxAgeDays;
      $('ret-audit').value = st.retention.auditRetentionDays;
      const ss = await call('storageStats');
      const top = Object.entries(ss.perKey).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, v]) => `${k} ${(v / 1024).toFixed(1)} KB`).join(' · ');
      $('storage-stats').textContent = `Local storage: ${(ss.total / 1024).toFixed(1)} KB of ${(ss.quota / 1048576).toFixed(0)} MB. Largest: ${top}`;
    } catch (e) { showErr(e); }
  }

  // ---------- render ----------
  function renderMonitor(s) {
    const box = $('conversation-monitor');
    if (!box) return;
    const registrations = new Map(state.agents.map((a) => [a.id, a]));
    const roster = new Map(registrations);
    for (const a of Object.values(s.agents)) if (a.session !== 'retired') roster.set(a.id, a);
    const next = new Map();
    for (const t of Object.values(s.tasks)) {
      if (!next.has(t.agentId) && ['queued', 'awaiting-approval', 'awaiting-operator'].includes(t.status)) next.set(t.agentId, t);
    }
    const shortTime = (at) => new Date(at).toLocaleTimeString();
    box.replaceChildren(...[...roster.values()].map((a) => {
      const reg = registrations.get(a.id);
      const observed = s.conversationMonitor?.[a.id];
      const unit = next.get(a.id);
      const managed = !!s.agents[a.id] && s.agents[a.id].session !== 'retired';
      const mock = a.adapterId?.startsWith('mock') || reg?.targetId === 'mock';
      const connection = reg?.connection || (mock ? 'simulation' : 'unknown');
      const status = reg?.review || a.pausedReason === 'needs-review' ? 'NEEDS_REVIEW' :
        a.pausedReason === 'operator-stop' ? 'STOPPED' :
        ['tab-closed', 'url-changed', 'tab-discarded'].includes(connection) ? 'DISCONNECTED' :
        connection === 'tab-loading' ? 'LOADING' : a.session === 'paused' ? 'BLOCKED' :
        observed?.state || 'UNKNOWN';
      const reason = reg?.review?.reason || a.pausedReason || observed?.reason ||
        (mock ? 'No observed browser cycle' : 'Response state requires operator confirmation');
      const age = observed?.state === status ? ` · ${Math.floor(Math.max(0, Date.now() - observed.since) / 1000)}s at last update` : '';
      const approval = unit?.status === 'awaiting-approval' ? 'Task approval pending' :
        unit?.status === 'awaiting-operator' ? 'Per-send approval pending' : null;
      return el('li', { class: 'agent', 'data-testid': 'conversation-monitor-agent', 'data-agent-id': a.id },
        el('strong', null, a.name),
        el('div', { class: 'meta' }, `${s.projects[a.projectId]?.name || reg?.project || 'Unassigned'} · ${connection}${mock ? ' · MOCK' : ''}`),
        el('div', null, status, age),
        observed ? el('div', { class: 'meta' }, `Cycle ${observed.cycleId} · ${observed.completed} verified this session`) : null,
        observed?.transition ? el('div', { class: 'meta' }, `Last observed transition ${observed.transition.from} → ${observed.transition.state} at ${shortTime(observed.transition.at)}`) : null,
        el('div', { class: 'meta' }, reason),
        unit?.prepared ? el('details', null, el('summary', null, 'Next prepared instruction'), el('pre', null, unit.prepared)) : null,
        approval ? el('div', null, approval) : null,
        managed ? el('button', { class: 'ghost', onclick: () => act(call(a.session === 'paused' ? 'orchResume' : 'orchPause', { agentId: a.id })) }, a.session === 'paused' ? 'Resume' : 'Pause') : null,
        managed || reg ? el('button', { class: 'ghost', onclick: () => act(call('orchStopAgent', { agentId: a.id })) }, 'Stop') : null);
    }));
  }

  function render() {
    const s = snap();
    renderHeader(s);
    if (!s) return;
    renderProjects(s);
    renderCockpit(s);
    const p = s.projects[selProject];
    $('project-title').textContent = p ? p.name : '';
    $('focused-project-title').textContent=p?.name||'';
    $('onboarding-add-chat').disabled=!p||p.mock;
    $('new-workflow').disabled=!p||p.mock;
    renderWorkflowOverview(s);
    renderProjectControl(s,p);
    const pr = p ? s.progress.projects[p.id] : null;
    $('project-summary').textContent = p ? `${pr ? `${pr.percent}% verified (${pr.verified}/${pr.items} acceptance criteria)` : 'No tasks'} · ${Object.values(s.agents).filter((a) => a.projectId === p.id && a.session !== 'retired').length} agent(s)${p.paused ? ' · PAUSED' : ''}` : '';
    renderTeam(s);
    renderTeamMap(s);
    if (view === 'tasks') renderTasks(s);
    if (view === 'comms') renderComms(s);
    if (view === 'delivery') renderDelivery(s);
    renderQueues(s);
    renderCheckpoints(s);
    renderMonitor(s);
  }

  // ---------- wiring ----------
  for (const b of document.querySelectorAll('.tab')) b.addEventListener('click', () => {
    view = b.dataset.view;
    for (const x of document.querySelectorAll('.tab')) x.classList.toggle('sel', x === b);
    for (const v of ['tasks', 'comms', 'delivery', 'history']) $(`view-${v}`).hidden = v !== view;
    if (view === 'history') loadHistory(); else render();
  });
  $('cockpit-new').addEventListener('click',newProject);
  $('cockpit-board-toggle').addEventListener('click',()=>{boardMode=!boardMode;render();});
  $('cockpit-team-add').addEventListener('click',()=>{$('assign-box').open=true;$('assign-agent').focus();});
  $('orch-start').addEventListener('click', () => act(call('orchStart')));
  $('orch-pause').addEventListener('click', () => act(call('orchPause', {})));
  $('orch-resume').addEventListener('click', () => act(call('orchResume', {})));
  $('orch-stop').addEventListener('click', () => act(call('orchStop')));
  $('orch-load-demo').addEventListener('click', () => act(call('orchLoadDemo').then(() => { selectProject('demo-cut-salon'); }), 'MOCK demo projects loaded.'));
  $('orch-delete-demo').addEventListener('click', () => act(call('orchDeleteDemo'), 'MOCK demo projects deleted.'));
  $('project-form').addEventListener('submit', (e) => {
    e.preventDefault();
    act(call('createProject', { name: $('project-name').value }).then((r) => { selectProject(r.id); $('project-name').value = ''; }), 'Project created.');
  });
  $('assign-submit').addEventListener('click', () => act(call('assignAgent', { agentId: $('assign-agent').value, projectId: selProject, role: $('assign-role').value }), 'Agent assigned.'));
  function markTaskDraft(){
    if(!taskDraftProject&&selProject)taskDraftProject=selProject;
    $('tf-discard').disabled=taskPending||!taskDraftProject;
    $('task-form-project').textContent='Draft: '+(snap()?.projects[taskDraftProject]?.name||'Unavailable project');
  }
  $('task-form').addEventListener('input',markTaskDraft);
  $('task-form').addEventListener('change',markTaskDraft);
  $('tf-discard').addEventListener('click',()=>{
    if(taskPending)return;
    $('task-form').reset();taskDraftProject=null;
    $('task-form-feedback').textContent='Draft discarded.';
    $('cockpit-feedback').textContent='';
    render();
  });
  $('task-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if(taskPending||!selProject||(taskDraftProject&&taskDraftProject!==selProject))return;
    const spec = {
      projectId: selProject, title: $('tf-title').value, requirements: $('tf-req').value, executorId: $('tf-exec').value, supervisorId: $('tf-sup').value === '@default' ? undefined : ($('tf-sup').value || null),
      mission: { objective: $('tf-objective').value, scope: $('tf-scope').value, outOfScope: $('tf-out-scope').value, instructions: $('tf-instructions').value, authority: $('tf-authority').value },
      criteria: lines($('tf-crit').value), subtasks: parseSubtasks($('tf-sub').value), plan: $('tf-plan').checked,
      dependsOn: [...$('tf-deps').selectedOptions].map((o) => o.value), writes: csv($('tf-writes').value), needsContracts: csv($('tf-needs').value), requiresApproval: $('tf-approval').checked,
    };
    taskPending=true;
    $('task-form').inert=true;
    taskDraftProject=selProject;
    $('tf-create').disabled=true;
    $('tf-discard').disabled=true;
    $('task-form-feedback').textContent='Creating task…';
    try{
      await call('createTask',spec);
      $('task-form').reset();taskDraftProject=null;
      $('task-form-feedback').textContent='Task created. No message sent.';
      $('cockpit-feedback').textContent='';
      setStatus('Task created.','ok');
    }catch(e){$('task-form-feedback').textContent=e.message;showErr(e);}
    finally{taskPending=false;$('task-form').inert=false;render();}
  });
  function markPostDraft(){
    if(!postDraftProject&&selProject)postDraftProject=selProject;
    $('pf-discard').disabled=postPending||!postDraftProject;
    $('post-form-project').textContent='Draft: '+(snap()?.projects[postDraftProject]?.name||'Unavailable project');
  }
  $('post-form').addEventListener('input',markPostDraft);
  $('post-form').addEventListener('change',markPostDraft);
  $('pf-kind').addEventListener('change', () => renderComms(snap()));
  $('pf-discard').addEventListener('click',()=>{
    if(postPending)return;
    $('post-form').reset();postDraftProject=null;
    $('post-form-feedback').textContent='Draft discarded.';
    $('cockpit-feedback').textContent='';
    render();
  });
  $('post-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if(postPending||!selProject||(postDraftProject&&postDraftProject!==selProject))return;
    const kind = $('pf-kind').value;
    const body = $('pf-body').value;
    const m = { projectId: selProject, kind, body };
    if (kind === 'request') m.to = $('pf-to').value;
    if (kind === 'contract') {
      const name = $('pf-name').value.trim();
      if (!name) { $('post-form-feedback').textContent='Contract name required.'; return; }
      const cur = snap()?.projects[selProject]?.contracts[name];
      m.contract = { name, version: (cur?.version || 0) + 1, body };
      m.subject = `${name} v${m.contract.version}`;
    }
    postPending=true;postDraftProject=selProject;
    $('post-form').inert=true;
    $('pf-post').disabled=true;$('pf-discard').disabled=true;
    $('post-form-feedback').textContent='Saving…';
    try{
      await call('post',m);
      $('post-form').reset();postDraftProject=null;
      const note=kind==='request'?'Request queued. No live message sent.':'Posted.';
      $('post-form-feedback').textContent=note;$('cockpit-feedback').textContent='';setStatus(note,'ok');
    }catch(e){$('post-form-feedback').textContent=e.message;showErr(e);}
    finally{postPending=false;$('post-form').inert=false;render();}
  });
  $('hist-form').addEventListener('submit', (e) => { e.preventDefault(); loadHistory(); });
  $('hist-more').addEventListener('click', () => loadHistory(false));
  $('hist-export').addEventListener('click', exportAudit);
  $('retention-box').addEventListener('toggle', () => { if ($('retention-box').open) loadRetention(); });
  $('ret-save').addEventListener('click', () => act(call('setRetention', { patch: { diagMaxEntries: $('ret-diag').value, diagMaxAgeDays: $('ret-age').value, auditRetentionDays: $('ret-audit').value } }).then(loadRetention), 'Retention saved.'));
  $('ret-clean').addEventListener('click', () => act(call('historyCleanup').then((r) => { setStatus(`Removed ${r.diag} expired diagnostic and ${r.audit} exported, expired audit records.`, 'ok'); loadRetention(); })));

  function renderFromState(){
    // Activity log writes and unrelated settings must not rebuild interactive project cards.
    const next=[state.orch,state.agents,state.ac?.runs,state.settings.liveEnabled,state.settings.liveAutoConfirm,state.autopilot?.config,state.autopilot?.runtime];
    if(renderedInputs&&next.every((v,i)=>v===renderedInputs[i]))return;
    render();renderedInputs=next;
  }
  renderCaps();
  renderFromState();
  return { render: renderFromState, openSetupForAgent(agentId) {
    const group=discoverProjectTeams(state.agents,snap()).find(g=>g.chats.some(a=>a.id===agentId));
    if(group && openSetup(group.key,agentId))return true;
    return false;
  } };
}
