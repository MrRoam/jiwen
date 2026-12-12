import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createRecordingSaver} from '../server/recording-save.js';

const settled=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(t){
  const db=new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE recordings(id TEXT PRIMARY KEY,status TEXT,expected_chunks INTEGER,save_error TEXT DEFAULT '',save_retry_at INTEGER DEFAULT 0,created_at TEXT);
    CREATE TABLE chunks(recording_id TEXT,seq INTEGER);`);
  t.after(()=>db.close());
  function recording(id,{expected=1,chunks=expected,status='interrupted'}={}){
    db.prepare('INSERT INTO recordings(id,status,expected_chunks,created_at) VALUES(?,?,?,?)').run(id,status,expected,id);
    for(let seq=0;seq<chunks;seq++)db.prepare('INSERT INTO chunks VALUES(?,?)').run(id,seq);
  }
  return {db,recording};
}

test('失败任务持久记录错误并延后重试，其他完整录音继续处理，缺段和活跃录音不提前结束',async t=>{
  const {db,recording}=fixture(t);let at=1000,failed=true;const calls=[];
  recording('a');recording('b');recording('missing',{expected:2,chunks:1});recording('active',{status:'recording'});recording('unknown',{expected:0,chunks:1});recording('busy');
  const saver=createRecordingSaver({db,now:()=>at,retryMs:30000,isBusy:id=>id==='busy',save:async row=>{
    calls.push(row.id);if(row.id==='a'&&failed)throw new Error('临时转换失败');
    db.prepare("UPDATE recordings SET status='ready' WHERE id=?").run(row.id);
  }});t.after(()=>saver.close());
  saver.notify();saver.notify();await settled();assert.deepEqual(calls,['a','b']);
  assert.equal(db.prepare("SELECT save_error FROM recordings WHERE id='a'").get().save_error,'临时转换失败');
  assert.equal(db.prepare("SELECT save_retry_at FROM recordings WHERE id='a'").get().save_retry_at,31000);
  failed=false;at=30999;saver.notify();await settled();assert.deepEqual(calls,['a','b']);
  at=31000;saver.notify();await settled();assert.deepEqual(calls,['a','b','a']);
});

test('同一录音只运行一次，关闭时等待已接管任务且不启动其他任务',async t=>{
  const {db,recording}=fixture(t);recording('a');recording('b');
  let release;const calls=[];
  const saver=createRecordingSaver({db,save:async row=>{calls.push(row.id);await new Promise(resolve=>{release=resolve;});}});
  t.after(()=>saver.close());await settled();saver.notify();saver.notify();await settled();assert.deepEqual(calls,['a']);
  let closed=false;const closing=saver.close().then(()=>{closed=true;});await settled();assert.equal(closed,false);
  release();await closing;assert.equal(closed,true);assert.deepEqual(calls,['a']);
});
