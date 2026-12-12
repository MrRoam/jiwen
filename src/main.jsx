import {useRecordingProgress} from './recording-progress.js';
import {t,translateMessage,defaultLessonTitle,getLocale} from './i18n.js';
import {useLocale} from './locale.jsx';
import {readQuotes,selectionActionPosition} from './selection';
import React,{useState,useEffect,useRef} from 'react';
import {createRoot} from 'react-dom/client';
import {Copy,PanelLeftOpen,Plus,ArrowUp,ArrowRight,Mic,Pause,Play,Square,BookOpen,MessageCircle,ChevronLeft,ChevronRight,PanelLeftClose,Menu,X,MoreHorizontal,Check,Clock,UserRound,Settings,FileText,RotateCcw,Volume2,Trash2,Pencil,AudioLines,LoaderCircle,Download} from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkMath from 'remark-math';
import remarkGfm from 'remark-gfm';
import {normalizeMath} from './markdown';
import rehypeKatex from 'rehype-katex';
import 'katex/dist/katex.min.css';
import {api,time,readEvents} from './api';
import {ClassroomRecorder,pendingCount,clearPending,exportPending,importPending,volatilePendingCount,transcriptionRecoveryRows} from './recorder';
import {startUploadRecovery} from './upload-recovery.js';
import {volatileStoppedCount} from './recording-jobs.js';
import './style.css';
import {groupTranscript,questionAnchor,nearTranscriptBottom} from './transcript';
import {downloadTranscript} from './transcript-export.js';
import {useImportance,ImportanceToggle,ImportanceDetails} from './importance';
import {useTeacherQuestions,MarkedQuestions} from './teacher-questions';
import {SettingsDialog,AccountDialog} from './settings.jsx';
import {ApiConfigDialog} from './api-settings.jsx';
import {usePresence} from './presence.js';
import {HelpControl} from './help.jsx';
import './design.css';
import {Auth} from './auth.jsx';
import {PersonalSettings} from './personal-settings.jsx';
import {LegalPage} from './legal.jsx';
import {DeploymentGuide} from './deployment.jsx';

const MessageText=React.memo(function MessageText({content}){
  return <ReactMarkdown remarkPlugins={[remarkGfm,remarkMath]} rehypePlugins={[rehypeKatex]}>{normalizeMath(content)}</ReactMarkdown>;
});
function freshLesson(){return {id:null,title:defaultLessonTitle(),segments:[],recordings:[],conversations:[]};}
function Brand(){return <div className="brand"><span className="brand-mark"><i/><i/><i/><i/></span><span>{t("即问")}</span></div>}
function App(){
  const locale=useLocale();
  const [legalHash,setLegalHash]=useState(window.location.hash);
  const pendingImport=useRef(null);
  const uploadRecovery=useRef(null),syncCanRun=useRef(()=>false);
  const [uploadSync,setUploadSync]=useState({busy:false,error:'',message:''});
  useEffect(()=>{const update=()=>setLegalHash(window.location.hash);window.addEventListener('hashchange',update);return()=>window.removeEventListener('hashchange',update);},[]);

  const [personalPanel,setPersonalPanel]=useState(null);
  const [apiSettings,setApiSettings]=useState(false),[accountAnchor,setAccountAnchor]=useState(null);
  useEffect(()=>{
    const viewport=window.visualViewport;
    const resize=()=>{if(!viewport||viewport.scale===1)document.documentElement.style.setProperty('--workspace-height',`${viewport?.height??window.innerHeight}px`);};
    resize();viewport?.addEventListener('resize',resize);window.addEventListener('resize',resize);
    return()=>{viewport?.removeEventListener('resize',resize);window.removeEventListener('resize',resize);document.documentElement.style.removeProperty('--workspace-height');};
  },[]);
  const [me,setMe]=useState(null),[config,setConfig]=useState({}),[loaded,setLoaded]=useState(false),[lessons,setLessons]=useState([]),[lesson,setLesson]=useState(freshLesson),[conversation,setConversation]=useState(null),[draft,setDraft]=useState(''),[anchor,setAnchor]=useState(null),[selected,setSelected]=useState([]),[pendingQuotes,setPendingQuotes]=useState([]),[clock,setClock]=useState(0),[recording,setRecording]=useState(false),[saving,setSaving]=useState(false),[busy,setBusy]=useState(false),[status,setStatus]=useState({}),[notice,setNotice]=useState(''),[sidebar,setSidebar]=useState(false),[contextOpen,setContextOpen]=useState(false),[chatMenuOpen,setChatMenuOpen]=useState(false),[settings,setSettings]=useState(false),[follow,setFollow]=useState(true),[playing,setPlaying]=useState(false),[playId,setPlayId]=useState(null),[playMs,setPlayMs]=useState(0),[speed,setSpeed]=useState(1),[managedLesson,setManagedLesson]=useState(null),[titleDraft,setTitleDraft]=useState(''),[deleteOpen,setDeleteOpen]=useState(false),[pending,setPending]=useState(0),[deviceId,setDeviceId]=useState(''),[devices,setDevices]=useState([]),[menuPosition,setMenuPosition]=useState(null),[starting,setStarting]=useState(false);
  const [collapsed,setCollapsed]=useState(false),[split,setSplit]=useState(50),[editing,setEditing]=useState(null),[editDraft,setEditDraft]=useState(''),[copied,setCopied]=useState(null),[stopping,setStopping]=useState(false),[selectionAction,setSelectionAction]=useState(null),[dismissedQuestions,setDismissedQuestions]=useState([]),[questionListOpen,setQuestionListOpen]=useState(false),[transcribing,setTranscribing]=useState(null);
  usePresence(me?.id,recording);
  const [trialUsage,setTrialUsage]=useState(null),[trialDismissed,setTrialDismissed]=useState(false);
  useEffect(()=>{setTrialUsage(null);setTrialDismissed(false);},[me?.id,lesson.id]);
  useEffect(()=>{
    if(!me||config.asrQuotaMode!=='trial')return;
    let current=true;const controller=new AbortController();
    api('/usage',{signal:controller.signal}).then(value=>{if(current)setTrialUsage(value.asr);}).catch(()=>{});
    return()=>{current=false;controller.abort();};
  },[me?.id,config.asrQuotaMode,recording,status.asr]);
  const importance=useImportance({lesson,available:config.jevEnabled===true,ready:config.jevReady,setLesson,setNotice});
  const detectedQuestions=useTeacherQuestions(config.jevEnabled?lesson?.id:null,recording);
  const questionFloor=useRef(Infinity);
  const teacherPrompt=detectedQuestions.filter(q=>q.start_ms>=questionFloor.current&&!dismissedQuestions.includes(q.id)).at(-1)||null;
  const workspace=useRef(null);
  useEffect(()=>{setEditing(null);},[conversation?.id]);
  function resizePanels(clientX){const r=workspace.current.getBoundingClientRect();const available=r.width-8;const min=Math.min(280,available*.4),max=available-Math.min(280,available*.4);setSplit(Math.max(30,Math.min(70,Math.max(min,Math.min(max,clientX-r.left))/available*100)));}
  async function stopAnswer(){if(!conversationRef.current||stopping)return;setStopping(true);try{await api(`/conversations/${conversationRef.current}/stop`,{method:'POST'});}catch(e){setNotice(e.message);setStopping(false);}}
  async function copyAnswer(m){try{await navigator.clipboard.writeText(m.content);setCopied(m.id);setTimeout(()=>setCopied(null),1800);}catch{setNotice('复制失败，请选中文字复制。');}}
  const recorder=useRef(null),transcript=useRef(null),messagesEnd=useRef(null),audio=useRef(null),lessonRef=useRef(null),conversationRef=useRef(null),playTarget=useRef(0),sendLock=useRef(false),recordLock=useRef(false),questionInput=useRef(null),requestSerial=useRef(0);
  syncCanRun.current=()=>!saving&&!starting&&!recordLock.current;
  useEffect(()=>{lessonRef.current=lesson;},[lesson]);useEffect(()=>{conversationRef.current=conversation?.id;},[conversation]);
  async function list(){const rows=await api('/lessons');setLessons(rows);return rows;}
  async function openLesson(lid){if(busy){setNotice('请等待当前回答完成，再切换课堂。');return;}if(recording||saving||recordLock.current){setNotice('请先暂停录音并等待保存，再切换课堂。');return;}const serial=++requestSerial.current;try{const data=await api(`/lessons/${lid}`);if(serial!==requestSerial.current)return;audio.current?.pause();setPlaying(false);setPlayId(null);setPlayMs(0);setLesson(data);setClock(Math.max(0,...data.recordings.map(r=>r.offset_ms+r.duration_ms),...data.segments.map(s=>s.end_ms)));setConversation(null);setDraft('');setAnchor(null);setSelected([]);setPendingQuotes([]);questionFloor.current=Infinity;setDismissedQuestions([]);setSidebar(false);setFollow(true);setStatus({});}catch(e){setNotice(e.message);}}
  async function refreshLesson(lid){const data=await api(`/lessons/${lid}`);if(lessonRef.current?.id===lid)setLesson(data);await list();}
  const recoveryEnabled=config.localRecoveryEnabled!==false;
  const transcriptionRows=React.useMemo(()=>transcriptionRecoveryRows(lesson),[lesson.recordings,lesson.segments]);
  const transcriptGroups=React.useMemo(()=>groupTranscript(lesson.segments),[lesson.segments]);
  useRecordingProgress({lesson,setLesson,enabled:recoveryEnabled,setConfig,paused:!me||recording||saving||starting,recorder,recordLock});
  async function retryTranscription(row){
    if(transcribing||recording||saving)return;
    const lid=lesson.id;setTranscribing(row.id);
    try{await api(`/recordings/${row.id}/transcribe`,{method:'POST'});await refreshLesson(lid);}catch(error){setNotice(error.message);}finally{setTranscribing(null);}
  }
  function helpCreated(meta,lid){setLesson(l=>l?.id===lid?{...l,conversations:[meta,...l.conversations.filter(c=>c.id!==meta.id)]}:l);list().catch(()=>{});}
  useEffect(()=>{api('/me').then(async d=>{setMe(d.user);setConfig(d.config);if(d.user){await list();setPending(await pendingCount(d.user.id));}}).catch(e=>setNotice(e.message)).finally(()=>setLoaded(true));},[]);
  useEffect(()=>{if(follow&&transcript.current)transcript.current.scrollTop=transcript.current.scrollHeight;},[lesson?.segments,follow]);
  useEffect(()=>{
    const current=new Map(lesson.segments.map(segment=>[segment.id,segment.text]));
    const valid=quote=>current.get(quote.id)?.includes(quote.text);
    const retained=selected.filter(valid),pending=pendingQuotes.filter(valid);
    if(retained.length!==selected.length){setSelected(retained);setNotice('转写已更新，请重新选择需要引用的文字。');}
    if(pending.length!==pendingQuotes.length){setPendingQuotes(pending);setSelectionAction(null);}
  },[lesson.segments,selected,pendingQuotes]);
  useEffect(()=>{if(busy)messagesEnd.current?.scrollIntoView({block:'nearest'});},[conversation?.messages,busy]);
  useEffect(()=>{const container=messagesEnd.current?.parentElement;if(container)container.scrollTop=0;},[conversation?.id]);
  useEffect(()=>{const before=e=>{if(recorder.current?.running||saving||pending||volatilePendingCount(me?.id)||volatileStoppedCount(me?.id)){e.preventDefault();e.returnValue='';}};window.addEventListener('beforeunload',before);return()=>window.removeEventListener('beforeunload',before);},[saving,pending,me?.id]);
  useEffect(()=>{
    if(!me?.id)return;
    setUploadSync({busy:false,error:'',message:''});
    const worker=startUploadRecovery({userId:me.id,canRun:()=>syncCanRun.current(),currentRecordingId:()=>recorder.current?.running?recorder.current.rec?.id:undefined,onState:setUploadSync,onUpdate:async({pending:count,result,work})=>{
      setPending(count);
      if(work&&syncCanRun.current()&&!recorder.current?.running){
        if(result?.recovered&&!result.localCacheWarning)setStatus(s=>({...s,upload:'录音已保存，可以回放'}));
        try{const lid=lessonRef.current?.id;if(lid)await refreshLesson(lid);else await list();}catch{}
      }
    }});uploadRecovery.current=worker;
    return()=>{worker.stop();if(uploadRecovery.current===worker)uploadRecovery.current=null;};
  },[me?.id]);
  useEffect(()=>{if(me&&!recording&&!saving&&!starting)uploadRecovery.current?.retry().catch(()=>{});},[me?.id,recording,saving,starting,lesson.id,pending]);
  useEffect(()=>{const visibility=()=>{if(document.hidden&&recorder.current?.running)setStatus(s=>({...s,asr:'页面进入后台，请回到此页确认录音状态'}));};document.addEventListener('visibilitychange',visibility);return()=>document.removeEventListener('visibilitychange',visibility);},[]);
  async function authenticated(user){const current=await api('/me');setMe(current.user);setConfig(current.config);resetToDraft();await list();setPending(await pendingCount(user.id));}
  async function logout(){
    if(recording||saving||starting||busy||recordLock.current)throw new Error('请等待当前录音保存和回答完成后再退出。');
    await api('/logout',{method:'POST'});setSettings(false);setApiSettings(false);setAccountAnchor(null);setMe(null);setLessons([]);setNotice('');resetToDraft();
  }
  function resetToDraft(){requestSerial.current++;audio.current?.pause();setPlaying(false);setPlayId(null);setPlayMs(0);setLesson(freshLesson());setClock(0);setConversation(null);setDraft('');setSelected([]);setPendingQuotes([]);questionFloor.current=Infinity;setDismissedQuestions([]);setAnchor(null);setFollow(true);setStatus({});setSidebar(false);}
  async function createLesson(){if(busy)return setNotice('请等待当前回答完成。');if(recording||saving||recordLock.current)return setNotice('请先暂停当前录音。');resetToDraft();}
  function newQuestion(){requestSerial.current++;if(busy)return setNotice('请等待当前回答完成。');setConversation(null);setDraft('');setSelected([]);setPendingQuotes([]);setAnchor(null);setContextOpen(false);questionInput.current?.focus();}
  function captureSelection(){
    const selection=window.getSelection(),quotes=readQuotes(transcript.current,selection);
    setPendingQuotes(quotes);
    if(!quotes.length){setSelectionAction(null);return;}
    const rect=selection.getRangeAt(0).getBoundingClientRect();
    setSelectionAction(selectionActionPosition(rect,window.innerWidth,window.innerHeight));
  }
  function addQuotes(){
    if(busy||!pendingQuotes.length)return;
    const base=conversation?[]:selected;
    const merged=[...base];for(const q of pendingQuotes)if(!merged.some(x=>x.id===q.id&&x.text===q.text))merged.push(q);
    if(merged.length>20||merged.reduce((n,q)=>n+q.text.length,0)>6000)return setNotice('最多引用 20 处、6000 字，请缩短选文。');
    setConversation(null);setSelected(merged);setAnchor(merged[0].start_ms);setPendingQuotes([]);setSelectionAction(null);setContextOpen(false);window.getSelection()?.removeAllRanges();questionInput.current?.focus();
  }
  useEffect(()=>{setPendingQuotes([]);setSelectionAction(null);},[lesson?.id]);
  async function openConversation(cid){if(busy)return setNotice('请等待当前回答完成。');const serial=++requestSerial.current;try{const data=await api(`/conversations/${cid}`);if(serial!==requestSerial.current||data.lesson_id!==lessonRef.current?.id)return;setConversation(data);setDraft('');setAnchor(null);setSelected([]);setPendingQuotes([]);}catch(e){setNotice(e.message);}}
  async function send(replacement,editId,{context=null,preserveDraft=false,questionId=null}={}){
    if(!lesson?.id)return setNotice('请先开始录音，再提问。');const question=typeof replacement==='string'?replacement.trim():draft.trim();if(sendLock.current||!question)return;requestSerial.current++;sendLock.current=true;
    if(!config.llmReady){setNotice('问答服务暂时不可用，问题已保留，请稍后重试。');sendLock.current=false;return;}
    setBusy(true);setStopping(false);const lid=lesson.id;let current=context?null:conversation;
    try{
      if(!current){const result=await api(`/lessons/${lid}/conversations`,{method:'POST',body:context??{title:question,anchorMs:anchor??questionAnchor(lesson.segments,clock,playId?playMs:null),quotes:selected.map(({id,text})=>({id,text}))}});current=await api(`/conversations/${result.id}`);setConversation(current);conversationRef.current=current.id;setSelected([]);setAnchor(null);await refreshLesson(lid);}
      if(editId){const branch=await api(`/conversations/${current.id}/fork`,{method:'POST',body:{messageId:editId,title:question}});current=await api(`/conversations/${branch.id}`);setConversation(current);conversationRef.current=current.id;await refreshLesson(lid);}
      const cid=current.id;const response=await fetch(`/api/conversations/${cid}/messages`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({content:question,locale:getLocale()})});
      if(!response.ok)throw new Error((await response.json()).error);
      if(!editId&&!preserveDraft)setDraft('');setEditing(null);let answer='',aid;
      await readEvents(response,event=>{if(event.type==='started'){aid=event.assistantId;setConversation(c=>({...c,snapshot:event.snapshot??c.snapshot,messages:[...c.messages,{id:event.userId,role:'user',content:question,status:'complete'},{id:aid,role:'assistant',content:'',status:'streaming'}]}));}if(event.type==='delta'){answer+=event.text;setConversation(c=>({...c,messages:c.messages.map(m=>m.id===aid?{...m,content:answer}:m)}));}if(event.type==='error')setNotice(event.error);});
      setConversation(await api(`/conversations/${cid}`));
    }catch(e){setNotice(e.message);if(questionId)setDismissedQuestions(old=>old.filter(id=>id!==questionId));if(current?.id){try{setConversation(await api(`/conversations/${current.id}`));}catch{}}}finally{setBusy(false);setStopping(false);sendLock.current=false;}
  }
  function answerTeacherQuestion(){if(!teacherPrompt||busy)return;if(config.llmReady)setDismissedQuestions(old=>[...old,teacherPrompt.id]);send(`请结合课堂内容回答这个问题：${teacherPrompt.question}`,null,{context:{title:teacherPrompt.question,anchorMs:teacherPrompt.start_ms,quotes:[{id:teacherPrompt.segmentId,text:teacherPrompt.text}]},questionId:teacherPrompt.id});}
  function explainClassroom(){
    if(busy)return;
    const quotes=conversation?[]:selected;
    const anchorMs=quotes[0]?.start_ms??questionAnchor(lesson.segments,clock,playId?playMs:null);
    if(!lesson.segments.some(s=>s.text?.trim()&&(quotes.some(q=>q.id===s.id)||(s.end_ms>=Math.max(0,anchorMs-180000)&&s.start_ms<=anchorMs+30000))))return setNotice('当前位置暂无课堂转写，请等待转写或选择已有原文。');
    const question=t(quotes.length?'请解释引用的课堂内容，必要时举个例子。':'请解释这部分课堂内容，必要时举个例子。');
    send(question,null,{context:{title:t(quotes.length?'解释所选内容':'解释当前内容'),anchorMs,quotes:quotes.map(({id,text})=>({id,text}))},preserveDraft:true});
  }
  async function toggleRecording(){
    if(recordLock.current||saving)return;
    requestSerial.current++;recordLock.current=true;
    if(recording){setSaving(true);try{await recorder.current.stop();}catch(e){setNotice(e.message);}finally{setRecording(false);setSaving(false);recordLock.current=false;pendingCount(me.id).then(setPending).catch(e=>setNotice(e.message));}return;}
    if(!Number.isFinite(questionFloor.current))questionFloor.current=clock;
     setStarting(true);let lid=lesson.id;try{await recorder.current?.interruptStopped();audio.current?.pause();setPlaying(false);setPlayId(null);setStatus({});recorder.current=new ClassroomRecorder({backgroundSave:true,lessonId:lid,lessonTitle:lesson.id?lesson.title:defaultLessonTitle(),importanceEnabled:importance.enabled,onLessonCreated:async id=>{lid=id;lessonRef.current={...lesson,id,title:recorder.current.lessonTitle};setLesson(l=>({...l,id,title:recorder.current.lessonTitle}));await list().catch(e=>setNotice(e.message));},userId:me.id,deviceId,onTime:setClock,onState:value=>setStatus(s=>({...s,...value})),onSegment:segment=>setLesson(l=>{if(l?.id!==lid)return l;return {...l,segments:[...l.segments.filter(s=>s.id!==segment.id),segment].sort((a,b)=>a.start_ms-b.start_ms)};}),onStopped:()=>{setRecording(false);setSaving(false);pendingCount(me.id).then(setPending).catch(e=>setNotice(e.message));refreshLesson(lid).catch(e=>setNotice(e.message));}});await recorder.current.start();setRecording(recorder.current.running);navigator.mediaDevices.enumerateDevices().then(ds=>setDevices(ds.filter(d=>d.kind==='audioinput'))).catch(()=>{});}catch(e){setNotice(e.name==='NotAllowedError'?'麦克风权限未开启，请允许访问后重试。':e.message);}finally{setStarting(false);recordLock.current=false;}
  }
  async function exportUnsynced(){try{const blob=await exportPending(me.id);const url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;link.download='jiwen-pending-chunks.json';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}catch(e){setNotice(e.message);}}
  async function importUnsynced(event){const file=event.target.files?.[0];event.target.value='';if(!file)return;try{await importPending(me.id,file);setPending(await pendingCount(me.id));setNotice('已导入分段备份，将自动保存。');await uploadRecovery.current?.retry();}catch(e){setNotice(e.message);setPending(volatilePendingCount(me.id));}}
  async function accountDeleted(){const uid=me.id;let cacheError='';try{await clearPending(uid);localStorage.removeItem(`jiwen:guide:v1:${uid}`);}catch(e){cacheError='服务器账号已删除，但浏览器缓存清理失败；请在浏览器设置清除此站点数据。';}setAccountAnchor(null);setMe(null);setLessons([]);setPending(0);resetToDraft();setNotice(cacheError||'账号及服务器数据已删除。');}
  function seek(ms){if(recording)return;const ready=lesson.recordings.filter(r=>r.status==='ready'),r=ready.find(r=>ms>=r.offset_ms&&ms<r.offset_ms+r.duration_ms)||ready[0];if(!r)return setNotice('这段录音尚未保存为可回放音频。');const target=Math.min(Math.max(0,(ms-r.offset_ms)/1000),Math.max(0,r.duration_ms/1000-.01));playTarget.current=target;setPlayMs(r.offset_ms+target*1000);if(playId===r.id){audio.current.currentTime=target;audio.current.play().catch(()=>setNotice('请点击播放按钮开始回放。'));}else setPlayId(r.id);}
  const ready=lesson?.recordings.filter(r=>r.status==='ready')||[];const duration=Math.max(clock,...(lesson?.recordings||[]).map(r=>r.offset_ms+r.duration_ms),0);
  const saveError=uploadSync.error||lesson.recordings.find(row=>row.save_error)?.save_error||'';
  const preparingPlayback=lesson.recordings.some(row=>row.status==='processing'||(row.status==='interrupted'&&row.expected_chunks>0&&(row.received==null||row.received>=row.expected_chunks)));
  const saveMessage=pending>0?'正在自动保存录音':preparingPlayback?'正在生成回放':ready.length?(!recoveryEnabled&&transcriptionRows.length?'录音已保存，可回放 · 未启用补转写':'录音已保存，可以回放'):status.upload||'';
  if(!loaded)return <div className="loading"><Brand/><LoaderCircle className="spin"/></div>;
  if(me&&config.mode!=='personal'&&['#privacy','#terms'].includes(legalHash))return <LegalPage kind={legalHash.slice(1)} initial={config.legal} onBack={()=>{window.location.hash='';}}/>;
  if(!me&&config.mode!=='hosted')return <div className="loading-screen"><p>{notice?translateMessage(notice):t("正在打开…")}</p><button className="text-button" onClick={()=>window.location.reload()}>{t("重试")}</button></div>;
  if(!me)return <Auth brand={<Brand/>} config={config} onAuth={authenticated} notice={notice} setNotice={setNotice}/>;
  const personal=config.mode==='personal';
  const canConfigureApi=me.isAdmin===true&&config.apiConfigEnabled===true;
  return <div className={`app-shell ${collapsed?'sidebar-collapsed':''}`}>
    {sidebar&&<div className="sidebar-shade" onClick={()=>setSidebar(false)}/>}
    <aside className={`sidebar ${sidebar?'is-open':''}`}><div className="sidebar-head"><Brand/><button className="icon desktop-collapse" aria-label={t("折叠课堂列表")} onClick={()=>setCollapsed(true)}><PanelLeftClose size={18}/></button><button className="icon mobile-only" aria-label={t("关闭课堂列表")} onClick={()=>setSidebar(false)}><X size={19}/></button></div>
      <button className="new-class" onClick={createLesson}><Plus size={18}/>{t("新建课堂")}</button>
      <div className="sidebar-label">{t("我的课堂")}<span>{lessons.length}</span></div>
      <nav className="class-list">{lessons.length?lessons.map(l=><div className="class-row" key={l.id}><button className={`class-item ${lesson?.id===l.id?'active':''}`} key={l.id} onClick={()=>openLesson(l.id)}><BookOpen size={17}/><span><strong>{l.title}</strong><small>{new Date(l.created_at).toLocaleDateString(locale==='en'?'en-US':'zh-CN',{month:'numeric',day:'numeric'})} · {t('{count} 分钟',{count:Math.ceil(l.duration_ms/60000)})}<span>{t('{count} 个问题',{count:l.conversation_count})}</span></small></span></button><button className="icon class-actions" aria-label={t('管理课堂：{title}',{title:l.title})} disabled={recording||saving||starting||busy} onClick={e=>{const r=e.currentTarget.getBoundingClientRect();setMenuPosition({left:Math.min(r.left,window.innerWidth-300),top:Math.max(8,Math.min(r.bottom+4,window.innerHeight-270))});setManagedLesson(l);setTitleDraft(l.title);}}><MoreHorizontal size={17}/></button></div>):<p className="sidebar-empty">{t("开始一堂课，")}<br/>{t("文字和问题会留在这里。")}</p>}</nav>
      <div className="sidebar-bottom"><div className="profile"><button className="profile-entry" aria-label={t(personal?"打开设置":"打开账号")} aria-haspopup="dialog" aria-expanded={personal?!!personalPanel:!!accountAnchor} title={personal?t("设置"):me.email} onClick={e=>{setSettings(false);if(personal)setPersonalPanel(e.currentTarget);else setAccountAnchor(e.currentTarget);}}><span className="avatar">{personal?<Settings size={17}/>:me.email[0]}</span><strong>{personal?t("设置"):me.email}</strong><ChevronRight size={16}/></button></div></div>
    </aside>
    {collapsed&&<div className="sidebar-rail"><button className="icon" aria-label={t("展开课堂列表")} onClick={()=>setCollapsed(false)}><PanelLeftOpen size={20}/></button><button className="icon" aria-label={t("新建课堂")} onClick={createLesson}><Plus size={20}/></button><div className="sidebar-rail-bottom"><button className="icon" aria-label={t(personal?"打开设置":"打开账号")} title={t(personal?"设置":"账号")} aria-haspopup="dialog" aria-expanded={personal?!!personalPanel:!!accountAnchor} onClick={e=>{setSettings(false);if(personal)setPersonalPanel(e.currentTarget);else setAccountAnchor(e.currentTarget);}}>{personal?<Settings size={19}/>:<UserRound size={19}/>}</button></div></div>}
    <main className="main-workspace">
      <div className="classroom-workspace" ref={workspace} style={{'--split':split}}>
          <section className="transcript-panel">{canConfigureApi&&(!config.asrReady||!config.llmReady)&&<div className="api-setup-prompt"><span>{t("配置转写和问答后即可使用 AI 功能，录音仍可保存。")}</span><button className="text-button" onClick={()=>setApiSettings(true)}>{t("配置转写和问答")}<ArrowRight size={14}/></button></div>}<div className="panel-heading"><button className="icon mobile-only" aria-label={t("打开课堂列表")} onClick={()=>setSidebar(true)}><Menu size={18}/></button><div className="panel-title"><h2><FileText size={17}/>{t("课堂转写")}</h2><span className="panel-subtitle" title={lesson.id?lesson.title:defaultLessonTitle()}>{lesson.id?lesson.title:defaultLessonTitle()}</span>{lesson.expires_at&&Date.parse(lesson.expires_at)-Date.now()<=7*86400000&&<span className="expiry-notice" role="status">{Date.parse(lesson.expires_at)-Date.now()<=86400000?'课堂将在1天内到期，请导出':'课堂将在7天内到期，请导出'}</span>}</div>{lesson.segments.some(row=>row.text?.trim())&&<button className="icon transcript-export" aria-label={t("导出转写（TXT）")} title={t("导出转写（TXT）")} onClick={()=>{try{downloadTranscript(lesson);}catch{setNotice("导出失败，请重试。");}}}><Download size={16}/></button>}{config.jevEnabled&&<ImportanceToggle value={importance} disabled={starting} onSettings={()=>setSettings(true)}/>}</div>
            {config.jevEnabled&&<ImportanceDetails value={importance} hasSegments={lesson.segments.some(s=>s.final)}/>}
            {(trialUsage?.trialCapacityReached||status.trialCapacityReached||(trialUsage?.period==='lifetime'&&trialUsage.remainingSeconds===0))&&!trialDismissed&&<aside className="trial-ended" aria-label={t('转写体验已用完')}><button type="button" className="trial-ended-close" aria-label={t('关闭提示')} onClick={()=>setTrialDismissed(true)}>×</button><p>{t(trialUsage?.trialCapacityReached||status.trialCapacityReached?'试用人数太多了，本站转写体验暂不可用。请自行部署即问，录音仍可保存，已有内容仍可回放、下载和提问。':'1 小时转写体验已用完。录音仍可保存，已有内容仍可回放和提问。想继续转写，可自行部署即问。')}</p><DeploymentGuide/></aside>}
            <div className="transcript-scroll" ref={transcript} onPointerDown={()=>{setPendingQuotes([]);setSelectionAction(null);}} onMouseUp={captureSelection} onKeyUp={captureSelection} onTouchEnd={captureSelection} onScroll={e=>{const el=e.currentTarget;setFollow(nearTranscriptBottom(el));setPendingQuotes([]);setSelectionAction(null);}}>
              {!lesson.segments.length?<div className="panel-empty workspace-empty"><div className="workspace-empty-content"><span className="workspace-empty-symbol" aria-hidden="true"><AudioLines size={32} strokeWidth={1.5}/></span><h3>{recording?t('正在录音'):ready.length?t('录音已存'):t('记录课堂')}</h3><p>{recording?(recorder.current?.asrReady?t('识别到的讲解会显示在这里'):t('转写尚未连接，录音仍会保存')):ready.length?t('暂无转写，可在下方回放录音'):config.asrReady?t('点击下方录音，讲解实时转成文字'):t('可先录音，配置转写后可实时查看文字')}</p></div></div>:transcriptGroups.map(g=><article className="transcript-line" key={g.id}><button className="timestamp" onClick={()=>seek(g.start_ms)} title={t("从这里回放")}>{time(g.start_ms)}</button><p>{g.segments.map(s=>{const questions=s.final?detectedQuestions.filter(q=>q.segmentId===s.id&&s.text.includes(q.question)):[];return <React.Fragment key={s.id}><span data-segment-id={s.id} data-start-ms={s.start_ms} className={`transcript-sentence ${importance.band(s)} ${!conversation&&selected.some(q=>q.id===s.id)?'selected':''} ${playId&&playMs>=s.start_ms&&playMs<s.end_ms?'current':''}`}><MarkedQuestions text={s.text} questions={questions}/></span>{!s.final&&<span className="partial-indicator">{t("识别中")}</span>}{' '}</React.Fragment>;})}</p></article>)}
            </div>
            {!follow&&<button className="back-live" onClick={()=>setFollow(true)}>{t("回到最新")}<ArrowRight size={13}/></button>}
            {!recording&&saveError&&<div className="pending-upload" role="status"><span>{translateMessage(saveError)}</span>{pending>0&&<button className="text-button" onClick={exportUnsynced} disabled={saving}>导出待同步分段</button>}<button className="text-button" onClick={()=>pendingImport.current?.click()} disabled={saving}>导入分段备份</button></div>}
            {!recording&&clock===0&&<p className="mobile-recording-note">{t('录音时保持页面前台，锁屏可能中断。')}</p>}
            <div className="audio-player"><div className="record-controls"><span className={`record-time ${recording?'live':''}`}><span className="record-dot"/>{time(clock)}</span><button className={recording?'pause-button':'primary'} disabled={saving||starting} onClick={toggleRecording}>{saving?<LoaderCircle size={17} className="spin"/>:recording?<Pause size={17}/>:<Mic size={17}/>}<span>{starting?t('正在启动'):saving?t('正在暂停'):recording?t('暂停录音'):clock>0?t('继续录音'):t('开始录音')}</span></button></div><button className="play-button" aria-label={playing?t('暂停回放'):t('播放录音')} disabled={recording||!ready.length} onClick={()=>{if(!playId)seek(0);else if(playing)audio.current.pause();else {if(audio.current.ended)seek(ready[0].offset_ms);else {if(audio.current.error)audio.current.load();audio.current.play().catch(()=>setNotice('无法播放录音，请重试。'));}}}}>{playing?<Pause size={16}/>:<Play size={16}/>}</button><div className="audio-progress"><div><span>{time(playMs)}</span><span>{time(duration)}</span></div><input aria-label={t("录音播放位置")} type="range" min="0" max={Math.max(duration,1)} value={Math.min(playMs,duration)} disabled={recording||!ready.length} onChange={e=>seek(Number(e.target.value))}/></div><button className="speed" onClick={()=>{const next=speed===2?1:speed+.25;setSpeed(next);if(audio.current)audio.current.playbackRate=next;}}>{speed}×</button></div>
            <div className="save-status"><input ref={pendingImport} type="file" accept="application/json,.json" hidden onChange={importUnsynced}/>{recording&&<meter aria-label={t("麦克风输入音量")} min="0" max="1" value={status.inputLevel||0}/>}{(recording||saveMessage)&&<i className={recording?'capture-dot':preparingPlayback||pending?'saving-dot':'saved-dot'} aria-hidden="true"/>}<span role="status">{translateMessage(recording?(status.asr&&status.asr!=='实时转写已连接'?status.asr:status.capture):saveMessage)}</span>{recording&&!recorder.current?.asrReady&&!recorder.current?.asrQuotaExhausted&&config.asrReady&&<button onClick={()=>recorder.current.connectASR()}>{t("重连转写")}</button>}</div>
            {!recording&&recoveryEnabled&&transcriptionRows.map(row=><div className="save-status" key={row.id}><span role="status">录音 {time(row.offset_ms)} · {row.transcription_status==='queued'?'补转写排队中':row.transcription_status==='running'?`正在补转写${row.transcription_processed_ms>0?` · ${time(row.transcription_processed_ms)}`:''}`:['failed','blocked'].includes(row.transcription_status)?`补转写未完成：${row.transcription_error||'请稍后重试'}`:!row.transcription_status||row.transcription_status==='idle'?'暂无转写':'缺失文字待补转写'}</span>{!['queued','running'].includes(row.transcription_status)&&<button disabled={saving||!!transcribing} onClick={()=>retryTranscription(row)}>{transcribing===row.id?'正在提交…':['failed','blocked'].includes(row.transcription_status)?'重试补转写':'补转写'}</button>}</div>)}
            {!recording&&lesson.recordings.some(row=>row.transcription_status==='completed')&&!transcriptionRows.length&&<div className="save-status"><span role="status">补转写已完成</span></div>}
          </section>
          <div className="panel-resizer" role="separator" aria-label={t("调整转写与聊天宽度")} aria-orientation="vertical" title={t("拖动调整宽度，双击恢复等宽")} onDoubleClick={()=>setSplit(50)} aria-valuemin={30} aria-valuemax={70} aria-valuenow={Math.round(split)} tabIndex={0} onPointerDown={e=>{e.preventDefault();e.currentTarget.setPointerCapture(e.pointerId);}} onPointerMove={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId))resizePanels(e.clientX);}} onPointerUp={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId))e.currentTarget.releasePointerCapture(e.pointerId);}} onKeyDown={e=>{if(['ArrowLeft','ArrowRight','Home','End','Enter'].includes(e.key)){e.preventDefault();setSplit(v=>e.key==='Enter'?50:e.key==='Home'?30:e.key==='End'?70:Math.max(30,Math.min(70,v+(e.key==='ArrowLeft'?-2:2))));}}}/>
           <section className="chat-panel"><div className="panel-heading chat-heading"><h2><MessageCircle size={17}/>{t("问答")}</h2><button className="icon mobile-chat-tools" aria-label={t("对话记录与引用")} onClick={()=>setChatMenuOpen(true)}><MoreHorizontal size={18}/></button>{lesson.conversations.length>0&&<div className="question-list" onMouseEnter={()=>setQuestionListOpen(true)} onMouseLeave={()=>setQuestionListOpen(false)} onFocus={()=>setQuestionListOpen(true)} onBlur={e=>{if(!e.currentTarget.contains(e.relatedTarget))setQuestionListOpen(false);}} onKeyDown={e=>{if(e.key==='Escape'){setQuestionListOpen(false);e.currentTarget.querySelector('.question-list-trigger')?.focus();}}}><button className="new-question question-list-trigger" aria-expanded={questionListOpen} aria-controls="question-list-popup" onClick={()=>setQuestionListOpen(true)}>{t("问题列表")}<span>{lesson.conversations.length}</span></button>{questionListOpen&&<div className="question-list-popup" id="question-list-popup" aria-label={t("问题列表")}>{lesson.conversations.map(c=><button key={c.id} title={`${time(c.anchor_ms)} · ${c.title}`} className={conversation?.id===c.id?'chosen':''} aria-current={conversation?.id===c.id?'true':undefined} disabled={busy} onClick={()=>{setQuestionListOpen(false);openConversation(c.id);}}><span>{c.title}</span><small>{time(c.anchor_ms)}</small></button>)}</div>}</div>}<button className="new-question" disabled={busy} onClick={()=>newQuestion()}><Plus size={15}/>{t("新问题")}</button></div>
            {teacherPrompt&&<div className="teacher-question-card" role="status"><div><strong>{t("识别到课堂提问")}</strong><button className="icon" aria-label={t("忽略这道课堂提问")} onClick={()=>setDismissedQuestions(old=>[...old,teacherPrompt.id])}><X size={16}/></button></div><p>{teacherPrompt.question}</p><button className="new-question" disabled={busy} onClick={answerTeacherQuestion}>{t("回答老师的问题")}<ArrowRight size={15}/></button></div>}
            {conversation?<div className="messages">{conversation.messages.map(m=><div key={m.id} className={`message ${m.role}`}><div className="message-label">{m.role==='assistant'?<><img className="mini-mark" src="/favicon.svg" alt=""/>{t("即问")}<span className="ai-disclosure">AI 生成 · 请核对</span></>:<>{t("你")}</>}{m.status==='stopped'&&<span className="failed-label">{t("已停止")}</span>}{m.status==='failed'&&<span className="failed-label">{t("回答未完成")}</span>}</div>{editing===m.id?<form className="message-edit" onSubmit={e=>{e.preventDefault();send(editDraft,m.id);}}><textarea aria-label={t("修改原提问")} value={editDraft} maxLength={4000} autoFocus onChange={e=>setEditDraft(e.target.value)} disabled={busy}/><div><button type="button" className="text-button" disabled={busy} onClick={()=>setEditing(null)}>{t("取消")}</button><button className="primary" disabled={busy||!editDraft.trim()}>{t("发送")}</button></div></form>:<><div className="message-body"><MessageText content={m.content}/>{m.status==='streaming'&&!m.content&&<span className="thinking"><i/><i/><i/></span>}</div><div className="message-actions">{m.role==='user'?<button className="icon" aria-label={t("修改提问")} title={t("修改提问")} disabled={busy} onClick={()=>{setEditing(m.id);setEditDraft(m.content);}}><Pencil size={15}/></button>:m.status!=='streaming'&&m.content&&<button className="icon" aria-label={copied===m.id?t('已复制'):t('复制回答')} title={copied===m.id?t('已复制'):t('复制回答')} onClick={()=>copyAnswer(m)}>{copied===m.id?<Check size={15}/>:<Copy size={15}/>}</button>}</div></>}</div>)}<div ref={messagesEnd}/></div>:<div className="chat-empty question-empty workspace-empty">{!busy&&<div className="workspace-empty-content"><span className="workspace-empty-symbol" aria-hidden="true"><MessageCircle size={32} strokeWidth={1.5}/></span><h3>{t("随时提问")}</h3><p>{lesson.segments.length?t('选中一段讲解，或直接输入问题'):!lesson.id?t('先开始录音，再输入问题'):t('暂无课堂转写，可输入一般问题')}</p></div>}</div>}
            <HelpControl lessonId={lesson.id} anchorMs={lesson.segments.reduce((ms,s)=>Math.max(ms,s.end_ms),clock)} available={config.llmReady} onCreated={helpCreated}/>
            <div className="composer-area">
              {selected.length>0&&!conversation&&<div className="quote-list" aria-label={t("已添加的引用")}>{selected.map((q,i)=><div className="selected-context" key={q.id+':'+q.text}><span>{t('引用 {count}',{count:i+1})} · {time(q.start_ms)}</span><p>{q.text}</p><button className="icon" aria-label={t('移除引用 {count}',{count:i+1})} onClick={()=>{const next=selected.filter((_,j)=>j!==i);setSelected(next);setAnchor(next[0]?.start_ms??null);}}><X size={14}/></button></div>)}</div>}
              <div className="composer-shortcuts"><button type="button" className="explain-shortcut" disabled={busy||!lesson.id||!lesson.segments.some(s=>s.text?.trim())} onClick={explainClassroom}><BookOpen size={14} aria-hidden="true"/>{t(selected.length&&!conversation?'解释所选内容':'解释当前内容')}</button></div>
              <div className="composer"><textarea ref={questionInput} aria-label={t("输入课堂问题")} placeholder={t("输入问题…")} value={draft} maxLength={4000} onChange={e=>{setDraft(e.target.value);if(!conversation&&anchor===null)setAnchor(questionAnchor(lesson.segments,clock,playId?playMs:null));if(!e.target.value&&!selected.length)setAnchor(null);}} onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing){e.preventDefault();if(!sendLock.current)send();}}}/><div className="composer-bottom"><button className="send" aria-label={busy?t('停止回答'):t('发送问题')} disabled={busy?stopping||!conversation?.messages.some(m=>m.status==='streaming'):!draft.trim()} onClick={busy?stopAnswer:()=>send()}>{busy?<Square size={16} fill="currentColor"/>:<ArrowUp size={20}/>}</button></div></div>
            </div>
          </section>
        </div>
    </main>
    {notice&&<div className="toast" role="status"><span>{translateMessage(notice)}</span><button className="icon" aria-label={t("关闭提示")} onClick={()=>setNotice('')}><X size={16}/></button></div>}
    {pendingQuotes.length>0&&selectionAction&&<div className="selection-popover" style={selectionAction}><button className="new-question" disabled={busy} onPointerDown={e=>e.preventDefault()} onClick={addQuotes}>{conversation?t('引用到新问题'):selected.length?t('添加到引用'):t('就此提问')}<ArrowRight size={14}/></button></div>}
    {apiSettings&&canConfigureApi&&<ApiConfigDialog Modal={Modal} me={me} locked={recording||saving||starting||busy} onSaved={setConfig} onClose={()=>setApiSettings(false)}/>}
    {settings&&<SettingsDialog Modal={Modal} jevEnabled={config.jevEnabled} deviceId={deviceId} setDeviceId={setDeviceId} devices={devices} setDevices={setDevices} recording={recording} saving={saving} starting={starting} inputDevice={status.inputDevice} onApiConfig={canConfigureApi?()=>{setSettings(false);setApiSettings(true);}:undefined} onClose={()=>setSettings(false)}/>}
    {personalPanel&&<PersonalSettings Modal={Modal} anchor={personalPanel} onClose={()=>setPersonalPanel(null)} me={me} locked={recording||saving||starting||busy} onSaved={setConfig} settingsProps={{jevEnabled:config.jevEnabled,deviceId,setDeviceId,devices,setDevices,recording,saving,starting,inputDevice:status.inputDevice}}/>}
    {!personal&&accountAnchor&&<AccountDialog Modal={Modal} me={me} legal={config.legal} onAccountDeleted={accountDeleted} anchor={accountAnchor} recording={recording} saving={saving} starting={starting} busy={busy} onClose={()=>setAccountAnchor(null)} settingsProps={{jevEnabled:config.jevEnabled,deviceId,setDeviceId,devices,setDevices,recording,saving,starting,inputDevice:status.inputDevice}} onApiConfig={canConfigureApi?()=>{setAccountAnchor(null);setSidebar(false);setApiSettings(true);}:undefined} onLogout={logout}/>}
    {chatMenuOpen&&<Modal title={t("对话记录")} onClose={()=>setChatMenuOpen(false)}>{conversation&&<button className="text-button" onClick={()=>{setChatMenuOpen(false);setContextOpen(true);}}>{t("查看本次课堂引用")}</button>}<div className="chat-history">{lesson.conversations.length?lesson.conversations.map(c=><button key={c.id} aria-current={conversation?.id===c.id?'true':undefined} disabled={busy} onClick={()=>{openConversation(c.id);setChatMenuOpen(false);}}>{c.title}</button>):<p className="muted">{t("暂无对话")}</p>}</div></Modal>}
    {contextOpen&&conversation&&<Modal title={t("本对话的课堂背景")} onClose={()=>setContextOpen(false)}><p className="modal-intro">{t("追问围绕这个位置的课堂展开；“刚刚讲了什么”也指这里。")}</p><div className="snapshot-list">{conversation.snapshot.quotes?.length>0&&<><strong>{t("提问引用")}</strong>{conversation.snapshot.quotes.map((q,i)=><div key={i}><span>{time(q.startMs)}</span><p>{q.text}</p></div>)}</>}{conversation.snapshot.segments.length?conversation.snapshot.segments.map(s=><div key={s.id}><span>{time(s.startMs)} {!s.final&&t('· 未定稿')}</span><p>{s.text}</p></div>):<p>{t("这个位置暂时没有可用转写。可选中左侧原文新建问题；本对话下次提问时会重新检查这个位置。")}</p>}</div></Modal>}
    {managedLesson&&!deleteOpen&&<Modal title={t("编辑课堂")} position={menuPosition} onClose={()=>setManagedLesson(null)}><form onSubmit={async e=>{e.preventDefault();try{await api(`/lessons/${managedLesson.id}`,{method:'PATCH',body:{title:titleDraft}});await refreshLesson(managedLesson.id);setManagedLesson(null);}catch(e){setNotice(e.message);}}}><label className="manage-label">{t("课堂名称")}<input className="form-input" aria-label={t("课堂名称")} value={titleDraft} onChange={e=>setTitleDraft(e.target.value)} maxLength={80} autoFocus/></label><div className="manage-actions"><button className="text-button delete-class" type="button" onClick={()=>setDeleteOpen(true)}><Trash2 size={15}/>{t("删除课堂")}</button><button className="primary" type="submit">{t("保存名称")}</button></div></form></Modal>}
    {deleteOpen&&<Modal title={t("删除这堂课？")} position={menuPosition} onClose={()=>setDeleteOpen(false)}><p className="modal-intro">{t("这堂课的录音、转写和所有对话会一并删除。")}</p><button className="danger" onClick={async()=>{try{const result=await api(`/lessons/${managedLesson.id}`,{method:'DELETE'});await clearPending(me.id,result.recordingIds);setPending(await pendingCount(me.id));if(lesson?.id===managedLesson.id)resetToDraft();setDeleteOpen(false);setManagedLesson(null);await list();}catch(e){setNotice(e.message);}}}>{t("删除课堂")}</button></Modal>}
    <audio ref={audio} src={playId?`/api/recordings/${playId}/audio?format=mp3`:undefined} onLoadedMetadata={()=>{audio.current.currentTime=playTarget.current;audio.current.playbackRate=speed;audio.current.play().catch(()=>setNotice('浏览器未开始播放，请点击播放按钮重试。'));}} onPlay={()=>setPlaying(true)} onPause={()=>setPlaying(false)} onTimeUpdate={()=>{const r=ready.find(r=>r.id===playId);if(r)setPlayMs(r.offset_ms+audio.current.currentTime*1000);}} onEnded={()=>{const index=ready.findIndex(r=>r.id===playId);if(ready[index+1])seek(ready[index+1].offset_ms);else setPlaying(false);}} onError={()=>{if(playId)setNotice('录音暂时无法播放，请检查网络后重试。');}}/>
  </div>;
}

function Modal({title,onClose,children,position,className='',overlayClassName=''}){const box=useRef(null);useEffect(()=>{const previous=document.activeElement;const el=box.current;el.focus();const listener=e=>{if(e.key==='Escape')onClose();if(e.key==='Tab'){const items=[...el.querySelectorAll('button,input,textarea,select,a[href],summary')].filter(x=>!x.disabled&&x.getClientRects().length);const first=items[0],last=items.at(-1);if(e.shiftKey&&(document.activeElement===first||document.activeElement===el)){e.preventDefault();last?.focus();}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first?.focus();}}};document.addEventListener('keydown',listener);return()=>{document.removeEventListener('keydown',listener);previous?.focus();};},[]);return <div className={`modal-overlay ${position?'anchored-overlay':''} ${overlayClassName}`} onClick={onClose}><section ref={box} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title} className={`modal ${className}`} style={position?{position:'fixed',width:280,...position}:undefined} onClick={e=>e.stopPropagation()}><div className="modal-heading"><h2>{title}</h2><button className="icon" aria-label={t("关闭窗口")} onClick={onClose}><X size={20}/></button></div><div className="modal-body">{children}</div></section></div>}
createRoot(document.getElementById('root')).render(<App/>);
