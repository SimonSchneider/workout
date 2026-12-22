// Workout routines: the list, the editor, and the buttons that start one.
//
// Routines are optional. Without any, the app works out by itself what is due
// (suggestFromHistory in logic.js), and all there is to see here is a way to make
// one. Every edit is saved as it is made, so there is nothing to lose by
// leaving. A new routine becomes a record with its first exercise.

import { h } from './dom.js';
import * as L from './logic.js';
import { randomId } from './store.js';

export function createRoutines(app) {
  const { store, go, back, toast } = app;
  const ui = {
    name: null, // { id, text }: name typed for a routine that is no record yet
    picker: null, // { id, groups }: the picker's list, kept still while tapping through it
  };

  const all = () => L.sortRoutines(store.all('routine'));
  const usable = () => all().filter((t) => t.exercises.length);
  const names = (t) => t.exercises.map(app.nameOf).join(' · ');

  /** The routine with this id, or a blank one that can become a record. */
  const load = (id) => store.get(id) ?? { id, name: ui.name?.id === id ? ui.name.text : '', exercises: [] };

  /**
   * Change the exercises of a routine. `change` gets the current list, because
   * the page may be behind: renders wait for a field in use.
   */
  function edit(id, change, extra = []) {
    // Phones can leave a field focused when a button is tapped.
    document.activeElement?.blur();
    const { name, exercises } = load(id);
    store.putAll([
      ...extra,
      {
        type: 'routine',
        id,
        name: L.cleanName(name) || L.defaultRoutineName(all()),
        exercises: change(exercises),
        ...(!store.get(id) && { createdAt: Date.now() }),
      },
    ]);
  }

  const without = (exId) => (list) => list.filter((x) => x !== exId);

  /** Move an exercise one place up (-1) or down (1). */
  const moved = (exId, dir) => (list) => {
    const out = without(exId)(list);
    out.splice(Math.max(0, list.indexOf(exId) + dir), 0, exId);
    return out;
  };

  function rename(id, text) {
    if (!store.get(id)) ui.name = { id, text };
    else if (L.cleanName(text)) store.put('routine', { id, name: L.cleanName(text) });
  }

  function remove(routine) {
    store.remove(routine.id);
    back('#/routines');
    toast(`${routine.name} deleted`, { label: 'Undo', action: () => store.putAll([routine]) });
  }

  /** Open a routine with its name ready to be typed over. */
  function openToName(id) {
    go(`#/routines/${id}`);
    document.querySelector('.routine-name')?.select();
  }

  function saveFrom(session) {
    const id = randomId();
    edit(id, () => L.exerciseOrder(store.all('set'), session.id));
    openToName(id);
  }

  /** Is there a routine already with exactly the exercises of this workout? */
  function has(session) {
    const done = L.exerciseOrder(store.all('set'), session.id).join();
    return all().some((t) => t.exercises.join() === done);
  }

  // ---- starting one ---------------------------------------------------------

  /** What to start instead of the routine that is due: [label, routine or null]. */
  function others() {
    const due = app.dueRoutine();
    if (!due) return [];
    return [
      ...usable()
        .filter((t) => t.id !== due.id)
        .map((t) => [t.name, t]),
      ['No routine', null],
    ];
  }

  /** Below the start button on a phone. */
  function starts() {
    const manage = (text) => h('button', { class: 'link', onclick: () => go('#/routines') }, text);
    if (!all().length) return h('div', { class: 'starts' }, manage('Plan with routines'));
    const list = others();
    return h(
      'div',
      { class: 'starts' },
      list.length ? h('span', { class: 'hint' }, 'Or start') : null,
      list.map(([label, t]) =>
        h('button', { class: 'chip', onclick: () => app.startWorkout(t) }, h('span', { class: 'cut' }, label)),
      ),
      manage('Edit routines'),
    );
  }

  /** Below the start button in the sidebar of wide windows. */
  function otherStarts() {
    const list = others();
    if (!list.length) return null;
    return h(
      'div',
      { class: 'other-starts' },
      list.map(([label, t]) =>
        h(
          'button',
          {
            class: 'text-button cut',
            'data-key': `start:${t?.id ?? ''}`,
            onclick: () => app.startWorkout(t),
          },
          t ? `Start ${label}` : 'Start without routine',
        ),
      ),
    );
  }

  // ---- views ------------------------------------------------------------------

  function listView() {
    const due = app.dueRoutine();
    return h(
      'main',
      { class: 'view routines' },
      app.header({ back, title: 'Routines' }),
      h(
        'p',
        { class: 'hint' },
        'A routine is a list of exercises in the order you do them. The one you did longest ago is offered next.',
      ),
      all().map((t) =>
        h(
          'button',
          { class: 'card', 'data-key': `routine:${t.id}`, onclick: () => go(`#/routines/${t.id}`) },
          h('div', { class: 'card-head' }, h('strong', {}, t.name), t.id === due?.id ? h('span', {}, 'Up next') : null),
          h('div', { class: 'routine-exercises' }, names(t) || 'No exercises yet'),
        ),
      ),
      h('button', { class: 'btn', onclick: () => openToName(randomId()) }, 'New routine'),
      h('p', { class: 'hint' }, 'You can also open a workout you did and save it as a routine.'),
    );
  }

  function editView(id) {
    const routine = load(id);
    const { exercises } = routine;
    const saved = !!store.get(id);

    const tool = (key, text, label, disabled, onclick) =>
      h('button', { class: 'tool', 'data-key': key, 'aria-label': label, disabled, onclick }, text);
    const row = (exId, i) => {
      const name = app.nameOf(exId);
      return h(
        'li',
        {},
        h('span', { class: 'plan-name' }, name),
        tool(`up:${exId}`, '↑', `Move ${name} up`, i === 0, () => edit(id, moved(exId, -1))),
        tool(`down:${exId}`, '↓', `Move ${name} down`, i === exercises.length - 1, () => edit(id, moved(exId, 1))),
        tool(`remove:${exId}`, '×', `Remove ${name}`, false, () => edit(id, without(exId))),
      );
    };

    return h(
      'main',
      { class: 'view routines' },
      app.header({ back: () => back('#/routines'), title: saved ? 'Routine' : 'New routine' }),
      h('input', {
        class: 'search routine-name',
        type: 'text',
        placeholder: 'Name, such as Push',
        'aria-label': 'Routine name',
        autocomplete: 'off',
        maxlength: 60,
        enterkeyhint: 'done',
        value: routine.name,
        'data-key': 'routine-name',
        'data-hold': true,
        oninput: (e) => rename(id, e.target.value),
        onblur: (e) => (e.target.value = load(id).name),
        onkeydown: (e) => e.key === 'Enter' && e.target.blur(),
      }),
      exercises.length ? h('ol', { class: 'plan' }, exercises.map(row)) : null,
      h(
        'button',
        {
          class: 'btn',
          'data-key': 'add',
          onclick: () => {
            ui.picker = null;
            go(`#/routines/${id}/add`);
          },
        },
        'Add exercises',
      ),
      saved
        ? h('button', { class: 'btn ghost danger-text', onclick: () => remove(store.get(id)) }, 'Delete routine')
        : h('p', { class: 'hint' }, 'It is saved once it has an exercise.'),
    );
  }

  function addView(id) {
    const { exercises } = load(id);
    if (ui.picker?.id !== id) ui.picker = { id, groups: groups() };
    const picker = ui.picker;

    const toggle = (name) => {
      const exId = L.exerciseId(name);
      if (exId === 'ex-') return;
      if (!picker.groups.some(([, items]) => items.some((it) => it.id === exId))) {
        picker.groups[0][1].unshift({ id: exId, name: L.cleanName(name) });
      }
      edit(
        id,
        (list) => (list.includes(exId) ? without(exId)(list) : [...list, exId]),
        store.get(exId) ? [] : [{ type: 'exercise', id: exId, name: L.cleanName(name) }],
      );
    };

    return app.exercisePicker({
      title: 'Add exercises',
      action: h('button', { class: 'bar-action', onclick: () => back(`#/routines/${id}`) }, 'Done'),
      back: () => back(`#/routines/${id}`),
      groups: picker.groups,
      onpick: toggle,
      pressed: (exId) => exercises.includes(exId),
      hint: (exId) => {
        const i = exercises.indexOf(exId);
        return i < 0 ? '' : `✓ ${i + 1}`;
      },
    });
  }

  /** Exercises to pick from, last used first. */
  function groups() {
    const { recent, more } = L.suggestExercises({
      sessions: [],
      sets: store.all('set'),
      exercises: store.all('exercise'),
    });
    return [
      ['Your exercises', recent.map((id) => ({ id, name: app.nameOf(id) }))],
      ['More', more.map((name) => ({ id: L.exerciseId(name), name }))],
    ];
  }

  return {
    /** The view for a route, or null if there is no such routine page. */
    view(id, page) {
      if (!id) return listView();
      const record = store.get(id);
      if (record && record.type !== 'routine') return null;
      return page === 'add' ? addView(id) : editView(id);
    },
    starts,
    otherStarts,
    saveFrom,
    has,
  };
}
