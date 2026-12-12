import {audioPrice} from './costs.js';

export const trialCapacityMessage='试用人数太多了，本站转写体验暂不可用。请自行部署即问，录音仍可保存，已有内容仍可回放、下载和提问。';
const micros=1_000_000;
const toMicros=value=>Math.ceil(value*micros-1e-7);
const historicalRate=audioPrice({model:'fun-asr-realtime',baseUrl:'wss://dashscope.aliyuncs.com'});

// 匿名累计金额独立于会清理的每日明细；不随注销、跨日或重启返还。
export function createASRCostBudget(db,{limitCny=null,pricePerSecondCny=null}={}){
  if(limitCny!==null&&(!Number.isFinite(limitCny)||limitCny<=0||!Number.isSafeInteger(toMicros(limitCny))))throw new Error('TRIAL_ASR_BUDGET_CNY 必须是有效的正数金额。');
  if(pricePerSecondCny!==null&&(!Number.isFinite(pricePerSecondCny)||pricePerSecondCny<=0||!Number.isSafeInteger(toMicros(pricePerSecondCny))))throw new Error('ASR_PRICE_PER_SECOND_CNY 必须是有效的每秒正数单价。');
  const rate=pricing=>pricing?.local?0:pricePerSecondCny??audioPrice(pricing);
  db.exec('CREATE TABLE IF NOT EXISTS asr_cost_total(id INTEGER PRIMARY KEY CHECK(id=1),used_micros INTEGER NOT NULL CHECK(used_micros>=0))');
  db.exec('BEGIN IMMEDIATE');
  try{
    if(!db.prepare('SELECT 1 FROM asr_cost_total WHERE id=1').get()){
      const names=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row=>row.name));
      const recorded=new Map(),legacy=new Map();let total=0;
      const fallback=pricePerSecondCny??historicalRate;
      if(names.has('cost_usage'))for(const row of db.prepare("SELECT day,units,cny FROM cost_usage WHERE service='asr'").all()){
        total+=toMicros(row.cny??row.units*fallback);
        recorded.set(row.day,(recorded.get(row.day)||0)+row.units);
      }
      if(names.has('asr_usage'))for(const row of db.prepare('SELECT substr(created_at,1,10) day,SUM(seconds) seconds FROM asr_usage GROUP BY day').all())legacy.set(row.day,row.seconds);
      if(names.has('asr_global_usage'))for(const row of db.prepare('SELECT day,seconds FROM asr_global_usage').all())legacy.set(row.day,Math.max(legacy.get(row.day)||0,row.seconds));
      // 旧记录不能区分本机/云端时，按已知单价保守计入，只迁移一次。
      for(const [day,seconds] of legacy)total+=toMicros(Math.max(0,seconds-(recorded.get(day)||0))*fallback);
      db.prepare('INSERT INTO asr_cost_total VALUES(1,?)').run(total);
    }
    db.exec('COMMIT');
  }catch(error){db.exec('ROLLBACK');throw error;}
  const used=()=>db.prepare('SELECT used_micros FROM asr_cost_total WHERE id=1').get().used_micros;
  const limit=limitCny===null?null:toMicros(limitCny);
  function check(seconds,pricing){
    if(limit===null)return null;
    const price=rate(pricing);
    if(price===0)return null;
    if(price===null)return {code:'asr_price_unavailable',error:'转写服务暂不可用，请自行部署即问。录音仍可保存。'};
    if(toMicros(seconds*price)>Math.max(0,limit-used()))return {code:'trial_capacity_reached',error:trialCapacityMessage};
    return null;
  }
  return {
    check,
    charge(seconds,pricing){
      const amount=toMicros(seconds*(rate(pricing)??pricePerSecondCny??historicalRate));
      if(amount>0)db.prepare('UPDATE asr_cost_total SET used_micros=used_micros+? WHERE id=1').run(amount);
    },
    usage(pricing){
      const usedCny=used()/micros;
      return {limitCny,usedCny,remainingCny:limit===null?null:Math.max(0,limit-used())/micros,exhausted:check(1,pricing)?.code==='trial_capacity_reached'};
    }
  };
}
