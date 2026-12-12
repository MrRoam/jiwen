import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {flushPending,pendingCount,recoverPending} from '../src/recorder.js';
import {startUploadRecovery} from '../src/upload-recovery.js';
import {stoppedRecordings} from '../src/recording-jobs.js';

const queue=new Map(),jobs=new Map(),previous=globalThis.indexedDB;
// 只模拟队列使用的事务；上传和保存行为由真实恢复函数执行。
const db={transaction(name){const store=name==='recordings'?jobs:queue;const tx={objectStore(){return {
  getAll(){const request={};queueMicrotask(()=>{request.result=[...store.values()];request.onsuccess();});return request;},
  put(value){store.set(value.key,value);queueMicrotask(()=>tx.oncomplete());},
  delete(key){store.delete(key);queueMicrotask(()=>tx.oncomplete());}
};}};return tx;}};
globalThis.indexedDB={open(){const request={result:db};queueMicrotask(()=>request.onsuccess());return request;}};
after(()=>{if(previous===undefined)delete globalThis.indexedDB;else globalThis.indexedDB=previous;});
function chunk(userId,recordingId,seq){const value={key:`${recordingId}:${seq}`,userId,recordingId,seq,duration:(seq+1)*5000,blob:new Blob(['audio'])};queue.set(value.key,value);}
const json=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json'}});

test('一条录音补传失败，不阻断其他录音；失败分段及其他账号内容保留',async t=>{
  queue.clear();chunk('mine','a-bad',1);chunk('mine','a-bad',2);chunk('mine','b-good',1);chunk('other','c-other',0);
  const calls=[],states=[];
  t.mock.method(globalThis,'fetch',async url=>{calls.push(url);return url.includes('a-bad')?json({error:'录音分段内容冲突。'},409):json({ok:true});});
  await assert.rejects(flushPending('mine',s=>states.push(s)),/内容冲突/);
  assert.deepEqual(calls,['/api/recordings/a-bad/chunks/1','/api/recordings/b-good/chunks/1']);
  assert.equal(await pendingCount('mine'),2);assert.equal(await pendingCount('other'),1);
  assert.equal(states.at(-1),'2 段等待上传');
});

test('定向保存当前录音，不受其他课堂待上传任务影响',async t=>{
  queue.clear();chunk('mine','a-bad',0);chunk('mine','b-current',0);
  const calls=[];t.mock.method(globalThis,'fetch',async url=>{calls.push(url);return json({ok:true});});
  assert.equal(await flushPending('mine',()=>{},'b-current'),0);
  assert.deepEqual(calls,['/api/recordings/b-current/chunks/0']);assert.equal(await pendingCount('mine'),1);
});

test('并发补传串行执行，不重复发送同一分段',async t=>{
  queue.clear();chunk('mine','serial',0);chunk('mine','serial',1);
  const calls=[];t.mock.method(globalThis,'fetch',async url=>{calls.push(url);await new Promise(resolve=>setImmediate(resolve));return json({ok:true});});
  assert.deepEqual(await Promise.all([flushPending('mine'),flushPending('mine',()=>{},'serial'),flushPending('mine')]),[0,0,0]);
  assert.deepEqual(calls,['/api/recordings/serial/chunks/0','/api/recordings/serial/chunks/1']);
});

test('恢复会保存缓存对应的全部课堂，并提供准确的总分段数',async t=>{
  queue.clear();chunk('mine','a-outside',3);chunk('mine','b-outside',5);
  const finished=[];t.mock.method(globalThis,'fetch',async(url,options={})=>{
    if(options.method==='PUT')return json({ok:true});
    if(url.endsWith('/finish')){finished.push({url,body:JSON.parse(options.body)});return json({ok:true});}
    return json({status:'interrupted',chunks:url.includes('a-outside')?4:6,active:false});
  });
  await recoverPending('mine');
  assert.deepEqual(finished,[{url:'/api/recordings/a-outside/finish',body:{chunks:4,background:true}},{url:'/api/recordings/b-outside/finish',body:{chunks:6,background:true}}]);
  assert.equal(await pendingCount('mine'),0);
});

test('其他页面仍在录音时只补传，不提前结束该录音；其他录音继续恢复',async t=>{
  queue.clear();chunk('mine','a-live',0);chunk('mine','b-stopped',1);
  const finished=[];t.mock.method(globalThis,'fetch',async(url,options={})=>{
    if(options.method==='PUT')return json({ok:true});
    if(url.endsWith('/finish')){finished.push(url);return json({ok:true});}
    return json({status:url.includes('a-live')?'recording':'interrupted',chunks:2,active:url.includes('a-live')});
  });
  await assert.rejects(recoverPending('mine'),/仍在其他页面进行/);
  assert.deepEqual(finished,['/api/recordings/b-stopped/finish']);
});

test('旧录音无法合并时保留服务端错误，其他录音仍完成保存',async t=>{
  queue.clear();chunk('mine','a-old',3);chunk('mine','b-normal',0);
  const finished=[];t.mock.method(globalThis,'fetch',async(url,options={})=>{
    if(options.method==='PUT')return json({ok:true});
    if(url.endsWith('/finish')){finished.push(url);return url.includes('a-old')?json({error:'原始分段已缺失，补传内容已保留。'},409):json({ok:true});}
    return json({status:'interrupted',chunks:url.includes('a-old')?4:1,active:false});
  });
  await assert.rejects(recoverPending('mine'),/原始分段已缺失/);
  assert.deepEqual(finished,['/api/recordings/a-old/finish','/api/recordings/b-normal/finish']);assert.equal(await pendingCount('mine'),0);
});

test('页面关闭后仍按服务端声明的完整分段数恢复，缺失前缀以外的内容不能冒充完整录音',async t=>{
  queue.clear();const finished=[];
  t.mock.method(globalThis,'fetch',async(url,options={})=>{
    if(url.endsWith('/finish')){finished.push(JSON.parse(options.body));return json({error:'还有录音分段没有上传，请恢复上传后再试。'},409);}
    return json({status:'interrupted',chunks:1,expected_chunks:3,active:false});
  });
  await assert.rejects(recoverPending('mine',[{id:'lost-tail',status:'interrupted'}]),/原设备和浏览器/);
  assert.deepEqual(finished,[]);
});

test('上传请求挂起时超时释放队列，原分段保留且后续重试成功',async t=>{
  queue.clear();chunk('mine','timeout',0);t.mock.timers.enable({apis:['setTimeout']});
  let signal;
  t.mock.method(globalThis,'fetch',async(url,options)=>new Promise((resolve,reject)=>{signal=options.signal;signal.addEventListener('abort',()=>reject(new Error('aborted')),{once:true});}));
  const upload=flushPending('mine'),rejected=assert.rejects(upload,error=>error.code==='upload_timeout');
  await new Promise(resolve=>setImmediate(resolve));t.mock.timers.tick(30000);await rejected;
  assert.equal(signal.aborted,true);assert.equal(await pendingCount('mine'),1);
  t.mock.method(globalThis,'fetch',async()=>json({ok:true}));await flushPending('mine');assert.equal(await pendingCount('mine'),0);
});

test('404 和未收到确认的响应不能当作上传成功或删除本机分段',async t=>{
  queue.clear();chunk('mine','missing',0);
  t.mock.method(globalThis,'fetch',async()=>json({error:'不存在'},404));
  await assert.rejects(flushPending('mine'),/本机音频已保留/);assert.equal(await pendingCount('mine'),1);
  t.mock.method(globalThis,'fetch',async()=>new Response('<html>proxy error</html>',{status:502}));
  await assert.rejects(flushPending('mine'),/未收到有效确认/);assert.equal(await pendingCount('mine'),1);
});

function workerEnvironment(t){
  queue.clear();jobs.clear();
  const browser=new EventTarget(),page=new EventTarget();page.hidden=false;
  for(const [name,value] of Object.entries({window:browser,document:page,navigator:{onLine:true}})){
    const previous=Object.getOwnPropertyDescriptor(globalThis,name);Object.defineProperty(globalThis,name,{value,writable:true,configurable:true});
    t.after(()=>{if(previous)Object.defineProperty(globalThis,name,previous);else delete globalThis[name];});
  }
  return {browser,page};
}

test('暂停后无需点击，失败会按时自动重试并按顺序完成上传和保存',async t=>{
  workerEnvironment(t);t.mock.timers.enable({apis:['setTimeout']});chunk('mine','automatic',0);chunk('mine','automatic',1);chunk('other','private',0);
  let offline=true,ready=false;const uploaded=[],states=[],updates=[];
  t.mock.method(globalThis,'fetch',async(url,options={})=>{
    if(url.endsWith('/pending'))return json(ready?[]:[{id:'automatic',status:'interrupted',active:false}]);
    if(options.method==='PUT'){if(offline)throw new Error('offline');uploaded.push(Number(url.split('/').at(-1)));return json({ok:true});}
    if(url.endsWith('/finish')){ready=true;return json({ok:true});}
    return json({status:'interrupted',active:false,chunks:2,expected_chunks:2});
  });
  const worker=startUploadRecovery({userId:'mine',onState:s=>states.push(s),onUpdate:s=>updates.push(s)});t.after(()=>worker.stop());
  await worker.retry();assert.equal(await pendingCount('mine'),2);assert.match(states.at(-1).error,/上传中断/);
  offline=false;t.mock.timers.tick(20000);await worker.retry();
  assert.deepEqual(uploaded,[0,1]);assert.equal(ready,true);assert.equal(updates.at(-1).pending,0);assert.equal(await pendingCount('other'),1);
});

test('重新打开页面读取结束任务，重发停止通知后保存，其他页面的录音不受影响',async t=>{
  workerEnvironment(t);chunk('mine','stopped',0);chunk('mine','stopped',1);
  jobs.set('stopped',{key:'stopped',userId:'mine',recordingId:'stopped',chunks:2,durationMs:10000,needsTranscription:true});
  let active=true,ready=false;const finished=[],interrupts=[];
  t.mock.method(globalThis,'fetch',async(url,options={})=>{
    if(url.endsWith('/pending'))return json([...(ready?[]:[{id:'stopped',status:active?'recording':'interrupted',active,expected_chunks:active?0:2}]),{id:'other-page',status:'recording',active:true}]);
    if(url.endsWith('/interrupt')){interrupts.push(JSON.parse(options.body));active=false;return json({ok:true});}
    if(options.method==='PUT')return json({ok:true});
    if(url.endsWith('/finish')){finished.push(url);ready=true;return json({ok:true});}
    return json({status:'interrupted',active,chunks:2,expected_chunks:2});
  });
  const worker=startUploadRecovery({userId:'mine'});t.after(()=>worker.stop());await worker.retry();
  assert.deepEqual(interrupts,[{chunks:2,durationMs:10000,needsTranscription:true}]);
  assert.deepEqual(finished,['/api/recordings/stopped/finish']);assert.equal(await pendingCount('mine'),0);assert.deepEqual(await stoppedRecordings('mine'),[]);
});

test('本机队列已清空但回放处理失败时，网络恢复事件仍继续完成保存',async t=>{
  const {browser}=workerEnvironment(t);let attempts=0,ready=false;
  t.mock.method(globalThis,'fetch',async(url)=>{
    if(url.endsWith('/pending'))return json(ready?[]:[{id:'conversion',status:'interrupted',active:false}]);
    if(url.endsWith('/finish')){if(++attempts===1)return json({error:'处理暂时失败'},409);ready=true;return json({ok:true});}
    return json({status:'interrupted',active:false,chunks:2,expected_chunks:2});
  });
  const worker=startUploadRecovery({userId:'mine'});t.after(()=>worker.stop());await worker.retry();assert.equal(ready,false);
  browser.dispatchEvent(new Event('online'));await worker.retry();assert.equal(ready,true);assert.equal(attempts,2);
});

test('后台恢复只同步活跃录音分段，不替其他页面结束录音',async t=>{
  workerEnvironment(t);chunk('mine','live',0);const calls=[];
  t.mock.method(globalThis,'fetch',async(url,options={})=>{
    calls.push(url);if(url.endsWith('/pending'))return json([{id:'live',status:'recording',active:true}]);
    if(options.method==='PUT')return json({ok:true});return json({status:'recording',active:true,chunks:1});
  });
  const worker=startUploadRecovery({userId:'mine'});t.after(()=>worker.stop());await Promise.all([worker.retry(),worker.retry()]);
  assert.equal(calls.filter(url=>url.includes('/chunks/')).length,1);assert.ok(!calls.some(url=>/\/(interrupt|finish|cancel)$/.test(url)));
});

test('服务器重启丢失活跃标记时，也不提前结束当前页面仍在采集的录音',async t=>{
  workerEnvironment(t);chunk('mine','current',0);const calls=[];
  t.mock.method(globalThis,'fetch',async(url)=>{calls.push(url);return json([{id:'current',status:'interrupted',active:false}]);});
  const worker=startUploadRecovery({userId:'mine',currentRecordingId:()=> 'current'});t.after(()=>worker.stop());await worker.retry();
  assert.deepEqual(calls,['/api/recordings/pending']);assert.equal(await pendingCount('mine'),1);
});

test('已声明内容但尚无已上传分段时恢复不得取消录音，以便导入备份后再保存',async t=>{
  queue.clear();const calls=[];
  t.mock.method(globalThis,'fetch',async url=>{calls.push(url);return json({status:'interrupted',chunks:0,expected_chunks:2,active:false});});
  await assert.rejects(recoverPending('mine',[{id:'all-in-memory',status:'interrupted'}]),/导入待同步分段备份/);
  assert.deepEqual(calls,['/api/recordings/all-in-memory']);
});

test('交给后端处理后即释放浏览器队列，不把回放准备中误报为已保存',async t=>{
  workerEnvironment(t);chunk('mine','background',0);
  const calls=[],updates=[];
  t.mock.method(globalThis,'fetch',async(url,options={})=>{
    calls.push(url);
    if(url.endsWith('/pending'))return json([{id:'background',status:'interrupted',active:false}]);
    if(options.method==='PUT')return json({ok:true});
    if(url.endsWith('/finish')){assert.equal(JSON.parse(options.body).background,true);return json({ok:true,status:'processing'},202);}
    return json({status:'interrupted',active:false,chunks:1,expected_chunks:1});
  });
  const worker=startUploadRecovery({userId:'mine',onUpdate:value=>updates.push(value)});t.after(()=>worker.stop());
  await worker.retry();assert.equal(await pendingCount('mine'),0);
  assert.equal(updates[0].result.recovered,0);assert.equal(updates[0].result.submitted,1);
  t.mock.method(globalThis,'fetch',async url=>{calls.push(url);return json([{id:'background',status:'processing',active:false}]);});
  await worker.retry();assert.equal(updates.at(-1).work,true,'后端处理期间仍刷新课堂回放状态');
  assert.equal(calls.filter(url=>url.endsWith('/finish')).length,1);
});
