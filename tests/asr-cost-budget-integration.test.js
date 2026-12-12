import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import WebSocket,{WebSocketServer} from 'ws';
import ffmpeg from 'ffmpeg-static';
import {createAccountFetch} from './legal-fixture.js';
import {trialCapacityMessage} from '../server/asr-cost-budget.js';

const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function freePort(){const server=createServer();await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const port=server.address().port;await new Promise(resolve=>server.close(resolve));return port;}

test('200 元上限贯穿连接和音频发送：在途转写停止、新账号提示部署、录音保存及问答仍可用',{timeout:30000},async()=>{
  const directory=mkdtempSync(path.join(tmpdir(),'jiwen-cost-cap-')),port=await freePort(),base=`http://127.0.0.1:${port}`;
  const fetch=createAccountFetch(directory),clients=new Set();let child,logs='',providerBytes=0,providerConnections=0;
  const mock=createServer((req,res)=>{
    if(req.url!=='/chat/completions'){res.writeHead(404).end();return;}
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.end('data: '+JSON.stringify({choices:[{delta:{content:'连接成功'}}],usage:{prompt_tokens:10,completion_tokens:2}})+'\n\ndata: [DONE]\n\n');
  });
  const upstream=new WebSocketServer({server:mock});
  upstream.on('connection',ws=>{providerConnections++;ws.on('message',(data,binary)=>{
    if(binary){providerBytes+=data.length;return;}
    const action=JSON.parse(data).header.action;
    if(action==='run-task')ws.send(JSON.stringify({header:{event:'task-started'}}));
    if(action==='finish-task')ws.send(JSON.stringify({header:{event:'task-finished'}}));
  });});
  await new Promise(resolve=>mock.listen(0,'127.0.0.1',resolve));
  const request=(route,{cookie,method='GET',body}={})=>fetch(base+'/api'+route,{method,headers:{...(cookie?{Cookie:cookie}:{}),...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
  async function register(email){const response=await request('/auth/register',{method:'POST',body:{email,password:'test-password123'}});assert.equal(response.status,200);return response.headers.get('set-cookie').split(';')[0];}
  async function record(cookie){const lesson=await(await request('/lessons',{cookie,method:'POST',body:{title:'预算测试'}})).json();const response=await request(`/lessons/${lesson.id}/recordings`,{cookie,method:'POST',body:{mime:'audio/webm'}});assert.equal(response.status,200);return response.json();}
  function connect(cookie,id){
    const events=[],ws=new WebSocket(`ws://127.0.0.1:${port}/api/asr?recordingId=${id}`,{headers:{Cookie:cookie,Origin:base}});clients.add(ws);
    const closed=new Promise((resolve,reject)=>{ws.on('close',()=>{clients.delete(ws);resolve();});ws.on('error',reject);});
    const ready=new Promise(resolve=>ws.on('message',raw=>{const event=JSON.parse(raw);events.push(event);if(event.type==='ready')resolve();}));
    return {ws,events,ready,closed};
  }
  try{
    child=spawn(process.execPath,['server/index.js','--production'],{windowsHide:true,env:{...process.env,JIWEN_MODE:'hosted',DATA_DIR:directory,PORT:String(port),HOST:'127.0.0.1',CONSOLE_PORT:'0',SECURE_COOKIE:'false',MIN_FREE_DISK_BYTES:'1',ADMIN_EMAIL:'',ASR_PROVIDER:'remote',ASR_MODEL:'fun-asr-realtime',ASR_WS_URL:`ws://127.0.0.1:${mock.address().port}`,DASHSCOPE_API_KEY:'synthetic-only',LLM_API_KEY:'synthetic-only',LLM_BASE_URL:`http://127.0.0.1:${mock.address().port}`,LLM_USE_ASR_KEY:'false',OPENROUTER_API_KEY:'',LLM_ROUTING:'qwen-only',JEV_ENABLED:'false',ASR_QUOTA_MODE:'trial',TRIAL_ASR_BUDGET_CNY:'200',ASR_PRICE_PER_SECOND_CNY:'0.00033',LOCAL_ASR_RECOVERY:'false'},stdio:['ignore','pipe','pipe']});
    child.stdout.on('data',data=>logs+=data);child.stderr.on('data',data=>logs+=data);
    let ready=false;for(let i=0;i<100;i++){try{if((await fetch(base+'/api/me')).ok){ready=true;break;}}catch{}await delay(50);}assert.ok(ready,logs);
    const a=await register('owner@example.test'),b=await register('guest@example.test');
    const db=new DatabaseSync(path.join(directory,'classroom.sqlite'));
    try{db.exec('UPDATE asr_cost_total SET used_micros=199999340');}finally{db.close();}
    const ra=await record(a),rb=await record(b);assert.equal(ra.asrReady,true);
    const ca=connect(a,ra.id),cb=connect(b,rb.id);await Promise.all([ca.ready,cb.ready]);
    ca.ws.send(Buffer.alloc(32000));for(let i=0;i<50&&providerBytes<32000;i++)await delay(10);assert.equal(providerBytes,32000);
    cb.ws.send(Buffer.alloc(32000));cb.ws.send(Buffer.alloc(32000));await cb.closed;
    ca.ws.send(Buffer.alloc(32000));await ca.closed;
    assert.equal(providerBytes,64000);assert.equal(providerConnections,2);
    for(const connection of [ca,cb]){const error=connection.events.find(event=>event.type==='error');assert.equal(error.error,trialCapacityMessage);assert.equal(error.trialCapacityReached,true);}
    let usage=await(await request('/usage',{cookie:b})).json();assert.equal(usage.asr.trialCapacityReached,true);assert.equal(usage.asr.remainingSeconds,3599);
    assert.equal((await request('/services/test',{cookie:b,method:'POST',body:{service:'asr'}})).status,429);
    const llm=await request('/services/test',{cookie:b,method:'POST',body:{service:'llm'}});assert.equal(llm.status,200);assert.equal((await llm.json()).ok,true);
    const audioPath=path.join(directory,'synthetic.webm');
    const generator=spawn(ffmpeg,['-y','-f','lavfi','-i','sine=frequency=440:duration=1','-c:a','libopus',audioPath],{windowsHide:true,stdio:'ignore'});
    const [exitCode]=await once(generator,'exit');assert.equal(exitCode,0);
    const upload=await fetch(`${base}/api/recordings/${rb.id}/chunks/0`,{method:'PUT',headers:{Cookie:b,'Content-Type':'application/octet-stream','X-Duration-Ms':'1000'},body:readFileSync(audioPath)});assert.equal(upload.status,200);
    const saved=await request(`/recordings/${rb.id}/finish`,{cookie:b,method:'POST',body:{chunks:1}});assert.equal(saved.status,200,await saved.text());
    assert.equal((await request(`/recordings/${rb.id}/audio`,{cookie:b})).status,200);
    assert.equal((await request('/account',{cookie:b,method:'DELETE',body:{password:'test-password123',confirmation:'删除账号'}})).status,200);
    const c=await register('new-guest@example.test'),rc=await record(c);
    assert.equal(rc.asrReady,false);assert.equal(rc.trialCapacityReached,true);assert.equal(rc.asrUnavailableReason,trialCapacityMessage);
    usage=await(await request('/usage',{cookie:c})).json();assert.equal(usage.asr.remainingSeconds,3600);assert.equal(usage.asr.trialCapacityReached,true);
    const rejected=connect(c,rc.id);await rejected.closed;
    assert.equal(rejected.events[0].error,trialCapacityMessage);assert.equal(providerConnections,2);
    const finalDb=new DatabaseSync(path.join(directory,'classroom.sqlite'));
    try{assert.equal(finalDb.prepare('SELECT used_micros FROM asr_cost_total WHERE id=1').get().used_micros,200000000);}finally{finalDb.close();}
  }finally{
    for(const ws of clients)ws.terminate();
    if(child&&child.exitCode===null){const ended=once(child,'exit');child.kill();await ended;}
    for(const ws of upstream.clients)ws.terminate();await new Promise(resolve=>upstream.close(resolve));await new Promise(resolve=>mock.close(resolve));
    const resolved=path.resolve(directory);assert.ok(resolved.startsWith(path.resolve(tmpdir())+path.sep));rmSync(resolved,{recursive:true,force:true});
  }
});
