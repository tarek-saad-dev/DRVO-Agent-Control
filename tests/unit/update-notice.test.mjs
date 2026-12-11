import test from 'node:test';
import assert from 'node:assert/strict';
import {updateNoticeLabel,getUpdateNotice} from '../../src/lib/update-notice.js';
test('only valid signed-catalog status advertises an update, staging is distinct from running',()=>{
  const n={latest:'v0.4.10',extension:{available:'0.4.10',installed:'0.4.3',update:true}};
  assert.equal(updateNoticeLabel(n,'0.4.3').label,'Update v0.4.10');
  assert.equal(updateNoticeLabel({...n,extension:{...n.extension,installed:'0.4.10',update:false}},'0.4.3').label,'Reload v0.4.10');
  assert.equal(updateNoticeLabel(n,'0.4.10').available,false);
  assert.equal(updateNoticeLabel(n,'0.5.0').available,false);
  assert.equal(updateNoticeLabel(null,'0.4.3').available,false);
  assert.equal(updateNoticeLabel({...n,latest:'v0.4.11'},'0.4.3').available,false);
});
test('discovery uses a fixed loopback GET, never pairs or writes and fails closed',async()=>{
  let requests=0;
  const storage={get:async key=>{assert.equal(key,'backendToken');return {backendToken:'x'.repeat(32)}}};
  const result=await getUpdateNotice({storage,request:async(url,init)=>{
    requests++;assert.equal(url,'http://127.0.0.1:47321/updates/extension');assert.equal(init.method,'GET');assert.equal(init.redirect,'error');assert.equal(init.headers['X-DRVO-Token'],'x'.repeat(32));return {ok:true,json:async()=>({latest:'v0.4.4'})};
  }});
  assert.equal(result.latest,'v0.4.4');assert.equal(requests,1);
  assert.equal(await getUpdateNotice({storage:{get:async()=>({})},request:async()=>{throw Error('must not request')}}),null);
  assert.equal(await getUpdateNotice({storage,request:async()=>({ok:false})}),null);
  assert.equal(await getUpdateNotice({storage,request:async()=>{throw Error('offline')}}),null);
});

test('explicit check uses only the fixed authenticated loopback refresh endpoint',async()=>{
  const storage={get:async()=>({backendToken:'x'.repeat(32)})};
  await getUpdateNotice({storage,refresh:true,request:async(url,init)=>{
    assert.equal(url,'http://127.0.0.1:47321/updates/extension?refresh=1');
    assert.equal(init.method,'GET');
    assert.equal(init.headers['X-DRVO-Token'],'x'.repeat(32));
    return {ok:true,json:async()=>({})};
  }});
});
