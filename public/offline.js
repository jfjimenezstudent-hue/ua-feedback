"use strict";
/*
 * Offline outbox for feedback.
 * Responses written without internet are kept in this browser (IndexedDB) and sent later.
 * When the browser supports it, each saved response is encrypted on the device with AES-256-GCM
 * (Web Crypto) using a random key that cannot be exported from the browser.
 */
const Outbox = (function () {
  const DB = "ua-feedback-outbox";
  let dbp;

  function open() {
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      if (!window.indexedDB) return reject(new Error("no indexedDB"));
      const r = indexedDB.open(DB, 1);
      r.onupgradeneeded = () => { r.result.createObjectStore("items", { keyPath: "id" }); r.result.createObjectStore("keys"); };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    return dbp;
  }
  const wrap = (req) => new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
  async function store(name, mode) { return (await open()).transaction(name, mode || "readonly").objectStore(name); }

  const canEncrypt = () => !!(window.crypto && crypto.subtle);
  async function getKey() {
    const keys = await store("keys");
    let key = await wrap(keys.get("aes"));
    if (!key) {
      key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
      await wrap((await store("keys", "readwrite")).put(key, "aes"));
    }
    return key;
  }

  async function seal(obj) {
    const text = new TextEncoder().encode(JSON.stringify(obj));
    if (!canEncrypt()) return { enc: false, data: JSON.stringify(obj) };
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await getKey(), text);
    return { enc: true, iv, data: ct };
  }
  async function unseal(rec) {
    if (!rec.enc) return JSON.parse(rec.data);
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: rec.iv }, await getKey(), rec.data);
    return JSON.parse(new TextDecoder().decode(pt));
  }

  return {
    async add(item) {
      const sealed = await seal(item);
      await wrap((await store("items", "readwrite")).put({ id: item.cid, t: Date.now(), ...sealed }));
    },
    async all() {
      const recs = await wrap((await store("items")).getAll());
      recs.sort((a, b) => a.t - b.t);
      const out = [];
      for (const r of recs) {
        try { out.push(await unseal(r)); }
        catch (e) { await this.remove(r.id); } // unreadable (key lost): drop it
      }
      return out;
    },
    async count() { return wrap((await store("items")).count()); },
    async remove(id) { await wrap((await store("items", "readwrite")).delete(id)); },
    available() { return !!window.indexedDB; },
  };
})();
