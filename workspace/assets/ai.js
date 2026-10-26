/* Server-backed AI capture and project Inbox. No API keys in the browser bundle. */
(() => {
const $ = id => document.getElementById(id);
const panel = $('captureMask');
let currentContext = {}, planId = null, busy = false, opener = null, inboxOffset = 0, draftKey = '', inboxRequestSeq = 0, pinnedInbox = '';
const kinds = {task:'任务',branch:'支线',node:'节点',subtask:'子任务',note:'备注'};
async function request(path, payload, options={}) {
  const response = await fetch(path, {method:payload===undefined?'GET':'POST',cache:'no-store',headers:{'Content-Type':'application/json','X-Kanban-User':currentUsername},...(payload===undefined?{}:{body:JSON.stringify(payload)}),...options});
  if(response.status===401) {location.assign('login');throw new Error('请重新登录');}
  const result = await response.json();
  if(!response.ok) throw new Error(result.error || '操作失败，请重试');
  return result;
}
function feedback(message,tone='info'){$('aiFeedback').textContent=message;$('aiFeedback').dataset.tone=tone;}
function context(){return {project:$('captureProject').value,task:$('captureTask').value,branch:$('captureBranch').value,node:$('captureNode').value};}
function options(select, list, placeholder, selected='') {
  select.innerHTML=`<option value="">${esc(placeholder)}</option>`+list.map(x=>`<option value="${esc(x.id||x.key)}">${esc(x.title||x.label||'未命名')}</option>`).join('');
  select.value=selected;
}
function updateContext(level, initial={}) {
  if(level===0)options($('captureTask'),data.tasks.filter(t=>t.board===$('captureProject').value),'整个项目',initial.task);
  const chain=data.chains.find(c=>c.taskId===$('captureTask').value);
  if(level<=1)options($('captureBranch'),chain?.branches||[],'整个任务',initial.branch);
  const branch=chain?.branches.find(b=>b.id===$('captureBranch').value);
  if(level<=2)options($('captureNode'),branch?.nodes||[],'整条支线',initial.node);
  $('captureBranchRow').hidden=!$('captureTask').value;
  $('captureNodeRow').hidden=!$('captureBranch').value;
  planId=null;$('aiPreview').hidden=true;
}
async function open(tab='ai', initial={}) {
  if(!currentUsername){showToast('正在连接，请稍后重试');return;}
  if(!data.boards.length){showToast('请先创建一个项目');return;}
  if(chainTaskId)flushChainSave();
  await saveChain;
  if(unsaved){showToast('请先保存当前改动，再打开 AI 或 Inbox');return;}
  pinnedInbox=initial.entry||'';if(initial.entry)$('inboxArchived').checked=!!initial.archived;
  opener=document.activeElement;
  const task=data.tasks.find(t=>t.id===(initial.task||chainTaskId));
  currentContext={project:initial.project||task?.board||(curBoard==='all'?data.boards[0].key:curBoard),task:initial.task||task?.id||'',branch:initial.branch||'',node:initial.node||''};
  options($('captureProject'),data.boards,'选择项目',currentContext.project);
  updateContext(0,currentContext);
  loadDraft();
  panel.classList.add('show');document.body.classList.add('modal-open');
  document.querySelector('.app-shell').inert=true;chainMask.inert=true;
  feedback('');chooseTab(tab);
  $('captureClose').focus();
}
function close(){
  if(busy){feedback('正在处理，请稍候。');return;}
  panel.classList.remove('show');document.querySelector('.app-shell').inert=false;chainMask.inert=false;
  if(!chainMask.classList.contains('show'))document.body.classList.remove('modal-open');
  opener?.focus();
}
function chooseTab(name){
  name='inbox';
  $('aiTab').hidden=true;
  $('captureTitle').textContent='项目知识库';
  $('aiSection').hidden=true;$('inboxSection').hidden=name!=='inbox';
  $('aiTab').setAttribute('aria-selected',String(name==='ai'));$('inboxTab').setAttribute('aria-selected',String(name==='inbox'));
  $('aiTab').tabIndex=name==='ai'?0:-1;$('inboxTab').tabIndex=name==='inbox'?0:-1;feedback('');
  $('captureTaskRow').hidden=name!=='ai';
  if(name==='inbox'){ $('captureBranchRow').hidden=true;$('captureNodeRow').hidden=true;loadInbox(); }
  else updateContext(1,{branch:$('captureBranch').value,node:$('captureNode').value});
}
async function run(action){if(busy)return;busy=true;panel.querySelectorAll('button,input,select,textarea').forEach(b=>b.disabled=true);try{await action();}catch(e){feedback(e.message,'error');}finally{busy=false;panel.querySelectorAll('button,input,select,textarea').forEach(b=>b.disabled=false);}}
function showActions(actions){
  const render=(item,kind)=>`<li><span class="kind">${kinds[kind]}</span><strong>${esc(item.title)}</strong>${item.content?`<p>${esc(item.content)}</p>`:''}${item.due?`<p>截止：${esc(item.due)}</p>`:''}${item.owner?`<p>负责人：${esc(item.owner)}</p>`:''}${item.expected?`<p>预期：${esc(item.expected)}</p>`:''}${item.priority?`<p>优先级：${esc(item.priority)}</p>`:''}${item.branches?.length?`<ol>${item.branches.map(x=>render(x,'branch')).join('')}</ol>`:''}${item.nodes?.length?`<ol>${item.nodes.map(x=>render(x,'node')).join('')}</ol>`:''}${item.tasks?.length?`<ol>${item.tasks.map(x=>render(x,'subtask')).join('')}</ol>`:''}</li>`;
  return '<ol>'+actions.map(x=>render(x,x.kind)).join('')+'</ol>';
}
$('aiOrganize').onclick=()=>run(async()=>{
  planId=null;$('aiPreview').hidden=true;
  feedback('AI 正在整理，通常需要十几秒…');
  const result=await request('api/ai/plan',{text:$('aiText').value,context:context()});
  planId=result.id;$('aiSummary').textContent=result.plan.summary;$('aiActions').innerHTML=showActions(result.plan.actions);
  $('aiPreview').hidden=false;feedback('请检查结果。确认后才会写入看板。');
});
$('aiApply').onclick=()=>run(async()=>{
  if(!planId)return;
  await request('api/ai/apply',{id:planId});planId=null;
  const result=await fetchState();serverVersion=result.version;applyState(hydrate(result.state));render();if(chainTaskId)renderChain();
  $('aiText').value='';saveDraft();$('aiPreview').hidden=true;feedback('已写入当前项目。备注保存在项目知识库 中。');
});
function saveDraft(){try{if(draftKey){if($('aiText').value)localStorage.setItem(draftKey,$('aiText').value);else localStorage.removeItem(draftKey);}}catch(_) {}}
function loadDraft(){draftKey='kanban-ai-draft:'+currentUsername+':'+$('captureProject').value;try{$('aiText').value=localStorage.getItem(draftKey)||'';}catch(_){$('aiText').value='';}}
$('aiText').oninput=()=>{saveDraft();planId=null;$('aiPreview').hidden=true;};
$('aiSaveNote').onclick=()=>run(async()=>{
  await request('api/inbox/add',{context:context(),kind:'note',title:'',content:$('aiText').value});
  $('aiText').value='';saveDraft();planId=null;$('aiPreview').hidden=true;feedback('已保存为备注，可在此项目知识库 查看。');
});
async function loadInbox(append=false){
  const sequence=++inboxRequestSeq;
  if(!append)$('inboxItems').innerHTML='<p class="capture-note">正在加载项目资料…</p>';
  $('inboxItems').setAttribute('aria-busy','true');
  if(!append)inboxOffset=0;
  $('inboxExport').href='api/inbox/export?project='+encodeURIComponent($('captureProject').value);
  try{
    const query=new URLSearchParams({project:$('captureProject').value,archived:$('inboxArchived').checked?'1':'0',offset:String(inboxOffset),id:pinnedInbox});
    const result=await request('api/inbox?'+query);
    if(sequence!==inboxRequestSeq)return;
    if(pinnedInbox)feedback('正在查看搜索命中的资料，点击「刷新列表」查看全部。');
    const html=result.items.map(item=>`<article class="inbox-item" data-inbox-id="${esc(item.id)}"><div class="inbox-meta"><span>${item.kind==='file'?'附件':item.kind==='link'?'链接':'备注'} · ${new Date(item.created*1000).toLocaleString()}</span><button class="btn" type="button" data-archive="${esc(item.id)}">${item.archived?'恢复':'归档'}</button></div><h3>${esc(item.title)}</h3>${item.kind==='file'?`<a href="api/inbox/file?id=${encodeURIComponent(item.id)}" download>${esc(item.filename)} · ${(item.size/1024).toFixed(1)} KB</a>`:item.kind==='link'?`<a href="${esc(item.content)}" target="_blank" rel="noopener noreferrer">打开链接</a>`:`<p>${esc(item.content)}</p>`}</article>`).join('');
    if(append)$('inboxItems').insertAdjacentHTML('beforeend',html);else $('inboxItems').innerHTML=html||'<p class="capture-note">这里还没有内容。先把资料放进来，以后慢慢整理。</p>';
    inboxOffset+=result.items.length;$('inboxMore').hidden=!result.more;
  }catch(e){if(sequence===inboxRequestSeq){feedback(e.message,'error');$('inboxItems').innerHTML='<p class="capture-note">列表未能加载，请点击「刷新列表」重试。</p>';}}
  finally{if(sequence===inboxRequestSeq)$('inboxItems').setAttribute('aria-busy','false');}
}
async function upload(files){
  await run(async()=>{
    let count=0;
    for(const file of files){
      if(!file.size||file.size>25*1024*1024)throw new Error('单个文件须为1字节至25MB；已上传的文件会保留。');
      feedback('正在上传：'+file.name);
      await request('api/inbox/upload',undefined,{method:'POST',headers:{'X-Kanban-User':currentUsername,'X-Project':$('captureProject').value,'X-File-Name':encodeURIComponent(file.name),'Content-Type':'application/octet-stream'},body:file});count++;
    }
    feedback(`已保存 ${count} 个附件。`);await loadInbox();
  });
}
$('inboxFiles').onchange=async e=>{await upload([...e.target.files]);e.target.value='';};
const drop=$('inboxDrop');
for(const event of ['dragover','dragleave','drop'])drop.addEventListener(event,e=>{e.preventDefault();drop.classList.toggle('dragging',event==='dragover');if(event==='drop')upload([...e.dataTransfer.files]);});
$('inboxSection').addEventListener('paste',e=>{const files=[...e.clipboardData.items].filter(x=>x.kind==='file').map(x=>x.getAsFile());if(files.length){e.preventDefault();upload(files);}});
$('inboxAdd').onclick=()=>run(async()=>{
  await request('api/inbox/add',{context:{project:$('captureProject').value},kind:$('inboxKind').value,title:$('inboxTitle').value,content:$('inboxContent').value});
  $('inboxTitle').value='';$('inboxContent').value='';feedback('已保存到当前项目知识库。');await loadInbox();
});
$('inboxItems').onclick=e=>{const button=e.target.closest('[data-archive]');if(button)run(async()=>{await request('api/inbox/archive',{id:button.dataset.archive,archived:!$('inboxArchived').checked});await loadInbox();});};
$('inboxRefresh').onclick=()=>{pinnedInbox='';loadInbox();};$('inboxMore').onclick=()=>loadInbox(true);$('inboxArchived').onchange=()=>{pinnedInbox='';loadInbox();};
$('captureProject').onchange=()=>{pinnedInbox='';saveDraft();loadDraft();updateContext(0);if(!$('inboxSection').hidden)loadInbox();};
$('captureTask').onchange=()=>updateContext(1);$('captureBranch').onchange=()=>updateContext(2);$('captureNode').onchange=()=>{planId=null;$('aiPreview').hidden=true;};
$('aiTab').onclick=()=>chooseTab('ai');$('inboxTab').onclick=()=>chooseTab('inbox');$('captureClose').onclick=close;
panel.addEventListener('click',e=>{if(e.target===panel)close();});
panel.addEventListener('keydown',e=>{
  e.stopPropagation();if(e.key==='Escape'){e.preventDefault();close();}
  if(e.key==='Tab'){const all=[...panel.querySelectorAll('button,input,select,textarea,a')].filter(x=>x.getClientRects().length&&!x.disabled);const first=all[0],last=all[all.length-1];if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus();}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus();}}
});
document.addEventListener('kanban:open-knowledge',e=>open('inbox',{project:e.detail.project,entry:e.detail.id,archived:e.detail.archived}));
$('btnAiCapture').onclick=()=>open('ai');$('btnProjectInbox').onclick=()=>open('inbox');$('btnChainAi').onclick=()=>open('ai');
chainBody.addEventListener('click',e=>{const button=e.target.closest('[data-ai-context]');if(button)open('ai',{task:chainTaskId,branch:button.closest('[data-branch]')?.dataset.branch,node:button.closest('[data-node]')?.dataset.node});});
const originalOpenSettings=$('btnSettings').onclick;
$('btnSettings').onclick=()=>{originalOpenSettings();$('deepseekSettings').hidden=true;};
async function loadConfig(){try{const result=await request('api/ai/config');$('deepseekStatus').textContent=result.configured?'已配置（密钥不会显示）':'尚未配置 DeepSeek Key';$('deepseekModel').value=result.model;}catch(e){$('deepseekStatus').textContent=e.message;}}
$('deepseekForm').onsubmit=async e=>{e.preventDefault();const button=e.target.querySelector('button');button.disabled=true;try{await request('api/ai/config',{key:$('deepseekKey').value.trim(),model:$('deepseekModel').value});$('deepseekKey').value='';await loadConfig();}catch(error){$('deepseekStatus').textContent=error.message;}finally{button.disabled=false;}};
})();
