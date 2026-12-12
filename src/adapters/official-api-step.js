// Single-step offline integration boundary. No network implementation or runtime registration.
// The caller must serialize executions against one durable budget/checkpoint.
import { buildOfficialApiRequest, readOfficialApiPacket } from './official-api-contract.js';
import { reserveApiRequest, settleApiRequest } from './official-api-budget.js';
import { packetIdentity } from '../orchestrator/supervision-packet.js';

export async function executeSimulatedApiStep({unit,root,model,maxOutputTokens,inputLimit,budget,saveBudget,transport}) {
  if (transport?.simulated!==true || typeof transport.request!=='function' || typeof saveBudget!=='function') throw new Error('api-simulation-only');
  // Freeze the identity and instruction across the asynchronous boundaries.
  const u=JSON.parse(JSON.stringify(unit)),r=JSON.parse(JSON.stringify(root));
  const request=buildOfficialApiRequest({unit:u,root:r,model,maxOutputTokens});
  const identity=packetIdentity(u,r);
  const id=JSON.stringify([identity.projectId,identity.rootId,identity.unitId,identity.agentId,identity.round,identity.missionVersion]);
  const reserved=reserveApiRequest(budget,{id,inputLimit,outputLimit:maxOutputTokens});
  await saveBudget(reserved); // failed checkpoint means no request
  let response;
  try { response=await transport.request(request); }
  catch {
    const held=settleApiRequest(reserved,id,null);
    await saveBudget(held);
    return {status:'held',reason:'api-request-outcome-unknown',budget:held,packet:null};
  }
  const settled=settleApiRequest(reserved,id,response?.usage);
  let packet=null,reason=null;
  if(settled.held)reason='api-usage-unverified-or-over-budget';
  else {
    try { packet=readOfficialApiPacket(response,u,r); }
    catch { reason='api-response-invalid'; }
  }
  if(reason)settled.held=true;
  // The result is not exposed until its actual usage/hold is saved.
  // If this fails the durable reservation remains outstanding and recovery holds.
  await saveBudget(settled);
  return {status:reason?'held':'recordable',reason,budget:settled,packet:reason?null:packet};
}
