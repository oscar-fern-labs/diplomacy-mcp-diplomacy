import WebSocket from 'ws';

function testWs(url) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { rejectUnauthorized: false });
    const results = { url, messages: [] };
    ws.on('open', () => {
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
      setTimeout(() => {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
      }, 100);
    });
    ws.on('message', (data) => {
      results.messages.push(data.toString());
      if (results.messages.length >= 2) {
        ws.close();
      }
    });
    ws.on('close', () => resolve(results));
    ws.on('error', (err) => {
      resolve({ url, error: err.message });
    });
  });
}

(async () => {
  const urls = [
    'ws://localhost:8787/ws',
    'wss://mcp-ws-morphvm-fy37137h.http.cloud.morph.so/ws',
  ];
  const out = [];
  for (const u of urls) {
    // eslint-disable-next-line no-await-in-loop
    const res = await testWs(u);
    out.push(res);
  }
  console.log(JSON.stringify(out, null, 2));
})();

