import fetch from 'node-fetch';
import EventSource from 'eventsource';

const BASE = 'https://mcp-ws-morphvm-fy37137h.http.cloud.morph.so';

let nextId = 1;
function rpc(id, method, params) {
  return { jsonrpc: '2.0', id, method, params };
}

async function post(session, payload) {
  const res = await fetch(`${BASE}/rpc?session=${session}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`RPC POST failed: ${res.status}`);
}

async function onceSseMessage(es) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('SSE timeout')), 15000);
    es.onmessage = (ev) => {
      try { clearTimeout(timer); resolve(JSON.parse(ev.data)); } catch (e) { reject(e); }
    };
    es.onerror = (err) => reject(err);
  });
}

async function run() {
  const es = new EventSource(`${BASE}/sse`);
  const first = await onceSseMessage(es);
  const session = first.session ?? first?.result?.session ?? first?.id;
  if (!session) throw new Error('No session id from SSE open event');
  console.log('SSE session:', session);

  // initialize
  await post(session, rpc(nextId, 'initialize', {}));
  let reply = await onceSseMessage(es); console.log('initialize ->', reply.result);

  // tools/list
  await post(session, rpc(++nextId, 'tools/list', {}));
  reply = await onceSseMessage(es); console.log('tools/list ->', reply.result.tools.map(t => t.name));

  const code = process.env.CODE || 'DEMO02';

  // create_game
  await post(session, rpc(++nextId, 'tools/call', { name: 'create_game', arguments: { code } }));
  reply = await onceSseMessage(es); console.log('create_game ->', reply.result.content?.[0]?.text);

  // join two players
  await post(session, rpc(++nextId, 'tools/call', { name: 'join_game', arguments: { code, name: 'Alice', power: 'ENG' } }));
  const joinA = await onceSseMessage(es); console.log('join A ->', joinA.result.data);
  await post(session, rpc(++nextId, 'tools/call', { name: 'join_game', arguments: { code, name: 'Bob', power: 'FRA' } }));
  const joinB = await onceSseMessage(es); console.log('join B ->', joinB.result.data);

  // message
  await post(session, rpc(++nextId, 'tools/call', { name: 'send_message', arguments: { code, from_player_id: joinA.result.data.playerId, to_player_id: joinB.result.data.playerId, body: 'Shall we DMZ the Channel?' } }));
  await onceSseMessage(es); // ack
  await post(session, rpc(++nextId, 'tools/call', { name: 'list_messages', arguments: { code, limit: 10 } }));
  reply = await onceSseMessage(es); console.log('list_messages ->', reply.result.content?.[0]?.text);

  // inspect_board
  await post(session, rpc(++nextId, 'tools/call', { name: 'inspect_board', arguments: { code } }));
  reply = await onceSseMessage(es); console.log('inspect_board ->\n' + (reply.result.content?.[0]?.text || ''));

  // submit orders
  await post(session, rpc(++nextId, 'tools/call', { name: 'submit_orders', arguments: { code, player_id: joinA.result.data.playerId, orders: 'F LON - NTH\nF EDI H\nA LVP - YOR' } }));
  await onceSseMessage(es);
  await post(session, rpc(++nextId, 'tools/call', { name: 'submit_orders', arguments: { code, player_id: joinB.result.data.playerId, orders: 'F BRE - ENG\nA PAR - BUR\nA MAR H' } }));
  await onceSseMessage(es);

  // ready_up both
  await post(session, rpc(++nextId, 'tools/call', { name: 'ready_up', arguments: { code, player_id: joinA.result.data.playerId } }));
  await onceSseMessage(es);
  await post(session, rpc(++nextId, 'tools/call', { name: 'ready_up', arguments: { code, player_id: joinB.result.data.playerId } }));
  reply = await onceSseMessage(es); console.log('ready_up(B) ->\n' + (reply.result.content?.[0]?.text || ''));

  // history
  await post(session, rpc(++nextId, 'tools/call', { name: 'history', arguments: { code, limit: 10 } }));
  reply = await onceSseMessage(es); console.log('history ->\n' + (reply.result.content?.[0]?.text || ''));

  es.close();
}

run().catch((e) => { console.error(e); process.exit(1); });

