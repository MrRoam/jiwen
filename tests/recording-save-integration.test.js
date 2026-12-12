import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import ffmpeg from 'ffmpeg-static';
import {openDatabase} from '../server/db.js';

const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function application(t){
  const directory=mkdtempSync(path.join(tmpdir(),'jiwen-save-'));
  const listener=createServer();await new Promise(resolve=>listener.listen(0,'127.0.0.1',resolve));
  const port=listener.address().port;await new Promise(resolve=>listener.close(resolve));
  const base=`http://127.0.0.1:${port}`;
  const env={...process.env,JIWEN_MODE:'personal',DATA_DIR:directory,PORT:String(port),HOST:'127.0.0.1',CONSOLE_PORT:'0',
    DASHSCOPE_API_KEY:'',LLM_API_KEY:'',OPENROUTER_API_KEY:'',ASR_PROVIDER:'remote',LOCAL_ASR_RECOVERY:'false',JEV_ENABLED:'false'};
  let child,cookie,logs='';
  async function start(){
    child=spawn(process.execPath,['server/index.js','--production'],{windowsHide:true,env,stdio:['ignore','pipe','pipe']});
    child.stdout.on('data',value=>logs+=value);child.stderr.on('data',value=>logs+=value);
    for(let i=0;i<100;i++){
      try{const response=await fetch(base+'/api/me');if(response.ok){cookie=response.headers.get('set-cookie').split(';')[0];return;}}catch{}
      if(child.exitCode!==null)break;await pause(50);
    }
    assert.fail('临时服务启动失败：'+logs);
  }
  async function stop(){if(child?.exitCode===null){const ended=once(child,'exit');child.kill();await ended;}}
  t.after(async()=>{await stop();rmSync(directory,{recursive:true,force:true});});
  const request=(route,{method='GET',body,headers={}}={})=>fetch(base+'/api'+route,{method,headers:{Cookie:cookie,Origin:base,'Content-Type':'application/json',...headers},body:body===undefined?undefined:JSON.stringify(body)});
  async function upload(recordingId,seq,body){return fetch(`${base}/api/recordings/${recordingId}/chunks/${seq}`,{method:'PUT',headers:{Cookie:cookie,Origin:base,'Content-Type':'application/octet-stream','X-Duration-Ms':'1000'},body});}
  async function ready(recordingId){
    let state;
    for(let i=0;i<60;i++){state=await(await request(`/recordings/${recordingId}`)).json();if(state.status==='ready')return state;await pause(50);}
    assert.equal(state.status,'ready','分段和结束信息交给后端后，应自动生成回放，不依赖浏览器再调用 finish');
  }
  await start();
  const file=path.join(directory,'fixture.webm');
  const generator=spawn(ffmpeg,['-y','-f','lavfi','-i','sine=frequency=440:duration=1','-c:a','libopus',file],{windowsHide:true,stdio:'ignore'});
  assert.equal((await once(generator,'exit'))[0],0);
  const audio=readFileSync(file),lesson=await(await request('/lessons',{method:'POST',body:{title:'后台保存'}})).json();
  async function recording(){const response=await request(`/lessons/${lesson.id}/recordings`,{method:'POST',body:{mime:'audio/webm'}});assert.equal(response.status,200);return response.json();}
  return {directory,request,upload,ready,audio,recording,start,stop};
}

test('暂停只交接结束信息，最后一段到达后由后端自动生成回放',{timeout:15000},async t=>{
  const app=await application(t),recording=await app.recording(),half=Math.floor(app.audio.length/2);
  assert.equal((await app.upload(recording.id,0,app.audio.subarray(0,half))).status,200);
  assert.equal((await app.request(`/recordings/${recording.id}/interrupt`,{method:'POST',body:{chunks:2,durationMs:1000}})).status,200);
  assert.equal((await(await app.request(`/recordings/${recording.id}`)).json()).status,'interrupted','缺少尾段时不能生成不完整回放');
  const next=await app.recording();assert.equal(next.offsetMs,1000,'无需等待上一段回放即可继续录音');
  assert.equal((await app.upload(recording.id,1,app.audio.subarray(half))).status,200);
  await app.ready(recording.id);
  assert.equal((await app.request(`/recordings/${next.id}/cancel`,{method:'POST'})).status,200);
  assert.ok(existsSync(path.join(app.directory,recording.id,'0.chunk')));
  assert.ok(existsSync(path.join(app.directory,recording.id,'1.chunk')));
  const audio=await app.request(`/recordings/${recording.id}/audio`,{headers:{Range:'bytes=0-99'}});
  assert.equal(audio.status,206);assert.equal((await audio.arrayBuffer()).byteLength,100);
});

test('服务重启后接管已落盘的保存任务，不需要重新打开录音页面',{timeout:15000},async t=>{
  const app=await application(t),recording=await app.recording();
  assert.equal((await app.upload(recording.id,0,app.audio)).status,200);
  await app.stop();
  // 模拟服务在结束信息落盘后、回放完成前退出。
  const db=openDatabase(app.directory);
  db.prepare("UPDATE recordings SET expected_chunks=1,status='processing' WHERE id=?").run(recording.id);db.close();
  await app.start();await app.ready(recording.id);
});

test('浏览器只提交后台任务，接口直接确认接收，后端独立完成回放',{timeout:15000},async t=>{
  const app=await application(t),recording=await app.recording();
  assert.equal((await app.upload(recording.id,0,app.audio)).status,200);
  const response=await app.request(`/recordings/${recording.id}/finish`,{method:'POST',body:{chunks:1,background:true}});
  assert.equal(response.status,202);assert.equal((await response.json()).status,'processing');
  await app.ready(recording.id);
});

test('异常音频保留原始分段并记录自动重试，不阻断下一段录音保存',{timeout:15000},async t=>{
  const app=await application(t),broken=await app.recording();
  assert.equal((await app.upload(broken.id,0,Buffer.from('invalid-audio'))).status,200);
  assert.equal((await app.request(`/recordings/${broken.id}/interrupt`,{method:'POST',body:{chunks:1,durationMs:1000}})).status,200);
  let state;
  for(let i=0;i<60;i++){state=await(await app.request(`/recordings/${broken.id}`)).json();if(state.save_error)break;await pause(50);}
  assert.match(state.save_error,/录音处理失败/);assert.ok(state.save_retry_at>Date.now());
  assert.ok(existsSync(path.join(app.directory,broken.id,'0.chunk')));
  const good=await app.recording();assert.equal((await app.upload(good.id,0,app.audio)).status,200);
  assert.equal((await app.request(`/recordings/${good.id}/interrupt`,{method:'POST',body:{chunks:1,durationMs:1000}})).status,200);
  await app.ready(good.id);
});
