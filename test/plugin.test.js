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
  assert.equal(snapshot.activity.details, 'Focus paused');
  await focus('Resume Session');
  assert(snapshot.activity.timestamps.end);
  await focus('Start Break');
  assert.equal(snapshot.activity.details, 'On a break');
  await focus('Complete Break');
  assert.equal(snapshot.activity.details, 'Break complete');
  await focus('Cancel Session');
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
  const write = (activity, clearAt) => fs.writeFileSync(file, JSON.stringify({client:'123',activity,clearAt}));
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
  socket.write(frame(1,{cmd:second.cmd,nonce:second.nonce}));
  write({details:'Idle'},Date.now()-1);
  const [,cleared] = await read();
  assert.equal(cleared.args.activity,null);
  socket.write(frame(1,{cmd:cleared.cmd,nonce:cleared.nonce}));
  write({details:'Working'});
  const [,resumed] = await read();
  assert.equal(resumed.args.activity.details,'Working');
  socket.write(frame(1,{cmd:resumed.cmd,nonce:resumed.nonce}));
  fs.writeFileSync(file,'null');
  assert.equal((await read())[1].args.activity,null);
  assert(!fs.existsSync(file));
});

test('focus lifecycle, breaks, idle detection and logical day boundaries', async () => {
  const hooks = {};
  let now = 1800000000000, update, snapshot, clearAt;
  const api = {
    onReady(fn) { fn(); }, onUnload() {},
    registerHook(name, fn) { hooks[name] = fn; },
    async getDayContext() { return {todayStr:'2026-12-16'}; },
    async getConfig() { return {}; },
    async executeNodeScript({args}) {
      snapshot = args[1].activity;
      clearAt = args[1].clearAt;
      return {success:true, result:true};
    }
  };
  vm.runInNewContext(fs.readFileSync('dist/plugin.js','utf8'), {
    PluginAPI:api, crypto:{randomUUID}, TextEncoder, console, Date:{now:()=>now},
    localStorage:{getItem(key) { assert.equal(key,'FOCUS_MODE_MODE'); return 'Pomodoro'; }},
    setTimeout(fn) { update = fn; }, clearTimeout() {}, setInterval() {}, clearInterval() {}
  });
  const event = async (name, data = {}) => {
    hooks.action({action:{type:name.startsWith('[') ? name : '[FocusMode] ' + name, ...data}});
    await update();
  };
  await update();
  const deadline = now + 300000;
  assert.equal(clearAt,deadline);
  now += 299999;
  await update();
  assert.equal(clearAt,deadline);
  now += 10001;
  await update();
  assert.equal(clearAt,deadline);
  hooks.currentTaskChange({current:{id:'a',title:'Idle'}});
  await update();
  assert.equal(clearAt,undefined);
  hooks.currentTaskChange({current:null});
  await update();
  assert.equal(clearAt,now+300000);
  await event('Start Preparation');
  assert.equal(snapshot.details,'Preparing to focus');
  await event('Start Session',{duration:60000});
  assert.equal(snapshot.details,'Pomodoro #1');
  assert.equal(snapshot.timestamps.end,now/1000+60);
  now += 10000;
  await event('Pause Session');
  assert(!snapshot.timestamps);
  now += 45000;
  await event('Adjust Remaining Time',{amountMs:5000});
  await event('Resume Session');
  assert.equal(snapshot.timestamps.end,now/1000+55);
  await event('Set Overtime Enabled',{enabled:true});
  now += 57000;
  await event('Timer Tick');
  assert.match(snapshot.details,/Overtime/);
  assert.equal(snapshot.timestamps.start,now/1000-2);
  await event('Complete Session');
  await event('Next Cycle');
  await event('Start Break',{isLongBreak:true,duration:900000});
  assert.equal(snapshot.details,'Long break');
  assert.equal(clearAt,undefined);
  await event('Pause Session');
  assert.equal(snapshot.details,'Break paused');
  await event('Skip Break');
  await event('Start Session');
  assert.equal(snapshot.details,'Pomodoro #2');
  await event('Cancel Session');
  await event('Set Mode',{mode:'Flowtime'});
  await event('Start Session',{duration:0});
  now += 30000;
  await event('Pause Session');
  now += 20000;
  await event('Resume Session');
  assert.equal(snapshot.details,'Flowtime');
  assert.equal(snapshot.timestamps.start,now/1000-30);
  await event('End Flowtime Session');
  await event('Restore Session',{mode:'Countdown',timer:{
    purpose:'work',duration:120000,elapsed:10000,isRunning:true,startedAt:now-10000
  }});
  assert.equal(snapshot.details,'Countdown');
  assert.equal(snapshot.timestamps.end,now/1000+110);
  await event('Cancel Session');
  await event('[Idle] Open dialog');
  assert.equal(snapshot.details,'Away');
  await event('[Idle] Dialog result');
  await hooks.finishDay({date:'2026-12-15'});
  await update();
  assert.equal(snapshot.details,'Idle');
  await hooks.finishDay({date:'2026-12-16'});
  await update();
  assert.equal(snapshot.details,'Finishing the day');
  now += 21000;
  await update();
  assert.equal(snapshot.details,'Idle');
  await hooks.finishDay({date:'2026-12-16'});
  hooks.dayChange({todayStr:'2026-12-17'});
  await update();
  assert.equal(snapshot.details,'Idle');
});
