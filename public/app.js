(function(){
  const sseBase = 'https://mcp-ws-morphvm-fy37137h.http.cloud.morph.so/sse';
  const rpcBase = 'https://mcp-ws-morphvm-fy37137h.http.cloud.morph.so/rpc';

  const el = (id)=>document.getElementById(id);
  const streamLog = el('streamLog');
  const boardOut = el('boardOut');
  const messagesOut = el('messagesOut');
  const historyOut = el('historyOut');
  const connStatus = el('connStatus');

  function log(obj){
    const line = typeof obj === 'string' ? obj : JSON.stringify(obj);
    streamLog.textContent += line + '\n';
    streamLog.scrollTop = streamLog.scrollHeight;
  }

  function genId(){ return crypto.randomUUID(); }

  function setSession(s){ el('sessionId').value = s; updateUrls(); }
  function getSession(){ return el('sessionId').value.trim(); }

  function updateUrls(){
    const s = getSession();
    el('sseUrl').textContent = s ? `${sseBase}?session=${s}` : sseBase;
    el('rpcUrl').textContent = s ? `${rpcBase}?session=${s}` : rpcBase;
  }

  let es;
  function connectSSE(){
    const s = getSession();
    if (!s) { setSession(genId()); }
    if (es) { es.close(); }
    const url = `${sseBase}?session=${getSession()}`;
    es = new EventSource(url);
    es.onopen = ()=>{ connStatus.textContent = 'Connected'; log('[SSE open]'); };
    es.onerror = (e)=>{ connStatus.textContent = 'Error'; log('[SSE error]'); };
    es.onmessage = (ev)=>{
      try { const data = JSON.parse(ev.data); log({ event:'message', data });
        if (data.result && data.result.result && data.result.result.content){
          const textParts = data.result.result.content.filter(c=>c.type==='text').map(c=>c.text).join('\n');
          if (data.id && window._awaiting && window._awaiting[data.id]){
            window._awaiting[data.id](data.result.result);
            delete window._awaiting[data.id];
          }
          if (data.method === 'tools/call' || data.result?.result){ /* noop */ }
        }
      } catch(err){ log('parse error: ' + err); }
    };
  }

  async function rpc(payload){
    const sid = getSession();
    const id = payload.id || genId();
    payload.id = id;
    window._awaiting = window._awaiting || {};
    const p = new Promise((resolve)=>{ window._awaiting[id] = resolve; });
    await fetch(`${rpcBase}?session=${sid}`, { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(payload) });
    return p;
  }

  function initialize(){
    return rpc({ jsonrpc:'2.0', method:'initialize', params:{}, id: genId() });
  }

  function toolsList(){
    return rpc({ jsonrpc:'2.0', method:'tools/list', params:{}, id: genId() });
  }

  async function inspectBoard(){
    const code = el('gameCode').value.trim();
    if (!code) return alert('Enter game code');
    const res = await rpc({ jsonrpc:'2.0', method:'tools/call', params:{ name:'inspect_board', arguments:{ code } }, id: genId() });
    const text = res.content?.filter(c=>c.type==='text').map(c=>c.text).join('\n') || '';
    boardOut.textContent = text;
  }

  async function listMessages(){
    const code = el('gameCode').value.trim();
    if (!code) return alert('Enter game code');
    const res = await rpc({ jsonrpc:'2.0', method:'tools/call', params:{ name:'list_messages', arguments:{ code, limit:100 } }, id: genId() });
    const text = res.content?.filter(c=>c.type==='text').map(c=>c.text).join('\n') || '';
    messagesOut.textContent = text;
  }

  async function history(){
    const code = el('gameCode').value.trim();
    if (!code) return alert('Enter game code');
    const res = await rpc({ jsonrpc:'2.0', method:'tools/call', params:{ name:'history', arguments:{ code, limit:50 } }, id: genId() });
    const text = res.content?.filter(c=>c.type==='text').map(c=>c.text).join('\n') || '';
    historyOut.textContent = text;
  }

  el('regenSession').onclick = ()=> setSession(genId());
  el('connectBtn').onclick = async ()=>{
    connectSSE();
    await initialize();
    await toolsList();
  };
  el('inspectBtn').onclick = inspectBoard;
  el('messagesBtn').onclick = listMessages;
  el('historyBtn').onclick = history;

  // boot
  setSession(genId());
  updateUrls();
})();

