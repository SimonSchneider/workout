import { h } from './dom.js';
import { createStore } from './store.js';
import { idbAdapter } from './idb.js';
import { createSync } from './sync.js';
import { createAccounts } from './accounts.js';
import * as L from './logic.js';
import { createDashboard } from './dashboard.js';
import { createRoutines } from './routines.js';

const WEIGHT_STEP = 2.5;
const REST_STEP = 15; // seconds
const REST_DEFAULT = 120;
const REST_HIDE_AFTER = 15 * 60 * 1000;
const STALE_AFTER = 4 * 60 * 60 * 1000; // an unfinished workout this old is closed
const REST_KEY = 'workout.restTarget';
const ACCOUNT_KEY = 'workout.account'; // 'in' or 'out': what the server said last
const SWITCHED_KEY = 'workout.switched'; // set while reloading for another account
const SCREEN_KEY = 'workout.screen'; // the home screen as last seen, for index.html to start with
const SCREEN_CARDS = 10; // more than fit on a phone
const SYNC_DELAY = 2000; // wait this long after a change before syncing

const root = document.getElementById('app');
const wide = matchMedia('(min-width: 1000px)'); // same width as in dashboard.css
const accounts = createAccounts(localStorage);
const store = createStore(idbAdapter(accounts.db));
const tabs = 'BroadcastChannel' in window ? new BroadcastChannel('workout') : null;

// View state that isn't worth persisting.
const ui = {
  exerciseId: null, // exercise being logged
  draft: null, // the set about to be logged
  parked: new Map(), // drafts of exercises switched away from, by draft key
  picked: [], // { sessionId, id }: exercises chosen in the picker, in that order
  pickerPushed: false, // picker was opened from the workout screen (so "back" returns there)
  swap: null, // exercise of the plan that the one picked next replaces
  tick: null, // per-second updater of the current view
  keepAwake: false, // a workout is on screen
};

// ---- data helpers -----------------------------------------------------

const sessions = () => store.all('session');
const sets = () => store.all('set');
const exercises = () => store.all('exercise');
// Sets can outlive their exercise record (renamed on another device while this
// one was offline). The id still tells what it was.
const nameOf = (id) =>
  store.get(id)?.name ?? (id.replace(/^ex-/, '').replaceAll('-', ' ').replace(/^./, (c) => c.toUpperCase()) || 'Unknown');
const activeSession = () =>
  sessions()
    .filter((s) => !s.endedAt)
    .sort((a, b) => b.startedAt - a.startedAt)[0] ?? null;
const suggestions = (sessionId) =>
  L.suggestExercises({
    sessions: sessions(),
    sets: sets(),
    exercises: exercises(),
    routines: store.all('routine'),
    sessionId,
  });
const dueRoutine = () => L.dueRoutine(store.all('routine'), sessions(), sets());
const startLabel = () => (dueRoutine() ? `Start ${dueRoutine().name}` : 'Start workout');
const routineName = (session) => store.get(session.routineId)?.name;

const restTarget = () => Number(localStorage.getItem(REST_KEY)) || REST_DEFAULT;
const setCount = (n) => `${n} ${n === 1 ? 'set' : 'sets'}`;

// ---- actions ----------------------------------------------------------

/** Start the routine that is due, another one, or with null none at all. */
function startWorkout(routine = dueRoutine()) {
  navigator.storage?.persist?.().catch(() => {});
  primeAudio();
  const session = store.put('session', {
    startedAt: Date.now(),
    endedAt: null,
    ...(routine && { routineId: routine.id, plan: routine.exercises }),
  });
  ui.exerciseId = suggestions(session.id).suggested[0] ?? null;
  ui.draft = null;
  go('#/workout');
}

function finishWorkout(session) {
  ui.exerciseId = null;
  ui.draft = null;
  if (!L.sessionSets(sets(), session.id).length) {
    store.remove(session.id);
    go('#/', true);
  } else {
    store.put('session', { id: session.id, endedAt: Date.now() });
    go(`#/session/${session.id}`, true);
  }
}

/** Only the latest workout can be picked up again, and only for a few hours. */
function canContinue(session) {
  return (
    !!session.endedAt &&
    !activeSession() &&
    Date.now() - session.endedAt < STALE_AFTER &&
    sessions().every((s) => s.startedAt <= session.startedAt)
  );
}

function continueWorkout(session) {
  store.put('session', { id: session.id, endedAt: null });
  go('#/workout', true);
}

function deleteSession(session) {
  const ids = L.sessionSets(sets(), session.id).map((s) => s.id);
  store.remove([...ids, session.id]);
}

/** Throw away the workout in progress. Only asks if that loses logged sets. */
function discardWorkout(session) {
  const count = L.sessionSets(sets(), session.id).length;
  const run = () => {
    const before = [store.get(session.id), ...L.sessionSets(sets(), session.id)];
    ui.exerciseId = null;
    ui.draft = null;
    deleteSession(session);
    toast('Workout discarded', { label: 'Undo', action: () => store.putAll(before) });
  };
  if (!count) return run();
  confirmSheet(`Discard this workout and its ${setCount(count)}?`, 'Discard workout', run);
}

/** Close workouts that were never finished, and extra ones if several are open. */
function closeStaleSessions() {
  const open = sessions()
    .filter((s) => !s.endedAt)
    .sort((a, b) => b.startedAt - a.startedAt);
  open.forEach((session, i) => {
    const last = L.lastActivity(session, sets());
    if (i === 0 && Date.now() - last < STALE_AFTER) return;
    if (L.sessionSets(sets(), session.id).length) {
      store.put('session', { id: session.id, endedAt: last });
    } else {
      store.remove(session.id);
    }
  });
}

/** Show another exercise. What was dialled in for the current one is kept for when it is back. */
function switchExercise(id) {
  if (ui.draft) ui.parked.set(ui.draft.key, ui.draft);
  ui.exerciseId = id;
  ui.draft = null;
}

function chooseExercise(name) {
  const id = L.exerciseId(name);
  if (!store.get(id)) store.put('exercise', { id, name: L.cleanName(name) });
  const session = activeSession();
  if (ui.swap && session?.plan) {
    store.put('session', { id: session.id, plan: L.swapInPlan(session.plan, ui.swap, id) });
    ui.picked = ui.picked.filter((p) => p.id !== ui.swap);
  }
  ui.swap = null;
  if (!ui.picked.some((p) => p.id === id && p.sessionId === session?.id)) {
    ui.picked.push({ sessionId: session?.id, id });
  }
  switchExercise(id);
  if (ui.pickerPushed) back();
  else go('#/workout', true);
}

function logSet(session) {
  const { weight, reps, warmup } = ui.draft;
  primeAudio();
  navigator.vibrate?.(30);
  store.put('set', {
    sessionId: session.id,
    exerciseId: ui.exerciseId,
    weight,
    reps,
    warmup,
    at: Date.now(),
  });
}

function exportData() {
  const blob = new Blob([JSON.stringify({ app: 'workout', version: 1, records: store.dump() })], {
    type: 'application/json',
  });
  const a = h('a', {
    href: URL.createObjectURL(blob),
    download: `workout-${new Date().toISOString().slice(0, 10)}.json`,
  });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function importData() {
  const input = h('input', { type: 'file', accept: 'application/json,.json' });
  input.addEventListener('change', async () => {
    try {
      const data = JSON.parse(await input.files[0].text());
      if (data?.app !== 'workout' || !Array.isArray(data.records)) throw new Error('not a backup');
      const n = store.merge(data.records, { dirty: true });
      toast(n ? `Imported ${n} records` : 'Nothing new in that file');
    } catch {
      toast('That file is not a workout backup');
    }
  });
  input.click();
}

// ---- sync ---------------------------------------------------------------

// The app is complete without a server. When the Go backend serves it,
// api/sync answers, and the home screen offers sign-in and shows sync state.
// On plain static hosting none of this shows up.

const syncer = createSync({
  store,
  fetch: (...args) => fetch(...args),
  state: accounts,
});

const sync = {
  account: localStorage.getItem(ACCOUNT_KEY), // 'in', 'out', or null when no server is known
  failed: false, // the last attempt did not get through
  absent: false, // this host has no sync server
  timer: null,
};

function setAccount(value) {
  sync.account = value;
  localStorage.setItem(ACCOUNT_KEY, value);
}

async function syncNow() {
  clearTimeout(sync.timer);
  if (sync.absent) return;
  const result = await syncer.sync();
  if (result === 'switched') {
    // Start clean: nothing on screen, such as an Undo, may carry over.
    setAccount('in');
    sessionStorage.setItem(SWITCHED_KEY, '1');
    return location.reload();
  }
  sync.failed = false;
  if (result === 'ok') setAccount('in');
  else if (result === 'signed-out') setAccount('out');
  else if (result === 'unavailable' && !sync.account) sync.absent = true;
  else sync.failed = true;
  paintSync();
}

function syncSoon() {
  if (sync.account !== 'in' || !store.pending().length) return;
  clearTimeout(sync.timer);
  sync.timer = setTimeout(syncNow, SYNC_DELAY);
}

async function signOut() {
  try {
    await fetch('auth/logout', { method: 'POST' });
  } catch {
    return toast('Signing out needs a connection');
  }
  setAccount('out');
  paintSync();
}

function syncLine() {
  if (!sync.account) return [];
  if (sync.account === 'out') {
    return [h('button', { class: 'link', onclick: () => location.assign('auth/login') }, 'Sign in to sync')];
  }
  const waiting = store.pending().length;
  const text = waiting
    ? `${waiting} ${waiting === 1 ? 'change' : 'changes'} waiting to sync`
    : sync.failed
      ? 'Can’t reach the sync server'
      : 'Synced';
  return [
    h('span', {}, text),
    h('button', { class: 'link', onclick: () => location.assign('auth/account') }, 'Account'),
    h('button', { class: 'link', onclick: signOut }, 'Sign out'),
  ];
}

function paintSync() {
  root.querySelector('.sync')?.replaceChildren(...syncLine());
}

// ---- rest timer, sound, wake lock ------------------------------------

let audio = null;
let restAlert = null;
let wakeLock = null;
let wakeBusy = false;

// Browsers only allow sound after a tap, so this is called from tap handlers.
function primeAudio() {
  try {
    audio ??= new (window.AudioContext || window.webkitAudioContext)();
    audio.resume();
  } catch {
    /* no sound available */
  }
}

function beep() {
  if (audio?.state !== 'running') return;
  const t = audio.currentTime;
  for (const [delay, freq] of [
    [0, 880],
    [0.2, 1175],
  ]) {
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, t + delay);
    gain.gain.exponentialRampToValueAtTime(0.3, t + delay + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + delay + 0.16);
    osc.connect(gain).connect(audio.destination);
    osc.start(t + delay);
    osc.stop(t + delay + 0.18);
  }
}

function scheduleRestAlert(session) {
  clearTimeout(restAlert);
  const last = session && L.sessionSets(sets(), session.id).at(-1);
  if (!last) return;
  const remaining = last.at + restTarget() * 1000 - Date.now();
  if (remaining <= 0) return;
  restAlert = setTimeout(() => {
    if (document.visibilityState !== 'visible') return;
    navigator.vibrate?.([200, 100, 200]);
    beep();
  }, remaining);
}

// Keep the screen on while a workout is on screen.
async function syncWakeLock(want) {
  if (!navigator.wakeLock || wakeBusy) return;
  wakeBusy = true;
  try {
    if (want && !wakeLock && document.visibilityState === 'visible') {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => (wakeLock = null));
    } else if (!want && wakeLock) {
      await wakeLock.release();
    }
  } catch {
    /* denied or unsupported: the screen just dims as usual */
  }
  wakeBusy = false;
}

// ---- small UI pieces --------------------------------------------------

/** A short message. With { label, action } it stays longer and gets a button. */
function toast(text, undo) {
  document.querySelector('.toast')?.remove();
  const el = h('div', { class: 'toast', role: 'status' }, text);
  if (undo) {
    const run = () => {
      el.remove();
      undo.action();
    };
    el.append(h('button', { class: 'toast-action', onclick: run }, undo.label));
  }
  document.body.append(el);
  setTimeout(() => el.remove(), undo ? 10000 : 2600);
}

function header({ back, title, action }) {
  return h(
    'header',
    { class: 'bar' },
    h('button', { class: 'icon-btn', 'aria-label': 'Back', onclick: () => back() }, '‹'),
    h('div', { class: 'bar-title' }, title),
    action ?? h('span', { class: 'bar-spacer' }),
  );
}

/** Big − / value / + control. The value can also be typed. */
function stepper({ label, value, step, decimals = 0, min = 0, max = 999, onChange }) {
  const fmt = (v) => String(Math.round(v * 100) / 100);
  const input = h('input', {
    class: 'stepper-value',
    inputmode: decimals ? 'decimal' : 'numeric',
    'aria-label': label,
    autocomplete: 'off',
    value: fmt(value),
  });
  const set = (v, rewrite = true) => {
    value = Math.min(max, Math.max(min, v));
    if (rewrite) input.value = fmt(value);
    onChange?.(value);
  };
  input.addEventListener('focus', () => input.select());
  input.addEventListener('input', () => {
    const v = L.parseNumber(input.value, { min, max, decimals });
    if (v !== null) set(v, false);
  });
  input.addEventListener('blur', () => (input.value = fmt(value)));
  input.addEventListener('keydown', (e) => e.key === 'Enter' && input.blur());

  const button = (dir, text) =>
    h(
      'button',
      {
        class: 'stepper-btn',
        'aria-label': `${dir > 0 ? 'Increase' : 'Decrease'} ${label}`,
        onclick: () => set(L.stepValue(value, step, dir)),
      },
      text,
    );

  return {
    el: h(
      'div',
      { class: 'stepper' },
      button(-1, '−'),
      h('label', { class: 'stepper-mid' }, input, h('span', { class: 'stepper-label' }, label)),
      button(1, '+'),
    ),
    get: () => value,
  };
}

function warmupToggle(on, onChange) {
  const btn = h(
    'button',
    {
      class: 'toggle',
      'aria-pressed': String(on),
      onclick: () => {
        on = !on;
        btn.setAttribute('aria-pressed', String(on));
        onChange(on);
      },
    },
    h('span', { class: 'toggle-dot' }),
    'Warm-up',
  );
  return { el: btn, set: (v) => btn.setAttribute('aria-pressed', String((on = v))) };
}

function setChip(set, prs, { onclick, index } = {}) {
  return h(
    onclick ? 'button' : 'span',
    {
      class: `chip${set.warmup ? ' warm' : ''}${prs?.has(set.id) ? ' pr' : ''}`,
      onclick,
      'aria-label': onclick && `Edit set ${index}: ${L.fmtSet(set)}${set.warmup ? ', warm-up' : ''}`,
    },
    L.fmtSet(set),
  );
}

function sheet(...children) {
  const dlg = h('dialog', { class: 'sheet' }, children);
  dlg.addEventListener('click', (e) => e.target === dlg && dlg.close());
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
  return dlg;
}

function editSetSheet(set) {
  let { weight, reps, warmup } = set;
  const dlg = sheet(
    h('h2', {}, nameOf(set.exerciseId)),
    stepper({
      label: 'kg',
      value: weight,
      step: WEIGHT_STEP,
      decimals: 2,
      onChange: (v) => (weight = v),
    }).el,
    stepper({ label: 'reps', value: reps, step: 1, min: 1, onChange: (v) => (reps = v) }).el,
    warmupToggle(warmup, (v) => (warmup = v)).el,
    h(
      'button',
      {
        class: 'btn primary',
        onclick: () => {
          dlg.close();
          store.put('set', { id: set.id, weight, reps, warmup });
        },
      },
      'Save',
    ),
    h(
      'button',
      {
        class: 'btn danger',
        onclick: () => {
          dlg.close();
          store.remove(set.id);
        },
      },
      'Delete set',
    ),
    h('button', { class: 'btn ghost', onclick: () => dlg.close() }, 'Cancel'),
  );
}

function confirmSheet(question, label, action) {
  const dlg = sheet(
    h('h2', {}, question),
    h(
      'button',
      {
        class: 'btn danger',
        onclick: () => {
          dlg.close();
          action();
        },
      },
      label,
    ),
    h('button', { class: 'btn ghost', onclick: () => dlg.close() }, 'Cancel'),
  );
}

// ---- views ------------------------------------------------------------

function homeView(active, limit = Infinity) {
  const allSets = sets();
  const past = sessions()
    .filter((s) => s.endedAt)
    .sort((a, b) => b.startedAt - a.startedAt);
  const next = suggestions(active?.id).suggested.map(nameOf);

  const start = active
    ? h(
        'button',
        { class: 'btn primary huge', onclick: () => go('#/workout') },
        'Resume workout',
        h('small', {}, `started ${L.fmtDuration(Date.now() - active.startedAt)} ago`),
      )
    : h(
        'button',
        { class: 'btn primary huge', onclick: () => startWorkout() },
        h('span', { class: 'cut' }, startLabel()),
        next.length ? h('small', {}, next.join(' · ')) : null,
      );

  const card = (session) =>
    h(
      'button',
      { class: 'card', onclick: () => go(`#/session/${session.id}`) },
      h(
        'div',
        { class: 'card-head' },
        h('strong', {}, [L.fmtDay(session.startedAt), routineName(session)].filter(Boolean).join(' · ')),
        h('span', {}, L.fmtDuration(session.endedAt - session.startedAt)),
      ),
      L.summarize(allSets, session.id).map((g) =>
        h(
          'div',
          { class: 'card-row' },
          h('span', {}, nameOf(g.exerciseId)),
          h('span', { class: 'num' }, h('small', {}, setCount(g.working || g.sets.length)), L.fmtSet(g.top)),
        ),
      ),
    );

  return h(
    'main',
    { class: 'view home' },
    h('h1', {}, 'Workout'),
    start,
    active
      ? h('button', { class: 'btn ghost discard', onclick: () => discardWorkout(active) }, 'Discard workout')
      : routines.starts(),
    past.length
      ? [h('h2', {}, 'History'), past.slice(0, limit).map(card)]
      : h('p', { class: 'empty' }, 'Your workouts will show up here.'),
    h(
      'footer',
      { class: 'foot' },
      h('div', { class: 'sync', role: 'status' }, syncLine()),
      h(
        'div',
        { class: 'foot-links' },
        h('button', { class: 'link', onclick: exportData }, 'Export backup'),
        h('button', { class: 'link', onclick: importData }, 'Import backup'),
      ),
    ),
  );
}

function workoutView(session) {
  const allSets = sets();
  const inSession = L.sessionSets(allSets, session.id);

  ui.exerciseId ??= inSession.at(-1)?.exerciseId ?? suggestions(session.id).suggested[0] ?? null;
  if (!ui.exerciseId) {
    ui.pickerPushed = false;
    ui.swap = null;
    go('#/pick', true);
    return null;
  }

  const exId = ui.exerciseId;
  const done = inSession.filter((s) => s.exerciseId === exId);
  const prs = L.prSetIds(allSets);

  // The draft survives re-renders, and resets when a set is logged or removed.
  const key = `${session.id}|${exId}|${done.length}`;
  if (ui.draft?.key !== key) {
    ui.draft = ui.parked.get(key) ?? null;
    ui.parked.delete(key);
  }
  if (!ui.draft) {
    const s = L.suggestSet({ sessions: sessions(), sets: allSets, sessionId: session.id, exerciseId: exId });
    ui.draft = { key, weight: s.weight, reps: s.reps, warmup: s.warmup, manual: false, ctx: s };
  }
  const draft = ui.draft;
  const { previous, template } = draft.ctx;

  // -- rest timer
  const restTime = h('span', { class: 'rest-time num' });
  const restFill = h('div', { class: 'rest-fill' });
  const restGoal = h('span', { class: 'num' });
  const adjustRest = (delta) => {
    localStorage.setItem(REST_KEY, Math.min(600, Math.max(REST_STEP, restTarget() + delta)));
    scheduleRestAlert(session);
    tick();
  };
  const rest = h(
    'section',
    { class: 'rest', hidden: true },
    restFill,
    h('span', { class: 'rest-label' }, 'Rest'),
    restTime,
    h(
      'div',
      { class: 'rest-goal' },
      h('button', { 'aria-label': 'Shorter rest', onclick: () => adjustRest(-REST_STEP) }, '−'),
      restGoal,
      h('button', { 'aria-label': 'Longer rest', onclick: () => adjustRest(REST_STEP) }, '+'),
    ),
  );
  const elapsed = h('span', { class: 'num' });

  ui.tick = () => {
    const now = Date.now();
    elapsed.textContent = L.fmtDuration(now - session.startedAt);
    const last = inSession.at(-1);
    const since = last ? now - last.at : Infinity;
    rest.hidden = since > REST_HIDE_AFTER;
    if (rest.hidden) return;
    const target = restTarget() * 1000;
    restTime.textContent = L.fmtClock(since);
    restGoal.textContent = L.fmtClock(target);
    restFill.style.width = `${Math.min(100, (since / target) * 100)}%`;
    rest.classList.toggle('ready', since >= target);
  };

  // -- the set about to be logged
  const logLabel = h('span');
  const paint = () => {
    warm.set(draft.warmup);
    logLabel.textContent = draft.warmup ? 'Log warm-up' : `Log set ${done.filter((s) => !s.warmup).length + 1}`;
  };
  const warm = warmupToggle(draft.warmup, (on) => {
    draft.warmup = on;
    draft.manual = true;
    paint();
  });
  const weight = stepper({
    label: 'kg',
    value: draft.weight,
    step: WEIGHT_STEP,
    decimals: 2,
    onChange: (v) => {
      draft.weight = v;
      if (!draft.manual) draft.warmup = L.inferWarmup({ ...draft.ctx, weight: v });
      paint();
    },
  });
  const reps = stepper({
    label: 'reps',
    value: draft.reps,
    step: 1,
    min: 1,
    onChange: (v) => (draft.reps = v),
  });
  paint();

  // -- what else happened / happens in this workout
  const others = L.summarize(allSets, session.id).filter((g) => g.exerciseId !== exId);
  const { previousId, nextId } = L.neighbours({
    done: L.exerciseOrder(allSets, session.id),
    picked: ui.picked.filter((p) => p.sessionId === session.id && store.get(p.id)).map((p) => p.id),
    suggested: suggestions(session.id).suggested,
    currentId: exId,
  });
  const openPicker = (swap = null) => {
    ui.pickerPushed = true;
    ui.swap = swap;
    go('#/pick');
  };
  const switchTo = (id) => {
    switchExercise(id);
    render();
    scrollTo(0, 0);
  };
  const switchButton = (id, label, side) =>
    id &&
    h(
      'button',
      { class: `btn ${side}`, onclick: () => switchTo(id) },
      h('small', {}, label),
      h('span', { class: 'switch-name' }, nameOf(id)),
    );

  return h(
    'main',
    { class: 'view workout' },
    header({
      back,
      title: routineName(session)
        ? h('span', { class: 'workout-title' }, h('span', { class: 'cut' }, routineName(session)), elapsed)
        : elapsed,
      action: h('button', { class: 'bar-action', onclick: () => finishWorkout(session) }, 'Finish'),
    }),
    rest,
    h(
      'button',
      {
        class: 'exercise',
        // Changing an exercise of the plan before doing it means doing another one instead.
        onclick: () => openPicker(!done.length && session.plan?.includes(exId) ? exId : null),
        'aria-label': `Exercise: ${nameOf(exId)}. Change`,
      },
      h('span', { class: 'exercise-name' }, nameOf(exId)),
      h('span', { class: 'exercise-change' }, 'Change'),
    ),
    h(
      'div',
      { class: 'chips', 'aria-label': 'Sets done' },
      done.length
        ? done.map((s, i) => setChip(s, prs, { index: i + 1, onclick: () => editSetSheet(s) }))
        : h('span', { class: 'hint' }, 'No sets yet'),
    ),
    previous.length
      ? h(
          'div',
          { class: 'last' },
          h('span', { class: 'last-label' }, 'Last time'),
          previous.map((s) =>
            h(
              'span',
              { class: `last-set${s.warmup ? ' warm' : ''}${s === template ? ' now' : ''}` },
              L.fmtSet(s),
            ),
          ),
        )
      : null,
    weight.el,
    reps.el,
    warm.el,
    h('button', { class: 'btn primary huge log', onclick: () => logSet(session) }, logLabel),
    previousId || nextId
      ? h(
          'div',
          { class: 'switch' },
          switchButton(previousId, '‹ Previous', 'to-previous'),
          switchButton(nextId, 'Next ›', 'to-next'),
        )
      : null,
    h('button', { class: 'btn ghost', onclick: () => openPicker() }, nextId ? 'Other exercise' : 'Next exercise'),
    others.length
      ? [
          h('h2', {}, 'Done today'),
          others.map((g) =>
            h(
              'button',
              { class: 'card', onclick: () => switchTo(g.exerciseId) },
              h('div', { class: 'card-head' }, h('strong', {}, nameOf(g.exerciseId))),
              h('div', { class: 'chips' }, g.sets.map((s) => setChip(s, prs))),
            ),
          ),
        ]
      : null,
  );
}

function pickerView(session) {
  const allSets = sets();
  const { suggested, recent, more } = suggestions(session.id);
  const doneToday = new Set(L.exerciseOrder(allSets, session.id));
  const lastWorking = new Map();
  for (const s of [...allSets].sort((a, b) => a.at - b.at)) {
    if (!s.warmup) lastWorking.set(s.exerciseId, s);
  }

  const groups = [
    ['Up next', suggested.filter((id) => id !== ui.swap).map((id) => ({ id, name: nameOf(id) }))],
    ['Your exercises', recent.map((id) => ({ id, name: nameOf(id) }))],
    ['More', more.map((name) => ({ id: L.exerciseId(name), name }))],
  ];

  return exercisePicker({
    title: ui.swap ? `Instead of ${nameOf(ui.swap)}` : 'Exercise',
    back,
    groups,
    onpick: chooseExercise,
    hint: (id) => [
      doneToday.has(id) ? '✓ ' : '',
      lastWorking.has(id) ? L.fmtSet(lastWorking.get(id)) : '',
    ],
  });
}

/** A searchable list of exercises. Groups are [title, [{ id, name }]]. */
function exercisePicker({ title, back, action, groups, onpick, hint, pressed }) {
  const list = h('div', { class: 'picker-list' });
  const row = ({ id, name }) =>
    h(
      'button',
      {
        class: 'pick',
        'data-key': `pick:${id}`,
        'aria-pressed': pressed && String(pressed(id)),
        onclick: () => onpick(name),
      },
      h('span', {}, name),
      h('span', { class: 'pick-hint num' }, hint(id)),
    );
  const fill = (query) => {
    const q = L.cleanName(query).toLowerCase();
    const out = [];
    let exact = false;
    for (const [title, items] of groups) {
      const hits = items.filter((it) => it.name.toLowerCase().includes(q));
      exact ||= hits.some((it) => it.name.toLowerCase() === q);
      if (hits.length) out.push(h('h2', {}, title), hits.map(row));
    }
    if (q && !exact) {
      out.push(
        h(
          'button',
          { class: 'pick add', onclick: () => onpick(query) },
          `Add “${L.cleanName(query)}”`,
        ),
      );
    }
    list.replaceChildren(...out.flat());
  };
  fill('');

  return h(
    'main',
    { class: 'view picker' },
    header({ back, title, action }),
    h('input', {
      class: 'search',
      type: 'search',
      placeholder: 'Search or add new',
      'aria-label': 'Search or add an exercise',
      autocomplete: 'off',
      enterkeyhint: 'done',
      oninput: (e) => fill(e.target.value),
    }),
    list,
  );
}

function sessionView(session) {
  const allSets = sets();
  const prs = L.prSetIds(allSets);
  const groups = L.summarize(allSets, session.id);
  const count = groups.reduce((n, g) => n + g.sets.length, 0);
  const end = session.endedAt ?? Date.now();

  return h(
    'main',
    { class: 'view session' },
    header({ back, title: L.fmtDay(session.startedAt) }),
    h(
      'p',
      { class: 'stats num' },
      `${L.fmtDuration(end - session.startedAt)} · ${setCount(count)}`,
    ),
    groups.map((g) =>
      h(
        'section',
        { class: 'card static' },
        h('div', { class: 'card-head' }, h('strong', {}, nameOf(g.exerciseId))),
        h(
          'div',
          { class: 'chips' },
          g.sets.map((s, i) => setChip(s, prs, { index: i + 1, onclick: () => editSetSheet(s) })),
        ),
      ),
    ),
    canContinue(session)
      ? h('button', { class: 'btn', onclick: () => continueWorkout(session) }, 'Continue this workout')
      : null,
    session.endedAt && count && !routines.has(session)
      ? h('button', { class: 'btn', onclick: () => routines.saveFrom(session) }, 'Save as routine')
      : null,
    h(
      'button',
      {
        class: 'btn ghost danger-text',
        onclick: () =>
          confirmSheet('Delete this workout?', 'Delete workout', () => {
            deleteSession(session);
            back();
          }),
      },
      'Delete workout',
    ),
  );
}

// ---- routing & render -------------------------------------------------

// Each history entry remembers how deep into the app it is, so the on-screen
// back button can use real history without ever leaving the app. Going back
// also returns to where the page was scrolled to.
const scrolls = new Map(); // depth -> scroll position when it was left
let depth = history.state?.depth ?? 0;

/** What scrolls: the page above the tabs, or the document in other views. */
const scroller = () => root.querySelector(':has(> .tabs) > main') ?? document.scrollingElement;

function go(hash, replace = false) {
  if (!replace) scrolls.set(depth++, scroller().scrollTop);
  history[replace ? 'replaceState' : 'pushState']({ depth }, '', hash);
  render();
  scroller().scrollTop = 0;
}

function back(fallback = '#/') {
  if (depth > 0) history.back();
  else go(fallback, true);
}

function popped() {
  scrolls.set(depth, scroller().scrollTop);
  depth = history.state?.depth ?? 0;
  render();
  scroller().scrollTop = scrolls.get(depth) ?? 0;
}

function render() {
  const [, name = '', arg, page] = location.hash.split('/');
  const active = activeSession();
  ui.tick = null;

  // Views of their own: logging a workout, routines, and on a phone looking at a workout.
  let view = null;
  if (name === 'workout' && active) view = workoutView(active);
  else if (name === 'pick' && active) view = pickerView(active);
  else if (name === 'routines') view = routines.view(arg, page);
  else if (name === 'session' && arg && !wide.matches && store.get(arg)) view = sessionView(store.get(arg));
  else if (name === 'workout' || name === 'pick' || (name === 'session' && arg && !wide.matches)) return go('#/', true);
  else if (name && !['overview', 'session', 'exercises'].includes(name)) return go('#/', true);
  if (!view && name === 'routines') return go('#/routines', true);
  if (!view && (name === 'workout' || name === 'pick')) return; // the view redirected

  const top = scroller().scrollTop;
  if (wide.matches || (name && !view)) dashboard.show(root, name, arg, { live: view, active });
  else if (view) root.replaceChildren(view);
  else root.replaceChildren(homeView(active), dashboard.tabs(''));
  scroller().scrollTop = top; // the same page again, unless go() or popped() moves it
  rendered(name, active);
}

/** Keep the home screen for index.html to show while the app loads next time. */
function saveScreen() {
  if (wide.matches) return;
  const html = [homeView(activeSession(), SCREEN_CARDS), dashboard.tabs('')].map((el) => el.outerHTML).join('');
  try {
    localStorage.setItem(SCREEN_KEY, JSON.stringify({ db: accounts.db, html }));
  } catch {
    /* no room or blocked: the next start is just less quick */
  }
}

function rendered(name, active) {
  scheduleRestAlert(active);
  ui.keepAwake = name === 'workout' || name === 'pick';
  syncWakeLock(ui.keepAwake);
  tick();
}

const routines = createRoutines({
  store,
  go,
  back,
  toast,
  header,
  exercisePicker,
  nameOf,
  dueRoutine,
  startWorkout,
});

const dashboard = createDashboard({
  store,
  wide: () => wide.matches,
  go,
  back,
  render,
  toast,
  sheet,
  confirm: confirmSheet,
  nameOf,
  activeSession,
  suggestions,
  routines,
  dueRoutine,
  startLabel,
  startWorkout,
  discardWorkout,
  canContinue,
  continueWorkout,
  syncLine,
  exportData,
  importData,
  exerciseRenamed(from, to) {
    if (ui.exerciseId === from) [ui.exerciseId, ui.draft] = [to, null];
  },
});

// Rebuilding the page in the middle of a click would swallow the click, and in
// the middle of typing the text. Phones log with taps on views that are done by
// then; the tables in wide windows and the routine editor have fields, so there
// a change waits for both.
const later = { timer: null, pressed: false, waiting: false };

function renderSoon() {
  if (!wide.matches && !location.hash.startsWith('#/routines')) return render();
  clearTimeout(later.timer);
  later.timer = setTimeout(() => {
    later.waiting = later.pressed || dashboard.typing(root);
    if (!later.waiting) render();
  });
}

function watchInput() {
  const press = (on) => () => {
    later.pressed = on;
    if (!on && later.waiting) renderSoon();
  };
  addEventListener('pointerdown', press(true), true);
  addEventListener('pointerup', press(false), true);
  addEventListener('pointercancel', press(false), true);
  addEventListener('focusout', () => later.waiting && renderSoon());
  wide.addEventListener('change', render);
}

function tick() {
  ui.tick?.();
}

async function boot() {
  store.onError = () => toast('Could not save. Is storage full or blocked?');
  try {
    await store.load();
  } catch {
    toast('Storage is unavailable. Nothing will be saved.');
  }
  closeStaleSessions();

  store.subscribe(renderSoon);
  watchInput();
  store.subscribe(syncSoon);
  // Keep other open tabs in step: they reload from disk once a write has landed.
  store.onSaved = () => tabs?.postMessage('saved');
  tabs?.addEventListener('message', () => store.load().catch(() => {}));
  history.scrollRestoration = 'manual';
  window.addEventListener('popstate', popped);
  document.addEventListener('visibilitychange', () => {
    syncWakeLock(ui.keepAwake);
    tick();
    if (document.visibilityState === 'hidden') saveScreen();
    if (document.visibilityState === 'visible' && sync.account === 'in') syncNow();
  });
  window.addEventListener('online', () => sync.account === 'in' && syncNow());
  setInterval(tick, 500);
  root.inert = false; // index.html may have put the last screen there
  render();
  setTimeout(saveScreen, 1000); // in case the app is killed without being hidden first
  if (sessionStorage.getItem(SWITCHED_KEY)) {
    sessionStorage.removeItem(SWITCHED_KEY);
    toast('Switched account. The other account’s workouts stay on this device.');
  }
  syncNow();

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}

boot();
