const test=require('node:test');const assert=require('node:assert/strict');
const model=require('../workspace/assets/calendar-model.js');
process.env.TZ='America/New_York';
test('Gregorian validation and local date-only keys',()=>{
  assert.equal(model.parseDay('2026-02-29'),null);
  assert.equal(model.dateKey(model.parseDay('2028-02-29')),'2028-02-29');
  assert.equal(model.parseDay('2026-04-31'),null);
  assert.equal(model.parseDay('2026-10-31T00:00:00Z'),null);
  assert.equal(model.dateKey(new Date(2026,9,31,23,30)),'2026-10-31');
});
test('month grid starts on Monday and spans complete weeks',()=>{
  const days=model.monthDays('2026-10');
  assert.equal(days[0],'2026-09-28');assert.equal(days.at(-1),'2026-11-01');assert.equal(days.length,35);
  assert.equal(new Set(days).size,days.length);
  assert.equal(model.monthDays('2028-02').filter(day=>day.startsWith('2028-02')).length,29);
});
test('DST transition never skips or repeats a calendar day',()=>{
  const days=model.monthDays('2026-03');
  assert.equal(days.length,42);
  assert.deepEqual(days.slice(12,15),['2026-03-07','2026-03-08','2026-03-09']);
  assert.equal(new Set(days).size,42);
});
test('month navigation crosses year boundaries without day rollover',()=>{
  assert.equal(model.shiftMonth('2026-12',1),'2027-01');
  assert.equal(model.shiftMonth('2026-01',-1),'2025-12');
  assert.equal(model.shiftMonth('2028-02',1),'2028-03');
  assert.equal(model.shiftMonth('garbage',1),'garbage');
});
const state={boards:[{key:'p',label:'项目甲'},{key:'q',label:'项目乙'}],tasks:[
 {id:'a',board:'p',title:'已完成安排',due:'2026-10-31',status:'done',no:0},
 {id:'b',board:'q',title:'另一个项目',due:'2026-10-30',status:'doing',no:0},
 {id:'c',board:'p',title:'无日期任务',createdAt:'2026-10-25',doneAt:'2026-10-26',status:'done'},
 {id:'u',board:'',title:'未分类安排',due:'2026-10-31',status:'todo'},
 {id:'bad',board:'p',title:'无效日期',due:'2026-02-30'}
],chains:[{taskId:'a',branches:[{id:'branch',title:'设计支线',nodes:[{id:'node',title:'验证节点',tasks:[{id:'sub',title:'检查接口',due:'2026-10-31',status:'todo'}]}]}]},
 {taskId:'b',branches:[{id:'branch',title:'放弃方向',status:'drop',nodes:[{id:'node',tasks:[{id:'sub',title:'取消安排',due:'2026-11-01'}]}]}]},
 {taskId:'missing',branches:[{nodes:[{tasks:[{id:'orphan',due:'2026-10-31'}]}]}]}]};
test('collects dated tasks and nested tasks without modifying source state',()=>{
  const original=JSON.stringify(state),events=model.events(state);
  assert.equal(events.length,5);assert.equal(JSON.stringify(state),original);
  assert.equal(new Set(events.map(e=>e.key)).size,5);
  assert.equal(events.find(e=>e.title==='检查接口').path,'已完成安排 / 设计支线 / 验证节点');
  assert.equal(events.find(e=>e.title==='检查接口').taskId,'a');
  assert.equal(events.find(e=>e.title==='已完成安排').status,'done');
  assert.equal(events.find(e=>e.title==='取消安排').status,'drop');
  assert.equal(events.find(e=>e.title==='未分类安排').projectLabel,'未分类');
});
test('project/status/search filtering includes nested task context and uncategorized',()=>{
  const events=model.events(state);
  assert.equal(model.filter(events,{project:'p'}).length,2);
  assert.equal(model.filter(events,{project:''}).length,1);
  assert.equal(model.filter(events,{status:'done'}).length,1);
  assert.equal(model.filter(events,{search:'验证节点'}).length,1);
  assert.equal(model.filter(events,{search:'项目乙'}).length,2);
  assert.equal(model.filter(events,{project:'q',status:'todo'}).length,0);
});
