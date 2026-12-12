import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createASRCostBudget,trialCapacityMessage} from '../server/asr-cost-budget.js';
import {audioBudget} from '../server/audio-budget.js';
import {createCosts} from '../server/costs.js';
import {createLifecycle} from '../server/lifecycle.js';
import {deleteAccountRows} from '../server/account-data.js';

const pricing={model:'fun-asr-realtime',baseUrl:'wss://dashscope.aliyuncs.com/api-ws/v1/inference'};
const time=Date.parse('2026-10-13T03:00:00Z');
const pcm=seconds=>Buffer.alloc(seconds*32000);
function fixture(t,options={limitCny:200}){
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,email TEXT);CREATE TABLE lessons(id TEXT PRIMARY KEY,user_id TEXT);
    CREATE TABLE asr_usage(id TEXT PRIMARY KEY,user_id TEXT NOT NULL,seconds REAL NOT NULL,created_at TEXT NOT NULL);
    INSERT INTO users VALUES('a','a@example.test'),('b','b@example.test');`);
  const costs=createCosts(db),costBudget=createASRCostBudget(db,options);
  const budget=audioBudget(db,{perUser:1000000,globalDaily:1000000,costBudget});
  const open=(user,id,source=pricing,callback=()=>{})=>budget.open(user,id,(seconds,{day})=>{costs.recordAudio(id,{seconds,day,...source});callback();},source);
  return {db,costs,costBudget,budget,open};
}

test('200 元累计预算：最后两秒由所有连接共享，超额音频不发给供应商',t=>{
  const {db,costBudget,open}=fixture(t);db.exec('UPDATE asr_cost_total SET used_micros=199999340');
  const a=open('a','first'),b=open('b','second');let forwarded=0;
  assert.equal(a.send(pcm(1),()=>{forwarded++;return true;},time).accepted,true);
  assert.equal(b.send(pcm(.2),()=>{forwarded++;return true;},time).accepted,true);
  assert.equal(costBudget.usage(pricing).usedCny,200);
  // 同一秒已经预留；最后一秒的剩余音频不重复收费。
  assert.equal(b.send(pcm(.8),()=>{forwarded++;return true;},time).accepted,true);
  const rejected=a.send(pcm(1),()=>{forwarded++;return true;},time);
  assert.equal(rejected.code,'trial_capacity_reached');assert.equal(rejected.error,trialCapacityMessage);
  assert.equal(forwarded,3);assert.equal(costBudget.usage(pricing).remainingCny,0);
});

test('未发送音频不计费，额度/累计成本/明细共同回滚；供应商回报不重复收费',t=>{
  const {db,costBudget,budget,open}=fixture(t);let fail=true;
  const session=open('a','atomic',pricing,()=>{if(fail)throw Error('write-failed');});
  assert.equal(session.send(pcm(1),()=>false,time).accepted,false);
  assert.throws(()=>session.send(pcm(1),()=>true,time),/write-failed/);
  assert.equal(costBudget.usage(pricing).usedCny,0);assert.equal(budget.usage('a',time).usedSeconds,0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM cost_usage').get().n,0);
  fail=false;session.send(pcm(1),()=>true,time);session.onUsage(2,time);session.onUsage(2,time);
  assert.equal(costBudget.usage(pricing).usedCny,.00066);
});

test('跨日、注销、90 天清理和重启不返还累计预算，问答不扣转写预算',async t=>{
  const {db,costs,costBudget,open}=fixture(t,{limitCny:.00033});
  open('a','old').send(pcm(1),()=>true,time);
  costs.beginQuestion({name:'qwen',model:'qwen3.7-flash',baseUrl:'https://dashscope.aliyuncs.com'},time,{prompt_tokens:10000,completion_tokens:1000});
  deleteAccountRows(db,{id:'a',email:'a@example.test'});
  await createLifecycle(db,{now:()=>time+91*86400000}).run();
  assert.equal(db.prepare('SELECT COUNT(*) n FROM cost_usage').get().n,0);
  assert.equal(costBudget.usage(pricing).usedCny,.00033);
  const restarted=createASRCostBudget(db,{limitCny:.00033});
  assert.equal(restarted.check(1,pricing).code,'trial_capacity_reached');
  assert.equal(open('b','new').send(pcm(1),()=>{throw Error('must-not-forward');},time+92*86400000).accepted,false);
});

test('首次迁移混合历史成本、旧时长和匿名汇总；重复初始化不会重复计费',t=>{
  const {db,costs}=fixture(t);db.exec('DROP TABLE asr_cost_total');
  costs.recordAudio('cloud',{day:'2026-10-10',seconds:2,...pricing});
  costs.recordAudio('local',{day:'2026-10-10',seconds:3,local:true});
  costs.recordAudio('unknown',{day:'2026-10-10',seconds:1,model:'unknown'});
  db.exec("INSERT INTO asr_usage VALUES('old','a',7,'2026-10-10T00:00:00Z');INSERT INTO asr_global_usage VALUES('2026-10-10',8)");
  const costBudget=createASRCostBudget(db,{limitCny:200});
  assert.equal(costBudget.usage(pricing).usedCny,.00165); // 2 秒云端 + 1 秒未知 + 2 秒旧音频。
  assert.equal(createASRCostBudget(db,{limitCny:200}).usage(pricing).usedCny,.00165);
});

test('未知远程单价拒绝付费转写；显式单价可计费，本机转写及自部署不受金额限制',t=>{
  const {db,open,costBudget}=fixture(t,{limitCny:.00033});
  const unknown={model:'other',baseUrl:'https://provider.example.test'};
  assert.equal(open('a','unknown',unknown).send(pcm(1),()=>{throw Error('must-not-forward');},time).code,'asr_price_unavailable');
  open('a','paid').send(pcm(1),()=>true,time);
  assert.equal(open('a','local',{local:true}).send(pcm(1),()=>true,time).accepted,true);
  assert.equal(costBudget.usage(pricing).usedCny,.00033);
  const custom=createASRCostBudget(db,{limitCny:200,pricePerSecondCny:.001});assert.equal(custom.check(1,unknown),null);
  const deployment=createASRCostBudget(db);assert.equal(deployment.check(1000000,unknown),null);
  for(const invalid of [0,-1,NaN,Infinity])assert.throws(()=>createASRCostBudget(db,{limitCny:invalid}),/TRIAL_ASR_BUDGET_CNY/);
  for(const invalid of [0,-1,NaN,Infinity])assert.throws(()=>createASRCostBudget(db,{pricePerSecondCny:invalid}),/ASR_PRICE_PER_SECOND_CNY/);
});
