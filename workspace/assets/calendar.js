(() => {
'use strict';
const $=id=>document.getElementById(id),model=KanbanCalendar;
const statusNames={todo:'待办',doing:'进行中',done:'已完成',drop:'已放弃'};
let month=model.dateKey(new Date()).slice(0,7),selected=model.dateKey(new Date()),mode='month',currentEvents=[];
function show(open){
  $('calendarWorkspace').hidden=!open;$('btnCalendar').setAttribute('aria-current',open?'page':'false');
  if(!open)return;
  $('projectWorkspace').hidden=true;$('hostsWorkspace').hidden=true;$('btnHosts').setAttribute('aria-current','false');
  $('personalInboxMask').hidden=true;$('personalInboxMask').classList.remove('show');$('btnPersonalInbox').setAttribute('aria-current','false');document.body.classList.remove('viewing-inbox');
  setProjectsOpen(false);history.replaceState(null,'','#calendar');render();
}
function dayLabel(day){const date=model.parseDay(day);return date?date.toLocaleDateString('zh-CN',{month:'long',day:'numeric',weekday:'long'}):day;}
function eventLabel(event){return [event.projectLabel,event.subtaskId?'子任务':'任务',event.title,statusNames[event.status],event.due].join('，');}
function eventButton(event,compact){
  return `<button type="button" class="calendar-event ${event.status} ${compact?'compact':''}" data-calendar-event="${esc(event.key)}" aria-label="${esc(eventLabel(event))}" title="${esc(eventLabel(event)+(event.path?'\n'+event.path:''))}"><span class="calendar-event-title">${esc(event.title)}</span>${compact?'':`<span class="calendar-event-meta">${esc(event.projectLabel)}${Number.isInteger(event.no)?' · #'+event.no:''} · ${event.subtaskId?'子任务 · ':''}${statusNames[event.status]||'待办'}${event.path?`<span>${esc(event.path)}</span>`:''}</span>`}</button>`;
}
function render(){
  if($('calendarWorkspace').hidden)return;
  const oldProject=$('calendarProject').value??'all';
  $('calendarProject').innerHTML='<option value="all">全部项目</option>'+data.boards.map(board=>`<option value="${esc(board.key)}">${esc(board.label)}</option>`).join('')+'<option value="">未分类</option>';
  $('calendarProject').value=oldProject==='all'||oldProject===''||data.boards.some(board=>board.key===oldProject)?oldProject:'all';
  const all=model.events(data);
  currentEvents=model.filter(all,{project:$('calendarProject').value,status:$('calendarStatus').value,search:$('calendarSearch').value});
  const monthly=currentEvents.filter(event=>event.due.startsWith(month+'-'));
  $('calendarSummary').textContent=`本月 ${monthly.length} 项 · 共 ${currentEvents.length} 项有日期安排`;
  $('calendarMonth').value=month;
  $('calendarMonthTitle').textContent=Number(month.slice(0,4))+' 年 '+Number(month.slice(5))+' 月';
  const today=model.dateKey(new Date()),byDay=new Map();
  for(const event of currentEvents){if(!byDay.has(event.due))byDay.set(event.due,[]);byDay.get(event.due).push(event);}
  $('calendarGrid').innerHTML=model.monthDays(month).map(day=>{
    const items=byDay.get(day)||[];
    return `<div class="calendar-day ${day.startsWith(month+'-')?'':'outside'} ${day===selected?'selected':''}"><button class="calendar-day-select ${day===today?'today':''}" type="button" data-calendar-day="${day}" aria-label="${esc(dayLabel(day))}，${items.length} 项安排" aria-pressed="${day===selected}" ${day===today?'aria-current="date"':''}><span>${Number(day.slice(-2))}</span><span class="calendar-day-count">${items.length?items.length+' 项':''}</span></button><div class="calendar-cell-events">${items.slice(0,3).map(event=>eventButton(event,true)).join('')}${items.length>3?`<button class="calendar-more" type="button" data-calendar-day="${day}">还有 ${items.length-3} 项</button>`:''}</div></div>`;
  }).join('');
  $('calendarMonthView').hidden=mode!=='month';$('calendarAgenda').hidden=mode!=='agenda';$('calendarSelected').hidden=mode!=='month';
  $('calendarViewMonth').setAttribute('aria-pressed',String(mode==='month'));$('calendarViewAgenda').setAttribute('aria-pressed',String(mode==='agenda'));
  const daily=byDay.get(selected)||[];
  $('calendarSelectedTitle').textContent=dayLabel(selected)+' · '+daily.length+' 项';
  $('calendarSelectedTasks').innerHTML=daily.map(event=>eventButton(event,false)).join('')||'<p class="calendar-empty">这一天没有已填写日期的任务。</p>';
  const dates=[...new Set(monthly.map(event=>event.due))];
  $('calendarAgenda').innerHTML=dates.map(day=>`<section class="calendar-agenda-day"><h3>${esc(dayLabel(day))}<span>${byDay.get(day).length} 项</span></h3><div>${byDay.get(day).map(event=>eventButton(event,false)).join('')}</div></section>`).join('')||'<p class="calendar-empty">本月没有符合条件的日期安排，可切换月份或筛选条件。</p>';
}
function changeMonth(value){
  if(!model.parseDay(value+'-01'))return;
  month=value;selected=month+'-01';render();
}
$('btnCalendar').onclick=()=>show(true);
$('calendarProjects').onclick=openProjects;
$('calendarBack').onclick=()=>{show(false);$('projectWorkspace').hidden=false;history.replaceState(null,'',location.pathname);};
for(const id of ['btnHosts','btnPersonalInbox'])$(id).addEventListener('click',()=>show(false));
$('tabs').addEventListener('click',e=>{if(e.target.closest('[data-board]'))show(false);});
$('calendarPrev').onclick=()=>changeMonth(model.shiftMonth(month,-1));$('calendarNext').onclick=()=>changeMonth(model.shiftMonth(month,1));
$('calendarToday').onclick=()=>{selected=model.dateKey(new Date());month=selected.slice(0,7);render();};
$('calendarMonth').onchange=e=>changeMonth(e.target.value);
$('calendarProject').onchange=render;$('calendarStatus').onchange=render;$('calendarSearch').oninput=render;
$('calendarViewMonth').onclick=()=>{mode='month';render();};$('calendarViewAgenda').onclick=()=>{mode='agenda';render();};
$('calendarWorkspace').addEventListener('click',e=>{
  const day=e.target.closest('[data-calendar-day]');
  if(day){selected=day.dataset.calendarDay;month=selected.slice(0,7);render();$('calendarSelectedTitle').focus({preventScroll:true});$('calendarSelected').scrollIntoView({block:'nearest',behavior:'smooth'});return;}
  const button=e.target.closest('[data-calendar-event]');if(!button)return;
  const event=currentEvents.find(item=>item.key===button.dataset.calendarEvent);if(!event)return;
  if(!data.tasks.some(task=>task.id===event.taskId)){render();return;}
  if(event.subtaskId){openChain(event.taskId);jumpFromGraph({dataset:{goto:'task',gid:event.subtaskId}});}
  else openModal(event.taskId);
});
document.addEventListener('kanban:state-render',render);
if(location.hash==='#calendar'){if(currentUsername)show(true);else document.addEventListener('kanban:authenticated',()=>show(true),{once:true});}
})();
