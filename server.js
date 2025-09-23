import http from "http";
import express from "express";
import { WebSocketServer } from "ws";
import { Pool } from "pg";
import dotenv from "dotenv";
import { randomUUID } from "crypto";

dotenv.config();

const PORT = process.env.PORT || 8787;
const HOST = process.env.HOST || "0.0.0.0";
const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL) {
  console.error("DATABASE_URL env var is required");
  process.exit(1);
}

const pool = new Pool({ connectionString: DATABASE_URL });

async function initDb() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`
      CREATE TABLE IF NOT EXISTS games (
        id UUID PRIMARY KEY,
        code TEXT UNIQUE NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        phase TEXT NOT NULL DEFAULT 'Spring 1901 - Movement',
        board_state TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS players (
        id UUID PRIMARY KEY,
        game_id UUID NOT NULL REFERENCES games(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        power TEXT NOT NULL,
        ready BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE(game_id, power)
      );
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS messages (
        id UUID PRIMARY KEY,
        game_id UUID NOT NULL REFERENCES games(id) ON DELETE CASCADE,
        from_player_id UUID REFERENCES players(id) ON DELETE SET NULL,
        to_player_id UUID REFERENCES players(id) ON DELETE SET NULL,
        body TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS orders (
        id UUID PRIMARY KEY,
        game_id UUID NOT NULL REFERENCES games(id) ON DELETE CASCADE,
        player_id UUID NOT NULL REFERENCES players(id) ON DELETE CASCADE,
        phase TEXT NOT NULL,
        orders TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE(game_id, player_id, phase)
      );
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS history (
        id UUID PRIMARY KEY,
        game_id UUID NOT NULL REFERENCES games(id) ON DELETE CASCADE,
        phase TEXT NOT NULL,
        board_state TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

function initialBoardState() {
  // Simplified Diplomacy Position Notation (DPN)
  // Format: POW:UnitType Loc|UnitType Loc; ... per power
  return [
    "AUS:A Vie|A Bud|F Tri",
    "ENG:F Lon|F Edi|A Lvp",
    "FRA:A Par|A Mar|F Bre",
    "GER:A Ber|A Mun|F Kie",
    "ITA:A Ven|A Rom|F Nap",
    "RUS:A Mos|A War|F Sev|F StP",
    "TUR:A Con|A Smy|F Ank",
  ].join('; ');
}

function nextPhase(current) {
  // Very simple phase progression: Spring Movement -> Fall Movement -> Winter Adjustments -> next year Spring Movement
  const match = current.match(/(Spring|Fall|Winter) (\d{4})/);
  let year = match ? parseInt(match[2], 10) : 1901;
  let phaseType = match ? match[1] : "Spring";
  if (phaseType === "Spring") {
    return `Fall ${year} - Movement`;
  } else if (phaseType === "Fall") {
    return `Winter ${year} - Adjustments`;
  } else {
    return `Spring ${year + 1} - Movement`;
  }
}

function parseDPN(dpn) {
  const powers = {};
  const parts = dpn.split(';').map(s => s.trim()).filter(Boolean);
  for (const part of parts) {
    const [pow, rest] = part.split(':');
    const units = (rest || '').split('|').map(s => s.trim()).filter(Boolean);
    powers[pow] = units.map(u => {
      const [type, loc] = u.split(' ');
      return { type, loc };
    });
  }
  return powers;
}

function serializeDPN(powers) {
  return Object.entries(powers)
    .map(([pow, units]) => `${pow}:${units.map(u => `${u.type} ${u.loc}`).join('|')}`)
    .join('; ');
}

function applySimpleAdjudication(board, ordersByPower) {
  // Extremely simplified: handle only moves ("A Par - Bur" or "F Bre - Eng") and holds ("A Par H").
  // No supports, convoys, retreats, or dislodgements.
  // Bounces: if multiple units attempt to move to the same destination, all bounce (stay).
  const moves = [];
  for (const [pow, ordersText] of Object.entries(ordersByPower)) {
    const lines = (ordersText || '').split(/\n|;/).map(s => s.trim()).filter(Boolean);
    for (const line of lines) {
      const m = line.match(/^(A|F)\s+([A-Za-z]{3})(?:\s*-\s*([A-Za-z]{3})|\s+H)?/i);
      if (m) {
        const [, type, from, to] = m;
        moves.push({ pow, type: type.toUpperCase(), from: from.toUpperCase(), to: to ? to.toUpperCase() : null });
      }
    }
  }
  // Determine destinations contested
  const destCounts = new Map();
  for (const mv of moves) {
    if (!mv.to) continue;
    destCounts.set(mv.to, (destCounts.get(mv.to) || 0) + 1);
  }
  // Build lookup of current unit positions
  const unitByLoc = new Map();
  for (const [pow, units] of Object.entries(board)) {
    for (const unit of units) {
      unitByLoc.set(unit.loc.toUpperCase(), { pow, unit });
    }
  }
  // Apply moves
  for (const mv of moves) {
    const keyFrom = mv.from.toUpperCase();
    const isHold = !mv.to;
    const unitEntry = unitByLoc.get(keyFrom);
    if (!unitEntry) continue;
    if (isHold) continue;
    const contested = (destCounts.get(mv.to) || 0) > 1;
    if (contested) {
      // bounce, do nothing
      continue;
    }
    // Ensure destination not already occupied by a unit that also holds or moves in (we allow simple swap prevention)
    const occupying = Array.from(unitByLoc.entries()).find(([loc]) => loc === mv.to);
    if (occupying) {
      // If the occupying unit moves away (appears as a move from that loc), allow; otherwise bounce
      const occupyingFrom = mv.to;
      const otherMovingAway = moves.some(m2 => m2.from.toUpperCase() === occupyingFrom.toUpperCase());
      if (!otherMovingAway) {
        continue;
      }
    }
    // Move unit
    unitEntry.unit.loc = mv.to;
    unitByLoc.delete(keyFrom);
    unitByLoc.set(mv.to, unitEntry);
// Prepare Express app early for HTTP endpoints
const app = express();
app.get('/health', (_req, res) => res.json({ ok: true }));

function rpcErrorObj(id, code, message, data) {
  return { jsonrpc: '2.0', id, error: { code, message, data } };
}
function rpcResultObj(id, result) {
  return { jsonrpc: '2.0', id, result };
}

async function handleRpcMessage(msg, sendFn) {
  const { id, method, params } = msg || {};
  if (!method) {
    sendFn(rpcErrorObj(id || null, -32600, 'Invalid Request'));
    return;
  }
  try {
    if (method === 'initialize') {
      const result = {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {}, logging: {} },
        serverInfo: { name: 'diplomacy-mcp', version: '0.1.0' }
      };
      sendFn(rpcResultObj(id, result));
      return;
    }
    if (method === 'tools/list') {
      sendFn(rpcResultObj(id, { tools: toolDefs() }));
      return;
    }
    if (method === 'tools/call') {
      const name = params?.name;
      const args = params?.arguments || {};
      const toolRes = await handleToolCall(name, args);
      sendFn(rpcResultObj(id, toolRes));
      return;
    }
    if (method === 'ping') {
      sendFn(rpcResultObj(id, {}));
      return;
    }
    sendFn(rpcErrorObj(id, -32601, 'Method not found'));
  } catch (e) {
    sendFn(rpcErrorObj(id, -32000, e?.message || 'Server error'));
  }
}

  }
  return board;
}

// ----- Streamable HTTP (SSE + POST) ------
const sessions = new Map(); // sessionId -> { res }
function sseSend(sessionId, payload) {
  const entry = sessions.get(sessionId);
  if (!entry) return false;
  const line = `data: ${JSON.stringify(payload)}\n\n`;
  try { entry.res.write(line); return true; } catch (_) { return false; }
}

app.get('/sse', (req, res) => {
  // Create or reuse session
  let sessionId = (req.query.session || '').toString();
  if (!sessionId) {
    sessionId = randomUUID();
  }
  // If an existing session stream exists, end it
  const existing = sessions.get(sessionId);
  if (existing && existing.res) {
    try { existing.res.end(); } catch {}
  }
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  sessions.set(sessionId, { res });
  // Announce session
  res.write(`event: open\n`);
  res.write(`data: ${JSON.stringify({ session: sessionId })}\n\n`);
  req.on('close', () => {
    const cur = sessions.get(sessionId);
    if (cur && cur.res === res) {
      sessions.delete(sessionId);
    }
  });
});

app.post('/rpc', express.json({ limit: '1mb' }), async (req, res) => {
  const sessionId = (req.query.session || '').toString();
  if (!sessionId || !sessions.has(sessionId)) {
    return res.status(400).json({ error: 'missing or unknown session' });
  }
  const msg = req.body;
  const sendFn = (obj) => sseSend(sessionId, obj);
  // Handle one JSON-RPC message per POST
  try {
    await handleRpcMessage(msg, sendFn);
    return res.json({ ok: true });
  } catch (e) {
    // send error via SSE too if id present
    if (msg && typeof msg === 'object' && 'id' in msg) {
      sendFn({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: e?.message || 'Server error' } });
    }
    return res.status(500).json({ ok: false });
  }
});


// ----- Minimal MCP over WebSocket (JSON-RPC 2.0) ------
const app = express();
app.get('/health', (_req, res) => res.json({ ok: true }));

const server = http.createServer(app);

const wss = new WebSocketServer({ server, path: '/ws' });

function rpcError(id, code, message, data) {
  return JSON.stringify({ jsonrpc: '2.0', id, error: { code, message, data } });
}
function rpcResult(id, result) {
  return JSON.stringify({ jsonrpc: '2.0', id, result });
}

async function handleToolCall(name, args) {
  switch (name) {
    case 'create_game': {
      const code = (args?.code || Math.random().toString(36).slice(2, 8)).toUpperCase();
      const id = randomUUID();
      const board = initialBoardState();
      await pool.query('INSERT INTO games (id, code, board_state) VALUES ($1, $2, $3)', [id, code, board]);
      await pool.query('INSERT INTO history (id, game_id, phase, board_state) VALUES ($1,$2,$3,$4)', [randomUUID(), id, 'Spring 1901 - Movement', board]);
      return { content: [{ type: 'text', text: `Game ${code} created` }], data: { gameId: id, code, board } };
    }
    case 'join_game': {
      const { code, name, power } = args || {};
      if (!code || !name) throw new Error('code and name are required');
      const { rows: games } = await pool.query('SELECT * FROM games WHERE code=$1', [code]);
      if (!games.length) throw new Error('game not found');
      const game = games[0];
      // Determine power
      const allPowers = ['AUS','ENG','FRA','GER','ITA','RUS','TUR'];
      let chosen = power && allPowers.includes(power.toUpperCase()) ? power.toUpperCase() : null;
      const taken = await pool.query('SELECT power FROM players WHERE game_id=$1', [game.id]);
      const takenSet = new Set(taken.rows.map(r => r.power));
      if (!chosen) {
        chosen = allPowers.find(p => !takenSet.has(p));
      }
      if (!chosen) throw new Error('no powers available');
      const pid = randomUUID();
      await pool.query('INSERT INTO players (id, game_id, name, power) VALUES ($1,$2,$3,$4)', [pid, game.id, name, chosen]);
      return { content: [{ type: 'text', text: `Joined ${code} as ${chosen}` }], data: { playerId: pid, gameId: game.id, power: chosen } };
    }
    case 'send_message': {
      const { code, from_player_id, to_player_id, body } = args || {};
      if (!code || !from_player_id || !body) throw new Error('code, from_player_id and body are required');
      const g = await pool.query('SELECT id FROM games WHERE code=$1', [code]);
      if (!g.rowCount) throw new Error('game not found');
      const mid = randomUUID();
      await pool.query('INSERT INTO messages (id, game_id, from_player_id, to_player_id, body) VALUES ($1,$2,$3,$4,$5)', [mid, g.rows[0].id, from_player_id, to_player_id || null, body]);
      return { content: [{ type: 'text', text: 'Message sent' }], data: { messageId: mid } };
    }
    case 'list_messages': {
      const { code, limit } = args || {};
      if (!code) throw new Error('code required');
      const g = await pool.query('SELECT id FROM games WHERE code=$1', [code]);
      if (!g.rowCount) throw new Error('game not found');
      const { rows } = await pool.query(`
        SELECT m.id, m.body, m.created_at, fp.power as from_power, tp.power as to_power
        FROM messages m
        LEFT JOIN players fp ON fp.id = m.from_player_id
        LEFT JOIN players tp ON tp.id = m.to_player_id
        WHERE m.game_id=$1
        ORDER BY m.created_at DESC
        LIMIT $2
      `, [g.rows[0].id, Math.min(200, Number(limit) || 50)]);
      const lines = rows.map(r => `[${r.created_at.toISOString()}] ${r.from_power || 'SYS'} -> ${r.to_power || 'ALL'}: ${r.body}`).join('\n');
      return { content: [{ type: 'text', text: lines || 'No messages' }] };
    }
    case 'inspect_board': {
      const { code } = args || {};
      if (!code) throw new Error('code required');
      const g = await pool.query('SELECT phase, board_state FROM games WHERE code=$1', [code]);
      if (!g.rowCount) throw new Error('game not found');
      const { phase, board_state } = g.rows[0];
      return { content: [{ type: 'text', text: `${phase}\n${board_state}` }], data: { phase, board_state } };
    }
    case 'submit_orders': {
      const { code, player_id, orders } = args || {};
      if (!code || !player_id || !orders) throw new Error('code, player_id, orders required');
      const g = await pool.query('SELECT id, phase FROM games WHERE code=$1', [code]);
      if (!g.rowCount) throw new Error('game not found');
      const game = g.rows[0];
      const exists = await pool.query('SELECT 1 FROM orders WHERE game_id=$1 AND player_id=$2 AND phase=$3', [game.id, player_id, game.phase]);
      if (exists.rowCount) {
        await pool.query('UPDATE orders SET orders=$1 WHERE game_id=$2 AND player_id=$3 AND phase=$4', [orders, game.id, player_id, game.phase]);
      } else {
        await pool.query('INSERT INTO orders (id, game_id, player_id, phase, orders) VALUES ($1,$2,$3,$4,$5)', [randomUUID(), game.id, player_id, game.phase, orders]);
      }
      return { content: [{ type: 'text', text: 'Orders recorded' }] };
    }
    case 'ready_up': {
      const { code, player_id } = args || {};
      if (!code || !player_id) throw new Error('code and player_id required');
      const g = await pool.query('SELECT id, phase, board_state FROM games WHERE code=$1', [code]);
      if (!g.rowCount) throw new Error('game not found');
      const game = g.rows[0];
      await pool.query('UPDATE players SET ready=true WHERE id=$1', [player_id]);
      const { rows: prs } = await pool.query('SELECT id, power, ready FROM players WHERE game_id=$1', [game.id]);
      const allReady = prs.length > 0 && prs.every(p => p.ready);
      if (!allReady) {
        return { content: [{ type: 'text', text: 'Ready noted. Waiting for others.' }] };
      }
      // Collect orders per power
      const { rows: ords } = await pool.query('SELECT p.power, o.orders FROM orders o JOIN players p ON p.id=o.player_id WHERE o.game_id=$1 AND o.phase=$2', [game.id, game.phase]);
      const ordersByPower = {};
      for (const r of ords) { ordersByPower[r.power] = r.orders; }
      const board = parseDPN(game.board_state);
      const newBoard = applySimpleAdjudication(board, ordersByPower);
      const newDpn = serializeDPN(newBoard);
      const next = nextPhase(game.phase);
      await pool.query('UPDATE games SET phase=$1, board_state=$2 WHERE id=$3', [next, newDpn, game.id]);
      await pool.query('INSERT INTO history (id, game_id, phase, board_state) VALUES ($1,$2,$3,$4)', [randomUUID(), game.id, next, newDpn]);
      await pool.query('UPDATE players SET ready=false WHERE game_id=$1', [game.id]);
      return { content: [{ type: 'text', text: `Advanced to ${next}\n${newDpn}` }], data: { phase: next, board_state: newDpn } };
    }
    case 'history': {
      const { code, limit } = args || {};
      if (!code) throw new Error('code required');
      const g = await pool.query('SELECT id FROM games WHERE code=$1', [code]);
      if (!g.rowCount) throw new Error('game not found');
      const { rows } = await pool.query('SELECT phase, board_state, created_at FROM history WHERE game_id=$1 ORDER BY created_at DESC LIMIT $2', [g.rows[0].id, Math.min(100, Number(limit) || 25)]);
      const text = rows.map(r => `[${r.created_at.toISOString()}] ${r.phase}: ${r.board_state}`).join('\n');
      return { content: [{ type: 'text', text: text || 'No history' }] };
      }
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
}

// WebSocket transport uses the same RPC handler
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws) => {
  ws.on('message', async (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch {
      ws.send(JSON.stringify(rpcErrorObj(null, -32700, 'Parse error')));
      return;
    }
    await handleRpcMessage(msg, (obj) => ws.send(JSON.stringify(obj)));
  });
});

(async () => {
  await initDb();
  server.listen(PORT, HOST, () => {
    console.log(`MCP server listening on ws://${HOST}:${PORT}/ws (and HTTP SSE on /sse, POST /rpc)`);
  });
})();

    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function toolDefs() {
  return [
    { name: 'create_game', description: 'Create a new Diplomacy game', inputSchema: { type: 'object', properties: { code: { type: 'string', description: 'Optional game code' } }, additionalProperties: false } },
    { name: 'join_game', description: 'Join a game by code as a named player (and optional power)', inputSchema: { type: 'object', properties: { code: { type: 'string' }, name: { type: 'string' }, power: { type: 'string', enum: ['AUS','ENG','FRA','GER','ITA','RUS','TUR'] } }, required: ['code','name'], additionalProperties: false } },
    { name: 'send_message', description: 'Send a private or global message', inputSchema: { type: 'object', properties: { code: { type: 'string' }, from_player_id: { type: 'string' }, to_player_id: { type: 'string', nullable: true }, body: { type: 'string' } }, required: ['code','from_player_id','body'], additionalProperties: false } },
    { name: 'list_messages', description: 'List recent messages', inputSchema: { type: 'object', properties: { code: { type: 'string' }, limit: { type: 'number' } }, required: ['code'], additionalProperties: false } },
    { name: 'inspect_board', description: 'Get current phase and board state (DPN text)', inputSchema: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'], additionalProperties: false } },
    { name: 'submit_orders', description: 'Submit or update your orders for current phase', inputSchema: { type: 'object', properties: { code: { type: 'string' }, player_id: { type: 'string' }, orders: { type: 'string', description: 'One order per line, e.g. "A Par - Bur" or "F Bre H"' } }, required: ['code','player_id','orders'], additionalProperties: false } },
    { name: 'ready_up', description: 'Indicate you are ready; when all are ready, the phase advances and orders are adjudicated simply', inputSchema: { type: 'object', properties: { code: { type: 'string' }, player_id: { type: 'string' } }, required: ['code','player_id'], additionalProperties: false } },
    { name: 'history', description: 'Show recent board history snapshots', inputSchema: { type: 'object', properties: { code: { type: 'string' }, limit: { type: 'number' } }, required: ['code'], additionalProperties: false } },
  ];
}

wss.on('connection', (ws) => {
  ws.on('message', async (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch (e) {
      ws.send(rpcError(null, -32700, 'Parse error'));
      return;
    }
    const { id, method, params } = msg || {};
    if (!method) {
      ws.send(rpcError(id || null, -32600, 'Invalid Request'));
      return;
    }
    try {
      if (method === 'initialize') {
        const result = {
          protocolVersion: '2024-11-05',
          capabilities: {
            tools: {},
            logging: {}
          },
          serverInfo: { name: 'diplomacy-mcp', version: '0.1.0' }
        };
        ws.send(rpcResult(id, result));
        return;
      }
      if (method === 'tools/list') {
        ws.send(rpcResult(id, { tools: toolDefs() }));
        return;
      }
      if (method === 'tools/call') {
        const name = params?.name;
        const args = params?.arguments || {};
        const toolRes = await handleToolCall(name, args);
        ws.send(rpcResult(id, toolRes));
        return;
      }
      if (method === 'ping') {
        ws.send(rpcResult(id, {}));
        return;
      }
      ws.send(rpcError(id, -32601, 'Method not found'));
    } catch (e) {
      ws.send(rpcError(id, -32000, e?.message || 'Server error'));
    }
  });
});

(async () => {
  await initDb();
  server.listen(PORT, HOST, () => {
    console.log(`MCP server listening on ws://${HOST}:${PORT}/ws`);
  });
})();




