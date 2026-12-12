import {appendFileSync,existsSync,statSync,renameSync} from 'node:fs';

// 独立于终端输出保留退出原因；不写异常消息、请求正文或密钥。
export function processEvent(event,details={}){
  const file=process.env.JIWEN_SUPERVISOR_LOG;
  if(!file)return;
  try{
    if(existsSync(file)&&statSync(file).size>2*1024*1024)renameSync(file,`${file}.1`);
    appendFileSync(file,JSON.stringify({at:new Date().toISOString(),pid:process.pid,parentPid:process.ppid,event,...details})+'\n');
  }catch{}
}
export function observeProcess(role){
  processEvent('process-start',{role,windowsTask:process.env.JIWEN_WINDOWS_TASK==='true'});
  process.on('uncaughtExceptionMonitor',(error,origin)=>processEvent('uncaught-exception',{role,origin,name:error.name,code:/^[A-Z_0-9]{1,40}$/.test(error.code||'')?error.code:undefined,frames:String(error.stack||'').split('\n').slice(1,7)}));
  process.on('exit',code=>processEvent('process-exit',{role,code}));
}
