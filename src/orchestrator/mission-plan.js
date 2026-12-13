// Validate the complete supervisor plan BEFORE creating any child tasks. A plan is
// a proposal, not proof of completion. Bound the plan size and reject missing,
// duplicate or cyclic dependencies rather than silently dropping them.
export function validateMissionPlan(subtasks) {
  if(!Array.isArray(subtasks)||subtasks.length<1||subtasks.length>12)throw Error('mission-plan-size');
  const keys=new Set();
  const list=(v,max,count,code)=>{
    if(v===undefined)return [];
    if(!Array.isArray(v)||v.length>count||v.some(x=>typeof x!=='string'||!x.trim()||x.length>max))throw Error(code);
    const clean=v.map(x=>x.trim());
    if(new Set(clean).size!==clean.length)throw Error(code);
    return clean;
  };
  const plan=subtasks.map(s=>{
    if(!s||typeof s!=='object'||typeof s.key!=='string'||!/^[a-zA-Z0-9_-]{1,40}$/.test(s.key)||keys.has(s.key))throw Error('mission-plan-key');
    keys.add(s.key);
    if(typeof s.title!=='string'||!s.title.trim()||s.title.length>120)throw Error('mission-plan-title');
    const criteria=list(s.criteria,200,30,'mission-plan-criteria');
    if(!criteria.length)throw Error('mission-plan-criteria');
    return {key:s.key,title:s.title.trim(),criteria,after:list(s.after,40,12,'mission-plan-dependencies'),writes:list(s.writes,100,12,'mission-plan-resources'),needsContracts:list(s.needsContracts,100,12,'mission-plan-contracts')};
  });
  const byKey=new Map(plan.map(s=>[s.key,s]));
  const visiting=new Set(),visited=new Set();
  function visit(key){
    if(visiting.has(key))throw Error('mission-plan-cycle');
    if(visited.has(key))return;
    const step=byKey.get(key);
    if(!step)throw Error('mission-plan-unknown-dependency');
    visiting.add(key);
    for(const dep of step.after)visit(dep);
    visiting.delete(key);visited.add(key);
  }
  for(const s of plan)visit(s.key);
  return plan;
}

// New workflow groups use the same identity-bound packet as work/review.
// Legacy groups can finish already-prepared plain-line plans without migration.
export function usesPlanPacket(unit,root){
  return !!(unit?.kind==='plan'&&root?.mission&&root?.kind==='group'&&root.id?.startsWith('wf-'));
}
