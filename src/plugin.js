function startPlugin(api, worker, defaultId) {
  // The host runs fs-only scripts in its VM. Activity text never enters argv.
  const write = `
    const fs = require('fs');
    const dir = '/run/user/' + require('os').userInfo().uid;
    const file = dir + '/sp-discord-' + args[0];
    fs.writeFileSync(file + '.tmp', JSON.stringify(args[1]), {mode: 0o600});
    fs.renameSync(file + '.tmp', file);
    try { return Date.now() - fs.statSync(file + '.alive').mtimeMs < 15000; }
    catch { return false; }
  `;
  // Only a random session identifier and the bundled source reach the launcher.
  const launch = `
    const dir = '/run/user/' + process.getuid();
    const source = '(' + args[1] + ')(' + JSON.stringify(dir) + ',' + JSON.stringify(args[0]) + ')';
    const child = require('node:child_process').spawn(process.execPath, ['-e', source], {
      env: {ELECTRON_RUN_AS_NODE: '1'}, stdio: 'ignore'
    });
    await new Promise((ok, fail) => { child.once('spawn', ok); child.once('error', fail); });
    child.unref();
    return true;
  `;
  const session = crypto.randomUUID();
  let active, start, focus, timer, heartbeat, busy, dirty, enabled = false;
  let launched = 0, lastTaskTick, recovering = true;

  function field(text) {
    let value = '';
    const encoder = new TextEncoder();
    for (const ch of text.replace(/\s+/gu, ' ').trim()) {
      if (encoder.encode(value + ch).length > 128) break;
      value += ch;
    }
    return [...value].length < 2 ? value + ' ·' : value;
  }

  async function activity(hidden) {
    const task = active;
    const now = Date.now();
    const end = focus?.until > now ? Math.ceil(focus.until / 1000) : null;
    if (focus?.rest && !focus.paused && (!focus.until || end)) {
      return {details: 'On a break', ...(end && {timestamps: {end}})};
    }
    if (!task || focus?.paused) return {details: 'Idle'};
    const result = {details: 'Working', timestamps: end ? {end} : {start}};
    if (!hidden) {
      const [projects, tags] = await Promise.all([api.getAllProjects(), api.getAllTags()]);
      result.details = field(task.title || 'Working');
      const project = projects.find(p => p.id === task.projectId);
      const parts = [project?.title, ...tags.filter(t => task.tagIds?.includes(t.id)).map(t => '#' + t.title)];
      const line = parts.filter(Boolean).join(' · ');
      if (line) result.state = field(line);
    }
    return result;
  }

  async function run(script, args) {
    const reply = await api.executeNodeScript({script, args, timeout: 5000});
    if (!reply?.success) throw new Error('Node execution failed');
    return reply.result;
  }

  async function sync() {
    if (!enabled) return;
    if (busy) { dirty = true; return; }
    busy = true;
    try {
      const cfg = await api.getConfig() || {};
      const client = /^[0-9]{17,20}$/.test(cfg.clientId) ? cfg.clientId : defaultId;
      const state = {client, activity: await activity(cfg.privateMode !== false)};
      if (!enabled || dirty) return;
      const alive = await run(write, [session, state]);
      if (enabled && !alive && Date.now() - launched > 8000) {
        launched = Date.now();
        await run(launch, [session, worker.toString()]);
      }
    } catch {
      console.warn('Discord Rich Presence: check Node execution permission and plugin settings.');
    } finally {
      busy = false;
      if (dirty) { dirty = false; schedule(); }
    }
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(sync, 150);
  }

  function select(task) {
    if (active?.id !== task?.id) start = Math.floor(Date.now() / 1000);
    active = task && !task.isDone ? task : null;
    schedule();
  }

  api.registerHook('currentTaskChange', ({current}) => {
    recovering = false;
    select(current);
  });
  api.registerHook('taskUpdate', ({taskId, task, changes}) => {
    if (active?.id === taskId && ['title','projectId','tagIds','isDone'].some(k => k in (changes || {}))) select(task);
  });
  for (const hook of ['taskComplete', 'taskDelete']) {
    api.registerHook(hook, ({taskId}) => { if (active?.id === taskId) select(null); });
  }
  api.registerHook('action', ({action: a}) => {
    const now = Date.now();
    // Recover an already running task from two consecutive tracking ticks.
    if (recovering && a.type === '[TimeTracking] Add time spent' && a.task &&
        !a.isBackfill && !a.isFromTrackingReminder && a.duration > 0 && a.duration <= 5000) {
      if (lastTaskTick?.id === a.task.id && now - lastTaskTick.at < 6000) {
        recovering = false;
        select(a.task);
      }
      lastTaskTick = {id: a.task.id, at: now};
    }
    if (!a.type.startsWith('[FocusMode] ')) return;
    switch (a.type.slice(12)) {
      case 'Start Session':
      case 'Start Break':
        focus = {rest: a.type.endsWith('Break'), until: a.duration > 0 ? now + a.duration : 0};
        break;
      case 'Pause Session':
        if (focus) { focus.paused = true; focus.left = Math.max(0, focus.until - now); }
        break;
      case 'Resume Session':
        if (focus) { focus.paused = false; focus.until = focus.left ? now + focus.left : 0; }
        break;
      case 'Adjust Remaining Time':
        if (focus?.paused) focus.left += a.amountMs;
        else if (focus?.until) focus.until += a.amountMs;
        break;
      case 'Restore Session': {
        const t = a.timer;
        if (!t?.purpose) return;
        const left = Math.max(0, t.duration - t.elapsed);
        focus = {rest: t.purpose === 'break', paused: !t.isRunning, left, until: left ? now + left : 0};
        break;
      }
      case 'Complete Session': case 'Cancel Session': case 'End Flowtime Session':
      case 'Skip Break': case 'Complete Break': case 'Next Cycle':
        focus = null;
        break;
      default: return;
    }
    schedule();
  });
  api.onReady(() => {
    enabled = true;
    heartbeat = setInterval(sync, 10000);
    schedule();
  });
  api.onUnload(() => {
    enabled = false;
    clearTimeout(timer);
    clearInterval(heartbeat);
    if (launched) run(write, [session, null]).catch(() => {});
  });
}
