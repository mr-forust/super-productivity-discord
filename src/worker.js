// Runs under Super Productivity's Electron binary in Node mode.
function discordWorker(dir, session) {
  const net = require('node:net');
  const fs = require('node:fs');
  const { randomUUID } = require('node:crypto');
  const path = dir + '/sp-discord-' + session;
  let socket, client, desired, sent, ready, pending, deadline, retry = 0;
  let buffer = Buffer.alloc(0);

  function send(op, data) {
    const body = Buffer.from(JSON.stringify(data));
    const header = Buffer.alloc(8);
    header.writeUInt32LE(op);
    header.writeUInt32LE(body.length, 4);
    socket.write(Buffer.concat([header, body]));
  }

  function publish() {
    if (!ready || pending || sent === JSON.stringify(desired)) return;
    pending = randomUUID();
    deadline = Date.now() + 8000;
    sent = JSON.stringify(desired);
    send(1, {cmd: 'SET_ACTIVITY', args: {pid: process.pid, activity: desired}, nonce: pending});
  }

  function receive(chunk) {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 8) {
      const op = buffer.readUInt32LE();
      const size = buffer.readUInt32LE(4);
      if (size > 1048576 || op === 2) return socket.destroy();
      if (buffer.length < size + 8) return;
      const body = JSON.parse(buffer.subarray(8, size + 8).toString());
      buffer = buffer.subarray(8 + size);
      if (op === 3) send(4, body);
      if (op !== 1) continue;
      if (body.evt === 'ERROR') return socket.destroy();
      if (body.evt === 'READY') ready = true;
      if (pending && body.nonce === pending) {
        pending = null;
        fs.writeFileSync(path + '.alive', 'ack', {mode: 0o600});
      }
      publish();
    }
  }

  function connect() {
    buffer = Buffer.alloc(0);
    ready = false;
    pending = sent = null;
    deadline = Date.now() + 8000;
    socket = net.createConnection(dir + '/discord-ipc-0');
    socket.on('connect', () => send(0, {v: 1, client_id: client}));
    socket.on('data', chunk => {
      try { receive(chunk); } catch { socket.destroy(); }
    });
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      socket = null;
      ready = false;
      retry = Date.now() + 3000;
    });
  }

  function stop() {
    clearInterval(interval);
    if (ready && !socket.destroyed) {
      send(1, {cmd: 'SET_ACTIVITY', args: {pid: process.pid, activity: null}, nonce: randomUUID()});
      socket.end();
    }
    setTimeout(() => process.exit(0), 300).unref();
    for (const suffix of ['', '.alive']) {
      try { fs.unlinkSync(path + suffix); } catch {}
    }
  }

  function tick() {
    try {
      const now = Date.now();
      if (now - fs.statSync(path).mtimeMs > 32000) return stop();
      const state = JSON.parse(fs.readFileSync(path, 'utf8'));
      if (!state) return stop();
      if (state.client !== client && socket) socket.destroy();
      client = state.client;
      desired = state.clearAt != null && now >= state.clearAt ? null : state.activity;
      if (!socket && now >= retry) connect();
      if (socket && (!ready || pending) && now > deadline) socket.destroy();
      if (socket && !socket.destroyed) publish();
      if (++ticks % 5 === 0) {
        fs.writeFileSync(path + '.alive', ready && !pending ? 'ack' : 'waiting', {mode: 0o600});
      }
    } catch { stop(); }
  }

  let ticks = 4;
  const interval = setInterval(tick, 1000);
  process.on('SIGTERM', stop);
  tick();
}
