// Agent Loop: independent conversation lanes, one durable queue per peer.
// Existing readiness, guarded engine, capture and reply store own all I/O.
export function createRelay({load,save,agent,check,send,capture,storeReply,seenReply,sample,gate,
  cancelSend,log=async()=>{},settleMs,now=Date.now,schedule=setTimeout,unschedule=clearTimeout}) {
  let run=null, writeTail=Promise.resolve(), starting=false;
  const jobs=new Map(),timers=new Map(),sampling=new Set();
  const active=()=>run?.status==='running';
  const peers=()=>run?[run.supervisor,...run.workers]:[];
  const find=id=>peers().find(p=>p.id===id);
  const owns=id=>active()&&!!find(id);
  const canSend=id=>owns(id)&&find(id).phase==='sending';
  const valid=(r,p)=>run===r&&active()&&p.phase!=='blocked';
  const lane=peer=>({...peer,queue:[],phase:'idle',reason:null,generationSeen:false,submittedUserTurnId:null,inFlight:null,lastTurn:null,captured:null});
  const busy=p=>p.phase!=='idle'||p.queue.length>0;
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
    if(active()){
      for(const p of peers()){
        if(!active())break;
        if(['sending','capturing'].includes(p.phase))await fail(run,p,'interrupted-operation; check conversation');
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
    if(!p||!active()||p.phase==='blocked'||p.phase==='idle')return Promise.resolve();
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
      run={status:'running',supervisor:lane(supervisor),workers:list.map(lane),sends:0,rounds:0,reason:null};
      const kickoff=list.length===1?
        'ابدأ التنفيذ الآن. أرسل أمر العمل التالي للعامل، أو اكتب DRVO_DONE وحدها إذا انتهى الهدف.':
        'Start execution. Workers: '+JSON.stringify(list.map(({id,url})=>({id,url})))+
        '\nReply with a JSON array of {"workerId":"<id>","text":"<instruction>"} entries (one or many). Use DRVO_WAIT if no assignment is needed, or DRVO_DONE alone when all work is complete. Worker reports arrive independently.';
      enqueue(run.supervisor,kickoff,list.length===1?list[0].id:null);
      await persist();
      await log('relay.started','Agent Loop started');
      void wake(run.supervisor);
      return snapshot();
    }catch(e){run=null;throw e;}finally{starting=false;}
  }
  const transient=new Set(['response-in-progress','tab-loading','not-monitored','observer-detached','engine-busy']);
  const terminal=new Set(['usage-limit','conversation-limit','signed-out','network-offline','needs-review','draft-present','tab-closed','tab-discarded','url-changed']);
  const captureWait=new Set(['no-replies-found','reply-user-turn-unavailable','reply-turn-identity-missing','response-in-progress','input-unavailable','tab-loading']);
  async function step(r,p){
    if(!valid(r,p)||timers.has(p.id))return;
    if(p.phase==='storing'){await deliver(r,p);return;}
    const a=await bound(r,p);if(!a)return;
    if(p.phase==='waiting-send'){
      const problem=await check(r,p,a);if(!valid(r,p))return;
      if(problem){await fail(r,p,problem);return;}
      const s=await freshSample(p.id);if(!valid(r,p))return;
      if(s?.status!=='READY'){
        if(!transient.has(s?.reason))await fail(r,p,s?.reason||'not-ready');
        return;
      }
      const g=await gate(a);if(!valid(r,p))return;
      if(g?.reason){
        if(g.waitMs){later(r,p,g.waitMs,()=>step(r,p));return;}
        await fail(r,p,g.reason);return;
      }
      const item=p.queue[0];
      if(!item){p.phase='idle';await persist();return;}
      p.phase='sending';await persist();if(!valid(r,p))return;
      let result;
      try{result=await send(p.id,item.text);}catch{result={status:'unknown',code:'script-error'};}
      if(!valid(r,p))return;
      if(result?.status!=='verified'){await fail(r,p,result?.code||'submission-not-verified');return;}
      if(typeof result.detail?.submittedUserTurnId!=='string'||!result.detail.submittedUserTurnId){
        await fail(r,p,'verified-send-missing-user-turn-identity');return;
      }
      p.inFlight=p.queue.shift();r.sends++;
      p.submittedUserTurnId=result.detail.submittedUserTurnId;p.phase='waiting-response';
      p.generationSeen=!!result.detail.generatingIndicator;p.reason=null;
      await persist();await log('relay.sent',p.id+' received message '+r.sends);
      if(valid(r,p))await observe(r,p,await freshSample(p.id));
    }else if(p.phase==='waiting-response')await observe(r,p,await freshSample(p.id));
  }
  async function observe(r,p,s){
    if(!valid(r,p)||p.phase!=='waiting-response')return;
    if(s?.status==='NOT_READY'&&s.reason==='response-in-progress'){
      clear(p.id);
      if(!p.generationSeen){p.generationSeen=true;await persist();}
      return;
    }
    if(s?.status!=='READY'){
      clear(p.id);
      if(terminal.has(s?.reason))await fail(r,p,s.reason);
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
  function assignments(r,text){
    if(r.workers.length===1)return [{workerId:r.workers[0].id,text}];
    const raw=text.trim().replace(/^```(?:json)?\s*\n/i,'').replace(/\n```$/,'');
    let items=JSON.parse(raw);
    if(!Array.isArray(items))items=[items];
    if(!items.length||items.some(x=>!x||typeof x.text!=='string'||!x.text.trim()||!r.workers.some(w=>w.id===x.workerId)))throw Error('invalid-worker-assignment');
    return items;
  }
  async function deliver(r,p){
    const reply=p.captured;
    await storeReply(p.id,reply);if(!valid(r,p))return;
    if(reply.truncated){await fail(r,p,'reply exceeds existing capture limit; nothing forwarded');return;}
    const supervisor=p===r.supervisor,text=reply.text,targets=new Set();
    let done=false,orders=[];
    if(supervisor){
      if(text.trim()==='DRVO_DONE')done=true;
      else if(r.workers.length>1&&text.trim()==='DRVO_WAIT'){}
      else {
        try{orders=assignments(r,text);}
        catch{await fail(r,p,'invalid-worker-assignment');return;}
      }
      for(const order of orders){
        const worker=r.workers.find(w=>w.id===order.workerId);
        enqueue(worker,order.text,p.id);targets.add(worker);
      }
    }else{
      enqueue(r.supervisor,r.workers.length===1?text:'Worker '+p.id+':\n'+text,p.id);
      targets.add(r.supervisor);r.rounds++;
    }
    p.lastTurn=reply.turnKey;p.captured=null;p.inFlight=null;p.submittedUserTurnId=null;
    p.generationSeen=false;p.reason=null;p.phase=p.queue.length?'waiting-send':'idle';
    // Consume the captured turn and enqueue all destinations in one checkpoint.
    await persist();
    if(!valid(r,p))return;
    await log('relay.reply-stored',p.id+' reply saved ('+text.length+' chars)');
    if(!valid(r,p))return;
    if(done&&!peers().some(busy)){await finish(r,'Supervisor declared completion','completed');return;}
    // A completion declaration while work/reports remain is treated as waiting.
    // Never discard a worker's already queued or in-flight result.
    for(const target of targets)if(target!==p)void wake(target);
    if(p.phase==='waiting-send')await step(r,p);
  }
  async function onSample(id,s){
    if(sampling.has(id))return;
    await ready;
    const p=find(id);
    if(!owns(id)||p.phase==='blocked'||jobs.has(id))return;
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
    if(a&&['tab-closed','url-changed','ambiguous'].includes(a.connection))await fail(r,p,a.connection);
  }
  return {ready:()=>ready,start,stop,kick,onSample,onAgentChanged,owns,canSend,active,snapshot};
}
