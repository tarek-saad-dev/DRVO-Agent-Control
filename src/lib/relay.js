// Agent Loop: independent conversation lanes, one durable queue per peer.
// Existing readiness, guarded engine, capture and reply store own all I/O.
export function createRelay({load,save,agent,check,send,capture,storeReply,seenReply,sample,gate,
  cancelSend,log=async()=>{},recoverVerified=async()=>null,reconnect=async()=>false,newAttemptId=()=>null,settleMs,now=Date.now,schedule=setTimeout,unschedule=clearTimeout,
  opencodeStart,opencodeAwait,opencodeCancel,opencodeRecover}) {
  let run=null, writeTail=Promise.resolve(), starting=false;
  const jobs=new Map(),timers=new Map(),sampling=new Set(),connections=new Map();
  const CLI_PROVIDERS=['opencode','kilo','claude'];
  const isOpenCode=p=>CLI_PROVIDERS.includes(p?.targetId)||CLI_PROVIDERS.includes(p?.type);
  const cliId=p=>CLI_PROVIDERS.includes(p?.targetId)?p.targetId:CLI_PROVIDERS.includes(p?.type)?p.type:'opencode';
  const active=()=>run?.status==='running';
  const isPaused=()=>!!run?.paused;
  const peers=()=>run?[run.supervisor,...run.workers]:[];
  const find=id=>peers().find(p=>p.id===id);
  const owns=id=>active()&&!!find(id);
  const canSend=id=>owns(id)&&find(id).phase==='sending';
  const valid=(r,p)=>run===r&&active()&&p.phase!=='blocked';
  const lane=peer=>({...peer,lastUserTurnId:null,queue:[],phase:'idle',reason:null,generationSeen:false,submittedUserTurnId:null,inFlight:null,lastTurn:null,captured:null,assistantTurnId:null,manualTurnPending:false,
    sessionId:peer?.sessionId||peer?.lastJob?.sessionId||null});
  const busy=p=>p.phase!=='idle'||p.queue.length>0;
  const roster=r=>r.workers.map(({id,url,phase,reason,queue})=>({workerId:id,url,phase,reason,queued:queue.length}));
  const legacyPeer=()=>run?.workers.length===1?(busy(run.supervisor)?run.supervisor:run.workers[0]):run?.supervisor;
  function syncSummary(){
    if(!run)return;
    const p=legacyPeer();
    run.next=p===run.supervisor?'supervisor':'worker';
    run.phase=active()?p?.phase:null;
    run.reason=active()?(p?.reason||peers().find(x=>x.reason)?.reason||null):run.reason;
    run.updatedAt=now();
  }
  function persist(){
    syncSummary();
    const copy=structuredClone(run);
    const p=writeTail.then(()=>save(copy));
    writeTail=p.catch(()=>{});
    return p;
  }
  function snapshot(){
    if(!run)return null;
    const clean=p=>{const {queue,inFlight,captured,...rest}=p;return {...rest,queued:queue.length};};
    const workers=run.workers.map(clean);
    return {...run,supervisor:clean(run.supervisor),workers,worker:workers[0],pending:undefined};
  }
  function clear(id){
    if(timers.has(id))unschedule(timers.get(id));
    timers.delete(id);
  }
  async function finish(r,reason,status='stopped'){
    if(run!==r||!active())return snapshot();
    r.status=status;r.reason=reason;
    const cancels=[];
    for(const p of peers()){
      clear(p.id);
      if(isOpenCode(p)){
        if(opencodeCancel)cancels.push(Promise.resolve().then(()=>opencodeCancel(p)).catch(()=>{}));
      }else cancelSend(p.id);
    }
    await Promise.all(cancels);
    await persist();
    await log('relay.'+status,reason);
    return snapshot();
  }
  async function fail(r,p,reason){
    if(!valid(r,p))return;
    p.phase='blocked';p.reason=reason;clear(p.id);
    if(r.workers.length===1)return finish(r,reason);
    if(isOpenCode(p)){
      if(opencodeCancel)void Promise.resolve().then(()=>opencodeCancel(p)).catch(()=>{});
    }else cancelSend(p.id);
    await persist();
    await log('relay.worker-blocked',p.id+': '+reason);
  }
  function enqueue(p,text,fromAgentId=null){
    p.queue.push({text,fromAgentId});
    if(p.phase==='idle')p.phase='waiting-send';
  }
  const ready=Promise.resolve().then(load).then(async saved=>{
    if(!saved)return;
    if(!Array.isArray(saved.workers)){
      const {worker,supervisor,next,phase,pending,generationSeen,submittedUserTurnId,lastTurns,...rest}=saved;
      if(!worker||!supervisor)return;
      run={...rest,supervisor:lane(supervisor),workers:[lane(worker)]};
      const p=next==='supervisor'?run.supervisor:run.workers[0];
      p.phase=phase||'idle';p.generationSeen=!!generationSeen;p.submittedUserTurnId=submittedUserTurnId||null;
      for(const x of peers())x.lastTurn=lastTurns?.[x.id]||null;
      if(pending!=null)p.queue.push({text:pending,fromAgentId:null});
      if(phase==='waiting-response')p.inFlight={fromAgentId:p===run.supervisor?worker.id:supervisor.id};
    }else run=saved;
    run.workerRequests??=[];
    run.protocolMode??=run.workers.length>1;
    run.paused=!!run.paused;
    if(active()){
      for(const p of peers()){
        if(!active())break;
        if(isOpenCode(p)){
          if(p.phase==='sending'&&p.attemptId&&p.queue.length){
            let job=null;
            try{job=opencodeRecover?await opencodeRecover(p,p.attemptId):null;}catch{}
            if(!active())break;
            if(job?.id||job?.jobId)acceptOpenCode(run,p,{jobId:job.jobId||job.id});
            else await fail(run,p,'interrupted-operation; check conversation');
          }else if(['waiting-response','capturing'].includes(p.phase)){
            p.jobId=p.jobId||p.submittedUserTurnId||p.attemptId;
            p.phase='waiting-response';p.generationSeen=true;p.lastUserTurnId=p.submittedUserTurnId||p.jobId;
          }else if(p.phase==='sending')await fail(run,p,'interrupted-operation; check conversation');
          continue;
        }
        if(['capturing','waiting-response'].includes(p.phase)&&p.submittedUserTurnId){p.phase='waiting-response';p.generationSeen=true;p.lastUserTurnId=p.submittedUserTurnId;}
        else if(p.phase==='sending'&&p.attemptId&&p.queue.length){
          const receipt=await recoverVerified(p,p.attemptId);
          if(receipt?.submittedUserTurnId){acceptVerified(run,p,receipt);p.generationSeen=true;}
          else await fail(run,p,'interrupted-operation; check conversation');
        }else if(['sending','capturing'].includes(p.phase))await fail(run,p,'interrupted-operation; check conversation');
      }
    }
    await persist();
  });
  async function freshSample(id){
    sampling.add(id);
    try{return await sample(id);}finally{sampling.delete(id);}
  }
  function later(r,p,ms,fn){
    clear(p.id);
    if(isPaused())return;
    const token=schedule(()=>{
      if(timers.get(p.id)!==token)return;
      timers.delete(p.id);
      void wake(p,fn);
    },Math.max(1,ms));
    timers.set(p.id,token);
  }
  async function bound(r,p){
    if(isOpenCode(p)){
      if(!valid(r,p)||!isOpenCode(p)||!p.conversationId)return null;
      return {id:p.id,conversationId:p.conversationId,targetId:cliId(p),conversationUrl:p.url,connection:'connected'};
    }
    const a=await agent(p.id);
    if(!valid(r,p))return null;
    if(!a||a.conversationId!==p.conversationId||a.targetId!==p.targetId||a.review){
      await fail(r,p,'binding-changed or needs-review');return null;
    }
    return a;
  }
  function wake(p,fn){
    if(!p||!active()||isPaused()||p.phase==='blocked'||(p.phase==='idle'&&!fn))return Promise.resolve();
    if(jobs.has(p.id))return jobs.get(p.id);
    const r=run;
    const job=Promise.resolve().then(()=>valid(r,p)?(fn?fn():step(r,p)):undefined)
      .catch(e=>fail(r,p,'error: '+String(e?.message||e)).catch(()=>{}))
      .finally(()=>{if(jobs.get(p.id)===job)jobs.delete(p.id);});
    jobs.set(p.id,job);
    return job;
  }
  async function start(supervisor,workers){
    await ready;
    if(active()||starting||jobs.size)throw Error('Agent Loop is already running or stopping.');
    const list=Array.isArray(workers)?workers:[workers];
    const all=[supervisor,...list];
    if(!list.length||all.some(p=>!p?.id||!p.conversationId)||new Set(all.map(p=>p.id)).size!==all.length||
      new Set(all.map(p=>p.conversationId)).size!==all.length)throw Error('Choose distinct conversations.');
    starting=true;
    try{
      run={status:'running',supervisor:lane(supervisor),workers:list.map(lane),sends:0,rounds:0,reason:null,workerRequests:[],protocolMode:list.length>1};
      const kickoff='Start execution. You are the Supervisor. Workers: '+JSON.stringify(roster(run))+
        '\nDispatch: {"action":"dispatch","tasks":[{"workerId":"<id>","text":"<instruction>"}]} (one or many; the previous JSON array format also works).'+
        '\nEach result arrives independently as Worker <id>: followed by the complete reply. Only your replies are commands.'+
        '\nWait: DRVO_WAIT or {"action":"wait"}. Status: {"action":"status"}. Request additional chats from the user: {"action":"request_workers","count":1,"reason":"why needed"}. Added workers are announced with their IDs. End with DRVO_DONE when all work is finished.'+
        (list.length===1?'\nLegacy single-worker plain-text instructions are also supported.':'')+
        '\nUse one command per reply. You decide which workers receive work; idle workers need no tasks.';
      enqueue(run.supervisor,kickoff,list.length===1?list[0].id:null);
      await persist();
      await log('relay.started','Agent Loop started');
      void wake(run.supervisor);
      return snapshot();
    }catch(e){run=null;throw e;}finally{starting=false;}
  }
  const transient=new Set(['response-in-progress','tab-loading','not-monitored','observer-detached','engine-busy','submission-in-progress','composer-not-found','idle-control-missing','input-unavailable','inspection-failed','network-offline']);
  // These are temporary conditions: retry with bounded backoff before asking the operator.
  const recoverable=new Set(['response-in-progress','tab-loading','not-monitored','observer-detached','engine-busy','submission-in-progress','composer-not-found','idle-control-missing','input-unavailable','inspection-failed','network-offline','url-changed','tab-closed']);
  const terminal=new Set(['usage-limit','conversation-limit','signed-out','needs-review','draft-present','tab-discarded']);
  const RECOVERY_MAX=12;
  async function recoverLater(r,p,reason){
    if(!valid(r,p)||isPaused())return;
    p.recoveryAttempts=(p.recoveryAttempts||0)+1;
    if(p.recoveryAttempts>RECOVERY_MAX){await fail(r,p,reason||'recovery-exhausted');return;}
    const changed=p.reason!==reason;
    p.reason=reason||p.reason;
    await persist();
    if(changed)await log('relay.recovering',p.id+': '+p.reason+'; automatic retry '+p.recoveryAttempts+'/'+RECOVERY_MAX);
    p.recoveryScheduled=true;
    later(r,p,Math.min(30000,2000*Math.min(p.recoveryAttempts,8)),()=>{p.recoveryScheduled=false;return step(r,p);});
  }
  const captureWait=new Set(['no-replies-found','reply-user-turn-unavailable','reply-turn-identity-missing','response-in-progress','input-unavailable','tab-loading']);
  // A DOM turn can expose both an optimistic message ID and a stable wrapper ID.
  // Retain bounded opaque identities only; old viewport samples must not become owner turns.
  const turnIds=(...groups)=>[...new Set(groups.flat().filter(x=>typeof x==='string'&&x.length>0&&x.length<=512))].slice(-64);
  const currentIds=p=>turnIds(p.lastUserTurnId,p.lastUserTurnAliases||[]);
  const sampleIds=s=>turnIds(s?.latestUserTurnId,Array.isArray(s?.latestUserTurnAliases)?s.latestUserTurnAliases:[]);
  const assistantIds=s=>turnIds(s?.latestAssistantTurnId,Array.isArray(s?.latestAssistantTurnAliases)?s.latestAssistantTurnAliases:[]);
  const overlaps=(a,b)=>a.some(x=>b.includes(x));
  const historicalTurn=(p,s)=>sampleIds(s).length&&!overlaps(currentIds(p),sampleIds(s))&&overlaps(p.previousUserTurnIds||[],sampleIds(s));
  function rememberTurn(p,id,aliases=[],previous=[]){
    p.previousUserTurnIds=turnIds(p.previousUserTurnIds||[],currentIds(p),previous);
    p.lastUserTurnId=id;p.lastUserTurnAliases=turnIds(id,aliases);
  }
  function acceptVerified(r,p,detail){
    p.inFlight=p.queue.shift();r.sends++;
    rememberTurn(p,detail.submittedUserTurnId,detail.submittedUserTurnAliases||[],detail.previousUserTurnIds||[]);
    p.submittedUserTurnId=detail.submittedUserTurnId;p.phase='waiting-response';
    p.generationSeen=!!detail.generatingIndicator;p.reason=null;p.attemptId=null;p.recoveryAttempts=0;
  }
  function acceptOpenCode(r,p,detail){
    p.inFlight=p.queue.shift();r.sends++;
    const jobId=detail.jobId;
    p.jobId=jobId;p.submittedUserTurnId=jobId;p.lastUserTurnId=jobId;p.phase='waiting-response';
    p.generationSeen=true;p.reason=null;p.attemptId=null;p.recoveryAttempts=0;
  }
  // Only opaque user/assistant turn identities and the existing latest-reply capture are used.
  // A new turn observed after our known baseline may be the owner's manual message.
  // When DOM identity churn changes only the user marker while the latest assistant reply is
  // unchanged, reconcile the anchor instead of inventing an owner turn or stopping the loop.
  async function manualTurn(r,p,s){
    if(p!==r.supervisor||!valid(r,p)||!['idle','waiting-send','waiting-response'].includes(p.phase))return false;
    const id=s?.latestUserTurnId;
    if(typeof id!=='string'||!id||!(s.status==='READY'||s.reason==='response-in-progress'))return false;
    const ids=sampleIds(s),aIds=assistantIds(s);
    const previousAssistant=p.assistantTurnId;
    const sameAssistant=aIds.length>0&&((p.lastTurn&&aIds.includes(p.lastTurn))||(previousAssistant&&aIds.includes(previousAssistant)));
    const currentAssistant=aIds.length?aIds[0]:null;
    let dirty=false;
    if(currentAssistant&&p.assistantTurnId!==currentAssistant){p.assistantTurnId=currentAssistant;dirty=true;}
    if(!p.lastUserTurnId){rememberTurn(p,id,ids);await persist();return false;}
    if(overlaps(currentIds(p),ids)){
      const merged=turnIds(currentIds(p),ids);
      const nextId=ids.includes(p.lastUserTurnId)?p.lastUserTurnId:id;
      const anchorChanged=p.submittedUserTurnId&&!ids.includes(p.submittedUserTurnId);
      if(nextId!==p.lastUserTurnId||anchorChanged||merged.length!==currentIds(p).length||dirty){
        p.lastUserTurnId=nextId;p.lastUserTurnAliases=merged;
        if(anchorChanged)p.submittedUserTurnId=id;
        await persist();
      }
      return false;
    }
    if(historicalTurn(p,s))return false;
    if(sameAssistant){
      if(p.phase==='waiting-response'&&p.submittedUserTurnId){
        rememberTurn(p,id,ids);p.submittedUserTurnId=id;
        await persist();
      }else if(dirty)await persist();
      return false;
    }
    // A verified send can be re-identified while awaiting its reply. Keep that anchor aligned
    // instead of treating our own turn as an owner turn before the new reply is captured.
    if(p.phase==='waiting-response'&&p.submittedUserTurnId&&p.inFlight){
      rememberTurn(p,id,ids);p.submittedUserTurnId=id;
      await persist();
      return false;
    }
    clear(p.id);
    rememberTurn(p,id,ids);p.submittedUserTurnId=id;p.inFlight=null;
    p.phase='waiting-response';p.generationSeen=true;p.reason=null;p.manualTurnPending=true;
    r.protocolMode=true; // manual prose is not an implicit legacy worker instruction
    await persist();
    return true;
  }
  async function reconnectPeer(r,p,{soft=false}={}){
    if(!valid(r,p)||p.phase==='sending')return false;
    if(connections.has(p.id))return connections.get(p.id);
    const job=(async()=>{
      clear(p.id);p.reason='reconnecting';await persist();
      let ok=false;
      try{ok=await reconnect(p,()=>valid(r,p));}catch{}
      if(!valid(r,p))return false;
      if(!ok){
        if(soft){p.reason='reconnecting';await persist();return false;}
        await fail(r,p,'tab-closed; automatic reconnect unavailable');return false;
      }
      p.reason=null;p.recoveryAttempts=0;await persist();await log('relay.reconnected',p.id);
      return true;
    })();
    connections.set(p.id,job);
    try{return await job;}finally{connections.delete(p.id);}
  }
  async function resumePeer(r,p){
    if(await reconnectPeer(r,p)&&valid(r,p)){
      const a=await agent(p.id);
      if(a?.connection==='connected')await step(r,p);
    }
  }
  async function step(r,p){
    if(!valid(r,p)||isPaused()||timers.has(p.id)||connections.has(p.id))return;
    if(p.phase==='storing'){await deliver(r,p);return;}
    const a=await bound(r,p);if(!a)return;
    if(isOpenCode(p)){await opencodeStep(r,p,a);return;}
    if(a.connection==='tab-closed'){await resumePeer(r,p);return;}
    if(p.phase==='waiting-send'){
      const problem=await check(r,p,a);if(!valid(r,p))return;
      if(problem){
        if(problem==='tab-closed'){await resumePeer(r,p);return;}
        if(recoverable.has(problem)){
          if(p.phase!=='sending'&&await reconnectPeer(r,p,{soft:true})){if(valid(r,p))await step(r,p);return;}
          await recoverLater(r,p,problem);return;
        }
        await fail(r,p,problem);return;
      }
      const s=await freshSample(p.id);if(!valid(r,p))return;
      if(await manualTurn(r,p,s)){await observe(r,p,s);return;}
      if(s?.reason==='tab-closed'){await resumePeer(r,p);return;}
      if(s?.status!=='READY'){
        if(recoverable.has(s?.reason)&&!(p===r.supervisor&&s?.reason==='draft-present')){await recoverLater(r,p,s?.reason||'not-ready');return;}
        if(!transient.has(s?.reason)&&!(p===r.supervisor&&s?.reason==='draft-present'))await fail(r,p,s?.reason||'not-ready');
        return;
      }
      p.recoveryAttempts=0;
      const g=await gate(a);if(!valid(r,p))return;
      if(g?.reason){
        if(g.waitMs){later(r,p,g.waitMs,()=>step(r,p));return;}
        await fail(r,p,g.reason);return;
      }
      const item=p.queue[0];
      if(!item){p.phase='idle';await persist();return;}
      p.attemptId=newAttemptId();p.phase='sending';await persist();if(!valid(r,p))return;
      let result;
      try{result=await send(p.id,item.text,p.attemptId);}catch{result={status:'unknown',code:'script-error'};}
      if(!valid(r,p))return;
      if(result?.status!=='verified'&&result?.status==='unknown'&&p.attemptId){
        const receipt=await recoverVerified(p,p.attemptId);
        if(!valid(r,p))return;
        if(receipt?.submittedUserTurnId)result={status:'verified',detail:receipt};
      }
      if(result?.status!=='verified'){await fail(r,p,result?.code||'submission-not-verified');return;}
      if(typeof result.detail?.submittedUserTurnId!=='string'||!result.detail.submittedUserTurnId){
        await fail(r,p,'verified-send-missing-user-turn-identity');return;
      }
      acceptVerified(r,p,result.detail);
      await persist();await log('relay.sent',p.id+' received message '+r.sends);
      if(valid(r,p))await observe(r,p,await freshSample(p.id));
    }else if(p.phase==='waiting-response')await observe(r,p,await freshSample(p.id));
  }
  async function opencodeStep(r,p,a){
    if(p.phase==='waiting-send'){
      const problem=await check(r,p,a);if(!valid(r,p))return;
      if(problem){await fail(r,p,problem);return;}
      const g=await gate(a);if(!valid(r,p))return;
      if(g?.reason){
        if(g.waitMs){later(r,p,g.waitMs,()=>step(r,p));return;}
        await fail(r,p,g.reason);return;
      }
      const item=p.queue[0];
      if(!item){p.phase='idle';await persist();return;}
      p.attemptId=newAttemptId();
      if(typeof p.attemptId!=='string'||!p.attemptId)throw Error('missing-attempt-id');
      p.phase='sending';await persist();if(!valid(r,p))return;
      let result;
      try{result=await opencodeStart(p,item.text,p.attemptId);}catch{result={status:'unknown',code:cliId(p)+'-unavailable'};}
      if(!valid(r,p))return;
      if(result?.status==='accepted'&&(result.jobId||result.id)){
        acceptOpenCode(r,p,{jobId:result.jobId||result.id});
        await persist();await log('relay.sent',p.id+' received message '+r.sends);
        if(valid(r,p))await observe(r,p);
        return;
      }
      await fail(r,p,result?.code||result?.error||cliId(p)+'-start-failed');
      return;
    }
    if(p.phase==='waiting-response'){await observe(r,p);return;}
  }
  async function observeOpenCode(r,p){
    const jobId=p.jobId||p.submittedUserTurnId,provider=cliId(p);
    if(!jobId){await fail(r,p,provider+'-job-missing');return;}
    let job;
    try{job=await opencodeAwait(p,jobId);}catch(error){if(valid(r,p))await fail(r,p,String(error?.message||provider+'-unavailable').slice(0,120));return;}
    if(!valid(r,p)||p.phase!=='waiting-response'||p.jobId!==jobId)return;
    if(job?.status!=='completed'){await fail(r,p,job?.error||job?.code||job?.status||provider+'-failed');return;}
    const text=typeof job.reply==='string'?job.reply:null;
    if(!text||!text.trim()){await fail(r,p,provider+'-empty-reply');return;}
    const turnKey=job.turnKey||`${provider}:${jobId}`;
    if(p.lastTurn===turnKey||await seenReply(p,turnKey)){
      // A repeated job receipt is never forwarded twice and never terminates the loop.
      p.phase=p.queue.length?'waiting-send':'idle';p.reason=null;p.submittedUserTurnId=null;p.inFlight=null;p.generationSeen=false;p.jobId=null;
      await persist();
      if(valid(r,p)&&p.phase==='waiting-send')await step(r,p);
      return;
    }
    if(!valid(r,p))return;
    p.captured={text,turnKey,agentId:p.id,conversationId:p.conversationId,fromAgentId:p.inFlight?.fromAgentId||null,at:now(),
      openCode:true,jobId,sessionId:job.sessionId??null,tokens:job.tokens??null,cost:job.cost??null,model:job.model??p.model??null};
    p.phase='storing';await persist();if(valid(r,p))await deliver(r,p);
  }
  async function observe(r,p,s){
    if(!valid(r,p)||isPaused()||p.phase!=='waiting-response')return;
    if(isOpenCode(p)){await observeOpenCode(r,p);return;}
    await manualTurn(r,p,s);
    if(p===r.supervisor&&historicalTurn(p,s)){clear(p.id);return;}
    if(s?.reason==='tab-closed'){await resumePeer(r,p);return;}
    if(s?.status==='NOT_READY'&&s.reason==='response-in-progress'){
      clear(p.id);
      if(!p.generationSeen){p.generationSeen=true;await persist();}
      return;
    }
    if(s?.status!=='READY'){
      clear(p.id);
      if(recoverable.has(s?.reason)&&!(p===r.supervisor&&s?.reason==='draft-present')){await recoverLater(r,p,s?.reason||'not-ready');return;}
      if(terminal.has(s?.reason)&&!(p===r.supervisor&&s?.reason==='draft-present'))await fail(r,p,s.reason);
      return;
    }
    p.recoveryAttempts=0;
    if(!p.generationSeen||timers.has(p.id))return;
    later(r,p,settleMs,()=>captureReady(r,p));
  }
  async function captureReady(r,p){
    const a=await bound(r,p);if(!a)return;
    const s=await freshSample(p.id);if(!valid(r,p))return;
    if(await manualTurn(r,p,s)){await observe(r,p,s);return;}
    if(p===r.supervisor&&historicalTurn(p,s))return;
    if(s?.status!=='READY'){await observe(r,p,s);return;}
    const problem=await check(r,p,a);if(!valid(r,p))return;
    if(problem){
      if(problem==='tab-closed'){await resumePeer(r,p);return;}
      if(recoverable.has(problem)){if(await reconnectPeer(r,p,{soft:true})&&valid(r,p)){await step(r,p);return;}await recoverLater(r,p,problem);return;}
      await fail(r,p,problem);return;
    }
    p.phase='capturing';await persist();if(!valid(r,p))return;
    let reply;
    try{reply=await capture(p.id,p.submittedUserTurnId);}catch(error){
      if(error?.code!=='tab-closed')throw error;
      p.phase='waiting-response';await persist();await resumePeer(r,p);return;
    }
    if(!valid(r,p))return;
    if(reply?.code==='tab-closed'){p.phase='waiting-response';await persist();await resumePeer(r,p);return;}
    if(captureWait.has(reply?.code)){
      const changed=p.reason!==reply.code;
      p.phase='waiting-response';p.reason=reply.code;await persist();
      if(changed)await log('relay.reply-waiting',p.id+': '+reply.code);
      return;
    }
    if(reply?.code==='reply-user-turn-mismatch'&&p===r.supervisor&&r.protocolMode){
      // The previous send was verified, but a newer user turn superseded its reply.
      // Preserve queued reports; never resend or read historical assistant messages.
      p.inFlight=null;p.submittedUserTurnId=null;p.generationSeen=false;
      p.phase=p.queue.length?'waiting-send':'idle';p.reason='supervisor-turn-superseded';await persist();
      await log('relay.supervisor-interrupted','Manual turn superseded the captured response; queued reports retained');
      if(valid(r,p)&&p.phase==='waiting-send')await step(r,p);return;
    }
    if(reply?.code){await fail(r,p,reply.code);return;}
    if(!p.submittedUserTurnId||reply?.afterUserTurnId!==p.submittedUserTurnId||!reply?.turnKey||typeof reply.text!=='string'||!reply.text.trim()){
      await fail(r,p,'completed-reply-unavailable');return;
    }
    if(p.lastTurn===reply.turnKey||await seenReply(p,reply.turnKey)){
      // A remounted DOM identity can re-anchor the turn but expose the same already-stored
      // reply. Never forward it twice and never terminate an unattended loop for it.
      p.assistantTurnId=reply.turnKey;p.phase=p.queue.length?'waiting-send':'idle';
      p.reason=null;p.submittedUserTurnId=null;p.inFlight=null;p.generationSeen=false;p.manualTurnPending=false;
      await persist();
      if(valid(r,p)&&p.phase==='waiting-send')await step(r,p);
      return;
    }
    if(!valid(r,p))return;
    const {afterUserTurnId,...captured}=reply;
    const confirmedManual=!!p.manualTurnPending;p.manualTurnPending=false;
    p.assistantTurnId=reply.turnKey;
    p.captured={...captured,agentId:p.id,conversationId:p.conversationId,fromAgentId:p.inFlight?.fromAgentId||null,at:now()};
    // Save the captured text before the idempotent reply-store operation. On restart
    // this stage can be replayed without another capture or browser submission.
    p.phase='storing';await persist();
    if(confirmedManual)await log('relay.manual-turn',p.id+': new owner turn observed');
    if(valid(r,p))await deliver(r,p);
  }
  function parsePacket(raw){
    try{return {ok:true,value:JSON.parse(raw)};}catch{return {ok:false};}
  }
  // Page capture can include code-block decoration around a JSON reply
  // (for example Gemini's language header and toolbar labels). Parse only the
  // first balanced JSON object or array found in the text.
  function embeddedPacket(raw){
    const start=raw.search(/[\[{]/);
    if(start<0)return undefined;
    const open=raw[start],close=open==='{'?'}':']';
    let depth=0,quoted=false,escaped=false;
    for(let i=start;i<raw.length;i++){
      const ch=raw[i];
      if(quoted){
        if(escaped)escaped=false;
        else if(ch==='\\')escaped=true;
        else if(ch==='"')quoted=false;
        continue;
      }
      if(ch==='"'){quoted=true;continue;}
      if(ch===open)depth++;
      else if(ch===close&&--depth===0){
        const parsed=parsePacket(raw.slice(start,i+1));
        return parsed.ok?parsed.value:undefined;
      }
    }
    return undefined;
  }
  const looksLikeCommand=found=>!!found&&typeof found==='object'&&(
    (!Array.isArray(found)&&(typeof found.action==='string'||'workerId' in found||'worker' in found))||
    (Array.isArray(found)&&found.length>0&&found.every(x=>x&&typeof x==='object'&&('workerId' in x||'worker' in x)&&('text' in x||'message' in x))));
  function command(r,text){
    const raw=text.trim().replace(/^```(?:json)?\s*\n/i,'').replace(/\n```$/,'');
    if(raw==='DRVO_DONE')return {action:'done'};
    if(raw==='DRVO_WAIT')return {action:'wait'};
    let packet;
    if(/^[\[{]/.test(raw)){
      const parsed=parsePacket(raw);
      if(parsed.ok)packet=parsed.value;
      else{
        packet=embeddedPacket(raw);
        if(packet===undefined)throw Error('invalid-json');
      }
    }else{
      const found=embeddedPacket(raw);
      if(!looksLikeCommand(found)){
        if(r.workers.length===1&&!r.protocolMode)return {action:'dispatch',tasks:[{workerId:r.workers[0].id,text}]};
        // Ordinary conversation is not a protocol command.
        return {action:'wait'};
      }
      packet=found;
    }
    if(Array.isArray(packet))packet={action:'dispatch',tasks:packet};
    else if(packet&&typeof packet==='object'&&!packet.action&&packet.workerId)packet={action:'dispatch',tasks:[packet]};
    if(!packet||typeof packet!=='object')throw Error('invalid-command');
    if(packet.action==='dispatch'){
      if(!Array.isArray(packet.tasks)||!packet.tasks.length)throw Error('empty-dispatch');
      const tasks=packet.tasks.map(x=>({workerId:x?.workerId??x?.worker,text:x?.text??x?.message}));
      if(tasks.some(x=>typeof x.text!=='string'||!x.text.trim()||!r.workers.some(w=>w.id===x.workerId)))throw Error('invalid-worker-assignment');
      if(tasks.some(x=>r.workers.find(w=>w.id===x.workerId).phase==='blocked'))throw Error('worker-needs-review');
      return {action:'dispatch',tasks,structured:true};
    }
    if(['wait','status','done'].includes(packet.action))return {action:packet.action,structured:true};
    if(packet.action==='request_workers'){
      if(!Number.isSafeInteger(packet.count)||packet.count<1)throw Error('invalid-worker-count');
      return {action:'request_workers',count:packet.count,reason:typeof packet.reason==='string'?packet.reason:'',structured:true};
    }
    throw Error('unknown-action');
  }
  async function addWorkers(workers){
    await ready;
    const r=run;
    if(!active())throw Error('Agent Loop is not running.');
    const list=Array.isArray(workers)?workers:[workers],all=[...peers(),...list];
    const family=p=>isOpenCode(p)?'cli':['chatgpt','freebuff','gemini'].includes(p?.targetId)?'live-web':p?.targetId;
    if(!list.length||all.some(p=>!p?.id||!p.conversationId||(!isOpenCode(p)&&!['live-web','cli'].includes(family(p))&&family(p)!==family(r.supervisor)))||
      new Set(all.map(p=>p.id)).size!==all.length||new Set(all.map(p=>p.conversationId)).size!==all.length)throw Error('Choose distinct compatible conversations.');
    r.workers.push(...list.map(lane));r.protocolMode=true;
    let remaining=list.length;
    for(const request of r.workerRequests){
      const used=Math.min(remaining,request.count);request.count-=used;remaining-=used;
    }
    r.workerRequests=r.workerRequests.filter(x=>x.count>0);
    enqueue(r.supervisor,'DRVO_WORKERS_ADDED '+JSON.stringify(list.map(({id,url})=>({workerId:id,url}))));
    await persist();
    await log('relay.workers-added',list.map(p=>p.id).join(', '));
    if(valid(r,r.supervisor))void wake(r.supervisor);
    return snapshot();
  }
  async function supervisorMessage(text){
    await ready;
    if(!active()||typeof text!=='string'||!text.trim())throw Error('Active Supervisor and nonempty message required.');
    const r=run;enqueue(r.supervisor,text);await persist();void wake(r.supervisor);return snapshot();
  }
  async function deliver(r,p){
    const reply=p.captured;
    await storeReply(p.id,reply);if(!valid(r,p))return;
    if(reply.truncated){
      const reason='reply exceeds existing capture limit; nothing forwarded'+(reply.originalChars?' ('+reply.originalChars+' characters)':'');
      await fail(r,p,reason);
      if(active()&&p!==r.supervisor){enqueue(r.supervisor,'DRVO_WORKER_ERROR '+p.id+': '+reason+'. Full reply remains in the worker chat.');await persist();void wake(r.supervisor);}
      return;
    }
    const supervisor=p===r.supervisor,text=reply.text,targets=new Set();
    let done=false,request=null,plainWait=false;
    if(supervisor){
      let packet;
      try{packet=command(r,text);}
      catch(error){
        enqueue(p,'DRVO_PROTOCOL_ERROR '+error.message+'. Use a valid dispatch, wait, status, request_workers or DRVO_DONE command.');
        packet={action:'wait'};
      }
      if(packet.action==='wait'&&!packet.structured)plainWait=true;
      if(packet.structured)r.protocolMode=true;
      if(packet.action==='done')done=true;
      if(packet.action==='status')enqueue(p,'DRVO_STATUS '+JSON.stringify(roster(r)));
      if(packet.action==='request_workers'){
        request={count:packet.count,reason:packet.reason,at:now()};
        r.workerRequests.push(request);
      }
      if(packet.action==='dispatch')for(const order of packet.tasks){
        const worker=r.workers.find(w=>w.id===order.workerId);
        enqueue(worker,order.text,p.id);targets.add(worker);
      }
    }else{
      enqueue(r.supervisor,r.protocolMode||r.workers.length>1?'Worker '+p.id+':\n'+text:text,p.id);
      targets.add(r.supervisor);r.rounds++;
    }
    p.lastTurn=reply.turnKey;p.assistantTurnId=reply.turnKey;p.manualTurnPending=false;p.captured=null;p.inFlight=null;p.submittedUserTurnId=null;p.recoveryAttempts=0;
    if(reply.openCode){
      const sessionId=reply.sessionId||p.sessionId||null;
      p.sessionId=sessionId;
      p.lastJob={jobId:reply.jobId||reply.turnKey,sessionId,tokens:reply.tokens||null,cost:reply.cost??null,model:reply.model||null,finishedAt:now()};
    }
    p.jobId=null;p.generationSeen=false;p.reason=null;p.phase=p.queue.length?'waiting-send':'idle';
    // Consume the captured turn and enqueue all destinations in one checkpoint.
    await persist();
    if(!valid(r,p))return;
    await log('relay.reply-stored',p.id+' reply saved ('+text.length+' chars)');
    if(plainWait)await log('relay.supervisor-not-command',p.id+': reply has no DRVO command; treated as wait');
    if(request)await log('relay.workers-requested',JSON.stringify(request));
    if(!valid(r,p))return;
    if(done&&!peers().some(busy)){r.workerRequests=[];await finish(r,'Supervisor declared completion','completed');return;}
    // A completion declaration while work/reports remain is treated as waiting.
    // Never discard a worker's already queued or in-flight result.
    for(const target of targets)if(target!==p)void wake(target);
    if(p.phase==='waiting-send')await step(r,p);
  }
  async function onSample(id,s){
    if(sampling.has(id))return;
    await ready;
    if(isPaused())return;
    const p=find(id);
    if(!owns(id)||p.phase==='blocked'||jobs.has(id)||connections.has(id))return;
    if(isOpenCode(p)){
      if(p.phase==='storing')return wake(p);
      if(p.phase==='waiting-send'&&s?.status==='READY'&&!timers.has(id))return wake(p);
      return;
    }
    // A fresh READY sample supersedes a scheduled temporary-failure retry for a queued send.
    if(s?.status==='READY'&&p.recoveryScheduled&&(p.phase==='waiting-send'||(p===run.supervisor&&p.phase==='idle'))){clear(id);p.recoveryScheduled=false;}
    // Observer callbacks can arrive after the DOM has advanced. Verify any apparent
    // Supervisor turn change with a fresh read before it can replace the send anchor.
    const checkedSample=async()=>p===run.supervisor&&s?.latestUserTurnId&&s.latestUserTurnId!==p.lastUserTurnId?freshSample(id):s;
    if(p.phase==='waiting-response')return wake(p,async()=>observe(run,p,await checkedSample()));
    if(p===run.supervisor&&['idle','waiting-send'].includes(p.phase))return wake(p,async()=>{
      s=await checkedSample();
      if(await manualTurn(run,p,s)){await observe(run,p,s);return;}
      if(p.phase==='waiting-send'&&s?.status==='READY'&&!timers.has(id))await step(run,p);
    });
    if(p.phase==='waiting-send'&&s?.status==='READY'&&!timers.has(id))return wake(p);
    if(p.phase==='storing')return wake(p);
  }
  async function kick(){
    await ready;
    if(!active()||isPaused())return;
    await Promise.all(peers().map(async p=>{
      if(!valid(run,p))return;
      if(isOpenCode(p))return wake(p);
      const a=await agent(p.id);
      if(a?.connection==='tab-closed'&&p.phase!=='sending')await reconnectPeer(run,p);
      if(p===run.supervisor&&p.phase==='idle')return wake(p,async()=>{const s=await freshSample(p.id);if(await manualTurn(run,p,s))await observe(run,p,s);});
      return wake(p);
    }));
    // Follow newly enqueued lanes, without serializing their I/O.
    while(jobs.size)await Promise.all([...jobs.values()]);
  }
  async function stop(reason='Stopped by you'){await ready;return active()?finish(run,reason):snapshot();}
  async function pause(){
    await ready;if(!active()||isPaused())return snapshot();
    run.paused=true;
    for(const p of peers())clear(p.id);
    await persist();await log('relay.paused','Agent Loop paused');
    return snapshot();
  }
  async function resume(){
    await ready;if(!active()||!isPaused())return snapshot();
    run.paused=false;
    await persist();await log('relay.resumed','Agent Loop resumed');
    void kick();
    return snapshot();
  }
  async function onAgentChanged(id){
    await ready;if(!owns(id)||isPaused())return;
    const r=run,p=find(id),a=await bound(r,p);
    if(isOpenCode(p)){if(a&&!connections.has(id)){await jobs.get(id);if(valid(r,p))void wake(p);}return;}
    if(a?.connection==='tab-closed'){
      if(p.phase!=='sending'&&await reconnectPeer(r,p)){await jobs.get(id);if(valid(r,p))void wake(p);}
      else if(p.phase!=='sending')await recoverLater(r,p,'tab-closed');
      return;
    }
    if(a?.connection==='url-changed'){
      if(p.phase!=='sending'&&await reconnectPeer(r,p,{soft:true})){await jobs.get(id);if(valid(r,p))void wake(p);return;}
      await recoverLater(r,p,'url-changed');return;
    }
    if(a?.connection==='ambiguous')await fail(r,p,'ambiguous');
    else if(a?.connection==='connected'&&!connections.has(id)){await jobs.get(id);if(valid(r,p))void wake(p);}
  }
  return {ready:()=>ready,start,addWorkers,supervisorMessage,stop,pause,resume,kick,onSample,onAgentChanged,owns,canSend,active,paused:isPaused,snapshot};
}
