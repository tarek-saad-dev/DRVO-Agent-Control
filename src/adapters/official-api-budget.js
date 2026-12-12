// Pure serializable accounting for the optional API path. No I/O, network or authorization.
const check=(ok,code)=>{if(!ok)throw new Error(code);};
const int=(n,min,max)=>Number.isSafeInteger(n)&&n>=min&&n<=max;
const copy=x=>JSON.parse(JSON.stringify(x));
export function createApiBudget({maxRequests,maxOutputTokens,maxInputTokens}){
  check(int(maxRequests,1,100)&&int(maxOutputTokens,256,409600)&&int(maxInputTokens,256,1000000),'api-budget-invalid');
  return {version:1,limits:{maxRequests,maxOutputTokens,maxInputTokens},requests:[],held:false};
}
function valid(b){
  check(b?.version===1&&Array.isArray(b.requests)&&b.requests.length<=100&&typeof b.held==='boolean'&&int(b.limits?.maxRequests,1,100)&&int(b.limits?.maxOutputTokens,256,409600)&&int(b.limits?.maxInputTokens,256,1000000),'api-budget-invalid');
  check(b.requests.every(r=>typeof r.id==='string'&&r.id.length>0&&r.id.length<=200&&['reserved','settled','unknown'].includes(r.status)&&int(r.inputLimit,1,1000000)&&int(r.outputLimit,256,4096)&&(r.status!=='settled'||int(r.input,0,Number.MAX_SAFE_INTEGER)&&int(r.output,0,Number.MAX_SAFE_INTEGER)))&&new Set(b.requests.map(r=>r.id)).size===b.requests.length,'api-budget-invalid');
}
export function apiBudgetUsage(b){
  valid(b);
  return b.requests.reduce((a,r)=>({requests:a.requests+1,input:a.input+(r.status==='settled'?r.input:r.inputLimit),output:a.output+(r.status==='settled'?r.output:r.outputLimit)}),{requests:0,input:0,output:0});
}
// inputLimit is a caller-supplied reservation, NOT a verified tokenizer count or monetary cap.
// The future transport must persist the reservation BEFORE a single authorized request.
export function reserveApiRequest(b,{id,inputLimit,outputLimit}){
  valid(b);
  check(!b.held&&!b.requests.some(r=>r.status!=='settled'),'api-budget-held');
  check(typeof id==='string'&&id.length>0&&id.length<=200&&!b.requests.some(r=>r.id===id),'api-budget-duplicate-or-invalid-id');
  check(int(inputLimit,1,1000000)&&int(outputLimit,256,4096),'api-reservation-invalid');
  const used=apiBudgetUsage(b),l=b.limits;
  check(used.requests<l.maxRequests&&used.input+inputLimit<=l.maxInputTokens&&used.output+outputLimit<=l.maxOutputTokens,'api-budget-exhausted');
  const next=copy(b);
  next.requests.push({id,inputLimit,outputLimit,status:'reserved'});
  return next;
}
// Unknown outcomes keep the entire reservation and hold further requests; no retry/refund.
export function settleApiRequest(b,id,usage){
  valid(b);
  const next=copy(b),r=next.requests.find(r=>r.id===id);
  check(r?.status==='reserved','api-reservation-not-pending');
  const input=usage?.input_tokens,output=usage?.output_tokens;
  if(!int(input,0,Number.MAX_SAFE_INTEGER)||!int(output,0,Number.MAX_SAFE_INTEGER)){
    r.status='unknown';next.held=true;return next;
  }
  r.status='settled';r.input=input;r.output=output;
  const used=apiBudgetUsage(next);
  if(input>r.inputLimit||output>r.outputLimit||used.input>next.limits.maxInputTokens||used.output>next.limits.maxOutputTokens)next.held=true;
  return next;
}
export function restoreApiBudget(b){
  valid(b);
  const next=copy(b);
  for(const r of next.requests)if(r.status==='reserved'){r.status='unknown';next.held=true;}
  if(next.requests.some(r=>r.status==='unknown'))next.held=true;
  return next;
}
