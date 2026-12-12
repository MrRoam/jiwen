import {snapshotContext,modelMessages,resolveContext} from './context.js';

export function registerConversations(app,{db,lesson,conversation,chatBusy,chatControllers,reserveRequest,answerRouter,id,now}){
  const all=(sql,...args)=>db.prepare(sql).all(...args);
  const run=(sql,...args)=>db.prepare(sql).run(...args);
  app.post('/api/lessons/:lessonId/conversations',(req,res)=>{
    const row=lesson(req,res);if(!row)return;
    const anchor=Number(req.body.anchorMs);if(!Number.isFinite(anchor)||anchor<0||anchor>86400000)return res.status(400).json({error:'课堂时间无效。'});
    const segments=all('SELECT * FROM segments WHERE lesson_id=? ORDER BY start_ms',row.id);
    const selected=req.body.selectedId||null;if(selected&&!segments.some(s=>s.id===selected))return res.status(400).json({error:'所选转写不属于此课堂。'});
    const quotes=req.body.quotes??[];
    if(!Array.isArray(quotes)||quotes.length>20||quotes.some(q=>!q||typeof q.text!=='string'||!q.text.trim()||!segments.some(s=>s.id===q.id&&s.text.includes(q.text)))||quotes.reduce((n,q)=>n+q.text.length,0)>6000)return res.status(400).json({error:'引用无效或过长，请重新选择（最多 20 处、6000 字）。'});
    const verified=quotes.map(q=>{const s=segments.find(s=>s.id===q.id);return {id:s.id,text:q.text,startMs:s.start_ms,endMs:s.end_ms};});
    const snapshot=snapshotContext(segments,verified[0]?.startMs??anchor,selected,verified),cid=id();run('INSERT INTO conversations VALUES(?,?,?,?,?,?)',cid,row.id,String(req.body.title||'新问题').slice(0,60),snapshot.anchorMs,JSON.stringify(snapshot),now());res.json({id:cid,snapshot});
  });
  function classroomContext(row,history){
    const {frozen,...snapshot}=JSON.parse(row.snapshot);
    if(frozen||snapshot.segments.length||history.length)return snapshot;
    return resolveContext(snapshot,all('SELECT * FROM segments WHERE lesson_id=? ORDER BY start_ms',row.lesson_id));
  }
  function persisted(snapshot){
    return JSON.stringify(snapshot.segments.length?snapshot:{...snapshot,frozen:true});
  }
  function transaction(work){
    db.exec('BEGIN IMMEDIATE');
    try{work();db.exec('COMMIT');}
    catch(error){db.exec('ROLLBACK');throw error;}
  }
  app.get('/api/conversations/:conversationId',(req,res)=>{
    const row=conversation(req,res);if(!row)return;
    const messages=all('SELECT * FROM messages WHERE conversation_id=? ORDER BY rowid',row.id);
    res.json({...row,snapshot:classroomContext(row,messages),messages});
  });
  // 编辑问题创建独立分支，保留原对话及其后续回答。
  app.post('/api/conversations/:conversationId/fork',(req,res)=>{
    const row=conversation(req,res);if(!row)return;
    if(chatBusy.has(row.id))return res.status(409).json({error:'请先停止当前回答。'});
    const history=all('SELECT * FROM messages WHERE conversation_id=? ORDER BY rowid',row.id);
    const index=history.findIndex(m=>m.id===req.body.messageId&&m.role==='user');
    if(index<0)return res.status(400).json({error:'找不到要修改的问题。'});
    const title=String(req.body.title||'').trim();if(!title||title.length>4000)return res.status(400).json({error:'问题需为 1～4000 字。'});
    const cid=id();
    transaction(()=>{
      run('INSERT INTO conversations VALUES(?,?,?,?,?,?)',cid,row.lesson_id,title.slice(0,60),row.anchor_ms,persisted(classroomContext(row,history)),now());
      for(const m of history.slice(0,index))run('INSERT INTO messages VALUES(?,?,?,?,?,?)',id(),cid,m.role,m.content,m.status,m.created_at);
    });
    res.json({id:cid});
  });
  app.post('/api/conversations/:conversationId/stop',(req,res)=>{
    const row=conversation(req,res);if(!row)return;
    const task=chatControllers.get(row.id);if(task){task.stopped=true;task.controller.abort();}
    res.json({ok:true});
  });
  app.post('/api/conversations/:conversationId/messages',async(req,res)=>{
    const row=conversation(req,res);if(!row)return;
    if(!answerRouter.ready)return res.status(503).json({error:'问答服务尚未配置，请在侧栏「API 配置」中保存并测试。'});
    const content=String(req.body.content||'').trim();if(!content||content.length>4000)return res.status(400).json({error:'问题需为 1～4000 字。'});
    if(chatBusy.has(row.id))return res.status(409).json({error:'这段对话正在回答，请稍候。'});
    const history=all('SELECT * FROM messages WHERE conversation_id=? ORDER BY rowid',row.id);if(history.reduce((n,m)=>n+m.content.length,0)>48000)return res.status(400).json({error:'这段对话已较长，请新建问题继续。'});
    chatBusy.add(row.id);
    const waiting=new AbortController();res.on('close',()=>{if(!res.writableEnded)waiting.abort();});
    const task={controller:waiting,stopped:false};chatControllers.set(row.id,task);
    let permit,timeout,committed=false;
    try{
      permit=await reserveRequest.acquire(req.user.id,waiting.signal);
      if(permit.error)return res.status(429).json({error:permit.error});
      waiting.signal.throwIfAborted();
      const snapshot=classroomContext(row,history);
      const mid=id(),aid=id();
      transaction(()=>{
        if(!history.length)run('UPDATE conversations SET snapshot=? WHERE id=?',persisted(snapshot),row.id);
        run('INSERT INTO messages VALUES(?,?,?,?,?,?)',mid,row.id,'user',content,'complete',now());
        run('INSERT INTO messages VALUES(?,?,?,?,?,?)',aid,row.id,'assistant','','streaming',now());
      });
      committed=true;
      const controller=waiting;
      let answer='';
      try{
        res.setHeader('Content-Type','text/event-stream');
        res.setHeader('X-Accel-Buffering','no');
        res.flushHeaders();
        timeout=setTimeout(()=>controller.abort(),90000);
        emit({type:'started',userId:mid,assistantId:aid,snapshot});
        await answerRouter.answer({
          userId:req.user.id,permit,
          messages:modelMessages(snapshot,[...history,{role:'user',content,status:'complete'}],req.body.locale),
          signal:controller.signal,onText:text=>{
            if(Buffer.byteLength(answer)+Buffer.byteLength(text)>64*1024){
              controller.abort();throw new Error('回答过长，已保存收到的内容。');
            }
            answer+=text;emit({type:'delta',text});
          }
        });
        controller.signal.throwIfAborted();
        if(!answer)throw new Error('问答服务没有返回内容，请重试。');
        run("UPDATE messages SET content=?,status='complete' WHERE id=?",answer,aid);
        emit({type:'done'});
      }catch(error){
        run("UPDATE messages SET content=?,status=? WHERE id=?",answer,task.stopped?'stopped':'failed',aid);
        if(task.stopped)emit({type:'done',stopped:true});
        else emit({type:'error',error:error.name==='AbortError'?'回答中断或超时，已保存收到的内容。':error.message});
      }
      function emit(value){if(!res.destroyed)res.write('data: '+JSON.stringify(value)+'\n\n');}
    }catch(error){
      if(!committed)permit?.cancelBeforeDispatch?.();
      if(!waiting.signal.aborted)throw error;
      if(!res.destroyed)res.end();
    }finally{
      clearTimeout(timeout);
      permit?.release();
      chatBusy.delete(row.id);
      chatControllers.delete(row.id);
      if(res.headersSent&&!res.writableEnded)res.end();
    }
  });
}
