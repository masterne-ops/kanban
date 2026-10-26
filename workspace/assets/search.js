(() => {
'use strict';
const $=id=>document.getElementById(id),sections=['projectWorkspace','personalInboxMask','hostsWorkspace','calendarWorkspace'];
const kinds={project:'项目',task:'任务',branch:'支线',node:'节点',subtask:'子任务',inbox:'Inbox',knowledge:'知识库',readme:'README'};
const nav={personalInboxMask:'btnPersonalInbox',hostsWorkspace:'btnHosts',calendarWorkspace:'btnCalendar'};
let query='',type='all',items=[],offset=0,timer,requestSeq=0,controller,origin={id:'projectWorkspace',hash:''};
function hide(){ $('searchWorkspace').hidden=true; }
function show(){
  if($('searchWorkspace').hidden)origin={id:sections.find(id=>!$(id).hidden)||'projectWorkspace',hash:location.hash.startsWith('#search?')?'':location.hash};
  for(const id of sections)$(id).hidden=true;
  $('personalInboxMask').classList.remove('show');document.body.classList.remove('viewing-inbox');
  for(const id of Object.values(nav))$(id).setAttribute('aria-current','false');
  $('searchWorkspace').hidden=false;history.replaceState(null,'','#search?q='+encodeURIComponent(query));
}
function leave(){
  clearTimeout(timer);controller?.abort();requestSeq++;$('projectSearch').value='';hide();
}
function back(){
  leave();for(const id of sections)$(id).hidden=id!==origin.id;
  if(origin.id==='personalInboxMask'){$('personalInboxMask').classList.add('show');document.body.classList.add('viewing-inbox');}
  if(nav[origin.id])$(nav[origin.id]).setAttribute('aria-current','page');
  history.replaceState(null,'',location.pathname+origin.hash);renderProjects();
}
function resultKey(item){return JSON.stringify([item.kind,item.project,item.task,item.branch,item.node,item.id]);}
function renderResults(result,append){
  if(!append)items=[];
  for(const item of result.items)if(!items.some(existing=>resultKey(existing)===resultKey(item)))items.push(item);
  $('globalSearchCount').textContent=`找到 ${result.total} 条结果`;
  $('globalSearchType').innerHTML='<option value="all">全部类型（'+Object.values(result.counts).reduce((sum,n)=>sum+n,0)+'）</option>'+Object.entries(kinds).filter(([kind])=>result.counts[kind]).map(([kind,label])=>`<option value="${kind}">${label}（${result.counts[kind]}）</option>`).join('');
  // Keep an empty filtered type selected when another scope contains the matches.
  if(type!=='all'&&!result.counts[type])$('globalSearchType').insertAdjacentHTML('beforeend',`<option value="${type}">${kinds[type]}（0）</option>`);
  $('globalSearchType').value=type;
  $('globalSearchItems').innerHTML=items.map((item,index)=>`<button type="button" class="global-result" data-search-result="${index}"><span class="global-result-kind">${kinds[item.kind]}</span><span class="global-result-body"><strong>${esc(item.title)}</strong><span class="global-result-path">${esc(item.path)}${item.archived?' · 已归档':''}</span>${item.snippet?`<span class="global-result-snippet">${esc(item.snippet)}</span>`:''}</span><span class="global-result-open" aria-hidden="true">打开</span></button>`).join('')||'<p class="global-search-empty">没有匹配的内容，试试其他关键词。</p>';
  $('globalSearchMore').hidden=!result.more;
}
async function search(append=false){
  const value=$('projectSearch').value.trim();if(!value){if(!$('searchWorkspace').hidden)back();return;}
  if(!currentUsername)return;
  query=value;show();if($('globalSearchQuery').value!==value)$('globalSearchQuery').value=value;
  const seq=++requestSeq;controller?.abort();controller=new AbortController();if(!append)offset=0;
  $('globalSearchFeedback').textContent='正在搜索…';$('globalSearchItems').setAttribute('aria-busy','true');$('globalSearchMore').disabled=true;
  try{
    await saveChain;
    if(seq!==requestSeq)return;
    const response=await fetch('api/search?'+new URLSearchParams({q:value,kind:type,offset:String(offset)}),{headers:{'X-Kanban-User':currentUsername},signal:controller.signal});
    if(response.status===401){location.assign('login');return;}
    const result=await response.json();if(!response.ok)throw new Error(result.error||'搜索失败');if(seq!==requestSeq)return;
    renderResults(result,append);offset+=result.items.length;$('globalSearchFeedback').textContent='';
  }catch(error){if(seq===requestSeq&&error.name!=='AbortError'){$('globalSearchFeedback').textContent=error.message+'，可点击重新搜索。';if(!append){items=[];$('globalSearchItems').innerHTML='';$('globalSearchMore').hidden=true;}}}
  finally{if(seq===requestSeq){$('globalSearchItems').setAttribute('aria-busy','false');$('globalSearchMore').disabled=false;}}
}
function schedule(source){
  if(source==='main')$('projectSearch').value=$('globalSearchQuery').value;else $('globalSearchQuery').value=$('projectSearch').value;
  type='all';clearTimeout(timer);controller?.abort();requestSeq++;
  if(!$('projectSearch').value.trim()){if(!$('searchWorkspace').hidden)back();return;}
  timer=setTimeout(()=>search(),300);
}
function submit(){clearTimeout(timer);search();if(projectMedia.matches){setProjectsOpen(false);$('globalSearchQuery').focus();}}
$('projectSearch').addEventListener('input',()=>schedule('sidebar'));
$('projectSearch').addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();submit();}});
$('projectSearchSubmit').onclick=submit;
$('globalSearchQuery').oninput=()=>schedule('main');
$('globalSearchQuery').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();submit();}};
$('globalSearchRetry').onclick=submit;$('globalSearchBack').onclick=back;$('globalSearchProjects').onclick=openProjects;
$('globalSearchType').onchange=e=>{type=e.target.value;search();};$('globalSearchMore').onclick=()=>search(true);
for(const id of ['btnCalendar','btnHosts','btnPersonalInbox'])$(id).addEventListener('click',leave);
$('tabs').addEventListener('click',e=>{if(e.target.closest('[data-board]'))leave();});
function projectPage(project){
  leave();for(const id of sections)$(id).hidden=id!=='projectWorkspace';$('personalInboxMask').classList.remove('show');document.body.classList.remove('viewing-inbox');
  for(const id of Object.values(nav))$(id).setAttribute('aria-current','false');
  history.replaceState(null,'',location.pathname);switchBoard(project||'all');
}
$('globalSearchItems').onclick=e=>{
  const button=e.target.closest('[data-search-result]');if(!button)return;const item=items[Number(button.dataset.searchResult)];if(!item)return;
  if(projectMedia.matches)setProjectsOpen(false);
  if(item.kind==='project'){projectPage(item.project);return;}
  if(item.kind==='task'){if(data.tasks.some(t=>t.id===item.task))openModal(item.task);else search();return;}
  if(['branch','node','subtask'].includes(item.kind)){
    if(!data.tasks.some(t=>t.id===item.task)){search();return;}
    openChain(item.task);jumpFromGraph({dataset:{goto:item.kind==='subtask'?'task':item.kind,gid:item.id}});return;
  }
  if(item.kind==='inbox'){document.dispatchEvent(new CustomEvent('kanban:open-personal-item',{detail:item}));return;}
  if(item.kind==='knowledge'){document.dispatchEvent(new CustomEvent('kanban:open-knowledge',{detail:item}));return;}
  if(item.kind==='readme'){projectPage(item.project);$('btnReadme').click();}
};
document.addEventListener('kanban:state-render',()=>{if(!$('searchWorkspace').hidden){clearTimeout(timer);timer=setTimeout(()=>search(),500);}});
if(location.hash.startsWith('#search?')){
  const initial=new URLSearchParams(location.hash.slice(8)).get('q');if(initial){$('projectSearch').value=initial.slice(0,200);if(currentUsername)search();else document.addEventListener('kanban:authenticated',()=>search(),{once:true});}
}
})();
