import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { resolve } from 'node:path';
import Database from 'better-sqlite3';

const enabled =
  !isMainThread &&
  process.env.HORAE_LIFECYCLE_SCALE_PROBE === '1' &&
  workerData?.dataDir &&
  resolve(workerData.dataDir) === resolve(process.env.HORAE_LIFECYCLE_SCALE_DIRECTORY ?? '.');
if (enabled) install();

function install() {
  let received, active;
  const now = () => process.hrtime.bigint(),
    originalThen = Promise.prototype.then;
  const originalOn = parentPort.on,
    originalPost = parentPort.postMessage.bind(parentPort);
  const originalParse = JSON.parse,
    originalPrepare = Database.prototype.prepare,
    originalFunction = Database.prototype.function;
  const statements = new WeakMap(),
    patched = new WeakSet();
  const planSources = new Map();
  JSON.parse = function (text, ...args) {
    const result = originalParse.call(this, text, ...args);
    if (active) {
      active.jsonParses++;
      active.jsonInputBytes += Buffer.byteLength(String(text));
    }
    return result;
  };
  Promise.prototype.then = function (fulfilled, rejected) {
    if (received && !received.bound && typeof fulfilled === 'function') {
      const frame = received;
      frame.bound = true;
      const callback = fulfilled;
      fulfilled = function (...args) {
        frame.startedNs = now();
        frame.beforeMemory = process.memoryUsage();
        active = frame;
        return callback.apply(this, args);
      };
    }
    return originalThen.call(this, fulfilled, rejected);
  };
  Database.prototype.prepare = function (sql) {
    const statement = originalPrepare.call(this, sql),
      prototype = Object.getPrototypeOf(statement);
    statements.set(statement, { sql: String(sql), db: this });
    if (!patched.has(prototype)) {
      patched.add(prototype);
      for (const method of ['all', 'get', 'iterate'])
        instrument(prototype, method, statements, () => active, now);
    }
    return statement;
  };
  Database.prototype.function = function (name, ...args) {
    const at = args.findLastIndex((value) => typeof value === 'function'),
      callback = args[at];
    if (at >= 0) {
      const wrapped = function (...values) {
        if (active) active.sqlJsFunctionCalls[name] = (active.sqlJsFunctionCalls[name] ?? 0) + 1;
        return callback.apply(this, values);
      };
      Object.defineProperty(wrapped, 'length', { value: callback.length });
      args[at] = wrapped;
    }
    return originalFunction.call(this, name, ...args);
  };
  parentPort.on = function (name, listener) {
    if (name !== 'message') return originalOn.call(this, name, listener);
    return originalOn.call(this, name, function (message) {
      if (message.kind === '__lifecycleScaleProbe.snapshot') {
        const before = process.memoryUsage();
        const canGc = typeof global.gc === 'function';
        if (canGc) global.gc();
        const plans = [...planSources.values()].map((query) => {
          let plan, planError;
          try {
            plan = originalPrepare
              .call(query.db, `EXPLAIN QUERY PLAN ${query.sql}`)
              .all(...query.bindings);
          } catch (error) {
            planError = error.message;
          }
          const { db, ...value } = query;
          return { ...value, plan, planError };
        });
        originalPost({
          id: message.id,
          result: { before, after: process.memoryUsage(), forcedGc: canGc, plans },
        });
        return;
      }
      const frame = {
        id: message.id,
        kind: message.kind,
        receivedNs: now(),
        queries: new Map(),
        jsonParses: 0,
        jsonInputBytes: 0,
        maxNativeBatchRows: 0,
        nativeRows: 0,
        sqlNanoseconds: 0n,
        sqlJsFunctionCalls: {},
      };
      received = frame;
      try {
        return listener.call(this, message);
      } finally {
        received = undefined;
      }
    });
  };
  parentPort.postMessage = function (message, ...args) {
    const frame = active;
    if (!frame || message.id !== frame.id) return originalPost(message, ...args);
    frame.endedNs = now();
    frame.afterMemory = process.memoryUsage();
    active = undefined;
    // Send the real production reply before diagnostic work or the separate probe message.
    const result = originalPost(message, ...args);
    const queries = [...frame.queries.values()].map((query) => {
      if (!planSources.has(query.sql))
        planSources.set(query.sql, { db: query.db, sql: query.sql, bindings: query.bindings });
      const { db, ...value } = query;
      return { ...value, nativeNs: value.nativeNs.toString() };
    });
    originalPost({
      __lifecycleScaleProbe: true,
      id: frame.id,
      metrics: {
        kind: frame.kind,
        receivedNs: frame.receivedNs.toString(),
        startedNs: frame.startedNs.toString(),
        endedNs: frame.endedNs.toString(),
        jsonParses: frame.jsonParses,
        jsonInputBytes: frame.jsonInputBytes,
        maxNativeBatchRows: frame.maxNativeBatchRows,
        nativeRows: frame.nativeRows,
        sqlNanoseconds: frame.sqlNanoseconds.toString(),
        beforeMemory: frame.beforeMemory,
        afterMemory: frame.afterMemory,
        sqlJsFunctionCalls: frame.sqlJsFunctionCalls,
        queries,
      },
    });
    return result;
  };
}
function instrument(prototype, method, statements, current, now) {
  const original = prototype[method];
  Object.defineProperty(prototype, method, {
    configurable: true,
    writable: true,
    value: function (...args) {
      const frame = current(),
        source = statements.get(this);
      if (!frame || !source || !/^\s*(SELECT|WITH)\b/i.test(source.sql))
        return original.apply(this, args);
      const key = `${method}:${source.sql}`;
      let query = frame.queries.get(key);
      if (!query) {
        query = { ...source, method, bindings: args, calls: 0, rows: 0, nativeNs: 0n };
        frame.queries.set(key, query);
      }
      const start = now(),
        value = original.apply(this, args),
        elapsed = now() - start;
      frame.sqlNanoseconds += elapsed;
      query.nativeNs += elapsed;
      query.calls++;
      const addRows = (count) => {
        query.rows += count;
        frame.nativeRows += count;
        frame.maxNativeBatchRows = Math.max(frame.maxNativeBatchRows, count);
      };
      if (method !== 'iterate') {
        addRows(method === 'all' ? value.length : Number(value !== undefined));
        return value;
      }
      return {
        [Symbol.iterator]() {
          return this;
        },
        next(...parameters) {
          const begin = now(),
            row = value.next(...parameters),
            duration = now() - begin;
          frame.sqlNanoseconds += duration;
          query.nativeNs += duration;
          if (!row.done) addRows(1);
          return row;
        },
        return(...parameters) {
          return value.return?.(...parameters) ?? { done: true };
        },
      };
    },
  });
}
