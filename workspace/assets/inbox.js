(() => {
const $=id=>document.getElementById(id);let offset=0,sequence=0,busy=false;
const message=text=>$('personalFeedback').textContent=text;
async function api(path,payload,opts={}){
 const response=await fetch(path,{method:payload===undefined?'GET':'POST',headers:{'Content-Type':'application/json','X-Kanban-User':currentUsername},cache:'no-store',...(payload===undefined?{}:{body:JSON.stringify(payload)}),...opts});
 if(response.status===401){location.assign('login');throw new Error('请重新登录');}
 const result=await response.json();if(!response.ok)throw new Error(result.error||'请求失败');return result;
}
async function load(append=false){
 const current=++sequence;if(!append){offset=0;$('personalItems').innerHTML='<p class="settings-note">正在加载…</p>';}
 try{const result=await api('api/personal-inbox?'+new URLSearchParams({offset:String(offset),archived:$('personalArchived').checked?'1':'0'}));if(sequence!==current)return;
 const html=result.items.map(item=>`<article class="inbox-item"><div class="inbox-meta"><span>${esc(item.source)} · ${new Date(item.created*1000).toLocaleString()}</span><button type="button" class="btn" data-personal-archive="${esc(item.id)}">${item.archived?'恢复':'归档'}</button></div><h3>${esc(item.title)}</h3>${item.content?`<p>${esc(item.content)}</p>`:''}<div class="capture-actions">${item.url?`<a href="${esc(item.url)}" target="_blank" rel="noopener noreferrer">打开链接</a>`:''}${item.filename?`<a href="api/personal-inbox/file?id=${encodeURIComponent(item.id)}" download>${esc(item.filename)} · ${(item.size/1024).toFixed(1)} KB</a>`:''}${item.source_url?`<a href="${esc(item.source_url)}" target="_blank" rel="noopener noreferrer">来源</a>`:''}</div></article>`).join('');
 if(append)$('personalItems').insertAdjacentHTML('beforeend',html);else $('personalItems').innerHTML=html||'<p class="settings-note">Inbox还是空的。可在这里收集，或让Agent通过Skill投递。</p>';
 offset+=result.items.length;$('personalMore').hidden=!result.more;
 }catch(error){message(error.message);}
}
async function tokens(){try{const result=await api('api/capture-tokens');$('captureTokenList').innerHTML=result.tokens.map(token=>`<div class="capture-token-row"><span>${esc(token.name)}<br><small>${token.revoked?'已停用':token.expires*1000<Date.now()?'已过期':'有效至 '+new Date(token.expires*1000).toLocaleDateString()}${token.last_used?' · 最近使用 '+new Date(token.last_used*1000).toLocaleString():''}</small></span>${!token.revoked?`<button type="button" class="btn" data-revoke-token="${esc(token.id)}">停用</button>`:''}</div>`).join('');}catch(error){message(error.message);}}
$('btnPersonalInbox').onclick=async()=>{setProjectsOpen(false);$('personalInboxOwner').textContent='收件账号：'+currentUsername;$('personalInboxMask').classList.add('show');$('captureTokenResult').hidden=true;$('captureTokenSecret').value='';message('');await load();await tokens();};
$('personalInboxClose').onclick=()=>{if(busy){message('正在投递，请稍候');return;}$('personalInboxMask').classList.remove('show');$('captureTokenSecret').value='';$('captureTokenResult').hidden=true;};
$('captureTokenCreate').onclick=async()=>{const button=$('captureTokenCreate');button.disabled=true;try{const result=await api('api/capture-tokens',{action:'create',name:$('captureTokenName').value.trim()||'Agent'});$('captureTokenSecret').value=result.token;$('captureTokenSecret').type='password';$('captureTokenReveal').textContent='显示令牌';$('captureTokenResult').hidden=false;$('captureTokenName').value='';await tokens();message('令牌已创建，只能投递到 '+result.username+' 的 Inbox。');}catch(error){message(error.message);}finally{button.disabled=false;}};
$('captureTokenReveal').onclick=()=>{const input=$('captureTokenSecret');input.type=input.type==='password'?'text':'password';$('captureTokenReveal').textContent=input.type==='password'?'显示令牌':'隐藏令牌';};
$('captureTokenList').onclick=async e=>{const button=e.target.closest('[data-revoke-token]');if(!button||!confirm('停用后使用此令牌的Agent将不能继续投递，确定停用？'))return;button.disabled=true;try{await api('api/capture-tokens',{action:'revoke',id:button.dataset.revokeToken});await tokens();}catch(error){message(error.message);button.disabled=false;}};
async function run(fn){if(busy)return;busy=true;$('personalAdd').disabled=true;$('personalFiles').disabled=true;try{await fn();await load();}catch(error){message(error.message);}finally{busy=false;$('personalAdd').disabled=false;$('personalFiles').disabled=false;}}
let textRequest=null;
$('personalText').oninput=()=>{textRequest=null;try{localStorage.setItem('personal-inbox-draft:'+currentUsername,$('personalText').value);}catch(_) {}};
$('personalAdd').onclick=()=>run(async()=>{const text=$('personalText').value;if(!text.trim())throw new Error('请先填写内容');textRequest=textRequest||crypto.randomUUID();await api('api/personal-inbox/add',{text,source:'web',request_id:textRequest});$('personalText').value='';textRequest=null;try{localStorage.removeItem('personal-inbox-draft:'+currentUsername);}catch(_){}message('已收进你的 Inbox。');});
$('personalFiles').onchange=e=>{const files=[...e.target.files];run(async()=>{for(const file of files){if(!file.size||file.size>25*1024*1024)throw new Error('单个文件须为1字节至25MB');message('正在上传：'+file.name);await api('api/personal-inbox/upload',undefined,{method:'POST',headers:{'X-Kanban-User':currentUsername,'Content-Type':'application/octet-stream','X-File-Name':encodeURIComponent(file.name),'X-Request-Id':crypto.randomUUID(),'X-Capture-Source':'web'},body:file});}e.target.value='';message('附件已收进 Inbox。');});};
$('personalItems').onclick=e=>{const button=e.target.closest('[data-personal-archive]');if(button)run(async()=>{await api('api/personal-inbox/archive',{id:button.dataset.personalArchive,archived:!$('personalArchived').checked});});};
$('personalRefresh').onclick=()=>load();$('personalMore').onclick=()=>load(true);$('personalArchived').onchange=()=>load();
$('btnPersonalInbox').addEventListener('click',()=>{try{$('personalText').value=localStorage.getItem('personal-inbox-draft:'+currentUsername)||'';}catch(_) {}});
})();
