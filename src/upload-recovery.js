import {pendingCount,pendingRecordings,recoverPending,volatilePendingCount,interruptRecording} from './recorder.js';
import {stoppedRecordings,forgetStopped} from './recording-jobs.js';

// 页面保持运行时持续同步；暂停录音和切换课堂都不会销毁队列。
export function startUploadRecovery({userId,canRun=()=>true,currentRecordingId=()=>undefined,onState=()=>{},onUpdate=()=>{}}){
  const browser=window,page=document;
  let disposed=false,timer,job,failures=0;
  const report=value=>{if(!disposed)onState(value);};
  function schedule(delay){clearTimeout(timer);if(!disposed)timer=setTimeout(()=>retry().catch(()=>{}),delay);}
  function retry(){
    if(disposed)return Promise.resolve();
    if(job)return job;
    clearTimeout(timer);
    if(!canRun()||navigator.onLine===false){schedule(10000);return Promise.resolve();}
    job=(async()=>{
      let result,error,work=false;
      try{
        let recordings=await pendingRecordings();
        if(disposed||!canRun())return;
        const stopped=await stoppedRecordings(userId);
        // 只有原页面确认停止的任务才能解除服务器的录音状态；其他页面的录音保留。
        let stopError;
        for(const row of stopped){
          const state=recordings.find(recording=>recording.id===row.recordingId);
          if(state&&(state.active||state.expected_chunks<row.chunks)){try{await interruptRecording(row);}catch(cause){stopError ||=cause;}}
        }
        if(stopped.length)recordings=await pendingRecordings();
        if(disposed||!canRun())return;
        const count=await pendingCount(userId);
        work=count>0||recordings.some(row=>!row.active);
        if(work){
          report({busy:true,error:'',message:'正在自动保存录音'});
          result=await recoverPending(userId,recordings,message=>report({busy:true,error:'',message}),{skipActive:true,excludeRecordingId:currentRecordingId()});
        }
        if(stopped.length){
          const remaining=await pendingRecordings(),unfinished=new Set(remaining.map(row=>row.id));
          await forgetStopped(userId,stopped.filter(row=>!unfinished.has(row.recordingId)).map(row=>row.recordingId));
        }
        if(stopError)throw stopError;
        failures=0;
      }catch(cause){error=cause;failures++;}
      finally{
        if(!disposed){
          let count;try{count=await pendingCount(userId);}catch(cause){count=volatilePendingCount(userId);error ||=cause;}
          report({busy:false,error:error?.message||'',message:error?'自动同步未完成，将继续重试。':result?.localCacheWarning?'浏览器缓存状态尚未确认，请勿关闭页面。':result?.recovered?'录音已保存，可以回放':result?.submitted?'正在生成回放':''});
          await onUpdate({pending:count,result,error,work});
        }
      }
    })().finally(()=>{job=undefined;schedule(failures?Math.min(60000,10000*2**Math.min(failures,3)):10000);});
    return job;
  }
  const wake=()=>{retry().catch(()=>{});},visible=()=>{if(!page.hidden)wake();};
  browser.addEventListener('online',wake);browser.addEventListener('focus',wake);page.addEventListener('visibilitychange',visible);
  schedule(0);
  return {retry,stop(){disposed=true;clearTimeout(timer);browser.removeEventListener('online',wake);browser.removeEventListener('focus',wake);page.removeEventListener('visibilitychange',visible);}};
}
