// Pure logic: everything the app infers so the user doesn't have to choose.
// No DOM, no storage. Functions take plain arrays of records.
//
//   session  { id, startedAt, endedAt, routineId?, plan? }
//   set      { id, sessionId, exerciseId, weight, reps, warmup, at }
//   exercise { id, name }
//   routine { id, name, exercises, createdAt }
//
// A workout started from a routine copies its exercise ids into `plan`, so
// that swapping one, or editing the routine later, stays apart.

export const DEFAULT_EXERCISES = [
  'Squat',
  'Bench Press',
  'Deadlift',
  'Overhead Press',
  'Barbell Row',
  'Pull-Up',
  'Chin-Up',
  'Dip',
  'Incline Bench Press',
  'Romanian Deadlift',
  'Front Squat',
  'Lat Pulldown',
  'Leg Press',
  'Lunge',
  'Hip Thrust',
  'Leg Curl',
  'Biceps Curl',
  'Triceps Extension',
  'Lateral Raise',
  'Face Pull',
  'Calf Raise',
];

const FIRST_SET = { weight: 20, reps: 8 }; // empty bar, for a never-seen exercise
const WARMUP_RATIO = 0.9; // below this share of the usual working weight = warm-up
const HISTORY_WINDOW = 12; // how many past sessions to look at
const SAME_KIND = 0.5; // Jaccard similarity that counts as "the same kind of workout"

const byAt = (a, b) => a.at - b.at || (a.id < b.id ? -1 : 1);

/**
 * Exercise ids derive from the name, so the same exercise created offline on
 * two devices becomes one record once they sync.
 */
export function exerciseId(name) {
  const slug = name
    .trim()
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  return `ex-${slug}`;
}

export function cleanName(name) {
  return name.trim().replace(/\s+/g, ' ');
}

export function sessionSets(sets, sessionId) {
  return sets.filter((s) => s.sessionId === sessionId).sort(byAt);
}

export function setsOf(sets, sessionId, exId) {
  return sets.filter((s) => s.sessionId === sessionId && s.exerciseId === exId).sort(byAt);
}

/** Distinct exercise ids of a session, in the order they were first done. */
export function exerciseOrder(sets, sessionId) {
  return [...new Set(sessionSets(sets, sessionId).map((s) => s.exerciseId))];
}

/** The sets of an exercise from the most recent other session that had it. */
export function previousSets(sessions, sets, sessionId, exId) {
  const current = sessions.find((s) => s.id === sessionId);
  const before = current ? current.startedAt : Infinity;
  const started = new Map(sessions.map((s) => [s.id, s.startedAt]));
  let best = null;
  for (const s of sets) {
    if (s.exerciseId !== exId || s.sessionId === sessionId) continue;
    const at = started.get(s.sessionId);
    if (at === undefined || at >= before) continue;
    if (!best || at > best.at) best = { id: s.sessionId, at };
  }
  return best ? setsOf(sets, best.id, exId) : [];
}

/**
 * Is a set at this weight a warm-up?
 * - once a working set is done, nothing after it is a warm-up
 * - same weight as the matching set last time: same answer as last time
 * - otherwise: clearly below last time's working weight
 */
export function inferWarmup({ weight, template, ref, hasWorking }) {
  if (hasWorking) return false;
  if (template && template.weight === weight) return !!template.warmup;
  if (ref == null) return false;
  return weight < ref * WARMUP_RATIO;
}

/**
 * What the next set of an exercise will most likely be.
 * Follows last session set by set for as long as the user does; as soon as
 * they deviate (e.g. add weight) it repeats what they just did instead.
 */
export function suggestSet({ sessions, sets, sessionId, exerciseId: exId }) {
  const done = setsOf(sets, sessionId, exId);
  const previous = previousSets(sessions, sets, sessionId, exId);
  const n = done.length;
  const last = done[n - 1];

  const working = previous.filter((s) => !s.warmup);
  const ref = working.length ? Math.max(...working.map((s) => s.weight)) : null;
  const hasWorking = done.some((s) => !s.warmup);

  const following = n === 0 || last.weight === previous[n - 1]?.weight;
  const template = (following && previous[n]) || null;
  const { weight, reps } = template ?? last ?? FIRST_SET;

  return {
    weight,
    reps,
    warmup: inferWarmup({ weight, template, ref, hasWorking }),
    // context for re-inferring the warm-up flag when the weight is changed
    template,
    ref,
    hasWorking,
    previous,
  };
}

function jaccard(a, b) {
  const sb = new Set(b);
  const shared = a.filter((x) => sb.has(x)).length;
  return shared / (a.length + b.length - shared);
}

/**
 * Exercises the user will probably do next, in order.
 * Mid-workout: the rest of the past session that looks most like this one.
 * Before the first set: whichever kind of workout in the rotation is due, i.e. the
 * one done least recently (A/B/A/B -> the one that wasn't last).
 */
export function suggestFromHistory(sessions, sets, sessionId) {
  const done = sessionId ? exerciseOrder(sets, sessionId) : [];
  const past = sessions
    .filter((s) => s.id !== sessionId)
    .sort((a, b) => b.startedAt - a.startedAt)
    .slice(0, HISTORY_WINDOW)
    .map((s) => exerciseOrder(sets, s.id))
    .filter((list) => list.length);
  if (!past.length) return [];

  let template = null;
  if (done.length) {
    let most = 0;
    for (const list of past) {
      const overlap = done.filter((id) => list.includes(id)).length;
      if (overlap > most) [most, template] = [overlap, list];
    }
  }
  if (!template) {
    // Group into kinds of workout, most recently done first.
    const kinds = [];
    for (const list of past) {
      const match = kinds.find((k) => jaccard(k.list, list) >= SAME_KIND);
      if (match) match.count++;
      else kinds.push({ list, count: 1 });
    }
    // Ignore one-off sessions when there are kinds that repeat.
    const repeated = kinds.filter((k) => k.count > 1);
    template = (repeated.length ? repeated : kinds).at(-1).list;
  }
  return template.filter((id) => !done.includes(id));
}

/**
 * What is left of a plan, in the order to offer it: onwards from the last
 * exercise done, then whatever was skipped before it.
 */
export function remainingPlan(plan, done) {
  const from = plan.indexOf(done.findLast((id) => plan.includes(id))) + 1;
  return [...plan.slice(from), ...plan.slice(0, from)].filter((id) => !done.includes(id));
}

/** A plan with one exercise replaced. One that is in it already is not added twice. */
export function swapInPlan(plan, from, to) {
  return plan.includes(to) ? plan : plan.map((id) => (id === from ? to : id));
}

/** Routines in the order they were made. */
export function sortRoutines(routines) {
  return [...routines].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
}

/**
 * The routine that is due: the one done least recently, starting with those
 * never done, in the order they were made. Workouts that were not started from
 * a routine count for the one they look most like, so a routine made from
 * what you already do is not due again right away.
 */
export function dueRoutine(routines, sessions, sets) {
  const usable = sortRoutines(routines).filter((t) => t.exercises.length);
  if (usable.length < 2) return usable[0] ?? null;

  const done = new Map(); // session id -> exercise ids
  for (const s of sets) {
    if (!done.has(s.sessionId)) done.set(s.sessionId, new Set());
    done.get(s.sessionId).add(s.exerciseId);
  }
  const waiting = new Set(usable);
  for (const session of [...sessions].sort((a, b) => b.startedAt - a.startedAt)) {
    if (waiting.size === 1) break;
    if (!done.has(session.id)) continue;
    let match = usable.find((t) => t.id === session.routineId);
    if (!match) {
      const list = [...done.get(session.id)];
      let most = 0;
      for (const t of usable) {
        const alike = jaccard(t.exercises, list);
        if (alike >= SAME_KIND && alike > most) [most, match] = [alike, t];
      }
    }
    waiting.delete(match);
  }
  return [...waiting][0];
}

/** The first of "Workout A", "Workout B", ... that is not taken. */
export function defaultRoutineName(routines) {
  const taken = new Set(routines.map((t) => t.name));
  for (let i = 0; ; i++) {
    const name = `Workout ${i < 26 ? String.fromCharCode(65 + i) : i + 1}`;
    if (!taken.has(name)) return name;
  }
}

/**
 * The exercises before and after the current one in a workout: those done, in
 * the order they were started, then those picked by hand, then the suggested
 * ones. Looking at an exercise does not move it, so going back and forth
 * between two of them (squats, rows, squats, ...) is one step each way.
 */
export function neighbours({ done, picked, suggested, currentId }) {
  const started = new Set([...done, ...picked]);
  const upcoming = suggested.filter((id) => !started.has(id));
  if (!upcoming.includes(currentId)) started.add(currentId);
  const order = [...started, ...upcoming];
  const at = order.indexOf(currentId);
  return { previousId: order[at - 1] ?? null, nextId: order[at + 1] ?? null };
}

/** Everything the exercise picker shows, most likely first. */
export function suggestExercises({ sessions, sets, exercises, routines = [], sessionId }) {
  const known = new Map(exercises.map((e) => [e.id, e]));
  // A started workout sticks to what it was started with, routine or not.
  const session = sessions.find((s) => s.id === sessionId);
  const plan = session ? session.plan : dueRoutine(routines, sessions, sets)?.exercises;
  const suggested = plan
    ? remainingPlan(plan, session ? exerciseOrder(sets, sessionId) : [])
    : suggestFromHistory(sessions, sets, sessionId).filter((id) => known.has(id));

  const lastUsed = new Map();
  for (const s of sets) lastUsed.set(s.exerciseId, Math.max(lastUsed.get(s.exerciseId) ?? 0, s.at));
  const recent = exercises
    .filter((e) => !suggested.includes(e.id))
    .sort(
      (a, b) =>
        (lastUsed.get(b.id) ?? 0) - (lastUsed.get(a.id) ?? 0) || a.name.localeCompare(b.name),
    )
    .map((e) => e.id);

  const more = DEFAULT_EXERCISES.filter((name) => {
    const id = exerciseId(name);
    return !known.has(id) && !suggested.includes(id);
  });
  return { suggested, recent, more };
}

/**
 * Ids of sets that beat the heaviest working weight of all earlier sessions.
 * The first session of an exercise sets the baseline and has no PRs.
 */
export function prSetIds(sets) {
  const prs = new Set();
  const best = new Map(); // exerciseId -> { max, firstSession }
  for (const s of [...sets].sort(byAt)) {
    if (s.warmup || !(s.weight > 0)) continue;
    const b = best.get(s.exerciseId);
    if (!b) {
      best.set(s.exerciseId, { max: s.weight, firstSession: s.sessionId });
    } else if (s.weight > b.max) {
      if (s.sessionId !== b.firstSession) prs.add(s.id);
      b.max = s.weight;
    }
  }
  return prs;
}

/** Per-exercise breakdown of a session, in the order exercises were done. */
export function summarize(sets, sessionId) {
  const groups = new Map();
  for (const s of sessionSets(sets, sessionId)) {
    if (!groups.has(s.exerciseId)) groups.set(s.exerciseId, []);
    groups.get(s.exerciseId).push(s);
  }
  return [...groups].map(([exId, list]) => {
    const working = list.filter((s) => !s.warmup);
    const pool = working.length ? working : list;
    const top = pool.reduce((a, b) =>
      b.weight > a.weight || (b.weight === a.weight && b.reps > a.reps) ? b : a,
    );
    return { exerciseId: exId, sets: list, working: working.length, top };
  });
}

/** When a session effectively ended: its last set, or its start if empty. */
export function lastActivity(session, sets) {
  return sessionSets(sets, session.id).at(-1)?.at ?? session.startedAt;
}

// ---- formatting -------------------------------------------------------

export function fmtWeight(w) {
  return w > 0 ? String(Math.round(w * 100) / 100) : 'BW';
}

export function fmtSet(s) {
  return `${fmtWeight(s.weight)} × ${s.reps}`;
}

export function fmtClock(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

export function fmtDuration(ms) {
  const min = Math.max(0, Math.round(ms / 60000));
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')}`;
}

export function fmtDay(ts, now = Date.now()) {
  const day = (t) => {
    const d = new Date(t);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  };
  const diff = Math.round((day(now) - day(ts)) / 86400000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  const opts = { weekday: 'short', day: 'numeric', month: 'short' };
  if (new Date(ts).getFullYear() !== new Date(now).getFullYear()) opts.year = 'numeric';
  return new Date(ts).toLocaleDateString(undefined, opts);
}

/** Parse what a user typed into a number field ("62,5" works too). */
export function parseNumber(text, { min = 0, max = 9999, decimals = 0 } = {}) {
  const n = Number.parseFloat(String(text).replace(',', '.'));
  if (!Number.isFinite(n)) return null;
  const f = 10 ** decimals;
  return Math.min(max, Math.max(min, Math.round(n * f) / f));
}

/** Step to the next multiple of `step` in a direction (61 + 2.5 -> 62.5). */
export function stepValue(value, step, dir) {
  const k = value / step;
  const next = dir > 0 ? Math.floor(k + 1e-9) + 1 : Math.ceil(k - 1e-9) - 1;
  return Math.round(next * step * 100) / 100;
}
