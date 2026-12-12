import {useEffect} from 'react';
import {api} from './api.js';
import {transcriptionPollDelay} from './recorder.js';

export function useRecordingProgress({lesson,setLesson,enabled,setConfig,paused,recorder,recordLock}){
  const {id,recordings}=lesson;
  useEffect(()=>{
    if(!id||paused)return;
    let timer,controller;
    const stale=signal=>signal.aborted||recorder.current?.running||recordLock.current;
    const schedule=delay=>{
      clearTimeout(timer);
      if(delay!==null)timer=setTimeout(poll,delay);
    };
    async function poll(){
      clearTimeout(timer);
      controller?.abort();
      controller=new AbortController();
      const {signal}=controller;
      try{
        const url='/lessons/'+id;
        const state=await api(url+'/progress',{signal});
        if(stale(signal))return;
        const rows=state.recordings;
        const changed=rows.length!==recordings.length||rows.some((row,i)=>
          row.id!==recordings[i].id||row.status!==recordings[i].status||
          row.transcription_status!==recordings[i].transcription_status);
        const data=changed?await api(url,{signal}):null;
        if(stale(signal))return;
        if(enabled!==state.localRecoveryEnabled)setConfig(c=>({...c,localRecoveryEnabled:state.localRecoveryEnabled}));
        if(data)setLesson(l=>l.id===id?data:l);
        else if(JSON.stringify(rows)!==JSON.stringify(recordings))setLesson(l=>l.id===id?{...l,recordings:rows}:l);
        schedule(transcriptionPollDelay(rows,Date.now(),state.localRecoveryEnabled));
      }catch{if(!signal.aborted)schedule(10000);}
    }
    const visible=()=>{if(!document.hidden)poll();};
    document.addEventListener('visibilitychange',visible);
    schedule(transcriptionPollDelay(recordings,Date.now(),enabled));
    return()=>{clearTimeout(timer);controller?.abort();document.removeEventListener('visibilitychange',visible);};
  },[id,recordings,enabled,paused,setConfig,setLesson,recorder,recordLock]);
}
