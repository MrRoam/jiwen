// 结束信息和分段都落盘后，后端独立生成回放；浏览器断开不影响任务。
export function createRecordingSaver({db,save,isBusy=()=>false,canRun=()=>true,pollMs=10000,retryMs=30000,now=Date.now}){
  let closed=false,scheduled=false,job;
  const pending=db.prepare(`SELECT r.* FROM recordings r
    WHERE r.status='interrupted' AND r.expected_chunks>0 AND r.save_retry_at<=?
      AND (SELECT COUNT(*) FROM chunks c WHERE c.recording_id=r.id)=r.expected_chunks
    ORDER BY r.created_at,r.id`);
  function notify(){
    if(closed||scheduled)return;
    scheduled=true;
    queueMicrotask(()=>{
      scheduled=false;
      if(closed||job||!canRun())return;
      const row=pending.all(now()).find(row=>!isBusy(row.id));
      if(!row)return;
      job=Promise.resolve().then(()=>save(row,row.expected_chunks)).catch(error=>{
        db.prepare("UPDATE recordings SET status='interrupted',save_error=?,save_retry_at=? WHERE id=?")
          .run(error.message||'回放处理失败，系统将自动重试。',now()+retryMs,row.id);
      }).finally(()=>{job=undefined;notify();});
    });
  }
  const timer=setInterval(notify,pollMs);timer.unref?.();notify();
  return {notify,async close(){closed=true;clearInterval(timer);await job;}};
}
