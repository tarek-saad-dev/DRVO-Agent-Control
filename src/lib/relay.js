// Agent Loop: independent conversation lanes, one durable queue per peer.
// Existing readiness, guarded engine, capture and reply store own all I/O.
export function createRelay({load,save,agent,check,send,capture,storeReply,seenReply,sample,gate,
  cancelSend,log=async()=>{},recoverVerified=async()=>null,reconnect=null,newAttemptId=()=>null,settleMs,now=Date.now,schedule=setTimeout,unschedule=clearTimeout}) {
  let run=null, writeTail=Promise.resolve(), starting=false;
  const jobs=new Map(),timers=new Map(),sampling=new Set(),reconnecting=new Set();
  const active=()=>run?.status==='running';
  const peers=()=>run?[run.supervisor,...run.workers]:[];
  const find=id=>peers().find(p=>p.id===id);
  const owns=id=>active()&&!!find(id);
  const canSend=id=>owns(id)&&find(id).phase==='sending';
  const valid=(r,p)=>run===r&&active()&&p.phase!=='blocked';
  const lane=peer=>({...peer,queue:[],phase:'idle',reason:null,generationSeen:false,submittedUserTurnId:null,inFlight:null,lastTurn:null,captured:null});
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
    for(const p of peers()){clear(p.id);cancelSend(p.id);}
    await persist();
    await log('relay.'+status,reason);
    return snapshot();
  }
  async function fail(r,p,reason){
    if(!valid(r,p))return;
    p.phase='blocked';p.reason=reason;clear(p.id);cancelSend(p.id);
    if(r.workers.length===1)return finish(r,reason);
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
    if(active()){
      for(const p of peers()){
        if(!active())break;
        if(p.phase==='capturing'&&p.submittedUserTurnId&&p.generationSeen)p.phase='waiting-response';
        else if(p.phase==='sending'&&p.attemptId&&p.queue.length){
          const receipt=await recoverVerified(p,p.attemptId);
          if(receipt?.submittedUserTurnId){acceptVerified(run,p,receipt);}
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
    const token=schedule(()=>{
      if(timers.get(p.id)!==token)return;
      timers.delete(p.id);
      void wake(p,fn);
    },Math.max(1,ms));
    timers.set(p.id,token);
  }
  async function bound(r,p){
    const a=await agent(p.id);
    if(!valid(r,p))return null;
    if(!a||a.conversationId!==p.conversationId||a.targetId!==p.targetId||a.review){
      await fail(r,p,'binding-changed or needs-review');return null;
    }
    return a;
  }
  function wake(p,fn){
    if(!p||!active()||p.phase==='blocked'||(p.phase==='idle'&&!fn))return Promise.resolve();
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
  const transient=new Set(['response-in-progress','tab-loading','not-monitored','observer-detached','engine-busy','submission-in-progress']);
  const terminal=new Set(['usage-limit','conversation-limit','signed-out','network-offline','needs-review','draft-present','tab-closed','tab-discarded','url-changed']);
  const captureWait=new Set(['no-replies-found','reply-user-turn-unavailable','reply-turn-identity-missing','response-in-progress','input-unavailable','tab-loading']);
  function acceptVerified(r,p,detail){
    p.inFlight=p.queue.shift();r.sends++;
    p.submittedUserTurnId=detail.submittedUserTurnId;p.lastUserTurnId=detail.submittedUserTurnId;p.phase='waiting-response';
    p.generationSeen=!!detail.generatingIndicator;p.reason=null;p.attemptId=null;
  }
  // Only opaque turn identities and observed generation are used for direct Supervisor input.
  // No user message text or historical assistant replies are read.
  async function observeManual(r,p,s){
    if(p!==r.supervisor||!valid(r,p)||!['idle','waiting-send','waiting-response'].includes(p.phase))return false;
    const id=s?.latestUserTurnId;
    if(!id)return false;
    if(!p.lastUserTurnId){p.lastUserTurnId=id;await persist();return false;}
    if(id===p.lastUserTurnId||s.reason!=='response-in-progress')return false;
    clear(p.id);
    p.lastUserTurnId=id;p.submittedUserTurnId=id;p.inFlight=null;
    p.phase='waiting-response';p.generationSeen=true;p.reason=null;r.protocolMode=true;
    await persist();await log('relay.manual-supervisor-turn','Observed new Supervisor generation');
    return true;
  }
  async function restore(r,p){
    if(!reconnect||!valid(r,p)||reconnecting.has(p.id))return;
    if(['sending','capturing','storing'].includes(p.phase))return;
    reconnecting.add(p.id);clear(p.id);p.reason='reconnecting';
    try{
      await persist();if(!valid(r,p))return;
      await reconnect(p);
      if(valid(r,p)){p.reason=null;await persist();}
    }catch(e){if(valid(r,p)){p.reason='reconnect-failed: '+String(e?.message||e);await persist();}}
    finally{reconnecting.delete(p.id);}
  }
  async function step(r,p){
    if(!valid(r,p)||reconnecting.has(p.id))return;
    if(timers.has(p.id))return;
    if(p.phase==='storing'){await deliver(r,p);return;}
    const a=await bound(r,p);if(!a)return;
    if(p.phase==='waiting-send'){
      const problem=await check(r,p,a);if(!valid(r,p))return;
      if(problem){if(problem==='tab-closed'&&reconnect){await restore(r,p);return;}await fail(r,p,problem);return;}
      const s=await freshSample(p.id);if(!valid(r,p))return;
      if(await observeManual(r,p,s))return;
      if(s?.status!=='READY'){
        if(s?.reason==='tab-closed'&&reconnect){await restore(r,p);return;}
        if(!transient.has(s?.reason)&&!(p===r.supervisor&&s?.reason==='draft-present'))await fail(r,p,s?.reason||'not-ready');
        return;
      }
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
      if(result?.status!=='verified'){await fail(r,p,result?.code||'submission-not-verified');return;}
      if(typeof result.detail?.submittedUserTurnId!=='string'||!result.detail.submittedUserTurnId){
        await fail(r,p,'verified-send-missing-user-turn-identity');return;
      }
      acceptVerified(r,p,result.detail);
      await persist();await log('relay.sent',p.id+' received message '+r.sends);
      if(valid(r,p))await observe(r,p,await freshSample(p.id));
    }else if(p.phase==='waiting-response')await observe(r,p,await freshSample(p.id));
  }
  async function observe(r,p,s){
    if(!valid(r,p)||p.phase!=='waiting-response')return;
    if(await observeManual(r,p,s))return;
    if(s?.reason==='tab-closed'&&reconnect){await restore(r,p);return;}
    if(s?.status==='NOT_READY'&&s.reason==='response-in-progress'){
      clear(p.id);
      if(!p.generationSeen){p.generationSeen=true;await persist();}
      return;
    }
    if(s?.status!=='READY'){
      clear(p.id);
      if(terminal.has(s?.reason)&&!(p===r.supervisor&&s?.reason==='draft-present'))await fail(r,p,s.reason);
      return;
    }
    if(!p.generationSeen||timers.has(p.id))return;
    later(r,p,settleMs,()=>captureReady(r,p));
  }
  async function captureReady(r,p){
    const a=await bound(r,p);if(!a)return;
    const s=await freshSample(p.id);if(!valid(r,p))return;
    if(s?.status!=='READY'){await observe(r,p,s);return;}
    const problem=await check(r,p,a);if(!valid(r,p))return;
    if(problem){await fail(r,p,problem);return;}
    p.phase='capturing';await persist();if(!valid(r,p))return;
    const reply=await capture(p.id,p.submittedUserTurnId);if(!valid(r,p))return;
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
      await fail(r,p,'reply-already-captured');return;
    }
    if(!valid(r,p))return;
    const {afterUserTurnId,...captured}=reply;
    p.captured={...captured,agentId:p.id,conversationId:p.conversationId,fromAgentId:p.inFlight?.fromAgentId||null,at:now()};
    // Save the captured text before the idempotent reply-store operation. On restart
    // this stage can be replayed without another capture or browser submission.
    p.phase='storing';await persist();if(valid(r,p))await deliver(r,p);
  }
  function command(r,text){
    const raw=text.trim().replace(/^```(?:json)?\s*\n/i,'').replace(/\n```$/,'');
    if(raw==='DRVO_DONE')return {action:'done'};
    if(raw==='DRVO_WAIT')return {action:'wait'};
    if(!/^[\[{]/.test(raw)){
      if(r.workers.length===1&&!r.protocolMode)return {action:'dispatch',tasks:[{workerId:r.workers[0].id,text}]};
      // Ordinary conversation is not a protocol command.
      return {action:'wait'};
    }
    let packet;
    try{packet=JSON.parse(raw);}catch{throw Error('invalid-json');}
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
    if(!list.length||all.some(p=>!p?.id||!p.conversationId||p.targetId!==r.supervisor.targetId)||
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
      if(r.workers.length>1&&p!==r.supervisor){
        // The original reply remains in its chat. Ask the Supervisor to reassign smaller reports.
        enqueue(r.supervisor,'DRVO_WORKER_ERROR '+p.id+': reply exceeds capture limit; no partial report forwarded. Request smaller parts from this worker.',p.id);
        p.lastTurn=reply.turnKey;p.captured=null;p.inFlight=null;p.submittedUserTurnId=null;p.generationSeen=false;p.phase=p.queue.length?'waiting-send':'idle';p.reason='reply-too-long';
        await persist();await log('relay.reply-too-long',p.id+' reply retained in source chat');
        if(valid(r,p)){void wake(r.supervisor);if(p.phase==='waiting-send')await step(r,p);}return;
      }
      await fail(r,p,'reply exceeds existing capture limit; nothing forwarded');return;
    }
    const supervisor=p===r.supervisor,text=reply.text,targets=new Set();
    let done=false,request=null;
    if(supervisor){
      let packet;
      try{packet=command(r,text);}
      catch(error){
        enqueue(p,'DRVO_PROTOCOL_ERROR '+error.message+'. Use a valid dispatch, wait, status, request_workers or DRVO_DONE command.');
        packet={action:'wait'};
      }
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
    p.lastTurn=reply.turnKey;p.captured=null;p.inFlight=null;p.submittedUserTurnId=null;
    p.generationSeen=false;p.reason=null;p.phase=p.queue.length?'waiting-send':'idle';
    // Consume the captured turn and enqueue all destinations in one checkpoint.
    await persist();
    if(!valid(r,p))return;
    await log('relay.reply-stored',p.id+' reply saved ('+text.length+' chars)');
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
    const p=find(id);
    if(!owns(id)||p.phase==='blocked'||jobs.has(id)||reconnecting.has(id))return;
    if(p===run.supervisor&&['idle','waiting-send'].includes(p.phase)&&s?.latestUserTurnId&&s.reason==='response-in-progress')return wake(p,()=>observeManual(run,p,s));
    if(p.phase==='waiting-response')return wake(p,()=>observe(run,p,s));
    if(p.phase==='waiting-send'&&s?.status==='READY'&&!timers.has(id))return wake(p);
    if(p.phase==='storing')return wake(p);
  }
  async function kick(){
    await ready;
    await Promise.all(peers().map(p=>wake(p)));
    // Follow newly enqueued lanes, without serializing their I/O.
    while(jobs.size)await Promise.all([...jobs.values()]);
  }
  async function stop(reason='Stopped by you'){await ready;return active()?finish(run,reason):snapshot();}
  async function onAgentChanged(id){
    await ready;if(!owns(id))return;
    const r=run,p=find(id),a=await bound(r,p);
    if(a&&a.connection==='tab-closed'&&reconnect){await restore(r,p);if(valid(r,p))void wake(p);}
    else if(a&&['tab-closed','url-changed','ambiguous'].includes(a.connection))await fail(r,p,a.connection);
  }
  return {ready:()=>ready,start,addWorkers,supervisorMessage,stop,kick,onSample,onAgentChanged,owns,canSend,active,snapshot};
}
