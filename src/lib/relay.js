// Agent Loop: relay only. No task model, packet parser, browser driver or polling.
// The existing readiness monitor, guarded engine and reply store do all I/O.
export function createRelay({load,save,agent,check,send,capture,storeReply,seenReply,sample,gate,
  cancelSend,log=async()=>{},settleMs,roundLimit,now=Date.now,schedule=setTimeout,unschedule=clearTimeout}) {
  let run=null, tail=Promise.resolve(), timer=null;
  const sampling=new Set();
  // The monitor publishes every sample, including our own fresh reads. Do not
  // turn those notifications into a feedback loop during a rate-limit wait.
  async function freshSample(id){
    sampling.add(id);
    try{return await sample(id);}finally{sampling.delete(id);}
  }
  const active=()=>run?.status==='running';
  const owns=id=>active()&&[run.supervisor.id,run.worker.id].includes(id);
  const current=()=>run?.next==='supervisor'?run.supervisor:run?.worker;
  const snapshot=()=>run?{...run,pending:undefined}:null;
  const persist=()=>save(structuredClone(run));
  const clear=()=>{if(timer!==null)unschedule(timer);timer=null;};
  const valid=r=>run===r&&active();
  const serial=fn=>{
    const p=tail.then(fn);
    tail=p.catch(async e=>{if(active())await finish(run,'error: '+String(e?.message||e)).catch(()=>{});});
    return p;
  };
  async function finish(r,reason,status='stopped'){
    if(!valid(r))return snapshot();
    clear();
    r.status=status;r.reason=reason;r.pending=null;r.phase=null;r.updatedAt=now();
    cancelSend(r.supervisor.id);cancelSend(r.worker.id);
    await persist();
    await log('relay.'+status,reason);
    return snapshot();
  }
  // Session storage survives service-worker suspension, but not a browser restart.
  // An interrupted send/capture is never replayed. A known waiting state can continue.
  const ready=Promise.resolve().then(load).then(async saved=>{
    run=saved||null;
    if(active()&&['sending','capturing'].includes(run.phase))await finish(run,'interrupted-operation; check conversation');
  });
  function later(r,ms,fn){
    clear();
    timer=schedule(()=>{timer=null;void serial(async()=>{if(valid(r))await fn();}).catch(()=>{});},Math.max(1,ms));
  }
  async function bound(r,peer){
    const a=await agent(peer.id);
    if(!valid(r))return null;
    if(!a||a.conversationId!==peer.conversationId||a.targetId!==peer.targetId||a.review){
      await finish(r,'binding-changed or needs-review');return null;
    }
    return a;
  }
  // On Start send only a kickoff to the already-prepared Supervisor; never capture an old turn.
  async function start(supervisor,worker){
    await ready;
    return serial(async()=>{
      if(active())throw Error('Agent Loop is already running.');
      if(supervisor.id===worker.id||supervisor.conversationId===worker.conversationId)throw Error('Choose two different conversations.');
      run={status:'running',supervisor,worker,next:'supervisor',phase:'waiting-send',
        pending:'ابدأ التنفيذ الآن. أرسل أمر العمل التالي للعامل، أو اكتب DRVO_DONE وحدها إذا انتهى الهدف.',
        generationSeen:false,sends:0,rounds:0,lastTurns:{},reason:null,updatedAt:now()};
      try{await persist();}catch(e){run=null;throw e;}
      await log('relay.started','Agent Loop started');
      void serial(kickInner).catch(()=>{});
      return snapshot();
    });
  }
  async function kickInner(){
    const r=run;if(!active())return;
    const peer=current(), a=await bound(r,peer);if(!a)return;
    if(r.phase==='waiting-send'){
      const problem=await check(r,peer,a);if(!valid(r))return;
      if(problem){await finish(r,problem);return;}
      const s=await freshSample(peer.id);if(!valid(r))return;
      if(s?.status!=='READY'){
        if(s?.reason==='response-in-progress'||s?.reason==='tab-loading'||s?.reason==='not-monitored'||s?.reason==='observer-detached'||s?.reason==='engine-busy')return;
        await finish(r,s?.reason||'not-ready');return;
      }
      const g=await gate(a);if(!valid(r))return;
      if(g?.reason){
        if(g.waitMs){later(r,g.waitMs,kickInner);return;}
        await finish(r,g.reason);return;
      }
      clear();
      r.phase='sending';r.updatedAt=now();await persist();
      if(!valid(r))return;
      let result;
      try{result=await send(peer.id,r.pending);}catch{result={status:'unknown',code:'script-error'};}
      if(!valid(r))return;
      if(result?.status!=='verified'){await finish(r,result?.code||'submission-not-verified');return;}
      r.sends++;r.pending=null;
      if(typeof result.detail?.submittedUserTurnId!=='string'||!result.detail.submittedUserTurnId){await finish(r,'verified-send-missing-user-turn-identity');return;}
      r.submittedUserTurnId=result.detail.submittedUserTurnId;r.phase='waiting-response';
      r.generationSeen=!!result.detail?.generatingIndicator;r.updatedAt=now();
      await persist();
      await log('relay.sent',r.next+' received message '+r.sends);
      if(valid(r))await observe(r,await freshSample(peer.id));
    }else if(r.phase==='waiting-response'){
      await observe(r,await freshSample(peer.id));
    }
  }
  async function observe(r,s){
    if(!valid(r)||r.phase!=='waiting-response')return;
    if(s?.status==='NOT_READY'&&s.reason==='response-in-progress'){
      clear();
      if(!r.generationSeen){r.generationSeen=true;await persist();}
      return;
    }
    if(s?.status!=='READY'){
      clear();
      if(['usage-limit','conversation-limit','signed-out','network-offline','needs-review','draft-present','tab-closed','tab-discarded','url-changed'].includes(s?.reason))await finish(r,s.reason);
      return;
    }
    // A READY sample alone is not proof of a completed response. No response deadline.
    if(!r.generationSeen||timer!==null)return;
    later(r,settleMs,async()=>{
      const peer=current(), a=await bound(r,peer);if(!a)return;
      const fresh=await freshSample(peer.id);if(!valid(r))return;
      if(fresh?.status!=='READY'){await observe(r,fresh);return;}
      const problem=await check(r,peer,a);if(!valid(r))return;
      if(problem){await finish(r,problem);return;}
      r.phase='capturing';await persist();if(!valid(r))return;
      const reply=await capture(peer.id,r.submittedUserTurnId);if(!valid(r))return;
      if(['no-replies-found','reply-user-turn-unavailable','reply-turn-identity-missing','response-in-progress','input-unavailable','tab-loading'].includes(reply?.code)){
        const reason=reply.code, changed=r.reason!==reason;
        r.phase='waiting-response';r.reason=reason;r.updatedAt=now();await persist();
        if(valid(r)&&changed)await log('relay.reply-waiting',r.next+': '+reason);
        return; // the existing readiness observer will wake us on a real UI change
      }
      if(reply?.code){await finish(r,reply.code);return;}
      if(!r.submittedUserTurnId||reply?.afterUserTurnId!==r.submittedUserTurnId||!reply?.turnKey||typeof reply.text!=='string'||!reply.text.trim()){
        await finish(r,'completed-reply-unavailable');return;
      }
      if(r.lastTurns[peer.id]===reply.turnKey||await seenReply(peer,reply.turnKey)){
        await finish(r,'reply-already-captured');return;
      }
      if(!valid(r))return;
      const {afterUserTurnId,...captured}=reply;
      await storeReply(peer.id,{...captured,agentId:peer.id,conversationId:peer.conversationId,
        fromAgentId:r.next==='supervisor'?r.worker.id:r.supervisor.id,at:now()});
      if(!valid(r))return;
      r.reason=null;
      r.lastTurns[peer.id]=reply.turnKey;
      if(r.next==='worker')r.rounds++;
      await log('relay.reply-stored',r.next+' reply saved ('+reply.text.length+' chars)');
      if(!valid(r))return;
      if(reply.truncated){await finish(r,'reply exceeds existing capture limit; nothing forwarded');return;}
      if(r.next==='supervisor'&&reply.text.trim()==='DRVO_DONE'){
        await finish(r,'Supervisor declared completion','completed');return;
      }
      // Use the existing Auto Continue maximum cycle safety envelope, not a new short hop cap.
      if(r.rounds>=roundLimit){await finish(r,'existing Auto Continue cycle safety limit');return;}
      r.pending=reply.text; // preserve every captured character, including CR/LF and indentation
      r.next=r.next==='supervisor'?'worker':'supervisor';
      r.phase='waiting-send';r.submittedUserTurnId=null;r.generationSeen=false;r.updatedAt=now();
      await persist();
      if(valid(r))await kickInner();
    });
  }
  async function onSample(id,s){
    if(sampling.has(id))return;
    await ready;
    if(!owns(id)||current()?.id!==id)return;
    return serial(async()=>{
      const r=run;if(!valid(r)||current()?.id!==id)return;
      if(r.phase==='waiting-send'&&s?.status==='READY'&&timer===null)await kickInner();
      else if(r.phase==='waiting-response')await observe(r,s);
    });
  }
  async function kick(){await ready;return serial(kickInner);}
  async function stop(reason='Stopped by you'){await ready;return active()?finish(run,reason):snapshot();}
  async function onAgentChanged(id){
    await ready;if(!owns(id))return;
    const r=run, peer=r.supervisor.id===id?r.supervisor:r.worker;
    const a=await bound(r,peer);
    if(a&&['tab-closed','url-changed','ambiguous'].includes(a.connection))await finish(r,a.connection);
  }
  return {ready:()=>ready,start,stop,kick,onSample,onAgentChanged,owns,active,snapshot};
}
