const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'YURIOWNER';
const DATA_FILE = path.join(__dirname, 'data.json');

const KITE_PRICES = { classica: 0, diamante: 150, dragao: 300, aguia: 500, arcoiris: 800, ninja: 1200 };
const LINE_PRICES = { comum: 0, reforcada: 200, kevlar: 600 };
const COLORS = ['#ff7a59', '#59c3ff', '#9be564', '#ffd166', '#c77dff', '#ff6b9d', '#4dd0e1', '#ffffff'];

let db = { users: {}, nextId: 100000 };
try { db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch (e) {}
let saveTimer = null;
function saveDb() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeFile(DATA_FILE, JSON.stringify(db), () => {}), 300);
}

const sessions = new Map();
const rooms = new Map();
const PUBLIC = new Set(['auth:register', 'auth:login', 'auth:resume', 'admin:login']);

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (req, res) => res.send('ok'));
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 2e6 });

const norm = s => String(s || '').trim().toLowerCase();
const rnd = n => crypto.randomBytes(n).toString('hex');
const hashPass = (p, salt) => crypto.scryptSync(p, salt, 64).toString('hex');
const clean = (s, n) => String(s || '').replace(/[<>]/g, '').trim().slice(0, n);
const userOf = name => db.users[norm(name)] || null;
const me = s => userOf(s.data.name);
const vec = a => (Array.isArray(a) && a.length === 3 ? a.map(n => Number(n) || 0) : [0, 0, 0]);
const has = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);
const socketsOf = name => [...io.sockets.sockets.values()].filter(s => s.data.name && norm(s.data.name) === norm(name));

function profileOf(u) {
  return {
    name: u.name, id: u.id, bio: u.bio, color: u.color, coins: u.coins,
    kites: u.kites, lines: u.lines, selectedKite: u.selectedKite, selectedLine: u.selectedLine,
    flights: u.flights, bestTime: u.bestTime
  };
}
function accessError(u) {
  if (u.banned) return 'Esta conta foi banida.';
  if (u.suspendedUntil > Date.now()) return 'Conta suspensa até ' + new Date(u.suspendedUntil).toLocaleString('pt-BR');
  return null;
}
function notify(name, ev, data) { socketsOf(name).forEach(s => s.emit(ev, data)); }
function friendsPayload(u) {
  return { friends: u.friends.map(f => ({ name: f, online: socketsOf(f).length > 0 })), requests: u.requests };
}
function pushFriends(name) {
  const u = userOf(name);
  if (u) notify(name, 'friends', friendsPayload(u));
}
function roomPublic(r) {
  return {
    code: r.code, name: r.name, host: r.host, max: r.max, isPrivate: r.isPrivate, state: r.state,
    players: r.order.map(n => {
      const u = userOf(n) || {};
      return { name: n, color: u.color || '#ffffff', ready: !!r.ready[n], kite: u.selectedKite || 'classica' };
    })
  };
}
function pushRoom(r) { io.to('room:' + r.code).emit('room', roomPublic(r)); }
function pushRoomList() {
  io.emit('roomList', [...rooms.values()].filter(r => !r.isPrivate && r.state === 'lobby').map(roomPublic));
}
function makeCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let c;
  do {
    c = '';
    for (let i = 0; i < 5; i++) c += chars[Math.floor(Math.random() * chars.length)];
  } while (rooms.has(c));
  return c;
}
function sysMsg(code, text) {
  io.to('room:' + code).emit('roomChat', { name: 'Sistema', text, t: Date.now(), sys: true });
}
function joinRoom(socket, r) {
  const name = socket.data.name;
  socket.join('room:' + r.code);
  socket.data.room = r.code;
  r.order.push(name);
  r.ready[name] = false;
  socket.emit('joined', roomPublic(r));
  pushRoom(r);
  pushRoomList();
  sysMsg(r.code, name + ' entrou na sala');
}
function leaveRoom(socket) {
  const code = socket.data.room;
  if (!code) return;
  socket.leave('room:' + code);
  socket.data.room = null;
  const r = rooms.get(code);
  if (!r) return;
  const name = socket.data.name;
  r.order = r.order.filter(n => n !== name);
  delete r.ready[name];
  io.to('room:' + code).emit('playerLeft', name);
  if (r.order.length === 0) {
    rooms.delete(code);
  } else {
    if (r.host === name) r.host = r.order[0];
    if (r.state === 'playing' && r.order.length < 2) {
      r.state = 'lobby';
      io.to('room:' + code).emit('gameEnd');
    }
    pushRoom(r);
    sysMsg(code, name + ' saiu da sala');
  }
  pushRoomList();
}
function login(socket, u, reply) {
  const err = accessError(u);
  if (err) return reply({ error: err });
  const token = rnd(24);
  sessions.set(token, u.name);
  socket.data.name = u.name;
  pushFriends(u.name);
  u.friends.forEach(pushFriends);
  reply({ ok: true, token, profile: profileOf(u) });
}
function kickUser(name, msg) {
  const k = norm(name);
  for (const [tok, n] of sessions) if (norm(n) === k) sessions.delete(tok);
  socketsOf(name).forEach(s => {
    s.emit('kicked', msg);
    leaveRoom(s);
    s.data.name = null;
    s.disconnect(true);
  });
}

io.on('connection', socket => {
  socket.data = { name: null, room: null, admin: false };

  const on = (ev, fn, adminOnly = false) => socket.on(ev, (data, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const d = data && typeof data === 'object' ? data : {};
    if (adminOnly ? !socket.data.admin : (!PUBLIC.has(ev) && !socket.data.name)) {
      return reply({ error: 'Sem permissão ou não logado.' });
    }
    try { fn(d, reply); } catch (e) { console.error(e); reply({ error: 'Erro no servidor.' }); }
  });

  // ---------- CONTAS ----------
  on('auth:register', (d, reply) => {
    const name = clean(d.name, 16);
    const pass = String(d.password || '');
    if (!/^\w{3,16}$/.test(name)) return reply({ error: 'Nome: 3 a 16 letras, números ou _' });
    if (pass.length < 4) return reply({ error: 'Senha com no mínimo 4 caracteres' });
    if (userOf(name)) return reply({ error: 'Esse nome já existe' });
    const salt = rnd(16);
    const u = {
      name, id: db.nextId++, salt, pass: hashPass(pass, salt), created: Date.now(),
      coins: 100, kites: ['classica'], lines: ['comum'], selectedKite: 'classica', selectedLine: 'comum',
      friends: [], requests: [], color: COLORS[Math.floor(Math.random() * COLORS.length)],
      bio: 'Novo piloto de pipa', flights: 0, bestTime: 0, banned: false, suspendedUntil: 0
    };
    db.users[norm(name)] = u;
    saveDb();
    login(socket, u, reply);
  });

  on('auth:login', (d, reply) => {
    const u = userOf(clean(d.name, 16));
    if (!u || hashPass(String(d.password || ''), u.salt) !== u.pass) {
      return reply({ error: 'Nome ou senha incorretos' });
    }
    login(socket, u, reply);
  });

  on('auth:resume', (d, reply) => {
    const name = sessions.get(d.token);
    const u = name && userOf(name);
    if (!u) return reply({ error: 'Sessão expirada' });
    login(socket, u, reply);
  });

  on('auth:logout', (d, reply) => {
    leaveRoom(socket);
    sessions.delete(d.token);
    socket.data.name = null;
    reply({ ok: true });
  });

  on('profile:update', (d, reply) => {
    const u = me(socket);
    u.bio = clean(d.bio, 120);
    if (/^#[0-9a-f]{6}$/i.test(String(d.color))) u.color = d.color;
    saveDb();
    socket.emit('profile', profileOf(u));
    reply({ ok: true });
  });

  on('profile:get', (d, reply) => {
    const u = userOf(d.name);
    if (!u) return reply({ error: 'Usuário não encontrado' });
    reply({ profile: { name: u.name, id: u.id, bio: u.bio, color: u.color, flights: u.flights, bestTime: u.bestTime } });
  });

  // ---------- LOJA E PROGRESSO ----------
  on('shop:buy', (d, reply) => {
    const u = me(socket);
    const type = d.type === 'lines' ? 'lines' : 'kites';
    const prices = type === 'lines' ? LINE_PRICES : KITE_PRICES;
    const item = String(d.item);
    if (!has(prices, item)) return reply({ error: 'Item inválido' });
    if (u[type].includes(item)) return reply({ error: 'Você já tem este item' });
    if (u.coins < prices[item]) return reply({ error: 'Moedas insuficientes' });
    u.coins -= prices[item];
    u[type].push(item);
    saveDb();
    socket.emit('profile', profileOf(u));
    reply({ ok: true });
  });

  on('shop:equip', (d, reply) => {
    const u = me(socket);
    const type = d.type === 'lines' ? 'lines' : 'kites';
    const item = String(d.item);
    if (!u[type].includes(item)) return reply({ error: 'Você não possui este item' });
    if (type === 'lines') u.selectedLine = item; else u.selectedKite = item;
    saveDb();
    socket.emit('profile', profileOf(u));
    reply({ ok: true });
  });

  on('round:end', (d, reply) => {
    const u = me(socket);
    const sec = Math.min(3600, Math.max(0, Number(d.seconds) || 0));
    const earned = Math.min(200, Math.floor(sec / 3));
    u.coins += earned;
    u.flights += 1;
    u.bestTime = Math.max(u.bestTime, Math.round(sec));
    saveDb();
    socket.emit('profile', profileOf(u));
    reply({ ok: true, earned });
  });

  // ---------- AMIGOS E CONVITES ----------
  on('friend:request', (d, reply) => {
    const u = me(socket);
    const t = userOf(clean(d.to, 16));
    if (!t) return reply({ error: 'Usuário não encontrado' });
    if (t.name === u.name) return reply({ error: 'Você não pode adicionar a si mesmo' });
    if (u.friends.includes(t.name)) return reply({ error: 'Vocês já são amigos' });
    if (!t.requests.includes(u.name)) t.requests.push(u.name);
    saveDb();
    pushFriends(t.name);
    notify(t.name, 'toast', u.name + ' quer ser seu amigo');
    reply({ ok: true });
  });

  on('friend:accept', (d, reply) => {
    const u = me(socket);
    const from = userOf(d.from);
    u.requests = u.requests.filter(n => n !== (from ? from.name : d.from));
    if (from) {
      if (!u.friends.includes(from.name)) u.friends.push(from.name);
      if (!from.friends.includes(u.name)) from.friends.push(u.name);
      pushFriends(from.name);
    }
    saveDb();
    pushFriends(u.name);
    reply({ ok: true });
  });

  on('friend:decline', (d, reply) => {
    const u = me(socket);
    u.requests = u.requests.filter(n => n !== d.from);
    saveDb();
    pushFriends(u.name);
    reply({ ok: true });
  });

  on('friend:remove', (d, reply) => {
    const u = me(socket);
    const t = userOf(d.name);
    u.friends = u.friends.filter(n => n !== (t ? t.name : d.name));
    if (t) t.friends = t.friends.filter(n => n !== u.name);
    saveDb();
    pushFriends(u.name);
    if (t) pushFriends(t.name);
    reply({ ok: true });
  });

  on('invite', (d, reply) => {
    const u = me(socket);
    const r = rooms.get(socket.data.room);
    if (!r) return reply({ error: 'Entre em uma sala primeiro' });
    const t = userOf(clean(d.to, 16));
    if (!t || !u.friends.includes(t.name)) return reply({ error: 'Só é possível chamar amigos' });
    if (socketsOf(t.name).length === 0) return reply({ error: 'Seu amigo está offline' });
    if (r.order.length >= r.max) return reply({ error: 'Sala cheia' });
    notify(t.name, 'invite', { from: u.name, code: r.code, roomName: r.name });
    reply({ ok: true });
  });

  // ---------- SALAS ----------
  on('room:create', (d, reply) => {
    const u = me(socket);
    leaveRoom(socket);
    const code = makeCode();
    const r = {
      code, name: clean(d.name, 30) || 'Sala de ' + u.name, host: u.name,
      max: Math.min(10, Math.max(2, Number(d.max) || 6)), isPrivate: !!d.isPrivate,
      state: 'lobby', order: [], ready: {}, seed: 0
    };
    rooms.set(code, r);
    joinRoom(socket, r);
    reply({ ok: true, code });
  });

  on('room:join', (d, reply) => {
    const u = me(socket);
    const code = String(d.code || '').trim().toUpperCase();
    const r = rooms.get(code);
    if (!r) return reply({ error: 'Sala não encontrada' });
    if (socket.data.room === code) return reply({ ok: true });
    if (r.state !== 'lobby') return reply({ error: 'Partida em andamento' });
    if (r.order.length >= r.max) return reply({ error: 'Sala cheia' });
    if (r.order.includes(u.name)) return reply({ error: 'Você já está nesta sala' });
    leaveRoom(socket);
    joinRoom(socket, r);
    reply({ ok: true });
  });

  on('room:list', (d, reply) => {
    reply({ rooms: [...rooms.values()].filter(r => !r.isPrivate && r.state === 'lobby').map(roomPublic) });
  });

  on('room:leave', (d, reply) => {
    leaveRoom(socket);
    reply({ ok: true });
  });

  on('room:ready', d => {
    const r = rooms.get(socket.data.room);
    if (!r) return;
    r.ready[socket.data.name] = !!d.ready;
    pushRoom(r);
  });

  on('game:start', (d, reply) => {
    const r = rooms.get(socket.data.room);
    if (!r) return reply({ error: 'Você não está em uma sala' });
    if (r.host !== socket.data.name) return reply({ error: 'Só o host pode iniciar' });
    if (r.order.length < 2) return reply({ error: 'Precisa de pelo menos 2 jogadores' });
    r.state = 'playing';
    r.seed = Math.floor(Math.random() * 2147483646) + 1;
    const n = r.order.length;
    const players = r.order.map((name, i) => {
      const u = userOf(name);
      const a = (i / n) * Math.PI * 2;
      return {
        name, color: u.color, kite: u.selectedKite, line: u.selectedLine,
        station: [Math.cos(a) * 10, Math.sin(a) * 10]
      };
    });
    io.to('room:' + r.code).emit('gameStart', { seed: r.seed, startAt: Date.now() + 4000, players });
    pushRoom(r);
    pushRoomList();
    reply({ ok: true });
  });

  on('game:end', (d, reply) => {
    const r = rooms.get(socket.data.room);
    if (!r) return reply({ error: 'Você não está em uma sala' });
    if (r.host !== socket.data.name) return reply({ error: 'Só o host pode encerrar' });
    r.state = 'lobby';
    r.order.forEach(n => { r.ready[n] = false; });
    io.to('room:' + r.code).emit('gameEnd');
    pushRoom(r);
    pushRoomList();
    reply({ ok: true });
  });

  on('game:state', d => {
    const r = rooms.get(socket.data.room);
    if (!r || r.state !== 'playing') return;
    socket.to('room:' + r.code).emit('kiteState', {
      name: socket.data.name,
      p: vec(d.p), h: vec(d.h),
      len: Number(d.len) || 0,
      b: !!d.b,
      k: String(d.k || 'classica'),
      l: String(d.l || 'comum'),
      st: Number(d.st) || 0
    });
  });

  // ---------- CHAT E VOZ ----------
  on('chat:room', d => {
    const r = rooms.get(socket.data.room);
    const text = clean(d.text, 200);
    if (!r || !text) return;
    io.to('room:' + r.code).emit('roomChat', { name: socket.data.name, text, t: Date.now() });
  });

  on('chat:lobby', d => {
    const text = clean(d.text, 200);
    if (!text) return;
    io.emit('lobbyChat', { name: socket.data.name, text, t: Date.now() });
  });

  on('rtc', d => {
    const code = socket.data.room;
    if (!code) return;
    const target = [...io.sockets.sockets.values()].find(s => s.data.room === code && norm(s.data.name) === norm(d.to));
    if (target) target.emit('rtc', { from: socket.data.name, data: d.data });
  });

  // ---------- ADMIN ----------
  on('admin:login', (d, reply) => {
    if (String(d.password) !== ADMIN_PASSWORD) return reply({ error: 'Senha incorreta' });
    socket.data.admin = true;
    reply({ ok: true });
  });

  on('admin:data', (d, reply) => {
    const users = Object.values(db.users).map(u => ({
      name: u.name, id: u.id, coins: u.coins, flights: u.flights, banned: !!u.banned,
      suspendedUntil: u.suspendedUntil || 0, online: socketsOf(u.name).length > 0, created: u.created
    }));
    const rs = [...rooms.values()].map(r => ({
      code: r.code, name: r.name, host: r.host, state: r.state,
      players: r.order.length, max: r.max, isPrivate: r.isPrivate
    }));
    reply({ users, rooms: rs, online: io.engine.clientsCount });
  }, true);

  on('admin:ban', (d, reply) => {
    const u = userOf(d.name);
    if (!u) return reply({ error: 'Usuário não existe' });
    u.banned = !!d.on;
    if (u.banned) kickUser(u.name, 'Você foi banido deste servidor.');
    saveDb();
    reply({ ok: true });
  }, true);

  on('admin:suspend', (d, reply) => {
    const u = userOf(d.name);
    if (!u) return reply({ error: 'Usuário não existe' });
    const m = Number(d.minutes) || 0;
    u.suspendedUntil = m > 0 ? Date.now() + m * 60000 : 0;
    if (m > 0) kickUser(u.name, 'Você foi suspenso por ' + m + ' minuto(s).');
    saveDb();
    reply({ ok: true });
  }, true);

  on('admin:kick', (d, reply) => {
    const u = userOf(d.name);
    if (!u) return reply({ error: 'Usuário não existe' });
    kickUser(u.name, 'Você foi expulso pelo admin.');
    reply({ ok: true });
  }, true);

  on('admin:unlockAll', (d, reply) => {
    const u = userOf(d.name);
    if (!u) return reply({ error: 'Usuário não existe' });
    u.kites = Object.keys(KITE_PRICES);
    u.lines = Object.keys(LINE_PRICES);
    saveDb();
    notify(u.name, 'profile', profileOf(u));
    notify(u.name, 'toast', 'Um admin desbloqueou tudo para você!');
    reply({ ok: true });
  }, true);

  on('admin:setCoins', (d, reply) => {
    const u = userOf(d.name);
    if (!u) return reply({ error: 'Usuário não existe' });
    u.coins = Math.max(0, Number(d.coins) || 0);
    saveDb();
    notify(u.name, 'profile', profileOf(u));
    reply({ ok: true });
  }, true);

  on('admin:deleteUser', (d, reply) => {
    const u = userOf(d.name);
    if (!u) return reply({ error: 'Usuário não existe' });
    kickUser(u.name, 'Sua conta foi excluída.');
    delete db.users[norm(u.name)];
    saveDb();
    pushRoomList();
    reply({ ok: true });
  }, true);

  on('admin:closeRoom', (d, reply) => {
    const code = String(d.code || '').toUpperCase();
    if (!rooms.has(code)) return reply({ error: 'Sala não existe' });
    io.to('room:' + code).emit('roomClosed', 'Sala fechada pelo admin.');
    for (const s of io.sockets.sockets.values()) {
      if (s.data.room === code) { s.leave('room:' + code); s.data.room = null; }
    }
    rooms.delete(code);
    pushRoomList();
    reply({ ok: true });
  }, true);

  on('admin:broadcast', (d, reply) => {
    io.emit('announce', clean(d.text, 300));
    reply({ ok: true });
  }, true);

  // ---------- DESCONEXÃO ----------
  socket.on('disconnect', () => {
    const name = socket.data.name;
    leaveRoom(socket);
    if (name) {
      const u = userOf(name);
      if (u) u.friends.forEach(pushFriends);
    }
  });
});

server.listen(PORT, () => console.log('Pipa 3D rodando na porta ' + PORT));
