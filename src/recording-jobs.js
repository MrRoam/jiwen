// 保存“已停止采集”的事实和完整分段数，页面重新打开后也能继续完成保存。
let databasePromise;
const memory=new Map();
const unsaved=new Set();
export const volatileStoppedCount=userId=>[...memory.values()].filter(row=>row.userId===userId&&unsaved.has(row.key)).length;
function database(){
  if(!databasePromise)databasePromise=new Promise((resolve,reject)=>{
    const request=indexedDB.open('jiwen-recording-jobs',1);
    request.onupgradeneeded=()=>request.result.createObjectStore('recordings',{keyPath:'key'});
    request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);
  }).catch(error=>{databasePromise=undefined;throw error;});
  return databasePromise;
}
async function write(action){
  const db=await database();
  await new Promise((resolve,reject)=>{const tx=db.transaction('recordings','readwrite');tx.oncomplete=resolve;tx.onerror=tx.onabort=()=>reject(tx.error);action(tx.objectStore('recordings'));});
}
export async function rememberStopped(recording){
  const value={...recording,key:recording.recordingId};memory.set(value.key,value);unsaved.add(value.key);
  try{await write(store=>store.put(value));unsaved.delete(value.key);}catch(cause){throw new Error('录音结束信息暂未保存到浏览器，请保留当前页面，系统会继续尝试同步。',{cause});}
}
export async function stoppedRecordings(userId){
  let persisted;
  try{
    const db=await database();
    persisted=await new Promise((resolve,reject)=>{const tx=db.transaction('recordings'),request=tx.objectStore('recordings').getAll();request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);tx.onabort=()=>reject(tx.error);});
  }catch(error){if(![...memory.values()].some(row=>row.userId===userId))throw error;persisted=[];}
  const jobs=new Map(persisted.filter(row=>row.userId===userId).map(row=>[row.key,row]));
  for(const row of memory.values())if(row.userId===userId)jobs.set(row.key,row);
  return [...jobs.values()];
}
export async function forgetStopped(userId,recordingIds){
  const targets=recordingIds===undefined?null:new Set(recordingIds);
  if(targets?.size===0)return;
  for(const row of await stoppedRecordings(userId))if(!targets||targets.has(row.recordingId)){
    await write(store=>store.delete(row.key));memory.delete(row.key);unsaved.delete(row.key);
  }
}
