// Runs the server, the same Go code as elsewhere, on Cloudflare: one Durable
// Object holds the database and answers all requests.
import './build/wasm_exec.js';
import program from './build/workout.wasm';
import { DurableObject } from 'cloudflare:workers';

// More than the server accepts anywhere. The object's memory is limited.
const MAX_BODY = 9 << 20;

export default {
  fetch(request, env) {
    return env.WORKOUT.get(env.WORKOUT.idFromName('main')).fetch(request);
  },
};

export class Workout extends DurableObject {
  /** Resolves to the running program's function that answers a request. */
  #program;

  async fetch(request) {
    const body = await read(request);
    if (!body) return new Response('Too large\n', { status: 413 });
    let serve;
    try {
      serve = await this.#running(new URL(request.url));
    } catch (err) {
      console.error(err);
      return new Response("The server couldn't start. The Worker's logs say why.\n", { status: 500 });
    }
    return new Promise((answer) => {
      serve({ method: request.method, url: request.url, headers: [...request.headers], body }, (status, headers, out) =>
        answer(new Response([204, 304].includes(status) ? null : out, { status, headers })),
      );
    });
  }

  #running(opened) {
    this.#program ??= this.#settings(opened)
      .then((settings) => this.#start(settings))
      .catch((err) => {
        this.#program = undefined; // the next request tries again
        throw err;
      });
    return this.#program;
  }

  /**
   * The settings for the program, with defaults that make sense here. Without
   * WORKOUT_URL it is the first address that somebody opened. That is kept, as
   * passkeys belong to an address.
   */
  async #settings(opened) {
    const settings = {};
    for (const [name, value] of Object.entries(this.env)) {
      if (name.startsWith('WORKOUT_') && typeof value === 'string') settings[name] = value;
    }
    if (!settings.WORKOUT_OIDC_ISSUER) settings.WORKOUT_PASSKEYS ??= 'on'; // or nobody could sign in
    if (!settings.WORKOUT_URL) {
      let address = await this.ctx.storage.get('address');
      if (!address) {
        if (opened.hostname !== 'localhost') opened.protocol = 'https:';
        address = opened.origin;
        await this.ctx.storage.put('address', address);
      }
      settings.WORKOUT_URL = address;
    }
    return settings;
  }

  /** Starts the program. This takes a request, as nothing may run before one. */
  #start(settings) {
    const { storage } = this.ctx;
    return new Promise((ready, failed) => {
      const go = new Go();
      let running = false;
      Object.assign(go.env, settings);
      const host = {
        ready(serve) {
          running = true;
          ready(serve);
        },
        failed: (message) => failed(new Error(message)),
        exec(query, ...values) {
          const cursor = storage.sql.exec(query, ...values);
          return { columns: cursor.columnNames, rows: [...cursor.raw()] };
        },
        /** Keeps a transaction open until the function it passes on is called. */
        begin: (started) =>
          storage.transaction(async (tx) => {
            if (!(await new Promise((end) => started(end)))) tx.rollback();
          }),
      };
      WebAssembly.instantiate(program, go.importObject)
        .then((instance) => {
          // The program picks this up right away, before anything else can run.
          globalThis.workout = host;
          return go.run(instance);
        })
        .then(() => {
          // It couldn't start, or it crashed. Then the object starts over.
          failed(new Error('the program ended'));
          if (running) this.ctx.abort('the program crashed');
        }, failed);
    });
  }
}

/** Reads a request's body, or returns nothing if it is too large. */
async function read(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.length;
    if (size > MAX_BODY) return undefined;
    chunks.push(chunk);
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.length;
  }
  return body;
}
