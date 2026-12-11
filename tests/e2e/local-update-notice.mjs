// Local workspace fixture: no real GitHub, SQL, installation or conversations.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright';
const browser=await chromium.launch({channel:'chromium',headless:true});
try{
 const context=await browser.newContext({serviceWorkers:'block'});
 const page=await context.newPage();
 const html=(await readFile('backend/ui/index.html','utf8')).replace('__DRVO_TOKEN__','fixture-token');
 const calls=[];
 const status={latest:'v0.4.4',automatic:[],components:[
  {id:'extension',here:true,update:true,available:'0.4.4',installed:'0.4.3',rollback:true},
  {id:'windows-backend',here:true,update:true,available:'0.3.5',installed:'0.3.4',rollback:true},
  {id:'vps-backend',here:false,update:true,available:'0.4.4',installed:'0.4.0'}
 ]};
 await context.route('**/*',async route=>{
  const req=route.request(),u=new URL(req.url());
  if(u.origin!=='http://127.0.0.1:47321')return route.abort();
  if(u.pathname==='/')return route.fulfill({contentType:'text/html',body:html});
  if(u.pathname==='/updates')return route.fulfill({json:status});
  if(u.pathname==='/health')return route.fulfill({json:{schemaVersion:6}});
  if(u.pathname==='/messages')return route.fulfill({json:{messages:[]}});
  if(u.pathname==='/manage/update/apply'&&req.method()==='POST'){
   calls.push(req.postDataJSON());return route.fulfill({json:{release:'v0.4.4',updated:[{id:'extension',activation:'chrome-reload-required'}]}});
  }
  return route.fulfill({status:404,json:{error:'fixture-not-found'}});
 });
 await page.goto('http://127.0.0.1:47321/#/updates');
 const button=page.locator('#install-extension-update');
 await button.waitFor();
 assert.equal(await button.isEnabled(),true);
 assert.equal(await page.locator('#update-notice-count .badge').textContent(),'2');
 await button.click();
 await page.getByText('تم تجهيز الإصدار المعتمد v0.4.4',{exact:false}).waitFor();
 assert.deepEqual(calls,[{command:'install',component:'extension',chromeIdle:true}]);
 assert.equal(await button.isDisabled(),true);
 console.log('PASS local update discovery, cumulative signed extension action and explicit reload status');
}finally{await browser.close();}
