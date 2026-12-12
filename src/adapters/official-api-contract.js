// Offline request/response boundary for the optional official Responses API adapter.
// No network, credentials, runtime route or billing authorization here.
// Keep the existing supervision packet validator as the source of truth.
import { packetIdentity, eligibleCriteria, parseSupervisionPacket, SUPERVISOR_ACTIONS, PACKET_MAX } from '../orchestrator/supervision-packet.js';

const requireThat = (ok, code) => { if (!ok) throw new Error(code); };
const object = properties => ({type:'object',properties,required:Object.keys(properties),additionalProperties:false});
const str = {type:'string'};
const array = items => ({type:'array',items});
const choice = values => ({type:'string',enum:values});
function schemaFor(unit,root) {
  const identity=packetIdentity(unit,root);
  const ids=eligibleCriteria(unit,root).map(c=>c.id);
  const criterionList=ids.length ? array(choice(ids)) : {...array(str),maxItems:0};
  const result=unit.kind==='work'
    ? object({summary:str,claimed:criterionList,refs:object(Object.fromEntries(['repos','files','branches','commits','prs'].map(k=>[k,array(str)]))),tests:array(object({name:str,result:choice(['PASS','FAIL']),note:str})),remaining:str,proposedNext:str})
    : object({action:choice([...SUPERVISOR_ACTIONS]),verdict:choice(['approved','rework']),notes:str,reworkCriteria:criterionList,evidence:str});
  return object({...Object.fromEntries(Object.entries(identity).map(([k,v])=>[k,{type:typeof v==='number'?'integer':'string',enum:[v]}])),result});
}
export function buildOfficialApiRequest({unit,root,model,maxOutputTokens}) {
  requireThat(root?.mission && unit && ['work','review'].includes(unit.kind) && unit.rootId===root.id && unit.projectId===root.projectId && unit.agentId && Number.isSafeInteger(unit.round), 'api-mission-identity-invalid');
  requireThat(typeof unit.prepared==='string' && unit.prepared.length>0 && unit.prepared.length<=4000,'api-instruction-invalid');
  requireThat(typeof model==='string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,99}$/.test(model),'api-model-required');
  requireThat(Number.isSafeInteger(maxOutputTokens) && maxOutputTokens>=256 && maxOutputTokens<=4096,'api-output-budget-invalid');
  return {model,input:unit.prepared,store:false,stream:false,truncation:'disabled',max_output_tokens:maxOutputTokens,
    text:{format:{type:'json_schema',name:'drvo_supervision_packet',strict:true,schema:schemaFor(unit,root)}}};
}
export function readOfficialApiPacket(response,unit,root) {
  requireThat(response?.status==='completed' && !response.error && !response.incomplete_details,'api-response-not-complete');
  requireThat(Array.isArray(response.output) && response.output.length<=16,'api-output-invalid');
  const messages=response.output.filter(x=>x?.type==='message');
  requireThat(response.output.every(x=>x?.type==='message'||x?.type==='reasoning') && messages.length===1,'api-output-ambiguous');
  const m=messages[0];
  requireThat(m.role==='assistant' && m.status==='completed' && Array.isArray(m.content) && m.content.length===1,'api-output-invalid');
  const content=m.content[0];
  requireThat(content?.type!=='refusal','api-response-refused');
  requireThat(content?.type==='output_text' && typeof content.text==='string' && content.text.length<=PACKET_MAX,'api-output-invalid');
  const packet=parseSupervisionPacket(content.text,unit,root);
  requireThat(unit.kind!=='review'||packet.result.action,'api-supervisor-action-required');
  return packet;
}
