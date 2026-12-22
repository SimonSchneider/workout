// Which account this device's workouts belong to.
//
// Each account that signs in on this device has a database of its own, so
// one person's workouts are never shown or sent to another. The first account
// takes over the database the app started with, along with everything logged
// before signing in. Any other account gets a new one.
//
//   workout.db                which database is open
//   workout.sync              { scope, account, cursor } of the first database
//   workout.sync.<account>    the same, for another account's database
//
// A page keeps the database it opened with until it is reloaded, even when
// another tab switches: its records and its sync state must stay together.

const FIRST_DB = 'workout';
const DB_KEY = 'workout.db';
const SYNC_KEY = 'workout.sync';

export function createAccounts(storage) {
  const db = storage.getItem(DB_KEY) ?? FIRST_DB;
  const keyOf = (name) => SYNC_KEY + name.slice(FIRST_DB.length).replace(/^-/, '.');

  function read(name) {
    try {
      return JSON.parse(storage.getItem(keyOf(name)));
    } catch {
      return null;
    }
  }
  const write = (name, value) => storage.setItem(keyOf(name), JSON.stringify(value));

  return {
    /** Name of the database this page works with. */
    db,

    /** Where this page's database is in its sync; null before the first sign-in. */
    get: () => read(db),
    set: (value) => write(db, value),

    /** Have the next page load open the database of this account. */
    switchTo({ scope, account }) {
      const first = read(FIRST_DB);
      // Devices that last synced before accounts were remembered only have the scope.
      const ownsFirst = first && (first.account ? first.account === account : first.scope === scope);
      const name = ownsFirst ? FIRST_DB : `${FIRST_DB}-${account}`;
      // Claimed from the start, so that nobody else can become its owner.
      if (!read(name)) write(name, { scope, account, cursor: 0 });
      storage.setItem(DB_KEY, name);
    },
  };
}
