import test from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../src/logic.js';

// Build sessions and sets from a compact description:
//   history([{ squat: ['40w x5', '60x5'] }, { bench: ['50x5'] }])
// Each object is one session (oldest first); "w" marks a warm-up.
function history(days) {
  const sessions = [];
  const sets = [];
  let n = 0;
  days.forEach((day, d) => {
    const session = { id: `s${d + 1}`, startedAt: (d + 1) * 1e6, endedAt: (d + 1) * 1e6 + 5e5 };
    sessions.push(session);
    for (const [exerciseId, list] of Object.entries(day)) {
      for (const text of list) {
        const [, weight, w, reps] = text.match(/^([\d.]+)(w?)\s*x(\d+)$/);
        n++;
        sets.push({
          id: `set${String(n).padStart(4, '0')}`,
          sessionId: session.id,
          exerciseId,
          weight: Number(weight),
          reps: Number(reps),
          warmup: !!w,
          at: session.startedAt + n,
        });
      }
    }
  });
  return { sessions, sets };
}

const suggest = (h, exerciseId) =>
  L.suggestSet({ ...h, sessionId: h.sessions.at(-1).id, exerciseId });
const pick = ({ weight, reps, warmup }) => ({ weight, reps, warmup });

test('exerciseId is stable across spelling variants', () => {
  assert.equal(L.exerciseId('Bench Press'), 'ex-bench-press');
  assert.equal(L.exerciseId('  bench   press '), 'ex-bench-press');
  assert.equal(L.exerciseId('Knäböj'), 'ex-knaboj');
  assert.equal(L.exerciseId('Pull-Up'), 'ex-pull-up');
});

test('a never-seen exercise starts with the empty bar as a working set', () => {
  const h = history([{}]);
  assert.deepEqual(pick(suggest(h, 'squat')), { weight: 20, reps: 8, warmup: false });
});

test('the first set repeats the first set of last time, warm-up included', () => {
  const h = history([{ squat: ['40w x5', '50w x5', '60x5', '60x5'] }, {}]);
  assert.deepEqual(pick(suggest(h, 'squat')), { weight: 40, reps: 5, warmup: true });
});

test('following last time set by set, into the working sets', () => {
  const h = history([
    { squat: ['40w x5', '50w x5', '60x5', '60x5'] },
    { squat: ['40w x5', '50w x5'] },
  ]);
  assert.deepEqual(pick(suggest(h, 'squat')), { weight: 60, reps: 5, warmup: false });
});

test('after adding weight, the next set repeats the new weight', () => {
  const h = history([
    { squat: ['40w x5', '60x5', '60x5', '60x5'] },
    { squat: ['40w x5', '62.5x5'] },
  ]);
  assert.deepEqual(pick(suggest(h, 'squat')), { weight: 62.5, reps: 5, warmup: false });
});

test('doing more sets than last time repeats the last set', () => {
  const h = history([{ squat: ['60x5'] }, { squat: ['60x5'] }]);
  assert.deepEqual(pick(suggest(h, 'squat')), { weight: 60, reps: 5, warmup: false });
});

test('uses the most recent session that had the exercise', () => {
  const h = history([{ squat: ['60x5'] }, { squat: ['70x5'] }, { bench: ['50x5'] }, {}]);
  assert.equal(suggest(h, 'squat').weight, 70);
});

test('warm-up is inferred from the weight when the user changes it', () => {
  const h = history([{ squat: ['40w x5', '100x5'] }, {}]);
  const ctx = suggest(h, 'squat');
  assert.equal(L.inferWarmup({ ...ctx, weight: 60 }), true, 'well below working weight');
  assert.equal(L.inferWarmup({ ...ctx, weight: 95 }), false, 'close to working weight');
  assert.equal(L.inferWarmup({ ...ctx, weight: 102.5 }), false, 'above working weight');
});

test('nothing is a warm-up once a working set is done', () => {
  const h = history([{ squat: ['40w x5', '100x5'] }, { squat: ['100x5'] }]);
  const ctx = suggest(h, 'squat');
  assert.equal(L.inferWarmup({ ...ctx, weight: 60 }), false);
});

test('a manual warm-up flag from last time is remembered at the same weight', () => {
  // 95 would be inferred as a working set, but last time it was marked warm-up.
  const h = history([{ squat: ['95w x3', '100x5'] }, {}]);
  assert.equal(suggest(h, 'squat').warmup, true);
});

test('no history: nothing to suggest', () => {
  assert.deepEqual(L.suggestFromHistory([], [], null), []);
});

test('A/B rotation suggests the workout that was not done last', () => {
  const A = { squat: ['60x5'], bench: ['50x5'], row: ['40x5'] };
  const B = { squat: ['60x5'], press: ['30x5'], deadlift: ['80x5'] };
  const h = history([A, B, A, B]);
  assert.deepEqual(L.suggestFromHistory(h.sessions, h.sets, null), ['squat', 'bench', 'row']);
});

test('a one-off session does not break the rotation', () => {
  const A = { squat: ['60x5'], bench: ['50x5'] };
  const B = { deadlift: ['80x5'], press: ['30x5'] };
  const h = history([{ curl: ['10x10'] }, A, B, A, B]);
  assert.deepEqual(L.suggestFromHistory(h.sessions, h.sets, null), ['squat', 'bench']);
});

test('mid-workout, suggests the rest of the matching past session', () => {
  const A = { squat: ['60x5'], bench: ['50x5'], row: ['40x5'] };
  const B = { squat: ['60x5'], press: ['30x5'], deadlift: ['80x5'] };
  const h = history([A, B, A, { squat: ['60x5'], press: ['30x5'] }]);
  assert.deepEqual(L.suggestFromHistory(h.sessions, h.sets, 's4'), ['deadlift']);
});

test('picker lists suggested, then recently used, then unused defaults', () => {
  const h = history([{ 'ex-dip': ['0x8'] }, { 'ex-squat': ['60x5'] }, {}]);
  const exercises = [
    { id: 'ex-squat', name: 'Squat' },
    { id: 'ex-dip', name: 'Dip' },
    { id: 'ex-curl', name: 'Curl' },
  ];
  const out = L.suggestExercises({ ...h, exercises, sessionId: 's3' });
  assert.deepEqual(out.suggested, ['ex-dip']);
  assert.deepEqual(out.recent, ['ex-squat', 'ex-curl']);
  assert.ok(out.more.includes('Bench Press'));
  assert.ok(!out.more.includes('Squat') && !out.more.includes('Dip'));
});

test('neighbours: two alternating exercises are one step apart', () => {
  const at = (currentId, lists) => {
    const { previousId, nextId } = L.neighbours({ done: [], picked: [], suggested: [], currentId, ...lists });
    return [previousId, nextId];
  };
  // Before, between and after the first sets of a suggested workout.
  const fresh = { suggested: ['squat', 'row', 'bench'] };
  assert.deepEqual(at('squat', fresh), [null, 'row']);
  assert.deepEqual(at('row', fresh), ['squat', 'bench']);
  const both = { done: ['squat', 'row'], suggested: ['bench'] };
  assert.deepEqual(at('squat', both), [null, 'row']);
  assert.deepEqual(at('row', both), ['squat', 'bench']);
  assert.deepEqual(at('bench', both), ['row', null]);
  // Picked by hand, without a set yet: next to what was done, also after leaving it.
  const picked = { done: ['squat'], picked: ['row'], suggested: ['bench', 'row'] };
  assert.deepEqual(at('row', picked), ['squat', 'bench']);
  assert.deepEqual(at('squat', picked), [null, 'row']);
  // Not in any list, and alone.
  assert.deepEqual(at('dip', both), ['row', 'bench']);
  assert.deepEqual(at('dip', {}), [null, null]);
});

test('PRs: heavier than every earlier session, never in the first session', () => {
  const h = history([
    { squat: ['40w x5', '60x5', '65x5'] },
    { squat: ['70w x5', '65x5', '67.5x5', '67.5x5', '70x3'] },
  ]);
  const prs = L.prSetIds(h.sets);
  const marked = h.sets.filter((s) => prs.has(s.id)).map((s) => `${s.sessionId}:${s.weight}`);
  assert.deepEqual(marked, ['s2:67.5', 's2:70']);
});

test('summarize groups by exercise and picks the top working set', () => {
  const h = history([{ squat: ['60w x5', '100x5', '100x6'], dip: ['0x8'] }]);
  const [squat, dip] = L.summarize(h.sets, 's1');
  assert.equal(squat.working, 2);
  assert.equal(L.fmtSet(squat.top), '100 × 6');
  assert.equal(L.fmtSet(dip.top), 'BW × 8');
});

test('number helpers', () => {
  assert.equal(L.parseNumber('62,5', { decimals: 2 }), 62.5);
  assert.equal(L.parseNumber('abc'), null);
  assert.equal(L.parseNumber('7.6'), 8);
  assert.equal(L.parseNumber('0', { min: 1 }), 1);
  assert.equal(L.stepValue(60, 2.5, 1), 62.5);
  assert.equal(L.stepValue(61, 2.5, 1), 62.5);
  assert.equal(L.stepValue(61, 2.5, -1), 60);
  assert.equal(L.stepValue(60, 2.5, -1), 57.5);
  assert.equal(L.fmtClock(125000), '2:05');
  assert.equal(L.fmtDuration(52 * 60000), '52 min');
  assert.equal(L.fmtDuration(65 * 60000), '1 h 05');
});

// ---- routines ----------------------------------------------------------

const PUSH = { id: 't1', name: 'Push', exercises: ['bench', 'press', 'dip'], createdAt: 1 };
const PULL = { id: 't2', name: 'Pull', exercises: ['row', 'chin', 'curl'], createdAt: 2 };
const LEGS = { id: 't3', name: 'Legs', exercises: ['squat', 'rdl'], createdAt: 3 };
const day = (routine) => Object.fromEntries(routine.exercises.map((id) => [id, ['50x5']]));

test('routines never done are due first, in the order they were made', () => {
  assert.equal(L.dueRoutine([], [], []), null);
  assert.equal(L.dueRoutine([LEGS, PULL, PUSH], [], []), PUSH);
  const h = history([day(PUSH)]);
  assert.equal(L.dueRoutine([LEGS, PULL, PUSH], h.sessions, h.sets), PULL);
});

test('the routine done longest ago is due, also after one was skipped', () => {
  const h = history([day(PULL), day(PUSH), day(LEGS), day(PUSH)]);
  assert.equal(L.dueRoutine([PUSH, PULL, LEGS], h.sessions, h.sets), PULL);
});

test('a workout counts for the routine it was started from, whatever was done', () => {
  const h = history([day(PULL), { lunge: ['20x8'] }]);
  h.sessions[1].routineId = 't1';
  assert.equal(L.dueRoutine([PUSH, PULL], h.sessions, h.sets), PULL);
  // Without that, or once that routine is gone, it looks like neither.
  h.sessions[1].routineId = 'gone';
  assert.equal(L.dueRoutine([PUSH, PULL], h.sessions, h.sets), PUSH);
});

test('routines without exercises and workouts without sets do not count', () => {
  const empty = { id: 't0', name: 'Empty', exercises: [], createdAt: 0 };
  assert.equal(L.dueRoutine([empty], [], []), null);
  const h = history([{}]);
  h.sessions[0].routineId = 't1';
  assert.equal(L.dueRoutine([empty, PUSH, PULL], h.sessions, h.sets), PUSH);
});

test('a plan goes on after the last exercise done, then returns to what was skipped', () => {
  const plan = ['a', 'b', 'c', 'd'];
  assert.deepEqual(L.remainingPlan(plan, []), ['a', 'b', 'c', 'd']);
  assert.deepEqual(L.remainingPlan(plan, ['a']), ['b', 'c', 'd']);
  assert.deepEqual(L.remainingPlan(plan, ['a', 'c']), ['d', 'b'], 'b was skipped');
  assert.deepEqual(L.remainingPlan(plan, ['a', 'c', 'x']), ['d', 'b'], 'an extra exercise');
  assert.deepEqual(L.remainingPlan(plan, ['a', 'b', 'c', 'd']), []);
});

test('Previous and Next walk through a plan, past skipped exercises', () => {
  const at = (done, currentId) =>
    L.neighbours({ done, picked: [], suggested: L.remainingPlan(['a', 'b', 'c', 'd'], done), currentId });
  assert.deepEqual(at(['a'], 'b'), { previousId: 'a', nextId: 'c' });
  assert.deepEqual(at(['a'], 'c'), { previousId: 'b', nextId: 'd' });
  assert.deepEqual(at(['a', 'c'], 'c'), { previousId: 'a', nextId: 'd' });
  assert.deepEqual(at(['a', 'c', 'd'], 'd'), { previousId: 'c', nextId: 'b' });
});

test('swapping keeps the place in the plan and never adds an exercise twice', () => {
  assert.deepEqual(L.swapInPlan(['a', 'b', 'c'], 'b', 'x'), ['a', 'x', 'c']);
  assert.deepEqual(L.swapInPlan(['a', 'b', 'c'], 'b', 'c'), ['a', 'b', 'c']);
});

test('suggestions follow the due routine, and then the plan of the workout', () => {
  const h = history([day(PUSH), {}]);
  const args = { ...h, exercises: [], routines: [PUSH, PULL] };
  assert.deepEqual(L.suggestExercises(args).suggested, PULL.exercises);
  h.sessions[1].plan = ['squat', 'rdl'];
  assert.deepEqual(L.suggestExercises({ ...args, sessionId: 's2' }).suggested, ['squat', 'rdl']);
});

test('a workout started without a routine keeps the automatic suggestions', () => {
  const h = history([day(LEGS), {}]);
  const exercises = LEGS.exercises.map((id) => ({ id, name: id }));
  const out = L.suggestExercises({ ...h, exercises, routines: [PUSH, PULL], sessionId: 's2' });
  assert.deepEqual(out.suggested, LEGS.exercises);
});

test('default routine names skip the ones that are taken', () => {
  assert.equal(L.defaultRoutineName([]), 'Workout A');
  assert.equal(L.defaultRoutineName([{ name: 'Workout A' }, { name: 'Push' }]), 'Workout B');
});
