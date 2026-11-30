import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Operator} from '../../src/operator/run.js';
import {fixture} from './fixtures.js';

function queue(t){
 const dir=fs.mkdtempSync(join(tmpdir(),'trust404-queue-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const f=fixture(),submitted=[],result={requestId:'store-result',duplicate:false};
 const op=Object.assign(Object.create(Operator.prototype),{
  dir,trust:f.trust,secrets:{requester:{private:f.requester.privateKey}},
  store:{submit(record){submitted.push(record);return result;}}
 });
 return {dir,op,submitted,result,file:join(dir,'request-key.json')};
}

const pendingFiles=dir=>fs.readdirSync(dir).filter(name=>name.endsWith('.tmp'));

test('request queue: complete immutable record and original store result',t=>{
 const {dir,op,submitted,result,file}=queue(t);
 const foreign=join(dir,'request-key.json.other.tmp');fs.writeFileSync(foreign,'unfinished');
 assert.equal(op.request('50000000','key'),result);
 const original=fs.readFileSync(file,'utf8');
 assert.deepEqual(JSON.parse(original),submitted[0]);
 // Existing records must not depend on a clock, signer, or another temporary file.
 op.secrets=null;op.trust=null;
 assert.equal(op.request('50000000','key'),result);
 assert.deepEqual(submitted[1],submitted[0]);
 assert.throws(()=>op.request('60000000','key'),/IDEMPOTENCY_CONFLICT/);
 assert.equal(fs.readFileSync(file,'utf8'),original);
 assert.equal(submitted.length,2);
 assert.deepEqual(pendingFiles(dir),['request-key.json.other.tmp']);
});

test('request queue: malformed existing JSON is not replaced',t=>{
 const {dir,op,submitted,file}=queue(t);fs.writeFileSync(file,'{broken');
 assert.throws(()=>op.request('50000000','key'),SyntaxError);
 assert.equal(fs.readFileSync(file,'utf8'),'{broken');
 assert.deepEqual(submitted,[]);assert.deepEqual(pendingFiles(dir),[]);
});

test('request queue: store failure retries the published request unchanged',t=>{
 const {dir,op,file}=queue(t),error=new Error('STORE_UNAVAILABLE'),records=[];
 op.store.submit=record=>{records.push(record);if(records.length===1)throw error;return {requestId:record.requestId,duplicate:false};};
 assert.throws(()=>op.request('50000000','key'),actual=>actual===error);
 const original=fs.readFileSync(file,'utf8');op.secrets=null;
 assert.deepEqual(op.request('50000000','key'),{requestId:records[0].requestId,duplicate:false});
 assert.deepEqual(records[0],records[1]);assert.equal(fs.readFileSync(file,'utf8'),original);
 assert.deepEqual(pendingFiles(dir),[]);
});

test('request queue: operator key and submit amount errors retain their contracts',async t=>{
 const {op,submitted,dir}=queue(t);
 assert.throws(()=>op.request('50000000','../escape'),/INVALID_IDEMPOTENCY_KEY/);
 await assert.rejects(op.submit('0','key'),/INVALID_AMOUNT/);
 await assert.rejects(op.submit('50000000','../escape'),/INVALID_IDEMPOTENCY_KEY/);
 assert.deepEqual(submitted,[]);assert.deepEqual(fs.readdirSync(dir),[]);
});

