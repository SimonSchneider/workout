# Workout

A strength workout log that runs entirely in the browser. It works offline,
stores everything on the device, and has no runtime dependencies and no build
step: plain HTML, CSS and JavaScript modules.

## Using it

1. **Start workout**, pick an exercise.
2. Set weight and reps with the big − / + buttons (or tap the number to type), then **Log set**.
3. Repeat. **Finish** when done.

Everything else is inferred:

- **Next set**: prefilled from the same set last time. If you add weight, the following sets repeat the new weight.
- **Warm-up or working set**: guessed from the weight (clearly below last time's working weight, and before the first working set). One tap on *Warm-up* overrides it.
- **Next exercise**: the app works out which routine is due (A/B/A/B → the one you didn't do last) and offers the next exercise as one button.
- **Rest timer**: starts on its own when a set is logged, and beeps/vibrates at the target (adjust with − / + on the timer).
- **PR** badge when a working set is heavier than anything in earlier workouts.
- A workout left open is closed automatically after 4 hours without a set.

Tap any logged set to correct or delete it. *Export backup* / *Import backup*
on the home screen save and restore all data as a JSON file.

Weights are in kg; a weight of 0 is shown as bodyweight (BW).

## Running it

```sh
npm start        # serves the folder on http://localhost:8080 (any static server works)
npm test         # unit tests, Node's built-in test runner
```

To use it on a phone, host the folder on any static host with HTTPS (the
service worker and "Add to Home Screen" need a secure origin). All paths are
relative, so it works from a sub-path such as GitHub Pages.

## Layout

| File | What it does |
| --- | --- |
| `index.html`, `styles.css` | Shell and styling |
| `src/app.js` | Views, navigation, rest timer |
| `src/logic.js` | All inference, as pure functions (tested) |
| `src/store.js` | Record store with the sync surface (tested) |
| `src/idb.js` | IndexedDB persistence adapter |
| `src/dom.js` | Ten-line element helper used instead of a framework |
| `sw.js`, `manifest.webmanifest` | Offline cache and installability |

## Data model and sync

Nothing talks to a server yet, but the data is shaped so that it can.
Everything is a record in one IndexedDB store:

```js
{ id, type, updatedAt, deleted, dirty, ...fields }

session  { startedAt, endedAt }
set      { sessionId, exerciseId, weight, reps, warmup, at }
exercise { name }
```

- **Ids never collide.** Sessions and sets get random UUIDs. Exercise ids come from the name (`ex-bench-press`), so the same exercise created offline on two devices merges into one.
- **Deletes are tombstones** (`deleted: true`), so they can propagate.
- **`dirty`** marks records changed locally and not yet pushed.
- **Conflicts** resolve per record: the latest `updatedAt` wins, and a delete wins a tie.

A sync client needs three store methods, all already implemented and tested:

```js
const batch = store.pending();   // 1. push these to the server
store.markSynced(batch);         // 2. on success (skips records edited mid-push)
store.merge(recordsFromServer);  // 3. apply what the server sent back
```

The server side can be as small as "keep the newest version of each record
per user, return everything changed since cursor X".
