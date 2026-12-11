import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
const git=(...args)=>execFileSync('git',args,{encoding:'utf8',windowsHide:true});
test('tracked CMD blobs use LF; Git materializes CRLF via attributes',()=>{
  for(const file of git('ls-files','-z','--','*.cmd').split('\0').filter(Boolean)){
    assert.equal(git('show',':'+file).includes('\r'),false,file+' has non-normalized index bytes');
    assert.equal(git('status','--porcelain','--',file).trim(),'',
      file+' is unexpectedly dirty');
  }
});
