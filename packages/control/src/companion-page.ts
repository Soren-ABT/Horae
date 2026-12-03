import { randomBytes } from 'node:crypto';

const style = String.raw`
:root{color-scheme:light;--ink:#1c2c29;--paper:#f1f3ed;--line:#c7d0c5;--accent:#005f54;--muted:#40534c;font-family:"Segoe UI","Microsoft YaHei",sans-serif}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink)}main{width:min(100% - 2rem,46rem);margin:clamp(1.25rem,6vw,4rem) auto;padding-bottom:2rem}header{border-bottom:2px solid var(--ink);padding:0 0 1rem}h1{font-family:Georgia,"Songti SC","SimSun",serif;font-size:clamp(1.9rem,6vw,3.25rem);line-height:1.12;margin:0 0 .6rem;overflow-wrap:anywhere}p{margin:.4rem 0}.status{color:var(--muted);font-size:.9rem}form,.controls{display:grid;gap:.65rem;margin-top:1rem}.controls{display:flex;flex-wrap:wrap}.controls button{flex:1 0 auto}input,textarea,button{font:inherit;min-height:44px}input,textarea{width:100%;border:1px solid var(--line);border-radius:0;padding:.75rem;background:#fff;color:var(--ink)}textarea{min-height:92px;resize:vertical}button{border:1px solid var(--accent);padding:.55rem .85rem;color:var(--accent);background:transparent;cursor:pointer}button.primary{background:var(--accent);color:#fff}button:disabled{opacity:.5;cursor:default}:focus-visible{outline:3px solid #b4431a;outline-offset:3px}.messages{display:grid;gap:.85rem;margin:1.2rem 0 0;padding:0;list-style:none}.message{padding:.8rem .95rem;background:white;border-left:3px solid var(--accent)}.message.user{background:#e4ece4;border-left-color:#52725f}.message p{white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.55}.role{font-weight:600;font-size:.82rem}.error{color:#822b19;min-height:1.4rem}[hidden]{display:none!important}
`;
const app = String.raw`
const byId=(id)=>document.getElementById(id);
let view;
let after=0;
let reading=false;
const error=byId('error');
const send=(path,input)=>fetch('/device/'+path,input===undefined?{cache:'no-store'}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(input),cache:'no-store'}).then(async res=>{
  const result=await res.json();
  if(!res.ok)throw new Error(result.error?.code??'REQUEST_FAILED');
  return result;
});
const showError=(cause)=>{error.textContent=cause.message;};
const statusLabels={RUNNING:'正在运行',WAITING_APPROVAL:'等待审批',DELIVERED:'已交付',PAUSED:'已暂停',NEEDS_INPUT:'需要输入',CANCELLED:'已中断',FAILED:'失败'};
function render(current){
  view=current;
  byId('pair').hidden=true;
  byId('session').hidden=false;
  byId('title').textContent=current.session.goal;
  const owned=current.lease.deviceId===current.device.id;
  const editable=current.device.access==='control';
  const owner=owned?'由此设备控制':current.lease.deviceId?'由另一台设备控制':'由本机控制';
  byId('status').textContent=(statusLabels[current.session.run?.outcome]??'会话空闲')+' · '+owner;
  byId('take').hidden=!editable||owned;
  byId('composer').hidden=!owned;
  const run=current.session.run?.outcome;
  byId('pause').disabled=!owned||!['RUNNING','WAITING_APPROVAL'].includes(run);
  byId('interrupt').disabled=!owned||!['RUNNING','WAITING_APPROVAL','PAUSED'].includes(run);
  byId('resume').disabled=!owned||run!=='PAUSED';
  for(const message of current.messages){
    const element=document.createElement('li');element.className='message '+message.role;
    const role=document.createElement('span');role.className='role';role.textContent=message.role==='user'?'用户':'Horae';
    const text=document.createElement('p');text.textContent=message.text+(message.truncated?'…':'');
    element.append(role,text);byId('messages').append(element);
  }
  after=current.cursor;
}
async function refresh(){
  if(reading)return;
  reading=true;
  try{let current;do{current=await send('view?after='+after);render(current);}while(current.hasMore);}finally{reading=false;}
}
async function pair(code){
  await send('pair',{code});
  if(location.hash)history.replaceState(null,'',location.pathname);
  after=0;byId('messages').replaceChildren();await refresh();
}
function act(action,input){
  error.textContent='';
  return send(action,{expectedControlEpoch:view.lease.epoch,...input}).then(result=>refresh().then(()=>result)).catch(cause=>{showError(cause);return null;});
}
byId('pair').addEventListener('submit',event=>{event.preventDefault();error.textContent='';void pair(byId('code').value.trim()).catch(showError);});
byId('take').addEventListener('click',()=>void act('take',{}));
byId('composer').addEventListener('submit',event=>{
  event.preventDefault();const input=byId('prompt');const prompt=input.value.trim();if(!prompt)return;
  void act('submit',{requestId:crypto.randomUUID(),prompt,fence:view.session.fence,intent:view.session.run?.outcome==='RUNNING'?'QUEUE':'ADVANCE'}).then(result=>{
    if(result&&result.status!=='REJECTED')input.value='';
    if(result?.status==='REJECTED')error.textContent=result.reason;
  });
});
for(const [id,mode] of [['pause','PAUSE'],['interrupt','INTERRUPT']])byId(id).addEventListener('click',()=>void act('stop',{mode,requestId:crypto.randomUUID(),runId:view.session.run.id,ownerEpoch:view.session.fence.ownerEpoch}));
byId('resume').addEventListener('click',()=>void act('resume',{requestId:crypto.randomUUID(),runId:view.session.run.id,revision:view.session.revision}));
const code=location.hash.slice(1);
if(code)void pair(code).catch(showError);
else void refresh().catch(cause=>{if(cause.message!=='COMPANION_AUTH_REQUIRED')showError(cause);});
setInterval(()=>{if(view&&!document.hidden)void refresh().catch(cause=>{
  if(cause.message==='COMPANION_AUTH_REQUIRED'){view=undefined;after=0;byId('messages').replaceChildren();byId('session').hidden=true;byId('pair').hidden=false;byId('title').textContent='连接本机会话';}
  showError(cause);
});},800);
`;

export function companionPage() {
  const nonce = randomBytes(18).toString('base64');
  const csp =
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; connect-src 'self'; style-src 'nonce-" +
    nonce +
    "'; script-src 'nonce-" +
    nonce +
    "'";
  const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Horae 会话接管</title><style nonce="${nonce}">${style}</style><main>
  <header><h1 id="title">连接本机会话</h1><p id="status" class="status" aria-live="polite"></p></header>
  <form id="pair"><label for="code">配对码</label><input id="code" autocomplete="off" spellcheck="false" required><button class="primary">连接</button></form>
  <p id="error" class="error" role="alert"></p>
  <section id="session" hidden><div class="controls" aria-label="会话控制"><button id="take" class="primary">接管</button><button id="pause">暂停</button><button id="resume">继续</button><button id="interrupt">中断</button></div>
  <ol id="messages" class="messages" aria-label="会话消息"></ol>
  <form id="composer" hidden><label for="prompt">补充任务</label><textarea id="prompt" maxlength="32768" required></textarea><button class="primary">发送</button></form></section>
  </main><script nonce="${nonce}">${app}</script></html>`;
  return { html, csp };
}
