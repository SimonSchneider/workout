# Workout

A strength workout log that runs entirely in the browser. It works offline,
stores everything on the device, and has no runtime dependencies and no build
step: plain HTML, CSS and JavaScript modules.

An optional Go server keeps several devices in step. It is one binary with
the web app compiled in, a SQLite file for storage, and sign-in with passkeys
or through any OpenID Connect provider. Its only dependency is the SQLite
driver. If you have no server, [it runs on Cloudflare](#running-it-on-cloudflare)
too, database included.

## Using it

1. **Start workout**, pick an exercise.
2. Set weight and reps with the big − / + buttons (or tap the number to type), then **Log set**.
3. Repeat. **Finish** when done.

Everything else is inferred:

- **Next set**: prefilled from the same set last time. If you add weight, the following sets repeat the new weight.
- **Warm-up or working set**: guessed from the weight (clearly below last time's working weight, and before the first working set). One tap on *Warm-up* overrides it.
- **Next exercise**: the app figures out which workout is due (A/B/A/B → the one you didn't do last) and offers the next exercise as one button.
- **Alternating exercises** (squats with rows in between): *Previous* and *Next* below *Log set* switch between neighbouring exercises. Each keeps its own sets, and the weight and reps you had dialled in.
- **Your own plan**, if you want one: see *Routines* below.
- **Rest timer**: starts on its own when a set is logged, and beeps/vibrates at the target (adjust with − / + on the timer).
- **PR** badge when a working set is heavier than anything in earlier workouts.
- Started one by mistake? **Discard workout** under *Resume workout* throws it away. It asks first if sets are logged, and can be undone for ten seconds.
- A workout left open is closed automatically after 4 hours without a set.

Tap any logged set to correct or delete it. *Export backup* / *Import backup*
on the home screen save and restore all data as a JSON file.

### Routines

Working out what is due from past workouts needs a few of them to go by. If
you would rather say it yourself, make routines: a name and a list of
exercises in order, such as Push, Pull and Legs.

- Make one from scratch (*Plan with routines* below the start button, or *Routines* in the sidebar), or open a workout you did and pick *Save as routine*.
- The start button offers the routine you did longest ago, beginning with those you never did, in the order you made them. Any other one, or none, is one tap away below it.
- During the workout, **Next** walks through the routine. Tap it without logging a set to skip an exercise; skipped ones are offered again at the end. *Change* on an exercise you have not started does another one in its place, just for today. *Other exercise* adds one.
- Workouts started without a routine count for the one they look most like.

Without routines, nothing changes.

### Dashboard

Next to the log there are three more screens, in the tab bar on a phone and in
the sidebar on a computer:

- **Overview**: this week, training days, progress per exercise, what is next, and the latest records.
- **Workouts**: every workout, filtered by exercise if you like.
- **Exercises**: top set, estimated one-rep max (Epley) and volume over time, full history, and the heaviest set by reps. Exercises can be renamed, merged (rename one to the other's name) and deleted.

On a phone the app still opens on the log, and a workout's sets are corrected
by tapping them. Tap a training day or a point in a chart to see what it is,
and tap it again to open that workout.

Windows of 1000 px and wider start on the overview and add what needs the room:

- Sets in editable tables. Up, Down and Enter move between sets; type `BW` or 0 for bodyweight.
- Changing a workout's date, start or length.
- Adding a workout you did earlier, optionally with the sets of a recent one.

Deletes, merges and moved workouts can be undone for ten seconds. Lime marks the
main action and records, nothing else.

Weights are in kg; a weight of 0 is shown as bodyweight (BW).

When the app is served by the Go server, the home screen also shows
*Sign in to sync*. Once signed in, changes are sent a moment after you make
them and fetched whenever the app is opened. Without a connection the app
works as usual and catches up later.

On a phone the home screen appears at once when the app is opened: it is kept
as it was last seen, and shown until the app has loaded.

## Running it

```sh
npm start        # serves the folder on http://localhost:8080 (any static server works)
npm test         # unit tests, Node's built-in test runner
```

To use it on a phone, host the folder on any static host with HTTPS (the
service worker and "Add to Home Screen" need a secure origin). All paths are
relative, so it works from a sub-path such as GitHub Pages.

## Running the server

```sh
go build ./cmd/workout   # one binary, web app included (Go 1.26+)
go test ./...
```

It is configured with environment variables:

| Variable | Meaning |
| --- | --- |
| `WORKOUT_URL` | Public address, e.g. `https://workout.example.com` (required) |
| `WORKOUT_OIDC_ISSUER` | Issuer URL of your OpenID Connect provider (required without passkeys) |
| `WORKOUT_OIDC_CLIENT_ID` | Client id registered there (required without passkeys) |
| `WORKOUT_OIDC_CLIENT_SECRET` | Client secret; leave empty for a public client (PKCE only) |
| `WORKOUT_PASSKEYS` | `on` to let people sign in with [passkeys](#passkeys), default `off` |
| `WORKOUT_SIGNUP` | Who can create an account with a passkey: `open` for anyone who finds the address (default), or `invite` |
| `WORKOUT_ADDR` | Listen address, default `:8080` |
| `WORKOUT_DB` | Database file, default `workout.db` |

At the provider (Pocket ID, Authelia, Keycloak, Google, ...) register
`<WORKOUT_URL>/auth/callback` as the redirect URI. Put the server behind a
reverse proxy that provides HTTPS.

Everyone the provider lets through gets their own, separate account, so
limit who may use the client at the provider.

### Passkeys

With `WORKOUT_PASSKEYS=on` people sign in with their face, finger or screen
lock, and no provider is needed. Anyone who finds the address can create an
account, in the app under *Sign in to sync*. Everyone's workouts stay separate.

- **Another device** often has the passkey already, as Apple, Google and password managers copy them. If not, make a link under *Account*, *Sign in on another device*.
- **To keep strangers out**, create your own account first and then set `WORKOUT_SIGNUP=invite`. New accounts then need an invitation, which only the first account can make, also under *Account*. Accounts that exist keep working.
- **Lost every passkey?** `workout recover NAME` prints a link that lets whoever opens it into that account and add a new one.
- **Keep the address.** Passkeys belong to the host name in `WORKOUT_URL` and stop working if it changes. It needs HTTPS, and an IP address doesn't work.
- **With a provider as well**, people who sign in through it can add a passkey to the same account. It keeps working if you block them at the provider.

### Backup and restore

```sh
WORKOUT_DB=/path/to/workout.db ./workout backup workout-backup.db
```

This writes everything in the database to one file, and is safe while the
server is running. An existing file of that name is replaced once the new
backup is complete. Keep backups private: they hold everyone's workouts and
sign-ins.

Do not copy `workout.db` itself while the server runs. Recent workouts can
still be in `workout.db-wal` next to it, and the copy would lack them.

To restore, or to move all accounts to another host:

1. Stop the server.
2. Delete `workout.db-wal` and `workout.db-shm` if they exist. They belong to the old database and can damage the restored one.
3. Copy the backup to `workout.db` (or wherever `WORKOUT_DB` points). The user the server runs as must be able to read and write it.
4. Start the server.

A restored server counts as a new one, so each device sends it all of its
records at the next sync. Workouts logged after the backup come back that way,
as long as a device still has them.

That is a copy of the whole server, for whoever runs it.

### Automatic backups of your own workouts

Anyone with an account can have a program download their workouts, wherever
the server runs. Under *Account*, *Automatic backups*, create a token. Then:

```sh
curl --fail -H "Authorization: Bearer $TOKEN" https://workout.example.com/api/backup -o workout.json
```

The file is the same as from *Export backup*: every record of that account as
JSON. *Import backup* reads it, on any server and in any account. The newest
version of each record wins, so importing does not undo later changes.

A token can only do this. It works until it is removed, also under *Account*.
The file has no passkeys, and nothing of other accounts.

### Docker

```sh
docker build -t workout .
docker run -d --name workout -p 8080:8080 -v workout-data:/data \
  -e WORKOUT_URL=https://workout.example.com \
  -e WORKOUT_OIDC_ISSUER=https://id.example.com \
  -e WORKOUT_OIDC_CLIENT_ID=... \
  workout
```

Every push to `main` also runs the tests and, if they pass, builds this image
for amd64 and arm64 and publishes it as `ghcr.io/simonschneider/workout`,
tagged `latest` and with the commit id (`.github/workflows/image.yml`). Pull
requests run the tests without publishing.

The image is empty apart from the server binary and a list of root
certificates (about 11 MB), so there is no operating system in it to keep
patched. It runs as user 65532 and keeps the database in `/data`: a named
volume works as is, a host directory must be writable by that user. If your
sign-in provider uses a certificate from a private authority, mount that
authority's certificate and point `SSL_CERT_FILE` at it.

To back up the running container, write the backup to the volume and copy it
out:

```sh
docker exec workout /workout backup /data/backup.db
docker cp workout:/data/backup.db workout-backup.db
```

To restore `workout-backup.db` from the current folder (the image has no shell,
so a small one is borrowed to put the file in place):

```sh
docker stop workout
docker run --rm -v workout-data:/data -v "$PWD":/backup:ro busybox sh -c '
  rm -f /data/workout.db-wal /data/workout.db-shm &&
  cp /backup/workout-backup.db /data/workout.db &&
  chown 65532:65532 /data/workout.db'
docker start workout
```

## Running it on Cloudflare

The same server also runs on [Cloudflare Workers](https://workers.cloudflare.com),
compiled to WebAssembly, with its database in a Durable Object. One person's or
a family's use should fit in the free plan.

No terminal is needed:

1. In Cloudflare, open [Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages). The address will be `https://workout.<your subdomain>.workers.dev`. To change the subdomain, do it now: passkeys stop working if the address changes.
2. Choose *Create application*, then GitHub, and pick this repository (or your fork). Set:

   | | |
   | --- | --- |
   | Project name | `workout` |
   | Build command | `npm run build` |
   | Deploy command | `npx wrangler deploy` |
   | Path, under *Advanced settings* | `/cloudflare` |

   Leave preview builds off, and press *Deploy*.
3. Open the address, choose *Sign in to sync*, and create your account.
4. On an iPhone, add it to the home screen from Safari's share menu. The installed app keeps its own data, so sign in once more there.

From then on Cloudflare builds and deploys every change to `main`. It does not
wait for the tests on GitHub.

With a terminal, Go and Node 22 or newer, this does the same:

```sh
cd cloudflare
npm ci
npm run build
npx wrangler login
npx wrangler deploy
```

- **Bringing your workouts along:** in the old app choose *Export backup*, and in the new one, once signed in, *Import backup*. Do this once per person.
- **Settings** are the variables above, except `WORKOUT_ADDR` and `WORKOUT_DB`. Change them in the dashboard; they stay when a new version is deployed. Passkeys are on by default, unless you set up a provider.
- **Anyone can create an account**, and what they store counts towards your Cloudflare plan. On the free plan, syncing stops for everybody until the next day if the daily limit is used up; the app itself keeps working. See [passkeys](#passkeys) for how to close it.
- **Your own domain:** set it up before anyone opens the app, or set `WORKOUT_URL` to it before anyone creates a passkey. Otherwise the first address that is opened is the one that's kept.
- **Moving an address that is already in use** to Cloudflare: with the same provider as before, devices fill the new database by themselves. With passkeys you get a new account, so export first on every device and import after signing in.
- **Lost every passkey?** Set `WORKOUT_RECOVER` to the person's name and open the app. The link is then in the Worker's logs. Remove the setting afterwards, as it makes a new link every time the server starts.
- **Backups:** Cloudflare can take the database back to any moment in the last 30 days, but there is no `backup` command. [Automatic backups](#automatic-backups-of-your-own-workouts) work here too, for each account.

`npm run check` in `cloudflare/` runs the built Worker locally and tries
signing in and syncing. `npm run dev` leaves it running to try by hand.

## Trying it without a real provider

To try sign-in locally, `tools/fake-oidc.js` signs
everyone in as one made-up user:

```sh
node tools/fake-oidc.js &
WORKOUT_ADDR=:8081 WORKOUT_URL=http://localhost:8081 \
  WORKOUT_OIDC_ISSUER=http://localhost:8082 WORKOUT_OIDC_CLIENT_ID=workout \
  go run ./cmd/workout
```

## Layout

| File | What it does |
| --- | --- |
| `index.html`, `styles.css` | Shell and styling |
| `dashboard.css` | Styling of the dashboard, on top of `styles.css`: phones first, then wide windows |
| `src/app.js` | Phone views, navigation, rest timer |
| `src/dashboard.js` | Dashboard: overview, workouts, exercises |
| `src/routines.js` | Routines: list, editor, and the buttons that start one |
| `src/charts.js` | Line chart, sparkline and tooltip, as plain SVG |
| `src/stats.js` | Numbers and multi-record edits behind the dashboard, as pure functions (tested) |
| `src/logic.js` | All inference, as pure functions (tested) |
| `src/store.js` | Record store with the sync surface (tested) |
| `src/idb.js` | IndexedDB persistence adapter |
| `src/sync.js` | Sync client: push pending records, pull changes (tested) |
| `src/accounts.js` | Which account this device's workouts belong to (tested) |
| `src/dom.js` | Ten-line element helper used instead of a framework |
| `sw.js`, `manifest.webmanifest` | Offline cache and installability |
| `web.go` | Embeds the files above into the Go binary |
| `cmd/workout/` | The server: static files, sign-in, `POST /api/sync`, `GET /api/backup`, SQLite, backup. Files ending in `_js.go` are for Cloudflare, `native.go` and `main.go` for everywhere else |
| `cmd/workout/auth.html`, `auth.js` | The sign-in and account pages |
| `internal/passkey/` | Checks what browsers answer about passkeys |
| `cloudflare/` | Runs the server in a Durable Object, and checks that it works |
| `tools/serve.js`, `tools/fake-oidc.js` | Development only: static server, stand-in sign-in provider |

## Data model and sync

The app never needs the server, and the data is shaped so that syncing is
cheap. Everything is a record in one IndexedDB store:

```js
{ id, type, updatedAt, deleted, dirty, ...fields }

session  { startedAt, endedAt, routineId?, plan? }
set      { sessionId, exerciseId, weight, reps, warmup, at }
exercise { name }
routine { name, exercises, createdAt }
```

`exercises` and `plan` are lists of exercise ids. A workout started from a
routine gets a copy of its list as `plan`, so swapping an exercise during the
workout leaves the routine alone, and editing the routine leaves the workout
alone.

- **Ids never collide.** Sessions and sets get random UUIDs. Exercise ids come from the name (`ex-bench-press`), so the same exercise created offline on two devices merges into one.
- **Deletes are tombstones** (`deleted: true`), so they can propagate.
- **`dirty`** marks records changed locally and not yet pushed.
- **Conflicts** resolve per record: the latest `updatedAt` wins, and a delete wins a tie. The server applies the same rule.

The whole sync API is one call, used by `src/sync.js`:

```
POST /api/sync   { scope, cursor, records }  ->  { scope, account, cursor, records, more }
```

The client sends its dirty records and the cursor from last time. The server
keeps the newest version of each record per user, numbers every accepted
write, and answers with everything numbered after the cursor.

`scope` names one database and one user, and `account` names the person
whichever database it is. If the scope is not what the device last synced
with, the server answers 409 with the right scope and account. On the first
sync, or for the same account on a server set up afresh, the device starts
over: it sends all of its records and pulls everything. So an empty server is
filled from the device.

### Several accounts on one device

If it is another account, nothing is sent. Each account has an IndexedDB
database of its own on the device, and the app reloads into the one of whoever
signed in:

- The first account to sign in takes over the workouts logged before that.
- Any later account sees only its own workouts.
- The other account's workouts stay on the device, including changes not yet
  synced, and are back when that account signs in again.
- After signing out, the last account's workouts stay on screen, and anything
  logged then belongs to that account.

This keeps accounts from mixing. It does not hide workouts from someone else
who uses the same browser.

Because ids come from names, renaming an exercise gives it a new id and moves
its sets there. Sets another device logged under the old name meanwhile keep
showing under that name, and can be merged the same way.

Known limits: two edits of the same record in the same millisecond on two
devices can leave them different. And if a device last synced with a version
that did not remember accounts, and the server is then set up afresh or
restored from a backup before it syncs again, there is no telling whose its workouts are: they stay on the
device in the `workout` database, but are neither shown nor sent.
