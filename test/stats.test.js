import test from 'node:test';
import assert from 'node:assert/strict';
import * as S from '../src/stats.js';

const HOUR = 3600000;
const at = (y, m, d, hour = 18) => new Date(y, m - 1, d, hour).getTime();
// Wednesday 16 December 2026, 20:00
const NOW = at(2026, 12, 16, 20);

let n = 0;
const session = (id, startedAt, hours = 1) => ({ id, startedAt, endedAt: startedAt + hours * HOUR });
const set = (s, exerciseId, weight, reps, extra = {}) => ({
  id: `set${String(++n).padStart(4, '0')}`,
  sessionId: s.id,
  exerciseId,
  weight,
  reps,
  warmup: false,
  at: s.startedAt + ++n,
  ...extra,
});

test('weeks start on Monday, also for a Sunday', () => {
  assert.equal(S.startOfWeek(NOW), at(2026, 12, 14, 0));
  assert.equal(S.startOfWeek(at(2026, 12, 20)), at(2026, 12, 14, 0));
});

test('week summary counts this week and averages the full weeks before it', () => {
  const mon = session('mon', at(2026, 12, 14));
  const w1 = session('w1', at(2026, 12, 7));
  const w1b = session('w1b', at(2026, 12, 9));
  const w2 = session('w2', at(2026, 12, 1));
  const empty = session('empty', at(2026, 12, 15));
  const sets = [
    set(mon, 'squat', 40, 5, { warmup: true }),
    set(mon, 'squat', 100, 5),
    set(w1, 'squat', 100, 5),
    set(w1b, 'squat', 100, 5),
    set(w2, 'squat', 100, 5),
  ];
  assert.deepEqual(S.weekSummary([mon, w1, w1b, w2, empty], sets, NOW), {
    workouts: 1,
    sets: 1,
    time: HOUR,
    usual: 1.5,
  });
});

test('week summary has no usual before the first full week, or without a log', () => {
  const s = session('s', at(2026, 12, 14));
  assert.equal(S.weekSummary([s], [set(s, 'squat', 60, 5)], NOW).usual, null);
  assert.deepEqual(S.weekSummary([], [], NOW), { workouts: 0, sets: 0, time: 0, usual: null });
});

test('calendar ends with the current week and places workouts on their day', () => {
  const a = session('a', at(2026, 12, 8));
  const b = session('b', at(2026, 12, 15));
  const sets = [set(a, 'squat', 60, 5), set(b, 'squat', 62.5, 5), set(b, 'squat', 40, 5, { warmup: true })];
  const weeks = S.calendar([a, b], sets, NOW, 2);
  assert.equal(weeks.length, 2);
  assert.deepEqual(weeks[0][1].sessionIds, ['a']);
  assert.equal(weeks[0][1].records, 0, 'the first workout is the baseline');
  assert.deepEqual(weeks[1][1], { at: at(2026, 12, 15, 0), future: false, sessionIds: ['b'], sets: 1, records: 1 });
  assert.equal(weeks[1][2].future, false, 'today');
  assert.equal(weeks[1][3].future, true, 'tomorrow');
});

test('calendar days stay distinct across clock changes', () => {
  const days = S.calendar([], [], NOW, 53).flat().map((d) => d.at);
  assert.equal(new Set(days).size, 53 * 7);
  assert.ok(days.every((d) => new Date(d).getHours() === 0));
});

test('exercise history: one entry per workout with its best numbers', () => {
  const a = session('a', at(2026, 12, 1));
  const b = session('b', at(2026, 12, 8));
  const sets = [
    set(b, 'squat', 105, 3),
    set(b, 'squat', 100, 8),
    set(a, 'squat', 60, 5, { warmup: true }),
    set(a, 'squat', 100, 5),
    set(a, 'bench', 80, 5),
  ];
  const [first, second] = S.exerciseHistory([a, b], sets, 'squat');
  assert.equal(first.sessionId, 'a');
  assert.equal(first.volume, 500);
  assert.equal(first.record, false);
  assert.equal(second.top.weight, 105);
  assert.equal(Math.round(second.max * 10) / 10, 126.7, '100 x 8 beats 105 x 3');
  assert.equal(second.record, true);
});

test('exercise history leaves out workouts with only warm-ups', () => {
  const a = session('a', at(2026, 12, 1));
  const b = session('b', at(2026, 12, 8));
  const sets = [set(a, 'squat', 100, 5), set(b, 'squat', 50, 5, { warmup: true })];
  assert.deepEqual(S.exerciseHistory([a, b], sets, 'squat').map((e) => e.sessionId), ['a']);
});

test('bodyweight exercises are recognised', () => {
  const a = session('a', at(2026, 12, 1));
  const history = S.exerciseHistory([a], [set(a, 'dip', 0, 8), set(a, 'dip', 0, 11)], 'dip');
  assert.equal(S.isBodyweight(history), true);
  assert.equal(history[0].reps, 11);
});

test('record log: one line per exercise and workout, with the whole gain', () => {
  const a = session('a', at(2026, 12, 1));
  const b = session('b', at(2026, 12, 8));
  const c = session('c', at(2026, 12, 15));
  const sets = [
    set(a, 'squat', 100, 5),
    set(b, 'squat', 102.5, 5),
    set(b, 'squat', 105, 3),
    set(c, 'squat', 100, 5),
    set(c, 'squat', 107.5, 1),
  ];
  assert.deepEqual(
    S.recordLog(sets).map((r) => [r.set.weight, r.gain]),
    [
      [107.5, 2.5],
      [105, 5],
    ],
  );
});

test('sets compare to the same kind of set last time, whatever the warm-ups', () => {
  const w = { warmup: true };
  const previous = [{ id: 'w1', ...w }, { id: 'w2', ...w }, { id: 'a' }, { id: 'b' }];
  const match = S.matchSets([{ ...w }, { warmup: false }, {}, {}], previous);
  assert.deepEqual(match.map((s) => s?.id), ['w1', 'a', 'b', undefined]);
});

test('runs of the same weight are grouped', () => {
  const sets = [[100, 5], [100, 4], [90, 8], [100, 1]].map(([weight, reps]) => ({ weight, reps }));
  assert.deepEqual(S.groupByWeight(sets), [
    { weight: 100, reps: [5, 4] },
    { weight: 90, reps: [8] },
    { weight: 100, reps: [1] },
  ]);
});

test('best by reps counts sets with more reps too, and leaves out what adds nothing', () => {
  const a = session('a', at(2026, 12, 1));
  const sets = [set(a, 'squat', 100, 5), set(a, 'squat', 110, 2), set(a, 'squat', 130, 1, { warmup: true })];
  assert.deepEqual(
    S.bestByReps(sets).map((b) => [b.reps, b.set.weight]),
    [
      [1, 110],
      [5, 100],
    ],
  );
});

test('moving a workout moves its sets, and shortening it keeps them inside', () => {
  const a = session('a', at(2026, 12, 1), 2);
  const sets = [
    set(a, 'squat', 100, 5, { at: a.startedAt + HOUR / 2 }),
    set(a, 'squat', 100, 5, { at: a.startedAt + HOUR }),
    set({ id: 'other', startedAt: 0 }, 'squat', 100, 5),
  ];
  const start = at(2026, 12, 3);
  const moved = S.moveSession(a, sets, start, start + 2 * HOUR);
  assert.equal(moved.length, 3);
  assert.deepEqual([moved[0].startedAt, moved[0].endedAt], [start, start + 2 * HOUR]);
  assert.deepEqual([moved[1].at - start, moved[2].at - start], [HOUR / 2, HOUR]);

  const short = S.moveSession(a, sets, a.startedAt, a.startedAt + HOUR / 2);
  assert.deepEqual([short[1].at - a.startedAt, short[2].at - a.startedAt], [HOUR / 4, HOUR / 2]);
});

test('a set added later goes after the last one of its exercise', () => {
  const a = session('a', 1000);
  const sets = [
    set(a, 'squat', 100, 5, { at: 2000 }),
    set(a, 'bench', 80, 5, { at: 3000 }),
  ];
  assert.equal(S.timeForNewSet(a, sets, 'squat', 9e9), 2001);
  assert.equal(S.timeForNewSet(a, sets, 'row', 9e9), 3001);
  assert.equal(S.timeForNewSet(a, [], 'row', 9e9), 1000);
  assert.equal(S.timeForNewSet({ ...a, endedAt: null }, sets, 'squat', 9e9), 9e9, 'still going: now');
});

test('copying sets keeps the order and stays inside the new workout', () => {
  const a = session('a', 0, 1);
  const b = session('b', 10 * HOUR, 0.5);
  const sets = [set(a, 'bench', 80, 5, { at: 0.9 * HOUR }), set(a, 'squat', 100, 5, { at: 0.1 * HOUR })];
  const copy = S.copySets(a, sets, b);
  assert.deepEqual(copy.map((s) => s.exerciseId), ['squat', 'bench']);
  assert.deepEqual(copy.map((s) => s.at), [10.1 * HOUR, 10.5 * HOUR]);
  assert.ok(copy.every((s) => s.sessionId === 'b' && !('id' in s)));
});

test('ticks are round and enclose the data', () => {
  assert.deepEqual(S.niceTicks(62, 98), [60, 70, 80, 90, 100]);
  assert.deepEqual(S.niceTicks(0, 1), [0, 0.25, 0.5, 0.75, 1]);
  const flat = S.niceTicks(100, 100);
  assert.ok(flat[0] < 100 && flat.at(-1) > 100);
});

test('renaming, merging or deleting an exercise carries over to routines and plans', () => {
  const routines = [
    { id: 't1', exercises: ['a', 'b', 'c'] },
    { id: 't2', exercises: ['c'] },
  ];
  const sessions = [{ id: 's1', plan: ['b', 'c'] }, { id: 's2' }];
  assert.deepEqual(S.replaceInPlans(routines, sessions, 'b', 'x'), [
    { id: 't1', exercises: ['a', 'x', 'c'] },
    { id: 's1', plan: ['x', 'c'] },
  ]);
  assert.deepEqual(S.replaceInPlans(routines, [], 'b', 'a'), [{ id: 't1', exercises: ['a', 'c'] }]);
  assert.deepEqual(S.replaceInPlans(routines, [], 'c'), [
    { id: 't1', exercises: ['a', 'b'] },
    { id: 't2', exercises: [] },
  ]);
});
