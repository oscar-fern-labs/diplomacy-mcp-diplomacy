import WebSocket from 'ws';

const WS_URL = 'wss://mcp-ws-morphvm-fy37137h.http.cloud.morph.so/ws';

function onceOpen(ws) {
  return new Promise((resolve, reject) => {
    ws.on('open', resolve);
    ws.on('error', reject);
  });
}

let nextId = 1;
const waiters = new Map();

function sendRpc(ws, method, params = {}) {
  const id = nextId++;
  const msg = { jsonrpc: '2.0', id, method, params };
  ws.send(JSON.stringify(msg));
  return new Promise((resolve, reject) => {
    waiters.set(id, { resolve, reject });
    setTimeout(() => {
      if (waiters.has(id)) {
        waiters.delete(id);
        reject(new Error(`RPC timeout for ${method}`));
      }
    }, 15000);
  });
}

async function run() {
  const ws = new WebSocket(WS_URL);
  ws.on('message', (data) => {
    try {
      const obj = JSON.parse(data.toString());
      if (Object.prototype.hasOwnProperty.call(obj, 'id')) {
        const waiter = waiters.get(obj.id);
        if (waiter) {
          waiters.delete(obj.id);
          if (obj.error) waiter.reject(new Error(obj.error.message || 'RPC error'));
          else waiter.resolve(obj.result);
          return;
        }
      }
      console.log('[ws]', obj);
    } catch (e) {
      console.log('non-JSON message', data.toString());
    }
  });

  await onceOpen(ws);
  console.log('Connected to', WS_URL);

  // 1) Initialize and list tools
  const init = await sendRpc(ws, 'initialize', {});
  console.log('initialize ->', init);
  const tools = await sendRpc(ws, 'tools/list', {});
  console.log('tools/list ->', tools.tools.map(t => t.name));

  // 2) Create a game
  const code = process.env.CODE || 'DEMO01';
  const createRes = await sendRpc(ws, 'tools/call', { name: 'create_game', arguments: { code } });
  console.log('create_game ->', createRes.content?.[0]?.text);

  // 3) Join two players
  const joinA = await sendRpc(ws, 'tools/call', { name: 'join_game', arguments: { code, name: 'Alice', power: 'ENG' } });
  const joinB = await sendRpc(ws, 'tools/call', { name: 'join_game', arguments: { code, name: 'Bob', power: 'FRA' } });
  console.log('join A ->', joinA.data);
  console.log('join B ->', joinB.data);

  // 4) Send a diplomatic message
  await sendRpc(ws, 'tools/call', { name: 'send_message', arguments: { code, from_player_id: joinA.data.playerId, to_player_id: joinB.data.playerId, body: 'Shall we DMZ the Channel?' } });
  const msgs = await sendRpc(ws, 'tools/call', { name: 'list_messages', arguments: { code, limit: 10 } });
  console.log('list_messages ->', msgs.content?.[0]?.text);

  // 5) Inspect board
  const board = await sendRpc(ws, 'tools/call', { name: 'inspect_board', arguments: { code } });
  console.log('inspect_board ->\n' + (board.content?.[0]?.text || ''));

  // 6) Submit simple orders (extremely simplified adjudication)
  await sendRpc(ws, 'tools/call', { name: 'submit_orders', arguments: { code, player_id: joinA.data.playerId, orders: 'F LON - NTH\nF EDI H\nA LVP - YOR' } });
  await sendRpc(ws, 'tools/call', { name: 'submit_orders', arguments: { code, player_id: joinB.data.playerId, orders: 'F BRE - ENG\nA PAR - BUR\nA MAR H' } });
  console.log('orders submitted');

  // 7) Ready up both players -> phase will advance once all ready
  console.log('readying up...');
  await sendRpc(ws, 'tools/call', { name: 'ready_up', arguments: { code, player_id: joinA.data.playerId } });
  const readyB = await sendRpc(ws, 'tools/call', { name: 'ready_up', arguments: { code, player_id: joinB.data.playerId } });
  console.log('ready_up (B) ->\n' + (readyB.content?.[0]?.text || ''));

  // 8) Review history
  const hist = await sendRpc(ws, 'tools/call', { name: 'history', arguments: { code, limit: 10 } });
  console.log('history ->\n' + (hist.content?.[0]?.text || ''));

  ws.close();
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});

