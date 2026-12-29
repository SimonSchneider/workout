// The dashboard: an overview, the workouts, and the exercises.
//
// On a phone these are screens beside the log, reached from a tab bar: a list
// opens one exercise, or one workout in the view from app.js. Wide windows get a
// sidebar, lists next to their details, and tables for managing it all.
//
// It has no state of its own beyond what is being looked at. Every change goes
// through the store, which re-renders; `restore` puts focus and scrolling back.

import { h } from './dom.js';
import * as L from './logic.js';
import * as S from './stats.js';
import { hideTip, lineChart, sparkline, withTip } from './charts.js';

const DAY = 86400000;
const RANGES = [
  ['3m', '3 months', 91],
  ['1y', '1 year', 365],
  ['all', 'All time', Infinity],
];

const int = (n) => Math.round(n).toLocaleString();
const kg = (w) => (w > 0 ? `${L.fmtWeight(w)} kg` : 'Bodyweight');
const signed = (n) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${L.fmtWeight(Math.abs(n))}`;
const plural = (n, one, many = `${one}s`) => `${int(n)} ${n === 1 ? one : many}`;
const date = (ts, opts) => new Date(ts).toLocaleDateString(undefined, opts);
const fullDate = (ts) => date(ts, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const shortDate = (ts) => date(ts, { day: 'numeric', month: 'short', year: 'numeric' });
const two = (n) => String(n).padStart(2, '0');
const dateValue = (ts) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
};
const timeValue = (ts) => `${two(new Date(ts).getHours())}:${two(new Date(ts).getMinutes())}`;

/** What date and time fields say, or null if that is no usable past moment. */
function readStart(day, time) {
  const ts = new Date(`${day}T${time}`).getTime();
  return ts > new Date(2000, 0, 1).getTime() && ts <= Date.now() ? ts : null;
}

export function createDashboard(app) {
  const { store, go, toast, wide } = app;
  const ui = {
    range: '1y',
    metric: 'top',
    workoutFilter: '',
    exerciseFilter: '',
    focus: null, // data-key of the element to focus after the next render
  };

  const sessions = () => store.all('session');
  const sets = () => store.all('set');
  const newestFirst = () => [...sessions()].sort((a, b) => b.startedAt - a.startedAt);
  const openWorkout = (id, replace) => go(`#/session/${id}`, replace);
  const openExercise = (id, replace) => go(`#/exercises/${id}`, replace);

  // ---- changes, all undoable ----------------------------------------------

  /** Apply a change and offer to take it back. */
  function change(message, { put = [], remove = [] }) {
    const ids = [...put.map((r) => r.id).filter(Boolean), ...remove];
    const before = ids.map((id) => store.get(id)).filter(Boolean);
    const known = new Set(before.map((r) => r.id));
    const written = store.putAll(put);
    if (remove.length) store.remove(remove);
    const added = written.map((r) => r.id).filter((id) => !known.has(id));
    if (message) {
      toast(message, {
        label: 'Undo',
        action: () => {
          if (added.length) store.remove(added);
          store.putAll(before);
        },
      });
    }
    return written;
  }

  function deleteWorkout(session) {
    const own = L.sessionSets(sets(), session.id).map((s) => s.id);
    change('Workout deleted', { remove: [session.id, ...own] });
  }

  function addSet(session, exerciseId) {
    const last = L.setsOf(sets(), session.id, exerciseId).at(-1);
    const { weight, reps, warmup } =
      last ?? L.suggestSet({ sessions: sessions(), sets: sets(), sessionId: session.id, exerciseId });
    const at = S.timeForNewSet(session, sets(), exerciseId, Date.now());
    const [added] = change(null, {
      put: [{ type: 'set', sessionId: session.id, exerciseId, weight, reps, warmup, at }],
    });
    ui.focus = `${added.id}:weight`;
  }

  function addExercise(session, name) {
    const id = L.exerciseId(name);
    if (id === 'ex-') return;
    if (!store.get(id)) store.put('exercise', { id, name: L.cleanName(name) });
    addSet(session, id);
  }

  /**
   * Exercise ids come from the name, so a new name means a new id and the
   * sets move over. If that id already exists the two become one.
   */
  function renameExercise(id, name) {
    const next = L.exerciseId(name);
    const clean = L.cleanName(name);
    if (next === id) {
      change(null, { put: [{ type: 'exercise', id, name: clean }] });
      return;
    }
    const target = store.get(next);
    const moved = sets()
      .filter((s) => s.exerciseId === id)
      .map((s) => ({ ...s, exerciseId: next }));
    change(target ? `Merged into ${target.name}` : `Renamed to ${clean}`, {
      put: [
        ...(target ? [] : [{ type: 'exercise', id: next, name: clean }]),
        ...moved,
        ...S.replaceInPlans(store.all('routine'), sessions(), id, next),
      ],
      remove: [id],
    });
    app.exerciseRenamed(id, next);
    openExercise(next, true);
  }

  function deleteExercise(id) {
    const own = sets().filter((s) => s.exerciseId === id);
    const name = app.nameOf(id);
    const run = () => {
      // Workouts that consisted of nothing else would be left empty: drop them.
      const touched = new Set(own.map((s) => s.sessionId));
      const kept = new Set(sets().filter((s) => s.exerciseId !== id).map((s) => s.sessionId));
      const emptied = [...touched].filter((sid) => !kept.has(sid) && store.get(sid)?.endedAt);
      change(`${name} deleted`, {
        put: S.replaceInPlans(store.all('routine'), sessions(), id).filter((r) => !emptied.includes(r.id)),
        remove: [id, ...own.map((s) => s.id), ...emptied],
      });
      if (wide()) go('#/exercises', true);
      else app.back('#/exercises');
    };
    if (!own.length) return run();
    app.confirm(`Delete ${name} and its ${plural(own.length, 'set')}?`, 'Delete exercise', run);
  }

  // ---- small pieces -------------------------------------------------------

  function choice(label, options, value, onchange) {
    return h(
      'div',
      { class: 'choice', role: 'group', 'aria-label': label },
      options.map(([key, text]) =>
        h(
          'button',
          { 'aria-pressed': String(key === value), 'data-key': `${label}:${key}`, onclick: () => onchange(key) },
          text,
        ),
      ),
    );
  }

  const rangeChoice = () =>
    choice('Period', RANGES, ui.range, (key) => {
      ui.range = key;
      app.render();
    });
  const rangeStart = () => Date.now() - RANGES.find(([key]) => key === ui.range)[2] * DAY;

  function field(label, input) {
    return h('label', { class: 'field' }, h('span', {}, label), input);
  }

  /** Arrow keys walk through a list of rows and open them as they go. */
  function rowKeys(e) {
    const dir = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    const row = dir && e.target.closest?.('.row');
    if (!row) return;
    const rows = [...e.currentTarget.querySelectorAll('.row')].filter((r) => !r.hidden);
    const next = rows[rows.indexOf(row) + dir];
    if (!next) return;
    e.preventDefault();
    next.focus();
    ui.focus = next.dataset.key;
    go(next.getAttribute('href'), true);
  }

  /** A row that is a real link, so it can also open in a new tab. */
  function rowLink(props, ...children) {
    const { href, ...rest } = props;
    return h(
      'a',
      {
        ...rest,
        href,
        onclick: (e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey) return;
          e.preventDefault();
          go(href);
        },
      },
      children,
    );
  }

  function filterField(label, key) {
    return h('input', {
      class: 'filter',
      type: 'search',
      placeholder: label,
      'aria-label': label,
      autocomplete: 'off',
      'data-key': key,
      value: ui[key],
      oninput: (e) => {
        ui[key] = e.target.value;
        e.target.defaultValue = e.target.value; // not an unsaved edit
        applyFilter(e.target.closest('.list'), ui[key]);
      },
    });
  }

  function applyFilter(list, query) {
    const q = query.trim().toLowerCase();
    let hits = 0;
    for (const group of list.querySelectorAll('.group')) {
      let visible = 0;
      for (const row of group.querySelectorAll('.row')) {
        row.hidden = !row.dataset.text.includes(q);
        if (!row.hidden) visible++;
      }
      group.hidden = !visible;
      hits += visible;
    }
    list.querySelector('.none').hidden = hits > 0;
  }

  // ---- frame ---------------------------------------------------------------

  /** Phone navigation, at the bottom of the home screen and the dashboard. */
  function tabs(name) {
    const tab = (href, text, on) =>
      rowLink({ href, 'aria-current': on ? 'page' : null, 'data-key': `nav:${href}` }, text);
    return h(
      'nav',
      { class: 'tabs', 'aria-label': 'Main' },
      tab('#/', 'Log', !name),
      tab('#/overview', 'Overview', name === 'overview'),
      tab('#/session', 'Workouts', name === 'session'),
      tab('#/exercises', 'Exercises', name === 'exercises'),
    );
  }

  function sidebar(name, active) {
    const link = (href, text, on) =>
      rowLink({ href, class: 'nav-link', 'aria-current': on ? 'page' : null, 'data-key': `nav:${href}` }, text);
    return h(
      'aside',
      { class: 'side' },
      h('div', { class: 'brand' }, h('img', { src: 'icon.svg', alt: '', width: 28, height: 28 }), 'Workout'),
      h(
        'button',
        {
          class: 'button main',
          'data-key': 'start',
          onclick: () => (active ? go('#/workout') : app.startWorkout()),
        },
        active ? 'Resume workout' : app.startLabel(),
      ),
      active
        ? h(
            'button',
            { class: 'text-button discard', 'data-key': 'discard', onclick: () => app.discardWorkout(active) },
            'Discard workout',
          )
        : app.routines.otherStarts(),
      h(
        'nav',
        { 'aria-label': 'Main' },
        link('#/', 'Overview', !name || name === 'overview'),
        link('#/session', 'Workouts', name === 'session'),
        link('#/exercises', 'Exercises', name === 'exercises'),
        link('#/routines', 'Routines', name === 'routines'),
      ),
      h(
        'div',
        { class: 'side-foot' },
        h('div', { class: 'sync', role: 'status' }, app.syncLine()),
        h('button', { class: 'text-button', onclick: app.exportData }, 'Export backup'),
        h('button', { class: 'text-button', onclick: app.importData }, 'Import backup'),
      ),
    );
  }

  // ---- overview -------------------------------------------------------------

  function overview() {
    const now = Date.now();
    const log = newestFirst();
    const all = sets();
    if (!all.length) {
      return h(
        'main',
        { class: 'page' },
        h('h1', {}, 'Nothing logged yet'),
        h(
          'p',
          { class: 'lead' },
          wide()
            ? 'Start a workout here or on your phone, add one you did earlier, or import a backup. ' +
                'Your training calendar and progress on each exercise will build up on this page.'
            : 'Your training calendar and progress on each exercise will build up on this page.',
        ),
        wide() ? h('button', { class: 'button', onclick: logPastWorkout }, 'Add a past workout') : null,
      );
    }

    const week = S.weekSummary(log, all, now);
    const usual = week.usual && Math.round(week.usual * 10) / 10;
    const lead = [
      week.workouts ? `${plural(week.sets, 'working set')} in ${L.fmtDuration(week.time)}.` : '',
      usual ? `You usually train ${usual === 1 ? 'once' : `${usual.toLocaleString()} times`} a week.` : '',
    ];
    return h(
      'main',
      { class: 'page' },
      h('h1', {}, week.workouts ? `${plural(week.workouts, 'workout')} this week` : 'No workouts yet this week'),
      h('p', { class: 'lead' }, lead.filter(Boolean).join(' ')),
      calendarSection(log, all, now),
      h('div', { class: 'columns' }, liftsSection(log, all, now), h('div', {}, nextSection(), recordsSection(all))),
    );
  }

  function calendarSection(log, all, now) {
    // A year on wide windows, otherwise as many weeks as there is room for.
    const weeks = S.calendar(log, all, now, wide() ? 53 : Math.min(53, Math.max(16, Math.floor((innerWidth - 66) / 17))));
    const most = Math.max(1, ...weeks.flat().map((d) => d.sets));
    const level = (d) => (d.records ? 'record' : d.sessionIds.length ? Math.max(1, Math.ceil((d.sets / most) * 3)) : 0);
    const total = weeks.flat().reduce((n, d) => n + d.sessionIds.length, 0);

    const cell = (d) => {
      if (d.future) return h('span', { class: 'day future' });
      if (!d.sessionIds.length) return h('span', { class: 'day' });
      // Mouse shortcuts only: the Workouts list has the same for the keyboard.
      const el = h('a', { class: 'day', 'data-level': level(d), href: `#/session/${d.sessionIds[0]}`, tabindex: '-1' });
      const lines = () => [
        plural(d.sets, 'working set'),
        date(d.at, { weekday: 'long', day: 'numeric', month: 'long' }),
        d.records ? plural(d.records, 'record') : null,
      ];
      return withTip(el, lines, () => openWorkout(d.sessionIds.at(-1)));
    };

    let month = null;
    const labels = weeks.map(([monday], i) => {
      const m = new Date(monday.at).getMonth();
      const fresh = m !== month;
      month = m;
      // The first column is usually the tail of a month: no room for its name.
      const cut = i === 0 && new Date(weeks[2]?.[0].at).getMonth() !== m;
      return h('span', { class: 'month' }, fresh && !cut && i < weeks.length - 1 ? date(monday.at, { month: 'short' }) : '');
    });

    return h(
      'section',
      { class: 'calendar-section' },
      h(
        'div',
        { class: 'section-head' },
        h('h2', {}, 'Training days'),
        h(
          'div',
          { class: 'legend', 'aria-hidden': 'true' },
          'Fewer sets',
          [1, 2, 3].map((n) => h('i', { class: 'day', 'data-level': n })),
          'more',
          h('i', { class: 'day', 'data-level': 'record' }),
          'with a record',
        ),
      ),
      h(
        'div',
        { class: 'calendar', role: 'group', 'aria-label': `${plural(total, 'workout')} in the past ${plural(weeks.length, 'week')}` },
        h('div', { class: 'weekdays', 'aria-hidden': 'true' }, weeks[0].map((d, i) => h('span', {}, i % 2 ? '' : date(d.at, { weekday: 'short' })))),
        h('div', { class: 'months', 'aria-hidden': 'true' }, labels),
        h('div', { class: 'days' }, weeks.flat().map(cell)),
      ),
    );
  }

  /** The number an exercise is followed by: weight, or reps for bodyweight. */
  const measure = (history) => (S.isBodyweight(history) ? (e) => e.reps : (e) => e.top.weight);

  function liftsSection(log, all, now) {
    const from = rangeStart();
    const lifts = allExercises()
      .map((e) => ({ ...e, history: S.exerciseHistory(log, all, e.id) }))
      .map((e) => ({ ...e, part: e.history.filter((p) => p.at >= from) }))
      .filter((e) => e.part.length)
      .sort((a, b) => b.part.length - a.part.length || b.part.at(-1).at - a.part.at(-1).at);
    const first = Math.min(...lifts.map((e) => e.part[0].at));

    const row = (e) => {
      const value = measure(e.history);
      const body = S.isBodyweight(e.history);
      const last = e.part.at(-1);
      const diff = value(last) - value(e.part[0]);
      const change = e.part.length < 2 ? '' : diff ? `${signed(diff)} ${body ? 'reps' : 'kg'}` : 'Same';
      return h(
        'tr',
        { onclick: (ev) => ev.target.closest('a') || openExercise(e.id) },
        h('th', { scope: 'row' }, rowLink({ href: `#/exercises/${e.id}`, 'data-key': `lift:${e.id}` }, e.name)),
        h('td', {}, sparkline(e.part.map((p) => ({ at: p.at, value: value(p) })), { from: first, to: now, record: last.record, width: wide() ? 150 : 72 })),
        h('td', { class: 'num' }, L.fmtSet(last.top)),
        h('td', { class: 'num' }, change),
        h('td', { class: 'quiet end wide' }, L.fmtDay(last.at)),
      );
    };

    return h(
      'section',
      {},
      h('div', { class: 'section-head' }, h('h2', {}, 'Progress'), rangeChoice()),
      lifts.length
        ? h(
            'table',
            { class: 'table lifts' },
            h(
              'thead',
              {},
              h(
                'tr',
                {},
                h('th', { scope: 'col' }, 'Exercise'),
                h('th', { scope: 'col' }, 'Trend'),
                h('th', { scope: 'col', class: 'num' }, 'Top set'),
                h('th', { scope: 'col', class: 'num' }, 'Change'),
                h('th', { scope: 'col', class: 'end wide' }, 'Last done'),
              ),
            ),
            h('tbody', {}, lifts.slice(0, 10).map(row)),
          )
        : h('p', { class: 'quiet' }, 'No workouts in this period.'),
      lifts.length > 10
        ? h('button', { class: 'text-button', onclick: () => go('#/exercises') }, `All ${lifts.length} exercises`)
        : null,
    );
  }

  function nextSection() {
    const active = app.activeSession();
    const { suggested } = app.suggestions(active?.id);
    if (!suggested.length) return null;
    const due = app.dueRoutine();
    const title = active ? 'Still to do' : due ? `Next workout: ${due.name}` : 'Next workout';
    const lastTop = (id) => S.exerciseHistory(sessions(), sets(), id).at(-1)?.top;
    return h(
      'section',
      {},
      h('div', { class: 'section-head' }, h('h2', {}, title)),
      h(
        'ul',
        { class: 'lines' },
        suggested.map((id) =>
          h('li', {}, h('span', {}, app.nameOf(id)), h('span', { class: 'num quiet' }, lastTop(id) ? L.fmtSet(lastTop(id)) : '')),
        ),
      ),
    );
  }

  function recordsSection(all) {
    const records = S.recordLog(all).slice(0, 7);
    if (!records.length) return null;
    return h(
      'section',
      {},
      h('div', { class: 'section-head' }, h('h2', {}, 'Latest records')),
      h(
        'ul',
        { class: 'lines' },
        records.map(({ set, gain }) =>
          h(
            'li',
            {},
            rowLink(
              { href: `#/session/${set.sessionId}` },
              h('span', {}, app.nameOf(set.exerciseId), h('small', {}, L.fmtDay(set.at))),
              h('span', { class: 'num' }, L.fmtSet(set), h('small', {}, `${signed(gain)} kg`)),
            ),
          ),
        ),
      ),
    );
  }

  // ---- workouts --------------------------------------------------------------

  function workouts(id) {
    const log = newestFirst();
    const bySession = S.setsBySession(sets());
    const selected = !wide() ? null : store.get(id)?.type === 'session' ? store.get(id) : log[0];
    const prs = L.prSetIds(sets());

    const row = (session) => {
      const own = bySession.get(session.id) ?? [];
      const names = [...new Set(own.map((s) => s.exerciseId))].map(app.nameOf);
      const facts = [
        plural(S.workingSets(own).length, 'set'),
        S.volume(own) ? `${int(S.volume(own))} kg` : null,
        session.endedAt ? L.fmtDuration(session.endedAt - session.startedAt) : 'In progress',
      ];
      return rowLink(
        {
          href: `#/session/${session.id}`,
          class: 'row',
          'data-key': `row:${session.id}`,
          'data-text': names.join(' ').toLowerCase(),
          'aria-current': session === selected ? 'true' : null,
        },
        h(
          'span',
          { class: 'row-day' },
          h('b', {}, new Date(session.startedAt).getDate()),
          date(session.startedAt, { weekday: 'short' }),
        ),
        h(
          'span',
          { class: 'row-text' },
          h('span', { class: 'row-title' }, names.join(', ') || 'No sets'),
          h('span', { class: 'row-facts' }, facts.filter(Boolean).join(' · ')),
        ),
        own.some((s) => prs.has(s.id)) ? h('span', { class: 'pr-mark' }, 'PR') : null,
      );
    };

    const months = new Map();
    for (const session of log) {
      const key = date(session.startedAt, { month: 'long', year: 'numeric' });
      if (!months.has(key)) months.set(key, []);
      months.get(key).push(session);
    }

    const list = h(
      'section',
      { class: 'list', 'data-scroll': 'workouts', 'aria-label': 'Workouts', onkeydown: rowKeys },
      h(
        'div',
        { class: 'list-head' },
        h(
          'div',
          { class: 'section-head' },
          h('h1', {}, 'Workouts'),
          wide()
            ? h('button', { class: 'button small', 'data-key': 'add-past', onclick: logPastWorkout }, 'Add past workout')
            : null,
        ),
        filterField('Filter by exercise', 'workoutFilter'),
      ),
      [...months].map(([name, items]) =>
        h('div', { class: 'group' }, h('h2', {}, name, h('span', {}, items.length)), items.map(row)),
      ),
      h('p', { class: 'none quiet', hidden: true }, log.length ? 'No workout has that exercise.' : 'No workouts yet.'),
    );
    applyFilter(list, ui.workoutFilter);
    if (!wide()) return h('main', {}, list);
    return h('main', { class: 'split' }, list, selected ? workoutDetail(selected, prs) : h('div'));
  }

  function workoutDetail(session, prs) {
    const own = L.sessionSets(sets(), session.id);
    const groups = L.summarize(own, session.id);
    const open = !session.endedAt;

    return h(
      'section',
      { class: 'detail workout-detail', 'data-scroll': `workout:${session.id}`, 'aria-label': 'Workout' },
      h(
        'div',
        { class: 'detail-head' },
        h('h1', {}, fullDate(session.startedAt)),
        h(
          'div',
          { class: 'actions' },
          open ? h('button', { class: 'button small', onclick: () => go('#/workout') }, 'Open') : null,
          app.canContinue(session)
            ? h('button', { class: 'button small', onclick: () => app.continueWorkout(session) }, 'Continue')
            : null,
          !open && own.length && !app.routines.has(session)
            ? h('button', { class: 'button small', onclick: () => app.routines.saveFrom(session) }, 'Save as routine')
            : null,
          h(
            'button',
            {
              class: 'button small danger',
              onclick: () => {
                const log = newestFirst();
                const i = log.findIndex((s) => s.id === session.id);
                const neighbour = log[i + 1] ?? log[i - 1];
                deleteWorkout(session);
                go(neighbour ? `#/session/${neighbour.id}` : '#/session', true);
              },
            },
            'Delete',
          ),
        ),
      ),
      open
        ? h('p', { class: 'lead' }, `In progress since ${timeValue(session.startedAt)}.`)
        : whenFields(session),
      groups.map((g) => exerciseTable(session, g, prs)),
      addExerciseField(session, !own.length),
    );
  }

  function whenFields(session) {
    const minutes = Math.max(1, Math.round((session.endedAt - session.startedAt) / 60000));
    const day = h('input', { type: 'date', value: dateValue(session.startedAt), max: dateValue(Date.now()), 'data-key': 'when:day' });
    const time = h('input', { type: 'time', value: timeValue(session.startedAt), 'data-key': 'when:time' });
    const length = h('input', { type: 'text', inputmode: 'numeric', class: 'short', value: String(minutes), 'data-key': 'when:length' });

    // On leaving a field, not on change: a date field reports half-typed years.
    const save = () => {
      const fields = [day, time, length];
      if (fields.every((f) => f.value === f.defaultValue)) return;
      const start =
        day.value === day.defaultValue && time.value === time.defaultValue
          ? session.startedAt
          : readStart(day.value, time.value);
      const min = L.parseNumber(length.value, { min: 1, max: 24 * 60 });
      for (const f of fields) if (start === null || min === null) f.value = f.defaultValue;
      if (start === null) return toast('That start time is not in the past');
      if (min === null) return;
      for (const f of fields) f.defaultValue = f.value;
      change('Workout time changed', { put: S.moveSession(session, sets(), start, start + min * 60000) });
    };
    for (const f of [day, time, length]) {
      f.addEventListener('blur', save);
      f.addEventListener('keydown', (e) => e.key === 'Enter' && save());
    }
    return h(
      'div',
      { class: 'when' },
      field('Date', day),
      field('Started', time),
      field('Length', h('span', { class: 'unit' }, length, 'min')),
    );
  }

  function exerciseTable(session, group, prs) {
    const previous = L.previousSets(sessions(), sets(), session.id, group.exerciseId);
    const matches = S.matchSets(group.sets, previous);
    const name = app.nameOf(group.exerciseId);
    const total = S.volume(group.sets);
    let n = 0;
    return h(
      'section',
      { class: 'sets' },
      h(
        'div',
        { class: 'section-head' },
        h('h2', {}, rowLink({ href: `#/exercises/${group.exerciseId}` }, name)),
        total ? h('span', { class: 'quiet num' }, `${int(total)} kg`) : null,
      ),
      h(
        'table',
        { class: 'table edit' },
        h(
          'thead',
          {},
          h(
            'tr',
            {},
            h('th', { scope: 'col' }, 'Set'),
            h('th', { scope: 'col', class: 'num' }, 'kg'),
            h('th', { scope: 'col', class: 'num' }, 'Reps'),
            h('th', { scope: 'col', class: 'mid' }, 'Warm-up'),
            h('th', { scope: 'col' }, 'Last time'),
            h('th', { scope: 'col' }, h('span', { class: 'sr' }, 'Record')),
            h('th', { scope: 'col' }, h('span', { class: 'sr' }, 'Delete')),
          ),
        ),
        h(
          'tbody',
          {},
          group.sets.map((s, i) => setRow(s, s.warmup ? 'W' : String(++n), matches[i], prs.has(s.id))),
        ),
      ),
      h(
        'button',
        { class: 'text-button', 'data-key': `add:${group.exerciseId}`, onclick: () => addSet(session, group.exerciseId) },
        'Add set',
      ),
    );
  }

  function setRow(s, label, previous, record) {
    const put = (fields) => change(null, { put: [{ type: 'set', id: s.id, ...fields }] });
    const cell = (key, text, options, name) => {
      const parse = (v) => (/^\s*bw\s*$/i.test(v) ? 0 : L.parseNumber(v, options));
      return h('input', {
        class: 'cell num',
        type: 'text',
        inputmode: options.decimals ? 'decimal' : 'numeric',
        autocomplete: 'off',
        'aria-label': `${name}, set ${label}`,
        'data-key': `${s.id}:${key}`,
        'data-col': key,
        value: text,
        onfocus: (e) => e.target.select(),
        onchange: (e) => {
          const v = parse(e.target.value);
          e.target.value = v === null ? text : key === 'weight' ? L.fmtWeight(v) : String(v);
          e.target.defaultValue = e.target.value;
          if (v !== null && v !== s[key]) put({ [key]: v });
        },
        onkeydown: cellKeys,
      });
    };
    return h(
      'tr',
      { class: s.warmup ? 'warm' : null },
      h('td', { class: 'set-no' }, label),
      h('td', { class: 'num' }, cell('weight', L.fmtWeight(s.weight), { decimals: 2, max: 999 }, 'Weight')),
      h('td', { class: 'num' }, cell('reps', String(s.reps), { min: 1, max: 999 }, 'Reps')),
      h(
        'td',
        { class: 'mid' },
        h('input', {
          type: 'checkbox',
          checked: !!s.warmup,
          'aria-label': `Warm-up, set ${label}`,
          'data-key': `${s.id}:warmup`,
          onchange: (e) => put({ warmup: e.target.checked }),
        }),
      ),
      h('td', { class: 'quiet num-left' }, previous ? L.fmtSet(previous) : ''),
      h('td', {}, record ? h('span', { class: 'pr-mark' }, 'PR') : null),
      h(
        'td',
        { class: 'end' },
        h(
          'button',
          {
            class: 'remove',
            'aria-label': `Delete set ${label}`,
            title: 'Delete set',
            onclick: () => change('Set deleted', { remove: [s.id] }),
          },
          '×',
        ),
      ),
    );
  }

  /** Up, Down and Enter move between sets, like in a spreadsheet. */
  function cellKeys(e) {
    const dir = { ArrowDown: 1, Enter: 1, ArrowUp: -1 }[e.key];
    if (e.key === 'Escape') {
      e.target.value = e.target.defaultValue;
      return e.target.select();
    }
    if (!dir) return;
    e.preventDefault();
    const cells = [...e.target.closest('.detail').querySelectorAll(`[data-col="${e.target.dataset.col}"]`)];
    const next = cells[cells.indexOf(e.target) + dir];
    if (next) next.focus();
    else e.target.blur();
  }

  function exerciseOptions(id) {
    const known = allExercises().map((e) => e.name);
    const names = [...known, ...L.DEFAULT_EXERCISES.filter((n) => !store.get(L.exerciseId(n)))];
    return h('datalist', { id }, names.map((value) => h('option', { value })));
  }

  function addExerciseField(session, first) {
    const input = h('input', {
      type: 'text',
      list: 'exercise-names',
      placeholder: 'Exercise name',
      'aria-label': 'Exercise to add',
      autocomplete: 'off',
      'data-key': 'add-exercise',
    });
    return h(
      'form',
      {
        class: 'add-exercise',
        onsubmit: (e) => {
          e.preventDefault();
          const name = input.value;
          input.value = '';
          if (name.trim()) addExercise(session, name);
        },
      },
      first ? h('p', { class: 'quiet' }, 'No sets here yet. Add the first exercise:') : null,
      input,
      h('button', { class: 'button small' }, 'Add exercise'),
      exerciseOptions('exercise-names'),
    );
  }

  function logPastWorkout() {
    const yesterday = S.addDays(Date.now(), -1);
    const recent = newestFirst().filter((s) => s.endedAt).slice(0, 12);
    const day = h('input', { type: 'date', value: dateValue(yesterday), max: dateValue(Date.now()), required: true });
    const time = h('input', { type: 'time', value: '18:00', required: true });
    const length = h('input', { type: 'text', inputmode: 'numeric', class: 'short', value: '60' });
    const bySession = S.setsBySession(sets());
    const source = h(
      'select',
      {},
      h('option', { value: '' }, 'Empty'),
      recent.map((s) => {
        const names = [...new Set((bySession.get(s.id) ?? []).map((x) => x.exerciseId))].map(app.nameOf);
        return h('option', { value: s.id }, `${L.fmtDay(s.startedAt)}: ${names.join(', ')}`);
      }),
    );
    const problem = h('p', { class: 'problem', role: 'alert', hidden: true }, 'Pick a start time in the past.');
    const dlg = app.sheet(
      h('h2', {}, 'Add past workout'),
      h(
        'form',
        {
          class: 'form',
          onsubmit: (e) => {
            e.preventDefault();
            const startedAt = readStart(day.value, time.value);
            problem.hidden = startedAt !== null;
            if (startedAt === null) return;
            const minutes = L.parseNumber(length.value, { min: 1, max: 24 * 60 }) ?? 60;
            dlg.close();
            const [session] = store.putAll([{ type: 'session', startedAt, endedAt: startedAt + minutes * 60000 }]);
            const from = store.get(source.value);
            if (from) store.putAll(S.copySets(from, sets(), session).map((s) => ({ ...s, type: 'set' })));
            else ui.focus = 'add-exercise';
            openWorkout(session.id);
          },
        },
        h('div', { class: 'when' }, field('Date', day), field('Started', time), field('Length', h('span', { class: 'unit' }, length, 'min'))),
        field('Copy sets from', source),
        problem,
        h(
          'div',
          { class: 'form-actions' },
          h('button', { type: 'button', class: 'button', onclick: () => dlg.close() }, 'Cancel'),
          h('button', { class: 'button main' }, 'Add workout'),
        ),
      ),
    );
  }

  // ---- exercises ---------------------------------------------------------------

  /**
   * Every exercise, including ones that only exist through their sets: another
   * device may have logged under a name that was changed here.
   */
  function allExercises() {
    const ids = new Set([...store.all('exercise').map((e) => e.id), ...sets().map((s) => s.exerciseId)]);
    return [...ids].map((id) => ({ id, name: app.nameOf(id) }));
  }

  function exercises(id) {
    const log = newestFirst();
    const latest = new Map();
    for (const e of allExercises()) latest.set(e.id, { ...e, history: S.exerciseHistory(log, sets(), e.id) });
    const items = [...latest.values()].sort(
      (a, b) => b.history.length - a.history.length || a.name.localeCompare(b.name),
    );
    if (!wide() && latest.has(id)) return h('main', {}, exerciseDetail(latest.get(id)));
    const selected = wide() ? (latest.get(id) ?? items[0]) : null;

    const row = (e) => {
      const last = e.history.at(-1);
      return rowLink(
        {
          href: `#/exercises/${e.id}`,
          class: 'row',
          'data-key': `row:${e.id}`,
          'data-text': e.name.toLowerCase(),
          'aria-current': e === selected ? 'true' : null,
        },
        h(
          'span',
          { class: 'row-text' },
          h('span', { class: 'row-title' }, e.name),
          h('span', { class: 'row-facts' }, last ? `${plural(e.history.length, 'workout')} · ${L.fmtDay(last.at)}` : 'Never done'),
        ),
        last ? h('span', { class: 'row-value num' }, L.fmtSet(last.top)) : null,
      );
    };

    const list = h(
      'section',
      { class: 'list', 'data-scroll': 'exercises', 'aria-label': 'Exercises', onkeydown: rowKeys },
      h(
        'div',
        { class: 'list-head' },
        h('div', { class: 'section-head' }, h('h1', {}, 'Exercises')),
        filterField('Filter by name', 'exerciseFilter'),
      ),
      h('div', { class: 'group' }, items.map(row)),
      h('p', { class: 'none quiet', hidden: true }, items.length ? 'No exercise with that name.' : 'Exercises show up here once you log them.'),
    );
    applyFilter(list, ui.exerciseFilter);
    if (!wide()) return h('main', {}, list);
    return h('main', { class: 'split' }, list, selected ? exerciseDetail(selected) : h('div'));
  }

  function exerciseDetail({ id, name, history }) {
    const best = history.length
      ? history.map((e) => e.top).reduce((a, b) => (b.weight > a.weight || (b.weight === a.weight && b.reps > a.reps) ? b : a))
      : null;
    return h(
      'section',
      { class: 'detail', 'data-scroll': `exercise:${id}`, 'aria-label': name },
      h(
        'div',
        { class: 'detail-head' },
        wide()
          ? null
          : h('button', { class: 'icon-btn', 'aria-label': 'Back', onclick: () => app.back('#/exercises') }, '‹'),
        h('h1', {}, name),
        h(
          'div',
          { class: 'actions' },
          h('button', { class: 'button small', onclick: () => renameDialog(id, name) }, 'Rename or merge'),
          h('button', { class: 'button small danger', onclick: () => deleteExercise(id) }, 'Delete'),
        ),
      ),
      best
        ? [
            h(
              'p',
              { class: 'lead' },
              `${plural(history.length, 'workout')} since ${shortDate(history[0].at)}. Best set ${L.fmtSet(best).replaceAll(' ', '\u00a0')}, ${shortDate(best.at)}.`,
            ),
            progress(history),
            h('div', { class: 'columns' }, historyTable(history), repTable(history)),
          ]
        : h('p', { class: 'lead' }, 'No working sets logged for this exercise yet.'),
    );
  }

  function progress(history) {
    const body = S.isBodyweight(history);
    const metrics = body
      ? { top: ['Most reps', (e) => e.reps, (v) => plural(v, 'rep')] }
      : {
          top: ['Top set', (e) => e.top.weight, kg],
          max: ['Estimated 1RM', (e) => e.max, (v) => `${int(v)} kg`],
          volume: ['Volume', (e) => e.volume, (v) => `${int(v)} kg`],
        };
    const metric = metrics[ui.metric] ? ui.metric : 'top';
    const [label, value, fmt] = metrics[metric];
    const part = history.filter((e) => e.at >= rangeStart());
    const points = part.map((e) => ({
      at: e.at,
      value: value(e),
      record: e.record,
      sessionId: e.sessionId,
      lines: [
        metric === 'top' && !body ? `${L.fmtSet(e.top)}` : fmt(value(e)),
        date(e.at, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }),
        e.record ? 'Record' : null,
      ],
    }));
    return h(
      'section',
      { class: 'progress' },
      h(
        'div',
        { class: 'section-head' },
        body
          ? h('h2', {}, label)
          : choice('Measure', Object.entries(metrics).map(([key, [text]]) => [key, text]), metric, (key) => {
              ui.metric = key;
              app.render();
            }),
        rangeChoice(),
      ),
      points.length
        ? lineChart({
            points,
            label: `${label} per workout, from ${fmt(points[0].value)} to ${fmt(points.at(-1).value)}. The history table below has every value.`,
            fmt: (v) => v.toLocaleString(),
            height: wide() ? 260 : 200,
            onpick: (p) => openWorkout(p.sessionId),
          })
        : h('p', { class: 'quiet chart-empty' }, 'Not done in this period.'),
      points.some((p) => p.record)
        ? h('p', { class: 'chart-note quiet' }, h('i', { class: 'record-dot' }), 'Heavier than ever before')
        : null,
    );
  }

  function historyTable(history) {
    const body = S.isBodyweight(history);
    return h(
      'section',
      {},
      h('div', { class: 'section-head' }, h('h2', {}, 'History')),
      h(
        'table',
        { class: 'table history' },
        h(
          'thead',
          {},
          h(
            'tr',
            {},
            h('th', { scope: 'col' }, 'Date'),
            h('th', { scope: 'col' }, 'Working sets'),
            body ? null : h('th', { scope: 'col', class: 'num' }, 'Est. 1RM'),
            body ? null : h('th', { scope: 'col', class: 'num wide' }, 'Volume'),
          ),
        ),
        h(
          'tbody',
          {},
          [...history].reverse().map((e) =>
            h(
              'tr',
              { onclick: (ev) => ev.target.closest('a') || openWorkout(e.sessionId) },
              h('th', { scope: 'row' }, rowLink({ href: `#/session/${e.sessionId}` }, shortDate(e.at))),
              h(
                'td',
                { class: 'num-left' },
                h(
                  'span',
                  { class: 'set-list' },
                  S.groupByWeight(S.workingSets(e.sets)).map((g) =>
                    h('span', {}, `${L.fmtWeight(g.weight)} × ${g.reps.join(', ')}`),
                  ),
                ),
                e.record ? h('span', { class: 'pr-mark' }, 'PR') : null,
              ),
              body ? null : h('td', { class: 'num' }, int(e.max)),
              body ? null : h('td', { class: 'num wide' }, int(e.volume)),
            ),
          ),
        ),
      ),
    );
  }

  function repTable(history) {
    const bests = S.bestByReps(history.flatMap((e) => e.sets));
    if (!bests.length) return null;
    return h(
      'section',
      {},
      h('div', { class: 'section-head' }, h('h2', {}, 'Heaviest by reps')),
      h(
        'ul',
        { class: 'lines' },
        bests.map(({ reps, set }) =>
          h(
            'li',
            {},
            rowLink(
              { href: `#/session/${set.sessionId}` },
              h('span', {}, reps === 1 ? 'Any reps' : `${reps} or more`, h('small', {}, shortDate(set.at))),
              h('span', { class: 'num' }, kg(set.weight)),
            ),
          ),
        ),
      ),
    );
  }

  function renameDialog(id, name) {
    const count = sets().filter((s) => s.exerciseId === id).length;
    const note = h('p', { class: 'quiet' });
    const button = h('button', { class: 'button main' }, 'Rename');
    const input = h('input', { type: 'text', value: name, list: 'rename-names', autocomplete: 'off', 'aria-label': 'Name' });
    const check = () => {
      const next = L.exerciseId(input.value);
      const other = next !== id && store.get(next);
      note.textContent = other
        ? `${other.name} already exists. ${count === 1 ? 'The set' : `All ${plural(count, 'set')}`} of ${name} will move into it.`
        : 'To merge two exercises, enter the name of the one to keep.';
      button.textContent = other ? 'Merge' : 'Rename';
      button.disabled = next === 'ex-' || L.cleanName(input.value) === name;
    };
    input.addEventListener('input', check);
    check();
    const dlg = app.sheet(
      h('h2', {}, `Rename ${name}`),
      h(
        'form',
        {
          class: 'form',
          onsubmit: (e) => {
            e.preventDefault();
            dlg.close();
            renameExercise(id, input.value);
          },
        },
        field('Name', input),
        exerciseOptions('rename-names'),
        note,
        h(
          'div',
          { class: 'form-actions' },
          h('button', { type: 'button', class: 'button', onclick: () => dlg.close() }, 'Cancel'),
          button,
        ),
      ),
    );
    input.select();
  }

  // ---- rendering -----------------------------------------------------------------

  /** Put scrolling and focus back after the page was rebuilt. */
  function remember(root) {
    const scrolls = new Map([...root.querySelectorAll('[data-scroll]')].map((el) => [el.dataset.scroll, el.scrollTop]));
    const focused = root.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    return () => {
      for (const el of root.querySelectorAll('[data-scroll]')) el.scrollTop = scrolls.get(el.dataset.scroll) ?? 0;
      const key = ui.focus ?? focused;
      ui.focus = null;
      const target = key && [...root.querySelectorAll('[data-key]')].find((el) => el.dataset.key === key);
      target?.focus({ preventScroll: key === focused });
      root.querySelector('.row[aria-current]')?.scrollIntoView({ block: 'nearest' });
    };
  }

  return {
    /**
     * Rebuild the page for a route. `live` is the view of a running workout,
     * shown next to the sidebar in wide windows.
     */
    show(root, name, arg, { live, active }) {
      hideTip();
      const restore = remember(root);
      const view = live ?? (name === 'session' ? workouts(arg) : name === 'exercises' ? exercises(arg) : overview());
      root.replaceChildren(h('div', { class: 'dash' }, wide() ? sidebar(name, active) : null, view, wide() ? null : tabs(name)));
      restore();
    },

    tabs,

    /**
     * Is there a half-typed value in a field that a render would throw away?
     * A field with data-hold saves while typing, so it counts while in use.
     */
    typing(root) {
      const el = document.activeElement;
      if (!root.contains(el) || el.tagName !== 'INPUT' || el.type === 'checkbox') return false;
      return 'hold' in el.dataset || el.value !== el.defaultValue;
    },
  };
}
