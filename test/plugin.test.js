const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const net = require('node:net');
const os = require('node:os');
const {join} = require('node:path');
const {once} = require('node:events');
const {setTimeout: wait} = require('node:timers/promises');
const {randomUUID} = require('node:crypto');

test('packaged plugin: tracking, privacy, focus sessions, unload', async () => {
  const hooks = {};
  let ready, unload, update, snapshot, privateMode = true;
  const api = {
    onReady(fn) { ready = fn; },
    onUnload(fn) { unload = fn; },
    registerHook(name, fn) { hooks[name] = fn; },
    async getAllProjects() { assert(!privateMode); return [{id:'p',title:'Work'}]; },
    async getAllTags() { assert(!privateMode); return [{id:'t',title:'Docs'}]; },
    async getConfig() { return {privateMode}; },
    async executeNodeScript({args}) {
      snapshot = args[1];
      return {success:true, result:true};
    }
  };
  vm.runInNewContext(fs.readFileSync('dist/plugin.js','utf8'), {
    PluginAPI:api, crypto:{randomUUID}, TextEncoder, console,
    setTimeout(fn) { update = fn; }, clearTimeout() {}, setInterval() {}, clearInterval() {}
  });
  assert.deepEqual(Object.keys(hooks).sort(), require('../manifest.json').hooks.sort());
  ready();
  await update();
  assert.equal(snapshot.activity.details, 'Idle');
  const task = {id:'a',title:'Secret',tagIds:['t'],projectId:'p'};
  hooks.currentTaskChange({current:task});
  await update();
  assert.equal(snapshot.client, '1582684692958810115');
  assert.equal(snapshot.activity.details, 'Working');
  assert(!snapshot.activity.state);
  const started = snapshot.activity.timestamps.start;
  assert(started > 0);
  privateMode = false;
  await update();
  assert.equal(snapshot.activity.details, 'Secret');
  assert.equal(snapshot.activity.state, 'Work · #Docs');
  assert.equal(snapshot.activity.timestamps.start, started);
  const focus = async name => {
    hooks.action({action:{type:'[FocusMode] ' + name, duration:60000}});
    await update();
  };
  await focus('Start Session');
  assert(snapshot.activity.timestamps.end > Date.now()/1000 + 58);
  await focus('Pause Session');
  assert.equal(snapshot.activity.details, 'Idle');
  await focus('Resume Session');
  assert(snapshot.activity.timestamps.end);
  await focus('Start Break');
  assert.equal(snapshot.activity.details, 'On a break');
  await focus('Complete Break');
  hooks.taskComplete({taskId:'a'});
  await update();
  assert.equal(snapshot.activity.details, 'Idle');
  unload();
});

test('worker handles fragmented IPC, ping, updates and shutdown', {timeout:8000}, async t => {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'sp-discord-'));
  const file = join(dir, 'sp-discord-test');
  const server = net.createServer();
  t.after(() => { server.close(); fs.rmSync(dir, {recursive:true,force:true}); });
  server.listen(join(dir, 'discord-ipc-0'));
  await once(server, 'listening');
  const connected = once(server, 'connection');
  const write = activity => fs.writeFileSync(file, JSON.stringify({client:'123',activity}));
  write({details:'Working'});
  const worker = vm.runInThisContext('(' + fs.readFileSync('src/worker.js','utf8') + ')');
  const fakeProcess = {pid:1, on(){}, exit(){}};
  const run = new Function('require','process','return (' + worker.toString() + ')')(require,fakeProcess);
  run(dir, 'test');
  const [socket] = await connected;
  t.after(() => socket.destroy());
  function frame(op, data) {
    const body = Buffer.from(JSON.stringify(data));
    const header = Buffer.alloc(8);
    header.writeUInt32LE(op);
    header.writeUInt32LE(body.length,4);
    return Buffer.concat([header,body]);
  }
  let buf = Buffer.alloc(0);
  async function read() {
    while (buf.length < 8 || buf.length < 8 + buf.readUInt32LE(4)) {
      buf = Buffer.concat([buf,(await once(socket,'data'))[0]]);
    }
    const size = buf.readUInt32LE(4);
    const message = [buf.readUInt32LE(), JSON.parse(buf.subarray(8,8+size))];
    buf = buf.subarray(8+size);
    return message;
  }
  assert.deepEqual(await read(), [0,{v:1,client_id:'123'}]);
  const ready = frame(1,{evt:'READY'});
  socket.write(ready.subarray(0,3));
  await wait(10);
  socket.write(Buffer.concat([ready.subarray(3),frame(3,{ping:1})]));
  const [,first] = await read();
  assert.equal(first.args.activity.details,'Working');
  assert.deepEqual(await read(),[4,{ping:1}]);
  socket.write(frame(1,{cmd:first.cmd,nonce:first.nonce}));
  write({details:'Idle'});
  const [,second] = await read();
  assert.equal(second.args.activity.details,'Idle');
  fs.writeFileSync(file,'null');
  assert.equal((await read())[1].args.activity,null);
  assert(!fs.existsSync(file));
});
