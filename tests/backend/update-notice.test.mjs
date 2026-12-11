import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const {allowed}=require('../../backend/dist/auth.js');
test('paired extension update notice grants only one read endpoint and never installation or signing',()=>{
  assert.equal(allowed('ext','GET','/updates/extension'),true);
  for(const p of ['/updates','/manage/update/apply','/manage/update/automatic','/manage/release/receive','/updates/extension/install']) {
    assert.equal(allowed('ext','GET',p),false,p);
    assert.equal(allowed('ext','POST',p),false,p);
  }
  assert.equal(allowed('ext','POST','/updates/extension'),false);
  assert.equal(allowed('ui','POST','/manage/update/apply'),true);
});
