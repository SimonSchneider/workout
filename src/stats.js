// Pure numbers behind the dashboard: calendar, trends, records, and the
// edits that touch several records at once. No DOM, no storage.
// Record shapes are described in logic.js.

import { prSetIds, summarize } from './logic.js';

const byAt = (a, b) => a.at - b.at || (a.id < b.id ? -1 : 1);

// ---- days and weeks (local time, safe across clock changes) -------------

export function startOfDay(ts) {
  const d = new Date(ts);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export function addDays(ts, n) {
  const d = new Date(ts);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n).getTime();
}

/** Weeks start on Monday. */
export function startOfWeek(ts) {
  return addDays(ts, -((new Date(ts).getDay() + 6) % 7));
}

// ---- workouts -----------------------------------------------------------

/** Map of session id -> its sets in order. Saves filtering every set per session. */
export function setsBySession(sets) {
  const out = new Map();
  for (const s of [...sets].sort(byAt)) {
    if (!out.has(s.sessionId)) out.set(s.sessionId, []);
    out.get(s.sessionId).push(s);
  }
  return out;
}

export const workingSets = (sets) => sets.filter((s) => !s.warmup);

/** Kilos lifted in working sets. Bodyweight sets count as 0. */
export function volume(sets) {
  return workingSets(sets).reduce((sum, s) => sum + s.weight * s.reps, 0);
}

/** This week so far, and how often a week usually has a workout. */
export function weekSummary(sessions, sets, now) {
  const week = startOfWeek(now);
  const bySession = setsBySession(sets);
  const done = sessions.filter((s) => bySession.has(s.id));
  const current = done.filter((s) => s.startedAt >= week);

  // Average over the last 12 full weeks, or fewer if the log is younger.
  const first = Math.min(...done.map((s) => s.startedAt));
  const from = Math.max(addDays(week, -12 * 7), done.length ? startOfWeek(first) : week);
  const weeks = Math.round((week - from) / (7 * 86400000));
  const before = done.filter((s) => s.startedAt >= from && s.startedAt < week).length;

  return {
    workouts: current.length,
    sets: current.reduce((n, s) => n + workingSets(bySession.get(s.id)).length, 0),
    time: current.reduce((ms, s) => ms + ((s.endedAt ?? now) - s.startedAt), 0),
    usual: weeks > 0 ? before / weeks : null,
  };
}

/** Weeks of seven days, oldest first, ending with the current week. */
export function calendar(sessions, sets, now, weeks = 53) {
  const bySession = setsBySession(sets);
  const prs = prSetIds(sets);
  const byDay = new Map();
  for (const session of [...sessions].sort((a, b) => a.startedAt - b.startedAt)) {
    const list = bySession.get(session.id);
    if (!list) continue;
    const key = startOfDay(session.startedAt);
    if (!byDay.has(key)) byDay.set(key, { sessionIds: [], sets: 0, records: 0 });
    const day = byDay.get(key);
    day.sessionIds.push(session.id);
    day.sets += workingSets(list).length;
    day.records += list.filter((s) => prs.has(s.id)).length;
  }
  const last = startOfWeek(now);
  return Array.from({ length: weeks }, (_, w) =>
    Array.from({ length: 7 }, (_, d) => {
      const at = addDays(last, (w - weeks + 1) * 7 + d);
      return { at, future: at > now, sessionIds: [], sets: 0, records: 0, ...byDay.get(at) };
    }),
  );
}

// ---- exercises ----------------------------------------------------------

/** Estimated one-rep max (Epley). A single is its own max. */
export function oneRepMax({ weight, reps }) {
  return reps <= 1 ? weight : weight * (1 + reps / 30);
}

/**
 * One entry per workout that had working sets of the exercise, oldest first.
 * Warm-ups alone say nothing about strength (say, a workout just started).
 */
export function exerciseHistory(sessions, sets, exerciseId) {
  const started = new Map(sessions.map((s) => [s.id, s.startedAt]));
  const mine = setsBySession(sets.filter((s) => s.exerciseId === exerciseId));
  const prs = prSetIds(sets.filter((s) => s.exerciseId === exerciseId));
  return [...mine]
    .filter(([id, list]) => started.has(id) && workingSets(list).length)
    .map(([sessionId, list]) => {
      const working = workingSets(list);
      return {
        sessionId,
        at: started.get(sessionId),
        sets: list,
        top: summarize(list, sessionId)[0].top,
        max: Math.max(...working.map(oneRepMax)),
        volume: volume(list),
        reps: Math.max(...working.map((s) => s.reps)),
        record: list.some((s) => prs.has(s.id)),
      };
    })
    .sort((a, b) => a.at - b.at);
}

/** True when an exercise has only ever been done without added weight. */
export const isBodyweight = (history) => history.every((h) => !(h.top.weight > 0));

/** Records, newest first: the heaviest new best per exercise and workout. */
export function recordLog(sets) {
  const prs = prSetIds(sets);
  const best = new Map(); // exerciseId -> heaviest so far
  const out = new Map(); // workout + exercise -> { set, gain }
  for (const s of [...sets].sort(byAt)) {
    if (s.warmup || !(s.weight > 0)) continue;
    const before = best.get(s.exerciseId) ?? 0;
    if (prs.has(s.id)) {
      const key = `${s.sessionId}|${s.exerciseId}`;
      out.set(key, { set: s, gain: (out.get(key)?.gain ?? 0) + s.weight - before });
    }
    best.set(s.exerciseId, Math.max(before, s.weight));
  }
  return [...out.values()].sort((a, b) => byAt(b.set, a.set));
}

/**
 * The heaviest working set of at least this many reps, per rep count. Counts
 * that say nothing new (as heavy for more reps) are left out.
 */
export function bestByReps(sets, counts = [1, 3, 5, 8, 10, 12]) {
  const working = workingSets(sets).filter((s) => s.weight > 0).sort(byAt);
  const bests = counts.flatMap((reps) => {
    const fits = working.filter((s) => s.reps >= reps);
    return fits.length ? [{ reps, set: fits.reduce((a, b) => (b.weight > a.weight ? b : a)) }] : [];
  });
  return bests.filter((b, i) => b.set.weight > (bests[i + 1]?.set.weight ?? 0));
}

/**
 * The set of last time each set compares to: first warm-up with first warm-up,
 * second working set with second working set. Undefined where there was none.
 */
export function matchSets(sets, previous) {
  const seen = { true: 0, false: 0 };
  return sets.map((s) => {
    const warmup = !!s.warmup;
    return previous.filter((p) => !!p.warmup === warmup)[seen[warmup]++];
  });
}

/** Runs of the same weight: [{ weight, reps: [5, 5, 4] }, ...]. */
export function groupByWeight(sets) {
  const out = [];
  for (const { weight, reps } of sets) {
    if (out.at(-1)?.weight === weight) out.at(-1).reps.push(reps);
    else out.push({ weight, reps: [reps] });
  }
  return out;
}

// ---- edits --------------------------------------------------------------

/**
 * Move a workout to another start and length. Its sets move along, and are
 * squeezed in if the workout gets shorter, so none ends up outside it.
 * Returns the changed records.
 */
export function moveSession(session, sets, startedAt, endedAt) {
  const shift = startedAt - session.startedAt;
  const own = sets.filter((s) => s.sessionId === session.id);
  const last = Math.max(0, ...own.map((s) => s.at + shift - startedAt));
  const room = endedAt - startedAt;
  const scale = last > room ? room / last : 1;
  return [
    { ...session, startedAt, endedAt },
    ...own.map((s) => ({ ...s, at: startedAt + (s.at + shift - startedAt) * scale })),
  ];
}

/**
 * When a set added afterwards happened: right after the last one of its
 * exercise, or at the end of the workout for a new exercise.
 */
export function timeForNewSet(session, sets, exerciseId, now) {
  if (!session.endedAt) return now;
  const own = sets.filter((s) => s.sessionId === session.id);
  const same = own.filter((s) => s.exerciseId === exerciseId);
  const after = (same.length ? same : own).map((s) => s.at);
  return after.length ? Math.max(...after) + 1 : session.startedAt;
}

/** Copy the sets of one workout into another, keeping their spacing. */
export function copySets(from, sets, to) {
  return sets
    .filter((s) => s.sessionId === from.id)
    .sort(byAt)
    .map(({ exerciseId, weight, reps, warmup, at }) => ({
      sessionId: to.id,
      exerciseId,
      weight,
      reps,
      warmup,
      at: Math.min(to.startedAt + (at - from.startedAt), to.endedAt),
    }));
}

/**
 * Routines and workout plans that have an exercise, with it replaced by
 * another (when it is renamed or merged) or taken out (without `to`).
 * Returns the changed records.
 */
export function replaceInPlans(routines, sessions, from, to = null) {
  const replace = (list) => [
    ...new Set(list.flatMap((id) => (id !== from ? [id] : to ? [to] : []))),
  ];
  return [
    ...routines
      .filter((t) => t.exercises.includes(from))
      .map((t) => ({ ...t, exercises: replace(t.exercises) })),
    ...sessions.filter((s) => s.plan?.includes(from)).map((s) => ({ ...s, plan: replace(s.plan) })),
  ];
}

// ---- axes ---------------------------------------------------------------

/** Round tick values that enclose min..max, about `count` of them. */
export function niceTicks(min, max, count = 4) {
  if (min === max) [min, max] = [min - (Math.abs(min) * 0.05 || 1), max + (Math.abs(max) * 0.05 || 1)];
  const raw = (max - min) / count;
  const base = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * base).find((v) => v >= raw * 0.999);
  const out = [];
  for (let k = Math.floor(min / step + 1e-9); ; k++) {
    out.push(Math.round(k * step * 1e6) / 1e6);
    if (k * step >= max - 1e-9) return out;
  }
}
