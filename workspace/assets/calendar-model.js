/* Date-only calendar arithmetic shared by the browser and regression tests. */
(function(root,factory){const value=factory();if(typeof module==='object'&&module.exports)module.exports=value;else root.KanbanCalendar=value;})(typeof globalThis!=='undefined'?globalThis:this,function(){
'use strict';
function dateKey(date){return String(date.getFullYear()).padStart(4,'0')+'-'+String(date.getMonth()+1).padStart(2,'0')+'-'+String(date.getDate()).padStart(2,'0');}
function parseDay(value){
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))return null;
  const [y,m,d]=value.split('-').map(Number);if(y<1000||y>9999)return null;
  const date=new Date(y,m-1,d,12);return dateKey(date)===value?date:null;
}
function monthDays(month){
  const first=parseDay(month+'-01');if(!first)return [];
  const offset=(first.getDay()+6)%7,last=new Date(first.getFullYear(),first.getMonth()+1,0,12);
  const count=Math.ceil((offset+last.getDate())/7)*7;
  return Array.from({length:count},(_,index)=>dateKey(new Date(first.getFullYear(),first.getMonth(),1-offset+index,12)));
}
function shiftMonth(month,delta){
  const day=parseDay(month+'-01');if(!day)return month;
  const result=new Date(day.getFullYear(),day.getMonth()+delta,1,12);
  return result.getFullYear()<1000||result.getFullYear()>9999?month:dateKey(result).slice(0,7);
}
function events(state){
  const labels=new Map((state.boards||[]).map(board=>[board.key,board.label]));
  const parents=new Map((state.tasks||[]).map(task=>[task.id,task]));const result=[];
  function append(task,parent,branch,node){
    if(!parseDay(task.due))return;
    result.push({key:JSON.stringify([parent.id,branch?.id||'',node?.id||'',task.id]),taskId:parent.id,subtaskId:branch?task.id:'',due:task.due,title:task.title||'未命名子任务',project:parent.board||'',projectLabel:labels.get(parent.board)||'未分类',status:branch?.status==='drop'?'drop':task.status||'todo',priority:task.priority||parent.priority||'',path:branch?[parent.title,branch.title,node?.title].filter(Boolean).join(' / '):'',no:parent.no});
  }
  for(const task of state.tasks||[])append(task,task);
  for(const chain of state.chains||[]){
    const parent=parents.get(chain.taskId);if(!parent)continue;
    for(const branch of chain.branches||[])for(const node of branch.nodes||[])for(const task of node.tasks||[])append(task,parent,branch,node);
  }
  const statusOrder={todo:0,doing:1,done:2,drop:3},priorityOrder={'高':0,'中':1,'低':2};
  return result.sort((a,b)=>a.due.localeCompare(b.due)||(statusOrder[a.status]??4)-(statusOrder[b.status]??4)||(priorityOrder[a.priority]??3)-(priorityOrder[b.priority]??3)||a.projectLabel.localeCompare(b.projectLabel,'zh-CN')||a.title.localeCompare(b.title,'zh-CN'));
}
function filter(events,{project='all',status='all',search=''}={}){
  const term=search.trim().toLocaleLowerCase();
  return events.filter(event=>(project==='all'||event.project===project)&&(status==='all'||event.status===status)&&(!term||[event.title,event.projectLabel,event.path].join(' ').toLocaleLowerCase().includes(term)));
}
return {dateKey,parseDay,monthDays,shiftMonth,events,filter};
});
