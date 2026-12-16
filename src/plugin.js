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

  // Track elapsed milliseconds independently of task switches and paused time.
  let mode, cycle = 1, overtime = false, preparing = false, away = false;
  let finishUntil = 0, notice, lastPhase;
  // Super Productivity 20.3.2 restores this preference before plugins load.
  // Read only the mode, and never publish an arbitrary stored string.
  try {
    const saved = globalThis.localStorage?.getItem('FOCUS_MODE_MODE');
    if (['Pomodoro', 'Countdown', 'Flowtime'].includes(saved)) mode = saved;
    else if (saved === null) mode = 'Countdown';
  } catch { /* The action stream still works without browser storage. */ }

  function phase(now) {
    if (!focus) return '';
    if (focus.paused) return 'paused';
    if (focus.duration === null || now < focus.since + focus.duration) return 'running';
    return overtime && !focus.rest ? 'overtime' : 'done';
  }

  function focusEvent(a, now) {
    const event = a.type.slice('[FocusMode] '.length);
    switch (event) {
      case 'Timer Tick':
        if (!focus || lastPhase === phase(now)) return;
        break;
      case 'Set Mode':
        mode = a.mode;
        if (mode === 'Flowtime') {
          overtime = false;
          if (focus && !focus.rest) focus.duration = null;
        }
        break;
      case 'Show Overlay': case 'Select Duration': case 'Start Preparation':
        preparing = true;
        break;
      case 'Select Task':
        focus = null;
        preparing = true;
        overtime = false;
        break;
      case 'Hide Overlay': case 'Navigate To Main Screen':
        preparing = false;
        break;
      case 'Start Session': case 'Start Break': {
        const rest = event === 'Start Break';
        const duration = rest ? a.duration || 300000 : a.duration ?? 1500000;
        focus = {rest, long: !!a.isLongBreak, since: now, duration: duration || null};
        if (!rest && duration === 0) mode = 'Flowtime';
        if (!rest && duration > 0 && mode === 'Flowtime') mode = undefined;
        preparing = away = false;
        finishUntil = 0;
        notice = null;
        break;
      }
      case 'Pause Session':
        if (!focus || focus.paused) return;
        focus.elapsed = Math.max(0, now - focus.since);
        focus.paused = true;
        break;
      case 'Resume Session':
        if (!focus?.paused) return;
        focus.since = now - focus.elapsed;
        focus.paused = away = false;
        finishUntil = 0;
        break;
      case 'Set Focus Session Duration':
        if (!focus || mode === 'Flowtime') return;
        focus.duration = a.focusSessionDuration;
        break;
      case 'Adjust Remaining Time':
        if (!focus || focus.rest || focus.duration === null) return;
        focus.duration = Math.max(0, focus.duration + a.amountMs);
        break;
      case 'Set Overtime Enabled':
        overtime = !!a.enabled;
        if (overtime) mode = 'Pomodoro';
        break;
      case 'Next Cycle': mode = 'Pomodoro'; cycle++; break;
      case 'Reset Cycles': cycle = 1; break;
      case 'Restore Session': case 'Restore Session From Native': {
        const t = a.timer;
        const duration = t ? t.duration : a.durationMs;
        const elapsed = t ? t.elapsed : duration > 0 ? duration - a.remainingMs : a.remainingMs;
        focus = {
          rest: t ? t.purpose === 'break' : a.isBreak,
          long: !!t?.isLongBreak, duration: duration || null,
          since: t?.startedAt || now - elapsed, elapsed,
          paused: t ? !t.isRunning : a.isPaused
        };
        mode = a.mode ?? mode;
        cycle = a.currentCycle ?? cycle;
        preparing = false;
        notice = null;
        break;
      }
      case 'Complete Session': case 'End Flowtime Session': case 'Complete Break':
        notice = {text: event === 'Complete Break' ? 'Break complete' : 'Focus complete', until: now + 15000};
        focus = null;
        preparing = false;
        break;
      case 'Skip Break': case 'Cancel Session':
        overtime = false;
        focus = notice = null;
        preparing = false;
        break;
      default: return;
    }
    lastPhase = phase(now);
    schedule();
  }

  const idle = {details: 'Idle'};
  let clearAt;

  async function activity(hidden) {
    const task = active;
    const now = Date.now();
    if (finishUntil > now) return {details: 'Finishing the day'};
    if (away) return {details: 'Away'};
    const status = phase(now);
    const rest = focus?.rest;
    const label = rest ? (focus.long ? 'Long break' : 'On a break')
      : mode === 'Pomodoro' ? 'Pomodoro #' + cycle
      : mode === 'Countdown' ? 'Countdown' : mode === 'Flowtime' ? 'Flowtime' : 'Focus Mode';
    if (status === 'paused') return {details: rest ? 'Break paused' : 'Focus paused', state: label};
    if (status === 'done') return {details: rest ? 'Break complete' : 'Focus complete'};
    if (!focus && notice?.until > now) return {details: notice.text};
    if (!focus && preparing) return {details: 'Preparing to focus'};
    if (!focus && !task) return idle;
    const heading = status === 'overtime' ? label + ' · Overtime' : label;
    const timestamps = !focus ? {start}
      : focus.duration === null ? {start: Math.floor(focus.since / 1000)}
      : status === 'overtime' ? {start: Math.floor((focus.since + focus.duration) / 1000)}
      : {end: Math.ceil((focus.since + focus.duration) / 1000)};
    const result = {details: focus ? heading : 'Working', timestamps};
    if (!hidden && task && !rest) {
      const [projects, tags] = await Promise.all([api.getAllProjects(), api.getAllTags()]);
      result.details = field(task.title || result.details);
      const project = projects.find(p => p.id === task.projectId);
      const parts = [focus && heading, project?.title, ...tags.filter(t => task.tagIds?.includes(t.id)).map(t => '#' + t.title)];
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
      // A task can itself be named Idle. Only the idle sentinel starts the clock.
      if (state.activity === idle) {
        clearAt ??= Date.now() + 5 * 60 * 1000;
        state.clearAt = clearAt;
      } else {
        clearAt = undefined;
      }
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
    if (current) {
      away = false;
      finishUntil = 0;
      notice = null;
    }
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
    if (active && a.type === '[TimeTracking] Add time spent' && a.task?.id === active.id &&
        !a.isBackfill && !a.isFromTrackingReminder) {
      active = a.task;
    }
    if (recovering && a.type === '[TimeTracking] Add time spent' && a.task &&
        !a.isBackfill && !a.isFromTrackingReminder && a.duration > 0 && a.duration <= 5000) {
      if (lastTaskTick?.id === a.task.id && now - lastTaskTick.at < 6000) {
        recovering = false;
        select(a.task);
      }
      lastTaskTick = {id: a.task.id, at: now};
    }
    if (a.type.startsWith('[FocusMode] ')) return focusEvent(a, now);
    if (a.type === '[Idle] Open dialog' || a.type === '[Idle] Trigger Idle') away = true;
    else if (a.type === '[Idle] Reset' || a.type === '[Idle] Dialog result') away = false;
    else return;
    schedule();
  });
  api.registerHook('finishDay', async ({date}) => {
    // This fires before the confirmation dialog, including for historical days.
    const today = await api.getDayContext();
    if (date !== today.todayStr) return;
    finishUntil = Date.now() + 20000;
    schedule();
  });
  api.registerHook('dayChange', () => {
    finishUntil = 0;
    notice = null;
    schedule();
  });
  api.registerHook('anyTaskUpdate', ({taskId, task}) => {
    if (active && taskId === active.id && task?.id === taskId) select(task);
  });
  api.registerHook('projectListUpdate', () => { if (active) schedule(); });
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
