// DRVO creates local project state only. The operator creates real ChatGPT chats and
// submits their initial message in the signed-in browser, then explicitly binds a saved tab.
import { classifyUrl } from '../lib/policy.js';
import { validateProjectChatBinding, onboardingPrompt } from '../lib/project-onboarding.js';
export function initProjectOnboarding({call,el,state,onProjectReady,existingTeams=()=>[],onExistingTeam=()=>false}){
  const $=id=>document.getElementById(id),dlg=$('project-onboarding'),body=$('onboarding-body'),feedback=$('onboarding-feedback');
  let plan=null,busy=false,generation=0;
  const btn=(label,fn,attrs={})=>el('button',{type:'button',onclick:fn,...attrs},label);
  const note=t=>el('p',{class:'small muted'},t);
  const say=(t,error=false)=>{feedback.textContent=t;feedback.className=error?'status err':'status';};
  const snap=()=>state.orch||{projects:{},agents:{}};
  const team=()=>Object.values(snap().agents).filter(a=>a.projectId===plan?.id&&a.session!=='retired');
  function lock(v){busy=v;body.inert=v;$('onboarding-close').disabled=v;}
  async function refresh(){state.orch=await call('orchStatus');}
  async function browser(){
    try{
      const sv=team().find(a=>a.role==='supervisor');
      if(sv){await call('focusAgentTab',{agentId:sv.id});return;}
      const w=await chrome.windows.getLastFocused({windowTypes:['normal']});
      if(w?.id!=null){await chrome.tabs.create({windowId:w.id,url:'https://chatgpt.com/',active:true});await chrome.windows.update(w.id,{focused:true});}
      else await chrome.windows.create({url:'https://chatgpt.com/',type:'normal'});
    }catch(e){say('Open ChatGPT in your browser and return here. '+e.message,true);}
  }
  function start(){
    $('onboarding-step').textContent='STEP 1 OF 2 · PROJECT';
    $('onboarding-title').textContent='Start a project';
    const mode=el('select',{'data-testid':'onboarding-mode'},el('option',{value:'new'},'Start from scratch'),el('option',{value:'existing'},'Connect an existing ChatGPT project'));
    const name=el('input',{maxlength:80,required:true,placeholder:'e.g. Cashier Logic Development',dir:'auto','data-testid':'onboarding-name'});
    const goal=el('textarea',{maxlength:500,rows:3,placeholder:'What should the team achieve?',dir:'auto','data-testid':'onboarding-goal'});
    const workers=el('textarea',{maxlength:480,rows:2,placeholder:'Frontend Developer\nQA Engineer',dir:'auto','data-testid':'onboarding-workers'});
    const saved=existingTeams();
    const picker=el('select',{'data-testid':'onboarding-existing-team'},el('option',{value:''},'Choose a registered ChatGPT project'),...saved.map(g=>el('option',{value:g.key},g.name+' · '+g.count+' chats')));
    const connectSaved=btn('Choose team',()=>{if(busy||!picker.value)return;dlg.close();if(!onExistingTeam(picker.value)){dlg.showModal();say('This team is no longer available. Refresh and try again.',true);}},{class:'primary',disabled:true,'data-testid':'onboarding-existing-next'});
    const existing=el('div',{class:'onboarding-instructions',hidden:true},el('strong',null,'Already registered?'),note('Choose a known project to reuse its registered conversations. No messages are sent.'),picker,connectSaved);
    if(!saved.length)existing.append(note('No eligible registered teams. Create a local project and connect its open saved chats below.'));
    const manual=el('div',{class:'onboarding-form','data-testid':'onboarding-manual'},
      el('label',null,'Project name',name),el('label',null,'Project goal (optional)',goal),
      el('details',{class:'onboarding-optional'},el('summary',null,'Optional worker names'),el('label',null,'Planned workers (optional, one per line)',workers)),
      note('Create a local project first, then connect its saved chats. You can start with just a supervisor.'),
      el('button',{type:'submit',class:'primary','data-testid':'onboarding-create'},'Create project & continue'));
    function updateMode(){
      const reuse=mode.value==='existing'&&!!picker.value;
      existing.hidden=mode.value!=='existing';
      connectSaved.disabled=!picker.value;
      manual.hidden=reuse;
      name.disabled=reuse;goal.disabled=reuse;workers.disabled=reuse;
    }
    picker.addEventListener('change',updateMode);
    mode.addEventListener('change',updateMode);
    const form=el('form',{class:'onboarding-form'},el('label',null,'How do you want to start?',mode),existing,manual);
    updateMode();
    form.addEventListener('submit',async e=>{
      e.preventDefault();if(busy||(mode.value==='existing'&&picker.value))return;
      const n=name.value.trim(),roles=workers.value.split('\n').map(v=>v.trim()).filter(Boolean);
      if(!n||roles.length>8||roles.some(v=>v.length>60)){say('Enter a name and up to 8 worker names (60 characters each).',true);return;}
      lock(true);say('Creating local project…');
      try{
        const result=await call('createProject',{name:n});
        plan={id:result.id,name:n,goal:goal.value.trim(),workers:[...new Set(roles)],mode:mode.value};
        await refresh();connect();say('Local project created. No ChatGPT chat created or messaged.');
      }catch(e){say(e.message,true);if(plan?.id)connect();}
      finally{lock(false);}
    });
    body.replaceChildren(form);name.focus();
  }
  function connect(){
    if(!plan?.id)return;
    const members=team(),sv=members.find(a=>a.role==='supervisor'),role=sv?'executor':'supervisor';
    $('onboarding-step').textContent='STEP 2 OF 2 · TEAM';
    $('onboarding-title').textContent=plan.name;
    const name=el('input',{maxlength:60,required:true,dir:'auto','data-testid':'onboarding-agent-name',placeholder:'Agent name'});
    name.value=sv?(plan.workers.find(n=>!members.some(a=>a.name===n))||''):(plan.name+' — Supervisor').slice(0,60);
    const prompt=el('textarea',{readonly:true,rows:4,dir:'auto','data-testid':'onboarding-prompt'});
    const tabs=el('select',{'data-testid':'onboarding-tab'});
    const hint=el('p',{class:'small muted','aria-live':'polite'});
    const attach=el('button',{type:'submit',class:'primary',disabled:true,'data-testid':'onboarding-bind'},sv?'Connect worker':'Connect supervisor');
    let choices=[];
    function update(){
      prompt.value=onboardingPrompt({project:plan.name,name:name.value.trim()||'Worker',goal:plan.goal,role,workers:plan.workers});
      attach.disabled=!name.value.trim()||!tabs.value||busy;
    }
    async function scan(){
      const seq=++generation,previous=tabs.value;
      try{
        const open=await chrome.tabs.query({});
        if(seq!==generation||!dlg.open||!tabs.isConnected)return;
        choices=open.flatMap(t=>{
          const c=classifyUrl(t.url||'');
          if(!c.ok||t.status==='loading'||t.discarded)return [];
          try{
            const result=validateProjectChatBinding({registry:state.agents,projects:snap().projects,agents:snap().agents,projectId:plan.id,role,url:c.canonicalUrl});
            if(result.alreadyAssigned&&(!result.supervisorId||snap().agents[result.registeredId]?.defaultSupervisorId===result.supervisorId))return [];
          }catch{return [];}
          return [{id:t.id,url:c.canonicalUrl,title:t.title||'ChatGPT conversation'}];
        });
        tabs.replaceChildren(el('option',{value:''},choices.length?'Choose saved conversation':'No eligible saved project chats'),...choices.map(t=>el('option',{value:String(t.id),title:t.url},t.title+' · '+t.url.slice(-8))));
        if(choices.some(t=>String(t.id)===previous))tabs.value=previous;
        hint.textContent=choices.length?'Only compatible saved ChatGPT Project chats are listed.':'Create/open a saved chat inside the intended ChatGPT Project, then refresh.';
        update();
      }catch(e){if(seq===generation){hint.textContent=e.message;attach.disabled=true;}}
    }
    const form=el('form',{class:'onboarding-form'},
      el('div',{class:'onboarding-role'},el('strong',null,sv?'Add a worker':'Connect your supervisor'),note(sv?'Use a different chat in the same ChatGPT Project.':'The first real chat identifies your ChatGPT Project.')),
      el('label',null,'Conversation',tabs),hint,
      el('div',{class:'row'},btn('Refresh open chats',scan,{class:'ghost','data-testid':'onboarding-refresh'}),btn(sv?'Open supervisor chat':'Open ChatGPT',browser,{class:'ghost'})),
      el('label',null,'Agent name',name),attach,
      el('details',{class:'onboarding-optional'},el('summary',null,'Need to create or prepare a chat?'),
        note(sv?'Create a different saved chat inside the supervisor’s ChatGPT Project.':plan.mode==='new'?'Create a Project in ChatGPT and a saved conversation inside it.':'Open the existing ChatGPT Project and its supervisor chat.'),
        note('This optional starting message can be reviewed and submitted manually. DRVO does not send it.'),prompt,btn('Copy starting message',async()=>{try{await navigator.clipboard.writeText(prompt.value);say('Starting message copied.');}catch{prompt.focus();prompt.select();say('Press Ctrl+C to copy the selected text.');}},{class:'ghost'})));
    name.addEventListener('input',update);
    tabs.addEventListener('change',()=>{
      const selected=choices.find(t=>String(t.id)===tabs.value);
      if(sv&&!name.value.trim()&&selected)name.value=selected.title.slice(0,60);
      update();
    });
    form.addEventListener('submit',async e=>{
      e.preventDefault();if(busy)return;
      const selected=choices.find(t=>String(t.id)===tabs.value);if(!selected||!name.value.trim())return;
      lock(true);say('Verifying and saving team link…');
      try{
        await call('bindProjectChat',{projectId:plan.id,role,name:name.value.trim(),tabId:selected.id,expectedUrl:selected.url});
        await refresh();connect();say('Chat connected. No message sent.');
      }catch(e){say(e.message,true);try{await refresh();}catch{}}
      finally{lock(false);if(tabs.isConnected)update();}
    });
    body.replaceChildren(el('div',{class:'onboarding-team'},el('strong',null,'Your team · '+members.length+' registered chats'),
      ...(members.length?members.map(a=>el('div',{class:'onboarding-member'},el('span',null,a.name),el('span',{class:'pill'},a.role==='supervisor'?'Supervisor':'Worker'))):[note('No chats connected yet.')]),
      ...plan.workers.filter(n=>!members.some(a=>a.name===n)).map(n=>el('div',{class:'onboarding-member muted'},el('span',null,n),el('span',null,'Planned')))),
      form,btn(sv?'Finish & open project':'Finish later — keep local project',()=>{if(!busy){dlg.close();onProjectReady(plan.id);}},{class:'ghost','data-testid':'onboarding-finish'}));
    update();scan();
  }
  $('onboarding-close').addEventListener('click',()=>{if(!busy)dlg.close();});
  dlg.addEventListener('cancel',e=>{if(busy)e.preventDefault();});
  dlg.addEventListener('close',()=>{generation++;});
  return {open(projectId=null){
    if(dlg.open||busy)return;say('');
    if(projectId){
      const p=snap().projects[projectId];if(!p||p.mock)return;
      if(plan?.id!==projectId)plan={id:p.id,name:p.name,goal:'',workers:[],mode:'existing'};
      dlg.showModal();connect();
    }else{plan=null;dlg.showModal();start();}
  }};
}
