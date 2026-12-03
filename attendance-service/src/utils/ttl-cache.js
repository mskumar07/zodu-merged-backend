// A small in-memory cache for values that rarely change and are asked for on every request (a branch's
// holiday for a day, ...). A miss runs `load` once however many requests ask at the same moment; a failed
// load is not remembered. The oldest entries go first once `max` is reached, so memory stays bounded.

function createTtlCache({ ttlMs, max = 2000 }) {
  const values = new Map();    // key → { at, value }
  const pending = new Map();   // key → Promise

  return {
    async get(key, load) {
      const hit = values.get(key);
      if (hit && Date.now() - hit.at < ttlMs) return hit.value;
      if (pending.has(key)) return pending.get(key);

      const p = Promise.resolve(load()).then((value) => {
        if (values.size >= max && !values.has(key)) values.delete(values.keys().next().value);
        values.set(key, { at: Date.now(), value });
        return value;
      }).finally(() => pending.delete(key));
      pending.set(key, p);
      return p;
    },
    clear() { values.clear(); pending.clear(); },
  };
}

module.exports = { createTtlCache };
