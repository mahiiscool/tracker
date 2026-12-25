// Tracker app, bundled into one file.
(function () {
"use strict";
const __m = {};

/* ===== js/errlog.js ===== */
__m['js/errlog.js'] = (function () {
// Problem log. Anything that goes wrong is saved here (last 30), so it can be copied from
// Settings and sent over. It lives in localStorage so it still works if the database has a problem.
const KEY = 'errorLog';
function read() { try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { return []; } }
function logError(where, err) {
  try {
    const e = err || {};
    const row = {
      at: new Date().toISOString(),
      where: String(where || 'app'),
      screen: location.hash || '#/',
      msg: String(e.message || e).slice(0, 300),
      stack: String(e.stack || '').split('\n').slice(0, 4).join('\n').slice(0, 600),
    };
    const list = read();
    // The same problem over and over only counts once a minute.
    const last = list[list.length - 1];
    if (last && last.msg === row.msg && last.where === row.where && Date.parse(row.at) - Date.parse(last.at) < 60000) return;
    list.push(row);
    localStorage.setItem(KEY, JSON.stringify(list.slice(-30)));
  } catch { /* never let logging break the app */ }
  console.error(where, err);
}
function clearLog() { try { localStorage.removeItem(KEY); } catch { /* ignore */ } }
function logText() {
  return read().map((r) => `${r.at} ${r.screen} [${r.where}] ${r.msg}${r.stack ? `\n${r.stack}` : ''}`).join('\n\n');
}
// Runs one piece of a screen. If it fails, the problem is logged and that piece is left out,
// so the rest of the screen still works.
async function safe(where, fn, fallback = '') {
  try {
    // Lets the automatic tests break one piece on purpose and check the rest still works.
    if (window.__trackerFail === where) throw new Error(`Test failure in ${where}`);
    return await fn();
  } catch (err) { logError(where, err); return fallback; }
}
window.addEventListener('error', (e) => logError('page', e.error || e.message));
window.addEventListener('unhandledrejection', (e) => logError('page', e.reason));
return { logError, readLog: read, clearLog, logText, safe };
})();

/* ===== js/db.js ===== */
__m['js/db.js'] = (function () {
// Small IndexedDB wrapper. No library needed.
const DB_NAME = 'fitness-tracker';
const DB_VERSION = 3;

// keyPath defaults to an auto increment "id". indexes lists the fields to look up by.
const STORES = {
  exercises:        { keyPath: 'id', auto: false, indexes: [] },
  planSlots:        { keyPath: 'id', auto: false, indexes: ['day', 'exerciseId'] },
  sessions:         { indexes: ['date', 'day'] },
  sets:             { indexes: ['sessionId', 'exerciseId', 'slotId'] },
  weeklyTargets:    { indexes: ['weekStart', 'slotId', 'exerciseId'] },
  weights:          { indexes: ['date'] },
  waist:            { indexes: ['date'] },
  foodEntries:      { indexes: ['date'] },
  foodPresets:      { indexes: [] },
  nutritionTargets: { indexes: ['effectiveDate'] },
  checkIns:         { indexes: ['date'] },
  cardio:           { indexes: ['date'] },
  photos:           { indexes: ['date'] },
  foods:            { indexes: [] },   // your own foods, from a label or typed in
  meals:            { indexes: [] },   // saved meals: a name plus a list of ingredients
  settings:         { keyPath: 'key', auto: false, indexes: [] },
};

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const [name, cfg] of Object.entries(STORES)) {
        if (db.objectStoreNames.contains(name)) continue;
        const store = db.createObjectStore(name, {
          keyPath: cfg.keyPath || 'id',
          autoIncrement: cfg.auto !== false,
        });
        for (const idx of cfg.indexes) store.createIndex(idx, idx, { unique: false });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => { db.close(); dbPromise = null; };
      // iPhone can drop the connection while the app sits in the background. The next read opens a new one.
      db.onclose = () => { dbPromise = null; };
      resolve(db);
    };
    req.onerror = () => { dbPromise = null; reject(req.error); };
  });
  return dbPromise;
}

function wrap(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// Starts a transaction. If the connection was dropped, opens it again once and carries on.
async function begin(names, mode) {
  try { return (await openDB()).transaction(names, mode); } catch (err) {
    if (!err || err.name !== 'InvalidStateError') throw err;
    dbPromise = null;
    return (await openDB()).transaction(names, mode);
  }
}

async function store(name, mode = 'readonly') {
  return (await begin(name, mode)).objectStore(name);
}

async function get(name, key) { return wrap((await store(name)).get(key)); }
async function getAll(name) { return wrap((await store(name)).getAll()); }
async function count(name) { return wrap((await store(name)).count()); }
async function getAllByIndex(name, index, key) {
  return wrap((await store(name)).index(index).getAll(key));
}
// put() inserts or replaces and resolves with the key.
async function put(name, value) { return wrap((await store(name, 'readwrite')).put(value)); }
async function remove(name, key) { return wrap((await store(name, 'readwrite')).delete(key)); }
async function clear(name) { return wrap((await store(name, 'readwrite')).clear()); }

// Write many records in one transaction.
async function putMany(name, values) {
  const tx = await begin(name, 'readwrite');
  return new Promise((resolve, reject) => {
    const os = tx.objectStore(name);
    const keys = [];
    for (const v of values) {
      const r = os.put(v);
      r.onsuccess = () => keys.push(r.result);
    }
    tx.oncomplete = () => resolve(keys);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function getSetting(key, fallback = null) {
  const row = await get('settings', key);
  return row ? row.value : fallback;
}
function setSetting(key, value) { return put('settings', { key, value }); }

const STORE_NAMES = Object.keys(STORES);

// Date helpers. Everything uses local dates written as YYYY-MM-DD. Weeks run Monday to Sunday.
const pad = (n) => String(n).padStart(2, '0');
function dateStr(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function parseDate(s) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}
const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
function dayKey(d = new Date()) { return DAY_KEYS[d.getDay()]; }
function weekStart(d = new Date()) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const back = (x.getDay() + 6) % 7; // Monday is 0
  x.setDate(x.getDate() - back);
  return dateStr(x);
}

return { openDB, get, getAll, count, getAllByIndex, put, remove, clear, putMany, getSetting, setSetting, STORE_NAMES, dateStr, parseDate, DAY_KEYS, dayKey, weekStart };
})();

/* ===== js/seed.js ===== */
__m['js/seed.js'] = (function () {
// Workout plan, history and nutrition targets. Loaded into IndexedDB on first launch only.
const { getSetting, setSetting, putMany, put, getAll, remove } = __m['js/db.js'];

const PLAN = {
  mon: { title: "Arms and Forearms", subtitle: "plus legs and abs", slots: [
    { ex: "legPress",           name: "Leg press",                         kind: "weighted",   sets: 3, repMin: 8,  repMax: 12, startWeight: null },
    { ex: "dips",               name: "Dips",                              kind: "bodyweight", sets: 3, repMin: 6,  repMax: 10, amrap: true, notes: "Take every set to failure" },
    { ex: "hangingKneeRaise",   name: "Hanging knee raise",                kind: "bodyweight", sets: 2, repMin: 10, repMax: 15 },
    { ex: "chinUp",             name: "Chin up (underhand)",               kind: "bodyweight", sets: 3, repMin: 6,  repMax: 10, amrap: true, notes: "At least 6, go to failure" },
    { ex: "preacherCurl",       name: "Preacher curl",                     kind: "weighted",   sets: 3, repMin: 8,  repMax: 12, startWeight: 50, defaultScheme: true },
    { ex: "cableBarPushdown",   name: "Cable bar pushdown",                kind: "weighted",   sets: 3, repMin: 10, repMax: 15, startWeight: 44 },
    { ex: "hammerCurl",         name: "Hammer curl",                       kind: "weighted",   sets: 3, repMin: 8,  repMax: 12, startWeight: 25, defaultScheme: true },
    { ex: "ohCableTriExt",      name: "Overhead cable triceps extension",  kind: "weighted",   sets: 3, repMin: 10, repMax: 15, startWeight: 33 },
    { ex: "behindBackWristCurl",name: "Behind back wrist curl",            kind: "weighted",   sets: 3, repMin: 12, repMax: 20, startWeight: null, notes: "Flexors" },
    { ex: "wristCurl",          name: "Wrist curl palm down",              kind: "weighted",   sets: 3, repMin: 12, repMax: 20, startWeight: null, defaultScheme: true, notes: "Dumbbell, palm down" },
    { ex: "reverseCurl",        name: "Reverse curl",                      kind: "weighted",   sets: 3, repMin: 12, repMax: 20, startWeight: null },
  ]},
  wed: { title: "Upper A", subtitle: "chest lead, plus legs and abs", slots: [
    { ex: "dbRdl",              name: "Dumbbell Romanian deadlift",        kind: "weighted",   sets: 3, repMin: 8,  repMax: 12, startWeight: null },
    { ex: "chestPressA",        name: "Plate loaded chest press",          kind: "weighted",   sets: 3, repMin: 6,  repMax: 10, startWeight: 90, notes: "Log the total plate weight loaded." },
    { ex: "machineShoulderPress",name:"Machine shoulder press",            kind: "weighted",   sets: 2, repMin: 8,  repMax: 12, startWeight: null },
    { ex: "seatedCableRow",     name: "Seated cable row",                  kind: "weighted",   sets: 3, repMin: 6,  repMax: 10, startWeight: 90 },
    { ex: "lowHighCableFly",    name: "Low to high cable fly",             kind: "weighted",   sets: 3, repMin: 10, repMax: 15, startWeight: null },
    { ex: "latPulldown",        name: "Lat pulldown",                      kind: "weighted",   sets: 3, repMin: 8,  repMax: 12, startWeight: null },
    { ex: "lateralRaise",       name: "Lateral raise",                     kind: "weighted",   sets: 3, repMin: 12, repMax: 20, startWeight: 10, partialsOnLastSet: true, notes: "Last set: half reps after failure" },
    { ex: "wristCurl",          name: "Wrist curl palm down",              kind: "weighted",   sets: 2, repMin: 12, repMax: 20, startWeight: null, notes: "Dumbbell, palm down" },
    { ex: "cableCurl",          name: "Cable curl",                        kind: "weighted",   sets: 3, repMin: 10, repMax: 15, startWeight: 38.5 },
    { ex: "ropePushdown",       name: "Rope pushdown",                     kind: "weighted",   sets: 3, repMin: 10, repMax: 15, startWeight: 38 },
    { ex: "cableCrunch",        name: "Cable crunch",                      kind: "weighted",   sets: 2, repMin: 12, repMax: 20, startWeight: null },
    { ex: "behindBackWristCurl",name: "Behind back wrist curl",            kind: "weighted",   sets: 2, repMin: 12, repMax: 20, startWeight: null, defaultScheme: true, notes: "Flexors" },
    { ex: "reverseCurl",        name: "Reverse curl",                      kind: "weighted",   sets: 2, repMin: 12, repMax: 20, startWeight: null, defaultScheme: true },
  ]},
  fri: { title: "Upper B", subtitle: "back lead, plus legs and abs (after work)", slots: [
    { ex: "legCurl",            name: "Leg curl",                          kind: "weighted",   sets: 3, repMin: 10, repMax: 15, startWeight: null },
    { ex: "assistedPullUp",     name: "Assisted pull up",                  kind: "assisted",   sets: 3, repMin: 6,  repMax: 10, startWeight: null },
    { ex: "machineChestPress",  name: "Machine chest press",               kind: "weighted",   sets: 3, repMin: 6,  repMax: 10, startWeight: 115 },
    { ex: "cableMachineRow",    name: "Cable row",                         kind: "weighted",   sets: 3, repMin: 8,  repMax: 12, startWeight: null, variants: ["Cable row", "Machine row"] },
    { ex: "cableFly",           name: "Cable fly",                         kind: "weighted",   sets: 2, repMin: 12, repMax: 15, startWeight: null },
    { ex: "lateralRaise",       name: "Dumbbell lateral raise",            kind: "weighted",   sets: 3, repMin: 12, repMax: 20, startWeight: 10, partialsOnLastSet: true, notes: "Last set: half reps after failure" },
    { ex: "reversePecDeck",     name: "Reverse pec deck",                  kind: "weighted",   sets: 3, repMin: 12, repMax: 20, startWeight: null, variants: ["Reverse pec deck", "Face pull"] },
    { ex: "reverseCurl",        name: "Reverse curl",                      kind: "weighted",   sets: 2, repMin: 12, repMax: 20, startWeight: null },
    { ex: "inclineDbCurl",      name: "Incline dumbbell curl",             kind: "weighted",   sets: 2, repMin: 10, repMax: 15, startWeight: null },
    { ex: "ropePushdown",       name: "Rope pushdown",                     kind: "weighted",   sets: 2, repMin: 10, repMax: 15, startWeight: null },
    { ex: "hangingKneeRaise",   name: "Hanging knee raise",                kind: "bodyweight", sets: 2, repMin: 10, repMax: 15 },
    { ex: "wristCurl",          name: "Wrist curl palm down",              kind: "weighted",   sets: 2, repMin: 12, repMax: 20, startWeight: null, defaultScheme: true, notes: "Dumbbell, palm down" },
    { ex: "behindBackWristCurl",name: "Behind back wrist curl",            kind: "weighted",   sets: 2, repMin: 12, repMax: 20, startWeight: null, defaultScheme: true, notes: "Flexors" },
  ]},
};

// Existing history to import
const HISTORY = [
  { ex: "ohCableTriExt", date: "2026-10-12", sets: [ { weight: 33, reps: 15 }, { weight: 38, reps: 12 } ], note: "Lost track after set 2" },
  { ex: "machineChestPress", date: null, sets: [ { weight: 115, reps: 6 } ], note: "Date unknown, use as baseline" },
];

// Default progression step in lb. Editable per exercise later.
// Dumbbells and cables 5, selectorized or plate loaded machines 10, assisted pull up 10.
const INCREMENTS = {
  legPress: 10, machineShoulderPress: 10, legCurl: 10, assistedPullUp: 10,
  machineChestPress: 10, reversePecDeck: 10, chestPressA: 10,
};
const DEFAULT_INCREMENT = 5;

const DAY_ORDER = ['mon', 'wed', 'fri'];
// The training days. Mahi's plan by default, or whatever a new person sets up.
async function getDays() {
  const d = await getSetting('days', null);
  if (d && d.length) return d;
  return DAY_ORDER.map((k) => ({ key: k, title: PLAN[k].title, subtitle: PLAN[k].subtitle }));
}

const DAY_NAMES = { mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday' };

const PRESETS = [
  { name: "Oats in milk with banana", kcal: 500, protein: null, carbs: null, fat: null },
  { name: "PB sandwich",              kcal: null, protein: null, carbs: null, fat: null },
  { name: "Glass of milk",            kcal: null, protein: null, carbs: null, fat: null },
  { name: "Eggs with rice",           kcal: null, protein: null, carbs: null, fat: null },
];

const NUTRITION = { kcal: 2300, protein: 160, fat: 70, carbs: 258 };

// Plan version 2: forearms every session, plate loaded chest press, variants.
const PLAN_VERSION = 2;

function buildPlan() {
  const exercises = new Map();
  const slots = [];
  for (const day of DAY_ORDER) {
    PLAN[day].slots.forEach((s, i) => {
      if (!exercises.has(s.ex)) {
        exercises.set(s.ex, {
          id: s.ex,
          name: s.name,
          kind: s.kind,
          increment: INCREMENTS[s.ex] ?? DEFAULT_INCREMENT,
          weightLadder: null,
          notes: '',
        });
      }
      slots.push({
        id: `${day}_${s.ex}`,
        day,
        order: i,
        exerciseId: s.ex,
        label: s.name,
        sets: s.sets,
        repMin: s.repMin,
        repMax: s.repMax,
        amrap: !!s.amrap,
        partialsOnLastSet: !!s.partialsOnLastSet,
        defaultScheme: !!s.defaultScheme,
        startWeight: s.startWeight ?? null,
        variants: s.variants || null,
        notes: s.notes || '',
      });
    });
  }
  return { exercises: [...exercises.values()], slots };
}

async function seedIfEmpty() {
  if (await getSetting('seeded', false)) return false;

  const { exercises, slots } = buildPlan();
  await putMany('exercises', exercises);
  await putMany('planSlots', slots);

  // Imported history goes in as sessions. A null date is kept as a baseline.
  for (const h of HISTORY) {
    const slot = slots.find((s) => s.exerciseId === h.ex);
    const sessionId = await put('sessions', {
      date: h.date,
      day: slot ? slot.day : null,
      startedAt: null,
      finishedAt: null,
      notes: h.note,
      imported: true,
      baseline: h.date === null,
    });
    await putMany('sets', h.sets.map((st, i) => ({
      sessionId,
      slotId: slot ? slot.id : null,
      exerciseId: h.ex,
      setNumber: i + 1,
      weight: st.weight,
      reps: st.reps,
      partials: null,
      completed: true,
    })));
  }

  await putMany('foodPresets', PRESETS.map((p, i) => ({ ...p, sortOrder: i })));
  const t = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const eff = `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
  await put('nutritionTargets', { effectiveDate: eff, ...NUTRITION, reason: 'Starting target' });

  await setSetting('restTimerSeconds', 90);
  await setSetting('moveUpRule', 'first');
  await setSetting('planVersion', PLAN_VERSION);
  await setSetting('seeded', true);
  return true;
}

// Brings a Phase 1 install up to the current plan. Runs once.
async function migratePlan() {
  if (!(await getSetting('seeded', false))) return;
  const v = await getSetting('planVersion', 1);
  if (v >= PLAN_VERSION) return;

  const { exercises, slots } = buildPlan();
  const existing = new Map((await getAll('exercises')).map((e) => [e.id, e]));
  await putMany('exercises', exercises.map((e) => {
    const old = existing.get(e.id);
    return old ? { ...old, name: e.name, kind: e.kind, increment: e.increment } : e;
  }));
  await putMany('planSlots', slots);
  if ((await getSetting('moveUpRule', null)) === null) await setSetting('moveUpRule', 'first');
  await setSetting('planVersion', PLAN_VERSION);
}

// Plank and other holds switch to seconds. Runs once. Also drops the old "seconds go in the reps field" note.
async function migrateTimed() {
  if (await getSetting('timedV1', false)) return;
  const { isTimed } = __m['js/progression.js'];
  for (const e of await getAll('exercises')) {
    if ((e.timed === undefined || e.timed === null) && isTimed(e)) await put('exercises', { ...e, timed: true });
  }
  const old = /Seconds go in the reps field\.?\s*/i;
  for (const sl of await getAll('planSlots')) {
    if (sl.notes && old.test(sl.notes)) await put('planSlots', { ...sl, notes: sl.notes.replace(old, '').trim() });
  }
  await setSetting('timedV1', true);
}

// Two names for the same machine: the second one is folded into the first, so every day shares one
// history and one weight. Sets, targets and plan days are moved over. Runs once per pair.
const SAME_MACHINE = [
  { keep: 'chestPressA', drop: 'machineChestPress', flag: 'merge_chestPress_v1' },
  { keep: 'seatedCableRow', drop: 'cableMachineRow', flag: 'merge_cableRow_v1' },
];

// Left and right reps start on for the dumbbell lifts. Runs once; each can be changed with the L / R button on its card.
const SIDES_ON = ['lateralRaise', 'hammerCurl', 'inclineDbCurl', 'preacherCurlDb'];
async function sidesDefault() {
  if (await getSetting('sidesV1', false)) return;
  for (const e of await getAll('exercises')) {
    if (SIDES_ON.includes(e.id) && e.sides === undefined) await put('exercises', { ...e, sides: true });
  }
  await setSetting('sidesV1', true);
}

// Reopening a finished workout with a skipped set, or a double tap, used to give two sets the same number (2, 2, 3).
// Puts those back in order (1, 2, 3). Runs once.
async function fixSetNumbers() {
  if (await getSetting('setNumbersV2', false)) return;
  const groups = new Map();
  for (const r of await getAll('sets')) {
    const k = `${r.sessionId}|${r.slotId}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const out = [];
  for (const rows of groups.values()) {
    if (new Set(rows.map((r) => r.setNumber)).size === rows.length) continue;
    rows.sort((a, b) => a.setNumber - b.setNumber || a.id - b.id);
    rows.forEach((r, i) => { if (r.setNumber !== i + 1) out.push({ ...r, setNumber: i + 1 }); });
  }
  if (out.length) await putMany('sets', out);
  await setSetting('setNumbersV2', true);
}

// Weights you really used show how small the jumps on a machine are. When they are closer together than
// the step in the plan (100, 105, 110 with a step of 10), the step gets smaller. Runs once.
// Returns the plan slots whose step changed, so this week's targets can follow.
async function fixSteps() {
  if (await getSetting('stepsV1', false)) return [];
  const used = new Map();
  for (const r of await getAll('sets')) {
    if (!r.completed || !(r.weight > 0)) continue;
    if (!used.has(r.exerciseId)) used.set(r.exerciseId, new Set());
    used.get(r.exerciseId).add(r.weight);
  }
  const slots = await getAll('planSlots');
  const changed = [];
  for (const e of await getAll('exercises')) {
    if (e.kind !== 'weighted' || (e.weightLadder || []).length || !(e.increment > 5)) continue;
    const ws = [...(used.get(e.id) || [])].sort((a, b) => a - b);
    const gaps = ws.slice(1).map((w, i) => Math.round((w - ws[i]) * 100) / 100).filter((g) => g >= 5);
    const step = gaps.length ? Math.min(...gaps) : null;
    if (step === null || step >= e.increment) continue;
    await put('exercises', { ...e, increment: step });
    changed.push(...slots.filter((s) => s.exerciseId === e.id).map((s) => s.id));
  }
  const old = 'Last time two 45 lb plates. Log the total plate weight loaded.';
  await putMany('planSlots', slots.filter((s) => s.notes === old).map((s) => ({ ...s, notes: 'Log the total plate weight loaded.' })));
  await setSetting('stepsV1', true);
  return changed;
}

// v46 joined the two crunch machines, but they are different machines (30 lb on one, 60 lb on the other).
// Gives Wednesday's machine its own exercise, sets and targets again. Runs once.
// Returns the plan slots that moved, so this week's targets can follow.
async function splitCrunch() {
  if (await getSetting('splitCrunchV1', false)) return [];
  const id = 'machine_crunch_hs5j';
  const from = 'abs_crunch_machine_o0oj';
  const slotId = `wed_${id}`;
  const exs = new Map((await getAll('exercises')).map((e) => [e.id, e]));
  const moved = [];
  if (exs.has(from) && !exs.has(id) && await getSetting('merge_crunch_v1', false)) {
    const mine = (r) => r.slotId === slotId && r.exerciseId === from;
    const back = (r) => ({ ...r, exerciseId: id });
    const slots = (await getAll('planSlots')).filter((s) => s.id === slotId && s.exerciseId === from);
    const sets = (await getAll('sets')).filter(mine);
    if (slots.length || sets.length) {
      await put('exercises', { ...exs.get(from), id, name: 'Machine Crunch', increment: 5, seat: '' });
      await putMany('sets', sets.map(back));
      await putMany('weeklyTargets', (await getAll('weeklyTargets')).filter(mine).map(back));
      await putMany('planSlots', slots.map((s) => ({ ...back(s), label: 'Machine Crunch' })));
      moved.push(...slots.map((s) => s.id));
    }
  }
  await setSetting('splitCrunchV1', true);
  return moved;
}

async function mergeSameMachine() {
  for (const m of SAME_MACHINE) {
    if (await getSetting(m.flag, false)) continue;
    const exs = new Map((await getAll('exercises')).map((e) => [e.id, e]));
    const keep = exs.get(m.keep);
    if (keep && exs.has(m.drop)) {
      const move = (r) => ({ ...r, exerciseId: m.keep });
      await putMany('sets', (await getAll('sets')).filter((r) => r.exerciseId === m.drop).map(move));
      await putMany('weeklyTargets', (await getAll('weeklyTargets')).filter((r) => r.exerciseId === m.drop).map(move));
      await putMany('planSlots', (await getAll('planSlots')).filter((r) => r.exerciseId === m.drop)
        .map((r) => ({ ...move(r), label: keep.name })));
      await remove('exercises', m.drop);
    }
    await setSetting(m.flag, true);
  }
}

return { sidesDefault, mergeSameMachine, fixSetNumbers, fixSteps, splitCrunch, migrateTimed, PLAN, HISTORY, DAY_ORDER, getDays, DAY_NAMES, PRESETS, NUTRITION, PLAN_VERSION, buildPlan, seedIfEmpty, migratePlan };
})();

/* ===== js/gym.js ===== */
__m['js/gym.js'] = (function () {
// A second gym. Every training day has an Edge Fitness version with its own plan slots, kept under the day
// key "mon@edge". Machines and cables there are their own exercises (id ending in @edge), so their weights,
// targets and history never mix with the ones at your gym. Dumbbells, bodyweight and timed holds weigh the
// same anywhere, so both gyms share one history for those.
// A session keeps its plain day ("mon") plus gym: 'edge', so a Monday at Edge still counts as Monday.
const { getAll, put, putMany, getSetting, setSetting, weekStart, parseDate } = __m['js/db.js'];
const { DAY_NAMES } = __m['js/seed.js'];

const TAG = '@edge';
const GYMS = [{ id: 'home', label: 'My gym' }, { id: 'edge', label: 'Edge Fitness' }];
for (const k of Object.keys(DAY_NAMES)) DAY_NAMES[k + TAG] = `${DAY_NAMES[k]} at Edge Fitness`;

const isEdge = (id) => String(id || '').endsWith(TAG);
const baseDay = (day) => (isEdge(day) ? day.slice(0, -TAG.length) : day);
const planDay = (day, gym) => (gym === 'edge' ? baseDay(day) + TAG : baseDay(day));
const gymOf = (session) => (session && session.gym === 'edge' ? 'edge' : 'home');
// Same machine at the other gym. One made at Edge first has "_home" on its copy here, so the way back is without it.
const atOther = (id) => (isEdge(id) ? id.slice(0, -TAG.length) : id.endsWith('_home') ? id.slice(0, -5) : id + TAG);

async function hasEdge() { return getSetting('edgeV1', false); }
async function currentGym() { return (await hasEdge()) && (await getSetting('gym', 'home')) === 'edge' ? 'edge' : 'home'; }
async function setGym(gym) { await setSetting('gym', gym === 'edge' ? 'edge' : 'home'); }

// Weights that are the same at every gym.
function sameAnywhere(ex, label = '') {
  if (ex.kind === 'bodyweight' || ex.timed) return true;
  if (ex.kind === 'assisted') return false;
  const n = `${ex.name} ${label}`;
  if (/machine|cable|rope|smith|plate loaded|pec deck/i.test(n)) return false;
  return /dumbbell|\bdb\b|barbell|kettlebell|hammer curl|wrist curl|reverse curl|lateral raise/i.test(n);
}

// The Edge copy of a machine. Starts with no weight, seat or stack, because those are different there.
function edgeCopy(ex) {
  return { ...ex, id: ex.id + TAG, name: `${ex.name} (Edge)`, increment: 5, weightLadder: null, seat: '', notes: '', gym: 'edge' };
}
async function edgeVersion(ex) {
  if (ex.gym === 'edge' || sameAnywhere(ex)) return ex;
  const have = (await getAll('exercises')).find((e) => e.id === atOther(ex.id));
  if (have) return have;
  const copy = edgeCopy(ex);
  await put('exercises', copy);
  return copy;
}
// An Edge machine that was made at Edge, now used at your gym.
async function homeVersion(ex) {
  if (ex.gym !== 'edge') return ex;
  const id = otherExercise(ex, 'home');
  const have = (await getAll('exercises')).find((e) => e.id === id);
  if (have) return have;
  const copy = { ...ex, id, name: ex.name.replace(/ \(Edge\)$/, ''), weightLadder: null, seat: '' };
  delete copy.gym;
  await put('exercises', copy);
  return copy;
}
// Id of the exercise that stands for this one at the other gym.
function otherExercise(ex, gym) {
  if (gym === 'edge') return ex.gym === 'edge' || sameAnywhere(ex) ? ex.id : atOther(ex.id);
  return ex.gym !== 'edge' ? ex.id : isEdge(ex.id) ? ex.id.slice(0, -TAG.length) : `${ex.id}_home`;
}
// Adds a plan exercise to the other gym's version of its day.
async function copySlot(slot, ex, gym) {
  const to = gym === 'edge' ? await edgeVersion(ex) : await homeVersion(ex);
  const day = planDay(slot.day, gym);
  const slots = await getAll('planSlots');
  const ids = new Set(slots.map((x) => x.id));
  let id = `${day}_${to.id}`;
  for (let n = 2; ids.has(id); n++) id = `${day}_${to.id}_${n}`;
  const order = Math.max(-1, ...slots.filter((x) => x.day === day).map((x) => x.order)) + 1;
  const copy = { ...slot, id, day, order, exerciseId: to.id, startWeight: to.id === ex.id ? slot.startWeight : null };
  await put('planSlots', copy);
  return copy;
}

// Copies the plan into Edge days. Runs once. Only for Mahi's plan: a friend's setup has no seeded exercises.
async function addEdgeDays() {
  if (await hasEdge()) return;
  const exs = new Map((await getAll('exercises')).map((e) => [e.id, e]));
  if (!exs.has('legPress')) return;
  const slots = await getAll('planSlots');
  const free = new Map();
  for (const s of slots) if (exs.has(s.exerciseId)) free.set(s.exerciseId, free.get(s.exerciseId) || sameAnywhere(exs.get(s.exerciseId), s.label));
  const copies = [...free].filter(([, same]) => !same).map(([id]) => edgeCopy(exs.get(id)));
  await putMany('exercises', copies);
  await putMany('planSlots', slots.filter((s) => free.has(s.exerciseId)).map((s) => ({
    ...s, id: s.id + TAG, day: planDay(s.day, 'edge'),
    exerciseId: free.get(s.exerciseId) ? s.exerciseId : s.exerciseId + TAG,
    startWeight: free.get(s.exerciseId) ? s.startWeight : null,
  })));
  await setSetting('edgeV1', true);
}

// Each day is done at one gym a week, so only that gym's slots count toward goals.
// Returns (weekStart, slot) => true when the slot belongs to the gym used for that day. A day not lifted yet
// follows the gym you have picked now; in past weeks it counts as your gym.
async function slotCounts() {
  const now = weekStart();
  const cur = await currentGym();
  const logged = new Set((await getAll('sets')).filter((r) => r.completed).map((r) => r.sessionId));
  const used = new Map();
  for (const s of (await getAll('sessions')).sort((a, b) => a.id - b.id)) {
    if (s.imported || !s.date || !logged.has(s.id)) continue;
    const wk = weekStart(parseDate(s.date));
    for (const d of s.comboDays && s.comboDays.length ? s.comboDays : [s.day]) used.set(`${wk}|${d}`, gymOf(s));
  }
  return (ws, slot) => {
    const gym = used.get(`${ws}|${baseDay(slot.day)}`) || (ws >= now ? cur : 'home');
    return isEdge(slot.day) === (gym === 'edge');
  };
}

const gymButtons = (cur) => `<div class="segs gympick">${GYMS.map((g) =>
  `<button class="seg ${g.id === cur ? 'on' : ''}" data-act="gym" data-val="${g.id}" aria-pressed="${g.id === cur}">${g.label}</button>`).join('')}</div>`;

return { isEdge, baseDay, planDay, gymOf, atOther, hasEdge, currentGym, setGym, sameAnywhere, edgeVersion, otherExercise, copySlot, addEdgeDays, slotCounts, gymButtons };
})();

/* ===== js/progression.js ===== */
__m['js/progression.js'] = (function () {
// Progression logic. Pure functions only: no DOM and no database, so it is easy to test.
//
// Mahi's rule ("first set hits the top of the range, move up") is the default.
// The original spec rule ("every set hits the top") is available as rule 'all'.
//
// A "set" here is { weight, reps, setNumber }. Only completed sets with reps are passed in.
// Half reps (partials) are never part of reps.

const EPS = 0.001;
const round = (x) => Math.round(x * 100) / 100;

// Timed holds like plank are logged in seconds. An exercise can be marked timed in its edit sheet,
// and names like plank are treated as timed until you choose.
const TIMED_NAME = /plank|wall sit|dead hang|hollow hold|\bhold\b/i;
function isTimed(ex) {
  if (!ex) return false;
  if (ex.timed !== undefined && ex.timed !== null) return !!ex.timed;
  return TIMED_NAME.test(ex.name || '');
}

function sortedLadder(ex) {
  return (ex.weightLadder || []).map(Number).filter((n) => !Number.isNaN(n)).sort((a, b) => a - b);
}

// One step in the "harder" or "easier" direction.
// For assisted exercises, harder means LESS assistance (a lower number).
function stepWeight(w, ex, harder) {
  const W = w ?? 0;
  const up = ex.kind === 'assisted' ? !harder : harder;
  const ladder = sortedLadder(ex);
  const inc = ex.increment || 5;
  if (up) {
    const next = ladder.find((x) => x > W + EPS);
    return next !== undefined ? next : round(W + inc);
  }
  const below = ladder.filter((x) => x < W - EPS);
  if (below.length) return below[below.length - 1];
  return Math.max(0, round(W - inc));
}

// Heaviest weight (lowest assist for assisted) with at least one set that reached the bottom of the range.
// If no set reached it (for example a heavy test set, then lighter sets that were still short),
// use the weight he did the most sets at, and break ties by total reps. That is where he really trained.
function workingWeight(sets, repMin, kind) {
  const full = sets.filter((s) => s.reps >= repMin);
  if (full.length) {
    const ws = full.map((s) => s.weight ?? 0);
    return kind === 'assisted' ? Math.min(...ws) : Math.max(...ws);
  }
  const by = new Map();
  for (const s of sets) {
    const w = s.weight ?? 0;
    const g = by.get(w) || { w, n: 0, reps: 0 };
    g.n += 1;
    g.reps += s.reps || 0;
    by.set(w, g);
  }
  const best = [...by.values()].sort((a, b) => b.n - a.n || b.reps - a.reps || (kind === 'assisted' ? a.w - b.w : b.w - a.w))[0];
  return best.w;
}

// The weight a session really ended up at. Hitting the top of the range and then moving up in the same workout
// counts as moved up, even when the first sets at the new weight are still under the range: 15 x 18, 20 x 8 is 20.
// A test set more than one step up only counts if it got at least half the bottom of the range.
function trainedWeight({ slot, ex, sets, rule = 'first' }) {
  const W = workingWeight(sets, slot.repMin, ex.kind);
  if (rule !== 'first' || ex.kind === 'bodyweight' || slot.amrap || isTimed(ex)) return W;
  const list = [...sets].sort((a, b) => a.setNumber - b.setNumber);
  const atW = list.filter((s) => (s.weight ?? 0) === W);
  if (!topHit(atW, slot.sets, slot.repMax, rule)) return W;
  const harder = (w) => (ex.kind === 'assisted' ? w < W - EPS : w > W + EPS);
  const up = list.filter((s) => s.setNumber > atW[0].setNumber && s.reps > 0 && harder(s.weight ?? 0));
  if (!up.length) return W;
  const W2 = workingWeight(up, slot.repMin, ex.kind);
  const best = Math.max(...up.filter((s) => (s.weight ?? 0) === W2).map((s) => s.reps));
  return Math.abs(W2 - stepWeight(W, ex, true)) < EPS || best >= slot.repMin / 2 ? W2 : W;
}

// Did the sets at the working weight hit the top of the range?
// rule 'first': the first set at that weight reached repMax.
// rule 'all': every set of the slot reached repMax at that weight.
function topHit(atW, n, repMax, rule = 'first') {
  if (!atW.length) return false;
  if (rule === 'all') return atW.length >= n && atW.every((s) => s.reps >= repMax);
  return atW[0].reps >= repMax;
}

// Two sessions in a row where some set at this weight fell below the bottom of the range,
// and the total reps at this weight did not go up. Climbing reps (27 then 31) is progress, not a stall.
function stalled(lastSets, prevSets, W, repMin) {
  if (!prevSets || !prevSets.length) return false;
  const atW = (sets) => sets.filter((s) => (s.weight ?? 0) === W);
  const bad = (sets) => atW(sets).some((s) => s.reps < repMin);
  // A set you skipped is not a drop, so only as many sets as both sessions have are compared.
  const both = Math.min(atW(lastSets).length, atW(prevSets).length);
  const sum = (sets) => atW(sets).slice(0, both).reduce((a, s) => a + (s.reps || 0), 0);
  return bad(lastSets) && bad(prevSets) && sum(lastSets) <= sum(prevSets);
}

// Hand out extra reps starting from the first set, since fatigue makes later sets drop.
function spreadExtras(base, extra) {
  const out = [...base];
  let i = 0;
  for (let k = 0; k < extra; k++) {
    out[i] += 1;
    i = i + 1 >= out.length ? 0 : i + 1;
  }
  return out;
}

const total = (arr) => (arr ? arr.reduce((a, b) => a + b, 0) : null);

// Make reps go from most to least. Fatigue means set 2 should never be asked to beat set 1.
// Sets that are in order are left alone. Sets that are out of order (8, 13, 10) are pooled
// and their reps shared evenly, so the total stays the same: 8, 13, 10 becomes 11, 10, 10.
function nonIncreasing(arr) {
  const spread = (b) => {
    const q = Math.floor(b.sum / b.n);
    const extra = b.sum - q * b.n;
    return Array.from({ length: b.n }, (_, i) => q + (i < extra ? 1 : 0));
  };
  const blocks = arr.map((r) => ({ sum: r, n: 1 }));
  let i = 0;
  while (i < blocks.length - 1) {
    const a = spread(blocks[i]);
    const b = spread(blocks[i + 1]);
    if (a[a.length - 1] < b[0]) {
      blocks.splice(i, 2, { sum: blocks[i].sum + blocks[i + 1].sum, n: blocks[i].n + blocks[i + 1].n });
      i = Math.max(0, i - 1);
    } else {
      i += 1;
    }
  }
  return blocks.flatMap(spread);
}

// Build the next target for a slot.
// slot: { sets, repMin, repMax, amrap }   ex: { kind, increment, weightLadder }
// lastSets: sets from the most recent session of this slot. prevSets: the session before that.
// Returns { targetWeight, targetReps, totalRepGoal, suggestion, note }.
function nextTarget({ slot, ex, lastSets, prevSets = [], rule = 'first' }) {
  const n = slot.sets;
  const { repMin, repMax } = slot;
  const sets = [...lastSets].sort((a, b) => a.setNumber - b.setNumber);
  const result = (targetWeight, targetReps, suggestion = null, note = '') => ({
    targetWeight, targetReps, totalRepGoal: total(targetReps), suggestion, note,
  });

  if (!sets.length) return firstTarget(slot);

  const W = trainedWeight({ slot, ex, sets, rule });
  const atW = sets.filter((s) => (s.weight ?? 0) === W);
  const weightOut = ex.kind === 'bodyweight' && W === 0 ? null : W;
  const hit = topHit(atW, n, repMax, rule);

  // Reps per slot position. A missing set (skipped, or logged with the reps lost) takes the same set
  // from the session before when it was at this weight, since later sets fade. Only then the last known set.
  const lastKnown = atW[atW.length - 1].reps;
  const prevAtW = [...prevSets].sort((a, b) => a.setNumber - b.setNumber).filter((s) => (s.weight ?? 0) === W);
  const fill = (i) => {
    if (atW[i]) return atW[i].reps;
    const p = prevAtW.find((s) => s.setNumber === i + 1) || prevAtW[i];
    return p && p.reps > 0 ? Math.min(p.reps, lastKnown) : lastKnown;
  };
  // Then put them in most to least order, so one odd session does not carry forward.
  const base = nonIncreasing(Array.from({ length: n }, (_, i) => fill(i)));

  // Timed holds: every set goes up by the step (seconds). There is no cap, the range is just a start.
  if (isTimed(ex)) {
    const step = Math.max(1, Math.round(ex.increment || 5)); // whole seconds, even with a 5.5 or 2.5 step
    return result(weightOut, base.map((r) => r + step), null, '');
  }

  // Bodyweight to failure: last total plus 2, filled from the first set forwards.
  if (slot.amrap) {
    const reps = spreadExtras(base, 2);
    const suggestion = hit
      ? { type: 'addWeight', targetWeight: round((W || 0) + (ex.increment || 5)) }
      : null;
    return result(weightOut, reps, suggestion, hit ? 'Top of range, consider adding weight' : '');
  }

  // Bodyweight with a range (hanging knee raise): reps climb, then suggest weight.
  if (ex.kind === 'bodyweight') {
    if (hit) {
      return result(weightOut, Array(n).fill(repMax),
        { type: 'addWeight', targetWeight: round((W || 0) + (ex.increment || 5)) },
        'Top of range, consider adding weight');
    }
    return result(weightOut, base.map((r) => Math.min(r + 1, repMax)));
  }

  if (hit) {
    const W2 = stepWeight(W, ex, true);
    return result(W2, Array(n).fill(repMin), null, 'Move up');
  }

  const reps = base.map((r) => Math.min(r + 1, repMax));
  let suggestion = null;
  if (stalled(sets, prevSets, W, repMin)) {
    suggestion = { type: 'drop', targetWeight: stepWeight(W, ex, false), targetReps: Array(n).fill(repMin) };
  }
  return result(W, reps, suggestion, suggestion ? 'Stalled, consider dropping' : '');
}

// Reps to aim for at a weight already lifted on another day this week: beat each of those sets by one.
// The old reps were built for a different weight, so they are never kept when the weight changes.
function repsAtWeight({ slot, sets, weight }) {
  const atW = [...sets].sort((a, b) => a.setNumber - b.setNumber).filter((s) => (s.weight ?? 0) === (weight ?? 0));
  if (!atW.length) return Array(slot.sets).fill(slot.repMin);
  const last = atW[atW.length - 1].reps;
  const base = nonIncreasing(Array.from({ length: slot.sets }, (_, i) => (atW[i] ? atW[i].reps : last)));
  if (slot.amrap) return spreadExtras(base, 2);
  return base.map((r) => Math.min(r + 1, slot.repMax));
}

// Target when there is nothing logged yet for the slot.
function firstTarget(slot) {
  const n = slot.sets;
  if (slot.startWeight == null) {
    return { targetWeight: null, targetReps: null, totalRepGoal: null, suggestion: null, note: 'Pick a weight' };
  }
  const reps = Array(n).fill(slot.repMin);
  return { targetWeight: slot.startWeight, targetReps: reps, totalRepGoal: total(reps), suggestion: null, note: 'Starting weight' };
}

// Records for the finish summary. today and prior are completed sets of one exercise.
// 1) heaviest weight for at least that many reps  2) most reps at a given weight.
// Lower is better for assisted exercises. No records on the very first time.
function findBests(today, prior, kind) {
  if (!prior.length) return [];
  const better = kind === 'assisted' ? (a, b) => a < b : (a, b) => a > b;
  let weightPR = null;
  let repsPR = null;
  for (const s of today) {
    const w = s.weight ?? 0;
    const pool = prior.filter((p) => p.reps >= s.reps);
    if (pool.length && (w > 0 || kind === 'assisted')) {
      const best = pool.map((p) => p.weight ?? 0).reduce((a, b) => (better(a, b) ? a : b));
      if (better(w, best) && (!weightPR || better(w, weightPR.weight) || (w === weightPR.weight && s.reps > weightPR.reps))) {
        weightPR = { type: 'weight', weight: w, reps: s.reps, prev: best };
      }
    }
    const same = prior.filter((p) => (p.weight ?? 0) === w);
    if (same.length) {
      const prev = Math.max(...same.map((p) => p.reps));
      if (s.reps > prev && (!repsPR || s.reps > repsPR.reps)) {
        repsPR = { type: 'reps', weight: w, reps: s.reps, prev };
      }
    }
  }
  return [weightPR, repsPR].filter(Boolean);
}

// Estimated one rep max (Epley). Used by the charts later.
function epley(w, r) { return w * (1 + r / 30); }

return { isTimed, sortedLadder, stepWeight, workingWeight, trainedWeight, topHit, stalled, nonIncreasing, nextTarget, repsAtWeight, firstTarget, findBests, epley };
})();

/* ===== js/ui.js ===== */
__m['js/ui.js'] = (function () {
// Small shared helpers for the screens.
const { parseDate } = __m['js/db.js'];

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function fmtW(w) {
  if (w === null || w === undefined || w === '') return '';
  return String(Math.round(Number(w) * 100) / 100);
}

function fmtDate(s) {
  if (!s) return 'baseline';
  return parseDate(s).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function addDays(s, n) {
  const d = parseDate(s);
  d.setDate(d.getDate() + n);
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// Bottom sheet. Returns { root, close }.
// On Android the back button closes the top sheet, like a native app, instead of leaving the screen.
// Each open sheet adds one history entry. One shared listener handles them in order, and backs we make
// ourselves (closing with a button) are skipped, so closing one sheet never closes the next one.
const BACK_CLOSES = /Android/i.test(navigator.userAgent);
const sheetStack = [];
let ourBacks = 0;
if (BACK_CLOSES) {
  window.addEventListener('popstate', () => {
    if (ourBacks > 0) { ourBacks--; return; }
    const top = sheetStack.pop();
    if (top) top.remove();
  });
}
function openSheet(html) {
  const backdrop = document.createElement('div');
  backdrop.className = 'sheet-backdrop';
  backdrop.innerHTML = `<div class="sheet" role="dialog">${html}</div>`;
  document.body.appendChild(backdrop);
  if (BACK_CLOSES) {
    sheetStack.push(backdrop);
    history.pushState({ sheet: true }, '', location.href);
  }
  const close = () => {
    backdrop.remove();
    const i = sheetStack.indexOf(backdrop);
    if (i < 0) return;
    sheetStack.splice(i, 1);
    ourBacks++;
    history.back();
  };
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });
  // A double tap on a main button (Save, Add, Log) must not save twice. Runs before the button's own code.
  let tapped = null;
  let tappedAt = 0;
  backdrop.addEventListener('click', (e) => {
    const b = e.target.closest('.btn');
    if (!b) return;
    if (b === tapped && e.timeStamp - tappedAt < 500) { e.stopPropagation(); e.preventDefault(); return; }
    tapped = b;
    tappedAt = e.timeStamp;
  }, true);
  return { root: backdrop.querySelector('.sheet'), close };
}

const CHECK = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>`;

// Whole days since 1970 for a YYYY-MM-DD string. Used as the x value in charts.
function dayNum(s) {
  const [y, m, d] = s.split('-').map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / 86400000);
}
function diffDays(a, b) { return dayNum(b) - dayNum(a); }
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const r1 = (x) => Math.round(x * 10) / 10;
function nowTime() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
function fmtLong(s) {
  return parseDate(s).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

// Font choices. Every one is a font already on the phone, so it works offline and loads instantly.
// The first name in each list that the phone has is the one used.
const FONTS = [
  { id: 'system', label: 'Default', stack: '-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, Roboto, sans-serif' },
  { id: 'clean', label: 'Clean', stack: '"Helvetica Neue", Helvetica, Roboto, Arial, sans-serif' },
  { id: 'round', label: 'Rounded', stack: 'ui-rounded, "SF Pro Rounded", "Arial Rounded MT Bold", "Varela Round", Nunito, system-ui, sans-serif' },
  { id: 'serif', label: 'Serif', stack: '"New York", ui-serif, Georgia, "Noto Serif", "Times New Roman", serif' },
  { id: 'mono', label: 'Mono', stack: 'ui-monospace, "SF Mono", Menlo, "Roboto Mono", "Droid Sans Mono", "Courier New", monospace' },
];
function applyFont(id) {
  const f = FONTS.find((x) => x.id === id) || FONTS[0];
  document.documentElement.style.setProperty('--font', f.stack);
  try { localStorage.setItem('font', f.id); } catch { /* the saved setting still works */ }
}
// Used before the database is open, so the right font shows from the first frame.
try { const saved = localStorage.getItem('font'); if (saved) applyFont(saved); } catch { /* ignore */ }

// Color themes. Every color in the app reads from these CSS variables, so one switch repaints everything.
// onAccent, onOk and onWarn are the text colors used on top of a filled button of that color.
// macroC and macroF are the carbs and fat parts of the macro bar on the Food tab.
const THEMES = [
  { id: 'navy', label: 'Navy', scheme: 'dark',
    bg: '#0A1222', surface: '#121D33', raised: '#1A2742', border: '#24345A', accent: '#3B82F6', accent2: '#60A5FA',
    ok: '#34D399', warn: '#FBBF24', text: '#E8EEF8', muted: '#8EA0BF', onAccent: '#FFFFFF', onOk: '#05261B', onWarn: '#2B2000',
    macroC: '#6B7FA8', macroF: '#3E4F7A' },
  { id: 'midnight', label: 'Midnight', scheme: 'dark',
    bg: '#000000', surface: '#0F0F11', raised: '#1C1C1F', border: '#2C2C31', accent: '#3B82F6', accent2: '#60A5FA',
    ok: '#34D399', warn: '#FBBF24', text: '#F2F2F7', muted: '#8E8E93', onAccent: '#FFFFFF', onOk: '#05261B', onWarn: '#2B2000',
    macroC: '#6E6E78', macroF: '#44444C' },
  { id: 'grape', label: 'Grape', scheme: 'dark',
    bg: '#120E1F', surface: '#1B1530', raised: '#251D40', border: '#372B5E', accent: '#8B5CF6', accent2: '#A78BFA',
    ok: '#34D399', warn: '#FBBF24', text: '#EEE9FB', muted: '#A397C2', onAccent: '#FFFFFF', onOk: '#05261B', onWarn: '#2B2000',
    macroC: '#7C6FA8', macroF: '#4B3F7A' },
  { id: 'rose', label: 'Rose', scheme: 'dark',
    bg: '#16070F', surface: '#240C1A', raised: '#341226', border: '#4C1A38', accent: '#EC4899', accent2: '#F9A8D4',
    ok: '#34D399', warn: '#FBBF24', text: '#FCE7F3', muted: '#CF93B4', onAccent: '#FFFFFF', onOk: '#05261B', onWarn: '#2B2000',
    macroC: '#B0628F', macroF: '#6B2A52' },
  { id: 'forest', label: 'Forest', scheme: 'dark',
    bg: '#07140E', surface: '#0E2018', raised: '#16301F', border: '#1D3D2D', accent: '#34D399', accent2: '#6EE7B7',
    ok: '#A3E635', warn: '#FBBF24', text: '#E6F4EA', muted: '#9BB8A6', onAccent: '#04140C', onOk: '#1A2E05', onWarn: '#2B2000',
    macroC: '#5E9C7E', macroF: '#2E5A44' },
  { id: 'ocean', label: 'Ocean', scheme: 'dark',
    bg: '#06141A', surface: '#0C222C', raised: '#123340', border: '#17404E', accent: '#22D3EE', accent2: '#67E8F9',
    ok: '#34D399', warn: '#FBBF24', text: '#E4F4F8', muted: '#92B8C4', onAccent: '#031319', onOk: '#05261B', onWarn: '#2B2000',
    macroC: '#5A9FB0', macroF: '#2A5866' },
  { id: 'light', label: 'Light', scheme: 'light',
    bg: '#F2F4F8', surface: '#FFFFFF', raised: '#E9EDF4', border: '#D3DAE6', accent: '#2563EB', accent2: '#1D4ED8',
    ok: '#047857', warn: '#B45309', text: '#0F172A', muted: '#5B6478', onAccent: '#FFFFFF', onOk: '#FFFFFF', onWarn: '#FFFFFF',
    macroC: '#94A3B8', macroF: '#CBD5E1' },
  { id: 'blush', label: 'Blush', scheme: 'light',
    bg: '#FDF2F6', surface: '#FFFFFF', raised: '#FBE4EE', border: '#F3C9DA', accent: '#DB2777', accent2: '#BE185D',
    ok: '#047857', warn: '#B45309', text: '#2A0F1C', muted: '#85566B', onAccent: '#FFFFFF', onOk: '#FFFFFF', onWarn: '#FFFFFF',
    macroC: '#E7A3BF', macroF: '#F5D0DF' },
];
// Auto follows the phone: Navy when the phone is in dark mode, Light when it is in light mode.
const AUTO_THEME = { id: 'auto', label: 'Auto', dark: 'navy', light: 'light' };
const phoneIsLight = () => { try { return matchMedia('(prefers-color-scheme: light)').matches; } catch { return false; } };
const rgbOf = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ');
let chosenTheme = 'navy';
// Themes that were removed. Anyone who picked one gets the closest one still in the list.
const OLD_THEMES = { berry: 'rose', ember: 'rose', slate: 'midnight', paper: 'light', mint: 'light' };
// Random modes pick a new theme each time the app opens. The pick is kept for the rest of that visit,
// so the screen does not change colors while you use it, and it never repeats the last pick.
const RANDOM_MODES = [
  { id: 'random', label: 'Any', scheme: null },
  { id: 'random-light', label: 'Light only', scheme: 'light' },
  { id: 'random-dark', label: 'Dark only', scheme: 'dark' },
];
const randomPicks = {};
let shownTheme = 'navy';
function pickRandom(mode, fresh) {
  if (!fresh && randomPicks[mode.id]) return randomPicks[mode.id];
  let pool = THEMES.filter((x) => !mode.scheme || x.scheme === mode.scheme).map((x) => x.id);
  let last = null;
  try { last = localStorage.getItem('lastRandomTheme'); } catch { /* ignore */ }
  if (pool.length > 1) pool = pool.filter((x) => x !== last);
  const id = pool[Math.floor(Math.random() * pool.length)];
  try { localStorage.setItem('lastRandomTheme', id); } catch { /* ignore */ }
  randomPicks[mode.id] = id;
  return id;
}
// fresh: true forces a new random pick (tapping a random button, or opening the app again).
function applyTheme(id, { fresh = false } = {}) {
  if (OLD_THEMES[id]) id = OLD_THEMES[id];
  const mode = RANDOM_MODES.find((x) => x.id === id);
  chosenTheme = id === 'auto' || mode || THEMES.some((x) => x.id === id) ? id : 'navy';
  const realId = mode ? pickRandom(mode, fresh)
    : chosenTheme === 'auto' ? (phoneIsLight() ? AUTO_THEME.light : AUTO_THEME.dark) : chosenTheme;
  shownTheme = realId;
  const t = THEMES.find((x) => x.id === realId);
  const s = document.documentElement.style;
  const vars = {
    bg: t.bg, surface: t.surface, raised: t.raised, border: t.border, accent: t.accent, 'accent-2': t.accent2,
    ok: t.ok, warn: t.warn, text: t.text, muted: t.muted, 'on-accent': t.onAccent, 'on-ok': t.onOk, 'on-warn': t.onWarn,
    'macro-c': t.macroC, 'macro-f': t.macroF,
    'bg-rgb': rgbOf(t.bg), 'surface-rgb': rgbOf(t.surface), 'accent-rgb': rgbOf(t.accent), 'accent-2-rgb': rgbOf(t.accent2),
    'ok-rgb': rgbOf(t.ok), 'warn-rgb': rgbOf(t.warn),
  };
  for (const [k, v] of Object.entries(vars)) s.setProperty(`--${k}`, v);
  s.colorScheme = t.scheme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', t.bg);
  try { localStorage.setItem('theme', chosenTheme); } catch { /* the saved setting still works */ }
  return chosenTheme;
}
// When the phone switches between light and dark mode, Auto switches with it.
try {
  matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => { if (chosenTheme === 'auto') applyTheme('auto'); });
} catch { /* older phones: Auto still picks the right one each time the app opens */ }

// iPhone keeps the app running in the background. Coming back after 10 minutes or more counts as
// opening it again, so a random mode picks a new theme. Quick app switches keep the same colors.
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenAt = Date.now(); return; }
  if (hiddenAt && Date.now() - hiddenAt >= 10 * 60 * 1000 && chosenTheme.startsWith('random')) {
    applyTheme(chosenTheme, { fresh: true });
  }
  hiddenAt = 0;
});
const themeShown = () => THEMES.find((x) => x.id === shownTheme);

// Text size as a percent of normal. Inputs never go below 16px, or iPhone zooms in when you tap them.
const TEXT_MIN = 70;
const TEXT_MAX = 120;
function applyTextSize(pct) {
  const p = Math.min(TEXT_MAX, Math.max(TEXT_MIN, Math.round(Number(pct) || 100)));
  document.documentElement.style.setProperty('--fs', String(p / 100));
  try { localStorage.setItem('textSize', String(p)); } catch { /* the saved setting still works */ }
  return p;
}
try {
  const th = localStorage.getItem('theme'); if (th) applyTheme(th);
  const ts = localStorage.getItem('textSize'); if (ts) applyTextSize(ts);
} catch { /* ignore */ }

return { esc, fmtW, fmtDate, addDays, openSheet, CHECK, dayNum, diffDays, mean, r1, nowTime, fmtLong, FONTS, applyFont,
  THEMES, AUTO_THEME, RANDOM_MODES, themeShown, applyTheme, applyTextSize, TEXT_MIN, TEXT_MAX };
})();

/* ===== js/body.js ===== */
__m['js/body.js'] = (function () {
// Body fat from the US Navy tape method. Measurements in inches, result in percent.
// Neck and hip are saved on the same row as the waist (waist store), so backups, imports,
// CSV and resets already cover them with no database change.
const { getSetting, setSetting, getAll, weekStart, parseDate } = __m['js/db.js'];
const { openSheet } = __m['js/ui.js'];

async function bodyProfile() {
  return { heightIn: await getSetting('heightIn', null), sex: await getSetting('bodySex', 'm') };
}

// Men:   86.010 log10(waist - neck) - 70.041 log10(height) + 36.76
// Women: 163.205 log10(waist + hip - neck) - 97.684 log10(height) - 78.387
function navyBodyFat({ waist, neck, hip, heightIn, sex }) {
  if (!(waist > 0) || !(neck > 0) || !(heightIn > 0)) return null;
  let bf;
  if (sex === 'f') {
    if (!(hip > 0) || waist + hip - neck <= 0) return null;
    bf = 163.205 * Math.log10(waist + hip - neck) - 97.684 * Math.log10(heightIn) - 78.387;
  } else {
    if (waist - neck <= 0) return null;
    bf = 86.010 * Math.log10(waist - neck) - 70.041 * Math.log10(heightIn) + 36.76;
  }
  // Outside this range the tape numbers are almost surely a typo, so show nothing instead of a wrong number.
  if (!Number.isFinite(bf) || bf < 2 || bf > 65) return null;
  return Math.round(bf * 10) / 10;
}

function bodyFatOf(row, prof) {
  return navyBodyFat({ waist: row.inches, neck: row.neck, hip: row.hip, heightIn: prof.heightIn, sex: prof.sex });
}

function fmtHeight(h) {
  const ft = Math.floor(h / 12);
  const inch = Math.round((h - ft * 12) * 10) / 10;
  return `${ft} ft ${inch} in`;
}

// Was the waist and the neck logged this week (Monday to Sunday)?
async function measuredThisWeek(ws) {
  const rows = (await getAll('waist')).filter((w) => weekStart(parseDate(w.date)) === ws);
  return { waist: rows.some((r) => r.inches > 0), neck: rows.some((r) => r.neck > 0) };
}

// Height and formula sheet. Used by the Weight tab and Settings.
async function openBodySheet(done) {
  const prof = await bodyProfile();
  const ft = prof.heightIn ? Math.floor(prof.heightIn / 12) : '';
  const inch = prof.heightIn ? Math.round((prof.heightIn - ft * 12) * 10) / 10 : '';
  let sex = prof.sex;
  const { root, close } = openSheet(`
    <h2>Height for body fat</h2>
    <div class="muted small" style="line-height:1.45">Body fat uses your height, waist and neck (the US Navy tape method). You only enter height once.</div>
    <div class="grid2">
      <label class="field">Feet<input id="b-ft" inputmode="numeric" value="${ft}" placeholder="5"></label>
      <label class="field">Inches<input id="b-in" inputmode="decimal" value="${inch}" placeholder="9"></label>
    </div>
    <div class="field">Formula</div>
    <div class="segs" style="margin-top:6px">
      <button class="seg ${sex === 'm' ? 'on' : ''}" data-sex="m">Male</button>
      <button class="seg ${sex === 'f' ? 'on' : ''}" data-sex="f">Female</button>
    </div>
    <div class="small muted" style="margin-top:6px">The female formula also uses your hips.</div>
    <button class="btn" data-act="save">Save</button>
    <button class="btn secondary" data-act="cancel">Cancel</button>`);
  root.addEventListener('click', async (e) => {
    const s = e.target.closest('[data-sex]');
    if (s) {
      sex = s.dataset.sex;
      root.querySelectorAll('[data-sex]').forEach((b) => b.classList.toggle('on', b === s));
      return;
    }
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'cancel') return close();
    if (act !== 'save') return;
    const h = heightFrom(root.querySelector('#b-ft').value, root.querySelector('#b-in').value);
    if (h === null) {
      root.querySelector('#b-ft').classList.add('shake');
      root.querySelector('#b-in').classList.add('shake');
      return;
    }
    await setSetting('heightIn', h);
    await setSetting('bodySex', sex);
    close();
    if (done) done();
  });
}

// Feet plus inches to total inches. Inches can be blank (6 ft) or have a decimal (5 ft 9.5 in).
function heightFrom(ftText, inText) {
  const ft = parseInt(String(ftText).trim(), 10);
  const inStr = String(inText).trim().replace(',', '.');
  const inch = inStr === '' ? 0 : parseFloat(inStr);
  if (!Number.isFinite(ft) || !Number.isFinite(inch) || inch < 0 || inch >= 12) return null;
  const h = ft * 12 + inch;
  return h >= 48 && h <= 96 ? Math.round(h * 10) / 10 : null;
}

return { bodyProfile, navyBodyFat, bodyFatOf, fmtHeight, measuredThisWeek, openBodySheet, heightFrom };
})();

/* ===== js/notify.js ===== */
__m['js/notify.js'] = (function () {
// Notifications for the Home Screen app.
// What works with no server: asking permission, a red number on the app icon for what is still
// due today (weigh in, Sunday waist and neck), and showing notifications. Timed reminders
// come from an iPhone Shortcuts automation, because a web app cannot wake itself up on a timer.
const { getAll, getSetting, setSetting, dateStr, weekStart, parseDate } = __m['js/db.js'];
const { measuredThisWeek } = __m['js/body.js'];

function supported() { return 'Notification' in window && 'serviceWorker' in navigator; }
function permission() { return supported() ? Notification.permission : 'unsupported'; }

async function dueItems(today = dateStr()) {
  const items = [];
  const weights = await getAll('weights');
  if (!weights.some((w) => w.date === today)) items.push('Morning weigh in');
  if (parseDate(today).getDay() === 0) {
    const m = await measuredThisWeek(weekStart(parseDate(today)));
    if (!m.waist || !m.neck) items.push('Sunday waist and neck');
  }
  return items;
}

// Red number on the Home Screen icon. iOS only shows it once notifications are allowed.
async function refreshBadge() {
  if (!('setAppBadge' in navigator)) return;
  try {
    const on = (await getSetting('notifyOn', false)) && permission() === 'granted';
    const n = on ? (await dueItems()).length : 0;
    if (n) await navigator.setAppBadge(n); else await navigator.clearAppBadge();
  } catch (e) { console.warn('badge', e); }
}

// Must run straight from a tap, or iOS will not show the permission prompt.
async function enable() {
  if (!supported()) return 'unsupported';
  const p = await Notification.requestPermission();
  await setSetting('notifyOn', p === 'granted');
  await refreshBadge();
  return p;
}

async function disable() {
  await setSetting('notifyOn', false);
  if ('clearAppBadge' in navigator) { try { await navigator.clearAppBadge(); } catch (e) { /* ignore */ } }
}

async function sendTest() {
  const reg = await navigator.serviceWorker.ready;
  const items = await dueItems();
  await reg.showNotification('Tracker', {
    body: items.length ? `Still to do today: ${items.join(', ')}.` : 'Notifications are on. Nothing left to log today.',
    icon: 'icon-192.png',
    badge: 'icon-192.png',
    tag: 'tracker-test',
    data: { url: './#/today' },
  });
}

return { supported, permission, dueItems, refreshBadge, enable, disable, sendTest };
})();

/* ===== js/targets.js ===== */
__m['js/targets.js'] = (function () {
// Data access for workouts: history, weekly target snapshots and the baseline week.
const { getAll, getAllByIndex, put, putMany, remove, getSetting, weekStart, parseDate } = __m['js/db.js'];
const { nextTarget, firstTarget, isTimed, repsAtWeight, trainedWeight } = __m['js/progression.js'];
const { addDays } = __m['js/ui.js'];

const { isEdge, baseDay } = __m['js/gym.js'];

const DAY_ORDER = { mon: 0, tue: 1, wed: 2, thu: 3, fri: 4, sat: 5, sun: 6 };
const dayRank = (day) => DAY_ORDER[baseDay(day)] + (isEdge(day) ? 10 : 0); // Edge days after the regular ones

async function loadPlan() {
  const exercises = new Map((await getAll('exercises')).map((e) => [e.id, e]));
  const slots = (await getAll('planSlots')).sort(
    (a, b) => dayRank(a.day) - dayRank(b.day) || a.order - b.order
  );
  return { exercises, slots };
}

// Every completed set grouped by session, exercise and slot.
// Entries look like { session, sets } and are sorted oldest first.
async function loadHistory(excludeSessionId = null) {
  const sessions = new Map((await getAll('sessions')).map((s) => [s.id, s]));
  const grouped = new Map();
  for (const s of await getAll('sets')) {
    if (!s.completed || !(s.reps > 0)) continue;
    if (s.sessionId === excludeSessionId) continue;
    if (!sessions.has(s.sessionId)) continue;
    if (!grouped.has(s.sessionId)) grouped.set(s.sessionId, []);
    grouped.get(s.sessionId).push(s);
  }
  const byExercise = new Map();
  const bySlot = new Map();
  const push = (map, key, entry) => {
    if (key === null || key === undefined) return;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(entry);
  };
  for (const [sid, sets] of grouped) {
    const session = sessions.get(sid);
    const byEx = new Map();
    const bySl = new Map();
    for (const s of sets) {
      push(byEx, s.exerciseId, s);
      push(bySl, s.slotId, s);
    }
    for (const [k, v] of byEx) push(byExercise, k, { session, sets: v.sort((a, b) => a.setNumber - b.setNumber) });
    for (const [k, v] of bySl) push(bySlot, k, { session, sets: v.sort((a, b) => a.setNumber - b.setNumber) });
  }
  const cmp = (a, b) => (a.session.date || '').localeCompare(b.session.date || '') || a.session.id - b.session.id;
  for (const m of [byExercise, bySlot]) for (const v of m.values()) v.sort(cmp);
  return { sessions, byExercise, bySlot };
}

async function weekTargets(ws) {
  const rows = await getAllByIndex('weeklyTargets', 'weekStart', ws);
  return new Map(rows.map((r) => [r.slotId, r]));
}

// Baseline week: the first week he logs a session in the app. No targets are built for it.
async function isBaselineWeek(ws) {
  const bw = await getSetting('baselineWeek', null);
  return !bw || ws <= bw;
}

async function getRule() { return getSetting('moveUpRule', 'first'); }

// Building targets reads what exists, then adds what is missing. Two of those at the same time (a double tap)
// would add everything twice, so they wait for each other.
let targetQueue = Promise.resolve();
function oneAtATime(job) {
  const run = targetQueue.then(job);
  targetQueue = run.catch(() => {});
  return run;
}
function ensureWeekTargets(ws = weekStart()) { return oneAtATime(() => buildWeekTargets(ws)); }

// An exercise should have one target a week. Older versions could save two after a double tap:
// the one you edited by hand stays, otherwise the newest.
async function dropDoubleTargets() {
  const best = new Map();
  for (const r of await getAll('weeklyTargets')) {
    const k = `${r.weekStart}|${r.slotId}`;
    const cur = best.get(k);
    if (!cur) { best.set(k, r); continue; }
    const keepNew = !!r.overridden === !!cur.overridden ? r.id > cur.id : r.overridden;
    await remove('weeklyTargets', keepNew ? cur.id : r.id);
    if (keepNew) best.set(k, r);
  }
}

// Build this week's snapshot from last week's logged sets. Runs once per week, never rewrites old weeks.
async function buildWeekTargets(ws) {
  if (await isBaselineWeek(ws)) return;
  const existing = await weekTargets(ws);
  const { exercises, slots } = await loadPlan();
  const missing = slots.filter((s) => !existing.has(s.id));
  if (!missing.length) return;

  const rule = await getRule();
  const { byExercise } = await loadHistory();
  const prevWeek = addDays(ws, -7);
  const allRows = await getAll('weeklyTargets');
  const out = [];

  for (const slot of missing) {
    const ex = exercises.get(slot.exerciseId);
    // History is per exercise, so every day an exercise appears gets the same weight.
    const hist = (byExercise.get(slot.exerciseId) || []).filter((h) => !h.session.imported && h.session.date);
    const lastWeek = hist.filter((h) => weekStart(parseDate(h.session.date)) === prevWeek);
    const last = lastWeek[lastWeek.length - 1];
    const earlier = allRows.filter((r) => r.slotId === slot.id && r.weekStart < ws)
      .sort((a, b) => b.weekStart.localeCompare(a.weekStart))[0];
    // Newest session of this exercise before this week, even if it was more than a week ago.
    const older = hist.filter((h) => weekStart(parseDate(h.session.date)) < ws);
    const newest = older[older.length - 1];
    let t;
    const progress = (entry) => {
      const idx = hist.indexOf(entry);
      const prev = idx > 0 ? hist[idx - 1] : null;
      return nextTarget({ slot, ex, lastSets: entry.sets, prevSets: prev ? prev.sets : [], rule });
    };
    if (last) {
      t = progress(last);
    } else if (newest && !(earlier && earlier.overridden)) {
      // Missed exercise or missed week: build it again from what he actually lifted last time.
      // That gives the same target as before, but it follows the rep range and step size you have now,
      // so a range you changed (12 to 20 down to 12 to 15) is not stuck on an old target.
      t = progress(newest);
      if (!t.note) t.note = 'Carried forward';
    } else if (earlier && (earlier.overridden || earlier.targetWeight != null)) {
      // A target you typed by hand, or one with no lifts behind it: carry it forward unchanged.
      t = { targetWeight: earlier.targetWeight, targetReps: earlier.targetReps, totalRepGoal: earlier.totalRepGoal, suggestion: null, note: 'Carried forward' };
    } else {
      // Never logged this exercise (missed it all through the baseline week): start from the plan.
      t = firstTarget(slot);
    }
    out.push({ weekStart: ws, slotId: slot.id, exerciseId: slot.exerciseId, overridden: false, ...t });
  }
  await putMany('weeklyTargets', out);
}

// Manual override. What he types is what gets saved.
async function siblingSlots(slot) {
  return (await getAll('planSlots')).filter((s) => s.exerciseId === slot.exerciseId && s.id !== slot.id);
}

// A target after the same exercise was lifted on another day this week: that day's weight, with reps that fit it.
// Hand edits stay. Returns null when nothing needs to change.
function matchedTarget(row, slot, ex, sets, fromSlot, rule = 'first') {
  if (!row || row.overridden) return null;
  const w = trainedWeight({ slot: fromSlot || slot, ex, sets, rule });
  if (ex.kind === 'bodyweight' && !(w > 0)) return null;
  if (w === row.targetWeight) return null;
  const reps = isTimed(ex) ? row.targetReps : repsAtWeight({ slot, sets, weight: w });
  return {
    ...row, targetWeight: w, targetReps: reps, totalRepGoal: reps ? reps.reduce((a, b) => a + b, 0) : null,
    suggestion: null, note: 'Matched to your other day',
  };
}

// Plan slots with at least one logged set this week. Their targets are finished business.
async function slotsLoggedInWeek(ws) {
  const ids = new Set((await getAll('sessions')).filter((s) => !s.imported && s.date && weekStart(parseDate(s.date)) === ws).map((s) => s.id));
  return new Set((await getAll('sets')).filter((r) => r.completed && ids.has(r.sessionId)).map((r) => r.slotId));
}

// After a session, the days of the same exercise still to come take the weight you actually used.
async function syncWeightToSiblings(ex, sets, ws, fromSlot) {
  if (await isBaselineWeek(ws)) return;
  const slots = (await getAll('planSlots')).filter((s) => s.exerciseId === ex.id && s.id !== fromSlot.id);
  const rows = await weekTargets(ws);
  const done = await slotsLoggedInWeek(ws);
  const rule = await getRule();
  for (const s of slots) {
    if (done.has(s.id)) continue;
    const next = matchedTarget(rows.get(s.id), s, ex, sets, fromSlot, rule);
    if (next) await put('weeklyTargets', next);
  }
}

// Sets were taken out of this week. Targets that had copied a weight from them are built again,
// then follow the newest lift of that exercise still in the week, if there is one.
async function settleTargets(exerciseIds, ws) {
  const { exercises, slots } = await loadPlan();
  await refreshAfterPlanEdit(slots.filter((s) => exerciseIds.has(s.exerciseId)).map((s) => s.id), ws);
  const { byExercise } = await loadHistory();
  for (const id of exerciseIds) {
    const left = (byExercise.get(id) || []).filter((h) => !h.session.imported && h.session.date && weekStart(parseDate(h.session.date)) === ws);
    const newest = left[left.length - 1];
    const from = newest && slots.find((s) => s.id === newest.sets[0].slotId);
    if (from && exercises.has(id)) await syncWeightToSiblings(exercises.get(id), newest.sets, ws, from);
  }
}

// After the sets, reps or step size change in the plan, this week's targets follow.
// Hand edits and days already lifted this week stay as they are.
async function refreshAfterPlanEdit(slotIds, ws = weekStart()) {
  const rows = await weekTargets(ws);
  const done = await slotsLoggedInWeek(ws);
  const ids = slotIds.filter((id) => !done.has(id) && !(rows.get(id) && rows.get(id).overridden));
  if (ids.length) await refreshTargets(ws, ids);
}

async function saveTarget(ws, slot, { targetWeight, targetReps }, applyToOthers = false) {
  const rows = await getAllByIndex('weeklyTargets', 'weekStart', ws);
  const old = rows.find((r) => r.slotId === slot.id);
  const reps = targetReps && targetReps.some((r) => r > 0) ? targetReps : null;
  const row = {
    ...(old || {}),
    weekStart: ws,
    slotId: slot.id,
    exerciseId: slot.exerciseId,
    targetWeight,
    targetReps: reps,
    totalRepGoal: reps ? reps.reduce((a, b) => a + b, 0) : null,
    suggestion: null,
    note: 'Edited by you',
    overridden: true,
  };
  await put('weeklyTargets', row);
  if (applyToOthers) {
    const done = await slotsLoggedInWeek(ws);
    for (const sib of await siblingSlots(slot)) {
      if (done.has(sib.id)) continue; // already lifted this week, its goal is history
      const old2 = rows.find((r) => r.slotId === sib.id);
      const reps2 = reps ? Array.from({ length: sib.sets }, (_, i) => reps[i] ?? reps[reps.length - 1]) : null;
      await put('weeklyTargets', {
        ...(old2 || {}), weekStart: ws, slotId: sib.id, exerciseId: sib.exerciseId,
        targetWeight, targetReps: reps2, totalRepGoal: reps2 ? reps2.reduce((a, b) => a + b, 0) : null,
        suggestion: null, note: 'Edited by you', overridden: true,
      });
    }
  }
  return row;
}

function targetText(row, slot, ex) {
  if (!row) return null;
  const unit = ex.kind === 'assisted' ? 'lb assist' : 'lb';
  const timed = isTimed(ex);
  if (row.targetWeight == null && ex.kind !== 'bodyweight' && !timed) return `Pick a weight for ${slot.repMin} to ${slot.repMax} reps`;
  const w = row.targetWeight == null || (ex.kind === 'bodyweight' && !row.targetWeight) ? '' : `${Math.round(row.targetWeight * 100) / 100} ${unit}`;
  const reps = row.targetReps ? row.targetReps.map((n) => (timed ? `${n}s` : n)).join(' / ') : `${slot.repMin} to ${slot.repMax} ${timed ? 'sec' : 'reps'}`;
  return w ? `${w}, ${reps}` : reps;
}

// Rebuild this week's targets for some slots from the earlier weeks' sessions, using the current logic.
// Hand edits on those slots are replaced. Sets logged this week never count, only earlier weeks do.
function refreshTargets(ws, slotIds) { return oneAtATime(() => rebuildTargets(ws, slotIds)); }
async function rebuildTargets(ws, slotIds) {
  if (await isBaselineWeek(ws)) return false;
  const ids = new Set(slotIds);
  for (const r of await getAllByIndex('weeklyTargets', 'weekStart', ws)) {
    if (ids.has(r.slotId)) await remove('weeklyTargets', r.id);
  }
  await buildWeekTargets(ws);
  return true;
}

return { loadPlan, loadHistory, weekTargets, isBaselineWeek, getRule, ensureWeekTargets, dropDoubleTargets, refreshTargets, siblingSlots, syncWeightToSiblings, matchedTarget, refreshAfterPlanEdit, settleTargets, saveTarget, targetText };
})();

/* ===== js/stats.js ===== */
__m['js/stats.js'] = (function () {
// Numbers shared by Today, Weight, Progress and the check in.
const { getAll, weekStart, parseDate } = __m['js/db.js'];
const { addDays, mean } = __m['js/ui.js'];
const { epley, workingWeight } = __m['js/progression.js'];

/* ---- Body ---- */
async function dailyWeights() {
  const m = new Map();
  for (const r of await getAll('weights')) {
    if (!m.has(r.date)) m.set(r.date, []);
    m.get(r.date).push(r.lb);
  }
  return [...m.entries()].map(([date, a]) => ({ date, lb: mean(a) })).sort((a, b) => a.date.localeCompare(b.date));
}

// Mean of the days with an entry in the 7 day window ending on "end".
function avgWindow(daily, end, days = 7) {
  const start = addDays(end, -(days - 1));
  return mean(daily.filter((d) => d.date >= start && d.date <= end).map((d) => d.lb));
}

function movingAvg(daily) {
  return daily.map((d) => ({ date: d.date, avg: avgWindow(daily, d.date, 7) }));
}

async function waistEntries() {
  return (await getAll('waist')).sort((a, b) => a.date.localeCompare(b.date));
}

/* ---- Food ---- */
async function targetFor(date, rows = null) {
  const all = (rows || await getAll('nutritionTargets')).sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate) || a.id - b.id);
  let cur = all[0];
  for (const r of all) if (r.effectiveDate <= date) cur = r;
  return cur || { kcal: 2300, protein: 160, fat: 70, carbs: 258 };
}

// Under this, only part of the day was logged, so the day is left out of averages.
const FULL_DAY_KCAL = 800;

async function foodTotals() {
  const m = new Map();
  for (const e of await getAll('foodEntries')) {
    const t = m.get(e.date) || { kcal: 0, protein: 0, carbs: 0, fat: 0 };
    t.kcal += e.kcal || 0; t.protein += e.protein || 0; t.carbs += e.carbs || 0; t.fat += e.fat || 0;
    m.set(e.date, t);
  }
  return m;
}

/* ---- Lifts ---- */
// Per exercise and week: reps, best weight, best e1RM. Plus weekly goals from the target snapshots.
async function liftData() {
  const sessions = new Map((await getAll('sessions')).map((s) => [s.id, s]));
  const exercises = new Map((await getAll('exercises')).map((e) => [e.id, e]));
  const slots = await getAll('planSlots');
  const repMinOf = new Map();
  for (const s of slots) repMinOf.set(s.exerciseId, Math.min(repMinOf.get(s.exerciseId) ?? 99, s.repMin));

  const byEx = new Map();   // exId -> Map(week -> sets[])
  const sessionsByEx = new Map(); // exId -> Map(sessionId -> sets[])
  for (const s of await getAll('sets')) {
    if (!s.completed || !(s.reps > 0)) continue;
    const ses = sessions.get(s.sessionId);
    if (!ses || !ses.date) continue;
    const wk = weekStart(parseDate(ses.date));
    if (!byEx.has(s.exerciseId)) byEx.set(s.exerciseId, new Map());
    const wm = byEx.get(s.exerciseId);
    if (!wm.has(wk)) wm.set(wk, []);
    wm.get(wk).push(s);
    if (!sessionsByEx.has(s.exerciseId)) sessionsByEx.set(s.exerciseId, new Map());
    const sm = sessionsByEx.get(s.exerciseId);
    if (!sm.has(s.sessionId)) sm.set(s.sessionId, []);
    sm.get(s.sessionId).push(s);
  }

  const weekly = new Map(); // exId -> [{week, reps, weight, e1rm}] sorted
  for (const [exId, wm] of byEx) {
    const ex = exercises.get(exId);
    if (!ex) continue;
    const rows = [];
    for (const [week, sets] of wm) {
      const reps = sets.reduce((a, s) => a + s.reps, 0);
      const weight = workingWeight(sets, repMinOf.get(exId) ?? 1, ex.kind);
      let e1rm = null;
      for (const s of sets) if (s.weight > 0 && ex.kind !== 'assisted') e1rm = Math.max(e1rm ?? 0, epley(s.weight, s.reps));
      rows.push({ week, reps, weight, e1rm });
    }
    weekly.set(exId, rows.sort((a, b) => a.week.localeCompare(b.week)));
  }

  const slotById = new Map(slots.map((s) => [s.id, s]));
  const counts = await __m['js/gym.js'].slotCounts();
  const goals = new Map(); // exId -> Map(week -> goal)
  for (const r of await getAll('weeklyTargets')) {
    if (!slotById.has(r.slotId) || !r.totalRepGoal || !counts(r.weekStart, slotById.get(r.slotId))) continue;
    if (!goals.has(r.exerciseId)) goals.set(r.exerciseId, new Map());
    const g = goals.get(r.exerciseId);
    g.set(r.weekStart, (g.get(r.weekStart) || 0) + r.totalRepGoal);
  }

  return { sessions, exercises, slots, byEx, sessionsByEx, weekly, goals };
}

return { dailyWeights, avgWindow, movingAvg, waistEntries, targetFor, FULL_DAY_KCAL, foodTotals, liftData };
})();

/* ===== js/autotargets.js ===== */
__m['js/autotargets.js'] = (function () {
// Targets that follow body weight, without touching your goals.
//
// Protein: follows your morning weigh in every day. target = ratio x latest weigh in, where the ratio
// is your own target divided by your weight when you last set it (for example 160 g / 182 lb =
// 0.88 g per lb). Rounded to the gram. A second weigh in on the same day corrects that day's target
// instead of adding another one. Every screen reads the same dated target, so the Food rings, Today,
// the Progress charts and check ins all use it.
//
// Calories: OFF by default. Your check in already adds or removes calories from the weight and waist
// trend. Scaling calories with weight at the same time would fight it, because the check in adds
// calories exactly when your weight drops. When on, it uses the 7 day average, at most once a week.
const { getAll, getSetting, setSetting, put, remove, dateStr } = __m['js/db.js'];
const { dailyWeights, targetFor } = __m['js/stats.js'];
const { addDays, diffDays, mean } = __m['js/ui.js'];

const r50 = (x) => Math.round(x / 50) * 50;
const r1 = (x) => Math.round(x * 10) / 10;
const carbsFor = (kcal, protein, fat) => Math.max(0, Math.round((kcal - protein * 4 - fat * 9) / 4));

const SETTINGS = { autoProtein: true, autoKcal: false };

// Average of the last 7 days, only when there are at least 3 weigh ins in that window.
async function steadyWeight(today = dateStr()) {
  const daily = await dailyWeights();
  const recent = daily.filter((d) => d.date >= addDays(today, -6) && d.date <= today);
  return recent.length >= 3 ? mean(recent.map((d) => d.lb)) : null;
}

// Most recent weigh in on or before today: { date, lb } or null.
async function latestWeight(today = dateStr()) {
  const daily = (await dailyWeights()).filter((d) => d.date <= today);
  return daily.length ? daily[daily.length - 1] : null;
}

// Call after you change a target on purpose. The new numbers become the ratio to follow.
async function rebaseline(today = dateStr()) {
  const lw = await latestWeight(today);
  const sw = await steadyWeight(today);
  const t = await targetFor(today);
  if (lw) await setSetting('proteinPerLb', t.protein / lw.lb); else await remove('settings', 'proteinPerLb');
  if (sw) await setSetting('kcalPerLb', t.kcal / sw); else await remove('settings', 'kcalPerLb');
  await setSetting('autoLast', today);
}

// Today's auto row is corrected in place, so there is at most one auto change per day.
async function saveTarget(today, row) {
  const rows = (await getAll('nutritionTargets')).sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate) || a.id - b.id);
  const last = rows[rows.length - 1];
  const reuse = last && last.effectiveDate === today && String(last.reason || '').startsWith('Auto');
  await put('nutritionTargets', { ...(reuse ? { id: last.id } : {}), effectiveDate: today, ...row });
}

async function maybeAutoAdjust(today = dateStr()) {
  if (await getSetting('goalPlan', null)) return null; // a goal plan sets calories and protein while it runs
  const autoProtein = await getSetting('autoProtein', SETTINGS.autoProtein);
  const autoKcal = await getSetting('autoKcal', SETTINGS.autoKcal);
  if (!autoProtein && !autoKcal) return null;
  const t = await targetFor(today);
  let protein = t.protein;
  let kcal = t.kcal;
  let change = null;

  // Protein: every day, from the latest weigh in.
  const lw = await latestWeight(today);
  if (autoProtein && lw) {
    const ppl = await getSetting('proteinPerLb', null);
    if (ppl === null) await setSetting('proteinPerLb', t.protein / lw.lb);
    else protein = Math.round(ppl * lw.lb);
  }

  // Calories: once a week, from the 7 day average.
  if (autoKcal) {
    const sw = await steadyWeight(today);
    const kpl = await getSetting('kcalPerLb', null);
    const last = await getSetting('autoLast', null);
    if (sw && kpl === null) await setSetting('kcalPerLb', t.kcal / sw);
    else if (sw && !(last && diffDays(last, today) < 7)) {
      await setSetting('autoLast', today);
      const k = r50(kpl * sw);
      if (Math.abs(k - t.kcal) >= 50) {
        kcal = k;
        change = { date: today, weight: r1(sw), from: { kcal: t.kcal }, to: { kcal } };
      }
    }
  }

  if (protein === t.protein && kcal === t.kcal) return null;
  await saveTarget(today, {
    kcal, protein, fat: t.fat, carbs: carbsFor(kcal, protein, t.fat),
    reason: `Auto, body weight ${r1(lw ? lw.lb : 0)} lb`,
  });
  if (change) await setSetting('autoUndo', change); // only calorie moves get a notice
  return change;
}

// Put the old calories back and stop following weight. Protein keeps today's number.
async function undoAuto(today = dateStr()) {
  const c = await getSetting('autoUndo', null);
  if (!c) return;
  const t = await targetFor(today);
  const kcal = c.from.kcal;
  await put('nutritionTargets', { effectiveDate: today, kcal, protein: t.protein, fat: t.fat, carbs: carbsFor(kcal, t.protein, t.fat), reason: 'Undo auto change' });
  await setSetting('autoProtein', false);
  await setSetting('autoKcal', false);
  await remove('settings', 'autoUndo');
}

async function dismissAuto() { await remove('settings', 'autoUndo'); }

return { SETTINGS, steadyWeight, latestWeight, rebaseline, maybeAutoAdjust, undoAuto, dismissAuto };
})();

/* ===== js/goals.js ===== */
__m['js/goals.js'] = (function () {
// Goal based calorie and protein math, and how check ins react to each goal.
//
// Maintenance calories are estimated as body weight in pounds times an activity number.
// The goal then moves calories up or down by a percentage. These are starting estimates only:
// the check in every 2 weeks corrects them from your real weight and waist.

const GOALS = {
  bulk:     { label: 'Bulking',     hint: 'Gain weight slowly',            kcalAdj: 0.10,  proteinPerLb: 0.8 },
  cut:      { label: 'Cutting',     hint: 'Lose fat',                       kcalAdj: -0.20, proteinPerLb: 1.0 },
  maintain: { label: 'Maintaining', hint: 'Stay about the same',            kcalAdj: 0,     proteinPerLb: 0.8 },
  recomp:   { label: 'Recomping',   hint: 'Lose fat and build muscle together', kcalAdj: -0.05, proteinPerLb: 1.0 },
};

const ACTIVITY = {
  low:      { label: 'Mostly sitting outside the gym', perLb: 14 },
  moderate: { label: 'On my feet some of the day',     perLb: 16 },
  high:     { label: 'Active job or lots of cardio',   perLb: 18 },
};

const r5 = (x) => Math.round(x / 5) * 5;
const r50 = (x) => Math.round(x / 50) * 50;

// Returns { maintenance, kcal, protein, fat, carbs }.
function suggestTargets(goal, weightLb, activity = 'moderate') {
  const g = GOALS[goal] || GOALS.maintain;
  const a = ACTIVITY[activity] || ACTIVITY.moderate;
  const maintenance = r50(weightLb * a.perLb);
  const kcal = r50(maintenance * (1 + g.kcalAdj));
  const protein = r5(weightLb * g.proteinPerLb);
  const fat = Math.round((kcal * 0.27) / 9);
  const carbs = Math.max(0, Math.round((kcal - protein * 4 - fat * 9) / 4));
  return { maintenance, kcal, protein, fat, carbs };
}

// What a check in should say for each goal.
// dW is the change in the 7 day average weight over two weeks, in lb. weight is the current average.
// Returns a list of cases, each { headline, options: [{ label, delta }] }. Empty means nothing to change.
const add = [{ label: 'Add 100 kcal', delta: 100 }, { label: 'Add 150 kcal', delta: 150 }];
const sub = [{ label: 'Subtract 100 kcal', delta: -100 }];

function checkInCases(goal, { dW, weight, waistGrowing }) {
  const perWeekPct = ((dW / 2) / weight) * 100;
  const cases = [];
  if (goal === 'cut') {
    if (perWeekPct <= -1.0) cases.push({ headline: 'You are losing faster than about 1 percent of body weight a week. Eat a little more to protect muscle.', options: add });
    else if (dW > -0.5) cases.push({ headline: 'Your weight is not coming down yet.', options: sub });
  } else if (goal === 'bulk') {
    if (dW <= -0.5) cases.push({ headline: 'Your weekly average weight is dropping.', options: add });
    else if (dW >= 2.0) cases.push({ headline: 'You are gaining faster than about 1 lb a week.', options: sub });
  } else if (goal === 'recomp') {
    if (dW <= -1.5) cases.push({ headline: 'Your weight is dropping faster than a recomp needs.', options: add });
    else if (dW >= 1.5) cases.push({ headline: 'Your weight is creeping up.', options: sub });
  } else {
    if (dW <= -1.0) cases.push({ headline: 'Your weight is drifting down.', options: add });
    else if (dW >= 1.0) cases.push({ headline: 'Your weight is drifting up.', options: sub });
  }
  if (waistGrowing) cases.push({ headline: 'Your waist is growing.', options: sub });
  return cases;
}

return { GOALS, ACTIVITY, suggestTargets, checkInCases };
})();

/* ===== js/goalplan.js ===== */
__m['js/goalplan.js'] = (function () {
// Stores the goal plan, logs cardio, and keeps your daily calorie target in step with the plan.
// The math itself lives in goalplan-core.js so the print view and PDF use the same numbers.
// A goal can be a cut, a lean bulk or a hold, and anyone using the app can have their own.
const { getAll, put, getSetting, setSetting, dateStr } = __m['js/db.js'];
const { dailyWeights, foodTotals, targetFor, FULL_DAY_KCAL } = __m['js/stats.js'];
const { getDays, DAY_NAMES } = __m['js/seed.js'];
const G = window.GoalCore;

const carbsFor = (kcal, protein, fat) => Math.max(0, Math.round((kcal - protein * 4 - fat * 9) / 4));
const GOAL_SETTING = { cut: 'cut', bulk: 'bulk', maintain: 'maintain' };

async function getPlan() { return getSetting('goalPlan', null); }
async function savePlan(plan) { await setSetting('goalPlan', plan); }
async function getHistory() { return getSetting('goalHistory', []); }

// The plan owns calories and protein, so the older automatic rules step aside.
async function takeOver(type) {
  await setSetting('autoKcal', false);
  await setSetting('autoProtein', false);
  await setSetting('goal', GOAL_SETTING[type] || 'cut');
}

// First open after an update: Mahi's plan appears by itself and an older plan gets the newer fields.
// Anyone set up through "I'm not Mahi" starts without one.
async function ensureGoalPlan() {
  const existing = await getPlan();
  if (existing) {
    let p = existing;
    if (!p.goalType) p = { ...p, goalType: 'cut', name: p.name || 'Lean for summer', cardioLabel: p.cardioLabel || 'Stair master' };
    // One time: numbers typed by hand in Settings after the plan started become your own numbers,
    // so the plan stops writing over them.
    if (!p.customChecked) {
      p = { ...p, customChecked: true };
      const manual = (await getAll('nutritionTargets'))
        .filter((r) => r.reason === 'Manual change' && r.effectiveDate >= p.startDate)
        .sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate) || a.id - b.id).pop();
      const wk = manual ? G.weekFor(G.buildSchedule(p), manual.effectiveDate) : null;
      if (manual && wk && (manual.kcal !== wk.kcal || manual.protein !== wk.protein)) {
        p.custom = { kcal: manual.kcal, protein: manual.protein, since: manual.effectiveDate };
      }
    }
    if (p !== existing) await savePlan(p);
    return;
  }
  if (await getSetting('goalPlanOff', false)) return;
  if (await getSetting('needsSetup', false)) return;
  await savePlan({ ...G.DEFAULTS, name: 'Lean for summer', createdAt: dateStr(), maintHistory: [] });
  await takeOver('cut');
}

// Puts a finished or replaced plan in the history list.
async function archivePlan(plan, today = dateStr()) {
  const daily = await dailyWeights();
  const win = daily.filter((d) => d.date >= G.addDays(today, -6) && d.date <= today);
  const last = daily.length ? daily[daily.length - 1].lb : null;
  const endWeight = win.length >= 3 ? G.r1(G.mean(win.map((d) => d.lb))) : last;
  const history = await getHistory();
  history.push({
    name: G.planName(plan), goalType: plan.goalType, startDate: plan.startDate, endedOn: today,
    startWeight: plan.startWeight, targetWeight: plan.targetWeight, endWeight,
  });
  await setSetting('goalHistory', history.slice(-20));
}

// Starts a new goal. Any plan already running is moved to the history first.
async function createPlan(values) {
  const old = await getPlan();
  if (old) await archivePlan(old);
  const plan = { ...G.DEFAULTS, fatPct: 0.27, ...values, createdAt: dateStr(), maintHistory: [] };
  await savePlan(plan);
  await setSetting('goalPlanOff', false);
  await takeOver(plan.goalType);
  return plan;
}

// Your own calories and protein. While set, the plan uses them every week instead of its own numbers,
// and keeps the weight checkpoints as they are. Cleared with "Use plan numbers" on the Goal tab.
async function setCustom(kcal, protein, today = dateStr()) {
  const plan = await getPlan();
  if (!plan) return;
  await savePlan({ ...plan, custom: { kcal: Math.round(kcal), protein: Math.round(protein), since: today } });
}
async function clearCustom() {
  const plan = await getPlan();
  if (!plan) return;
  const next = { ...plan };
  delete next.custom;
  await savePlan(next);
}

async function removePlan() {
  const old = await getPlan();
  if (old) await archivePlan(old);
  await setSetting('goalPlan', null);
  await setSetting('goalPlanOff', true);
}

/* ---- Training days, used for the weekly scorecard and the print view ---- */
function shortLabel(title) {
  const t = String(title || '').trim().toUpperCase();
  if (!t) return 'LIFT';
  if (t.length <= 9) return t;
  const first = t.split(/\s+/)[0];
  return first.length <= 9 ? first : first.slice(0, 9);
}
async function liftInfo() {
  const days = await getDays();
  const order = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
  const labels = order.map((k) => { const d = days.find((x) => x.key === k); return d ? shortLabel(d.title) : null; });
  const names = days.filter((d) => order.includes(d.key)).sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key)).map((d) => DAY_NAMES[d.key]);
  const text = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0] || '';
  return { count: names.length, labels, text };
}

/* ---- Cardio (stair master, bike, anything the plan names) ---- */
async function stairLogs() {
  return (await getAll('cardio')).sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
}
async function logStair(plan, date, minutes) {
  await put('cardio', { date, minutes, kind: 'stair', kcal: Math.round(minutes * plan.kcalPerStairMin) });
}
function stairByDate(logs) {
  const m = {};
  for (const l of logs) m[l.date] = (m[l.date] || 0) + (l.kcal || 0);
  return m;
}

/* ---- Keeping targets in step ---- */
async function foodObject() {
  const o = {};
  for (const [date, t] of await foodTotals()) o[date] = t.kcal;
  return o;
}

// Once a week, re estimate maintenance from what you really logged and how your weight really moved.
// The new number is blended with the old one so a single odd week cannot swing your calories.
async function maybeUpdateMaintenance(plan, today) {
  if (plan.maintCheckedOn === today) return plan;
  if (G.diffDays(plan.maintUpdatedAt || plan.startDate, today) < 7) return plan;
  const est = G.estimateMaintenance({
    weights: await dailyWeights(),
    food: await foodObject(),
    stairKcal: stairByDate(await stairLogs()),
    today,
  });
  const next = { ...plan, maintCheckedOn: today };
  if (est) {
    next.maintUpdatedAt = today;
    const blended = G.roundTo(0.6 * est.value + 0.4 * plan.maintenance, 10);
    if (Math.abs(blended - plan.maintenance) >= 50) {
      next.maintHistory = [...(plan.maintHistory || []), { date: today, from: plan.maintenance, to: blended, estimate: est.value, days: est.foodDays }].slice(-12);
      next.maintenance = blended;
    }
  }
  await savePlan(next);
  return next;
}

// Writes this week's calories and protein into your nutrition targets when they differ.
// Safe to call as often as you like.
async function applyPlanTargets(today = dateStr(), withMaintenance = true) {
  let plan = await getPlan();
  if (!plan || today < plan.startDate) return null;
  if (withMaintenance) plan = await maybeUpdateMaintenance(plan, today);
  const wk = G.weekFor(G.buildSchedule(plan), today);
  if (!wk) return null;
  const want = plan.custom ? { kcal: plan.custom.kcal, protein: plan.custom.protein } : { kcal: wk.kcal, protein: wk.protein };
  const t = await targetFor(today);
  if (t.kcal === want.kcal && t.protein === want.protein) return wk;
  // Correct today's plan row in place only when it is the newest row, otherwise a later hand typed row would still win.
  const rows = (await getAll('nutritionTargets')).sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate) || a.id - b.id);
  const lastRow = rows[rows.length - 1];
  const same = lastRow && lastRow.effectiveDate === today && String(lastRow.reason || '').startsWith('Goal plan') ? lastRow : null;
  const fat = plan.fatPct ? Math.round((want.kcal * plan.fatPct) / 9) : (t.fat || 70);
  await put('nutritionTargets', {
    ...(same ? { id: same.id } : {}),
    effectiveDate: today, kcal: want.kcal, protein: want.protein, fat, carbs: carbsFor(want.kcal, want.protein, fat),
    reason: `Goal plan week ${wk.n}${plan.custom ? ', your own numbers' : ''}`,
  });
  return wk;
}

/* ---- Weekly scorecard ---- */
async function weekStats(plan, wk, today) {
  const end = wk.end < today ? wk.end : today;
  const inWeek = (d) => d >= wk.start && d <= wk.end;
  const daily = (await dailyWeights()).filter((d) => inWeek(d.date));
  // A workout counts once it is finished or has at least one logged set, so forgetting Finish does not hide it.
  const loggedIds = new Set((await getAll('sets')).filter((x) => x.completed).map((x) => x.sessionId));
  const sessions = (await getAll('sessions')).filter((s) => !s.imported && !s.skipped && (s.finishedAt || loggedIds.has(s.id)) && s.date && inWeek(s.date));
  // A combined workout counts for every day it covers, the same as on the Workout tab.
  const liftDays = new Set(sessions.flatMap((x) => (x.comboDays && x.comboDays.length ? x.comboDays : [x.day || x.id])));
  const stair = (await stairLogs()).filter((l) => inWeek(l.date));
  const waist = (await getAll('waist')).filter((w) => inWeek(w.date));
  const food = await foodTotals();
  const rows = await getAll('nutritionTargets');
  let logged = 0;
  let onTarget = 0;
  let proteinHit = 0;
  let kcalSum = 0;
  for (let d = wk.start; d <= end; d = G.addDays(d, 1)) {
    const f = food.get(d);
    if (!f || f.kcal < FULL_DAY_KCAL) continue;
    const t = await targetFor(d, rows);
    logged += 1;
    kcalSum += f.kcal;
    if (f.kcal >= t.kcal - 300 && f.kcal <= t.kcal + 100) onTarget += 1;
    if (f.protein >= t.protein - 10) proteinHit += 1;
  }
  return {
    daysSoFar: G.diffDays(wk.start, end) + 1,
    weighIns: new Set(daily.map((d) => d.date)).size,
    lifts: liftDays.size,
    stairCount: stair.length,
    stairMinutes: stair.reduce((a, l) => a + (l.minutes || 0), 0),
    logged, onTarget, proteinHit,
    avgKcal: logged ? Math.round(kcalSum / logged) : null,
    waistDone: waist.length > 0,
  };
}

return {
  getPlan, savePlan, getHistory, ensureGoalPlan, createPlan, removePlan, archivePlan, liftInfo, setCustom, clearCustom,
  stairLogs, logStair, stairByDate, applyPlanTargets, weekStats,
};
})();

/* ===== js/goalform.js ===== */
__m['js/goalform.js'] = (function () {
// The goal form, used in the Goal tab and in first time setup so both ask the same questions.
const { suggestTargets } = __m['js/goals.js'];
const { esc, fmtDate } = __m['js/ui.js'];
const G = window.GoalCore;

const floorFor = (maintenance) => Math.max(1400, Math.round((maintenance * 0.8) / 50) * 50);

// Starting values for a goal of this kind, from a weight and activity level.
function defaultsFor(type, weight, activity, today) {
  const s = suggestTargets(type, weight, activity || 'moderate');
  const p = {
    goalType: type, name: '', startWeight: weight, targetWeight: G.suggestGoalWeight(type, weight),
    pace: type === 'bulk' ? 'steady' : 'fast', startDate: G.mondayOf(today),
    maintenance: s.maintenance, protein: s.protein, floorKcal: floorFor(s.maintenance),
    stairSessions: type === 'cut' ? 2 : 0, stairMinutes: 30, holdStairSessions: 2,
    kcalPerStairMin: 7, cardioLabel: 'Cardio',
  };
  p.deadline = G.defaultDeadline(p);
  return p;
}

function formHtml({ idp, withType, withStart, p }) {
  const seg = (attr, v, label, cur) => `<button type="button" class="seg ${v === cur ? 'on' : ''}" data-${attr}="${v}">${label}</button>`;
  return `
    ${withType ? `<div class="field">Goal</div>
      <div class="segs">${Object.entries(G.GOAL_TYPES).map(([k, t]) => seg('gtype', k, t.label, p.goalType)).join('')}</div>` : ''}
    <div class="grid2">
      ${withStart ? `<label class="field">Start weight lb<input id="${idp}-start" inputmode="decimal" value="${p.startWeight}"></label>` : ''}
      <label class="field" id="${idp}-targetwrap" style="${p.goalType === 'maintain' ? 'display:none' : ''}">Goal weight lb<input id="${idp}-target" inputmode="decimal" value="${p.targetWeight}"></label>
    </div>
    <div class="field">Pace</div>
    <div class="segs">${seg('gpace', 'fast', 'Fast', p.pace)}${seg('gpace', 'steady', 'Steady', p.pace)}</div>
    <div class="grid2">
      <label class="field">Cardio sessions a week<input id="${idp}-sess" inputmode="numeric" value="${p.stairSessions}"></label>
      <label class="field">Minutes each<input id="${idp}-min" inputmode="numeric" value="${p.stairMinutes}"></label>
    </div>
    <div class="small muted" id="${idp}-prev" style="margin-top:8px;line-height:1.45"></div>
    <details class="more">
      <summary>More options</summary>
      <label class="field">Plan name<input id="${idp}-name" value="${esc(p.name || '')}" placeholder="Optional"></label>
      <div class="grid2">
        <label class="field">Cardio name<input id="${idp}-label" value="${esc(p.cardioLabel || 'Cardio')}"></label>
        <label class="field">Cardio kcal a minute<input id="${idp}-kpm" inputmode="decimal" value="${p.kcalPerStairMin}"></label>
      </div>
      <div class="grid2">
        <label class="field">Protein g<input id="${idp}-pro" inputmode="numeric" value="${p.protein}"></label>
        <label class="field">Maintenance kcal<input id="${idp}-maint" inputmode="numeric" value="${p.maintenance}"></label>
      </div>
      <div class="grid2">
        <label class="field">Start Monday<input id="${idp}-date" type="date" value="${p.startDate}"></label>
        <label class="field">End date<input id="${idp}-dead" type="date" value="${p.deadline}"></label>
      </div>
      <div class="small muted" style="margin-top:8px;line-height:1.45">Maintenance is how many calories keep your weight flat. It is an estimate, and the app corrects it from your real weight and food after two weeks.</div>
    </details>`;
}

// Wires up a form already on the screen. Returns controls for the screen that owns it.
//   o.p          starting values        o.isNew       true when making a brand new goal
//   o.withStart  start weight is a field here (otherwise the owner supplies it with setBase)
//   o.activity   function that returns the activity level
function mount(root, o) {
  const i = o.idp;
  const q = (s) => root.querySelector(`#${i}-${s}`);
  const num = (s) => parseFloat(String(q(s).value).replace(',', '.'));
  const int = (s) => parseInt(q(s).value, 10);
  const st = { type: o.p.goalType, pace: o.p.pace, start: o.p.startWeight, touched: new Set(o.isNew ? [] : ['target', 'sess', 'pro', 'maint', 'dead']) };
  const startW = () => (o.withStart ? num('start') : st.start);

  const current = () => ({
    ...o.p,
    goalType: st.type, pace: st.pace, startWeight: startW(),
    targetWeight: st.type === 'maintain' ? startW() : num('target'),
    stairSessions: int('sess'), stairMinutes: int('min'),
    cardioLabel: q('label').value.trim() || 'Cardio', kcalPerStairMin: num('kpm'),
    protein: int('pro'), maintenance: int('maint'),
    startDate: G.mondayOf(q('date').value || o.p.startDate), deadline: q('dead').value, name: q('name').value.trim(),
  });

  const sane = (v) => v.startWeight > 50 && v.targetWeight > 50 && v.stairSessions >= 0 && v.stairMinutes > 0 && v.maintenance > 0 && v.protein > 0 && v.deadline;
  const refreshSeg = () => {
    root.querySelectorAll('[data-gtype]').forEach((b) => b.classList.toggle('on', b.dataset.gtype === st.type));
    root.querySelectorAll('[data-gpace]').forEach((b) => b.classList.toggle('on', b.dataset.gpace === st.pace));
    const wrap = root.querySelector(`#${i}-targetwrap`);
    if (wrap) wrap.style.display = st.type === 'maintain' ? 'none' : '';
  };
  const recalcDeadline = () => {
    if (st.touched.has('dead')) return;
    const v = current();
    if (sane({ ...v, deadline: 'x' })) q('dead').value = G.defaultDeadline(v);
  };
  const preview = () => {
    const el = q('prev');
    const v = current();
    if (!sane(v) || v.deadline <= v.startDate) { el.textContent = ''; return; }
    const dir = G.dirOf(v.goalType);
    if ((dir < 0 && v.targetWeight >= v.startWeight) || (dir > 0 && v.targetWeight <= v.startWeight)) {
      el.textContent = dir < 0 ? 'For a cut, the goal weight needs to be below your start weight.' : 'For a bulk, the goal weight needs to be above your start weight.';
      return;
    }
    const s = G.buildSchedule(v);
    const w1 = s.weeks[0];
    el.textContent = dir === 0
      ? `Hold about ${v.startWeight} lb at ${w1.kcal} kcal a day until ${fmtDate(v.deadline)}.`
      : `Week 1 is ${w1.kcal} kcal a day. You reach ${v.targetWeight} lb around ${fmtDate(s.reachDate)} (${s.activeWeeks} weeks), then hold until ${fmtDate(v.deadline)}.`;
  };
  const resetForType = () => {
    const w = startW();
    if (!(w > 50)) return;
    const d = defaultsFor(st.type, w, o.activity ? o.activity() : 'moderate', G.addDays(q('date').value || o.p.startDate, 0));
    if (o.isNew || true) {
      if (st.type !== 'maintain') q('target').value = d.targetWeight;
      st.pace = d.pace;
      q('sess').value = d.stairSessions;
      if (o.isNew) { q('pro').value = d.protein; q('maint').value = d.maintenance; }
    }
    st.touched.delete('dead');
    recalcDeadline();
    refreshSeg();
    preview();
  };

  root.addEventListener('input', (e) => {
    const id = e.target.id || '';
    if (!id.startsWith(`${i}-`)) return;
    const key = id.slice(i.length + 1);
    st.touched.add(key);
    if (key === 'start' && o.isNew) {
      const w = num('start');
      if (w > 50) {
        const d = defaultsFor(st.type, w, o.activity ? o.activity() : 'moderate', o.p.startDate);
        if (!st.touched.has('target') && st.type !== 'maintain') q('target').value = d.targetWeight;
        if (!st.touched.has('pro')) q('pro').value = d.protein;
        if (!st.touched.has('maint')) q('maint').value = d.maintenance;
      }
    }
    recalcDeadline();
    preview();
  });
  root.addEventListener('click', (e) => {
    const t = e.target.closest('[data-gtype]');
    if (t) { st.type = t.dataset.gtype; return resetForType(); }
    const p = e.target.closest('[data-gpace]');
    if (p) { st.pace = p.dataset.gpace; st.touched.add('pace'); recalcDeadline(); refreshSeg(); preview(); }
  });
  preview();

  return {
    // Setup screen: the owner changes goal type or weight, and untouched fields follow.
    setBase(type, weight) {
      const typeChanged = type !== st.type;
      st.start = weight;
      if (typeChanged) { st.type = type; return resetForType(); }
      const d = defaultsFor(st.type, weight, o.activity ? o.activity() : 'moderate', o.p.startDate);
      if (!st.touched.has('target') && st.type !== 'maintain') q('target').value = d.targetWeight;
      if (!st.touched.has('pro')) q('pro').value = d.protein;
      if (!st.touched.has('maint')) q('maint').value = d.maintenance;
      recalcDeadline();
      preview();
    },
    read() {
      const v = current();
      const dir = G.dirOf(v.goalType);
      const bad = [
        ['start', o.withStart && !(v.startWeight > 50 && v.startWeight < 600)],
        ['target', st.type !== 'maintain' && (!(v.targetWeight > 50 && v.targetWeight < 600) || (dir < 0 && v.targetWeight >= v.startWeight) || (dir > 0 && v.targetWeight <= v.startWeight))],
        ['sess', !(v.stairSessions >= 0 && v.stairSessions <= 14)],
        ['min', !(v.stairMinutes > 0 && v.stairMinutes < 240)],
        ['kpm', !(v.kcalPerStairMin > 1 && v.kcalPerStairMin < 30)],
        ['pro', !(v.protein >= 40 && v.protein <= 400)],
        ['maint', !(v.maintenance >= 1200 && v.maintenance <= 5000)],
        ['dead', !(v.deadline > v.startDate)],
      ].find((x) => x[1]);
      if (bad) {
        const el = q(bad[0]);
        if (['kpm', 'pro', 'maint', 'dead'].includes(bad[0])) root.querySelector('details.more').open = true;
        return { bad: el };
      }
      if (!o.isNew) return { values: v };
      return { values: { ...v, floorKcal: floorFor(v.maintenance) } };
    },
  };
}

return { defaultsFor, formHtml, mount };
})();

/* ===== js/goalprint.js ===== */
__m['js/goalprint.js'] = (function () {
// Print view for the plan. Opens full screen, then the browser's print sheet saves a PDF or sends it to a printer.
const G = window.GoalCore;

async function openPrintView(plan, lift) {
  const sched = G.buildSchedule(plan);
  const b = window.GoalPrint.build(G, sched, { liftLabels: lift.labels, liftDaysText: lift.text });
  const host = document.createElement('div');
  host.id = 'printview';
  host.innerHTML = `
    <style>${b.css}</style>
    <style media="print">${b.pageCss}</style>
    <div class="pv-bar">
      <button class="btn" data-pv="print">Print or save as PDF</button>
      <button class="btn secondary" data-pv="close">Close</button>
    </div>
    <div class="pv-note">Landscape pages. On iPhone, tap Print, then pinch the preview open or use Share and Save to Files. On Android, tap Print and pick Save as PDF as the printer.</div>
    <div class="pv-wrap"><div class="pv-scale"><div class="pp">${b.pages}</div></div></div>`;
  document.body.appendChild(host);

  const fit = () => {
    const sc = host.querySelector('.pv-scale');
    const wrap = host.querySelector('.pv-wrap');
    const k = Math.min(1, (host.clientWidth - 16) / 1056);
    sc.style.transform = `scale(${k})`;
    sc.style.width = '1056px';
    wrap.style.height = `${Math.ceil(sc.scrollHeight * k)}px`;
  };
  fit();
  const onResize = () => fit();
  window.addEventListener('resize', onResize);
  const close = () => { window.removeEventListener('resize', onResize); host.remove(); };
  host.addEventListener('click', (e) => {
    const act = e.target.closest('[data-pv]')?.dataset.pv;
    if (act === 'close') close();
    if (act === 'print') window.print();
  });
}

return { openPrintView };
})();

/* ===== js/backup.js ===== */
__m['js/backup.js'] = (function () {
// Export, import and CSV. Everything lives on this phone, so a backup file is the safety net.
const { PLAN_VERSION } = __m['js/seed.js'];
const { openDB, getAll, clear, remove, putMany, getSetting, setSetting, dateStr, STORE_NAMES } = __m['js/db.js'];
const { openSheet, esc } = __m['js/ui.js'];

const blobToDataUrl = (blob) => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(r.result);
  r.onerror = () => rej(r.error);
  r.readAsDataURL(blob);
});
const dataUrlToBlob = async (url) => (await fetch(url)).blob();

async function exportAll() {
  const out = { app: 'tracker', version: 1, exportedAt: new Date().toISOString(), stores: {} };
  for (const name of STORE_NAMES) {
    const rows = await getAll(name);
    if (name === 'photos') {
      out.stores.photos = [];
      for (const p of rows) out.stores.photos.push({ ...p, blob: p.blob ? await blobToDataUrl(p.blob) : null });
    } else {
      out.stores[name] = rows;
    }
  }
  return out;
}

function countsOf(data) {
  const o = {};
  for (const [k, v] of Object.entries(data.stores || {})) o[k] = v.length;
  return o;
}

// All or nothing: everything is prepared first, then every store is cleared and refilled in ONE
// transaction. If anything fails part way (a bad row, phone storage full), the database rolls back
// and the data that was on the phone is still there.
async function importAll(data) {
  if (!data || data.app !== 'tracker' || !data.stores) throw new Error('This is not a tracker backup file.');
  const prepared = {};
  for (const name of STORE_NAMES) {
    let rows = data.stores[name] || [];
    if (!Array.isArray(rows)) throw new Error(`The backup's ${name} table is damaged.`);
    if (name === 'photos') {
      rows = await Promise.all(rows.map(async (p) => ({ ...p, blob: p.blob ? await dataUrlToBlob(p.blob) : null })));
    }
    prepared[name] = rows;
  }
  const db = await openDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAMES, 'readwrite');
    for (const name of STORE_NAMES) {
      const os = tx.objectStore(name);
      os.clear();
      for (const row of prepared[name]) os.put(row);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Import failed. Nothing was changed.'));
    tx.onabort = () => reject(tx.error || new Error('Import failed. Nothing was changed.'));
  });
  // A meal being built points at foods from the old data, so it goes too.
  try { localStorage.removeItem('mealDraft'); } catch { /* ignore */ }
}

// Clears the logs you pick. The plan, exercises, presets and settings stay.
// The two history entries you gave me at the start (imported) are real, so they stay too.
async function resetProgress(o) {
  if (o.workouts) {
    const sessions = await getAll('sessions');
    const keep = new Set(sessions.filter((s) => s.imported).map((s) => s.id));
    for (const s of sessions) if (!s.imported) await remove('sessions', s.id);
    for (const r of await getAll('sets')) if (!keep.has(r.sessionId)) await remove('sets', r.id);
    await clear('weeklyTargets');
    await clear('cardio');
    await remove('settings', 'baselineWeek');
  }
  if (o.weight) {
    await clear('weights'); await clear('waist');
    for (const k of ['proteinPerLb', 'kcalPerLb', 'autoLast', 'autoUndo']) await remove('settings', k);
  }
  if (o.food) {
    await clear('foodEntries');
    for (const r of await getAll('settings')) {
      if (r.key.startsWith('water:') || r.key.startsWith('carbPortion:')) await remove('settings', r.key);
    }
  }
  if (o.checkins) {
    await clear('checkIns');
    for (const r of await getAll('nutritionTargets')) if ((r.reason || '').startsWith('Check in')) await remove('nutritionTargets', r.id);
  }
  if (o.photos) await clear('photos');
}

async function resetAll() {
  for (const name of STORE_NAMES) await clear(name);
  try { localStorage.removeItem('mealDraft'); } catch { /* ignore */ }
}

function csvCell(v) {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function csvOf(store) {
  const rows = await getAll(store);
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))].filter((c) => c !== 'blob');
  return [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\n');
}

// Android is told apart because its browser works differently: it will not put .json files in the
// share sheet, and a share or download that starts too long after the tap gets blocked.
const IS_ANDROID = /Android/i.test(navigator.userAgent);

// Saves a file through a normal download. The link stays alive for a minute because Android's
// download manager can still be reading a big file after a few seconds.
function downloadFile(file) {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url; a.download = file.name; a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// Tries the share sheet. Returns 'shared', 'cancelled' or 'failed'.
async function tryShare(file) {
  if (!(navigator.canShare && navigator.share)) return 'failed';
  let ok = false;
  try { ok = navigator.canShare({ files: [file] }); } catch { ok = false; }
  if (!ok) return 'failed';
  try {
    await navigator.share({ files: [file], title: file.name });
    return 'shared';
  } catch (e) {
    return e && e.name === 'AbortError' ? 'cancelled' : 'failed';
  }
}

// True while the tap that started this is still fresh enough for the browser to allow a share or download.
const tapStillFresh = () => !navigator.userActivation || navigator.userActivation.isActive;

// Share sheet when the phone supports sharing files (Files app, iCloud Drive), otherwise a download.
// If the tap went stale while the file was being built, a "ready" sheet asks for one more tap.
async function shareOrDownload(filename, text, type) {
  const file = new File([text], filename, { type });
  if (IS_ANDROID) return androidSaveSheet(file, text);
  if (tapStillFresh()) {
    const r = await tryShare(file);
    if (r !== 'failed') return r;
    if (tapStillFresh()) { downloadFile(file); return 'downloaded'; }
  }
  return readySheet(file);
}

// One tap sheet used when the first tap went stale. The new tap gives the browser permission again.
function readySheet(file) {
  return new Promise((resolve) => {
    const { root, close } = openSheet(`
      <h2>File ready</h2>
      <div class="muted small" style="line-height:1.45">${esc(file.name)} is ready. Tap Save to keep it.</div>
      <button class="btn" data-act="save">Save</button>
      <button class="btn secondary" data-act="cancel">Cancel</button>`);
    root.addEventListener('click', async (e) => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'cancel') { close(); return resolve('cancelled'); }
      if (act !== 'save') return;
      const r = await tryShare(file);
      if (r === 'failed') downloadFile(file);
      close();
      resolve(r === 'failed' ? 'downloaded' : r);
    });
  });
}

// Android: pick where the file goes. Downloads keeps the real .json name. Share sends the same
// contents as a .txt file, the only kind Android will hand to Drive, Gmail or other apps.
// Import reads either one.
function androidSaveSheet(file, text) {
  const txt = new File([text], file.name.replace(/\.[a-z]+$/i, '') + '.txt', { type: 'text/plain' });
  const shareable = navigator.canShare && (() => { try { return navigator.canShare({ files: [file] }); } catch { return false; } })();
  const shareFile = shareable ? file : txt;
  const canShareAtAll = navigator.canShare && (() => { try { return navigator.canShare({ files: [shareFile] }); } catch { return false; } })();
  return new Promise((resolve) => {
    const { root, close } = openSheet(`
      <h2>Save ${esc(file.name)}</h2>
      <div class="muted small" style="line-height:1.45">Downloads keeps it on this phone in your Downloads folder.${canShareAtAll ? ' Share sends it to Google Drive, email or another app so it is safe if the phone is lost.' : ''}</div>
      <button class="btn" data-act="dl">Save to Downloads</button>
      ${canShareAtAll ? '<button class="btn secondary" data-act="share">Share to Drive or another app</button>' : ''}
      <button class="btn secondary" data-act="cancel">Cancel</button>`);
    root.addEventListener('click', async (e) => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'cancel') { close(); return resolve('cancelled'); }
      if (act === 'dl') {
        downloadFile(file);
        close();
        return resolve('downloaded');
      }
      if (act === 'share') {
        const r = await tryShare(shareFile);
        if (r === 'cancelled') return; // stay open so a different choice can be made
        if (r === 'failed') {
          root.querySelector('.muted').textContent = 'Sharing did not work on this phone. Save to Downloads instead, then upload that file to Drive.';
          return;
        }
        close();
        resolve('shared');
      }
    });
  });
}

async function exportJsonFile() {
  const data = await exportAll();
  const result = await shareOrDownload(`tracker-backup-${dateStr()}.json`, JSON.stringify(data), 'application/json');
  if (result !== 'cancelled') await setSetting('lastExport', dateStr());
  return result;
}

// Backup reminder: true when the last export (or first use) is 7 or more days ago.
async function backupDue() {
  let base = await getSetting('lastExport', null);
  if (!base) {
    base = await getSetting('installedAt', null);
    if (!base) { await setSetting('installedAt', dateStr()); return false; }
  }
  const a = new Date(base + 'T00:00:00');
  return (Date.now() - a.getTime()) / 86400000 >= 7;
}

// "I'm not Mahi": wipe this phone and start the setup screen for someone else.
async function startFriendSetup() {
  await resetAll();
  await setSetting('seeded', true);
  await setSetting('planVersion', PLAN_VERSION);
  await setSetting('moveUpRule', 'first');
  await setSetting('restTimerSeconds', 90);
  await setSetting('needsSetup', true);
  await setSetting('goalPlanOff', true); // the goal plan is Mahi's, a friend starts without one
}

return { exportAll, countsOf, importAll, resetProgress, resetAll, csvOf, shareOrDownload, exportJsonFile, backupDue, startFriendSetup, IS_ANDROID };
})();

/* ===== js/screens/setup.js ===== */
__m['js/screens/setup.js'] = (function () {
// First time setup for someone else ("I'm not Mahi"): name, training days, targets.
const { put, getSetting, setSetting, dateStr } = __m['js/db.js'];
const { GOALS, ACTIVITY, suggestTargets } = __m['js/goals.js'];
const { openSheet, esc } = __m['js/ui.js'];
const { startFriendSetup } = __m['js/backup.js'];
const F = __m['js/goalform.js'];
const P = __m['js/goalplan.js'];
const { heightFrom } = __m['js/body.js'];
const NT = __m['js/notify.js'];

const WEEK = [
  ['mon', 'Monday'], ['tue', 'Tuesday'], ['wed', 'Wednesday'], ['thu', 'Thursday'],
  ['fri', 'Friday'], ['sat', 'Saturday'], ['sun', 'Sunday'],
];

// Warning sheet. Nothing is erased until RESET is typed.
function friendSetupSheet() {
  const { root, close } = openSheet(`
    <h2>Set this up for someone else?</h2>
    <div class="muted small" style="line-height:1.45">This erases everything on this phone: the plan, workouts, weigh ins, food and photos. If this is your own phone, export a backup first from Settings. A friend using their own phone has nothing of yours on it, so they can go ahead.</div>
    <label class="field">Type RESET to continue<input id="n-word" autocapitalize="characters" placeholder="RESET"></label>
    <button class="btn" data-act="go" style="background:var(--warn);color:var(--on-warn)">Erase and start setup</button>
    <button class="btn secondary" data-act="cancel">Cancel</button>`);
  root.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'cancel') return close();
    if (act !== 'go') return;
    if (root.querySelector('#n-word').value.trim() !== 'RESET') return root.querySelector('#n-word').classList.add('shake');
    await startFriendSetup();
    close();
    location.hash = '#/setup';
    location.reload();
  });
}

async function render(el) {
  if (!(await getSetting('needsSetup', false))) { location.hash = '#/today'; return; }
  el.innerHTML = `
    <div class="header"><h1>Welcome</h1></div>
    <p class="sub">A quick setup. You can change all of it later in Settings.</p>

    <div class="card">
      <h3>Your name</h3>
      <input id="s-name" placeholder="Optional" style="width:100%">
    </div>

    <div class="card">
      <h3>Training days</h3>
      <div class="small muted">Tick the days you lift and name each one, like Push or Legs.</div>
      ${WEEK.map(([k, n], i) => `
        <div class="dayrow">
          <label class="check-line" style="margin:0"><input type="checkbox" data-day="${k}" ${['mon', 'wed', 'fri'].includes(k) ? 'checked' : ''}> ${n.slice(0, 3)}</label>
          <input type="text" data-title="${k}" placeholder="Name, optional">
        </div>`).join('')}
    </div>

    <div class="card">
      <h3>Your goal</h3>
      <div class="segs goalsegs">
        ${Object.entries(GOALS).map(([k, g]) => `<button class="seg" data-goal="${k}">${g.label}</button>`).join('')}
      </div>
      <div class="small muted" id="goalhint" style="margin-top:8px">Pick one. It sets your calorie math and how your check ins react.</div>
      <div class="grid2">
        <label class="field">Current weight lb<input id="s-weight" inputmode="decimal" placeholder="lb"></label>
        <label class="field">Activity
          <select id="s-act">${Object.entries(ACTIVITY).map(([k, a]) => `<option value="${k}" ${k === 'moderate' ? 'selected' : ''}>${a.label}</option>`).join('')}</select></label>
      </div>
    </div>

    <div class="card" id="plancard" style="display:none">
      <h3>Goal plan</h3>
      <label class="check-line" style="margin:0"><input type="checkbox" id="s-plan"> Build me a week by week plan</label>
      <div class="small muted" style="margin-top:6px;line-height:1.45">Calories for every week, weight checkpoints, a cardio schedule and a printable calendar. It re checks itself from your real weight and food.</div>
      <div id="planform" style="display:none;margin-top:10px"></div>
    </div>

    <div class="card" id="targetscard">
      <h3>Daily targets</h3>
      <div class="grid2">
        <label class="field" style="margin-top:0">Calories<input id="s-kcal" inputmode="numeric" placeholder="kcal"></label>
        <label class="field" style="margin-top:0">Protein g<input id="s-pro" inputmode="numeric" placeholder="g"></label>
      </div>
      <div class="small muted" id="estnote" style="margin-top:8px;line-height:1.45">Pick a goal and enter your weight and these fill in as an estimate. You can type your own numbers instead.</div>
    </div>

    <div class="card">
      <h3>Body fat</h3>
      <div class="small muted" style="line-height:1.45">Optional. Your height lets the app turn your weekly waist and neck into body fat.</div>
      <div class="grid2">
        <label class="field">Height feet<input id="s-ft" inputmode="numeric" placeholder="5"></label>
        <label class="field">Inches<input id="s-in" inputmode="decimal" placeholder="9"></label>
      </div>
      <div class="segs" style="margin-top:10px">
        <button class="seg on" data-bsex="m">Male</button>
        <button class="seg" data-bsex="f">Female</button>
      </div>
    </div>

    <div class="card" id="s-notify">
      <h3>Notifications</h3>
      <div class="small muted" style="line-height:1.45">Optional. A red number on the app icon for what is still due today.</div>
      <button class="btn secondary" data-act="notifyon">Turn on notifications</button>
    </div>

    <div class="card"><div class="small muted" style="line-height:1.45">Your plan starts empty. After this, open Settings and use Add exercise on each day to build it. Weights are in pounds.</div></div>
    <button class="btn" data-act="finish">Finish setup</button>`;

  let goal = null;
  let planForm = null;
  const touched = { kcal: false, pro: false };
  const PLAN_TYPES = ['cut', 'bulk', 'maintain'];
  const weightNow = () => parseFloat(el.querySelector('#s-weight').value.replace(',', '.'));
  const planOn = () => el.querySelector('#s-plan').checked && PLAN_TYPES.includes(goal);
  // Shows or hides the plan form to match the goal, weight and tick box.
  const syncPlan = () => {
    const card = el.querySelector('#plancard');
    const box = el.querySelector('#planform');
    card.style.display = PLAN_TYPES.includes(goal) ? '' : 'none';
    const on = planOn();
    el.querySelector('#targetscard').style.display = on ? 'none' : '';
    const w = weightNow();
    if (!on) { box.style.display = 'none'; return; }
    box.style.display = '';
    if (!(w > 50 && w < 600)) {
      planForm = null;
      box.innerHTML = '<div class="small muted">Enter your current weight above and the plan fills in.</div>';
      return;
    }
    if (!planForm) {
      const p = F.defaultsFor(goal, w, el.querySelector('#s-act').value, dateStr());
      box.innerHTML = F.formHtml({ idp: 'sp', withType: false, withStart: false, p });
      planForm = F.mount(box, { idp: 'sp', p, isNew: true, withStart: false, activity: () => el.querySelector('#s-act').value });
    } else planForm.setBase(goal, w);
  };
  const refresh = () => {
    const w = parseFloat(el.querySelector('#s-weight').value.replace(',', '.'));
    syncPlan();
    if (!goal || !(w > 50)) return;
    const t = suggestTargets(goal, w, el.querySelector('#s-act').value);
    if (!touched.kcal) el.querySelector('#s-kcal').value = t.kcal;
    if (!touched.pro) el.querySelector('#s-pro').value = t.protein;
    el.querySelector('#estnote').textContent =
      `Estimate: about ${t.maintenance} kcal to maintain your weight, ${GOALS[goal].label.toLowerCase()} adjusts that. Your check ins fine tune it from your real weight and waist.`;
  };
  el.oninput = (e) => {
    if (e.target.id === 's-kcal') touched.kcal = true;
    if (e.target.id === 's-pro') touched.pro = true;
    if (e.target.id === 's-weight') refresh();
  };
  el.onchange = (e) => {
    if (e.target.id === 's-act') refresh();
    if (e.target.id === 's-plan') syncPlan();
  };

  let bodySex = 'm';
  el.onclick = async (e) => {
    const bs = e.target.closest('[data-bsex]');
    if (bs) {
      bodySex = bs.dataset.bsex;
      el.querySelectorAll('[data-bsex]').forEach((b) => b.classList.toggle('on', b === bs));
      return;
    }
    if (e.target.closest('[data-act]')?.dataset.act === 'notifyon') {
      const p = await NT.enable();
      const msg = p === 'granted' ? 'Notifications are on.'
        : p === 'unsupported' ? 'Open Tracker from its Home Screen icon to turn these on. You can do it later in Settings.'
        : 'Not turned on. You can change this later in Settings.';
      el.querySelector('#s-notify').innerHTML = `<h3>Notifications</h3><div class="small muted" style="line-height:1.45">${msg}</div>`;
      return;
    }
    const g = e.target.closest('[data-goal]');
    if (g) {
      goal = g.dataset.goal;
      el.querySelectorAll('[data-goal]').forEach((b) => b.classList.toggle('on', b === g));
      el.querySelector('#goalhint').textContent = GOALS[goal].hint + '.';
      planForm = null;
      refresh();
      syncPlan();
      return;
    }
    if (e.target.closest('[data-act]')?.dataset.act !== 'finish') return;
    if (!goal) return alert('Pick your goal first.');
    const wt = parseFloat(el.querySelector('#s-weight').value.replace(',', '.'));
    const kcal = parseInt(el.querySelector('#s-kcal').value, 10);
    const protein = parseInt(el.querySelector('#s-pro').value, 10);
    const keys = [...el.querySelectorAll('[data-day]')].filter((c) => c.checked).map((c) => c.dataset.day);
    if (!keys.length) return alert('Pick at least one training day.');
    const wantPlan = planOn();
    let planValues = null;
    if (wantPlan) {
      if (!(wt > 50 && wt < 600)) { el.querySelector('#s-weight').classList.add('shake'); return; }
      if (!planForm) syncPlan();
      const r = planForm.read();
      if (r.bad) { r.bad.classList.add('shake'); return; }
      planValues = r.values;
    }
    if (!wantPlan && (!(kcal > 0) || !(protein > 0))) {
      (!(kcal > 0) ? el.querySelector('#s-kcal') : el.querySelector('#s-pro')).classList.add('shake');
      return;
    }
    // Height is optional. If anything was typed it has to make sense.
    const ftText = el.querySelector('#s-ft').value.trim();
    const inText = el.querySelector('#s-in').value.trim();
    let heightIn = null;
    if (ftText || inText) {
      heightIn = heightFrom(ftText, inText);
      if (heightIn === null) {
        el.querySelector('#s-ft').classList.add('shake');
        el.querySelector('#s-in').classList.add('shake');
        return;
      }
    }
    const days = keys.map((k, i) => ({
      key: k,
      title: el.querySelector(`[data-title="${k}"]`).value.trim() || `Workout ${i + 1}`,
      subtitle: '',
    }));
    const fat = Math.round((kcal * 0.28) / 9);
    const carbs = Math.max(0, Math.round((kcal - protein * 4 - fat * 9) / 4));
    if (!wantPlan) await put('nutritionTargets', { effectiveDate: dateStr(), kcal, protein, fat, carbs, reason: 'Setup' });
    await setSetting('goal', goal);
    await setSetting('activity', el.querySelector('#s-act').value);
    if (wt > 50 && wt < 600) await put('weights', { date: dateStr(), time: '07:00', lb: Math.round(wt * 10) / 10 });
    await setSetting('days', days);
    await setSetting('userName', el.querySelector('#s-name').value.trim());
    if (heightIn !== null) await setSetting('heightIn', heightIn);
    await setSetting('bodySex', bodySex);
    await setSetting('needsSetup', false);
    if (wantPlan) {
      await P.createPlan(planValues);
      await P.applyPlanTargets(dateStr(), false);
    }
    location.hash = wantPlan ? '#/goal' : '#/today';
    location.reload();
  };
}

return { friendSetupSheet, render };
})();

/* ===== js/charts.js ===== */
__m['js/charts.js'] = (function () {
// Tiny SVG chart renderer in the app theme. No library needed, works offline.
// series: [{ type: 'bars' | 'line' | 'dots' | 'steps', points: [{x, y, color?}], color?, name?, dots? }]
const W = 360;
// Colors are CSS variables, so charts follow the chosen theme. They are set with style=, because
// SVG color attributes do not understand var().
const C = { grid: 'var(--border)', text: 'var(--muted)', blue: 'var(--accent)', light: 'var(--accent-2)', ok: 'var(--ok)', warn: 'var(--warn)' };
const COLORS = C;

function niceStep(raw) {
  const p = Math.pow(10, Math.floor(Math.log10(raw || 1)));
  const f = raw / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
}

function chartSvg({ height = 180, series, xTicks = [], yMin = null, yMax = null, invert = false, zero = false, fmt, empty = 'No data yet' }) {
  const pts = series.flatMap((s) => s.points);
  if (!pts.length) return `<div class="chart empty">${empty}</div>`;
  const f = fmt || ((v) => String(Math.round(v * 10) / 10));
  let tickStep = 1;
  const m = { l: 40, r: 10, t: 10, b: 24 };
  const pw = W - m.l - m.r;
  const ph = height - m.t - m.b;

  const xsU = [...new Set(pts.map((p) => p.x))].sort((a, b) => a - b);
  const minDelta = xsU.length > 1 ? Math.min(...xsU.slice(1).map((v, i) => v - xsU[i])) : 1;
  const hasBars = series.some((s) => s.type === 'bars');
  let x0 = xsU[0];
  let x1 = xsU[xsU.length - 1];
  if (hasBars) { x0 -= minDelta * 0.6; x1 += minDelta * 0.6; }
  else if (x0 === x1) { x0 -= 1; x1 += 1; }

  const ys = pts.map((p) => p.y);
  let lo = yMin !== null ? yMin : Math.min(...ys);
  let hi = yMax !== null ? yMax : Math.max(...ys);
  if (hasBars || zero) lo = Math.min(lo, 0);
  if (lo === hi) { lo -= 1; hi += 1; }
  const pad = (hi - lo) * 0.08;
  if (yMin === null && !(hasBars || zero)) lo -= pad;
  if (yMax === null) hi += pad;

  const step = niceStep((hi - lo) / 4);
  tickStep = step;
  const ticks = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) ticks.push(Math.round(v * 1000) / 1000);

  const X = (x) => m.l + ((x - x0) / (x1 - x0)) * pw;
  const Y = (y) => (invert ? m.t + ((y - lo) / (hi - lo)) * ph : m.t + ph - ((y - lo) / (hi - lo)) * ph);

  let out = `<svg class="chart" viewBox="0 0 ${W} ${height}" role="img">`;
  for (const t of ticks) {
    out += `<line x1="${m.l}" x2="${W - m.r}" y1="${Y(t)}" y2="${Y(t)}" style="stroke:${C.grid}" stroke-width="1"/>`;
    out += `<text x="${m.l - 6}" y="${Y(t) + 3}" style="fill:${C.text}" font-size="10" text-anchor="end">${f(t, tickStep)}</text>`;
  }
  for (const t of xTicks) {
    // Kept inside the drawing, or a label at the right edge gets cut off.
    const half = String(t.label).length * 3;
    out += `<text x="${Math.min(X(t.x), W - half)}" y="${height - 6}" style="fill:${C.text}" font-size="10" text-anchor="middle">${t.label}</text>`;
  }
  for (const s of series) {
    const col = s.color || C.blue;
    const sorted = [...s.points].sort((a, b) => a.x - b.x);
    if (s.type === 'bars') {
      // Capped so a single week or day of data is a bar, not half the chart.
      const bw = Math.min(28, Math.max(3, (minDelta / (x1 - x0)) * pw * 0.6));
      const base = Y(Math.max(lo, 0));
      for (const p of sorted) {
        const y = Y(p.y);
        out += `<rect x="${X(p.x) - bw / 2}" y="${Math.min(y, base)}" width="${bw}" height="${Math.max(1, Math.abs(base - y))}" rx="3" style="fill:${p.color || col}"/>`;
      }
    } else if (s.type === 'line') {
      out += `<polyline fill="none" style="stroke:${col}" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" points="${sorted.map((p) => `${X(p.x)},${Y(p.y)}`).join(' ')}"/>`;
      if (s.dots !== false && sorted.length < 40) for (const p of sorted) out += `<circle cx="${X(p.x)}" cy="${Y(p.y)}" r="3" style="fill:${col}"/>`;
    } else if (s.type === 'dots') {
      for (const p of sorted) out += `<circle cx="${X(p.x)}" cy="${Y(p.y)}" r="3" style="fill:${col}" fill-opacity="0.55"/>`;
    } else if (s.type === 'steps') {
      let d = '';
      sorted.forEach((p, i) => {
        d += i === 0 ? `M${X(p.x)},${Y(p.y)}` : `H${X(p.x)}V${Y(p.y)}`;
      });
      d += `H${X(x1)}`;
      out += `<path d="${d}" fill="none" style="stroke:${col}" stroke-width="2" stroke-dasharray="5 4"/>`;
    }
  }
  out += '</svg>';
  const legend = series.filter((s) => s.name).map((s) => `<span><i style="background:${s.color || C.blue}"></i>${s.name}</span>`).join('');
  return out + (legend ? `<div class="legend">${legend}</div>` : '');
}

// Label decimals follow the tick spacing, so a tight range shows 157.5 and 158.0, not 158 three times.
const autoFmt = (v, step = 1) => v.toFixed(step >= 1 ? 0 : step >= 0.1 ? 1 : 2);

return { COLORS, chartSvg, autoFmt };
})();

/* ===== js/screens/weight.js ===== */
__m['js/screens/weight.js'] = (function () {
// Weight tab: morning weigh in, trend chart, waist log.
const { getAll, put, remove, dateStr, weekStart, parseDate } = __m['js/db.js'];
const { dailyWeights, avgWindow, movingAvg, waistEntries } = __m['js/stats.js'];
const { chartSvg, COLORS, autoFmt } = __m['js/charts.js'];
const { esc, fmtDate, fmtLong, openSheet, addDays, dayNum, nowTime, r1 } = __m['js/ui.js'];
const { maybeAutoAdjust } = __m['js/autotargets.js'];
const { getSetting } = __m['js/db.js'];
const { targetFor } = __m['js/stats.js'];
const { bodyProfile, bodyFatOf, fmtHeight, openBodySheet } = __m['js/body.js'];
const { refreshBadge } = __m['js/notify.js'];

let range = 90; // days shown, 0 means all

// "Protein today 161 g" under the weigh in, when protein follows your weight.
async function proteinNote(today = dateStr()) {
  if (!(await getSetting('autoProtein', true))) return '';
  const t = await targetFor(today);
  return `Protein today ${t.protein} g`;
}

// The summary line shown once today's weight is saved.
function summaryLine(daily, today = dateStr()) {
  const last = [...daily].reverse().find((d) => d.date <= today);
  if (!last) return '';
  const avg = avgWindow(daily, last.date, 7);
  const prev = avgWindow(daily, addDays(last.date, -7), 7);
  const delta = avg !== null && prev !== null ? ` (${avg - prev >= 0 ? '+' : ''}${(avg - prev).toFixed(1)} vs last week)` : '';
  return `${last.lb.toFixed(1)} lb, 7 day avg ${avg !== null ? avg.toFixed(1) : 'n/a'}${delta}`;
}

// Weigh in card. Prefilled with the most recent weight, so usually you only edit the decimals.
function weighInHtml(daily, today = dateStr(), note = '') {
  const todayHas = daily.some((d) => d.date === today);
  if (todayHas) {
    return `<div class="card"><h3>Morning weigh in</h3><div class="name">${esc(summaryLine(daily, today))}</div>${note ? `<div class="small muted" style="margin-top:4px">${esc(note)}</div>` : ''}</div>`;
  }
  const prev = daily.length ? daily[daily.length - 1].lb : '';
  return `
    <div class="card" id="weighin">
      <h3>Morning weigh in</h3>
      <div class="weighrow">
        <input id="wi" inputmode="decimal" value="${prev === '' ? '' : prev.toFixed(1)}" placeholder="lb" aria-label="Weight in pounds">
        <span class="muted">lb</span>
      </div>
      <button class="btn" data-act="save-weight">Save</button>
      ${prev === '' ? '' : `<div class="small muted" style="margin-top:8px">Prefilled with your last weigh in.</div>`}
    </div>`;
}

async function saveWeighIn(el, again) {
  const input = el.querySelector('#wi');
  const btn = el.querySelector('[data-act="save-weight"]');
  if (btn && btn.disabled) return; // a double tap saves once
  const lb = parseFloat(String(input.value).replace(',', '.'));
  if (!(lb > 50 && lb < 600)) { input.classList.add('shake'); input.focus(); return; }
  if (btn) btn.disabled = true;
  await put('weights', { date: dateStr(), time: nowTime(), lb: r1(lb) });
  await maybeAutoAdjust(); // protein follows this weigh in right away
  await refreshBadge();
  again();
}

function rangeDaily(daily, days) {
  if (!days || !daily.length) return daily;
  const from = addDays(dateStr(), -days);
  return daily.filter((d) => d.date >= from);
}

function weightChart(daily, days, height = 190) {
  const rows = rangeDaily(daily, days);
  if (!rows.length) return '<div class="chart empty">Log a few weigh ins to see the trend.</div>';
  const avg = movingAvg(daily).filter((a) => rows.some((r) => r.date === a.date));
  const first = rows[0].date;
  const last = rows[rows.length - 1].date;
  const span = dayNum(last) - dayNum(first);
  const n = Math.min(4, Math.max(1, Math.floor(span / 7)));
  const xTicks = [];
  for (let i = 0; i <= n; i++) {
    const x = dayNum(first) + Math.round((span * i) / n);
    const d = new Date(x * 86400000);
    xTicks.push({ x, label: `${d.getUTCMonth() + 1}/${d.getUTCDate()}` });
  }
  return chartSvg({
    height,
    xTicks,
    series: [
      { type: 'dots', color: COLORS.light, name: 'Daily', points: rows.map((r) => ({ x: dayNum(r.date), y: r.lb })) },
      { type: 'line', color: COLORS.blue, name: '7 day average', dots: false, points: avg.map((a) => ({ x: dayNum(a.date), y: a.avg })) },
    ],
    fmt: autoFmt,
  });
}

function waistChart(entries, height = 150) {
  if (!entries.length) return '<div class="chart empty">Log your waist to see the trend.</div>';
  return chartSvg({
    height,
    xTicks: [],
    series: [{ type: 'line', color: COLORS.light, points: entries.map((w) => ({ x: dayNum(w.date), y: w.inches })) }],
    fmt: (v, st) => v.toFixed(st >= 0.1 ? 1 : 2),
  });
}

// Body fat for every entry that has a waist and a neck. Uses your current height.
function bodyFatChart(entries, prof, height = 150) {
  const pts = entries.map((w) => ({ x: dayNum(w.date), y: bodyFatOf(w, prof) })).filter((p) => p.y !== null);
  if (!pts.length) return '<div class="chart empty">Log your waist and neck to see body fat.</div>';
  return chartSvg({
    height,
    xTicks: [],
    series: [{ type: 'line', color: COLORS.ok, points: pts }],
    fmt: (v) => `${v.toFixed(1)}%`,
  });
}

const num = (v) => { const t = String(v).trim().replace(',', '.'); if (t === '') return null; const x = parseFloat(t); return Number.isFinite(x) ? x : NaN; };

// Line under each entry: "32 in waist, 15 in neck, 14.2% fat".
function measureText(w, prof) {
  const parts = [`${w.inches} in waist`];
  if (w.neck > 0) parts.push(`${w.neck} in neck`);
  if (w.hip > 0) parts.push(`${w.hip} in hips`);
  const bf = bodyFatOf(w, prof);
  if (bf !== null) parts.push(`${bf.toFixed(1)}% fat`);
  return parts.join(', ');
}

async function render(el, arg) {
  const today = dateStr();
  await maybeAutoAdjust(today); // also catches an edited or deleted weigh in
  const daily = await dailyWeights();
  const waist = await waistEntries();
  const entries = (await getAll('weights')).sort((a, b) => (b.date + (b.time || '')).localeCompare(a.date + (a.time || '')));
  const prof = await bodyProfile();
  const sunday = parseDate(today).getDay() === 0;
  const thisWeek = waist.filter((w) => weekStart(parseDate(w.date)) === weekStart(parseDate(today)));
  const waistThisWeek = thisWeek.some((w) => w.inches > 0);
  const neckThisWeek = thisWeek.some((w) => w.neck > 0);
  const last = waist.length ? waist[waist.length - 1] : null;
  const lastNeck = [...waist].reverse().find((w) => w.neck > 0);
  const lastHip = [...waist].reverse().find((w) => w.hip > 0);
  const latestBf = [...waist].reverse().map((w) => ({ w, bf: bodyFatOf(w, prof) })).find((x) => x.bf !== null);
  let sundayNote = '';
  if (sunday && !waistThisWeek) sundayNote = 'It is Sunday. Measure your waist and neck at the same spots as last time.';
  else if (sunday && !neckThisWeek) sundayNote = 'It is Sunday. Add your neck too so the app can work out your body fat.';
  const bfLine = !prof.heightIn
    ? `<div class="small muted" style="margin-top:10px">Add your height once to turn waist and neck into body fat.</div>
       <button class="btn secondary" data-act="height">Add height</button>`
    : `<div class="row" style="margin-top:6px"><div>Body fat${latestBf ? `<div class="meta">${fmtDate(latestBf.w.date)}, US Navy tape method</div>` : ''}</div>
         <div class="scheme">${latestBf ? `${latestBf.bf.toFixed(1)}%` : 'Log neck to see it'}</div></div>
       <button class="link" data-act="height">Height ${fmtHeight(prof.heightIn)}${prof.sex === 'f' ? ', female formula' : ''}. Change</button>`;

  el.innerHTML = `
    <div class="header"><h1>Weight</h1><a class="helpbtn" href="#/help/weight" aria-label="Help">?</a></div>
    <p class="sub">Weigh in first thing in the morning</p>
    ${weighInHtml(daily, today, await proteinNote(today))}

    <div class="card">
      <h3>Trend</h3>
      <div class="segs" style="margin-bottom:8px">
        ${[[30, '1 month'], [90, '3 months'], [0, 'All']].map(([d, l]) => `<button class="seg ${range === d ? 'on' : ''}" data-act="range" data-d="${d}">${l}</button>`).join('')}
      </div>
      ${weightChart(daily, range)}
    </div>

    <div class="card" id="bodycard">
      <h3>Waist and neck</h3>
      ${sundayNote ? `<div class="banner" style="margin:0 0 10px">${sundayNote}</div>` : ''}
      <div class="small muted">Waist, ${prof.sex === 'f' ? 'at the narrowest point' : 'at your belly button'}</div>
      <div class="weighrow">
        <input id="waist" inputmode="decimal" value="${last ? last.inches : ''}" placeholder="inches" aria-label="Waist in inches">
        <span class="muted">in</span>
      </div>
      <div class="small muted" style="margin-top:10px">Neck, just below the Adam's apple</div>
      <div class="weighrow">
        <input id="neck" inputmode="decimal" value="${lastNeck ? lastNeck.neck : ''}" placeholder="inches" aria-label="Neck in inches">
        <span class="muted">in</span>
      </div>
      ${prof.sex === 'f' ? `
      <div class="small muted" style="margin-top:10px">Hips, at the widest point</div>
      <div class="weighrow">
        <input id="hip" inputmode="decimal" value="${lastHip ? lastHip.hip : ''}" placeholder="inches" aria-label="Hips in inches">
        <span class="muted">in</span>
      </div>` : ''}
      <button class="btn secondary" data-act="save-waist">Save measurements</button>
      ${bfLine}
      <div class="small muted" style="margin-top:12px">Waist</div>
      ${waistChart(waist)}
      ${prof.heightIn ? `<div class="small muted" style="margin-top:12px">Body fat %</div>${bodyFatChart(waist, prof)}` : ''}
      ${waist.slice(-4).reverse().map((w) => `<div class="row tap" data-act="edit-waist" data-id="${w.id}"><div style="white-space:nowrap">${fmtDate(w.date)}</div><div class="scheme" style="white-space:normal;text-align:right">${measureText(w, prof)}</div></div>`).join('')}
    </div>

    <div class="card">
      <h3>Entries</h3>
      ${entries.length ? entries.slice(0, 30).map((w) => `
        <button class="row tap" data-act="edit-weight" data-id="${w.id}">
          <div style="text-align:left">${fmtLong(w.date)}<div class="meta">${esc(w.time || '')}</div></div>
          <div class="scheme">${w.lb.toFixed(1)} lb</div>
        </button>`).join('') : '<div class="muted small">No entries yet.</div>'}
    </div>`;

  el.onclick = async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === 'save-weight') return saveWeighIn(el, () => render(el));
    if (act === 'range') { range = Number(btn.dataset.d); return render(el); }
    if (act === 'save-waist') {
      const bad = (id) => { const i = el.querySelector(id); i.classList.remove('shake'); void i.offsetWidth; i.classList.add('shake'); };
      const v = num(el.querySelector('#waist').value);
      if (!(v > 10 && v < 100)) return bad('#waist');
      // Neck is optional. Blank means no neck this time.
      const neck = num(el.querySelector('#neck').value);
      if (neck !== null && !(neck > 8 && neck < 30)) return bad('#neck');
      if (neck !== null && neck >= v) return bad('#neck'); // a neck bigger than the waist is a typo
      const hipEl = el.querySelector('#hip');
      const hip = hipEl ? num(hipEl.value) : null;
      if (hip !== null && !(hip > 20 && hip < 80)) return bad('#hip');
      // Saving twice on the same day corrects today's entry instead of adding a second one.
      const same = waist.find((w) => w.date === today);
      const row = { ...(same || {}), date: today, inches: Math.round(v * 100) / 100 };
      if (neck !== null) row.neck = Math.round(neck * 100) / 100; else delete row.neck;
      if (hipEl) { if (hip !== null) row.hip = Math.round(hip * 100) / 100; else delete row.hip; }
      await put('waist', row);
      await refreshBadge();
      return render(el);
    }
    if (act === 'height') return openBodySheet(() => render(el));
    if (act === 'edit-weight') {
      const w = entries.find((x) => x.id === Number(btn.dataset.id));
      return editEntry(w, 'weights', 'lb', () => render(el));
    }
    if (act === 'edit-waist') {
      const w = waist.find((x) => x.id === Number(btn.dataset.id));
      return editMeasure(w, prof, () => render(el));
    }
  };

  // Sunday reminder on Today links here: scroll to the measurements and open the keyboard.
  if (arg === 'measure') {
    const card = el.querySelector('#bodycard');
    const box = el.querySelector('#waist');
    if (card) setTimeout(() => { card.scrollIntoView({ block: 'start' }); if (box) box.focus(); }, 50);
  }

  // Deep link: ?action=weight jumps to the input.
  if (new URLSearchParams(location.search).get('action') === 'weight') {
    const wi = el.querySelector('#wi');
    if (wi) { wi.focus(); wi.select(); }
  }
}

// Edit or delete one waist and neck entry.
function editMeasure(row, prof, done) {
  const showHip = prof.sex === 'f' || row.hip > 0;
  const { root, close } = openSheet(`
    <h2>Edit measurements</h2>
    <label class="field">Date<input id="m-date" type="date" value="${row.date}"></label>
    <label class="field">Waist inches<input id="m-waist" inputmode="decimal" value="${row.inches}"></label>
    <label class="field">Neck inches, blank for none<input id="m-neck" inputmode="decimal" value="${row.neck > 0 ? row.neck : ''}"></label>
    ${showHip ? `<label class="field">Hips inches, blank for none<input id="m-hip" inputmode="decimal" value="${row.hip > 0 ? row.hip : ''}"></label>` : ''}
    <button class="btn" data-act="save">Save</button>
    <button class="btn secondary" data-act="delete" style="color:var(--warn)">Delete entry</button>
    <button class="btn secondary" data-act="cancel">Cancel</button>`);
  root.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    if (act === 'cancel') return close();
    if (act === 'delete') { await remove('waist', row.id); await refreshBadge(); close(); return done(); }
    if (act === 'save') {
      const bad = (id) => root.querySelector(id).classList.add('shake');
      const d = root.querySelector('#m-date').value;
      const v = num(root.querySelector('#m-waist').value);
      const neck = num(root.querySelector('#m-neck').value);
      const hipEl = root.querySelector('#m-hip');
      const hip = hipEl ? num(hipEl.value) : null;
      if (!d) return bad('#m-date');
      if (!(v > 10 && v < 100)) return bad('#m-waist');
      if (neck !== null && !(neck > 8 && neck < 30 && neck < v)) return bad('#m-neck');
      if (hip !== null && !(hip > 20 && hip < 80)) return bad('#m-hip');
      const out = { ...row, date: d, inches: Math.round(v * 100) / 100 };
      if (neck !== null) out.neck = Math.round(neck * 100) / 100; else delete out.neck;
      if (hipEl) { if (hip !== null) out.hip = Math.round(hip * 100) / 100; else delete out.hip; }
      await put('waist', out);
      await refreshBadge();
      close();
      done();
    }
  });
}

function editEntry(row, store, field, done) {
  const { root, close } = openSheet(`
    <h2>Edit entry</h2>
    <label class="field">Date<input id="x-date" type="date" value="${row.date}"></label>
    <label class="field">${field === 'lb' ? 'Weight lb' : 'Waist inches'}<input id="x-val" inputmode="decimal" value="${row[field]}"></label>
    <button class="btn" data-act="save">Save</button>
    <button class="btn secondary" data-act="delete" style="color:var(--warn)">Delete entry</button>
    <button class="btn secondary" data-act="cancel">Cancel</button>`);
  root.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    if (act === 'cancel') return close();
    if (act === 'delete') { await remove(store, row.id); await refreshBadge(); close(); return done(); }
    if (act === 'save') {
      const v = parseFloat(String(root.querySelector('#x-val').value).replace(',', '.'));
      const d = root.querySelector('#x-date').value;
      const okVal = field === 'lb' ? v > 50 && v < 600 : v > 10 && v < 100;
      if (!okVal) return root.querySelector('#x-val').classList.add('shake');
      if (!d) return root.querySelector('#x-date').classList.add('shake');
      await put(store, { ...row, [field]: v, date: d });
      await refreshBadge();
      close();
      done();
    }
  });
}

return { summaryLine, weighInHtml, proteinNote, saveWeighIn, weightChart, waistChart, bodyFatChart, render };
})();

/* ===== js/screens/goal.js ===== */
__m['js/screens/goal.js'] = (function () {
// Goal tab: where you are, what this week asks of you, and the road ahead.
// Works for a cut, a lean bulk or a hold, for anyone using the app.
const { getAll, remove, setSetting, getSetting, dateStr, parseDate } = __m['js/db.js'];
const { esc, openSheet, fmtDate, dayNum } = __m['js/ui.js'];
const { dailyWeights, avgWindow, movingAvg, targetFor, foodTotals } = __m['js/stats.js'];
const { chartSvg, COLORS, autoFmt } = __m['js/charts.js'];
const { weighInHtml, saveWeighIn } = __m['js/screens/weight.js'];
const F = __m['js/goalform.js'];
const { openPrintView } = __m['js/goalprint.js'];
const P = __m['js/goalplan.js'];
const G = window.GoalCore;

const GEAR = `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const n1 = (x) => (Math.round(x * 10) / 10).toFixed(1);
const clamp01 = (x) => Math.max(0, Math.min(1, x));
const wkRange = (w) => `${fmtDate(w.start)} to ${fmtDate(w.end)}`;
const PHASE_LABEL = { cut: 'Cutting phase', bulk: 'Bulking phase', hold: 'Hold phase' };

function bar(frac, cls = '') {
  return `<div class="bar ${cls}"><i style="width:${Math.round(clamp01(frac) * 100)}%"></i></div>`;
}

function scoreRow(label, done, goal, detail = '') {
  const hit = goal > 0 && done >= goal;
  return `
    <div class="score">
      <div class="top"><span>${label}</span><span class="${hit ? 'ok' : ''}">${done} of ${goal}</span></div>
      ${bar(goal ? done / goal : 0, hit ? 'ok' : '')}
      ${detail ? `<div class="small muted" style="margin-top:4px">${detail}</div>` : ''}
    </div>`;
}

function roadChart(plan, sched, daily) {
  const planPts = [{ x: dayNum(G.addDays(plan.startDate, -1)), y: plan.startWeight }]
    .concat(sched.weeks.map((w) => ({ x: dayNum(w.end), y: w.checkpoint })));
  const avg = movingAvg(daily);
  const first = planPts[0].x;
  const last = planPts[planPts.length - 1].x;
  const xTicks = [];
  const d0 = parseDate(plan.startDate);
  for (let d = new Date(d0.getFullYear(), d0.getMonth() + 1, 1); dayNum(dateStr(d)) <= last; d = new Date(d.getFullYear(), d.getMonth() + 1, 1)) {
    const x = dayNum(dateStr(d));
    if (x > first) xTicks.push({ x, label: MONTHS[d.getMonth()] });
  }
  return chartSvg({
    height: 200, xTicks,
    series: [
      { type: 'line', color: COLORS.ok, name: 'Plan', dots: false, points: planPts },
      { type: 'dots', color: COLORS.light, name: 'Daily', points: daily.map((r) => ({ x: dayNum(r.date), y: r.lb })) },
      { type: 'line', color: COLORS.blue, name: '7 day average', dots: false, points: avg.map((a) => ({ x: dayNum(a.date), y: a.avg })) },
    ],
    fmt: autoFmt,
  });
}

function planWhy(plan, wk, sched) {
  const cardio = plan.cardioLabel || 'Cardio';
  const perDay = Math.round(sched.stairPerDay);
  if (wk.phase === 'hold') {
    if (sched.dir === 0) return `You are holding your weight, so you eat at maintenance, about ${plan.maintenance} kcal a day, and keep lifting.`;
    return `Goal weight reached, so you eat at your maintenance of about ${plan.maintenance} kcal and keep lifting.${wk.stairSessions ? ` ${cardio} ${sched.dir < 0 ? 'drops to' : 'stays at'} ${wk.stairSessions} easy sessions a week.` : ''}`;
  }
  const amount = Math.round((G.KCAL_PER_LB / 7) * wk.rate);
  if (sched.dir < 0) {
    return `Maintenance is about ${plan.maintenance} kcal. Losing ${n1(wk.rate)} lb a week needs a deficit of about ${amount} kcal a day.${perDay ? ` Your ${cardio.toLowerCase()} sessions cover about ${perDay} kcal a day of that, so you eat ${wk.kcal} kcal.` : ` So you eat ${wk.kcal} kcal.`}`;
  }
  return `Maintenance is about ${plan.maintenance} kcal. Gaining ${n1(wk.rate)} lb a week needs a surplus of about ${amount} kcal a day.${perDay ? ` Your ${cardio.toLowerCase()} sessions burn about ${perDay} kcal a day, so you eat ${wk.kcal} kcal.` : ` So you eat ${wk.kcal} kcal.`}`;
}

// When you set your own calories: what they mean for your weekly pace.
//   change per day = your kcal - maintenance - cardio kcal per day
//   lb per week = change per day x 7 / 3500
function customWhy(plan, wk, sched, cur, proj) {
  const c = plan.custom;
  const cardio = (plan.cardioLabel || 'Cardio').toLowerCase();
  const perDay = Math.round(sched.stairPerDay);
  const net = Math.round(c.kcal - plan.maintenance - sched.stairPerDay);
  const lbWk = (net * 7) / G.KCAL_PER_LB;
  const base = `You set ${c.kcal} kcal and ${c.protein} g protein yourself. Maintenance is about ${plan.maintenance} kcal${perDay ? ` and your ${cardio} burns about ${perDay} kcal a day` : ''}`;
  let pace;
  if (Math.abs(net) < 50) pace = ', so that is about maintenance.';
  else pace = `, so that is a ${net < 0 ? 'deficit' : 'surplus'} of about ${Math.abs(net)} kcal a day, around ${n1(Math.abs(lbWk))} lb a week ${net < 0 ? 'down' : 'up'}.`;
  const plans = wk.phase === 'hold' ? ` The plan would have you at ${wk.kcal} kcal.` : ` The plan suggests ${wk.kcal} kcal for ${n1(wk.rate)} lb a week.`;
  const fast = net < 0 && cur && Math.abs(lbWk) > cur * 0.01 ? ' Losing more than 1% of your body weight a week makes it harder to keep muscle, so watch your lifts.' : '';
  // proj.lbPerWeek is positive toward the goal. Say so when the scale moves the other way from this estimate.
  const real = proj && Number.isFinite(proj.lbPerWeek) ? proj.lbPerWeek * sched.dir : 0;
  const clash = Math.abs(real) >= 0.2 && Math.abs(net) >= 50 && Math.sign(real) !== Math.sign(net)
    ? ` But your scale is going ${real > 0 ? 'up' : 'down'} about ${n1(Math.abs(real))} lb a week. Trust the scale: ${real > 0 ? 'you likely eat more than you log, or your maintenance is lower than this' : 'you likely eat less than this, or your maintenance is higher'}.` : '';
  return base + pace + clash + plans + fast;
}

function nextWeekHtml(plan, sched, wk) {
  const nx = sched.weeks[wk.n];
  if (!nx) return `<div class="nextwk"><h3>Next week</h3><div class="small muted">This is the last week of the plan.</div></div>`;
  const diff = nx.checkpoint - wk.checkpoint;
  const move = Math.abs(diff) < 0.05 ? 'Same weight as this week' : `${n1(Math.abs(diff))} lb ${diff < 0 ? 'below' : 'above'} this week's goal`;
  const kcal = plan.custom ? plan.custom.kcal : nx.kcal;
  const kcalNote = plan.custom ? 'stay at your own number' : nx.kcal === wk.kcal ? 'same as this week' : `go ${nx.kcal > wk.kcal ? 'up' : 'down'} from ${wk.kcal}`;
  return `
    <div class="nextwk">
      <h3>Next week, ${wkRange(nx)}</h3>
      <div class="stats" style="margin-top:8px">
        <div><b>${n1(nx.checkpoint)}</b><span>lb by Sunday</span></div>
        <div><b>${kcal}</b><span>kcal a day</span></div>
      </div>
      <div class="small muted" style="margin-top:8px;line-height:1.45">${move}. Calories ${kcalNote}. Goal weights are 7 day averages.</div>
    </div>`;
}

function myNumbersSheet(plan, tgt, done) {
  const c = plan.custom || { kcal: tgt.kcal, protein: tgt.protein };
  const { root, close } = openSheet(`
    <h2>My calories and protein</h2>
    <div class="muted small" style="line-height:1.45">These replace the plan's numbers every week until you tap Use plan numbers. Weight goals stay the same.</div>
    <div class="grid2">
      <label class="field">Calories<input id="my-kcal" inputmode="numeric" value="${c.kcal}"></label>
      <label class="field">Protein g<input id="my-pro" inputmode="numeric" value="${c.protein}"></label>
    </div>
    <button class="btn" data-act="save">Save</button>
    <button class="btn secondary" data-act="cancel">Cancel</button>`);
  root.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'cancel') return close();
    if (act !== 'save') return;
    const kcal = parseInt(root.querySelector('#my-kcal').value, 10);
    const protein = parseInt(root.querySelector('#my-pro').value, 10);
    if (!(kcal >= 800 && kcal <= 6000) || !(protein > 0 && protein < 500)) return;
    await P.setCustom(kcal, protein);
    await P.applyPlanTargets(dateStr(), false);
    close();
    done();
  });
}

async function render(el) {
  const today = dateStr();
  const plan = await P.getPlan();
  const header = `<div class="header"><h1>Goal</h1><div class="hbtns"><a class="helpbtn" href="#/help/goal" aria-label="Help">?</a><a class="setbtn" href="#/settings">${GEAR}<span>Settings</span></a></div></div>`;

  if (!plan) {
    const history = await P.getHistory();
    el.innerHTML = `
      ${header}
      <p class="sub">Set a goal weight and the app builds the plan: calories each week, weight checkpoints and a cardio schedule. It works for cutting, a lean bulk or holding your weight.</p>
      <div class="card"><button class="btn" data-act="create">Create my plan</button></div>
      ${historyCard(history)}`;
    el.onclick = (e) => { if (e.target.closest('[data-act="create"]')) goalSheet(null, () => render(el)); };
    return;
  }

  await P.applyPlanTargets(today);
  const plan2 = await P.getPlan();
  const sched = G.buildSchedule(plan2);
  const dir = sched.dir;
  const idx = G.weekIndex(plan2, today);
  const wk = G.weekFor(sched, today) || sched.weeks[0];
  const started = idx >= 1;
  const finished = idx > sched.weeks.length;
  const daily = await dailyWeights();
  const lift = await P.liftInfo();
  const history = await P.getHistory();

  // Current weight: 7 day average when there are at least 3 weigh ins, otherwise the latest one.
  const win = daily.filter((d) => d.date >= G.addDays(today, -6) && d.date <= today);
  const latest = [...daily].reverse().find((d) => d.date <= today);
  const reliable = win.length >= 3;
  const cur = reliable ? avgWindow(daily, today, 7) : latest ? latest.lb : plan2.startWeight;
  const total = Math.abs(plan2.targetWeight - plan2.startWeight);
  const moved = dir * (cur - plan2.startWeight);
  const frac = total > 0 ? moved / total : 1;
  const toGo = Math.max(0, dir * (plan2.targetWeight - cur));

  // On track, ahead or behind.
  let status = '';
  let statusCls = 'muted';
  let hint = '';
  if (!started) {
    status = `Starts Monday, ${fmtDate(plan2.startDate)}. Week 1 target is ${n1(sched.weeks[0].checkpoint)} lb.`;
  } else if (reliable) {
    const st = G.statusFor(dir, cur - G.expectedWeight(sched, today));
    status = st.label;
    statusCls = st.kind === 'ok' ? 'ok' : st.kind === 'warn' ? 'warnc' : 'low';
    if (st.behind) hint = 'The plan re checks your calories every week from your real food and weight, so log both every day and it corrects itself.';
    if (st.fast) hint = 'Gaining much faster than planned is mostly fat. If it keeps up, the weekly re check will trim your calories.';
  } else {
    status = 'Log at least 3 weigh ins this week to see if you are on track.';
  }
  const proj = started ? G.projectFinish({ weights: daily, today, target: plan2.targetWeight, current: cur, dir }) : null;
  let projLine = '';
  if (proj && proj.reached) projLine = 'Goal weight reached. Now hold it and keep training.';
  else if (proj && proj.date) projLine = `At your real pace of ${n1(proj.lbPerWeek)} lb a week you reach ${plan2.targetWeight} lb around ${fmtDate(proj.date)}.`;
  else if (proj && proj.stalled) projLine = 'No clear trend toward the goal yet. Give it two full weeks of logging.';

  // This week.
  const s = started ? await P.weekStats(plan2, wk, today) : null;
  const food = (await foodTotals()).get(today) || { kcal: 0, protein: 0 };
  const tgt = await targetFor(today);
  const weekKcal = started ? tgt.kcal : wk.kcal;
  const left = Math.round(weekKcal - food.kcal);
  const cardio = plan2.cardioLabel || 'Cardio';

  const custom = plan2.custom || null;
  const lastMaint = (plan2.maintHistory || []).slice(-1)[0];
  const maintNote = lastMaint
    ? `Maintenance re estimated on ${fmtDate(lastMaint.date)} from your last two weeks: ${lastMaint.from} to ${lastMaint.to} kcal.`
    : 'After two weeks of logging food and weight, the app re checks your maintenance from your real results and adjusts calories on its own.';

  const weighCard = weighInHtml(daily, today, '');
  const hasCardio = wk.stairSessions > 0;

  const thisWeek = `
    <div class="card">
      <h3>Week ${wk.n} of ${sched.weeks.length}${started ? '' : ' (next)'}</h3>
      <h2>${wkRange(wk)}</h2>
      <div class="small muted">${PHASE_LABEL[wk.phase]}</div>
      <div class="stats" style="margin-top:14px">
        <div><b>${custom ? custom.kcal : wk.kcal}</b><span>kcal a day</span></div>
        <div><b>${custom ? custom.protein : wk.protein}</b><span>g protein</span></div>
        <div><b>${n1(wk.checkpoint)}</b><span>lb by Sunday</span></div>
      </div>
      <div class="small muted" style="margin-top:12px;line-height:1.45">${custom ? customWhy(plan2, wk, sched, cur, proj) : planWhy(plan2, wk, sched)}</div>
      ${finished ? '' : nextWeekHtml(plan2, sched, wk)}
      ${s ? `
      <div style="margin-top:12px">
        ${scoreRow('Weigh ins', s.weighIns, 7, s.daysSoFar < 7 ? 'Every morning, same conditions.' : '')}
        ${lift.count ? scoreRow('Lifting sessions', s.lifts, lift.count) : ''}
        ${hasCardio ? scoreRow(`${esc(cardio)} (${wk.stairMinutes} min each)`, s.stairCount, wk.stairSessions, `${s.stairMinutes} minutes logged. Steady pace you could still talk at.`) : ''}
        ${scoreRow('Days on your calorie target', s.onTarget, s.daysSoFar, s.avgKcal ? `Average ${s.avgKcal} kcal over ${s.logged} logged days. On target means between 300 under and 100 over.` : 'Log your food to see this.')}
        ${scoreRow('Days protein hit', s.proteinHit, s.daysSoFar)}
        ${scoreRow('Waist measured', s.waistDone ? 1 : 0, 1, 'Sunday morning, same spot, relaxed.')}
      </div>` : ''}
      <button class="btn" data-act="stair">Log ${esc(cardio.toLowerCase())}</button>
    </div>`;

  const todayCard = `
    <a class="card linkcard" href="#/food">
      <h3>Food today</h3>
      <div class="stats" style="justify-content:flex-start;gap:28px;text-align:left">
        <div><b>${Math.round(food.kcal)}</b><span>of ${weekKcal} kcal</span></div>
        <div><b>${Math.round(food.protein)}</b><span>of ${tgt.protein} g protein</span></div>
      </div>
      <div style="margin-top:10px">${bar(weekKcal ? food.kcal / weekKcal : 0, food.kcal > weekKcal + 100 ? 'warn' : '')}</div>
      <div class="small ${left < -100 ? 'low' : 'muted'}" style="margin-top:6px">${left >= 0 ? `${left} kcal left today` : `${-left} kcal over today`}</div>
    </a>`;

  // Weeks already under way show the calories that were really set by the end of them, not today's re estimate
  // and not a number from an older plan. Weeks ahead show your own number when you set one.
  const targetRows = await getAll('nutritionTargets');
  const setKcal = new Map();
  if (targetRows.length) {
    for (const w of sched.weeks) {
      if (w.start > today) break;
      setKcal.set(w.n, (await targetFor(w.end < today ? w.end : today, targetRows)).kcal);
    }
  }
  const rows = sched.weeks.map((w) => {
    const isNow = started && w.n === wk.n;
    const shownKcal = setKcal.has(w.n) ? setKcal.get(w.n) : custom ? custom.kcal : w.kcal;
    const done = w.end < today;
    let actual = '';
    let cls = '';
    if (done) {
      const a = avgWindow(daily, w.end, 7);
      const c = daily.filter((d) => d.date >= G.addDays(w.end, -6) && d.date <= w.end).length;
      if (a !== null && c >= 3) {
        actual = n1(a);
        const off = dir * (a - w.checkpoint);       // positive means past the checkpoint in the goal direction
        cls = dir === 0 ? (Math.abs(a - w.checkpoint) <= 1 ? 'ok' : 'low') : off >= -0.6 ? 'ok' : 'low';
      } else actual = 'n/a';
    }
    return `
      <div class="wkrow ${isNow ? 'now' : ''} ${w.milestone ? 'mile' : ''}">
        <span>${w.n}</span>
        <span>${fmtDate(w.start)} to ${fmtDate(w.end)}</span>
        <span>${n1(w.checkpoint)}</span>
        <span>${shownKcal}</span>
        <span class="${cls}">${actual}</span>
      </div>`;
  }).join('');

  const heroTitle = dir === 0 ? `Holding ${n1(plan2.startWeight)} lb` : `Road to ${n1(plan2.targetWeight)} lb`;
  const movedText = dir === 0
    ? `Plan weight ${n1(plan2.startWeight)} lb`
    : `${n1(Math.abs(moved))} lb ${moved >= 0 ? (dir < 0 ? 'down' : 'up') : (dir < 0 ? 'up' : 'down')}, ${n1(toGo)} lb to go`;

  const completeCard = finished ? `
    <div class="card">
      <h3>Plan complete</h3>
      <div class="small muted" style="line-height:1.45">${esc(G.planName(plan2))} ran ${fmtDate(plan2.startDate)} to ${fmtDate(sched.endDate)}. You are still on the hold targets. Ready for the next one?</div>
      <button class="btn" data-act="newgoal">Start a new goal</button>
    </div>` : '';

  el.innerHTML = `
    ${header}
    <p class="sub">${esc(G.planName(plan2))}</p>
    ${weighCard}
    ${completeCard}

    <div class="card goalhero">
      <h3>${heroTitle}</h3>
      <div class="goalnums">
        <div><div class="bigno">${n1(cur)}</div><div class="small muted">${reliable ? '7 day average' : latest ? 'latest weigh in' : 'start weight'}</div></div>
        ${dir === 0 ? '' : `<div class="r"><div class="bigno">${n1(plan2.targetWeight)}</div><div class="small muted">goal weight</div></div>`}
      </div>
      ${dir === 0 ? '' : `<div style="margin:12px 0 6px">${bar(frac, 'ok')}</div>`}
      <div class="small muted" style="${dir === 0 ? 'margin-top:8px' : ''}">${movedText}</div>
      <div class="status ${statusCls}">${esc(status)}</div>
      ${hint ? `<div class="small muted" style="margin-top:6px;line-height:1.45">${hint}</div>` : ''}
      ${projLine ? `<div class="small muted" style="margin-top:6px">${esc(projLine)}</div>` : ''}
      <div class="small muted" style="margin-top:6px">${dir === 0 ? `Plan runs to ${fmtDate(plan2.deadline)}.` : `Plan reaches ${n1(plan2.targetWeight)} lb on ${fmtDate(sched.reachDate)}. Ends ${fmtDate(plan2.deadline)}.`}</div>
    </div>

    ${thisWeek}
    ${todayCard}

    <div class="card">
      <h3>Plan and real weight</h3>
      ${roadChart(plan2, sched, daily)}
    </div>

    <div class="card">
      <details>
        <summary>Week by week plan</summary>
        <div class="wkhead"><span>Wk</span><span>Dates</span><span>Goal lb</span><span>kcal</span><span>Real lb</span></div>
        ${rows}
        <div class="small muted" style="margin-top:10px;line-height:1.45">Bold weeks are check points. Every 4 weeks, take a progress photo and measure your waist. Real lb is your 7 day average at the end of that week.</div>
      </details>
    </div>

    <div class="card">
      <h3>Calories and the plan</h3>
      <div class="small muted" style="line-height:1.45">${custom
        ? `You are using your own numbers, ${custom.kcal} kcal and ${custom.protein} g protein, since ${fmtDate(custom.since)}. The plan keeps its weight goals and stops changing your calories until you switch back.`
        : `${esc(maintNote)} Calories on the Food tab follow this plan. To eat a different amount, set your own numbers here and they will stick.`}</div>
      <button class="btn secondary" data-act="mynums">${custom ? 'Change my numbers' : 'Set my own calories and protein'}</button>
      ${custom ? '<button class="btn secondary" data-act="useplan">Use plan numbers</button>' : ''}
      <button class="btn secondary" data-act="print">Print calendar</button>
      <button class="btn secondary" data-act="edit">Edit goal and pace</button>
    </div>
    ${historyCard(history)}`;

  el.onclick = async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const act = b.dataset.act;
    if (act === 'save-weight') return saveWeighIn(el, () => render(el));
    if (act === 'stair') return stairSheet(plan2, () => render(el));
    if (act === 'edit') return goalSheet(plan2, () => render(el));
    if (act === 'newgoal') return goalSheet(null, () => render(el), { fresh: plan2 });
    if (act === 'print') return openPrintView(plan2, lift);
    if (act === 'mynums') return myNumbersSheet(plan2, tgt, () => render(el));
    if (act === 'useplan') { await P.clearCustom(); await P.applyPlanTargets(today, false); return render(el); }
  };
}

function historyCard(history) {
  if (!history.length) return '';
  const label = { cut: 'Cut', bulk: 'Lean bulk', maintain: 'Hold' };
  return `
    <div class="card">
      <details>
        <summary>Past goals</summary>
        ${[...history].reverse().map((h) => `
          <div class="score">
            <div class="top"><span>${esc(h.name)}</span><span class="muted">${label[h.goalType] || ''}</span></div>
            <div class="small muted">${fmtDate(h.startDate)} to ${fmtDate(h.endedOn)}, ${n1(h.startWeight)} lb${h.endWeight ? ` to ${n1(h.endWeight)} lb` : ''}, goal was ${n1(h.targetWeight)} lb</div>
          </div>`).join('')}
      </details>
    </div>`;
}

/* ---- Cardio log sheet ---- */
async function stairSheet(plan, done) {
  const today = dateStr();
  const cardio = plan.cardioLabel || 'Cardio';
  const logs = (await P.stairLogs()).slice(-6).reverse();
  const { root, close } = openSheet(`
    <h2>${esc(cardio)}</h2>
    <div class="muted small" style="line-height:1.45">Steady pace you could still talk at. The plan counts about ${plan.kcalPerStairMin} kcal a minute.</div>
    <div class="grid2">
      <label class="field">Minutes<input id="st-min" inputmode="numeric" value="${plan.stairMinutes}"></label>
      <label class="field">Date<input id="st-date" type="date" value="${today}"></label>
    </div>
    <button class="btn" data-act="save">Save</button>
    ${logs.length ? `<h3 style="margin-top:18px">Recent</h3>${logs.map((l) => `
      <div class="barrow" style="min-height:44px"><span>${fmtDate(l.date)}, ${l.minutes} min, about ${l.kcal} kcal</span>
      <button class="link" data-del="${l.id}">Delete</button></div>`).join('')}` : ''}
    <button class="btn secondary" data-act="cancel">Close</button>`);
  root.addEventListener('click', async (e) => {
    const del = e.target.closest('[data-del]');
    if (del) { await remove('cardio', Number(del.dataset.del)); close(); return done(); }
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'cancel') return close();
    if (act !== 'save') return;
    const min = parseInt(root.querySelector('#st-min').value, 10);
    const date = root.querySelector('#st-date').value || today;
    if (!(min > 0 && min < 300)) return root.querySelector('#st-min').classList.add('shake');
    await P.logStair(plan, date, min);
    close();
    done();
  });
}

/* ---- Create or edit the goal ---- */
// plan null means a new goal. opts.fresh is the plan being replaced, when there is one.
async function goalSheet(plan, done, opts = {}) {
  const today = dateStr();
  const isNew = !plan;
  const daily = await dailyWeights();
  const win = daily.filter((d) => d.date >= G.addDays(today, -6) && d.date <= today);
  const latest = daily.length ? daily[daily.length - 1].lb : null;
  const now = win.length >= 3 ? G.r1(G.mean(win.map((d) => d.lb))) : latest;
  const activity = await getSetting('activity', 'moderate');
  let p = plan;
  if (isNew) {
    const prev = opts.fresh;
    const type = prev ? (prev.goalType === 'cut' ? 'bulk' : 'cut') : 'cut';
    p = F.defaultsFor(type, now || 160, activity, today);
    if (!now) p.startWeight = '';
    p.cardioLabel = prev ? prev.cardioLabel : p.cardioLabel;
  }
  const { root, close } = openSheet(`
    <h2>${isNew ? (opts.fresh ? 'Start a new goal' : 'Create your plan') : 'Edit goal and pace'}</h2>
    ${F.formHtml({ idp: 'g', withType: true, withStart: true, p })}
    <button class="btn" data-act="save">${isNew ? 'Create plan' : 'Save'}</button>
    ${isNew ? '' : `<button class="btn secondary" data-act="restart">Restart plan from this week</button>
      <button class="btn secondary" data-act="newgoal">Start a new goal</button>
      <button class="btn secondary" data-act="off" style="color:var(--warn)">Turn off the plan</button>`}
    <button class="btn secondary" data-act="cancel">Cancel</button>`);
  const form = F.mount(root, { idp: 'g', withType: true, withStart: true, p, isNew, activity: () => activity });

  const armed = {};
  root.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const a = btn.dataset.act;
    if (a === 'cancel') return close();
    if (a === 'newgoal') { close(); return goalSheet(null, done, { fresh: plan }); }

    if (a === 'restart' || a === 'off') {
      if (!armed[a]) { armed[a] = true; btn.textContent = 'Tap again to confirm'; return; }
      if (a === 'off') await P.removePlan();
      else await P.savePlan({ ...plan, startDate: G.mondayOf(today), startWeight: now ? G.r1(now) : plan.startWeight, createdAt: today });
      close();
      return done();
    }

    if (a !== 'save') return;
    const r = form.read();
    if (r.bad) return r.bad.classList.add('shake');
    if (isNew) await P.createPlan(r.values);
    else {
      await setSetting('goal', r.values.goalType);
      await P.savePlan({ ...plan, ...r.values, maintUpdatedAt: plan.maintenance === r.values.maintenance ? plan.maintUpdatedAt : today });
    }
    await P.applyPlanTargets(today, false);
    close();
    done();
  });
}

return { render };
})();

/* ===== js/checkin.js ===== */
__m['js/checkin.js'] = (function () {
// Check in every 14 days: compares weight, waist and lifts, then suggests a calorie change.
const { getAll, put, dateStr, getSetting } = __m['js/db.js'];
const { addDays, diffDays } = __m['js/ui.js'];
const { rebaseline } = __m['js/autotargets.js'];
const { GOALS, checkInCases } = __m['js/goals.js'];
const { dailyWeights, avgWindow, waistEntries, targetFor, liftData } = __m['js/stats.js'];

const RULES = {
  weightDrop: -0.5,   // lb change in the weekly average that counts as dropping
  waistGrow: 0.25,    // inches change that counts as growing
  liftsShare: 0.5,    // share of lifts that must be up
};

// Is a check in due, and can we compute one?
async function checkInStatus(today = dateStr()) {
  const daily = await dailyWeights();
  if (!daily.length) return { due: false };
  const done = (await getAll('checkIns')).sort((a, b) => b.date.localeCompare(a.date));
  const base = done.length ? done[0].date : daily[0].date;
  if (diffDays(base, today) < 14) return { due: false };
  const now = avgWindow(daily, today, 7);
  const before = avgWindow(daily, addDays(today, -14), 7);
  if (now === null || before === null) return { due: false, waiting: true };
  return { due: true };
}

async function liftsTrend(today) {
  let up = 0;
  let total = 0;
  const recent = addDays(today, -14);
  const prior = addDays(today, -28);
  const { byEx, sessions, exercises } = await liftData();
  for (const [exId, wm] of byEx) {
    const ex = exercises.get(exId);
    if (!ex) continue;
    const best = (from, to) => {
      let b = null;
      for (const sets of wm.values()) for (const s of sets) {
        const ses = sessions.get(s.sessionId);
        if (!ses || ses.date < from || ses.date >= to) continue;
        // Assisted: less help is better, then more reps.
        const v = ex.kind === 'assisted' ? s.reps / 100 - (s.weight || 0) : s.weight > 0 ? s.weight * (1 + s.reps / 30) : s.reps;
        b = b === null ? v : Math.max(b, v);
      }
      return b;
    };
    const a = best(recent, addDays(today, 1));
    const b = best(prior, recent);
    if (a === null || b === null) continue;
    total += 1;
    if (a > b + 1e-6) up += 1;
  }
  return { up, total, going: total >= 3 && up / total >= RULES.liftsShare };
}

async function computeCheckIn(today = dateStr()) {
  const daily = await dailyWeights();
  const now = avgWindow(daily, today, 7);
  const before = avgWindow(daily, addDays(today, -14), 7);
  const dW = now - before;

  const waist = await waistEntries();
  let dWaist = null;
  if (waist.length >= 2) {
    const latest = waist[waist.length - 1];
    const older = waist.filter((w) => diffDays(w.date, latest.date) >= 7);
    if (older.length) {
      // the entry closest to 14 days before the latest one
      const target = addDays(latest.date, -14);
      older.sort((a, b) => Math.abs(diffDays(a.date, target)) - Math.abs(diffDays(b.date, target)));
      dWaist = latest.inches - older[0].inches;
    }
  }

  const lifts = await liftsTrend(today);
  const target = await targetFor(today);

  // Your goal decides what counts as a problem. A goal plan wins over the older goal setting,
  // so a lean build is judged as a build. No goal saved means bulking, the original rules.
  const plan = await __m['js/goalplan.js'].getPlan();
  const goal = plan && GOALS[plan.goalType] ? plan.goalType : await getSetting('goal', 'bulk');
  const waistGrowing = dWaist !== null && dWaist >= RULES.waistGrow;
  const cases = checkInCases(goal, { dW, weight: now, waistGrowing });
  const options = [];
  let headline;
  if (cases.length > 1) {
    headline = 'Signals conflict: ' + cases.map((c) => c.headline.replace(/\.$/, '').toLowerCase()).join(', but ') + '. You choose.';
    for (const c of cases) for (const o of c.options) if (!options.some((x) => x.delta === o.delta)) options.push(o);
  } else if (cases.length === 1) {
    headline = cases[0].headline;
    options.push(...cases[0].options);
  } else if (lifts.going) {
    headline = goal === 'cut' ? 'On track. Weight is coming down and your lifts are holding or rising.' : "It's working, keep going.";
  } else {
    headline = goal === 'cut' ? 'On track. Keep going.' : 'Weight and waist are steady. No change needed.';
  }

  const parts = [
    `Goal: ${GOALS[goal].label}`,
    `Weekly average weight ${now.toFixed(1)} lb, ${dW >= 0 ? '+' : ''}${dW.toFixed(1)} vs two weeks ago`,
    dWaist === null ? 'Waist: not enough entries' : `Waist ${dWaist >= 0 ? '+' : ''}${dWaist.toFixed(2)} in`,
    lifts.total ? `Lifts up: ${lifts.up} of ${lifts.total}` : 'Lifts: not enough data',
  ];
  return { date: today, headline, parts, options, kcal: target.kcal, signals: { dW, dWaist, lifts } };
}

async function applyDelta(c, delta) {
  const t = await targetFor(c.date);
  const kcal = t.kcal + delta;
  const carbs = Math.max(0, Math.round((kcal - t.protein * 4 - t.fat * 9) / 4));
  await put('nutritionTargets', {
    effectiveDate: c.date, kcal, protein: t.protein, fat: t.fat, carbs,
    reason: `Check in ${delta > 0 ? '+' : ''}${delta} kcal`,
  });
  await rebaseline(c.date);
}

async function saveCheckIn(c, applied, delta = null) {
  await put('checkIns', {
    date: c.date, summary: `${c.headline} ${c.parts.join('. ')}.`,
    suggestion: c.options.map((o) => o.label).join(' or ') || 'None', applied, appliedDelta: delta,
  });
}

return { RULES, checkInStatus, computeCheckIn, applyDelta, saveCheckIn };
})();

/* ===== js/photos.js ===== */
__m['js/photos.js'] = (function () {
// Progress photos: compressed, stored on this phone only.
const { put, dateStr } = __m['js/db.js'];

const urls = new Map();
function photoUrl(p) {
  if (!p.blob) return '';
  if (!urls.has(p.id)) urls.set(p.id, URL.createObjectURL(p.blob));
  return urls.get(p.id);
}

function compress(file, maxSide = 1080, quality = 0.8) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * scale);
      c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      c.toBlob((b) => { URL.revokeObjectURL(url); b ? resolve(b) : reject(new Error('Could not compress the photo.')); }, 'image/jpeg', quality);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read the photo.')); };
    img.src = url;
  });
}

async function savePhoto(file) {
  const blob = await compress(file);
  return put('photos', { date: dateStr(), blob });
}

return { photoUrl, savePhoto };
})();

/* ===== js/skip.js ===== */
__m['js/skip.js'] = (function () {
// Skip a training day: ask why, offer a mini workout, and log the choice.
const { getAll, getAllByIndex, put, remove, getSetting, setSetting, dateStr, weekStart } = __m['js/db.js'];
const { loadPlan } = __m['js/targets.js'];
const { esc, openSheet } = __m['js/ui.js'];

const { currentGym, planDay, isEdge, atOther } = __m['js/gym.js'];

const REASONS = [
  'Sick', 'Injured or sore', 'Tired', 'School', 'Work', 'No time', 'Gym closed or too busy', 'Other',
];

// Dips, chin ups and hanging knee raises: all bodyweight, all at the same station.
const MINI_DEFAULT = ['dips', 'chinUp', 'hangingKneeRaise'];

async function miniExerciseIds() {
  const { exercises } = await loadPlan();
  const saved = await getSetting('miniWorkout', null);
  const ids = Array.isArray(saved) ? saved : MINI_DEFAULT;
  return ids.filter((id) => exercises.has(id));
}

// One plan slot per mini exercise. A slot on the skipped day wins, otherwise the first one in the plan.
async function miniSlots(day) {
  const { exercises, slots } = await loadPlan();
  const ids = await miniExerciseIds();
  const gym = await currentGym();
  const here = slots.filter((s) => isEdge(s.day) === (gym === 'edge'));
  const out = [];
  for (const id of ids) {
    const mine = here.filter((s) => s.exerciseId === id || (gym === 'edge' && s.exerciseId === atOther(id)));
    const pick = mine.find((s) => s.day === planDay(day, gym)) || mine[0] || slots.find((s) => s.exerciseId === id);
    if (pick) out.push({ slot: pick, name: exercises.get(id).name });
  }
  return out;
}

async function findSession(day) {
  const ws = weekStart();
  const today = dateStr();
  const mine = (await getAll('sessions')).filter((s) =>
    !s.imported && s.day === day && (s.date === today || (!s.finishedAt && s.weekStart === ws)));
  return mine.sort((a, b) => a.id - b.id).pop() || null;
}

async function clearSets(sessionId) {
  for (const r of await getAllByIndex('sets', 'sessionId', sessionId)) await remove('sets', r.id);
}

// Log the skip. With mini = true the session stays open so the mini workout can be logged in it.
async function recordSkip(day, reason, note, mini) {
  const ws = weekStart();
  let session = await findSession(day);
  if (session) await clearSets(session.id); // only reachable while nothing is logged
  const slots = mini ? (await miniSlots(day)).map((m) => m.slot.id) : [];
  session = {
    ...(session || {}),
    date: dateStr(), day, weekStart: ws, startedAt: Date.now(),
    finishedAt: mini ? null : Date.now(),
    notes: '', exerciseNotes: {},
    skipped: true, skipReason: reason, skipNote: note || '',
    mini: !!mini, miniSlotIds: slots, gym: await currentGym(),
  };
  // Skipping one day never skips the days it was going to be combined with.
  delete session.comboDays;
  delete session.comboSlotIds;
  session.id = await put('sessions', session);
  // A mini workout is real data, so it counts as the baseline week. A plain skip does not.
  if (mini && !(await getSetting('baselineWeek', null))) await setSetting('baselineWeek', ws);
  return session;
}

async function undoSkip(session) {
  await clearSets(session.id);
  await remove('sessions', session.id);
}

// Sheet 1 asks why. Sheet 2 offers the mini workout. onDone(session, wantsMini) runs after logging.
async function openSkipSheet(day, dayTitle, onDone) {
  const mini = await miniSlots(day);
  const { root, close } = openSheet(`
    <h2>Skip ${esc(dayTitle)}?</h2>
    <p class="muted">Why are you skipping today?</p>
    <div class="segs" id="reasons">
      ${REASONS.map((r, i) => `<button class="seg ${i === 0 ? 'on' : ''}" data-act="reason" data-val="${esc(r)}">${esc(r)}</button>`).join('')}
    </div>
    <label class="field">Note (optional)<input id="skip-note" placeholder="Anything to remember"></label>
    <button class="btn" data-act="next">Continue</button>
    <button class="btn secondary" data-act="cancel">Cancel</button>`);
  let reason = REASONS[0];
  root.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const act = b.dataset.act;
    if (act === 'cancel') return close();
    if (act === 'reason') {
      reason = b.dataset.val;
      root.querySelectorAll('[data-act=reason]').forEach((x) => x.classList.toggle('on', x === b));
      return;
    }
    if (act === 'next') {
      const note = root.querySelector('#skip-note').value.trim();
      if (!mini.length) {
        const s = await recordSkip(day, reason, note, false);
        close();
        return onDone(s, false);
      }
      root.innerHTML = `
        <h2>Do a mini workout instead?</h2>
        <p class="muted">Quick and short, just the key lifts:</p>
        ${mini.map((m) => `<div class="row"><div class="name">${esc(m.name)}</div><div class="scheme">${m.slot.sets} x ${m.slot.repMin} to ${m.slot.repMax}</div></div>`).join('')}
        <button class="btn" data-act="yes">Yes, start the mini workout</button>
        <button class="btn secondary" data-act="no">No, just log the skip</button>`;
      root.onclick = async (ev) => {
        const a = ev.target.closest('[data-act]')?.dataset.act;
        if (a !== 'yes' && a !== 'no') return;
        const s = await recordSkip(day, reason, note, a === 'yes');
        close();
        onDone(s, a === 'yes');
      };
    }
  });
}

// Settings: pick which exercises make up the mini workout.
async function openMiniPicker(onDone) {
  const { exercises } = await loadPlan();
  const current = new Set(await miniExerciseIds());
  const list = [...exercises.values()].filter((x) => x.gym !== 'edge').sort((a, b) => a.name.localeCompare(b.name));
  const { root, close } = openSheet(`
    <h2>Mini workout</h2>
    <p class="muted">What you can offer yourself on a skipped day. Keep it to three or four.</p>
    ${list.map((x) => `<label class="check-line"><input type="checkbox" data-id="${esc(x.id)}" ${current.has(x.id) ? 'checked' : ''}> ${esc(x.name)}</label>`).join('')}
    <button class="btn" data-act="save">Save</button>
    <button class="btn secondary" data-act="cancel">Cancel</button>`);
  root.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'cancel') return close();
    if (act === 'save') {
      const ids = [...root.querySelectorAll('input[data-id]')].filter((i) => i.checked).map((i) => i.dataset.id);
      await setSetting('miniWorkout', ids);
      close();
      onDone();
    }
  });
}

return { REASONS, MINI_DEFAULT, miniExerciseIds, miniSlots, recordSkip, undoSkip, openSkipSheet, openMiniPicker };
})();

/* ===== js/screens/today.js ===== */
__m['js/screens/today.js'] = (function () {
const { getAll, getAllByIndex, getSetting, dayKey, dateStr, weekStart, parseDate } = __m['js/db.js'];
const { getDays, DAY_NAMES } = __m['js/seed.js'];
const { isTimed } = __m['js/progression.js'];
const { maybeAutoAdjust, undoAuto, dismissAuto } = __m['js/autotargets.js'];
const { friendSetupSheet } = __m['js/screens/setup.js'];
const { ensureWeekTargets, weekTargets, isBaselineWeek, loadPlan } = __m['js/targets.js'];
const { currentGym, setGym, hasEdge, planDay, gymOf, slotCounts, gymButtons } = __m['js/gym.js'];
const { dailyWeights, waistEntries, targetFor } = __m['js/stats.js'];
const { weighInHtml, proteinNote, saveWeighIn } = __m['js/screens/weight.js'];
const { checkInStatus, computeCheckIn, applyDelta, saveCheckIn } = __m['js/checkin.js'];
const { backupDue, exportJsonFile } = __m['js/backup.js'];
const { savePhoto } = __m['js/photos.js'];
const { esc } = __m['js/ui.js'];
const { openSkipSheet } = __m['js/skip.js'];
const GP = __m['js/goalplan.js'];
const { measuredThisWeek } = __m['js/body.js'];
const { refreshBadge } = __m['js/notify.js'];
const { safe } = __m['js/errlog.js'];

const GEAR = `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>`;

function nextTrainingDay(from, keys) {
  for (let i = 1; i <= 7; i++) {
    const d = new Date(from.getFullYear(), from.getMonth(), from.getDate() + i);
    const k = dayKey(d);
    if (keys.includes(k)) return k;
  }
  return keys[0];
}

async function render(el) {
  const now = new Date();
  const today = dateStr(now);
  const key = dayKey(now);
  const long = now.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
  const ws = weekStart(now);
  await ensureWeekTargets(ws);
  await maybeAutoAdjust(today);
  const days = await getDays();
  const dmap = new Map(days.map((d) => [d.key, d]));
  const userName = await getSetting('userName', '');

  const { slots: allSlots, exercises: allEx } = await loadPlan();
  const baseline = await isBaselineWeek(ws);
  const targets = await weekTargets(ws);
  // Seconds from timed holds are not reps, so they stay out of the rep goal.
  const counts = await slotCounts();
  const gym = await currentGym();
  const live = new Set(allSlots.filter((s) => counts(ws, s) && !isTimed(allEx.get(s.exerciseId))).map((s) => s.id));
  let goal = 0;
  for (const r of targets.values()) if (live.has(r.slotId)) goal += r.totalRepGoal || 0;
  const weekLine = baseline ? 'Baseline week, log what you lift' : `Week goal ${goal} reps`;

  // Workout card
  let workout = '';
  await safe('Today workout card', async () => {
  const info = dmap.get(key);
  if (info) {
    const sessions = (await getAll('sessions')).filter((s) =>
      !s.imported && (s.day === key || (s.comboDays || []).includes(key)) && (s.date === today || s.weekStart === ws)); // done on another day this week still counts
    let sess = sessions.sort((a, b) => a.id - b.id).pop();
    // A workout that was only opened, with nothing logged, has not really started.
    if (sess && !sess.skipped && !sess.finishedAt) {
      const logged = (await getAllByIndex('sets', 'sessionId', sess.id)).some((r) => r.completed);
      if (!logged) sess = undefined;
    }
    const n = allSlots.filter((s) => s.day === planDay(key, sess ? gymOf(sess) : gym)).length;
    const skippedOnly = sess && sess.skipped && !sess.mini;
    const gymNote = sess && !skippedOnly && gymOf(sess) === 'edge' ? 'At Edge Fitness. ' : '';
    const label = !n ? 'Add exercises' : !sess ? 'Start workout' : skippedOnly ? 'View skipped day' : sess.finishedAt ? 'View summary' : 'Resume';
    const skipNote = skippedOnly ? `Skipped${sess.date === today ? ' today' : ''}: ${esc(sess.skipReason || 'no reason')}. ` : '';
    const href = n ? `#/workout/${sess ? sess.day : key}` : '#/settings';
    const comboNote = sess && sess.comboDays ? `Combined with ${sess.comboDays.filter((k) => k !== key).map((k) => DAY_NAMES[k]).join(' and ')}. ` : '';
    workout = `
      <div class="card">
        <h3>Today's workout</h3>
        <h2>${esc(info.title)}</h2>
        <div class="muted">${esc(info.subtitle || '')}</div>
        <div class="small muted" style="margin-top:8px">${skipNote}${comboNote}${gymNote}${n} exercises. ${weekLine}.</div>
        ${!sess && await hasEdge() ? gymButtons(gym) : ''}
        <a class="btn" href="${href}" style="text-decoration:none;text-align:center;line-height:52px">${label}</a>
        ${n && !sess ? `<a class="link" href="#/workout/${key}?combine" style="display:block;text-align:center;line-height:44px;margin-top:8px;text-decoration:none">Combine with a missed day</a>` : ''}
        ${n && !sess ? `<button class="link" data-act="skipday" data-day="${key}" style="display:block;margin:0 auto">Skip this day</button>` : ''}
      </div>`;
  } else {
    const next = nextTrainingDay(now, days.map((d) => d.key));
    const ninfo = dmap.get(next);
    const n = allSlots.filter((s) => s.day === planDay(next, gym)).length;
    workout = `
      <div class="card">
        <h3>Today</h3>
        <h2>Rest day</h2>
        <div class="muted" style="margin-top:6px">Next up: ${DAY_NAMES[next]}, ${esc(ninfo.title)} (${n} exercises)</div>
        <div class="small muted" style="margin-top:6px">${weekLine}.</div>
        <a class="btn secondary" href="#/workout" style="text-decoration:none;text-align:center;line-height:52px">See this week</a>
      </div>`;
  }
  });

  // Weigh in
  const weigh = await safe('Today weigh in', async () => weighInHtml(await dailyWeights(), today, await proteinNote(today)));

  // Food summary
  const food = await safe('Today food card', async () => {
  const entries = await getAllByIndex('foodEntries', 'date', today);
  const tgt = await targetFor(today);
  const kcal = entries.reduce((a, e) => a + (e.kcal || 0), 0);
  const pro = entries.reduce((a, e) => a + (e.protein || 0), 0);
  return `
    <a class="card linkcard" href="#/food">
      <h3>Food today</h3>
      <div class="stats" style="justify-content:flex-start;gap:28px;text-align:left">
        <div><b>${Math.round(kcal)}</b><span>of ${tgt.kcal} kcal</span></div>
        <div><b>${Math.round(pro)}</b><span>of ${tgt.protein} g protein</span></div>
      </div>
    </a>`;
  });

  // Banners and prompts
  const banners = [];
  await safe('Today targets banner', async () => {
  const auto = await getSetting('autoUndo', null);
  if (auto) {
    const parts = [];
    if (auto.to.protein !== auto.from.protein) parts.push(`protein ${auto.from.protein} to ${auto.to.protein} g`);
    if (auto.to.kcal !== auto.from.kcal) parts.push(`calories ${auto.from.kcal} to ${auto.to.kcal}`);
    banners.push(`<div class="card"><h3>Targets updated</h3>
      <div>Your weight is about ${auto.weight} lb, so your ${parts.join(' and ')}. Same ratio as before.</div>
      <button class="btn secondary" data-act="autook">Got it</button>
      <button class="btn secondary" data-act="autoundo" style="color:var(--warn)">Undo and stop following my weight</button></div>`);
  }
  });
  if (await safe('Today backup banner', () => backupDue(), false)) {
    banners.push(`<div class="card"><h3>Backup</h3><div>It has been a week since your last backup.</div>
      <button class="btn secondary" data-act="backup">Back up now</button></div>`);
  }
  let checkCard = null;
  await safe('Today check in', async () => {
  const st = await checkInStatus(today);
  const planOwnsCalories = !!(await GP.getPlan());
  if (st.due && !planOwnsCalories) {
    checkCard = await computeCheckIn(today);
    banners.push(`
      <div class="card" id="checkin">
        <h3>Check in</h3>
        <h2>${esc(checkCard.headline)}</h2>
        ${checkCard.parts.map((p) => `<div class="muted small">${esc(p)}</div>`).join('')}
        ${checkCard.options.map((o, i) => `<button class="btn" data-act="apply" data-i="${i}">${esc(o.label)}</button>`).join('')}
        <button class="btn secondary" data-act="dismiss">${checkCard.options.length ? 'Dismiss' : 'Got it'}</button>
      </div>`);
  }
  });
  const d = parseDate(today);
  await safe('Today photo banner', async () => {
  if (d.getDate() <= 7) {
    const photos = await getAll('photos');
    if (!photos.some((p) => p.date.slice(0, 7) === today.slice(0, 7))) {
      banners.push(`<div class="card"><h3>Monthly progress photo</h3><div>Same spot, same lighting.</div>
        <label class="btn" style="text-align:center;line-height:52px">Take photo
          <input type="file" id="photo" accept="image/*" capture="environment" hidden></label></div>`);
    }
  }
  });
  // extras.js loads after this file, so look it up when Today draws.
  const reportCard = await safe('Today report card', () => __m['js/extras.js'].todayCardHtml(today));
  // Sunday reminder, shown at the very top until both waist and neck are logged this week.
  let sundayTop = '';
  await safe('Today Sunday reminder', async () => {
  if (d.getDay() === 0) {
    const m = await measuredThisWeek(ws);
    if (!m.waist || !m.neck) {
      const msg = !m.waist
        ? 'Measure your waist and neck today, same spots as last time.'
        : 'Your waist is logged. Add your neck so the app can work out your body fat.';
      sundayTop = `<a class="banner linkcard" id="sundaytop" href="#/weight/measure" style="margin:0 0 12px">
        <b>It is Sunday.</b> ${msg}<div class="small" style="margin-top:6px;color:var(--ok);font-weight:600">Tap to log</div></a>`;
    }
  }
  });

  el.innerHTML = `
    <div class="header">
      <h1>Today</h1>
      <div class="hbtns"><a class="helpbtn" href="#/help/today" aria-label="Help">?</a><a class="setbtn" href="#/settings">${GEAR}<span>Settings</span></a></div>
    </div>
    <p class="sub">${userName ? `Hi ${esc(userName)}. ` : ''}${long}</p>
    ${sundayTop}
    ${weigh}
    ${banners.join('')}
    ${reportCard}
    ${workout}
    ${food}
    <button class="link notme" data-act="notme">${!userName || userName === 'Mahi' ? "I'm not Mahi" : 'Set up for someone else'}</button>
  `;

  el.onclick = async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const act = b.dataset.act;
    if (act === 'save-weight') return saveWeighIn(el, () => render(el));
    if (act === 'backup') { await exportJsonFile(); return render(el); }
    if (act === 'apply') {
      if (b.disabled) return; // a double tap changes the calories once
      b.disabled = true;
      const o = checkCard.options[Number(b.dataset.i)];
      await applyDelta(checkCard, o.delta);
      await saveCheckIn(checkCard, true, o.delta);
      return render(el);
    }
    if (act === 'autook') { await dismissAuto(); return render(el); }
    if (act === 'autoundo') { await undoAuto(today); return render(el); }
    if (act === 'notme') return friendSetupSheet();
    if (act === 'gym') { await setGym(b.dataset.val); return render(el); }
    if (act === 'skipday') {
      const info = dmap.get(b.dataset.day);
      return openSkipSheet(b.dataset.day, info.title, (session, mini) => {
        if (mini) location.hash = `#/workout/${b.dataset.day}`;
        else render(el);
      });
    }
    if (act === 'dismiss') { await saveCheckIn(checkCard, false); return render(el); }
  };
  el.onchange = async (e) => {
    if (e.target.id === 'photo' && e.target.files[0]) {
      try { await savePhoto(e.target.files[0]); } catch (err) { alert(String(err.message || err)); }
      render(el);
    }
  };
  safe('App icon badge', () => refreshBadge());
}

return { render };
})();

/* ===== js/plan.js ===== */
__m['js/plan.js'] = (function () {
const { isTimed } = __m['js/progression.js'];
// Plan editing: add, remove, reorder and create exercises. Used by Settings and by the session screen.
const { getAll, getAllByIndex, put, putMany, remove } = __m['js/db.js'];
const { refreshAfterPlanEdit } = __m['js/targets.js'];
const { isEdge, atOther, sameAnywhere, edgeVersion } = __m['js/gym.js'];
const { DAY_NAMES } = __m['js/seed.js'];
const { esc, fmtW, openSheet } = __m['js/ui.js'];

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'exercise';
const num = (v) => { const x = parseFloat(String(v).replace(",", ".")); return x >= 0 ? x : null; };
const int = (v) => { const x = parseInt(v, 10); return x >= 0 ? x : null; };

async function createExercise({ name, kind = 'weighted', increment = 5, weightLadder = null, timed = false }) {
  const id = `${slug(name)}_${Math.random().toString(36).slice(2, 6)}`;
  const ex = { id, name, kind, increment, weightLadder, notes: '', custom: true, timed };
  await put('exercises', ex);
  return ex;
}

async function addSlot(day, ex, o) {
  const slots = await getAllByIndex('planSlots', 'day', day);
  const ids = new Set(slots.map((s) => s.id));
  let id = `${day}_${ex.id}`;
  let n = 2;
  while (ids.has(id)) id = `${day}_${ex.id}_${n++}`;
  const order = slots.length ? Math.max(...slots.map((s) => s.order)) + 1 : 0;
  const slot = {
    id, day, order, exerciseId: ex.id, label: o.label || ex.name,
    sets: o.sets, repMin: o.repMin, repMax: o.repMax,
    amrap: !!o.amrap, partialsOnLastSet: !!o.partials, defaultScheme: false,
    startWeight: o.startWeight ?? null, variants: null, notes: o.notes || '',
  };
  await put('planSlots', slot);
  return slot;
}

async function removeSlot(slotId) { await remove('planSlots', slotId); }

async function moveSlot(slotId, dir) {
  const slot = (await getAll('planSlots')).find((s) => s.id === slotId);
  if (!slot) return;
  const list = (await getAllByIndex('planSlots', 'day', slot.day)).sort((a, b) => a.order - b.order);
  const i = list.findIndex((s) => s.id === slotId);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= list.length) return;
  [list[i], list[j]] = [list[j], list[i]];
  list.forEach((s, k) => { s.order = k; });
  await putMany('planSlots', list);
}

// Sheet for adding an exercise to a day, either one you already have or a brand new one.
async function openAddExercise(day, onDone) {
  // Each gym lists its own machines. At Edge, a machine without an Edge copy yet gets one when you add it.
  const edge = isEdge(day);
  const every = (await getAll('exercises')).sort((a, b) => a.name.localeCompare(b.name));
  const ids = new Set(every.map((e) => e.id));
  const exercises = every.filter((e) => (edge ? e.gym === 'edge' || !ids.has(atOther(e.id)) : e.gym !== 'edge'));
  const slots = await getAll('planSlots');
  const here = new Set(slots.filter((s) => s.day === day).map((s) => s.exerciseId));
  const opts = exercises.map((e) => `<option value="${e.id}">${esc(e.name)}${here.has(e.id) ? ' (already on this day)' : ''}</option>`).join('');

  const { root, close } = openSheet(`
    <h2>Add exercise to ${DAY_NAMES[day]}</h2>
    <div class="segs" style="margin-top:10px">
      <button class="seg on" data-tab="lib">From my exercises</button>
      <button class="seg" data-tab="new">New exercise</button>
    </div>
    <div id="tab-lib">
      <label class="field">Exercise<select id="a-ex">${opts}</select></label>
    </div>
    <div id="tab-new" hidden>
      <label class="field">Name<input id="n-name" placeholder="Example: Cable lateral raise"></label>
      <label class="field">Type
        <select id="n-kind">
          <option value="weighted">Weights</option>
          <option value="bodyweight">Bodyweight</option>
          <option value="assisted">Assisted (lower is better)</option>
        </select></label>
      <label class="check-line"><input type="checkbox" id="n-timed"> Timed hold, log seconds (plank, wall sit)</label>
      <label class="field">Step size when you move up (lb, or seconds for a timed hold)<input id="n-inc" inputmode="decimal" value="5"></label>
      <label class="field">Weight stack, optional (for example 33, 38, 44)<input id="n-ladder"></label>
    </div>
    <div class="grid3">
      <label class="field">Sets<input id="a-sets" inputmode="numeric" value="3"></label>
      <label class="field">Reps or seconds from<input id="a-min" inputmode="numeric" value="8"></label>
      <label class="field">Reps or seconds to<input id="a-max" inputmode="numeric" value="12"></label>
    </div>
    <label class="field">Starting weight, optional<input id="a-start" inputmode="decimal"></label>
    <label class="check-line"><input type="checkbox" id="a-amrap"> Take every set to failure (AMRAP)</label>
    <label class="check-line"><input type="checkbox" id="a-half"> Half reps on the last set</label>
    <button class="btn" data-act="add">Add to ${DAY_NAMES[day]}</button>
    <button class="btn secondary" data-act="cancel">Cancel</button>
  `);

  let tab = 'lib';
  const q = (id) => root.querySelector(id);
  const prefill = () => {
    const s = slots.find((x) => x.exerciseId === q('#a-ex').value);
    if (!s) return;
    q('#a-sets').value = s.sets; q('#a-min').value = s.repMin; q('#a-max').value = s.repMax;
    q('#a-amrap').checked = !!s.amrap; q('#a-half').checked = !!s.partialsOnLastSet;
    q('#a-start').value = s.startWeight ?? '';
  };
  if (exercises.length) prefill();
  q('#a-ex').addEventListener('change', prefill);

  root.addEventListener('click', async (e) => {
    const t = e.target.closest('[data-tab]');
    if (t) {
      tab = t.dataset.tab;
      root.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('on', b === t));
      q('#tab-lib').hidden = tab !== 'lib';
      q('#tab-new').hidden = tab !== 'new';
      if (tab === 'new') {
        q('#a-sets').value = 3; q('#a-min').value = 8; q('#a-max').value = 12;
        q('#a-amrap').checked = false; q('#a-half').checked = false; q('#a-start').value = '';
      } else if (exercises.length) prefill();
      return;
    }
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'cancel') return close();
    if (act !== 'add') return;

    const sets = int(q('#a-sets').value), min = int(q('#a-min').value), max = int(q('#a-max').value);
    if (!(sets > 0) || !(min > 0) || !(max >= min)) return alert('Check the sets and rep range.');
    let ex;
    if (tab === 'lib') {
      ex = exercises.find((x) => x.id === q('#a-ex').value);
      if (edge) ex = await edgeVersion(ex);
    } else {
      const name = q('#n-name').value.trim();
      if (!name) return alert('Give the exercise a name.');
      const ladder = q('#n-ladder').value.split(/[,\s]+/).map(num).filter((n) => n !== null);
      ex = await createExercise({
        name, kind: q('#n-kind').value, increment: num(q('#n-inc').value) || 5,
        weightLadder: ladder.length ? ladder : null, timed: q('#n-timed').checked,
      });
      if (edge && !sameAnywhere(ex)) {
        ex = { ...ex, name: `${name} (Edge)`, gym: 'edge' };
        await put('exercises', ex);
      }
    }
    const slot = await addSlot(day, ex, {
      label: ex.name.replace(/ \(Edge\)$/, ''),
      sets, repMin: min, repMax: max, startWeight: num(q('#a-start').value),
      amrap: q('#a-amrap').checked, partials: q('#a-half').checked,
    });
    close();
    onDone(slot, ex);
  });
}

// Sheet for editing one slot: name, scheme, flags, step size and stack, order, and removal.
function openEditSlot(slot, ex, onDone, siblings = []) {
  // Ticked only when the days already match. Chest press is 6 to 10 on one day and 8 to 12 on another,
  // so saving a seat or a name must not copy one day's range over the other.
  const alike = siblings.every((x) => x.sets === slot.sets && x.repMin === slot.repMin && x.repMax === slot.repMax
    && !!x.amrap === !!slot.amrap && !!x.partialsOnLastSet === !!slot.partialsOnLastSet);
  const { root, close } = openSheet(`
    <h2>${esc(slot.label)}</h2>
    <label class="field">Name on this day<input id="e-label" value="${esc(slot.label)}"></label>
    <div class="grid3">
      <label class="field">Sets<input id="e-sets" inputmode="numeric" value="${slot.sets}"></label>
      <label class="field">Reps or seconds from<input id="e-min" inputmode="numeric" value="${slot.repMin}"></label>
      <label class="field">Reps or seconds to<input id="e-max" inputmode="numeric" value="${slot.repMax}"></label>
    </div>
    <label class="check-line"><input type="checkbox" id="e-timed" ${isTimed(ex) ? 'checked' : ''}> Timed hold, log seconds</label>
    <label class="check-line"><input type="checkbox" id="e-amrap" ${slot.amrap ? 'checked' : ''}> Take every set to failure (AMRAP)</label>
    <label class="check-line"><input type="checkbox" id="e-half" ${slot.partialsOnLastSet ? 'checked' : ''}> Half reps on the last set</label>
    <label class="check-line"><input type="checkbox" id="e-sides" ${ex.sides ? 'checked' : ''}> Log left and right separately (one arm or one leg at a time)</label>
    <label class="field">Starting weight, used when there is no history
      <input id="e-start" inputmode="decimal" value="${fmtW(slot.startWeight)}"></label>
    ${siblings.length ? `<label class="check-line"><input type="checkbox" id="e-all" ${alike ? 'checked' : ''}> Use the same sets, reps and starting weight on the other ${siblings.length === 1 ? 'day' : 'days'} this exercise appears</label>` : ''}
    <div class="muted small" style="margin-top:14px">Step size and weight stack belong to the exercise, so they apply on every day it appears.</div>
    <label class="field">Step size (lb, or seconds for a timed hold)<input id="e-inc" inputmode="decimal" value="${fmtW(ex.increment)}"></label>
    <label class="field">Weight stack, optional (for example 33, 38, 44)
      <input id="e-ladder" value="${esc((ex.weightLadder || []).join(', '))}"></label>
    <label class="field">Seat setting, optional (for example 5)
      <input id="e-seat" maxlength="12" value="${esc(ex.seat || '')}"></label>
    <button class="btn" data-act="save">Save</button>
    <div class="grid3" style="margin-top:8px">
      <button class="btn secondary" data-act="up" style="margin:0">Move up</button>
      <button class="btn secondary" data-act="down" style="margin:0">Move down</button>
      <button class="btn secondary" data-act="remove" style="margin:0;color:var(--warn)">Remove</button>
    </div>
    <button class="btn secondary" data-act="cancel">Cancel</button>
  `);
  const q = (id) => root.querySelector(id);
  root.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    if (act === 'cancel') return close();
    if (act === 'up' || act === 'down') { await moveSlot(slot.id, act === 'up' ? -1 : 1); close(); return onDone(); }
    if (act === 'remove') {
      if (!confirm(`Remove ${slot.label} from this day? Your history stays saved.`)) return;
      await removeSlot(slot.id); close(); return onDone();
    }
    if (act === 'save') {
      const sets = int(q('#e-sets').value), min = int(q('#e-min').value), max = int(q('#e-max').value);
      if (!(sets > 0) || !(min > 0) || !(max >= min)) return alert('Check the sets and rep range.');
      const ladder = q('#e-ladder').value.split(/[,\s]+/).map(num).filter((n) => n !== null);
      await put('planSlots', {
        ...slot, label: q('#e-label').value.trim() || slot.label, sets, repMin: min, repMax: max,
        amrap: q('#e-amrap').checked, partialsOnLastSet: q('#e-half').checked,
        startWeight: num(q('#e-start').value), defaultScheme: false,
      });
      if (siblings.length && q('#e-all').checked) {
        for (const sib of siblings) {
          await put('planSlots', {
            ...sib, sets, repMin: min, repMax: max, amrap: q('#e-amrap').checked,
            partialsOnLastSet: q('#e-half').checked, startWeight: num(q('#e-start').value), defaultScheme: false,
          });
        }
      }
      const nextEx = { ...ex, seat: q('#e-seat').value.trim(), timed: q('#e-timed').checked, sides: q('#e-sides').checked, increment: num(q('#e-inc').value) || ex.increment, weightLadder: ladder.length ? ladder : null };
      await put('exercises', nextEx);
      const schemeChanged = num(q('#e-start').value) !== (slot.startWeight ?? null) || sets !== slot.sets || min !== slot.repMin || max !== slot.repMax || q('#e-amrap').checked !== !!slot.amrap;
      const stepChanged = nextEx.increment !== ex.increment || nextEx.timed !== isTimed(ex)
        || (nextEx.weightLadder || []).join() !== (ex.weightLadder || []).join();
      // The step belongs to the exercise, so a new one reaches the other gym's days too.
      const touched = stepChanged ? (await getAll('planSlots')).filter((x) => x.exerciseId === slot.exerciseId) : [slot, ...siblings];
      if (schemeChanged || stepChanged) await refreshAfterPlanEdit(touched.map((x) => x.id));
      close();
      onDone();
    }
  });
}

return { createExercise, addSlot, removeSlot, moveSlot, openAddExercise, openEditSlot };
})();

/* ===== js/screens/workout.js ===== */
__m['js/organize.js'] = (function () {
// Sorts one day into a sensible lifting order: legs, big lifts, smaller lifts, arms, forearms, abs, cardio.
const { getAllByIndex, putMany } = __m['js/db.js'];
const { DAY_NAMES } = __m['js/seed.js'];
const { esc, openSheet } = __m['js/ui.js'];

const GROUPS = ['Legs', 'Big lift', 'Chest and back', 'Shoulders', 'Other', 'Arms', 'Forearms', 'Abs', 'Cardio'];
// First match wins, so the more specific names come first.
const RULES = [
  ['Abs', /plank|crunch|knee raise|leg raise|sit ?up|\babs?\b|dead ?bug|russian twist|hollow|wood ?chop|pallof/],
  ['Forearms', /wrist|reverse curl|forearm|gripper|hand grip|farmer/],
  ['Legs', /\bleg|squat|dead ?lift|\brdl\b|lunge|calf|calves|hip thrust|glute|adductor|abductor|hamstring|\bquad|step ?up/],
  ['Cardio', /cardio|stair|treadmill|\bbike\b|cycling|elliptical|\brun|walk|rowing machine/],
  ['Shoulders', /lateral raise|side raise|front raise|rear delt|reverse pec|reverse fly|face ?pull|shrug|upright row/],
  ['triceps', /push ?down|tricep|skull|kick ?back/],
  ['biceps', /curl|bicep/],
  ['Chest and back', /\bfly|flye|pec ?deck|pull ?over|straight arm/],
  ['Big lift', /press|bench|\bdips?\b|push ?up|pull ?up|chin ?up|pull ?down|\brows?\b/],
];

function groupOf(name) {
  const n = String(name || '').toLowerCase().replace(/-/g, ' ');
  const hit = RULES.find(([, re]) => re.test(n));
  return hit ? hit[0] : 'Other';
}

// Slots in their current order go in, the organized order comes out. Ties keep your order.
function organized(slots, exercises) {
  const items = slots.map((slot) => {
    const ex = exercises.get(slot.exerciseId);
    let g = groupOf(slot.label);
    if (g === 'Other' && ex) g = groupOf(ex.name);
    const arm = g === 'biceps' || g === 'triceps' ? g : null;
    return { slot, arm, group: arm ? 'Arms' : g };
  });
  const out = [];
  for (const g of GROUPS) {
    const list = items.filter((x) => x.group === g);
    if (g !== 'Arms' || !list.length) { out.push(...list); continue; }
    // Take turns between biceps and triceps so one rests while the other works.
    const a = list.filter((x) => x.arm === list[0].arm);
    const b = list.filter((x) => x.arm !== list[0].arm);
    for (let i = 0; i < Math.max(a.length, b.length); i++) out.push(...[a[i], b[i]].filter(Boolean));
  }
  return out;
}

async function openOrganize(day, exercises, done) {
  const slots = (await getAllByIndex('planSlots', 'day', day)).sort((a, b) => a.order - b.order);
  const next = organized(slots, exercises);
  const same = next.every((x, i) => x.slot.id === slots[i].id);
  const { root, close } = openSheet(`
    <h2>Organize ${DAY_NAMES[day]}</h2>
    <p class="muted small">${same ? 'This day is already in order.' : 'Legs first, then big lifts, smaller lifts, arms, forearms and abs. Your sets and history stay the same.'}</p>
    ${next.map((x, i) => `<div class="row orgrow"><div class="name">${i + 1}. ${esc(x.slot.label)}</div><div class="scheme">${x.group}</div></div>`).join('')}
    ${same ? '' : '<button class="btn" data-act="save">Use this order</button>'}
    <button class="btn secondary" data-act="cancel">${same ? 'Close' : 'Cancel'}</button>`);
  root.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'cancel') return close();
    if (act !== 'save') return;
    await putMany('planSlots', next.map((x, i) => ({ ...x.slot, order: i })));
    close();
    done();
  });
}

return { groupOf, organized, openOrganize };
})();
__m['js/screens/workout.js'] = (function () {
// Workout tab: week overview with targets, the live session screen, and the finish summary.
const { get, getAll, getAllByIndex, put, putMany, remove, getSetting, setSetting, dateStr, dayKey, weekStart, parseDate } = __m['js/db.js'];
const { getDays, DAY_NAMES } = __m['js/seed.js'];
const { loadPlan, loadHistory, weekTargets, ensureWeekTargets, refreshTargets, isBaselineWeek, saveTarget, getRule, targetText, syncWeightToSiblings, matchedTarget, refreshAfterPlanEdit, settleTargets } = __m['js/targets.js'];
const { workingWeight, trainedWeight, stepWeight, nextTarget, findBests, isTimed } = __m['js/progression.js'];
const fmtRep = (ex, n) => (isTimed(ex) ? `${n}s` : `${n}`);
// A set logged with left and right shows both, like 8/7. The saved reps are the weaker side.
const fmtSetReps = (ex, s) => (s.repsL != null && s.repsR != null ? fmtRep(ex, `${s.repsL}/${s.repsR}`) : fmtRep(ex, s.reps));
const { esc, fmtW, fmtDate, openSheet, CHECK, addDays } = __m['js/ui.js'];
const { openAddExercise, removeSlot } = __m['js/plan.js'];
const { openOrganize } = __m['js/organize.js'];
const { currentGym, setGym, hasEdge, planDay, gymOf, otherExercise, copySlot, slotCounts, gymButtons } = __m['js/gym.js'];
const { openSkipSheet, undoSkip, miniSlots } = __m['js/skip.js'];
const { safe } = __m['js/errlog.js'];

let S = null;          // live session state
let restHandle = null; // rest timer interval

async function render(el, arg) {
  stopRest();
  S = null;
  const days = await getDays();
  if (arg && days.some((d) => d.key === arg)) {
    // #/workout/fri?combine opens the session and then the combine sheet.
    const wantsCombine = location.hash.includes('?combine');
    if (wantsCombine) history.replaceState(null, '', `#/workout/${arg}`);
    await renderSession(el, arg, days);
    if (wantsCombine && S && !S.session.mini) openCombineSheet();
    return;
  }
  return renderList(el, days);
}

/* ------------------------------------------------------------------ */
/* Combined days (make up a missed day by doing two or more together)  */
/* ------------------------------------------------------------------ */

// Every training day a session counts for.
function daysOf(session) {
  return session.comboDays && session.comboDays.length ? session.comboDays : [session.day];
}

// The plan slots a session shows.
function slotsFor(session, all) {
  if (session.mini) return session.miniSlotIds.map((id) => all.find((x) => x.id === id)).filter(Boolean);
  if (session.comboDays && session.comboSlotIds) return session.comboSlotIds.map((id) => all.find((x) => x.id === id)).filter(Boolean);
  return all.filter((s) => s.day === planDay(session.day, gymOf(session)));
}

function comboTitle(session, dayList) {
  return daysOf(session).map((k) => (dayList.find((d) => d.key === k) || { title: DAY_NAMES[k] }).title).join(' + ');
}

// Slots for a set of days. Primary day first, then the others in week order.
// An exercise on more than one day shows once: the slot with logged sets wins, then the one with more sets.
function buildComboSlots(days, all, locked) {
  const order = [];
  for (const d of days) for (const s of all.filter((x) => x.day === d).sort((a, b) => a.order - b.order)) order.push(s);
  const pick = new Map();
  for (const s of order) {
    const cur = pick.get(s.exerciseId);
    if (!cur) { pick.set(s.exerciseId, s); continue; }
    if (locked.has(cur.id)) continue;
    if (locked.has(s.id) || s.sets > cur.sets) pick.set(s.exerciseId, s);
  }
  const seen = new Set();
  const out = [];
  for (const s of order) {
    if (seen.has(s.exerciseId)) continue;
    seen.add(s.exerciseId);
    out.push(pick.get(s.exerciseId));
  }
  return out;
}

// Status of the other days this week, so finished days can't be combined twice.
async function otherDayState(dayList) {
  const ws = S.ws;
  const sessions = (await getAll('sessions')).filter((s) => !s.imported && s.id !== S.session.id && s.weekStart === ws);
  const logged = new Set((await getAll('sets')).filter((r) => r.completed).map((r) => r.sessionId));
  const state = new Map();
  for (const info of dayList) {
    if (info.key === S.session.day) continue;
    const mine = sessions.filter((s) => daysOf(s).includes(info.key));
    const real = mine.find((s) => logged.has(s.id) || (s.finishedAt && !s.skipped) || s.mini);
    if (real) state.set(info.key, { blocked: true, text: s2text(real, info.key) });
    else if (mine.some((s) => s.skipped)) state.set(info.key, { blocked: false, text: 'Skipped, this replaces the skip' });
    else state.set(info.key, { blocked: false, text: '' });
  }
  return { state, sessions };
}
function s2text(s, key) {
  const tip = '. Use Reset this day on the Workout tab to free it.';
  if (s.comboDays && s.day !== key) return `Already done with ${DAY_NAMES[s.day]}${tip}`;
  return (s.finishedAt ? `Already done ${fmtDate(s.date)}` : 'Already started') + tip;
}

async function openCombineSheet() {
  const dayList = await getDays();
  const { state, sessions } = await otherDayState(dayList);
  const current = new Set(daysOf(S.session).filter((k) => k !== S.session.day));
  const options = dayList.filter((d) => d.key !== S.session.day);
  if (!options.length) return alert('You only have one training day set up.');
  const { root, close } = openSheet(`
    <h2>Combine days</h2>
    <p class="muted">Do another day's exercises in this workout, for example a day you missed. When you finish, every day you pick here is marked done and its targets move up like normal.</p>
    ${options.map((d) => {
      const st = state.get(d.key) || {};
      const on = current.has(d.key);
      const dis = st.blocked && !on;
      return `<label class="check-line" style="${dis ? 'opacity:.5' : ''}">
        <input type="checkbox" data-day="${d.key}" ${on ? 'checked' : ''} ${dis ? 'disabled' : ''}>
        <span>${DAY_NAMES[d.key]}, ${esc(d.title)}${st.text && !on ? `<br><span class="muted small">${esc(st.text)}</span>` : ''}</span></label>`;
    }).join('')}
    <p class="muted small">Exercises that are on more than one day show once, with the larger number of sets.</p>
    <button class="btn" data-act="save">Save</button>
    <button class="btn secondary" data-act="cancel">Cancel</button>`);
  root.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'cancel') return close();
    if (act !== 'save') return;
    const picked = [...root.querySelectorAll('input[data-day]')].filter((i) => i.checked).map((i) => i.dataset.day);
    const ok = await applyCombo(picked, dayList, sessions);
    if (!ok) return;
    close();
    draw();
  });
}

// Rebuild this session's exercise list for the picked extra days.
async function applyCombo(extra, dayList, otherSessions) {
  const { exercises, slots: all } = await loadPlan();
  const keyOrder = new Map(dayList.map((d, i) => [d.key, i]));
  const days = [S.session.day, ...extra.sort((a, b) => keyOrder.get(a) - keyOrder.get(b))];
  const locked = new Set(S.sets.filter((r) => r.completed).map((r) => r.slotId));
  const next = buildComboSlots(days.map((d) => planDay(d, gymOf(S.session))), all, locked);
  const keep = new Set(next.map((s) => s.id));
  const lost = [...locked].filter((id) => !keep.has(id)).map((id) => all.find((x) => x.id === id)).filter(Boolean);
  if (lost.length) {
    alert(`You already logged ${lost.map((s) => s.label).join(', ')} from ${[...new Set(lost.map((s) => DAY_NAMES[s.day]))].join(' and ')}. Uncheck those sets first.`);
    return false;
  }
  // Empty or skip only sessions for the added days this week are replaced by this one.
  for (const s of otherSessions) {
    if (!extra.some((k) => daysOf(s).includes(k))) continue;
    const rows = await getAllByIndex('sets', 'sessionId', s.id);
    if (rows.some((r) => r.completed) || s.mini || (s.finishedAt && !s.skipped)) continue;
    for (const r of rows) await remove('sets', r.id);
    await remove('sessions', s.id);
  }
  // Drop unlogged set rows for exercises that are no longer in this workout.
  for (const r of S.sets.filter((x) => !keep.has(x.slotId))) await remove('sets', r.id);
  S.sets = S.sets.filter((x) => keep.has(x.slotId));
  if (extra.length) {
    S.session.comboDays = days;
    S.session.comboSlotIds = next.map((s) => s.id);
  } else {
    delete S.session.comboDays;
    delete S.session.comboSlotIds;
  }
  await put('sessions', S.session);
  S.exercises = exercises;
  S.slots = slotsFor(S.session, all);
  S.dayInfo = { ...(dayList.find((d) => d.key === S.session.day) || { title: 'Workout', subtitle: '' }) };
  if (extra.length) S.dayInfo = { title: comboTitle(S.session, dayList), subtitle: `Combined: ${days.map((k) => DAY_NAMES[k]).join(' and ')}` };
  await ensureSetRows();
  return true;
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const num = (v) => {
  const x = parseFloat(String(v ?? '').replace(',', '.'));
  return Number.isFinite(x) && x >= 0 ? x : null;
};
const int = (v) => {
  const x = parseInt(String(v ?? ''), 10);
  return Number.isFinite(x) && x >= 0 ? x : null;
};

async function sessionsThisWeek(ws) {
  return (await getAll('sessions')).filter((s) => !s.imported && s.date && weekStart(parseDate(s.date)) === ws);
}

function latest(arr) {
  return arr.slice().sort((a, b) => a.id - b.id)[arr.length - 1];
}

function statusOf(session, forDay = null) {
  if (!session) return { text: '', label: 'Start workout' };
  if (session.skipped && !session.mini) return { text: `Skipped, ${session.skipReason || 'no reason'}`, label: 'View' };
  const others = session.comboDays ? session.comboDays.filter((k) => k !== forDay).map((k) => DAY_NAMES[k]).join(' and ') : '';
  const withTxt = others ? `, combined with ${others}` : '';
  if (session.finishedAt) return { text: `${session.mini ? 'Mini workout done' : 'Done'} ${fmtDate(session.date)}${withTxt}`, label: 'View summary' };
  return { text: (session.mini ? 'Mini workout in progress' : 'In progress') + withTxt, label: 'Resume' };
}

/* ------------------------------------------------------------------ */
/* Week overview                                                       */
/* ------------------------------------------------------------------ */

async function renderList(el, dayList) {
  const ws = weekStart();
  await ensureWeekTargets(ws);
  const { exercises, slots } = await loadPlan();
  const targets = await weekTargets(ws);
  const baseline = await isBaselineWeek(ws);
  const opened = await sessionsThisWeek(ws);
  // Sessions that were only opened (nothing logged, not skipped, not finished) do not count as started.
  const allSets = await getAll('sets');
  const loggedIds = new Set(allSets.filter((r) => r.completed).map((r) => r.sessionId));
  const sessions = opened.filter((s) => s.skipped || s.finishedAt || loggedIds.has(s.id));
  const today = dayKey();

  let goal = 0;
  // Seconds from timed holds are not reps, so they stay out of the rep goal.
  const counts = await slotCounts();
  const gym = await currentGym();
  const live = new Set(slots.filter((x) => counts(ws, x) && !isTimed(exercises.get(x.exerciseId))).map((x) => x.id));
  for (const t of targets.values()) if (live.has(t.slotId)) goal += t.totalRepGoal || 0;

  const banner = baseline
    ? `<div class="card"><h3>Baseline week</h3>
         <div>Lift like normal and log every set. Next Monday the app builds your targets from what you logged.</div></div>`
    : `<div class="card"><h3>This week</h3>
         <h2>${goal} rep goal</h2>
         <div class="muted small">Built from last week. Tap an exercise under Targets to change one.</div></div>`;

  const gymCard = await hasEdge() ? `<div class="card"><h3>Where you lift</h3>${gymButtons(gym)}
    <div class="muted small" style="margin-top:8px">Machines and cables at Edge Fitness keep their own weights and targets. Days you already lifted stay where they are.</div></div>` : '';

  const dayCards = dayList.map((info) => {
    const d = info.key;
    const sess = latest(sessions.filter((s) => daysOf(s).includes(d)));
    const pd = planDay(d, sess && !(sess.skipped && !sess.mini) ? gymOf(sess) : gym);
    const daySlots = slots.filter((s) => s.day === pd);
    const st = statusOf(sess, d);
    const wt = sess ? workoutTime(allSets.filter((r) => r.sessionId === sess.id)) : null;
    const rows = daySlots.map((s) => {
      const ex = exercises.get(s.exerciseId);
      const t = targets.get(s.id);
      const txt = t ? targetText(t, s, ex) : (baseline ? 'No target yet' : '');
      let flag = '';
      if (t && t.suggestion && t.suggestion.type === 'drop') flag = `<span class="badge warn">Try ${fmtW(t.suggestion.targetWeight)} lb</span>`;
      if (t && t.suggestion && t.suggestion.type === 'addWeight') flag = `<span class="badge">Add weight</span>`;
      if (t && t.overridden) flag += `<span class="badge">Edited</span>`;
      return `
        <button class="row tap" data-act="target" data-slot="${s.id}">
          <div style="text-align:left">
            <div class="name">${esc(s.label)}</div>
            <div class="meta">${esc(txt)}</div>
            <div>${flag}</div>
          </div>
          <div class="scheme">${s.sets} x ${s.repMin} to ${s.repMax}${isTimed(ex) ? ' sec' : ''}</div>
        </button>`;
    }).join('');
    return `
      <div class="card">
        <h3>${DAY_NAMES[pd]}${d === today ? ', today' : ''}</h3>
        <h2>${esc(info.title)}</h2>
        <div class="muted small">${esc(info.subtitle || '')}${st.text ? ', ' + st.text : ''}${wt && wt.mins ? `, ${fmtMins(wt.mins)}` : ''}</div>
        ${daySlots.length > 1 ? `<button class="btn secondary" data-act="organize" data-day="${pd}">Organize exercises</button>` : ''}
        <a class="btn ${d === today ? '' : 'secondary'}" href="#/workout/${sess ? sess.day : d}" style="text-decoration:none;text-align:center;line-height:52px">${st.label}</a>
        ${!sess ? `<a class="link" href="#/workout/${d}?combine" style="display:block;text-align:center;line-height:44px;text-decoration:none">Combine with another day</a>` : ''}
        ${opened.some((s) => daysOf(s).includes(d)) ? `<button class="link" data-act="resetday" data-day="${d}" style="display:block;margin:0 auto">Reset this day</button>` : ''}
        <details class="targets">
          <summary>Targets (${daySlots.length} exercises)</summary>
          ${rows}
        </details>
      </div>`;
  }).join('');

  el.innerHTML = `
    <div class="header"><h1>Workout</h1><a class="helpbtn" href="#/help/workout" aria-label="Help">?</a></div>
    <p class="sub">Week of ${fmtDate(ws)}</p>
    ${gymCard}
    ${banner}
    ${dayCards}
  `;

  el.onclick = async (e) => {
    const gb = e.target.closest('[data-act="gym"]');
    if (gb) { await setGym(gb.dataset.val); return renderList(el, dayList); }
    const ob = e.target.closest('[data-act="organize"]');
    if (ob) return openOrganize(ob.dataset.day, exercises, () => renderList(el, dayList));
    const rb = e.target.closest('[data-act="resetday"]');
    if (rb) return openResetDay(rb.dataset.day, opened.filter((s) => daysOf(s).includes(rb.dataset.day)), ws, () => renderList(el, dayList));
    const btn = e.target.closest('[data-act="target"]');
    if (!btn) return;
    const slot = slots.find((s) => s.id === btn.dataset.slot);
    const ex = exercises.get(slot.exerciseId);
    const sibs = slots.some((x) => x.exerciseId === slot.exerciseId && x.id !== slot.id);
    openOverride(slot, ex, targets.get(slot.id), ws, () => renderList(el, dayList), sibs);
  };
}

// Reset one day for this week only. Other weeks are never touched.
// "Move to last week" keeps the sets (for lifts typed in late) and frees this week's day.
function openResetDay(day, list, ws, done) {
  const combo = list.find((s) => s.comboDays && s.comboDays.length > 1);
  const comboTxt = combo ? `<p class="muted small">This is a combined workout (${combo.comboDays.map((k) => DAY_NAMES[k]).join(' and ')}). Resetting it frees all of those days.</p>` : '';
  const { root, close } = openSheet(`
    <h2>Reset ${DAY_NAMES[day]}</h2>
    <p class="muted">Only the week of ${fmtDate(ws)} changes. Earlier weeks stay as they are.</p>
    ${comboTxt}
    <button class="btn" data-act="move">Move it to last week</button>
    <div class="muted small" style="margin:6px 0 10px">For sets from last week that you logged late. They count as last week's lifts, this week's targets are rebuilt from them, and ${DAY_NAMES[day]} is open again.</div>
    <button class="btn secondary" data-act="erase" style="color:var(--warn)">Erase this week's ${DAY_NAMES[day]}</button>
    <div class="muted small" style="margin:6px 0 10px">Deletes the sets and any skip logged for it this week.</div>
    <button class="btn secondary" data-act="cancel">Cancel</button>`);
  root.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'cancel') return close();
    if (act === 'erase') {
      if (!confirm(`Erase ${DAY_NAMES[day]} for this week? This cannot be undone.`)) return;
      const gone = new Set();
      for (const s of list) {
        for (const r of await getAllByIndex('sets', 'sessionId', s.id)) {
          if (r.completed) gone.add(r.exerciseId);
          await remove('sets', r.id);
        }
        await remove('sessions', s.id);
      }
      if (gone.size) await settleTargets(gone, ws);
    } else if (act === 'move') {
      const prevWs = addDays(ws, -7);
      const touched = new Set();
      for (const s of list) {
        const rows = await getAllByIndex('sets', 'sessionId', s.id);
        const logged = rows.filter((r) => r.completed);
        if (!logged.length) {
          // Nothing lifted (an empty or skip only entry): just clear it.
          for (const r of rows) await remove('sets', r.id);
          await remove('sessions', s.id);
          continue;
        }
        for (const r of rows.filter((x) => !x.completed)) await remove('sets', r.id);
        for (const r of logged) touched.add(r.exerciseId);
        const date = addDays(s.date || ws, -7);
        await put('sessions', { ...s, date, weekStart: weekStart(parseDate(date)), finishedAt: s.finishedAt || Date.now(), skipped: false });
      }
      if (touched.size) {
        // Lifts now sit in last week, so last week is the baseline at the latest.
        const bw = await getSetting('baselineWeek', null);
        if (!bw || bw > prevWs) await setSetting('baselineWeek', prevWs);
        // Rebuild this week's targets for those exercises, keeping anything you edited by hand.
        for (const r of await getAllByIndex('weeklyTargets', 'weekStart', ws)) {
          if (touched.has(r.exerciseId) && !r.overridden) await remove('weeklyTargets', r.id);
        }
        await ensureWeekTargets(ws);
      }
    } else return;
    close();
    done();
  });
}

function openOverride(slot, ex, row, ws, done, hasSiblings = false) {
  const showW = ex.kind !== 'bodyweight' || (row && row.targetWeight > 0);
  const reps = (row && row.targetReps) || [];
  const repInputs = Array.from({ length: slot.sets }, (_, i) =>
    `<input data-i="${i}" inputmode="numeric" placeholder="${slot.repMin}" value="${reps[i] ?? ''}">`).join('');
  const drop = row && row.suggestion && row.suggestion.type === 'drop'
    ? `<button class="btn secondary" data-act="usedrop">Use suggestion: ${fmtW(row.suggestion.targetWeight)} lb, ${row.suggestion.targetReps.join(' / ')}</button>` : '';
  const { root, close } = openSheet(`
    <h2>${esc(slot.label)}</h2>
    <div class="muted small">Week of ${fmtDate(ws)}. What you save here replaces the target.</div>
    ${showW ? `<label class="field">${ex.kind === 'assisted' ? 'Assist lb' : 'Weight lb'}
      <input id="ow" inputmode="decimal" value="${fmtW(row ? row.targetWeight : '')}"></label>` : ''}
    <label class="field">${isTimed(ex) ? 'Seconds' : 'Reps'} for each set
      <div class="reprow">${repInputs}</div></label>
    ${hasSiblings ? '<label class="check-line"><input type="checkbox" id="o-all" checked> Use the same for the other days this exercise appears</label>' : ''}
    ${drop}
    <button class="btn" data-act="save">Save target</button>
    <button class="btn secondary" data-act="cancel">Cancel</button>
  `);
  const applyAll = () => hasSiblings && root.querySelector('#o-all').checked;
  root.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    if (act === 'cancel') return close();
    if (act === 'usedrop') {
      await saveTarget(ws, slot, { targetWeight: row.suggestion.targetWeight, targetReps: row.suggestion.targetReps }, applyAll());
    } else if (act === 'save') {
      const w = root.querySelector('#ow') ? num(root.querySelector('#ow').value) : (row ? row.targetWeight : null);
      const r = [...root.querySelectorAll('.reprow input')].map((i) => int(i.value) || 0);
      await saveTarget(ws, slot, { targetWeight: w, targetReps: r }, applyAll());
    } else return;
    close();
    done();
  });
}

/* ------------------------------------------------------------------ */
/* Session screen                                                      */
/* ------------------------------------------------------------------ */

// Opening a workout adds its missing sets. Two at once (a double tap on Reopen) would add them twice.
let opening = Promise.resolve();
function renderSession(el, day, dayList) {
  const run = opening.then(() => openSession(el, day, dayList));
  opening = run.catch(() => {});
  return run;
}

async function openSession(el, day, dayList) {
  const ws = weekStart();
  const today = dateStr();
  await ensureWeekTargets(ws);
  const { exercises, slots: all } = await loadPlan();

  // Today's session, an unfinished one from this week, or a finished one from earlier this week.
  // A combined session counts for every day in it, so Wednesday's card finds Friday's combined workout.
  const mine = (await getAll('sessions')).filter((s) =>
    !s.imported && daysOf(s).includes(day) && (s.date === today || s.weekStart === ws));
  let session = latest(mine);
  if (session && session.skipped && !session.mini && session.finishedAt) return renderSkipped(el, session, dayList);
  if (session && session.finishedAt) return renderSummary(el, session);
  if (session) day = session.day;
  const gym = await currentGym();
  // Opened but nothing logged or typed yet: it follows the gym picked now.
  if (session && !session.mini && gymOf(session) !== gym) {
    const rows = await getAllByIndex('sets', 'sessionId', session.id);
    if (!rows.some(touched)) await moveToGym(session, gym, rows);
  }
  const slots = slotsFor(session || { day, gym }, all);
  if (!session) {
    session = { gym, date: today, day, weekStart: ws, startedAt: Date.now(), finishedAt: null, notes: '', exerciseNotes: {} };
    session.id = await put('sessions', session);
  } else if (session.date !== today && !session.skipped) {
    // Opened earlier just to look (for example Wednesday's card on Monday) and nothing logged yet:
    // the workout really happens today, so date it today.
    const logged = (await getAllByIndex('sets', 'sessionId', session.id)).some((r) => r.completed);
    if (!logged) {
      session.date = today;
      session.startedAt = Date.now();
      await put('sessions', session);
    }
  }
  if (!session.exerciseNotes) session.exerciseNotes = {};

  S = {
    el, session, day, ws, exercises, slots, allSlots: all,
    dayInfo: session.comboDays
      ? { title: comboTitle(session, dayList), subtitle: `Combined: ${session.comboDays.map((k) => DAY_NAMES[k]).join(' and ')}` }
      : (dayList.find((d) => d.key === day) || { title: 'Workout', subtitle: '' }),
    targets: await weekTargets(ws),
    baseline: await isBaselineWeek(ws),
    hist: await loadHistory(session.id),
    sets: await getAllByIndex('sets', 'sessionId', session.id),
    rule: await getRule(),
    canSwitch: !session.mini && await hasEdge(),
    rest: await getSetting('restTimerSeconds', 90),
    restEnd: 0,
    dismissed: new Set(),
    showWeight: new Set(),
    openNotes: new Set(),
    openSeat: new Set(),
  };
  await matchSameWeekTargets();
  await refreshUntouchedRows();
  await ensureSetRows();
  draw();
}

// Anything you put in yourself. Empty prefilled rows do not count.
const touched = (r) => r.completed || r.weightTyped || r.reps != null || r.repsL != null || r.repsR != null || r.partials != null;

// The same exercise on the other gym's version of its day. Matched by exercise, because an exercise that was
// added or put back later has its own slot id. Returns null when that day does not have it.
function twinSlot(slot, gym, all, exercises) {
  const ex = exercises.get(slot.exerciseId);
  const want = new Set([slot.exerciseId, ex ? otherExercise(ex, gym) : null]);
  const same = (x) => all.filter((y) => y.day === x.day && y.exerciseId === x.exerciseId);
  const there = all.filter((x) => x.day === planDay(slot.day, gym) && want.has(x.exerciseId));
  return there[same(slot).findIndex((x) => x.id === slot.id)] || there[there.length - 1] || null;
}

// Moves a workout to the other gym's version of the same day, with everything you put in it.
// rows are the workout's sets. They are changed in place, so a number still being saved lands in the right spot.
// An exercise only one gym has is added to the other gym's day when it has sets in it.
async function moveToGym(session, gym, rows) {
  const { exercises, slots } = await loadPlan();
  const all = [...slots];
  const keep = rows.filter(touched);
  const to = new Map();
  for (const id of new Set(keep.map((r) => r.slotId))) {
    const from = all.find((x) => x.id === id);
    if (!from || !exercises.has(from.exerciseId)) continue; // taken out of the plan since: the sets stay as they are
    let twin = twinSlot(from, gym, all, exercises);
    if (!twin) {
      twin = await copySlot(from, exercises.get(from.exerciseId), gym);
      all.push(twin);
    }
    to.set(id, twin);
  }
  for (const r of rows.filter((x) => !touched(x))) await remove('sets', r.id);
  const left = new Set();
  const notes = { ...(session.exerciseNotes || {}) };
  for (const r of keep) {
    const slot = to.get(r.slotId);
    if (!slot) continue;
    if (slot.exerciseId !== r.exerciseId) {
      left.add(r.exerciseId);
      if (notes[r.exerciseId]) { notes[slot.exerciseId] = notes[r.exerciseId]; delete notes[r.exerciseId]; }
    }
    r.slotId = slot.id;
    r.exerciseId = slot.exerciseId;
  }
  await putMany('sets', keep);
  session.gym = gym;
  session.exerciseNotes = notes;
  if (session.comboDays) {
    session.comboSlotIds = buildComboSlots(session.comboDays.map((d) => planDay(d, gym)), all, new Set(keep.map((r) => r.slotId))).map((x) => x.id);
  }
  await put('sessions', session);
  await ensureWeekTargets(session.weekStart);
  // Other days this week may have taken a weight from these sets. Build those targets again without them.
  if (left.size) await refreshAfterPlanEdit(all.filter((x) => left.has(x.exerciseId)).map((x) => x.id), session.weekStart);
}

function lastEntry(exerciseId) {
  const list = S.hist.byExercise.get(exerciseId) || [];
  return list[list.length - 1] || null;
}

function prefillWeight(slot) {
  const ex = S.exercises.get(slot.exerciseId);
  const tgt = S.targets.get(slot.id);
  let w = tgt && tgt.targetWeight != null ? tgt.targetWeight : null;
  const last = lastEntry(slot.exerciseId);
  if (last) {
    // If this exercise was already logged on another day this week, use that weight, up or down.
    // The weight is read with that day's rep range, so 105 x 7 on a 6 to 10 day carries over as 105.
    const sameWeek = last.session.date && weekStart(parseDate(last.session.date)) === S.ws;
    const from = sameWeek && S.allSlots ? S.allSlots.find((x) => x.id === last.sets[0].slotId) : null;
    const lw = trainedWeight({ slot: from || slot, ex, sets: last.sets, rule: S.rule });
    if (w == null || (sameWeek && !(tgt && tgt.overridden))) w = lw; // a target you typed by hand wins
  }
  if (w == null) w = slot.startWeight;
  if (ex.kind === 'bodyweight' && !(w > 0)) return null;
  return w ?? null;
}

// A target built at the start of the week does not know about a lift done on another day this week.
// If this exercise was already logged on another day, the target takes that weight (hand edits stay).
// This also covers days where Finish was never tapped, so the weight sync after Finish did not run.
async function matchSameWeekTargets() {
  if (S.baseline) return;
  for (const slot of S.slots) {
    if (S.sets.some((r) => r.slotId === slot.id && r.completed)) continue; // already lifting, leave the target alone
    const last = lastEntry(slot.exerciseId);
    if (!last || !last.session.date || weekStart(parseDate(last.session.date)) !== S.ws) continue;
    if (last.sets[0].slotId === slot.id) continue;
    const from = (S.allSlots || []).find((x) => x.id === last.sets[0].slotId);
    const row = matchedTarget(S.targets.get(slot.id), slot, S.exercises.get(slot.exerciseId), last.sets, from, S.rule);
    if (!row) continue;
    await put('weeklyTargets', row);
    S.targets.set(slot.id, row);
  }
}

// Boxes are filled in when a workout is first opened. If it was only looked at, then the target or plan changed,
// the empty boxes follow. Anything you typed, and any exercise with a logged set, is left alone.
async function refreshUntouchedRows() {
  for (const slot of S.slots) {
    const rows = S.sets.filter((r) => r.slotId === slot.id).sort((a, b) => a.setNumber - b.setNumber);
    if (!rows.length) continue;
    if (rows.some((r) => r.completed || r.weightTyped || r.extra || r.reps != null || r.repsL != null || r.repsR != null || r.partials != null)) continue;
    for (const r of rows.slice(slot.sets)) {
      await remove('sets', r.id);
      S.sets = S.sets.filter((x) => x !== r);
    }
    const w = prefillWeight(slot);
    if (w == null) continue;
    for (const r of rows.slice(0, slot.sets)) {
      if (r.weight === w) continue;
      r.weight = w;
      await put('sets', r);
    }
  }
}

async function ensureSetRows() {
  for (const slot of S.slots) {
    const have = S.sets.filter((r) => r.slotId === slot.id);
    if (have.length >= slot.sets) continue;
    const w = prefillWeight(slot);
    const variant = have[0] ? have[0].variant : null;
    // Fill the numbers that are missing. Counting up from the end gave two sets the same number.
    const used = new Set(have.map((r) => r.setNumber));
    let left = slot.sets - have.length;
    for (let i = 1; left > 0; i++) {
      if (used.has(i)) continue;
      left -= 1;
      const row = {
        sessionId: S.session.id, slotId: slot.id, exerciseId: slot.exerciseId,
        setNumber: i, weight: w, reps: null, partials: null, completed: false, failure: !!slot.amrap, variant,
      };
      row.id = await put('sets', row);
      S.sets.push(row);
    }
  }
}

function restLabel() { return S.rest ? `Rest ${S.rest}s` : 'Rest off'; }

function draw() {
  const { el, slots } = S;
  const plan = S.dayInfo;
  el.innerHTML = `
    <a class="back" href="#/workout">Workout</a>
    <div class="header"><h1>${S.session.mini ? 'Mini workout' : esc(plan.title)}</h1><button class="chip" data-act="rest-cycle">${restLabel()}</button></div>
    <p class="sub">${S.session.mini ? `Instead of ${esc(plan.title)}${S.session.skipReason ? ', skipped: ' + esc(S.session.skipReason) : ''}` : esc(plan.subtitle)}${S.baseline ? '. Baseline week, log what you lift.' : ''}</p>
    ${S.canSwitch ? gymButtons(gymOf(S.session)) : ''}
    ${!S.session.mini && !S.session.comboDays && slots.length > 1 ? '<button class="btn secondary" data-act="organize">Organize exercises</button>' : ''}
    ${slots.length ? '' : '<div class="card"><h2>No exercises yet</h2><div class="muted">Add your first exercise below.</div></div>'}
    <div id="cards">${slots.map(cardHtml).join('')}</div>
    ${S.session.mini ? '' : '<button class="btn secondary" data-act="addex">Add exercise</button>'}
    ${S.baseline ? '' : '<button class="link" data-act="refreshall" style="display:block;margin:14px auto 0">Refresh all targets</button>'}
    ${S.session.mini ? '' : `<button class="link" data-act="combine" style="display:block;margin:14px auto 0">${S.session.comboDays ? 'Change combined days' : 'Combine with another day'}</button>`}
    ${!S.session.mini && !S.session.comboDays ? '<button class="link" data-act="skipday" style="display:block;margin:14px auto">Skip this day</button>' : ''}
    <div id="sessionbar">
      <div id="restbar" hidden>
        <span id="resttxt"></span>
        <span><button data-act="rest-add">+15s</button><button data-act="rest-skip">Skip</button></span>
      </div>
      <div class="barrow">
        <div class="total">Reps this session <b id="reptotal">0</b></div>
        <button class="finish" data-act="finish">Finish</button>
      </div>
      <div id="worktime" class="small muted" hidden></div>
    </div>`;
  el.onclick = onClick;
  el.onchange = onChange;
  el.oninput = onInput;
  updateTotal();
}

function moveUpBanner(slot, ex, rows) {
  if (S.rule !== 'first' || isTimed(ex)) return null;
  for (const r of rows) {
    if (!r.completed || !(r.reps > 0) || r.reps < slot.repMax) continue;
    const w = r.weight ?? 0;
    // Plain bodyweight has no weight to move up from. Adding weight is your call (+ added weight).
    if (ex.kind === 'bodyweight' && !(w > 0)) continue;
    if (rows.some((x) => x.setNumber < r.setNumber && x.completed && (x.weight ?? 0) === w)) continue;
    const later = rows.filter((x) => x.setNumber > r.setNumber && !x.completed && (x.weight ?? 0) === w);
    if (!later.length) continue;
    const key = `${slot.id}:${r.setNumber}`;
    if (S.dismissed.has(key)) continue;
    return { key, from: w, to: stepWeight(w, ex, true), reps: r.reps, set: r.setNumber };
  }
  return null;
}

// Reps to aim for in one set. The target's reps only fit the target's weight, so after moving up mid workout
// the goal is what you did at the new weight in the set before. The first set there aims for the bottom of the range.
function setGoal(slot, ex, tgt, rows, i) {
  const t = tgt && tgt.targetReps ? tgt.targetReps[i] ?? null : null;
  const r = rows[i];
  const w = r.weight ?? 0;
  if (!tgt || tgt.targetWeight == null || w === tgt.targetWeight || isTimed(ex)) return { reps: t, from: 'target' };
  const before = rows.slice(0, i).filter((x) => x.completed && x.reps > 0 && (x.weight ?? 0) === w);
  if (before.length) return { reps: before[before.length - 1].reps, from: 'today' };
  const harder = ex.kind === 'assisted' ? w < tgt.targetWeight : w > tgt.targetWeight;
  return harder ? { reps: slot.repMin, from: 'new' } : { reps: t, from: 'lighter' };
}

function rowState(slot, ex, tgt, rows, idx) {
  const r = rows[idx];
  if (!r.completed) return '';
  if (r.reps == null) return 'done';
  const g = setGoal(slot, ex, tgt, rows, idx);
  const sameWeight = !tgt || tgt.targetWeight == null || (r.weight ?? 0) === tgt.targetWeight;
  if (g.reps && (sameWeight || g.from === 'today')) return r.reps >= g.reps ? 'done met' : 'done below';
  // First set after moving up: under the range is expected there, so it is not marked as a miss.
  if (g.from === 'new' && r.reps < slot.repMin) return 'done';
  if (r.reps >= slot.repMax) return 'done met';
  if (r.reps >= slot.repMin) return 'done';
  return 'done below';
}

// A superset note only helps while that exercise is still in this workout.
function slotNote(slot) {
  const m = /^superset with (.+)$/i.exec((slot.notes || '').trim());
  if (!m) return slot.notes || '';
  const want = m[1].trim().toLowerCase();
  const here = S.slots.some((s) => s.id !== slot.id && [s.label, (S.exercises.get(s.exerciseId) || {}).name]
    .some((n) => String(n || '').toLowerCase() === want));
  return here ? slot.notes : '';
}

function cardHtml(slot) {
  const ex = S.exercises.get(slot.exerciseId);
  const rows = S.sets.filter((r) => r.slotId === slot.id).sort((a, b) => a.setNumber - b.setNumber);
  const tgt = S.targets.get(slot.id);
  const variant = slot.variants ? ((rows[0] && rows[0].variant) || slot.variants[0]) : null;
  const showW = ex.kind !== 'bodyweight' || S.showWeight.has(ex.id) || rows.some((r) => r.weight > 0);
  const wLabel = ex.kind === 'assisted' ? 'Assist lb' : 'Weight lb';

  const last = lastEntry(slot.exerciseId);
  const badges = [
    slot.amrap ? '<span class="badge">AMRAP</span>' : '',
    slot.partialsOnLastSet ? '<span class="badge">Half reps on last set</span>' : '',
    slot.defaultScheme && !last ? '<span class="badge warn">Set your scheme</span>' : '',
  ].join('');

  const lastLine = last
    ? `Last: ${last.sets.map((s) => (s.weight ? `${fmtW(s.weight)} x ${fmtSetReps(ex, s)}` : fmtSetReps(ex, s)) + (s.failure ? ' F' : '')).join(', ')} (${fmtDate(last.session.date)})`
    : 'First time logging this one';

  let targetLine;
  if (tgt) {
    const txt = targetText(tgt, slot, ex);
    targetLine = `<span class="tgt">Target: ${esc(txt)}</span>`;
  } else if (S.baseline) {
    targetLine = '<span class="muted">Baseline week, no target. Log what you do.</span>';
  } else {
    targetLine = '';
  }

  const hasPartial = slot.partialsOnLastSet;
  const sides = !!ex.sides;
  const setRows = rows.map((r, i) => {
    const t = setGoal(slot, ex, tgt, rows, i).reps;
    const isLast = i === rows.length - 1;
    return `
      <div class="setrow ${rowState(slot, ex, tgt, rows, i)}" data-set="${r.id}">
        <div class="setnum">${r.setNumber}</div>
        ${showW ? `<input data-f="weight" inputmode="decimal" placeholder="lb" value="${fmtW(r.weight)}">` : '<div></div>'}
        ${sides
    ? `<div class="lr"><input data-f="repsL" inputmode="numeric" aria-label="Left reps" placeholder="${t ? `L ${t}` : 'L'}" value="${r.repsL ?? r.reps ?? ''}"><input data-f="repsR" inputmode="numeric" aria-label="Right reps" placeholder="${t ? `R ${t}` : 'R'}" value="${r.repsR ?? r.reps ?? ''}"></div>`
    : `<input data-f="reps" inputmode="numeric" placeholder="${t || (isTimed(ex) ? 'sec' : 'reps')}" value="${r.reps ?? ''}">`}
        ${hasPartial ? (isLast ? `<input data-f="partials" inputmode="numeric" placeholder="half" value="${r.partials ?? ''}">` : '<div></div>') : ''}
        <button class="failbtn ${r.failure ? 'on' : ''}" data-act="fail" aria-pressed="${r.failure ? 'true' : 'false'}" aria-label="Set ${r.setNumber} went to failure">F</button>
        <button class="check" data-act="check" aria-label="Log set ${r.setNumber}">${CHECK}</button>
      </div>`;
  }).join('');

  const b = moveUpBanner(slot, ex, rows);
  const harderWord = ex.kind === 'assisted' ? 'Drop assist to' : 'Move up to';
  const banner = b ? `
    <div class="banner">
      <div>Hit ${b.reps} on set ${b.set}. ${harderWord} ${fmtW(b.to)} lb for the next sets?</div>
      <div class="bannerbtns">
        <button data-act="moveup" data-slot="${slot.id}" data-set="${b.set}" data-from="${b.from}" data-to="${b.to}">${ex.kind === 'assisted' ? 'Drop assist' : 'Move up'}</button>
        <button data-act="stay" data-key="${b.key}">Stay</button>
      </div>
    </div>` : '';

  const note = S.session.exerciseNotes[ex.id] || '';
  const noteOpen = S.openNotes.has(ex.id) || note;
  // Seat setting belongs to the exercise, so it carries over to every day and every week.
  const seat = ex.seat || '';
  const seatOpen = S.openSeat.has(ex.id) || seat;

  return `
    <section class="card ex" data-slot="${slot.id}">
      <div class="exhead">
        <div>
          <h2>${esc(variant || slot.label)}</h2>
          <div class="meta">${slot.sets} x ${slot.repMin} to ${slot.repMax}${isTimed(ex) ? ' sec' : ''}</div>
          <div>${badges}</div>
          ${seatOpen ? `<label class="seat">Seat <input data-seat="${ex.id}" maxlength="12" placeholder="setting" value="${esc(seat)}"></label>` : ''}
        </div>
        <div class="exbtns">
          ${slot.variants ? `<button class="chip" data-act="swap" data-slot="${slot.id}">Swap</button>` : ''}
          <button class="chip ${sides ? 'on' : ''}" data-act="sides" data-ex="${ex.id}" aria-pressed="${sides}" aria-label="Log left and right separately">L / R</button>
        </div>
      </div>
      <div class="lines small"><div class="muted">${esc(lastLine)}</div><div>${targetLine}</div></div>
      ${slotNote(slot) ? `<div class="small muted" style="margin-top:4px">${esc(slotNote(slot))}</div>` : ''}
      <div class="colhead"><span></span><span>${showW ? wLabel : ''}</span><span>${sides ? `Left / Right${isTimed(ex) ? ' sec' : ''}` : (isTimed(ex) ? 'Seconds' : 'Reps')}</span>${hasPartial ? '<span>Half</span>' : ''}<span class="failhead">Fail</span><span></span></div>
      ${setRows}
      ${banner}
      <div class="exfoot">
        ${showW ? '' : `<button class="link" data-act="addw" data-ex="${ex.id}">+ added weight</button>`}
        <button class="link" data-act="addset" data-slot="${slot.id}">+ set</button>
        ${rows.length > 1 && !rows[rows.length - 1].completed ? `<button class="link" data-act="rmset" data-slot="${slot.id}">Remove last set</button>` : ''}
        <button class="link" data-act="notes" data-ex="${ex.id}">${note ? 'Note' : 'Add note'}</button>
        ${seatOpen ? '' : `<button class="link" data-act="seat" data-ex="${ex.id}">+ seat</button>`}
        ${S.baseline ? '' : `<button class="link" data-act="refreshtgt" data-slot="${slot.id}">Refresh target</button>`}
        ${S.session.mini ? '' : `<button class="link" data-act="rmex" data-slot="${slot.id}">Remove exercise</button>`}
      </div>
      ${noteOpen ? `<textarea class="note" data-note="${ex.id}" rows="2" placeholder="Note for this exercise">${esc(note)}</textarea>` : ''}
    </section>`;
}

// Rebuild targets for these slots from earlier weeks, then update the cards on screen.
// Empty set rows that were prefilled with the old target weight take the new target weight.
async function refreshSessionTargets(slotIds) {
  if (S.baseline) return alert('Baseline week, there are no targets to refresh yet.');
  const edited = slotIds.filter((id) => { const t = S.targets.get(id); return t && t.overridden; });
  if (edited.length && !confirm(edited.length === 1
    ? 'You edited this target by hand. Replace it with a fresh one?'
    : `You edited ${edited.length} targets by hand. Replace them with fresh ones?`)) return;
  const oldW = new Map(slotIds.map((id) => { const t = S.targets.get(id); return [id, t ? t.targetWeight : null]; }));
  await refreshTargets(S.ws, slotIds);
  S.targets = await weekTargets(S.ws);
  await matchSameWeekTargets(); // a lift done on another day this week still sets the weight
  for (const id of slotIds) {
    const t = S.targets.get(id);
    if (t && t.targetWeight != null) {
      for (const r of S.sets.filter((x) => x.slotId === id && !x.completed && x.reps == null)) {
        if ((r.weight ?? 0) === (oldW.get(id) ?? 0) && r.weight !== t.targetWeight) {
          r.weight = t.targetWeight;
          await put('sets', r);
        }
      }
    }
    refreshCard(id);
  }
}

function refreshCard(slotId) {
  const slot = S.slots.find((s) => s.id === slotId);
  const old = S.el.querySelector(`.card.ex[data-slot="${slotId}"]`);
  if (!old || !slot) return;
  const tmp = document.createElement('div');
  tmp.innerHTML = cardHtml(slot).trim();
  old.replaceWith(tmp.firstElementChild);
}

function updateTotal() {
  // Seconds from timed holds are not reps, so they stay out of the rep total.
  const total = S.sets.filter((r) => r.completed && !isTimed(S.exercises.get(r.exerciseId))).reduce((a, r) => a + (r.reps || 0), 0);
  const t = document.getElementById('reptotal');
  if (t) t.textContent = total;
  // A day with a logged set is not a day to skip.
  const skip = S.el.querySelector('[data-act="skipday"]');
  if (skip) skip.style.display = S.sets.some((r) => r.completed) ? 'none' : 'block';
  const w = document.getElementById('worktime');
  const wt = workoutTime(S.sets);
  if (w) {
    w.hidden = !wt;
    w.textContent = !wt ? '' : wt.mins ? `First set ${fmtClock(wt.first)}, last set ${fmtClock(wt.last)}, ${fmtMins(wt.mins)}` : `First set logged ${fmtClock(wt.first)}`;
  }
}

function flash(input) {
  if (!input) return;
  input.classList.add('shake');
  input.focus();
  setTimeout(() => input.classList.remove('shake'), 500);
}

// Saves a typed value straight away (every keystroke), so closing the app never loses it.
async function saveField(e, refresh) {
  if (!S || S.moving) return;
  const noteEl = e.target.closest('[data-note]');
  if (noteEl) {
    S.session.exerciseNotes[noteEl.dataset.note] = noteEl.value.trim();
    await put('sessions', S.session);
    return;
  }
  const seatEl = e.target.closest('[data-seat]');
  if (seatEl) {
    // Read the saved exercise first so a seat typed here never undoes other edits to it.
    const id = seatEl.dataset.seat;
    const ex = (await get('exercises', id)) || S.exercises.get(id);
    ex.seat = seatEl.value.trim();
    await put('exercises', ex);
    if (S) S.exercises.set(id, ex);
    return;
  }
  const input = e.target.closest('.setrow input');
  if (!input) return;
  const rowEl = input.closest('.setrow');
  const row = S.sets.find((r) => r.id === Number(rowEl.dataset.set));
  if (!row) return;
  const f = input.dataset.f;
  const had = typedReps(row);
  // A set logged before left and right was turned on has one number, which stands for both sides.
  if ((f === 'repsL' || f === 'repsR') && row.completed && row.reps != null) {
    row.repsL = row.repsL ?? row.reps;
    row.repsR = row.repsR ?? row.reps;
  }
  if (f === 'weight') {
    const w = num(input.value);
    if (w !== row.weight) row.weightTyped = true;
    row.weight = w;
  } else row[f] = int(input.value);
  if (f === 'reps') { row.repsL = null; row.repsR = null; }
  if (row.completed && f !== 'partials') {
    // Changing one side of a logged set keeps its reps at the weaker side. An emptied side takes the other one.
    if (refresh && (row.repsL == null) !== (row.repsR == null)) { row.repsL = row.repsL ?? row.repsR; row.repsR = row.repsR ?? row.repsL; }
    if (row.repsL != null && row.repsR != null) row.reps = Math.min(row.repsL, row.repsR);
    const noWeight = row.weight == null && S.exercises.get(row.exerciseId).kind !== 'bodyweight';
    if (noWeight || !(row.reps > 0)) {
      if (!refresh) return; // still typing, the last good numbers stay saved
      if (noWeight || !row.failure) { row.completed = false; row.offAt = Date.now(); }
      if (!(row.reps > 0)) { row.reps = null; row.repsL = null; row.repsR = null; }
      await put('sets', row);
      if (!S) return;
      refreshCard(row.slotId);
      updateTotal();
      return;
    }
  }
  // When you typed the reps is when you did the set, even if the check is tapped later or never.
  if (!row.completed && typedReps(row) !== had) row.typedAt = typedReps(row) > 0 ? Date.now() : null;
  await put('sets', row);
  if (S && refresh && row.completed) {
    refreshCard(row.slotId);
    updateTotal();
  }
}
const onInput = (e) => saveField(e, false);
const onChange = (e) => saveField(e, true);

async function toggleCheck(rowEl) {
  const row = S.sets.find((r) => r.id === Number(rowEl.dataset.set));
  const slot = S.slots.find((s) => s.id === row.slotId);
  const ex = S.exercises.get(row.exerciseId);

  if (row.completed) {
    row.completed = false;
    row.typedAt = null;
    row.offAt = Date.now();
    await put('sets', row);
    refreshCard(row.slotId);
    updateTotal();
    return;
  }

  const wInput = rowEl.querySelector('[data-f="weight"]');
  const rInput = rowEl.querySelector('[data-f="reps"]');
  const lInput = rowEl.querySelector('[data-f="repsL"]');
  const rtInput = rowEl.querySelector('[data-f="repsR"]');
  const pInput = rowEl.querySelector('[data-f="partials"]');
  const weight = wInput ? num(wInput.value) : row.weight;
  if (wInput && ex.kind !== 'bodyweight' && weight === null) return flash(wInput);

  // Left and right: the weaker side counts as the set's reps, so targets push the weaker side up.
  // Only one side typed means both sides did that many.
  let repsL = lInput ? int(lInput.value) : null;
  let repsR = rtInput ? int(rtInput.value) : null;
  if (repsL === null && repsR !== null) repsL = repsR;
  if (repsR === null && repsL !== null) repsR = repsL;
  let reps = lInput ? (repsL === null ? null : Math.min(repsL, repsR)) : int(rInput.value);
  if (reps === null) {
    // One tap logs the reps shown, but only when the weight matches the target or an earlier set today. This works with F lit too,
    // so a failure set still counts toward your next target instead of being saved with no reps.
    const tgt = S.targets.get(slot.id);
    const idx = row.setNumber - 1;
    const t = tgt && tgt.targetReps ? tgt.targetReps[idx] : null;
    const sameWeight = tgt && (tgt.targetWeight == null || (weight ?? 0) === tgt.targetWeight);
    if (t && sameWeight) reps = t;
    else if (tgt && !sameWeight) {
      const rows = S.sets.filter((x) => x.slotId === slot.id).sort((a, b) => a.setNumber - b.setNumber)
        .map((x) => (x === row ? { ...x, weight } : x));
      const g = setGoal(slot, ex, tgt, rows, rows.findIndex((x) => x.id === row.id));
      if (g.from === 'today') reps = g.reps;
    }
  }
  // F is lit and there is no target to fill in: log a set to failure with the reps lost.
  const lost = reps === null && row.failure;
  if (!lost && !(reps > 0)) return flash(rInput || lInput);
  if (lInput && repsL === null && reps > 0) { repsL = reps; repsR = reps; }

  row.weight = weight;
  row.reps = reps;
  row.repsL = lInput ? repsL : null;
  row.repsR = lInput ? repsR : null;
  row.partials = pInput ? int(pInput.value) : null;
  row.completed = true;
  // Unchecking a set to fix a typo and checking it again keeps its first time.
  const fixing = row.at && row.offAt && Date.now() - row.offAt < 3 * 60000;
  if (!fixing) row.at = row.typedAt || Date.now();
  row.offAt = null;
  await put('sets', row);
  if (!S) return; // left the screen while it saved
  // The baseline week is the first week a set is actually logged, not the first week a workout was opened.
  if (!(await getSetting('baselineWeek', null))) {
    await setSetting('baselineWeek', S.ws);
    S.baseline = true;
  }
  refreshCard(row.slotId);
  updateTotal();
  startRest();
}

// These read the sets, change them and save. They run one after the other, so quick taps never mix.
const QUEUED = new Set(['check', 'moveup', 'swap', 'sides', 'addset', 'rmset', 'refreshtgt', 'refreshall', 'rmex', 'gym']);
let acting = null;
let lastTap = { key: '', at: 0 };

async function onClick(e) {
  const btn = e.target.closest('[data-act]');
  if (!btn || !S || S.moving) return;
  const act = btn.dataset.act;
  if (act === 'check' || act === 'sides') {
    // A double tap would turn it on and straight off again.
    const key = `${act}:${act === 'check' ? btn.closest('.setrow').dataset.set : btn.dataset.ex}`;
    const again = lastTap.key === key && e.timeStamp - lastTap.at < 300;
    lastTap = { key, at: e.timeStamp };
    if (again) return;
  }
  const mine = S;
  const run = async () => {
    if (S !== mine || S.moving) return; // finished or left in the meantime
    // The exercise or set may be gone by the time a second tap gets its turn.
    if (btn.dataset.slot && !S.slots.some((x) => x.id === btn.dataset.slot)) return;
    const setEl = btn.closest('.setrow');
    if (setEl && !S.sets.some((r) => r.id === Number(setEl.dataset.set))) return;
    try { await doAction(btn, act); } catch (err) { if (S === mine) throw err; }
  };
  if (!QUEUED.has(act)) return run();
  const job = acting ? acting.then(run) : run();
  const tail = job.catch(() => {});
  acting = tail;
  tail.then(() => { if (acting === tail) acting = null; });
  return job;
}

async function doAction(btn, act) {

  if (act === 'check') return toggleCheck(btn.closest('.setrow'));

  if (act === 'fail') {
    const rowEl = btn.closest('.setrow');
    const row = S.sets.find((r) => r.id === Number(rowEl.dataset.set));
    row.failure = !row.failure;
    row.failureUser = row.failure;
    btn.classList.toggle('on', row.failure);
    btn.setAttribute('aria-pressed', row.failure ? 'true' : 'false');
    // Only a set to failure can be logged without reps.
    const empty = row.completed && !(row.reps > 0) && !row.failure;
    if (empty) { row.completed = false; row.offAt = Date.now(); }
    await put('sets', row);
    if (empty && S) { refreshCard(row.slotId); updateTotal(); }
    return;
  }

  if (act === 'moveup') {
    const { slot, set, from, to } = btn.dataset;
    for (const r of S.sets) {
      if (r.slotId === slot && r.setNumber > Number(set) && !r.completed && (r.weight ?? 0) === Number(from)) {
        r.weight = Number(to);
        r.weightTyped = true;
        await put('sets', r);
      }
    }
    return refreshCard(slot);
  }
  if (act === 'stay') {
    S.dismissed.add(btn.dataset.key);
    return refreshCard(btn.dataset.key.split(':')[0]);
  }
  if (act === 'swap') {
    const slot = S.slots.find((s) => s.id === btn.dataset.slot);
    const rows = S.sets.filter((r) => r.slotId === slot.id);
    const cur = rows[0].variant || slot.variants[0];
    const next = slot.variants[(slot.variants.indexOf(cur) + 1) % slot.variants.length];
    for (const r of rows) { r.variant = next; await put('sets', r); }
    return refreshCard(slot.id);
  }
  if (act === 'addw') {
    S.showWeight.add(btn.dataset.ex);
    const slot = S.slots.find((s) => s.exerciseId === btn.dataset.ex);
    if (!slot) return; // removed a moment ago
    return refreshCard(slot.id);
  }
  if (act === 'sides') return toggleSides(btn.dataset.ex);
  if (act === 'notes') {
    S.openNotes.add(btn.dataset.ex);
    const slot = S.slots.find((s) => s.exerciseId === btn.dataset.ex);
    if (!slot) return; // removed a moment ago
    refreshCard(slot.id);
    const ta = S.el.querySelector(`[data-note="${btn.dataset.ex}"]`);
    if (ta) ta.focus();
    return;
  }
  if (act === 'seat') {
    S.openSeat.add(btn.dataset.ex);
    const slot = S.slots.find((s) => s.exerciseId === btn.dataset.ex);
    if (!slot) return; // removed a moment ago
    refreshCard(slot.id);
    const inp = S.el.querySelector(`[data-seat="${btn.dataset.ex}"]`);
    if (inp) inp.focus();
    return;
  }
  if (act === 'rest-cycle') {
    const opts = [0, 60, 90, 120, 180];
    S.rest = opts[(opts.indexOf(S.rest) + 1) % opts.length];
    await setSetting('restTimerSeconds', S.rest);
    btn.textContent = restLabel();
    if (!S.rest) stopRest(true);
    return;
  }
  if (act === 'rest-add') { S.restEnd = Math.max(S.restEnd, Date.now()) + 15000; return runRest(); }
  if (act === 'rest-skip') return stopRest(true);
  if (act === 'finish') return finish();

  if (act === 'addset') {
    const slot = S.slots.find((x) => x.id === btn.dataset.slot);
    const rows = S.sets.filter((r) => r.slotId === slot.id).sort((a, b) => a.setNumber - b.setNumber);
    const last = rows[rows.length - 1];
    const row = {
      sessionId: S.session.id, slotId: slot.id, exerciseId: slot.exerciseId,
      setNumber: last ? last.setNumber + 1 : 1, weight: last ? last.weight : prefillWeight(slot),
      reps: null, partials: null, completed: false, failure: !!slot.amrap, variant: last ? last.variant : null, extra: true,
    };
    row.id = await put('sets', row);
    S.sets.push(row);
    return refreshCard(slot.id);
  }
  if (act === 'rmset') {
    const rows = S.sets.filter((r) => r.slotId === btn.dataset.slot).sort((a, b) => a.setNumber - b.setNumber);
    const last = rows[rows.length - 1];
    if (!last || last.completed) return;
    await remove('sets', last.id);
    S.sets = S.sets.filter((r) => r.id !== last.id);
    return refreshCard(btn.dataset.slot);
  }
  if (act === 'refreshtgt') return refreshSessionTargets([btn.dataset.slot]);
  if (act === 'refreshall') return refreshSessionTargets(S.slots.map((x) => x.id));
  if (act === 'combine') return openCombineSheet();
  if (act === 'gym') {
    const to = btn.dataset.val;
    if (to === gymOf(S.session)) return;
    const n = S.sets.filter(touched).length;
    if (n && !confirm(`Move the ${n} ${n === 1 ? 'set' : 'sets'} you put in to ${to === 'edge' ? 'Edge Fitness' : 'your gym'}?`)) return;
    const { el, day, session, sets } = S;
    S.moving = true; // taps and typing wait for the redraw, so nothing is saved to the gym you just left
    try {
      await moveToGym(session, to, sets);
      // Fixing the gym of an older workout says nothing about where you are today.
      if (!n || session.date === dateStr()) await setGym(to);
    } catch (err) { if (S) S.moving = false; throw err; }
    if (!S || S.session !== session) return; // left the screen while it moved
    stopRest();
    S = null;
    return renderSession(el, day, await getDays());
  }
  if (act === 'skipday') {
    const { el, day, dayInfo } = S;
    return openSkipSheet(day, dayInfo.title, async () => { stopRest(); S = null; renderSession(el, day, await getDays()); });
  }
  if (act === 'rmex') {
    const slot = S.slots.find((x) => x.id === btn.dataset.slot);
    const mine = S.sets.filter((r) => r.slotId === slot.id);
    if (mine.some((r) => r.completed)) return alert('Uncheck the logged sets first, then remove it.');
    if (!confirm(`Remove ${slot.label} from ${S.dayInfo.title}? Your history stays saved.`)) return;
    for (const r of mine) await remove('sets', r.id);
    S.sets = S.sets.filter((r) => r.slotId !== slot.id);
    await removeSlot(slot.id);
    S.slots = S.slots.filter((x) => x.id !== slot.id);
    return draw();
  }
  if (act === 'organize') {
    return openOrganize(planDay(S.day, gymOf(S.session)), S.exercises, async () => {
      S.slots = slotsFor(S.session, (await loadPlan()).slots);
      draw();
    });
  }
  if (act === 'addex') {
    const pd = planDay(S.day, gymOf(S.session));
    return openAddExercise(pd, async () => {
      const plan = await loadPlan();
      S.allSlots = plan.slots;
      S.exercises = plan.exercises;
      if (S.session.comboDays) {
        // New exercise goes on the main day's plan and into this combined workout.
        const have = new Set(S.session.comboSlotIds);
        for (const x of plan.slots) if (x.day === pd && !have.has(x.id)) S.session.comboSlotIds.push(x.id);
        await put('sessions', S.session);
      }
      S.slots = slotsFor(S.session, plan.slots);
      await ensureWeekTargets(S.ws);
      S.targets = await weekTargets(S.ws);
      await ensureSetRows();
      draw();
      window.scrollTo(0, document.body.scrollHeight);
    });
  }
}

/* Rest timer */
function startRest() {
  if (!S.rest) return;
  S.restEnd = Date.now() + S.rest * 1000;
  runRest();
}
function runRest() {
  clearInterval(restHandle);
  restHandle = setInterval(tickRest, 500);
  tickRest();
}
function tickRest() {
  const bar = document.getElementById('restbar');
  if (!bar || !S) return stopRest();
  const left = Math.ceil((S.restEnd - Date.now()) / 1000);
  bar.hidden = false;
  const txt = document.getElementById('resttxt');
  if (left <= 0) {
    txt.textContent = 'Rest done, next set';
    clearInterval(restHandle);
    restHandle = null;
    if (navigator.vibrate) navigator.vibrate(250);
    return;
  }
  const m = Math.floor(left / 60);
  txt.textContent = `Rest ${m}:${String(left % 60).padStart(2, '0')}`;
}
function stopRest(hide = false) {
  clearInterval(restHandle);
  restHandle = null;
  if (hide) {
    const bar = document.getElementById('restbar');
    if (bar) bar.hidden = true;
  }
}

// Turns the left and right boxes on or off for one exercise. It belongs to the exercise, so it stays that way
// on every day. Logged sets keep what was saved. Reps typed but not checked yet move to the boxes now showing.
async function toggleSides(id) {
  const ex = (await get('exercises', id)) || S.exercises.get(id);
  ex.sides = !ex.sides;
  await put('exercises', ex);
  if (!S) return; // left the screen while it saved
  S.exercises.set(id, ex);
  for (const r of S.sets.filter((x) => x.exerciseId === id && !x.completed)) {
    const n = typedReps(r);
    if (!(n > 0)) continue;
    if (ex.sides) { r.repsL = r.repsL || n; r.repsR = r.repsR || n; r.reps = null; } else r.reps = n;
    await put('sets', r);
  }
  if (!S) return;
  for (const slot of S.slots.filter((x) => x.exerciseId === id)) refreshCard(slot.id);
}

// Reps typed in a set, whether it has one box or a left and a right box. The weaker side counts.
function typedReps(r) {
  const sides = [r.repsL, r.repsR].filter((x) => x > 0);
  return sides.length ? Math.min(...sides) : r.reps > 0 ? r.reps : 0;
}

// The real length of a workout: from the first set logged to the last one. Finish does not matter.
// A set logged more than 90 minutes away from the rest (fixed or added later at home) is left out.
// Returns null when no set has a time, like workouts from before times were saved.
function workoutTime(sets) {
  const rows = sets.filter((r) => r.completed && r.at).sort((a, b) => a.at - b.at || a.setNumber - b.setNumber);
  if (!rows.length) return null;
  const blocks = [[rows[0]]];
  for (let i = 1; i < rows.length; i++) {
    if (rows[i].at - rows[i - 1].at > 90 * 60000) blocks.push([]);
    blocks[blocks.length - 1].push(rows[i]);
  }
  const main = blocks.reduce((a, b) => (b.length > a.length ? b : a));
  const first = main[0].at;
  const last = main[main.length - 1].at;
  return { first, last, rows: main, left: rows.length - main.length, mins: main.length > 1 ? Math.max(1, Math.round((last - first) / 60000)) : null };
}
const fmtClock = (ms) => new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
const fmtMins = (m) => (m < 60 ? `${m} min` : `${Math.floor(m / 60)} hr${m % 60 ? ` ${m % 60} min` : ''}`);

let finishing = false;
async function finish() {
  if (!S || finishing) return;
  finishing = true;
  try {
    if (acting) await acting;
    if (S) await finishNow();
  } finally { finishing = false; }
}

async function finishNow() {
  // Reps typed without tapping the check used to be left out without a word.
  const typed = S.sets.filter((r) => !r.completed && typedReps(r) > 0
    && (r.weight != null || S.exercises.get(r.exerciseId).kind === 'bodyweight'));
  if (typed.length && confirm(`You typed reps for ${typed.length} ${typed.length === 1 ? 'set' : 'sets'} but did not tap the check. Log ${typed.length === 1 ? 'it' : 'them'} too?`)) {
    for (const r of typed) {
      r.reps = typedReps(r);
      if (r.repsL != null || r.repsR != null) { r.repsL = r.repsL || r.reps; r.repsR = r.repsR || r.reps; }
      r.completed = true;
      if (r.typedAt) r.at = r.typedAt;
      await put('sets', r);
    }
    if (!(await getSetting('baselineWeek', null))) await setSetting('baselineWeek', S.ws);
  }
  const done = S.sets.filter((r) => r.completed).length;
  if (!done && !confirm('No sets are logged. Finish anyway?')) return;
  for (const r of S.sets.filter((x) => !x.completed && !(typedReps(x) > 0))) await remove('sets', r.id);
  S.session.finishedAt = Date.now();
  await put('sessions', S.session);
  // Days of the same exercise still to come take the weight you used today.
  const byEx = new Map();
  for (const r of S.sets.filter((x) => x.completed && x.reps > 0)) {
    if (!byEx.has(r.exerciseId)) byEx.set(r.exerciseId, []);
    byEx.get(r.exerciseId).push(r);
  }
  for (const [exId, sets] of byEx) {
    const ex = S.exercises.get(exId);
    const slot = S.slots.find((x) => x.exerciseId === exId);
    // Finishing an older day again (to fix a typo) must not undo the weight from a newer day this week.
    const last = lastEntry(exId);
    const newer = last && last.session.date && (last.session.date > S.session.date
      || (last.session.date === S.session.date && last.session.id > S.session.id));
    if (ex && slot && !newer) await syncWeightToSiblings(ex, sets, S.ws, slot);
  }
  const { el, session } = S;
  stopRest();
  S = null;
  await renderSummary(el, session);
}

/* ------------------------------------------------------------------ */
/* Skipped day                                                         */
/* ------------------------------------------------------------------ */

async function renderSkipped(el, session, dayList) {
  const info = dayList.find((d) => d.key === session.day) || { title: 'Workout' };
  const mini = await miniSlots(session.day);
  el.innerHTML = `
    <a class="back" href="#/today">Today</a>
    <div class="header"><h1>Day skipped</h1></div>
    <p class="sub">${esc(info.title)}, ${fmtDate(session.date)}</p>
    <div class="card">
      <h3>Reason</h3>
      <div>${esc(session.skipReason || 'No reason given')}</div>
      ${session.skipNote ? `<div class="muted small" style="margin-top:6px">${esc(session.skipNote)}</div>` : ''}
      <div class="muted small" style="margin-top:8px">Nothing changes in your targets. Anything you skip carries forward to next time.</div>
    </div>
    ${mini.length ? '<button class="btn" data-act="domini">Do the mini workout now</button>' : ''}
    <button class="btn secondary" data-act="undo">Undo skip and start the full workout</button>
    <a class="btn secondary" href="#/today" style="text-decoration:none;text-align:center;line-height:52px">Done</a>`;
  el.oninput = null; el.onchange = null;
  el.onclick = async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'undo') { await undoSkip(session); return renderSession(el, session.day, dayList); }
    if (act === 'domini') {
      session.mini = true;
      session.miniSlotIds = mini.map((m) => m.slot.id);
      session.gym = await currentGym();
      session.finishedAt = null;
      session.startedAt = Date.now();
      await put('sessions', session);
      if (!(await getSetting('baselineWeek', null))) await setSetting('baselineWeek', session.weekStart);
      return renderSession(el, session.day, dayList);
    }
  };
}

/* ------------------------------------------------------------------ */
/* Finish summary                                                      */
/* ------------------------------------------------------------------ */

async function renderSummary(el, session) {
  stopRest();
  const { exercises, slots: all } = await loadPlan();
  const slots = slotsFor(session, all);
  const allSets = await getAllByIndex('sets', 'sessionId', session.id);
  const sets = allSets.filter((s) => s.completed && s.reps > 0);
  const lostSets = allSets.filter((s) => s.completed && s.reps == null);
  const ws = session.weekStart || weekStart(parseDate(session.date));
  const targets = await weekTargets(ws);
  const baseline = await isBaselineWeek(ws);
  const hist = await loadHistory(session.id);
  // Only what came before this workout. Opening an old summary must not compare it with later ones.
  const before = (exId) => (hist.byExercise.get(exId) || []).filter((h) => !h.session.date || h.session.date < session.date
    || (h.session.date === session.date && h.session.id < session.id));
  const rule = await getRule();
  const days = await getDays();
  const dayInfo = session.comboDays
    ? { title: comboTitle(session, days) }
    : (days.find((d) => d.key === session.day) || { title: 'Workout' });

  let totalReps = 0;
  let volume = 0;
  const lines = [];
  const bests = [];
  const moveUps = [];

  for (const slot of slots) {
    const ex = exercises.get(slot.exerciseId);
    const mine = sets.filter((s) => s.slotId === slot.id).sort((a, b) => a.setNumber - b.setNumber);
    const shown = [...mine, ...lostSets.filter((s) => s.slotId === slot.id)].sort((a, b) => a.setNumber - b.setNumber);
    if (!shown.length) continue;
    if (!mine.length) {
      lines.push(`<div class="row"><div><div class="name">${esc(slot.label)}</div><div class="meta">${shown.map((s) => (s.weight ? `${fmtW(s.weight)} x ? F` : '? F')).join(', ')}</div></div><div class="scheme">reps lost</div></div>`);
      continue;
    }
    const reps = mine.reduce((a, s) => a + s.reps, 0);
    if (!isTimed(ex)) totalReps += reps;
    if (ex.kind === 'weighted') volume += mine.reduce((a, s) => a + (s.weight || 0) * s.reps, 0);
    const goal = targets.get(slot.id) ? targets.get(slot.id).totalRepGoal : null;
    // The rep goal was for the target weight. After moving up, fewer reps is not a miss.
    const tw = targets.get(slot.id) ? targets.get(slot.id).targetWeight : null;
    const wentUp = goal && tw != null && reps < goal && mine.some((s) => (ex.kind === 'assisted' ? (s.weight ?? 0) < tw : (s.weight ?? 0) > tw));
    const cls = goal && !wentUp ? (reps >= goal ? 'ok' : 'low') : '';
    lines.push(`
      <div class="row">
        <div><div class="name">${esc(slot.label)}</div>
          <div class="meta">${shown.map((s) => (s.reps == null ? (s.weight ? `${fmtW(s.weight)} x ?` : '?') : (s.weight ? `${fmtW(s.weight)} x ${fmtSetReps(ex, s)}` : fmtSetReps(ex, s))) + (s.failure ? ' F' : '')).join(', ')}</div></div>
        <div class="scheme ${cls}">${wentUp ? `${reps}${isTimed(ex) ? ' sec' : ''}, heavier` : `${goal ? `${reps} / ${goal}` : reps}${isTimed(ex) ? ' sec' : ''}`}</div>
      </div>`);

    const prior = before(slot.exerciseId).flatMap((h) => h.sets);
    const todayEx = sets.filter((s) => s.exerciseId === slot.exerciseId);
    for (const b of findBests(todayEx, prior, ex.kind)) {
      const w = b.weight ? `${fmtW(b.weight)} lb` : 'bodyweight';
      bests.push(b.type === 'weight'
        ? `${esc(slot.label)}: ${w} for ${b.reps} reps (was ${fmtW(b.prev)} lb)`
        : isTimed(ex) ? `${esc(slot.label)}: ${b.reps} seconds (was ${b.prev})`
          : `${esc(slot.label)}: ${b.reps} reps at ${w} (was ${b.prev})`);
    }

    // Same history the real target is built from: every day of this exercise, not only this one.
    const exHist = before(slot.exerciseId).filter((h) => !h.session.imported && h.session.date);
    const prev = exHist[exHist.length - 1];
    const next = nextTarget({ slot, ex, lastSets: mine, prevSets: prev ? prev.sets : [], rule });
    const wNow = workingWeight(mine, slot.repMin, ex.kind);
    if (next.targetWeight != null && next.targetWeight !== wNow) {
      moveUps.push(`${esc(slot.label)}: ${fmtW(wNow)} to ${fmtW(next.targetWeight)} lb`);
    } else if (next.suggestion && next.suggestion.type === 'addWeight') {
      moveUps.push(`${esc(slot.label)}: top of the range, add weight`);
    }
  }

  // First set logged to last set logged. Older workouts have no set times, so they use open to Finish,
  // unless Finish was tapped hours later, which says nothing about the workout.
  const wt = workoutTime(allSets);
  const span = !wt && session.startedAt && session.finishedAt ? session.finishedAt - session.startedAt : 0;
  const mins = wt ? wt.mins : span > 0 && span < 5 * 3600000 ? Math.max(1, Math.round(span / 60000)) : null;
  const nameOf = (r) => (slots.find((x) => x.id === r.slotId) || {}).label || (exercises.get(r.exerciseId) || {}).name || 'Exercise';
  const timeCard = !wt ? '' : await safe('Workout time', () => `
    <div class="card" id="timecard"><h3>Workout time</h3>
      <div class="row"><div class="name">First set logged</div><div class="scheme">${fmtClock(wt.first)}</div></div>
      ${wt.mins ? `<div class="row"><div class="name">Last set logged</div><div class="scheme">${fmtClock(wt.last)}</div></div>
      <div class="row"><div class="name">Total time</div><div class="scheme">${fmtMins(wt.mins)}</div></div>` : ''}
      ${wt.left ? `<div class="muted small">${wt.left} ${wt.left === 1 ? 'set' : 'sets'} logged at another time ${wt.left === 1 ? 'is' : 'are'} not counted here.</div>` : ''}
      <details class="targets"><summary>Time of every set</summary>
        ${wt.rows.map((r) => `<div class="row"><div class="name">${esc(nameOf(r))}, set ${r.setNumber}</div><div class="scheme">${fmtClock(r.at)}</div></div>`).join('')}
      </details>
    </div>`);
  const list = (title, items, empty) => `
    <div class="card"><h3>${title}</h3>
      ${items.length ? items.map((t) => `<div class="row"><div>${t}</div></div>`).join('') : `<div class="muted small">${empty}</div>`}
    </div>`;

  el.onclick = async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'reopen') {
      session.finishedAt = null;
      await put('sessions', session);
      renderSession(el, session.day, days);
    }
  };
  el.onchange = null;
  el.innerHTML = `
    <a class="back" href="#/today">Today</a>
    <div class="header"><h1>${session.mini ? 'Mini workout done' : 'Workout done'}</h1></div>
    <p class="sub">${session.mini ? `Instead of ${esc(dayInfo.title)}${session.skipReason ? ', skipped: ' + esc(session.skipReason) : ''}` : esc(dayInfo.title)}${gymOf(session) === 'edge' ? ' at Edge Fitness' : ''}, ${fmtDate(session.date)}</p>
    <div class="card stats">
      <div><b>${totalReps}</b><span>reps</span></div>
      <div><b>${Math.round(volume).toLocaleString()}</b><span>lb volume</span></div>
      ${mins ? `<div><b>${mins}</b><span>minutes</span></div>` : ''}
    </div>
    ${timeCard}
    ${baseline ? `<div class="card"><h3>Baseline week</h3><div>Logged. Your targets are built next Monday from what you lifted this week.</div></div>` : ''}
    ${list('New bests', bests, 'None this time.')}
    ${list('Move up next time', moveUps, 'Nothing hit the top of its range yet.')}
    <div class="card"><h3>Reps vs goal</h3>${lines.join('') || '<div class="muted small">No sets logged.</div>'}</div>
    <a class="btn" href="#/today" style="text-decoration:none;text-align:center;line-height:52px">Done</a>
    <button class="btn secondary" data-act="reopen">Reopen to edit sets</button>
  `;
}

// True while a workout is really going on: a set was typed or logged in the last 4 hours.
function inUse() {
  return !!S && S.sets.some((r) => Date.now() - Math.max(r.at || 0, r.typedAt || 0, r.offAt || 0) < 4 * 3600000);
}

return { render, inUse };
})();

/* ===== js/judge.js ===== */
__m['js/judge.js'] = (function () {
// Judges the macros of one food, or of a whole day, against his own daily targets.
// Pure functions: no DOM and no database. Protein density is the main test, because the plan is built around protein.
// tier: 'good' (green), 'ok' (blue), 'poor' (amber), 'none' (too small to judge).

const r0 = (x) => Math.round(x);
const r1 = (x) => Math.round(x * 10) / 10;

// e: { kcal, protein, carbs, fat }   t: his targets { kcal, protein, carbs, fat }
function judgeFood(e, t) {
  const kcal = Number(e.kcal) || 0;
  const p = Number(e.protein) || 0;
  const c = Number(e.carbs) || 0;
  const f = Number(e.fat) || 0;
  if (kcal < 80) return { tier: 'none', label: 'Small item', notes: [], small: true, kcal, protein: p };

  // Grams of protein per 100 kcal, for this food and for his whole day.
  const goalDens = t.kcal > 0 ? (t.protein / t.kcal) * 100 : 7;
  const dens = (p / kcal) * 100;
  const ratio = goalDens > 0 ? dens / goalDens : 0;

  // Split of calories, only when carbs or fat were entered.
  const macroKcal = 4 * p + 4 * c + 9 * f;
  const hasSplit = (c > 0 || f > 0) && macroKcal > 0;
  const split = hasSplit ? { p: (4 * p / macroKcal) * 100, c: (4 * c / macroKcal) * 100, f: (9 * f / macroKcal) * 100 } : null;
  const mismatch = hasSplit && Math.abs(macroKcal - kcal) / kcal > 0.2;
  const fatGoalPct = t.kcal > 0 ? (t.fat * 9 / t.kcal) * 100 : 27;
  const carbGoalPct = t.kcal > 0 ? (t.carbs * 4 / t.kcal) * 100 : 45;
  const fatHeavy = !!split && split.f > Math.max(40, fatGoalPct * 1.5);
  const carbHeavy = !!split && split.c > carbGoalPct * 1.3;

  let tier;
  let label;
  if (ratio >= 1) {
    tier = fatHeavy ? 'ok' : 'good';
    label = fatHeavy ? 'High protein, fat heavy' : 'Protein strong';
  } else if (ratio >= 0.6) {
    tier = fatHeavy || carbHeavy ? 'poor' : 'ok';
    label = fatHeavy ? 'Fat heavy' : carbHeavy ? 'Carb heavy' : (split ? 'Balanced' : 'Decent protein');
  } else {
    tier = 'poor';
    label = fatHeavy ? 'Low protein, fat heavy' : carbHeavy ? 'Low protein, carb heavy' : 'Low protein';
  }

  const notes = [];
  notes.push(`${r1(dens)} g protein per 100 kcal. Your daily goal works out to ${r1(goalDens)}.`);
  if (ratio < 1) notes.push(`At your goal pace, ${r0(kcal)} kcal would carry about ${r0(goalDens * kcal / 100)} g protein. This has ${r0(p)} g.`);
  if (t.kcal > 0 && t.protein > 0) notes.push(`That is ${r0((kcal / t.kcal) * 100)}% of your calories and ${r0((p / t.protein) * 100)}% of your protein goal.`);
  if (t.kcal > 0 && kcal / t.kcal > 0.35) notes.push('A big share of the day in one entry.');
  if (mismatch) notes.push(`Protein, carbs and fat add up to ${r0(macroKcal)} kcal but you entered ${r0(kcal)}. Check the numbers.`);
  if (p === 0) notes.push('No protein entered. Edit it if this food has some.');

  return { tier, label, notes, split, dens, goalDens, ratio, mismatch, fatHeavy, carbHeavy, small: false, kcal, protein: p };
}

// tot: { kcal, protein }   t: his targets for that day
function judgeDay(tot, t) {
  const kcalPct = t.kcal ? tot.kcal / t.kcal : 0;
  const proteinPct = t.protein ? tot.protein / t.protein : 0;
  let tier;
  let label;
  if (proteinPct >= 1) {
    if (kcalPct > 1.1) { tier = 'ok'; label = 'Protein hit, calories over'; }
    else if (kcalPct < 0.8) { tier = 'ok'; label = 'Protein hit, calories low'; }
    else { tier = 'good'; label = 'On target'; }
  } else if (proteinPct >= 0.85) {
    tier = 'ok'; label = 'Close on protein';
  } else {
    tier = 'poor'; label = 'Protein short';
  }
  return { tier, label, kcalPct, proteinPct };
}

return { judgeFood, judgeDay };
})();

/* ===== js/meals.js ===== */
__m['js/meals.js'] = (function () {
// Weigh and build: a food list with real numbers, your own foods from labels, a meal builder that
// adds everything up, and saved meals you can log again with new amounts.
const { getAll, get, put, remove, dateStr } = __m['js/db.js'];
const { targetFor } = __m['js/stats.js'];
const { esc, fmtLong, openSheet, nowTime } = __m['js/ui.js'];
const { judgeFood } = __m['js/judge.js'];

const OZ = 28.3495;
const LB = 453.592;
const num = (v) => { const x = parseFloat(String(v).replace(",", ".")); return x >= 0 ? x : null; };
const n0 = (v) => Math.round(v || 0);
const r1 = (v) => Math.round((v || 0) * 10) / 10;
const fmtQ = (v) => String(Math.round((v || 0) * 100) / 100);

// Built in foods, per 100 g, from USDA FoodData Central (SR Legacy averages).
// Raw and cooked meat are different numbers, because cooking drives off water. Pick the one that
// matches how you weighed it. Anything with a nutrition label is more exact from the label.
// defUnit: what a new line starts with. Plain weighed foods start at 100 g.
const BUILTIN = [
  { id: 'beef-bottom-round-raw', group: 'Meat and fish', name: 'Beef bottom round steak, raw', kcal: 149, protein: 22.7, carbs: 0, fat: 5.8 },
  { id: 'beef-bottom-round-cooked', group: 'Meat and fish', name: 'Beef bottom round steak, cooked (braised)', kcal: 223, protein: 33.6, carbs: 0, fat: 8.9 },
  { id: 'chicken-breast-raw', group: 'Meat and fish', name: 'Chicken breast, raw', kcal: 120, protein: 22.5, carbs: 0, fat: 2.6 },
  { id: 'chicken-breast-cooked', group: 'Meat and fish', name: 'Chicken breast, cooked', kcal: 165, protein: 31.0, carbs: 0, fat: 3.6 },
  { id: 'ground-beef-80-raw', group: 'Meat and fish', name: 'Ground beef 80/20, raw', kcal: 254, protein: 17.2, carbs: 0, fat: 20.0 },
  { id: 'ground-beef-90-raw', group: 'Meat and fish', name: 'Ground beef 90/10, raw', kcal: 176, protein: 20.0, carbs: 0, fat: 10.0 },
  { id: 'salmon-raw', group: 'Meat and fish', name: 'Salmon, farmed, raw', kcal: 208, protein: 20.4, carbs: 0, fat: 13.4 },
  { id: 'tuna-can', group: 'Meat and fish', name: 'Tuna, canned in water, drained', kcal: 116, protein: 25.5, carbs: 0, fat: 0.8 },
  { id: 'egg', group: 'Meat and fish', name: 'Egg, whole', kcal: 143, protein: 12.6, carbs: 0.7, fat: 9.5, units: [{ name: 'large egg', g: 50 }], defUnit: 'large egg' },
  { id: 'rice-white-cooked', group: 'Carbs', name: 'White rice, cooked', kcal: 130, protein: 2.7, carbs: 28.2, fat: 0.3, units: [{ name: 'cup', g: 158 }] },
  { id: 'rice-white-dry', group: 'Carbs', name: 'White rice, dry', kcal: 365, protein: 7.1, carbs: 80.0, fat: 0.7, units: [{ name: 'cup', g: 185 }] },
  { id: 'pasta-cooked', group: 'Carbs', name: 'Pasta, cooked', kcal: 158, protein: 5.8, carbs: 30.9, fat: 0.9, units: [{ name: 'cup', g: 140 }] },
  { id: 'oats-dry', group: 'Carbs', name: 'Oats, dry', kcal: 379, protein: 13.2, carbs: 67.7, fat: 6.5, units: [{ name: 'half cup', g: 40 }] },
  { id: 'potato-baked', group: 'Carbs', name: 'Potato, baked with skin', kcal: 93, protein: 2.5, carbs: 21.2, fat: 0.1 },
  { id: 'sweet-potato-baked', group: 'Carbs', name: 'Sweet potato, baked', kcal: 90, protein: 2.0, carbs: 20.7, fat: 0.2 },
  { id: 'banana', group: 'Fruit and veg', name: 'Banana', kcal: 89, protein: 1.1, carbs: 22.8, fat: 0.3, units: [{ name: 'medium banana', g: 118 }], defUnit: 'medium banana' },
  { id: 'apple', group: 'Fruit and veg', name: 'Apple', kcal: 52, protein: 0.3, carbs: 13.8, fat: 0.2, units: [{ name: 'medium apple', g: 182 }], defUnit: 'medium apple' },
  { id: 'broccoli', group: 'Fruit and veg', name: 'Broccoli, raw', kcal: 34, protein: 2.8, carbs: 6.6, fat: 0.4 },
  { id: 'avocado', group: 'Fruit and veg', name: 'Avocado', kcal: 160, protein: 2.0, carbs: 8.5, fat: 14.7 },
  { id: 'milk-whole', group: 'Dairy', name: 'Milk, whole', kcal: 61, protein: 3.2, carbs: 4.8, fat: 3.3, units: [{ name: 'cup', g: 244 }], defUnit: 'cup' },
  { id: 'milk-2', group: 'Dairy', name: 'Milk, 2%', kcal: 50, protein: 3.3, carbs: 4.8, fat: 2.0, units: [{ name: 'cup', g: 244 }], defUnit: 'cup' },
  { id: 'greek-yogurt-nonfat', group: 'Dairy', name: 'Greek yogurt, plain, nonfat', kcal: 59, protein: 10.2, carbs: 3.6, fat: 0.4 },
  { id: 'cheddar', group: 'Dairy', name: 'Cheddar cheese', kcal: 403, protein: 24.9, carbs: 1.3, fat: 33.1 },
  { id: 'mayo', group: 'Fats and spreads', name: 'Mayonnaise', kcal: 680, protein: 1.0, carbs: 0.6, fat: 74.9, units: [{ name: 'tbsp', g: 13.8 }], defUnit: 'tbsp' },
  { id: 'peanut-butter', group: 'Fats and spreads', name: 'Peanut butter', kcal: 588, protein: 25.1, carbs: 19.6, fat: 50.4, units: [{ name: 'tbsp', g: 16 }], defUnit: 'tbsp' },
  { id: 'olive-oil', group: 'Fats and spreads', name: 'Olive oil', kcal: 884, protein: 0, carbs: 0, fat: 100, units: [{ name: 'tbsp', g: 13.5 }], defUnit: 'tbsp' },
  { id: 'butter', group: 'Fats and spreads', name: 'Butter', kcal: 717, protein: 0.9, carbs: 0.1, fat: 81.1, units: [{ name: 'tbsp', g: 14.2 }], defUnit: 'tbsp' },
].map((f) => ({ ...f, basis: 'g100', src: `b:${f.id}` }));

// A food is either per 100 g (basis g100) or per one serving from a label (basis serving).
// A serving food can also know its grams, so you can weigh it instead of counting.
function userToFood(u) {
  return {
    src: `u:${u.id}`, name: u.name, basis: u.basis === 'serving' ? 'serving' : 'g100',
    servingName: u.servingName || 'serving', servingG: u.servingG > 0 ? u.servingG : null,
    kcal: u.kcal || 0, protein: u.protein || 0, carbs: u.carbs || 0, fat: u.fat || 0, units: [],
  };
}

function unitsOf(f) {
  if (f.typed) return [];
  if (f.basis === 'serving') {
    const out = [{ name: f.servingName || 'serving', g: f.servingG || null, serving: true }];
    if (f.servingG) out.push({ name: 'g', g: 1 }, { name: 'oz', g: OZ });
    return out;
  }
  return [{ name: 'g', g: 1 }, { name: 'oz', g: OZ }, { name: 'lb', g: LB }, ...(f.units || [])];
}

// kcal, protein, carbs and fat for qty of unit. Unknown units count as 0 instead of guessing.
function macrosOf(f, qty, unitName) {
  const q = Number(qty) > 0 ? Number(qty) : 0;
  let factor = 0;
  if (f.typed) factor = 1;
  else if (f.basis === 'serving') {
    if (unitName === (f.servingName || 'serving')) factor = q;
    else {
      const u = unitsOf(f).find((x) => x.name === unitName);
      factor = u && u.g && f.servingG ? (q * u.g) / f.servingG : 0;
    }
  } else {
    const u = unitsOf(f).find((x) => x.name === unitName);
    factor = u && u.g ? (q * u.g) / 100 : 0;
  }
  return { kcal: f.kcal * factor, protein: f.protein * factor, carbs: f.carbs * factor, fat: f.fat * factor };
}

function sumItems(items) {
  return items.reduce((a, it) => {
    const m = macrosOf(it.food, it.qty, it.unit);
    return { kcal: a.kcal + m.kcal, protein: a.protein + m.protein, carbs: a.carbs + m.carbs, fat: a.fat + m.fat };
  }, { kcal: 0, protein: 0, carbs: 0, fat: 0 });
}

// Short text for each line, kept on the logged entry so you can see what went in.
function partsOf(items) {
  return items.map((it) => (it.food.typed ? it.food.name : `${fmtQ(it.qty)} ${it.unit} ${it.food.name}`));
}

function newItem(f) {
  if (f.typed) return { food: f, qty: 1, unit: '' };
  if (f.basis === 'serving') return { food: f, qty: 1, unit: f.servingName || 'serving' };
  return f.defUnit ? { food: f, qty: 1, unit: f.defUnit } : { food: f, qty: 100, unit: 'g' };
}

const perLine = (f) => (f.basis === 'serving'
  ? `${n0(f.kcal)} kcal, ${r1(f.protein)} g protein per ${esc(f.servingName || 'serving')}`
  : `${n0(f.kcal)} kcal, ${r1(f.protein)} g protein per 100 g`);

/* ---------------- Your own foods ---------------- */

// Form for a food from a label. done(savedRow) runs after Save, or done(null) after Delete.
function openFoodForm(row, done) {
  const f = row || { name: '', basis: 'serving', servingName: '', servingG: null, kcal: null, protein: null, carbs: null, fat: null };
  let basis = f.basis === 'g100' ? 'g100' : 'serving';
  const { root, close } = openSheet(`
    <h2>${row ? 'Edit food' : 'New food'}</h2>
    <div class="small muted" style="line-height:1.45">Copy the numbers from the nutrition label. Then you only type how much you had.</div>
    <label class="field">Name<input id="ff-name" value="${esc(f.name || '')}" placeholder="Bread, Dave's Killer"></label>
    <div class="field">Label numbers are for</div>
    <div class="segs" style="margin-top:6px">
      <button type="button" class="seg ${basis === 'serving' ? 'on' : ''}" data-basis="serving">One serving</button>
      <button type="button" class="seg ${basis === 'g100' ? 'on' : ''}" data-basis="g100">100 g</button>
    </div>
    <div id="ff-serv" ${basis === 'serving' ? '' : 'hidden'}>
      <div class="grid2">
        <label class="field">Serving is 1<input id="ff-sname" value="${esc(f.servingName || '')}" placeholder="slice"></label>
        <label class="field">Grams, optional<input id="ff-sg" inputmode="decimal" value="${f.servingG ?? ''}" placeholder="28"></label>
      </div>
      <div class="small muted" style="margin-top:6px">Grams lets you weigh it too. Leave it empty if the label does not say.</div>
    </div>
    <div class="grid2">
      <label class="field">kcal<input id="ff-kcal" inputmode="decimal" value="${f.kcal ?? ''}"></label>
      <label class="field">Protein g<input id="ff-pro" inputmode="decimal" value="${f.protein ?? ''}"></label>
      <label class="field">Carbs g<input id="ff-carb" inputmode="decimal" value="${f.carbs ?? ''}"></label>
      <label class="field">Fat g<input id="ff-fat" inputmode="decimal" value="${f.fat ?? ''}"></label>
    </div>
    <button class="btn" data-act="save">Save food</button>
    ${row ? '<button class="btn secondary" data-act="delete" style="color:var(--warn)">Delete food</button>' : ''}
    <button class="btn secondary" data-act="cancel">Cancel</button>`);
  const q = (id) => root.querySelector(id);
  root.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-basis],[data-act]');
    if (!b) return;
    if (b.dataset.basis) {
      basis = b.dataset.basis;
      root.querySelectorAll('[data-basis]').forEach((x) => x.classList.toggle('on', x.dataset.basis === basis));
      q('#ff-serv').hidden = basis !== 'serving';
      return;
    }
    const act = b.dataset.act;
    if (act === 'cancel') return close();
    if (act === 'delete') {
      await remove('foods', row.id);
      close();
      return done && done(null);
    }
    if (act === 'save') {
      const name = q('#ff-name').value.trim();
      const kcal = num(q('#ff-kcal').value);
      if (!name) return q('#ff-name').classList.add('shake');
      if (kcal === null || kcal < 0) return q('#ff-kcal').classList.add('shake');
      const sg = num(q('#ff-sg').value);
      const saved = {
        ...(row || {}), name, basis,
        servingName: basis === 'serving' ? (q('#ff-sname').value.trim() || 'serving') : null,
        servingG: basis === 'serving' && sg > 0 ? sg : null,
        kcal, protein: Math.max(0, num(q('#ff-pro').value) || 0),
        carbs: Math.max(0, num(q('#ff-carb').value) || 0), fat: Math.max(0, num(q('#ff-fat').value) || 0),
      };
      saved.id = await put('foods', saved);
      close();
      if (done) done(saved);
    }
  });
}

// One off line typed in: total numbers for what you had, like "2 slices bread, 140 kcal".
function openTypedForm(item, done) {
  const f = item ? item.food : { name: '', kcal: null, protein: null, carbs: null, fat: null };
  const { root, close } = openSheet(`
    <h2>${item ? 'Edit line' : 'Type it in'}</h2>
    <div class="small muted" style="line-height:1.45">Totals for what you had, for example 2 slices of bread at 140 kcal.</div>
    <label class="field">What<input id="ty-name" value="${esc(f.name || '')}" placeholder="2 slices bread"></label>
    <div class="grid2">
      <label class="field">kcal<input id="ty-kcal" inputmode="decimal" value="${f.kcal ?? ''}"></label>
      <label class="field">Protein g<input id="ty-pro" inputmode="decimal" value="${f.protein ?? ''}"></label>
      <label class="field">Carbs g<input id="ty-carb" inputmode="decimal" value="${f.carbs ?? ''}"></label>
      <label class="field">Fat g<input id="ty-fat" inputmode="decimal" value="${f.fat ?? ''}"></label>
    </div>
    <button class="btn" data-act="save">${item ? 'Save' : 'Add to meal'}</button>
    <button class="btn secondary" data-act="cancel">Cancel</button>`);
  const q = (id) => root.querySelector(id);
  root.addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    if (act === 'cancel') return close();
    if (act === 'save') {
      const kcal = num(q('#ty-kcal').value);
      if (kcal === null || kcal < 0) return q('#ty-kcal').classList.add('shake');
      const food = {
        typed: true, src: 'typed', basis: 'serving', name: q('#ty-name').value.trim() || 'Typed in',
        kcal, protein: Math.max(0, num(q('#ty-pro').value) || 0),
        carbs: Math.max(0, num(q('#ty-carb').value) || 0), fat: Math.max(0, num(q('#ty-fat').value) || 0),
      };
      close();
      done({ food, qty: 1, unit: '' });
    }
  });
}

// Search sheet. pick(food) gets a food from your list or the built in list.
async function openFoodPicker(pick) {
  const mine = (await getAll('foods')).map(userToFood).sort((a, b) => a.name.localeCompare(b.name));
  const { root, close } = openSheet(`
    <h2>Add a food</h2>
    <input id="fp-q" placeholder="Search, like chicken or rice" autocomplete="off" style="width:100%">
    <div class="grid2" style="margin-top:10px">
      <button class="btn secondary" data-act="label" style="margin:0">From a label</button>
      <button class="btn secondary" data-act="typed" style="margin:0">Type it in</button>
    </div>
    <div id="fp-list" style="margin-top:8px"></div>
    <div class="small muted" style="margin-top:10px;line-height:1.45">Built in foods use USDA averages per 100 g. Raw and cooked meat have different numbers, so pick the one that matches how you weighed it. For anything with a label, the label is more exact.</div>
    <button class="btn secondary" data-act="cancel">Cancel</button>`);
  const list = root.querySelector('#fp-list');
  const row = (f) => `<button class="row tap" data-src="${esc(f.src)}"><div style="text-align:left"><div class="name">${esc(f.name)}</div><div class="meta">${perLine(f)}</div></div><span class="muted">+</span></button>`;
  const draw = () => {
    const words = root.querySelector('#fp-q').value.toLowerCase().split(/\s+/).filter(Boolean);
    const hit = (f) => words.every((w) => f.name.toLowerCase().includes(w));
    const m = mine.filter(hit);
    const b = BUILTIN.filter(hit);
    let h = '';
    if (m.length) h += `<h3 style="margin-top:12px">My foods</h3>${m.map(row).join('')}`;
    if (b.length) {
      let group = '';
      for (const f of b) {
        if (f.group !== group) { group = f.group; h += `<h3 style="margin-top:12px">${esc(group)}</h3>`; }
        h += row(f);
      }
    }
    list.innerHTML = h || '<div class="muted small" style="margin-top:10px">No match. Add it from a label, or type the numbers in.</div>';
  };
  draw();
  root.querySelector('#fp-q').addEventListener('input', draw);
  root.addEventListener('click', (e) => {
    const r = e.target.closest('[data-src]');
    if (r) {
      const f = [...mine, ...BUILTIN].find((x) => x.src === r.dataset.src);
      close();
      return pick(f);
    }
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'cancel') return close();
    if (act === 'label') { close(); return openFoodForm(null, (saved) => { if (saved) pick(userToFood(saved)); }); }
    if (act === 'typed') { close(); return openTypedForm(null, (item) => pick(item.food)); }
  });
}

/* ---------------- Meal builder ---------------- */

// The meal being built. Saved to this phone on every change, so closing the app loses nothing.
let bm = null;
const DRAFT = 'mealDraft';
function saveDraft() { try { localStorage.setItem(DRAFT, JSON.stringify(bm)); } catch { /* ignore */ } }
function loadDraft() { try { return JSON.parse(localStorage.getItem(DRAFT) || 'null'); } catch { return null; } }
function clearDraft() { bm = null; try { localStorage.removeItem(DRAFT); } catch { /* ignore */ } }
// A meal you started and left without adding or cancelling.
function pendingDraft() {
  const d = bm || loadDraft();
  return d && (d.items || []).length ? d : null;
}
function resumeBuilder() { location.hash = '#/food/build'; }

// Open the builder. meal: a saved meal to log or change, or null for a new one. date: which day to log to.
function openBuilder({ meal = null, date = dateStr() } = {}) {
  const base = dateStr();
  bm = meal
    ? { mealId: meal.id, name: meal.name, items: JSON.parse(JSON.stringify(meal.items || [])), date, base }
    : { mealId: null, name: '', items: [], date, base };
  saveDraft();
  location.hash = '#/food/build';
}

function itemHtml(it, i) {
  const m = macrosOf(it.food, it.qty, it.unit);
  const macro = `${n0(m.kcal)} kcal, ${r1(m.protein)} g protein`;
  if (it.food.typed) {
    return `<div class="ing">
      <div class="ingtop"><div class="name">${esc(it.food.name)}</div><button class="link" data-act="rm" data-i="${i}">Remove</button></div>
      <div class="ingrow"><span class="muted small">Typed in</span><span class="ingmac">${macro}</span><button class="chip" data-act="edittyped" data-i="${i}">Edit</button></div>
    </div>`;
  }
  const units = unitsOf(it.food);
  return `<div class="ing">
    <div class="ingtop"><div class="name">${esc(it.food.name)}</div><button class="link" data-act="rm" data-i="${i}">Remove</button></div>
    <div class="ingrow">
      <input class="ingqty" data-i="${i}" inputmode="decimal" value="${fmtQ(it.qty)}" aria-label="Amount">
      <select class="ingunit" data-i="${i}" aria-label="Unit">${units.map((u) => `<option value="${esc(u.name)}" ${u.name === it.unit ? 'selected' : ''}>${esc(u.name)}</option>`).join('')}</select>
      <span class="ingmac" data-mac="${i}">${macro}</span>
    </div>
  </div>`;
}

// Saved meals keep a copy of each food. Swap in the current numbers, so editing a food from a label
// also fixes the meals that use it. A unit that no longer fits goes back to the food's default.
async function refreshItems(items) {
  const mine = new Map((await getAll('foods')).map((u) => [`u:${u.id}`, userToFood(u)]));
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it || !it.food) { items.splice(i--, 1); continue; }
    if (it.food.typed) continue;
    const src = it.food.src || '';
    const fresh = src.startsWith('b:') ? BUILTIN.find((f) => f.src === src) : mine.get(src);
    if (fresh) it.food = fresh;
    if (!unitsOf(it.food).some((u) => u.name === it.unit)) items[i] = newItem(it.food);
  }
}

async function renderBuilder(el, judgeBox) {
  if (!bm) bm = loadDraft();
  if (!bm) bm = { mealId: null, name: '', items: [], date: dateStr(), base: dateStr() };
  await refreshItems(bm.items);
  const today = dateStr();
  // Started on "today" and it is now a new day: log to the new today, not yesterday.
  if (bm.date === bm.base && bm.base !== today) { bm.date = today; bm.base = today; saveDraft(); }
  const date = bm.date || today;
  const target = await targetFor(date);
  const savedMeal = bm.mealId ? await get('meals', bm.mealId) : null;
  if (bm.mealId && !savedMeal) bm.mealId = null; // deleted somewhere else
  const dayWord = date === today ? 'today' : esc(fmtLong(date));

  el.innerHTML = `
    <a class="back" href="#/food">Food</a>
    <div class="header"><h1>${bm.mealId ? 'Saved meal' : 'Build a meal'}</h1><a class="helpbtn" href="#/help/meals" aria-label="Help">?</a></div>
    <p class="sub">Add what went in. Weigh it or count it, and the app does the math.</p>
    <div class="card">
      <label class="field" style="margin-top:0">Meal name<input id="mb-name" value="${esc(bm.name)}" placeholder="Steak sandwich"></label>
    </div>
    <div class="card">
      <h3>What is in it</h3>
      <div id="mb-items">${bm.items.map(itemHtml).join('') || '<div class="muted small">Nothing yet. Tap Add a food.</div>'}</div>
      <button class="btn" data-act="add">Add a food</button>
    </div>
    <div class="card" id="mb-total"></div>
    ${savedMeal ? '' : '<label class="check-line"><input type="checkbox" id="mb-save" checked> Also save as a meal for next time</label>'}
    <button class="btn" data-act="log">Add to ${dayWord}</button>
    ${savedMeal
      ? `<button class="btn secondary" data-act="update">Save changes to this meal</button>
         <button class="btn secondary" data-act="delmeal" style="color:var(--warn)">Delete saved meal</button>`
      : '<button class="btn secondary" data-act="saveonly">Save meal without logging</button>'}
    <button class="btn secondary" data-act="cancel">Cancel</button>`;

  const drawTotal = () => {
    const t = sumItems(bm.items);
    el.querySelector('#mb-total').innerHTML = `
      <h3>Total</h3>
      <div class="stats" style="justify-content:space-between;text-align:left">
        <div><b>${n0(t.kcal)}</b><span>kcal</span></div>
        <div><b>${r1(t.protein)}</b><span>g protein</span></div>
        <div><b>${r1(t.carbs)}</b><span>g carbs</span></div>
        <div><b>${r1(t.fat)}</b><span>g fat</span></div>
      </div>
      ${t.kcal > 0 && judgeBox ? judgeBox(judgeFood({ kcal: t.kcal, protein: t.protein, carbs: t.carbs, fat: t.fat }, target)) : ''}`;
  };
  const drawItems = () => {
    if (!bm || !el.querySelector('#mb-items')) return; // left the screen, the draft is already saved
    el.querySelector('#mb-items').innerHTML = bm.items.map(itemHtml).join('') || '<div class="muted small">Nothing yet. Tap Add a food.</div>';
    drawTotal();
  };
  drawTotal();

  // Typing an amount updates that line and the total without redrawing, so the keyboard stays up.
  el.oninput = (e) => {
    if (!bm) return; // just logged or closed
    if (e.target.id === 'mb-name') {
      bm.name = e.target.value; saveDraft();
      const h = el.querySelector('#mb-namehint'); if (h && bm.name.trim()) h.remove();
      return;
    }
    if (!e.target.classList.contains('ingqty')) return;
    const i = Number(e.target.dataset.i);
    const it = bm.items[i];
    if (!it) return;
    it.qty = num(e.target.value) ?? 0;
    const m = macrosOf(it.food, it.qty, it.unit);
    const cell = el.querySelector(`[data-mac="${i}"]`);
    if (cell) cell.textContent = `${n0(m.kcal)} kcal, ${r1(m.protein)} g protein`;
    saveDraft();
    drawTotal();
  };
  el.onchange = (e) => {
    if (!e.target.classList.contains('ingunit')) return;
    const it = bm.items[Number(e.target.dataset.i)];
    if (!it) return;
    // Switching units keeps the same amount of food (300 g becomes 10.6 oz, 2 large eggs become 100 g).
    // If a unit has no known weight, it starts fresh at 1, or 100 for grams.
    const us = unitsOf(it.food);
    const from = us.find((u) => u.name === it.unit);
    const to = us.find((u) => u.name === e.target.value);
    if (from && to && from.g && to.g) {
      it.qty = (it.qty * from.g) / to.g; // kept exact, shown rounded, so g to oz and back stays 300
    } else it.qty = to && to.name === 'g' ? 100 : 1;
    it.unit = e.target.value;
    saveDraft();
    drawItems();
  };

  const meaningful = () => bm.items.length > 0;
  const mealName = () => (bm.name || '').trim();
  const asEntry = () => {
    const t = sumItems(bm.items);
    return {
      date, time: nowTime(), name: mealName() || 'Meal',
      kcal: n0(t.kcal), protein: r1(t.protein), carbs: r1(t.carbs), fat: r1(t.fat),
      presetId: null, mealId: bm.mealId || null,
      parts: partsOf(bm.items),
    };
  };
  const mealRow = async () => {
    const all = await getAll('meals');
    const row = { name: mealName(), items: bm.items, sortOrder: all.length };
    if (bm.mealId) {
      const old = all.find((m) => m.id === bm.mealId);
      if (old) { row.id = old.id; row.sortOrder = old.sortOrder; }
    }
    return row;
  };
  const needName = () => {
    const inp = el.querySelector('#mb-name');
    inp.classList.remove('shake'); void inp.offsetWidth; inp.classList.add('shake');
    if (!el.querySelector('#mb-namehint')) {
      inp.insertAdjacentHTML('afterend', `<div id="mb-namehint" class="small" style="color:var(--warn);margin-top:6px">Give it a name to save it${bm.mealId ? '' : ', or untick Also save as a meal'}.</div>`);
    }
    inp.focus();
  };
  const needItems = () => {
    const b = el.querySelector('[data-act="add"]');
    b.classList.remove('shake'); void b.offsetWidth; b.classList.add('shake');
  };

  let busy = false;
  el.onclick = async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b || !bm) return;
    const act = b.dataset.act;
    if (busy) return;
    if (['log', 'saveonly', 'update'].includes(act)) {
      busy = true;
      try { await saveAct(act); } finally { busy = false; }
      return;
    }
    if (act === 'add') {
      return openFoodPicker((f) => {
        bm.items.push(newItem(f));
        saveDraft();
        drawItems();
        const inputs = el.querySelectorAll('.ingqty');
        const last = inputs[inputs.length - 1];
        if (last && !f.typed && bm.items[bm.items.length - 1].food === f) { last.focus(); last.select(); }
      });
    }
    if (act === 'rm') { bm.items.splice(Number(b.dataset.i), 1); saveDraft(); return drawItems(); }
    if (act === 'edittyped') {
      const i = Number(b.dataset.i);
      return openTypedForm(bm.items[i], (item) => { bm.items[i] = item; saveDraft(); drawItems(); });
    }
    if (act === 'cancel') { clearDraft(); location.hash = '#/food'; return; }
    if (act === 'delmeal') return delMeal();
  };
  async function saveAct(act) {
    if (act === 'log') {
      if (!meaningful()) return needItems();
      const alsoSave = !bm.mealId && el.querySelector('#mb-save') && el.querySelector('#mb-save').checked;
      if (alsoSave && !mealName()) return needName();
      if (alsoSave) {
        const row = await mealRow();
        bm.mealId = await put('meals', row);
      }
      await put('foodEntries', asEntry());
      clearDraft();
      location.hash = '#/food';
      return;
    }
    if (act === 'saveonly' || act === 'update') {
      if (!meaningful()) return needItems();
      if (!mealName()) return needName();
      await put('meals', await mealRow());
      clearDraft();
      location.hash = '#/food';
    }
  }
  async function delMeal() {
    {
      const { root, close } = openSheet(`
        <h2>Delete ${esc(mealName() || 'this meal')}?</h2>
        <div class="muted small">Only the saved meal goes. Anything you already logged stays in your days.</div>
        <button class="btn" data-act="yes" style="background:var(--warn);color:var(--on-warn)">Delete meal</button>
        <button class="btn secondary" data-act="no">Cancel</button>`);
      root.addEventListener('click', async (ev) => {
        const a = ev.target.closest('[data-act]')?.dataset.act;
        if (a === 'no') return close();
        if (a === 'yes') {
          await remove('meals', bm.mealId);
          close();
          clearDraft();
          location.hash = '#/food';
        }
      });
    }
  }
}

/* ---------------- My foods screen ---------------- */

async function renderFoods(el) {
  const mine = (await getAll('foods')).sort((a, b) => a.name.localeCompare(b.name));
  el.innerHTML = `
    <a class="back" href="#/food">Food</a>
    <div class="header"><h1>My foods</h1><a class="helpbtn" href="#/help/meals" aria-label="Help">?</a></div>
    <p class="sub">Foods you added from labels. They show first when you build a meal.</p>
    <div class="card">
      ${mine.map((u) => `<button class="row tap" data-id="${u.id}"><div style="text-align:left"><div class="name">${esc(u.name)}</div><div class="meta">${perLine(userToFood(u))}</div></div><span class="muted">Edit</span></button>`).join('') || '<div class="muted small">No foods yet. Add one from a nutrition label.</div>'}
      <button class="btn" data-act="new">Add a food from a label</button>
    </div>
    <details class="card">
      <summary>Built in foods (${BUILTIN.length})</summary>
      <div class="small muted" style="margin-top:8px;line-height:1.45">USDA averages per 100 g. Raw and cooked meat have different numbers, because cooking drives off water. Weigh it raw and use raw, or weigh it cooked and use cooked.</div>
      ${BUILTIN.map((f) => `<div class="row"><div><div class="name">${esc(f.name)}</div><div class="meta">${perLine(f)}, ${r1(f.carbs)} g carbs, ${r1(f.fat)} g fat</div></div></div>`).join('')}
    </details>`;
  el.oninput = null;
  el.onchange = null;
  el.onclick = async (e) => {
    const r = e.target.closest('[data-id]');
    if (r) return openFoodForm(mine.find((u) => u.id === Number(r.dataset.id)), () => renderFoods(el));
    if (e.target.closest('[data-act="new"]')) return openFoodForm(null, () => renderFoods(el));
  };
}

return { BUILTIN, unitsOf, macrosOf, sumItems, partsOf, newItem, userToFood, refreshItems, openBuilder, pendingDraft, resumeBuilder, clearDraft, renderBuilder, renderFoods, openFoodForm };
})();

/* ===== js/extras.js ===== */
__m['js/extras.js'] = (function () {
// Extras you can turn on in Settings, the help guide, and the data and privacy page.
const { getAll, getAllByIndex, getSetting, setSetting, dateStr, weekStart, parseDate, dayKey } = __m['js/db.js'];
const { getDays } = __m['js/seed.js'];
const { dailyWeights, avgWindow, targetFor, FULL_DAY_KCAL } = __m['js/stats.js'];
const { esc, addDays, fmtLong } = __m['js/ui.js'];
const { judgeDay } = __m['js/judge.js'];

const n0 = (v) => Math.round(v || 0);
const r1 = (v) => Math.round((v || 0) * 10) / 10;
const help = (s) => `<a class="helpbtn" href="#/help/${s}" aria-label="Help">?</a>`;

// The list of extras. Each is off until you turn it on.
const EXTRAS = [
  { key: 'extraReport', title: 'Sunday report card', text: 'A grade for your week every Sunday: workouts, protein, logging and weigh ins. It shows on Today on Sunday and Monday.' },
];
async function extraOn(key) { return !!(await getSetting(key, false)); }

/* ---------------- Sunday report card ---------------- */

// Which week the report shows by default: this week on Sunday, otherwise the last full week.
function defaultWeek(today = dateStr()) {
  const d = parseDate(today);
  const ws = weekStart(d);
  return d.getDay() === 0 ? ws : addDays(ws, -7);
}

async function weekReport(ws) {
  const we = addDays(ws, 6);
  const today = dateStr();
  const lastDay = we < today ? we : today; // a week still running only counts the days so far
  const dates = [];
  for (let x = ws; x <= lastDay; x = addDays(x, 1)) dates.push(x);
  const nDays = dates.length || 1;

  // Workouts
  const planDays = await getDays();
  const planned = planDays.length;
  const keysSoFar = new Set(dates.map((x) => dayKey(parseDate(x))));
  const plannedSoFar = planDays.filter((d) => keysSoFar.has(d.key)).length;
  const sessions = (await getAll('sessions')).filter((s) => !s.imported && s.date >= ws && s.date <= we);
  let done = 0; let minis = 0; let skips = 0; let setsDone = 0;
  for (const s of sessions) {
    const sets = (await getAllByIndex('sets', 'sessionId', s.id)).filter((r) => r.completed);
    setsDone += sets.length;
    if (s.skipped && !s.mini) { skips += 1; continue; }
    if (!sets.length) continue;
    if (s.mini) minis += 1;
    else done += s.comboDays && s.comboDays.length ? s.comboDays.length : 1;
  }
  done = Math.min(done, planned);

  // Food
  const targetRows = await getAll('nutritionTargets');
  const byDay = new Map();
  for (const e of (await getAll('foodEntries')).filter((x) => x.date >= ws && x.date <= lastDay)) {
    const t = byDay.get(e.date) || { kcal: 0, protein: 0 };
    t.kcal += e.kcal || 0; t.protein += e.protein || 0;
    byDay.set(e.date, t);
  }
  let proteinDays = 0; let onTarget = 0; let kcalSum = 0; let proSum = 0; let fullDays = 0;
  for (const [date, tot] of byDay) {
    const j = judgeDay(tot, await targetFor(date, targetRows));
    if (j.proteinPct >= 1) proteinDays += 1;
    if (j.tier === 'good') onTarget += 1;
    if (tot.kcal >= FULL_DAY_KCAL) { fullDays += 1; kcalSum += tot.kcal; proSum += tot.protein; }
  }
  const foodDays = byDay.size;
  const tgt = await targetFor(lastDay, targetRows);

  // Weight: the 7 day average at the end of this week against the end of last week.
  const daily = await dailyWeights();
  const weighDays = daily.filter((d) => d.date >= ws && d.date <= lastDay).length;
  const avgNow = avgWindow(daily, lastDay);
  const avgPrev = avgWindow(daily, addDays(ws, -1));
  const change = avgNow && avgPrev ? avgNow - avgPrev : null;

  // Cardio
  const cardioMin = (await getAll('cardio')).filter((c) => c.date >= ws && c.date <= lastDay).reduce((a, c) => a + (c.minutes || 0), 0);

  // Grade out of 100. Workouts 40, protein 30, food logging 15, weigh ins 15.
  // A mini workout counts as half a day. Days not reached yet in a running week do not count against you.
  const wPart = plannedSoFar ? Math.min(1, (done + minis * 0.5) / plannedSoFar) : 1;
  const score = Math.round(wPart * 40 + (proteinDays / nDays) * 30 + (foodDays / nDays) * 15 + (Math.min(weighDays, nDays) / nDays) * 15);
  const grade = score >= 90 ? 'A' : score >= 80 ? 'B' : score >= 70 ? 'C' : score >= 60 ? 'D' : 'F';

  // Plain notes: what went well and what to work on.
  const good = []; const work = [];
  if (plannedSoFar && done >= plannedSoFar) good.push(plannedSoFar === planned ? 'Every planned workout done.' : 'Every workout so far done.');
  else if (plannedSoFar) work.push(`${done} of ${plannedSoFar} workouts done${skips ? `, ${skips} skipped` : ''}.`);
  if (proteinDays >= Math.ceil(nDays * 0.8)) good.push(`Protein goal hit on ${proteinDays} of ${nDays} days.`);
  else work.push(`Protein goal hit on ${proteinDays} of ${nDays} days. Add a protein food to the meal you skip it at.`);
  if (foodDays < nDays) work.push(`Food logged on ${foodDays} of ${nDays} days. Days you do not log cannot count.`);
  else good.push('Food logged every day.');
  if (weighDays < nDays) work.push(`Weighed in on ${weighDays} of ${nDays} days. More weigh ins make the trend line more honest.`);
  else good.push('Weighed in every day.');

  return {
    ws, we, nDays, running: we > today, planned, done, minis, skips, setsDone,
    foodDays, proteinDays, onTarget, fullDays, avgKcal: fullDays ? kcalSum / fullDays : 0, avgPro: fullDays ? proSum / fullDays : 0, tgt,
    weighDays, avgNow, change, cardioMin, score, grade, good, work,
  };
}

const range = (ws) => {
  const a = parseDate(ws); const b = parseDate(addDays(ws, 6));
  const o = { month: 'short', day: 'numeric' };
  return `${a.toLocaleDateString(undefined, o)} to ${b.toLocaleDateString(undefined, o)}`;
};

async function renderReport(el, arg) {
  if (!(await extraOn('extraReport'))) {
    el.innerHTML = `
      <a class="back" href="#/settings">Settings</a>
      <div class="header"><h1>Report card</h1>${help('extras')}</div>
      <div class="card"><div>The Sunday report card is off.</div>
      <button class="btn" data-act="on">Turn it on</button></div>`;
    el.onclick = async (e) => {
      if (!e.target.closest('[data-act="on"]')) return;
      await setSetting('extraReport', true);
      renderReport(el, arg);
    };
    return;
  }
  const today = dateStr();
  const thisWeek = weekStart(parseDate(today));
  const ws = /^\d{4}-\d{2}-\d{2}$/.test(arg || '') ? weekStart(parseDate(arg)) : defaultWeek(today);
  const r = await weekReport(ws);
  // Looking at the week still running (midweek) must not hide Sunday's card.
  if (ws <= defaultWeek(today) && ws > (await getSetting('reportSeen', ''))) await setSetting('reportSeen', ws);
  const gcol = r.grade === 'A' || r.grade === 'B' ? 'var(--ok)' : r.grade === 'C' ? 'var(--accent)' : 'var(--warn)';
  const ch = r.change === null ? 'Not enough weigh ins'
    : Math.abs(r.change) < 0.05 ? 'No change' : `${r.change > 0 ? 'Up' : 'Down'} ${Math.abs(r.change).toFixed(1)} lb`;

  el.innerHTML = `
    <a class="back" href="#/today">Today</a>
    <div class="header"><h1>Report card</h1>${help('extras')}</div>
    <div class="datebar">
      <a class="icon-btn" href="#/report/${addDays(ws, -7)}" aria-label="Previous week">&lt;</a>
      <div>${esc(range(ws))}</div>
      ${ws < thisWeek ? `<a class="icon-btn" href="#/report/${addDays(ws, 7)}" aria-label="Next week">&gt;</a>` : '<button class="icon-btn" disabled>&gt;</button>'}
    </div>
    <div class="card" style="display:flex;align-items:center;gap:18px">
      <div class="grade" style="color:${gcol};border-color:${gcol}">${r.grade}</div>
      <div><div class="name">${r.score} out of 100</div>
      <div class="small muted" style="line-height:1.45">${r.running ? `Week so far, ${r.nDays} of 7 days.` : 'Full week.'}</div></div>
    </div>
    ${r.good.length ? `<div class="card"><h3>Went well</h3><ul class="jnotes">${r.good.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>` : ''}
    ${r.work.length ? `<div class="card"><h3>Work on</h3><ul class="jnotes">${r.work.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>` : ''}
    <div class="card">
      <h3>The numbers</h3>
      <div class="row"><div class="name">Workouts</div><div class="scheme">${r.done} of ${r.planned}${r.minis ? `, ${r.minis} mini` : ''}</div></div>
      <div class="row"><div class="name">Sets logged</div><div class="scheme">${r.setsDone}</div></div>
      <div class="row"><div class="name">Average calories</div><div class="scheme">${r.fullDays ? `${n0(r.avgKcal)} of ${n0(r.tgt.kcal)}` : 'None logged'}</div></div>
      <div class="row"><div class="name">Average protein</div><div class="scheme">${r.fullDays ? `${n0(r.avgPro)} of ${n0(r.tgt.protein)} g` : 'None logged'}</div></div>
      <div class="row"><div class="name">Days on target</div><div class="scheme">${r.onTarget} of ${r.nDays}</div></div>
      <div class="row"><div class="name">Weight trend</div><div class="scheme">${esc(ch)}</div></div>
      ${r.avgNow ? `<div class="row"><div class="name">7 day average</div><div class="scheme">${r1(r.avgNow)} lb</div></div>` : ''}
      ${r.cardioMin ? `<div class="row"><div class="name">Cardio</div><div class="scheme">${n0(r.cardioMin)} min</div></div>` : ''}
    </div>
    <details class="card"><summary>How the grade works</summary>
      <div class="small" style="line-height:1.5;margin-top:8px">Out of 100. Workouts done are worth 40, and a mini workout counts as half. Days you hit your protein goal are worth 30. Days you logged food are worth 15. Days you weighed in are worth 15. 90 and up is an A, 80 a B, 70 a C, 60 a D. While a week is still running, only the days so far count.</div>
    </details>`;
  el.onclick = null;
}

// Card on Today, Sunday and Monday, until you open that week's report.
async function todayCardHtml(today = dateStr()) {
  if (!(await extraOn('extraReport'))) return '';
  const day = parseDate(today).getDay();
  if (day !== 0 && day !== 1) return '';
  const ws = defaultWeek(today);
  if ((await getSetting('reportSeen', '')) >= ws) return '';
  const r = await weekReport(ws);
  return `<a class="card linkcard" href="#/report" style="display:flex;align-items:center;gap:14px">
    <div class="grade small">${r.grade}</div>
    <div><h3 style="margin:0">Your week's report card</h3><div class="small muted" style="margin-top:4px">${esc(range(ws))}. Tap to see how it went.</div></div></a>`;
}

/* ---------------- Help guide ---------------- */

const HELP = [
  ['start', 'Getting started', `
    <p>The app has six tabs at the bottom: Goal, Today, Workout, Food, Weight and Progress. Settings is the gear button at the top of Goal and Today.</p>
    <p>A normal day: weigh in on Today when you wake up, do the workout it shows, and log what you eat on Food.</p>
    <p>Every screen has a question mark at the top. Tap it to jump to the help for that screen.</p>
    <p>Everything you log stays on this phone. See <a href="#/privacy">Your data and privacy</a>.</p>`],
  ['goal', 'Goal', `
    <p>Set a goal weight and the app builds a plan: calories each week, weight checkpoints and a cardio schedule. It works for cutting, a lean bulk or holding your weight.</p>
    <p>The Goal tab shows the week you are in, your real weight against the plan, and what is next.</p>`],
  ['today', 'Today', `
    <p>Weigh in first thing in the morning, after the bathroom and before food. Daily weight jumps around with water and salt, so the app uses a 7 day average.</p>
    <p>Below that is today's workout, or the next one on a rest day, and a short food summary.</p>
    <p>Cards show up here when something needs you: a check in, a backup reminder, a monthly photo, or the Sunday waist and neck.</p>`],
  ['workout', 'Workout', `
    <p>Tap a day to start. Each exercise shows a target weight and reps for this week. Log what you actually did, even if it is different.</p>
    <p>When you hit the top of the rep range, the app moves you up next time. Settings, When to move up, decides if the first set or every set has to hit it.</p>
    <p>Lifting at another gym? Pick Edge Fitness above the exercises. Machines and cables there keep their own weights and targets. Dumbbells and bodyweight lifts share one history at both gyms.</p>
    <p>Missed a day? Use Combine with a missed day on Today, or Skip this day. A skip can still be a short mini workout.</p>`],
  ['food', 'Food', `
    <p>The rings show calories and protein for the day. Protein is the one to hit. Calories are a range.</p>
    <p>Quick add is for numbers you already know. Presets are foods you eat often: one tap logs them, and a long press edits them.</p>
    <p>Tap any entry to change or delete it. The arrows at the top let you log on a day you forgot.</p>
    <p>The colored tag on each food says how good it is for your goal, mainly protein per calorie.</p>`],
  ['meals', 'Weigh and build meals', `
    <p>Build a meal on the Food tab adds up anything you made, like a sandwich. Add each part, type how much, and the app does the math.</p>
    <p>For example: 2 slices of bread at 140 kcal (Type it in), 300 g of bottom round (from the list), and 1 tbsp of mayo (from the list).</p>
    <p>Built in foods use USDA numbers per 100 g. Meat is different raw and cooked, because cooking drives off water. If you weighed it raw, pick raw. If you weighed it cooked, pick cooked.</p>
    <p>From a label saves a food from its nutrition label, so next time you only type how much. They live in My foods.</p>
    <p>Leave Also save as a meal for next time ticked, and the meal shows up under Saved meals. Tap it to log it again with new amounts, or tap Add to log it as it was.</p>
    <p>The meal is kept while you build it, so leaving the app does not lose it.</p>`],
  ['weight', 'Weigh ins and measurements', `
    <p>The Weight tab is for weigh ins and measurements. Weigh in every morning. On Sunday, measure your waist and neck at the same spots each time. With your height, that gives a body fat estimate.</p>`],
  ['progress', 'Progress', `
    <p>Three parts: Lifts, Body and Food. Lifts shows each exercise week by week. Body shows weight, waist, body fat, photos and check ins. Food shows calories and protein per day.</p>`],
  ['extras', 'Extras', `
    <p>Extras are things you can turn on in Settings, Extras. They are off until you want them.</p>
    <p>Sunday report card: a grade for your week. Workouts are worth 40, protein days 30, food logging 15 and weigh ins 15. It shows on Today on Sunday and Monday, and you can look back at any week.</p>`],
  ['settings', 'Settings', `
    <p>Theme, text size and font change how the app looks. Notifications, body fat, your goal and nutrition targets are here too.</p>
    <p>Back up often. Your data only lives on this phone, so the backup file is your only copy if the phone is lost. Import backup file brings a backup back.</p>
    <p>Problem log: if part of the app ever fails, that part is left out so the rest keeps working, and the problem is saved here. Tap Copy log and paste it to Claude to get it fixed.</p>`],
];

// The screen you were on before opening help, so Back returns there (even the meal builder).
let cameFrom = '';
function setFrom(hash) { cameFrom = hash; }
// Where Back goes from each help topic if there is nowhere to return to.
const HELP_BACK = { start: 'today', goal: 'goal', today: 'today', workout: 'workout', food: 'food', meals: 'food', weight: 'weight', progress: 'progress', extras: 'settings', settings: 'settings' };

async function renderHelp(el, arg) {
  const open = HELP.some(([k]) => k === arg) ? arg : 'start';
  el.innerHTML = `
    <a class="back" href="${esc(cameFrom || `#/${HELP_BACK[open] || 'today'}`)}">Back</a>
    <div class="header"><h1>Help</h1></div>
    <p class="sub">Tap a topic to open it.</p>
    ${HELP.map(([k, t, body]) => `<details class="card help" id="help-${k}" ${k === open ? 'open' : ''}><summary>${esc(t)}</summary><div class="helpbody">${body}</div></details>`).join('')}
    <a class="card linkcard" href="#/privacy" style="display:flex;align-items:center;justify-content:space-between">
      <div><h3 style="margin:0">Your data and privacy</h3><div class="small muted" style="margin-top:4px">Where your data lives and who can see it</div></div>
      <span class="muted" style="font-size:calc(22px * var(--fs, 1))">&rsaquo;</span>
    </a>`;
  el.onclick = null;
  if (open !== 'start') requestAnimationFrame(() => { const d = el.querySelector(`#help-${open}`); if (d) d.scrollIntoView({ block: 'start' }); });
}

/* ---------------- Data and privacy ---------------- */

async function renderPrivacy(el) {
  el.innerHTML = `
    <a class="back" href="${esc(cameFrom || '#/settings')}">Back</a>
    <div class="header"><h1>Your data</h1>${help('start')}</div>
    <p class="sub">How this app keeps what you log, in plain words.</p>
    <div class="card helpbody">
      <h3>It stays on your phone</h3>
      <p>Everything you log lives in a storage space on this phone that only this app can open. That covers weigh ins, workouts, food, measurements and photos.</p>
      <p>There is no account, no login and no server. Nothing you log is sent anywhere. Nobody else, including whoever made the app, can see it.</p>
    </div>
    <div class="card helpbody">
      <h3>What does use the internet</h3>
      <p>The app files themselves come from GitHub Pages, the same way any website loads. GitHub sees that your phone asked for them, like any website would. It does not see your data.</p>
      <p>The What's new list is fetched from the same place. After the first load the app works with no internet at all.</p>
      <p>There are no ads, no trackers and no analytics.</p>
    </div>
    <div class="card helpbody">
      <h3>Who can get to it</h3>
      <p>Anyone who can unlock your phone and open the app. Your phone lock is the lock for the app too.</p>
      <p>A backup file is a normal file. Whoever has the file can read it, so keep it somewhere private, like your own iCloud Drive.</p>
    </div>
    <div class="card helpbody">
      <h3>How you can lose it</h3>
      <p>Deleting the app from your Home Screen, or clearing Safari website data, deletes everything. A lost or reset phone takes it too.</p>
      <p>The backup in Settings is your safety net, and Today reminds you once a week. To move to a new phone, back up on the old one and use Import backup file on the new one.</p>
      <p>If the app is not opened for a long time, the phone could clear its storage to save space. The app asks the phone to keep it, and opening it now and then keeps it safe.</p>
    </div>
    <div class="card helpbody">
      <h3>Notifications</h3>
      <p>The red number on the icon is worked out on your phone. Timed reminders come from an iPhone Shortcuts automation that you set up yourself. Nothing comes from a server.</p>
    </div>
    <div class="card helpbody">
      <h3>Deleting your data</h3>
      <p>Settings has Reset everything near the bottom. Removing the app from your Home Screen also deletes it. Either way it is gone for good unless you kept a backup.</p>
    </div>`;
  el.onclick = null;
}

return { EXTRAS, extraOn, setFrom, renderReport, todayCardHtml, weekReport, defaultWeek, renderHelp, renderPrivacy, HELP };
})();

/* ===== js/screens/food.js ===== */
__m['js/screens/food.js'] = (function () {
// Food tab: calories and protein for the day.
const { getAll, getAllByIndex, put, remove, getSetting, setSetting, dateStr, dayKey, parseDate } = __m['js/db.js'];
const { targetFor } = __m['js/stats.js'];
const { esc, fmtLong, openSheet, addDays, nowTime } = __m['js/ui.js'];
const { getDays } = __m['js/seed.js'];
const { maybeAutoAdjust, latestWeight } = __m['js/autotargets.js'];
const { judgeFood, judgeDay } = __m['js/judge.js'];
const MB = __m['js/meals.js'];
const { safe } = __m['js/errlog.js'];

let viewDate = null; // lets you log for another day when you forgot
let waterQueue = Promise.resolve();
let viewBase = null; // the real "today" when viewDate was set, so a new day resets the view

const n0 = (v) => Math.round(v || 0);
const num = (v) => { const x = parseFloat(String(v).replace(",", ".")); return x >= 0 ? x : null; };

// Small pill with the verdict, and the full explanation box.
function judgeBadge(j) {
  return j.tier === 'none' ? '' : `<span class="judge ${j.tier}">${esc(j.label)}</span>`;
}
function judgeBox(j) {
  if (j.small) return '<div class="jbox muted small">Small item, too few calories to judge.</div>';
  const sp = j.split;
  const bar = sp ? `
    <div class="jbar"><i style="width:${sp.p}%;background:var(--accent)"></i><i style="width:${sp.c}%;background:var(--macro-c)"></i><i style="width:${sp.f}%;background:var(--macro-f)"></i></div>
    <div class="legend"><span><i style="background:var(--accent)"></i>Protein ${n0(sp.p)}%</span><span><i style="background:var(--macro-c)"></i>Carbs ${n0(sp.c)}%</span><span><i style="background:var(--macro-f)"></i>Fat ${n0(sp.f)}%</span></div>` : '';
  return `
    <div class="jbox">
      <div>${judgeBadge(j)}</div>
      ${bar}
      <ul class="jnotes">${j.notes.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
    </div>`;
}

// more: going past the goal is good (protein), so it turns green instead of amber.
function ring(value, goal, label, unit, more = false) {
  const r = 46;
  const c = 2 * Math.PI * r;
  const pct = goal ? Math.min(1, value / goal) : 0;
  const over = goal && value > goal;
  const hit = more && goal && value >= goal;
  const left = Math.round(goal - value);
  return `
    <div class="ringbox">
      <svg viewBox="0 0 120 120" class="ring">
        <circle cx="60" cy="60" r="${r}" fill="none" style="stroke:var(--border)" stroke-width="10"/>
        <circle cx="60" cy="60" r="${r}" fill="none" style="stroke:${hit ? 'var(--ok)' : over ? 'var(--warn)' : 'var(--accent)'}" stroke-width="10" stroke-linecap="round"
          stroke-dasharray="${c * pct} ${c}" transform="rotate(-90 60 60)"/>
        <text x="60" y="58" text-anchor="middle" style="fill:var(--text)" font-size="20" font-weight="700">${n0(value)}</text>
        <text x="60" y="76" text-anchor="middle" style="fill:var(--muted)" font-size="11">of ${n0(goal)} ${unit}</text>
      </svg>
      <div class="ringlabel">${label}</div>
      <div class="small ${hit ? 'ok' : left < 0 ? 'low' : 'muted'}">${left >= 0 ? `${left} ${unit} left` : `${-left} ${unit} over`}</div>
    </div>`;
}

async function render(el, arg) {
  if (arg === 'review') return renderReview(el);
  if (arg === 'build') return MB.renderBuilder(el, judgeBox);
  if (arg === 'foods') return MB.renderFoods(el);
  const today = dateStr();
  if (!viewDate || viewBase !== today) { viewDate = today; viewBase = today; }
  const date = viewDate;
  await maybeAutoAdjust(today);
  const autoProtein = await getSetting('autoProtein', true);
  const lw = autoProtein && !(await getSetting('goalPlan', null)) ? await latestWeight(date) : null;
  const entries = (await getAllByIndex('foodEntries', 'date', date)).sort((a, b) => (a.time || '').localeCompare(b.time || '') || a.id - b.id);
  const presets = (await getAll('foodPresets')).sort((a, b) => a.sortOrder - b.sortOrder);
  const draft = await safe('Food meal in progress', () => MB.pendingDraft(), null);
  const meals = await safe('Food saved meals', async () => (await getAll('meals'))
    .filter((m) => m && Array.isArray(m.items))
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || String(a.name).localeCompare(String(b.name))), []);
  // Show the numbers Add will log, also after a food in the meal was edited.
  await safe('Food saved meal numbers', async () => { for (const m of meals) await MB.refreshItems(m.items); });
  const target = await targetFor(date);
  const tot = entries.reduce((a, e) => ({
    kcal: a.kcal + (e.kcal || 0), protein: a.protein + (e.protein || 0),
    carbs: a.carbs + (e.carbs || 0), fat: a.fat + (e.fat || 0),
  }), { kcal: 0, protein: 0, carbs: 0, fat: 0 });
  const liftDay = (await getDays()).some((d) => d.key === dayKey(parseDate(date)));
  const carbDone = await getSetting(`carbPortion:${date}`, false);
  const waterOn = await getSetting('waterOn', false);
  const water = waterOn ? await getSetting(`water:${date}`, 0) : 0;
  const yesterdayCount = (await getAllByIndex('foodEntries', 'date', addDays(date, -1))).length;

  el.innerHTML = `
    <div class="header"><h1>Food</h1><a class="helpbtn" href="#/help/food" aria-label="Help">?</a></div>
    <div class="datebar">
      <button class="icon-btn" data-act="prev" aria-label="Previous day">&lt;</button>
      <div>${date === today ? 'Today' : fmtLong(date)}</div>
      <button class="icon-btn" data-act="next" aria-label="Next day" ${date >= today ? 'disabled' : ''}>&gt;</button>
    </div>

    <div class="card rings">
      ${ring(tot.kcal, target.kcal, 'Calories', 'kcal')}
      ${ring(tot.protein, target.protein, 'Protein', 'g', true)}
    </div>
    ${lw ? `<div class="small muted" style="margin:-4px 4px 4px">Protein ${target.protein} g follows your weigh in of ${lw.lb.toFixed(1)} lb${lw.date !== date ? ` (${lw.date === addDays(date, -1) ? 'yesterday' : 'last one logged'})` : ''}</div>` : ''}
    <div class="small muted" style="margin:-4px 4px 12px">Soft guides: carbs ${n0(tot.carbs)} of ${n0(target.carbs)} g, fat ${n0(tot.fat)} of ${n0(target.fat)} g</div>

    ${liftDay ? `<label class="card check-line" style="margin-bottom:12px"><input type="checkbox" data-act="carb" ${carbDone ? 'checked' : ''}> Carb portion before or after lifting</label>` : ''}
    ${waterOn ? `<div class="card" style="display:flex;align-items:center;justify-content:space-between"><div><h3 style="margin:0">Water</h3><div class="name">${water} glasses</div></div><div><button class="chip" data-act="water" data-d="-1">Less</button> <button class="chip" data-act="water" data-d="1">+1 glass</button></div></div>` : ''}

    <div class="card">
      <h3>Quick add</h3>
      <div class="grid2">
        <label class="field" style="margin-top:0">kcal<input id="q-kcal" inputmode="numeric" class="big"></label>
        <label class="field" style="margin-top:0">Protein g<input id="q-pro" inputmode="decimal" class="big"></label>
      </div>
      <label class="field">Name, optional<input id="q-name" placeholder="Food"></label>
      <details class="targets"><summary>More</summary>
        <div class="grid2">
          <label class="field">Carbs g<input id="q-carb" inputmode="decimal"></label>
          <label class="field">Fat g<input id="q-fat" inputmode="decimal"></label>
        </div>
      </details>
      <div id="q-judge"></div>
      <label class="check-line"><input type="checkbox" id="q-preset"> Save as preset</label>
      <button class="btn" data-act="quick">Add</button>
    </div>

    <div class="card">
      <h3>Weigh and build</h3>
      <div class="small muted" style="line-height:1.45">Add up a meal you made. Weigh or count each part and the math is done for you.</div>
      ${draft ? `<div class="banner" style="margin-top:10px">
        <b>Meal in progress:</b> ${esc(draft.name || 'No name yet')}, ${draft.items.length} ${draft.items.length === 1 ? 'item' : 'items'}
        <div class="grid2" style="margin-top:8px"><button class="chip" data-act="resume">Continue</button><button class="chip" data-act="discard">Discard</button></div>
      </div>` : ''}
      <div class="grid2" style="margin-top:10px">
        <button class="btn" data-act="build" style="margin:0">${draft ? 'New meal' : 'Build a meal'}</button>
        <a class="btn secondary" href="#/food/foods" style="margin:0;text-decoration:none;text-align:center;line-height:52px">My foods</a>
      </div>
      ${meals.length ? `<h3 style="margin-top:16px">Saved meals</h3>
        ${meals.map((m) => { const t = MB.sumItems(m.items || []); return `
          <div class="row mealrow">
            <button class="tap mealopen" data-act="meal" data-id="${m.id}"><div class="name">${esc(m.name)}</div><div class="meta">${n0(t.kcal)} kcal, ${n0(t.protein)} g protein, ${(m.items || []).length} ${(m.items || []).length === 1 ? 'item' : 'items'}</div></button>
            <button class="chip" data-act="mealadd" data-id="${m.id}">Add</button>
          </div>`; }).join('')}
        <div class="small muted" style="margin-top:8px">Tap a meal to change the amounts first. Add logs it as saved.</div>` : ''}
    </div>

    <div class="card">
      <h3>Presets <button class="link" data-act="newpreset" style="float:right;min-height:0">New preset</button></h3>
      <div class="presets">
        ${presets.map((p) => `
          <button class="preset" data-act="preset" data-id="${p.id}">
            <b>${esc(p.name)}</b>
            <span>${p.kcal != null ? n0(p.kcal) + ' kcal' : 'tap to set'}${p.protein != null ? ', ' + n0(p.protein) + ' g' : p.kcal != null ? ', tap to add protein' : ''}</span>
          </button>`).join('') || '<div class="muted small">No presets yet.</div>'}
      </div>
      <div class="small muted" style="margin-top:8px">Long press a preset to edit it.</div>
    </div>

    <div class="card">
      <h3>${date === today ? "Today's" : 'Day'} entries</h3>
      ${entries.map((e) => `
        <button class="row tap" data-act="edit" data-id="${e.id}">
          <div style="text-align:left"><div class="name">${esc(e.name || 'Food')}</div><div class="meta">${esc(e.time || '')}</div>${judgeBadge(judgeFood(e, target))}</div>
          <div class="scheme">${n0(e.kcal)} kcal, ${n0(e.protein)} g</div>
        </button>`).join('') || '<div class="muted small">Nothing logged yet.</div>'}
      ${yesterdayCount && !entries.length ? `<button class="btn secondary" data-act="repeat">Repeat yesterday (${yesterdayCount} entries)</button>` : ''}
    </div>
    <a class="btn secondary" href="#/food/review" style="margin-bottom:12px">Review past foods</a>

    <details class="card targets">
      <summary>Eating tips</summary>
      <div class="small" style="margin-top:8px;line-height:1.5">
        Have a solid carb portion around the lift. Cut sugar and sauces but keep carbs. Drink plenty of water. Salt your food normally.
      </div>
    </details>`;

  // Long press opens the editor. firedAt swallows only the tap that ends that same long press,
  // so cancelling the editor never eats your next real tap.
  let pressTimer = null;
  let firedAt = 0;
  const presetEl = (t) => t.closest('[data-act="preset"]');
  const openEdit = (b) => {
    if (Date.now() - firedAt < 800) return; // Android sends both the timer and contextmenu for one hold
    firedAt = Date.now();
    editPreset(presets.find((p) => p.id === Number(b.dataset.id)), () => render(el));
  };
  const cancelPress = () => { clearTimeout(pressTimer); pressTimer = null; };
  el.ontouchstart = (e) => {
    cancelPress();
    const b = presetEl(e.target);
    if (!b) return;
    pressTimer = setTimeout(() => { pressTimer = null; openEdit(b); }, 550);
  };
  el.ontouchend = cancelPress;
  el.ontouchmove = cancelPress;
  el.ontouchcancel = cancelPress;
  el.oncontextmenu = (e) => {
    const b = presetEl(e.target);
    if (!b) return;
    e.preventDefault();
    cancelPress();
    openEdit(b);
  };

  // Verdict preview while typing in Quick add, before anything is logged.
  el.oninput = (e) => {
    if (!e.target.id || !e.target.id.startsWith('q-')) return;
    const v = (id) => num(el.querySelector(id).value);
    const kcal = v('#q-kcal');
    el.querySelector('#q-judge').innerHTML = kcal
      ? judgeBox(judgeFood({ kcal, protein: v('#q-pro') || 0, carbs: v('#q-carb') || 0, fat: v('#q-fat') || 0 }, target))
      : '';
  };

  el.onchange = async (e) => {
    if (e.target.dataset.act === 'carb') await setSetting(`carbPortion:${date}`, e.target.checked);
  };

  el.onclick = async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    if (Date.now() - firedAt < 800) return;
    const act = btn.dataset.act;
    const log = async (o) => {
      await put('foodEntries', { date, time: nowTime(), name: o.name || '', kcal: o.kcal || 0, protein: o.protein || 0, carbs: o.carbs || 0, fat: o.fat || 0, presetId: o.presetId ?? null });
    };

    if (act === 'prev') { viewDate = addDays(date, -1); return render(el); }
    if (act === 'next') { viewDate = addDays(date, 1); return render(el); }
    if (act === 'water') {
      // Counted from the saved number, one tap at a time, so quick taps all count.
      waterQueue = waterQueue.then(async () => setSetting(`water:${date}`, Math.max(0, (await getSetting(`water:${date}`, 0)) + Number(btn.dataset.d)))).catch(() => {});
      await waterQueue;
      return render(el);
    }
    if (act === 'quick') {
      const q = (id) => el.querySelector(id);
      const kcal = num(q('#q-kcal').value);
      const protein = num(q('#q-pro').value);
      if (kcal === null && protein === null) { q('#q-kcal').classList.add('shake'); return; }
      if (q('#q-preset').checked && !q('#q-name').value.trim()) { q('#q-name').classList.add('shake'); q('#q-name').focus(); return; } // a preset needs a name
      if (btn.disabled) return; // a double tap logs once
      btn.disabled = true;
      const o = { name: q('#q-name').value.trim(), kcal: kcal || 0, protein: protein || 0, carbs: num(q('#q-carb').value) || 0, fat: num(q('#q-fat').value) || 0 };
      if (q('#q-preset').checked) {
        const id = await put('foodPresets', { name: o.name, kcal: o.kcal, protein: o.protein, carbs: o.carbs, fat: o.fat, sortOrder: presets.length });
        o.presetId = id;
      }
      await log(o);
      return render(el);
    }
    if (act === 'preset') {
      const p = presets.find((x) => x.id === Number(btn.dataset.id));
      // Blank numbers (the starting presets have no protein yet) get filled in once, on first use.
      if (p.kcal == null || p.protein == null) return editPreset(p, () => render(el), true);
      if (btn.disabled) return; // a double tap logs once
      btn.disabled = true;
      await log({ ...p, presetId: p.id });
      return render(el);
    }
    if (act === 'newpreset') return editPreset(null, () => render(el));
    if (act === 'build') return MB.openBuilder({ date });
    if (act === 'resume') return MB.resumeBuilder();
    if (act === 'discard') { MB.clearDraft(); return render(el); }
    if (act === 'meal' || act === 'mealadd') {
      const m = meals.find((x) => x.id === Number(btn.dataset.id));
      if (!m) return render(el);
      if (act === 'meal') return MB.openBuilder({ meal: m, date });
      if (btn.disabled) return; // a double tap logs once
      btn.disabled = true;
      const items = JSON.parse(JSON.stringify(m.items || []));
      await MB.refreshItems(items);
      const t = MB.sumItems(items);
      await put('foodEntries', {
        date, time: nowTime(), name: m.name, kcal: n0(t.kcal), protein: Math.round(t.protein * 10) / 10,
        carbs: Math.round(t.carbs * 10) / 10, fat: Math.round(t.fat * 10) / 10, presetId: null, mealId: m.id,
        parts: MB.partsOf(items),
      });
      return render(el);
    }
    if (act === 'repeat') {
      const prev = await getAllByIndex('foodEntries', 'date', addDays(date, -1));
      const k = prev.reduce((a, y) => a + (y.kcal || 0), 0);
      const p = prev.reduce((a, y) => a + (y.protein || 0), 0);
      const { root, close } = openSheet(`
        <h2>Copy yesterday?</h2>
        <div class="muted small">This copies ${prev.length} ${prev.length === 1 ? "entry" : "entries"} (${n0(k)} kcal, ${n0(p)} g protein) into ${date === today ? 'today' : esc(fmtLong(date))}.</div>
        <button class="btn" data-act="yes">Yes, copy them</button>
        <button class="btn secondary" data-act="cancel">Cancel</button>`);
      root.addEventListener('click', async (ev) => {
        const a = ev.target.closest('[data-act]')?.dataset.act;
        if (!a) return;
        if (a === 'cancel') return close();
        if (a === 'yes') {
          if (ev.target.disabled) return;
          ev.target.disabled = true;
          for (const y of prev) {
            await put('foodEntries', { date, time: nowTime(), name: y.name || '', kcal: y.kcal || 0, protein: y.protein || 0, carbs: y.carbs || 0, fat: y.fat || 0, presetId: y.presetId ?? null, ...(y.mealId ? { mealId: y.mealId } : {}), ...(y.parts ? { parts: y.parts } : {}) });
          }
          close();
          render(el);
        }
      });
      return;
    }
    if (act === 'edit') return editEntry(entries.find((x) => x.id === Number(btn.dataset.id)), () => render(el));
  };
}

function fields(o) {
  return `
    <label class="field">Name<input id="f-name" value="${esc(o.name || '')}"></label>
    <div class="grid2">
      <label class="field">kcal<input id="f-kcal" inputmode="numeric" value="${o.kcal ?? ''}"></label>
      <label class="field">Protein g<input id="f-pro" inputmode="decimal" value="${o.protein ?? ''}"></label>
      <label class="field">Carbs g<input id="f-carb" inputmode="decimal" value="${o.carbs ?? ''}"></label>
      <label class="field">Fat g<input id="f-fat" inputmode="decimal" value="${o.fat ?? ''}"></label>
    </div>`;
}
const read = (root) => ({
  name: root.querySelector('#f-name').value.trim(),
  kcal: num(root.querySelector('#f-kcal').value),
  protein: num(root.querySelector('#f-pro').value),
  carbs: num(root.querySelector('#f-carb').value),
  fat: num(root.querySelector('#f-fat').value),
});

async function editEntry(row, done) {
  const t = await targetFor(row.date || dateStr());
  const { root, close } = openSheet(`
    <h2>Edit entry</h2>
    ${row.parts && row.parts.length ? `<div class="small muted" style="line-height:1.45">Made from: ${row.parts.map(esc).join(', ')}</div>` : ''}
    ${fields(row)}
    <div id="e-judge">${judgeBox(judgeFood(row, t))}</div>
    <button class="btn" data-act="save">Save</button>
    <button class="btn secondary" data-act="delete" style="color:var(--warn)">Delete entry</button>
    <button class="btn secondary" data-act="cancel">Cancel</button>`);
  root.addEventListener('input', () => {
    root.querySelector('#e-judge').innerHTML = judgeBox(judgeFood({ ...read(root) }, t));
  });
  root.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    if (act === 'cancel') return close();
    if (act === 'delete') { await remove('foodEntries', row.id); close(); return done(); }
    if (act === 'save') {
      const o = read(root);
      await put('foodEntries', { ...row, ...o, kcal: o.kcal || 0, protein: o.protein || 0, carbs: o.carbs || 0, fat: o.fat || 0 });
      close();
      done();
    }
  });
}

// Presets: first tap on a blank one asks for the numbers, saves them, and logs it.
function editPreset(p, done, logAfter = false) {
  const row = p || { name: '', kcal: null, protein: null, carbs: null, fat: null };
  const { root, close } = openSheet(`
    <h2>${p ? 'Edit preset' : 'New preset'}</h2>
    ${logAfter ? '<div class="muted small">Enter the numbers once. They are saved for next time and this one gets logged now.</div>' : ''}
    ${fields(row)}
    <button class="btn" data-act="save">${logAfter ? 'Save and log' : 'Save'}</button>
    ${p ? '<button class="btn secondary" data-act="left">Move earlier</button><button class="btn secondary" data-act="delete" style="color:var(--warn)">Delete preset</button>' : ''}
    <button class="btn secondary" data-act="cancel">Cancel</button>`);
  root.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    if (act === 'cancel') return close();
    if (act === 'delete') { await remove('foodPresets', p.id); close(); return done(); }
    if (act === 'left') {
      const all = (await getAll('foodPresets')).sort((a, b) => a.sortOrder - b.sortOrder);
      const i = all.findIndex((x) => x.id === p.id);
      if (i > 0) {
        [all[i - 1], all[i]] = [all[i], all[i - 1]];
        for (let k = 0; k < all.length; k++) await put('foodPresets', { ...all[k], sortOrder: k });
      }
      close();
      return done();
    }
    if (act === 'save') {
      const o = read(root);
      if (!o.name) return root.querySelector('#f-name').classList.add('shake');
      const all = await getAll('foodPresets');
      const saved = { ...row, ...o, sortOrder: p ? p.sortOrder : all.length };
      // Logged from a blank preset: a field left empty means 0, so it does not ask again next time.
      if (logAfter) { saved.kcal = saved.kcal ?? 0; saved.protein = saved.protein ?? 0; }
      const id = await put('foodPresets', saved);
      if (logAfter) {
        await put('foodEntries', { date: viewDate || dateStr(), time: nowTime(), name: o.name, kcal: o.kcal || 0, protein: o.protein || 0, carbs: o.carbs || 0, fat: o.fat || 0, presetId: id });
      }
      close();
      done();
    }
  });
}

// Review past foods: every food you have logged, judged, by food or by day.
const rv = { mode: 'food', range: 30, sort: 'eaten', q: '' };
const SORTS = [['eaten', 'Most eaten'], ['protein', 'Best protein'], ['kcal', 'Most calories']];
const RANGES = [[7, '7 days'], [30, '30 days'], [0, 'All time']];

async function renderReview(el) {
  const today = dateStr();
  const from = rv.range ? addDays(today, -(rv.range - 1)) : '';
  const entries = (await getAll('foodEntries')).filter((e) => e.date >= from);
  const targetRows = await getAll('nutritionTargets');
  const cur = await targetFor(today, targetRows);

  const seg = (list, key, val) => list.map(([v, l]) => `<button class="seg ${val === v ? 'on' : ''}" data-set="${key}" data-v="${v}">${l}</button>`).join('');
  el.innerHTML = `
    <a class="back" href="#/food">Food</a>
    <div class="header"><h1>Review foods</h1><a class="helpbtn" href="#/help/food" aria-label="Help">?</a></div>
    <div class="small muted" style="margin:-4px 4px 12px">Each food is judged against your own daily goals, mainly protein per calorie.</div>
    <div class="segs" style="margin-bottom:8px">${seg([['food', 'By food'], ['day', 'By day']], 'mode', rv.mode)}</div>
    <div class="segs" style="margin-bottom:8px">${seg(RANGES, 'range', rv.range)}</div>
    ${rv.mode === 'food' ? `
      <div class="segs" style="margin-bottom:8px">${seg(SORTS, 'sort', rv.sort)}</div>
      <input id="rv-q" type="search" placeholder="Search foods" value="${esc(rv.q)}" style="width:100%;margin-bottom:12px">` : '<div style="height:4px"></div>'}
    <div class="card" id="rv-list"></div>`;

  // Group by food name (ignoring capital letters), averaging the numbers for each food.
  const groups = new Map();
  for (const e of entries) {
    const nm = (e.name || '').trim();
    const key = nm.toLowerCase() || '(unnamed)';
    const g = groups.get(key) || { key, name: nm || 'Unnamed food', n: 0, kcal: 0, protein: 0, carbs: 0, fat: 0, items: [] };
    g.n += 1;
    for (const k of ['kcal', 'protein', 'carbs', 'fat']) g[k] += e[k] || 0;
    g.items.push(e);
    groups.set(key, g);
  }
  const foods = [...groups.values()].map((g) => {
    const avg = { kcal: g.kcal / g.n, protein: g.protein / g.n, carbs: g.carbs / g.n, fat: g.fat / g.n };
    g.items.sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.time || '').localeCompare(a.time || ''));
    return { ...g, avg, last: g.items[0].date, j: judgeFood(avg, cur) };
  });

  const byDate = new Map();
  for (const e of entries) {
    if (!byDate.has(e.date)) byDate.set(e.date, []);
    byDate.get(e.date).push(e);
  }
  const days = [];
  for (const [date, list] of byDate) {
    const tot = list.reduce((a, e) => ({ kcal: a.kcal + (e.kcal || 0), protein: a.protein + (e.protein || 0) }), { kcal: 0, protein: 0 });
    const t = await targetFor(date, targetRows);
    days.push({ date, list, tot, j: judgeDay(tot, t) });
  }
  days.sort((a, b) => b.date.localeCompare(a.date));

  const drawList = () => {
    const box = el.querySelector('#rv-list');
    if (rv.mode === 'day') {
      box.innerHTML = days.map((d) => `
        <button class="row tap" data-act="day" data-date="${d.date}">
          <div style="text-align:left"><div class="name">${esc(fmtLong(d.date))}</div><div class="meta">${d.list.length} ${d.list.length === 1 ? 'entry' : 'entries'}</div><span class="judge ${d.j.tier}">${esc(d.j.label)}</span></div>
          <div class="scheme">${n0(d.tot.kcal)} kcal, ${n0(d.tot.protein)} g</div>
        </button>`).join('') || '<div class="muted small">Nothing logged in this range.</div>';
      return;
    }
    const q = rv.q.trim().toLowerCase();
    const dens = (f) => (f.avg.kcal >= 80 ? f.avg.protein / f.avg.kcal : -1);
    const shown = foods.filter((f) => !q || f.name.toLowerCase().includes(q)).sort((a, b) => {
      if (rv.sort === 'protein') return dens(b) - dens(a);
      if (rv.sort === 'kcal') return b.avg.kcal - a.avg.kcal;
      return b.n - a.n || b.last.localeCompare(a.last);
    });
    box.innerHTML = shown.map((f) => `
      <button class="row tap" data-act="food" data-key="${esc(f.key)}">
        <div style="text-align:left"><div class="name">${esc(f.name)}</div><div class="meta">${f.n} ${f.n === 1 ? 'time' : 'times'}, last ${esc(fmtLong(f.last))}</div>${judgeBadge(f.j)}</div>
        <div class="scheme">${n0(f.avg.kcal)} kcal, ${n0(f.avg.protein)} g</div>
      </button>`).join('') || '<div class="muted small">No foods match.</div>';
  };
  drawList();

  el.oninput = (e) => {
    if (e.target.id !== 'rv-q') return;
    rv.q = e.target.value;
    drawList();
  };
  el.onclick = async (e) => {
    const sb = e.target.closest('[data-set]');
    if (sb) {
      const v = sb.dataset.v;
      rv[sb.dataset.set] = sb.dataset.set === 'range' ? Number(v) : v;
      return renderReview(el);
    }
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    if (btn.dataset.act === 'food') {
      const f = foods.find((x) => x.key === btn.dataset.key);
      const { root, close } = openSheet(`
        <h2>${esc(f.name)}</h2>
        <div class="muted small">Average of ${f.n} ${f.n === 1 ? 'entry' : 'entries'}: ${n0(f.avg.kcal)} kcal, ${n0(f.avg.protein)} g protein, ${n0(f.avg.carbs)} g carbs, ${n0(f.avg.fat)} g fat.</div>
        ${judgeBox(f.j)}
        <h3 style="margin-top:16px">Recent</h3>
        ${f.items.slice(0, 10).map((x) => `<div class="row"><div class="name">${esc(fmtLong(x.date))}</div><div class="scheme">${n0(x.kcal)} kcal, ${n0(x.protein)} g</div></div>`).join('')}
        <button class="btn secondary" data-act="close">Close</button>`);
      root.addEventListener('click', (ev) => { if (ev.target.closest('[data-act="close"]')) close(); });
      return;
    }
    if (btn.dataset.act === 'day') {
      const d = days.find((x) => x.date === btn.dataset.date);
      const t = await targetFor(d.date, targetRows);
      const { root, close } = openSheet(`
        <h2>${esc(fmtLong(d.date))}</h2>
        <div class="muted small">${n0(d.tot.kcal)} of ${n0(t.kcal)} kcal, ${n0(d.tot.protein)} of ${n0(t.protein)} g protein.</div>
        <div style="margin-top:8px"><span class="judge ${d.j.tier}">${esc(d.j.label)}</span></div>
        <div style="margin-top:12px">
          ${[...d.list].sort((a, b) => (a.time || '').localeCompare(b.time || '')).map((x) => `<div class="row"><div style="text-align:left"><div class="name">${esc(x.name || 'Food')}</div>${judgeBadge(judgeFood(x, t))}</div><div class="scheme">${n0(x.kcal)} kcal, ${n0(x.protein)} g</div></div>`).join('')}
        </div>
        <button class="btn" data-act="open">Open this day</button>
        <button class="btn secondary" data-act="close">Close</button>`);
      root.addEventListener('click', (ev) => {
        const a = ev.target.closest('[data-act]')?.dataset.act;
        if (a === 'close') close();
        if (a === 'open') { close(); viewDate = d.date; viewBase = dateStr(); location.hash = '#/food'; }
      });
    }
  };
}

// Coming to Food from another tab always starts on today.
function showToday() { viewDate = null; }

return { render, showToday };
})();

/* ===== js/screens/progress.js ===== */
__m['js/screens/progress.js'] = (function () {
const { isTimed } = __m['js/progression.js'];
// Progress tab: Lifts, Body, Food.
const { getAll, put, getSetting, dateStr, weekStart, parseDate } = __m['js/db.js'];
const { liftData, dailyWeights, waistEntries, foodTotals, targetFor, FULL_DAY_KCAL } = __m['js/stats.js'];
const { chartSvg, COLORS, autoFmt } = __m['js/charts.js'];
const { weightChart, waistChart, bodyFatChart } = __m['js/screens/weight.js'];
const { bodyProfile } = __m['js/body.js'];
const { nextTarget } = __m['js/progression.js'];
const { loadHistory, weekTargets, getRule } = __m['js/targets.js'];
const { esc, fmtW, fmtDate, addDays, dayNum, openSheet, mean } = __m['js/ui.js'];
const { isEdge, slotCounts } = __m['js/gym.js'];
const { DAY_NAMES } = __m['js/seed.js'];
const { photoUrl } = __m['js/photos.js'];

let seg = 'lifts';
let exId = null;
let filter = '';
let range = 90;
let photoA = null;
let photoB = null;
let pickData = null; // exercise list for the search box

// Exercise picker options, filtered by the search box and grouped by day.
// If the chosen exercise is filtered out, a first "matches" line keeps the charts where they are.
function pickOptions(all, dayOf) {
  const list = all.filter((e) => e.name.toLowerCase().includes(filter.toLowerCase()));
  const groups = {};
  for (const e of list) (groups[dayOf.get(e.id) || 'other'] ||= []).push(e);
  const hidden = !list.some((e) => e.id === exId);
  const head = hidden ? `<option value="" selected disabled>${list.length} ${list.length === 1 ? 'match' : 'matches'}, pick one</option>` : '';
  const order = [...Object.keys(DAY_NAMES), 'other'].filter((d) => groups[d]);
  return head + order.map((d) => [d, groups[d]]).map(([d, items]) =>
    `<optgroup label="${DAY_NAMES[d] || 'Other'}">${items.map((e) => `<option value="${e.id}" ${e.id === exId ? 'selected' : ''}>${esc(e.name)}</option>`).join('')}</optgroup>`).join('');
}

const weekTicks = (weeks) => {
  const step = Math.max(1, Math.ceil(weeks.length / 5));
  return weeks.filter((_, i) => i % step === 0).map((w) => ({ x: dayNum(w), label: fmtDate(w) }));
};

async function render(el) {
  const head = `
    <div class="header"><h1>Progress</h1><a class="helpbtn" href="#/help/progress" aria-label="Help">?</a></div>
    <div class="segs" style="margin-bottom:12px">
      ${['lifts', 'body', 'food'].map((s) => `<button class="seg ${seg === s ? 'on' : ''}" data-act="seg" data-s="${s}">${s[0].toUpperCase() + s.slice(1)}</button>`).join('')}
    </div>`;
  let body = '';
  if (seg === 'lifts') body = await liftsHtml();
  else if (seg === 'body') body = await bodyHtml();
  else body = await foodHtml();
  el.innerHTML = head + body;

  // Typing in the search box only rebuilds the exercise list. Re-rendering the whole screen
  // would replace the box and the iPhone keyboard would close after every letter.
  el.oninput = (e) => {
    if (e.target.id === 'ex-filter') {
      filter = e.target.value;
      const pick = el.querySelector('#ex-pick');
      if (pick && pickData) pick.innerHTML = pickOptions(pickData.all, pickData.dayOf);
    }
  };
  el.onchange = (e) => {
    if (e.target.id === 'ex-pick') { exId = e.target.value; render(el); }
    if (e.target.id === 'pa') { photoA = Number(e.target.value); render(el); }
    if (e.target.id === 'pb') { photoB = Number(e.target.value); render(el); }
  };
  el.onclick = (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    if (b.dataset.act === 'seg') { seg = b.dataset.s; render(el); }
    if (b.dataset.act === 'range') { range = Number(b.dataset.d); render(el); }
  };
}

/* ---------------- Lifts ---------------- */
async function liftsHtml() {
  const { exercises, slots, weekly, goals, sessionsByEx, sessions } = await liftData();
  const withData = [...weekly.keys()];
  const all = [...exercises.values()].sort((a, b) => a.name.localeCompare(b.name));
  if (!exId || !exercises.has(exId)) exId = withData[0] || (all[0] && all[0].id);
  const ex = exercises.get(exId);

  // Group by the day each exercise first appears on.
  const dayOf = new Map();
  for (const s of slots.sort((a, b) => isEdge(a.day) - isEdge(b.day) || a.order - b.order)) if (!dayOf.has(s.exerciseId)) dayOf.set(s.exerciseId, s.day);
  pickData = { all, dayOf };
  const opts = pickOptions(all, dayOf);

  let charts = '<div class="card"><div class="muted">Pick an exercise with logged sets.</div></div>';
  if (ex) {
    const rows = weekly.get(ex.id) || [];
    const g = goals.get(ex.id) || new Map();
    const weeks = rows.map((r) => r.week);
    const bars = rows.map((r) => {
      const goal = g.get(r.week);
      return { x: dayNum(r.week), y: r.reps, color: goal ? (r.reps >= goal ? COLORS.ok : COLORS.blue) : COLORS.blue };
    });
    const goalPts = [...g.entries()].sort().map(([w, v]) => ({ x: dayNum(w), y: v }));
    const ticks = weekTicks(weeks);
    const assisted = ex.kind === 'assisted';
    const wPts = rows.filter((r) => r.weight > 0 || assisted).map((r) => ({ x: dayNum(r.week), y: r.weight }));
    const ePts = rows.filter((r) => r.e1rm).map((r) => ({ x: dayNum(r.week), y: Math.round(r.e1rm) }));

    const sess = [...(sessionsByEx.get(ex.id) || new Map()).entries()]
      .map(([sid, sets]) => ({ session: sessions.get(sid), sets: sets.sort((a, b) => a.setNumber - b.setNumber) }))
      .sort((a, b) => (b.session.date || '').localeCompare(a.session.date || ''));

    charts = `
      <div class="card"><h3>Weekly ${isTimed(ex) ? 'seconds' : 'reps'} and goal</h3>
        ${chartSvg({ height: 170, xTicks: ticks, series: [
          { type: 'bars', color: COLORS.blue, points: bars },
          ...(goalPts.length ? [{ type: 'steps', color: COLORS.ok, name: 'Goal', points: goalPts }] : []),
        ], fmt: (v) => v.toFixed(0), empty: 'Log a session to see weekly reps.' })}
        <div class="small muted"><i style="display:inline-block;width:10px;height:10px;border-radius:3px;background:var(--ok);vertical-align:-1px;margin-right:6px"></i>Bars in this color met the goal.</div>
      </div>
      <div class="card"><h3>${assisted ? 'Assist per week (lower is better)' : 'Working weight per week'}</h3>
        ${chartSvg({ height: 150, xTicks: ticks, invert: assisted, series: [{ type: 'line', color: COLORS.light, points: wPts }], fmt: autoFmt, empty: 'No weighted sets yet.' })}
      </div>
      ${ePts.length ? `<div class="card"><h3>Best estimated one rep max per week</h3>
        ${chartSvg({ height: 150, xTicks: ticks, series: [{ type: 'line', color: COLORS.ok, points: ePts }], fmt: autoFmt })}</div>` : ''}
      <div class="card"><h3>Every session</h3>
        ${sess.map((s) => `<div class="row"><div>${fmtDate(s.session.date)}</div><div class="scheme" style="text-align:right">${s.sets.map((x) => { const n = x.repsL != null && x.repsR != null ? `${x.repsL}/${x.repsR}${isTimed(ex) ? 's' : ''}` : isTimed(ex) ? `${x.reps}s` : x.reps; return x.weight ? `${fmtW(x.weight)} x ${n}` : n; }).join(', ')}</div></div>`).join('') || '<div class="muted small">No sessions yet.</div>'}
      </div>`;
  }

  return `
    <div class="card">
      <input id="ex-filter" placeholder="Search exercises" value="${esc(filter)}" style="width:100%">
      <select id="ex-pick" style="width:100%;margin-top:8px">${opts}</select>
    </div>
    ${charts}
    ${await weeklySummary(exercises, slots)}`;
}

// This week against the goal, plus next week's goal from Friday on.
async function weeklySummary(exercises, slots) {
  const ws = weekStart();
  const targets = await weekTargets(ws);
  const hist = await loadHistory();
  const rule = await getRule();
  const showNext = parseDate(dateStr()).getDay() === 5 || parseDate(dateStr()).getDay() === 6 || parseDate(dateStr()).getDay() === 0;
  const thisReps = new Map();
  const goal = new Map();
  const next = new Map();
  const counts = await slotCounts();
  for (const s of slots) {
    if (!counts(ws, s)) continue;
    const t = targets.get(s.id);
    goal.set(s.exerciseId, (goal.get(s.exerciseId) || 0) + (t && t.totalRepGoal ? t.totalRepGoal : 0));
    const h = (hist.bySlot.get(s.id) || []).filter((x) => x.session.date && weekStart(parseDate(x.session.date)) === ws && !x.session.imported);
    for (const x of h) thisReps.set(s.exerciseId, (thisReps.get(s.exerciseId) || 0) + x.sets.reduce((a, y) => a + y.reps, 0));
    // Same rule as the real targets: the newest session of the exercise this week, on any day.
    let nt = t ? t.totalRepGoal : null;
    const all = (hist.byExercise.get(s.exerciseId) || []).filter((x) => !x.session.imported && x.session.date);
    const newest = all[all.length - 1];
    if (newest) {
      nt = nextTarget({ slot: s, ex: exercises.get(s.exerciseId), lastSets: newest.sets, prevSets: all.length > 1 ? all[all.length - 2].sets : [], rule }).totalRepGoal;
    }
    next.set(s.exerciseId, (next.get(s.exerciseId) || 0) + (nt || 0));
  }
  const rows = [...exercises.values()].filter((e) => goal.has(e.id)).sort((a, b) => a.name.localeCompare(b.name)).map((e) => {
    const done = thisReps.get(e.id) || 0;
    const g = goal.get(e.id);
    const cls = g ? (done >= g ? 'ok' : '') : '';
    return `<div class="row"><div class="name">${esc(e.name)}</div>
      <div class="scheme ${cls}">${done}${g ? ` / ${g}` : ''}${isTimed(e) ? ' sec' : ''}${showNext && next.get(e.id) ? `<span class="muted small"> next ${next.get(e.id)}</span>` : ''}</div></div>`;
  }).join('');
  return `<div class="card"><h3>This week${showNext ? ' and next week preview' : ''}</h3>${rows || '<div class="muted small">Nothing yet.</div>'}</div>`;
}

/* ---------------- Body ---------------- */
async function bodyHtml() {
  const daily = await dailyWeights();
  const waist = await waistEntries();
  const prof = await bodyProfile();
  const checkIns = (await getAll('checkIns')).sort((a, b) => b.date.localeCompare(a.date));
  const planOn = !!(await getSetting('goalPlan', null));
  const photos = (await getAll('photos')).sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
  if (photos.length) {
    if (!photos.some((p) => p.id === photoA)) photoA = photos[0].id;
    if (!photos.some((p) => p.id === photoB)) photoB = photos[photos.length - 1].id;
  }
  const popts = (sel) => photos.map((p) => `<option value="${p.id}" ${p.id === sel ? 'selected' : ''}>${fmtDate(p.date)}</option>`).join('');
  const pa = photos.find((p) => p.id === photoA);
  const pb = photos.find((p) => p.id === photoB);

  return `
    <div class="card"><h3>Weight</h3>
      <div class="segs" style="margin-bottom:8px">
        ${[[30, '1 month'], [90, '3 months'], [0, 'All']].map(([d, l]) => `<button class="seg ${range === d ? 'on' : ''}" data-act="range" data-d="${d}">${l}</button>`).join('')}
      </div>
      ${weightChart(daily, range)}
    </div>
    <div class="card"><h3>Waist</h3>${waistChart(waist)}</div>
    <div class="card"><h3>Body fat</h3>${prof.heightIn ? bodyFatChart(waist, prof) : '<div class="muted small">Add your height on the Weight tab, then log your waist and neck, to see body fat here.</div>'}</div>
    <div class="card"><h3>Photos</h3>
      ${photos.length >= 1 ? `
        <div class="grid2">
          <select id="pa">${popts(photoA)}</select>
          <select id="pb">${popts(photoB)}</select>
          <img class="photo" src="${pa ? photoUrl(pa) : ''}" alt="Earlier photo">
          <img class="photo" src="${pb ? photoUrl(pb) : ''}" alt="Later photo">
        </div>` : '<div class="muted small">Monthly progress photos show up here. Same spot, same lighting.</div>'}
    </div>
    <div class="card"><h3>Check ins</h3>
      ${checkIns.map((c) => `<div class="row"><div><div class="name">${fmtDate(c.date)}${c.applied ? ', applied' : ''}</div><div class="meta">${esc(c.summary)}</div></div></div>`).join('') || `<div class="muted small">${planOn ? 'Check ins are off while your goal plan runs. The Goal tab does that job every week.' : 'A check in appears every 14 days once you have weigh ins.'}</div>`}
    </div>`;
}

/* ---------------- Food ---------------- */
async function foodHtml() {
  const totals = await foodTotals();
  const targetRows = await getAll('nutritionTargets');
  const days = [];
  for (let i = 29; i >= 0; i--) days.push(addDays(dateStr(), -i));
  const logged = days.filter((d) => totals.has(d));
  const kcalBars = [];
  const proBars = [];
  const kcalGoal = [];
  const proGoal = [];
  for (const d of days) {
    const t = await targetFor(d, targetRows);
    kcalGoal.push({ x: dayNum(d), y: t.kcal });
    proGoal.push({ x: dayNum(d), y: t.protein });
    const tot = totals.get(d);
    if (tot) {
      kcalBars.push({ x: dayNum(d), y: Math.round(tot.kcal), color: tot.kcal > t.kcal * 1.05 ? COLORS.warn : COLORS.blue });
      proBars.push({ x: dayNum(d), y: Math.round(tot.protein), color: tot.protein >= t.protein ? COLORS.ok : COLORS.blue });
    }
  }
  const ticks = days.filter((_, i) => i % 7 === 0).map((d) => ({ x: dayNum(d), label: fmtDate(d) }));
  // Today is still going, so counting it would drag the average down.
  // Days with only a snack logged would drag it down too.
  const last7 = days.slice(-8, -1).filter((d) => totals.has(d) && totals.get(d).kcal >= FULL_DAY_KCAL);
  const perDays = last7.length ? `average of ${last7.length} full day${last7.length === 1 ? '' : 's'}` : 'no full days logged';
  const avgK = mean(last7.map((d) => totals.get(d).kcal));
  const avgP = mean(last7.map((d) => totals.get(d).protein));
  const ws = weekStart();
  let hit = 0;
  for (const d of days.filter((x) => x >= ws && totals.has(x))) {
    const t = await targetFor(d, targetRows);
    if (totals.get(d).protein >= t.protein) hit++;
  }
  return `
    <div class="card stats">
      <div><b>${last7.length ? Math.round(avgK) : 'None'}</b><span>kcal, ${perDays}</span></div>
      <div><b>${last7.length ? Math.round(avgP) : 'None'}</b><span>g protein, ${perDays}</span></div>
      <div><b>${hit}</b><span>days protein hit this week</span></div>
    </div>
    <div class="small muted" style="margin:0 4px 12px">Averages cover the last 7 days before today. Days under ${FULL_DAY_KCAL} kcal are left out, since they look half logged.</div>
    <div class="card"><h3>Calories per day</h3>
      ${chartSvg({ height: 170, xTicks: ticks, series: [{ type: 'bars', color: COLORS.blue, points: kcalBars }, { type: 'steps', color: COLORS.ok, name: 'Target', points: kcalGoal }], fmt: (v) => v.toFixed(0), empty: 'Log food to see calories.' })}
    </div>
    <div class="card"><h3>Protein per day</h3>
      ${chartSvg({ height: 170, xTicks: ticks, series: [{ type: 'bars', color: COLORS.blue, points: proBars }, { type: 'steps', color: COLORS.ok, name: 'Target', points: proGoal }], fmt: (v) => v.toFixed(0), empty: 'Log food to see protein.' })}
      <div class="small muted"><i style="display:inline-block;width:10px;height:10px;border-radius:3px;background:var(--ok);vertical-align:-1px;margin-right:6px"></i>Bars in this color hit the protein target.</div>
    </div>`;
}

return { render };
})();

/* ===== js/screens/settings.js ===== */
__m['js/screens/settings.js'] = (function () {
const { isTimed } = __m['js/progression.js'];
const { getAll, getAllByIndex, put, count, getSetting, setSetting, dateStr, STORE_NAMES } = __m['js/db.js'];
const { currentGym, hasEdge, planDay, gymButtons } = __m['js/gym.js'];
const { getDays, DAY_NAMES } = __m['js/seed.js'];
const { rebaseline } = __m['js/autotargets.js'];
const { GOALS, ACTIVITY, suggestTargets } = __m['js/goals.js'];
const { dailyWeights } = __m['js/stats.js'];
const { friendSetupSheet } = __m['js/screens/setup.js'];
const { steadyWeight, latestWeight } = __m['js/autotargets.js'];
const { esc, fmtW, openSheet, FONTS, applyFont, THEMES, AUTO_THEME, RANDOM_MODES, themeShown, applyTheme, applyTextSize, TEXT_MIN, TEXT_MAX } = __m['js/ui.js'];
const { openMiniPicker, miniSlots } = __m['js/skip.js'];
const { openAddExercise, openEditSlot } = __m['js/plan.js'];
const { targetFor } = __m['js/stats.js'];
const { exportAll, countsOf, importAll, resetAll, resetProgress, csvOf, shareOrDownload, exportJsonFile } = __m['js/backup.js'];
const NT = __m['js/notify.js'];
const { bodyProfile, fmtHeight, openBodySheet } = __m['js/body.js'];
const EX = __m['js/extras.js'];
const EL = __m['js/errlog.js'];

// Notifications card. Shared with the quick setup.
function notifyCardBody(perm, on) {
  if (perm === 'unsupported') {
    return `<div class="small muted" style="line-height:1.45">Open Tracker from its Home Screen icon to turn on notifications. They do not work in a Safari tab. iPhone needs iOS 16.4 or newer.</div>`;
  }
  if (perm === 'denied') {
    return `<div class="small muted" style="line-height:1.45">Notifications are blocked. Turn them on in iPhone Settings, Notifications, Tracker. Then come back here.</div>`;
  }
  if (perm === 'granted' && on) {
    return `<div class="small muted" style="line-height:1.45">On. The app icon shows a red number for what is still due today: your weigh in, and on Sunday your waist and neck.</div>
      <button class="btn secondary" data-act="notifytest">Send a test notification</button>
      <button class="btn secondary" data-act="notifyoff">Turn off</button>`;
  }
  return `<div class="small muted" style="line-height:1.45">Get a red number on the app icon for what is still due today, and notifications from the app.</div>
    <button class="btn" data-act="notifyon">Turn on notifications</button>`;
}

function badges(s) {
  const out = [];
  if (s.amrap) out.push('<span class="badge">AMRAP</span>');
  if (s.partialsOnLastSet) out.push('<span class="badge">Half reps on last set</span>');
  if (s.defaultScheme) out.push('<span class="badge warn">Set your scheme</span>');
  return out.join('');
}

function weightLine(s, ex) {
  if (ex.kind === 'bodyweight') return 'Bodyweight';
  const unit = ex.kind === 'assisted' ? 'assist' : 'lb';
  return s.startWeight == null ? 'Weight set on first session' : `Start ${s.startWeight} ${unit}`;
}

const num = (v) => { const x = parseFloat(String(v).replace(",", ".")); return x >= 0 ? x : null; };
const n0 = (v) => Math.round(v || 0);

let planGym = null; // which gym's plan is on screen. Starts on the one you lift at now.
async function render(el) {
  const exercises = new Map((await getAll('exercises')).map((e) => [e.id, e]));
  const rule = await getSetting('moveUpRule', 'first');
  const rest = await getSetting('restTimerSeconds', 90);
  const waterOn = await getSetting('waterOn', false);
  const lastExport = await getSetting('lastExport', null);
  const fontId = await getSetting('font', 'system');
  const themeId = await getSetting('theme', 'navy');
  const textSize = await getSetting('textSize', 100);
  const notifyPerm = NT.permission();
  const notifyOn = await getSetting('notifyOn', false);
  const prof = await bodyProfile();
  const target = await targetFor(dateStr());
  const dayList = await getDays();
  const autoProtein = await getSetting('autoProtein', true);
  const autoKcal = await getSetting('autoKcal', false);
  const goal = await getSetting('goal', 'bulk');
  const lw = await latestWeight();
  const ppl = await getSetting('proteinPerLb', null);
  const startScreen = await getSetting('startScreen', 'goal');
  const hasPlan = !!(await getSetting('goalPlan', null));

  const edgeOn = await hasEdge();
  const shownGym = edgeOn ? planGym || await currentGym() : 'home';
  let planHtml = '';
  const slotsAll = [];
  for (const info of dayList) {
    const day = planDay(info.key, shownGym);
    const slots = (await getAllByIndex('planSlots', 'day', day)).sort((a, b) => a.order - b.order);
    slotsAll.push(...slots);
    const rows = slots.map((s) => {
      const ex = exercises.get(s.exerciseId);
      if (!ex) return '';
      const ladder = ex.weightLadder && ex.weightLadder.length ? `, stack ${ex.weightLadder.join(' / ')}` : '';
      return `
        <button class="row tap" data-act="edit" data-slot="${s.id}">
          <div style="text-align:left">
            <div class="name">${esc(s.label)}</div>
            <div class="meta">${esc(weightLine(s, ex))}, step ${fmtW(ex.increment)} ${isTimed(ex) ? 'sec' : 'lb'}${esc(ladder)}</div>
            <div>${badges(s)}</div>
          </div>
          <div class="scheme">${s.sets} x ${s.repMin} to ${s.repMax}${isTimed(ex) ? ' sec' : ''}</div>
        </button>`;
    }).join('');
    planHtml += `
      <div class="card">
        <h3>${DAY_NAMES[day]}</h3>
        <h2>${esc(info.title)}</h2>
        <div class="muted small" style="margin-bottom:6px">${esc(info.subtitle || '')}</div>
        ${rows}
        <button class="btn secondary" data-act="add" data-day="${day}">Add exercise</button>
        <button class="link" data-act="renameday" data-day="${info.key}">Rename this day</button>
      </div>`;
  }

  let persisted = 'Unknown';
  if (navigator.storage && navigator.storage.persisted) {
    persisted = (await navigator.storage.persisted()) ? 'Protected' : 'Not protected yet';
  }
  const counts = [];
  for (const name of ['exercises', 'planSlots', 'sessions', 'sets', 'weeklyTargets', 'weights', 'foodEntries']) {
    counts.push(`<div class="row"><div>${name}</div><div class="scheme">${await count(name)}</div></div>`);
  }

  const miniNames = (await miniSlots(dayList[0] ? dayList[0].key : 'mon')).map((m) => m.name);
  const problems = EL.readLog();
  const extrasOn = [];
  for (const x of EX.EXTRAS) extrasOn.push([x, await EX.extraOn(x.key)]);
  const seg = (name, val, label, cur) => `<button class="seg ${val === cur ? 'on' : ''}" data-act="${name}" data-val="${val}">${label}</button>`;

  el.innerHTML = `
    <a class="back" href="#/today">Back</a>
    <div class="header"><h1>Settings</h1><a class="helpbtn" href="#/help/settings" aria-label="Help">?</a></div>

    <a class="card linkcard" href="#/changes" style="display:flex;align-items:center;justify-content:space-between">
      <div><h3 style="margin:0">What's new</h3><div class="small muted" style="margin-top:4px">Every update and fix, newest first</div></div>
      <span class="muted" style="font-size:calc(22px * var(--fs, 1))">&rsaquo;</span>
    </a>

    <div class="card">
      <h3>Updates</h3>
      <div class="small muted" id="updstatus" style="line-height:1.45">${esc(await installedVersion())}${await updateWaiting() ? ` ${UPDATE_READY}` : ''}</div>
      <button class="btn secondary" data-act="checkupdate">Check for updates</button>
    </div>

    <div class="card">
      <h3>Extras</h3>
      <div class="small muted" style="line-height:1.45">Turn on the extras you want. They stay off until you do.</div>
      ${extrasOn.map(([x, on]) => `
        <label class="check-line extra"><input type="checkbox" data-extra="${x.key}" ${on ? 'checked' : ''}>
          <span><b>${esc(x.title)}</b><span class="small muted" style="display:block;margin-top:2px;line-height:1.4">${esc(x.text)}</span></span></label>
        ${x.key === 'extraReport' && on ? '<a class="link" href="#/report" style="display:block;line-height:44px;text-decoration:none">Open the report card</a>' : ''}`).join('')}
    </div>

    <div class="grid2" style="margin-bottom:12px">
      <a class="card linkcard" href="#/help/start" style="margin:0"><h3 style="margin:0">Help</h3><div class="small muted" style="margin-top:4px">How the app works</div></a>
      <a class="card linkcard" href="#/privacy" style="margin:0"><h3 style="margin:0">Your data</h3><div class="small muted" style="margin-top:4px">Privacy and safety</div></a>
    </div>

    <div class="card" id="problems">
      <h3>Problem log</h3>
      ${problems.length ? `
        <div class="small muted" style="line-height:1.45">${problems.length} ${problems.length === 1 ? 'problem' : 'problems'} saved. Copy them and paste them to Claude so the cause can be found.</div>
        ${problems.slice(-3).reverse().map((r) => `<div class="row"><div><div class="name small">${esc(r.where)}</div><div class="meta">${esc(new Date(r.at).toLocaleString())}, ${esc(r.msg)}</div></div></div>`).join('')}
        <div class="grid2"><button class="btn" data-act="copylog">Copy log</button><button class="btn secondary" data-act="clearlog">Clear</button></div>`
      : '<div class="small muted" style="line-height:1.45">No problems saved. If a part of the app ever fails, it shows up here so you can copy it and send it over.</div>'}
    </div>

    <div class="card">
      <h3>When to move up</h3>
      <div class="segs">
        ${seg('rule', 'first', 'First set hits the top', rule)}
        ${seg('rule', 'all', 'Every set hits the top', rule)}
      </div>
      <div class="small muted" style="margin-top:8px">
        Targets are suggestions. You can always log something different. First set: if set 1 reaches the top of the rep range, the app offers a heavier weight for your next sets and builds next week's target from it. Every set: only moves up once all sets reach the top.
      </div>
    </div>

    <div class="card">
      <h3>Rest timer</h3>
      <div class="segs">
        ${[[0, 'Off'], [60, '60s'], [90, '90s'], [120, '2 min'], [180, '3 min']].map(([v, l]) => seg('rest', v, l, rest)).join('')}
      </div>
    </div>

    <div class="card">
      <h3>Theme</h3>
      <div class="small muted" style="line-height:1.45">Pick the colors for the whole app. Each button shows its own colors. Auto follows your phone's light or dark mode.</div>
      <div class="themes">
        ${(() => {
          const d = THEMES.find((x) => x.id === AUTO_THEME.dark);
          const l = THEMES.find((x) => x.id === AUTO_THEME.light);
          const on = themeId === 'auto';
          return `<button class="themebtn ${on ? 'on' : ''}" data-act="theme" data-val="auto"
            style="background:linear-gradient(135deg, ${d.surface} 50%, ${l.surface} 50%);color:${d.text};border-color:${on ? d.accent : d.border}">
            <span class="sw"><i style="background:${d.accent}"></i><i style="background:${l.accent}"></i></span>
            <span style="background:${d.surface};padding:0 6px;border-radius:6px">${AUTO_THEME.label}</span></button>`;
        })()}
        ${THEMES.map((t) => `<button class="themebtn ${t.id === themeId ? 'on' : ''}" data-act="theme" data-val="${t.id}"
          style="background:${t.surface};color:${t.text};border-color:${t.id === themeId ? t.accent : t.border}">
          <span class="sw"><i style="background:${t.accent}"></i><i style="background:${t.ok}"></i><i style="background:${t.warn}"></i></span>
          ${t.label}</button>`).join('')}
      </div>
      <div class="small muted" style="margin-top:14px;line-height:1.45">Random: a new theme every time you open the app.</div>
      <div class="segs" style="margin-top:8px">
        ${RANDOM_MODES.map((m) => `<button class="seg ${m.id === themeId ? 'on' : ''}" data-act="theme" data-val="${m.id}">${m.label}</button>`).join('')}
      </div>
      ${themeId.startsWith('random') ? `<div class="small muted" style="margin-top:8px">Showing ${esc(themeShown().label)} right now. Tap the button again for another one.</div>` : ''}
    </div>

    <div class="card">
      <h3>Text size</h3>
      <div class="small muted" style="line-height:1.45">Slide to make all text smaller or bigger. Typing boxes stay big enough that the phone does not zoom in.</div>
      <div class="sizerow">
        <span class="muted" style="font-size:13px">A</span>
        <input type="range" id="textsize" data-ts="1" min="${TEXT_MIN}" max="${TEXT_MAX}" step="1" value="${textSize}" aria-label="Text size">
        <span class="muted" style="font-size:22px">A</span>
      </div>
      <div class="sizeval"><b id="textsizeval">${textSize}%</b></div>
      <div class="segs" style="margin-top:8px">
        ${[80, 85, 90, 100].map((v) => seg('textsizeset', v, v === 100 ? 'Normal' : `${v}%`, textSize)).join('')}
      </div>
    </div>

    <div class="card">
      <h3>Font</h3>
      <div class="small muted" style="line-height:1.45">Pick the look of the text. Each name shows its own font.</div>
      <div class="segs" style="margin-top:8px">
        ${FONTS.map((f) => `<button class="seg ${f.id === fontId ? 'on' : ''}" data-act="font" data-val="${f.id}" style="font-family:${f.stack.replace(/"/g, "'")}">${f.label}</button>`).join('')}
      </div>
    </div>

    <div class="card">
      <h3>Notifications</h3>
      ${notifyCardBody(notifyPerm, notifyOn)}
    </div>

    <div class="card">
      <h3>Body fat</h3>
      <div class="small muted" style="line-height:1.45">${prof.heightIn ? `Height ${fmtHeight(prof.heightIn)}, ${prof.sex === 'f' ? 'female' : 'male'} formula. Body fat comes from your waist and neck on the Weight tab.` : 'Add your height to turn your waist and neck into body fat.'}</div>
      <button class="btn secondary" data-act="bodyset">${prof.heightIn ? 'Change height' : 'Add height'}</button>
    </div>

    <div class="card">
      <h3>Goal plan</h3>
      <div class="small muted" style="line-height:1.45">The Goal tab holds your week by week plan for a cut, a lean bulk or holding your weight. Open on:</div>
      <div class="segs" style="margin-top:8px">
        <button class="seg ${startScreen === 'goal' ? 'on' : ''}" data-act="startscreen" data-val="goal">Goal tab</button>
        <button class="seg ${startScreen === 'today' ? 'on' : ''}" data-act="startscreen" data-val="today">Today</button>
      </div>
      <a class="btn secondary" href="#/goal">${hasPlan ? 'Open my goal plan' : 'Create a goal plan'}</a>
    </div>

    ${hasPlan ? '' : `<div class="card">
      <h3>My goal</h3>
      <div class="segs">
        ${Object.entries(GOALS).map(([k, g]) => seg('goal', k, g.label, goal)).join('')}
      </div>
      <div class="small muted" style="margin-top:8px;line-height:1.45">${GOALS[goal].hint}. Your check ins use this goal to decide when to add or cut calories.</div>
      <button class="btn secondary" data-act="recalc">Recalculate my targets for this goal</button>
    </div>`}

    <div class="card">
      <h3>Nutrition targets</h3>
      <div class="row"><div>Calories</div><div class="scheme">${target.kcal} kcal</div></div>
      <div class="row"><div>Protein</div><div class="scheme">${target.protein} g</div></div>
      <div class="row"><div class="muted">Carbs, soft guide</div><div class="muted">${target.carbs} g</div></div>
      <div class="row"><div class="muted">Fat, soft guide</div><div class="muted">${target.fat} g</div></div>
      ${hasPlan ? '<div class="small muted" style="line-height:1.45;margin-top:6px">Your goal plan sets these each week. A change here is kept as your own numbers until you tap Use plan numbers on the Goal tab.</div>' : ''}
      <button class="btn secondary" data-act="targets">Change targets</button>
      <label class="check-line" style="margin-top:8px"><input type="checkbox" data-act="water" ${waterOn ? 'checked' : ''}> Show a water counter on the Food tab</label>
    </div>

    ${hasPlan ? `<div class="card">
      <h3>Targets follow your weight</h3>
      <div class="small muted" style="line-height:1.45">Paused while your goal plan runs, so your calories and protein stay exactly what the Goal tab shows.</div>
    </div>` : `<div class="card">
      <h3>Targets follow your weight</h3>
      <label class="check-line"><input type="checkbox" data-act="autoprotein" ${autoProtein ? 'checked' : ''}> Protein follows my body weight</label>
      <label class="check-line"><input type="checkbox" data-act="autokcal" ${autoKcal ? 'checked' : ''}> Calories follow my body weight</label>
      <div class="small muted" style="margin-top:8px;line-height:1.45">
        ${ppl && lw ? `Your ratio is ${ppl.toFixed(2)} g of protein per lb, so ${lw.lb.toFixed(1)} lb means ${Math.round(ppl * lw.lb)} g. ` : 'Starts with your first weigh in. '}
        Protein updates every morning from that day's weigh in and shows on Today, Food and Progress. Changing your protein target by hand sets a new ratio. Calories are off by default because your check in already changes them from your weight and waist trend, and the two would fight each other. When on, calories use your 7 day average, at most once a week, with a notice and an Undo.
      </div>
    </div>`}

    <div class="card">
      <h3>Mini workout</h3>
      <div class="small muted">Offered when you skip a training day. ${miniNames.length ? esc(miniNames.join(', ')) + '.' : 'None picked yet.'}</div>
      <button class="btn secondary" data-act="minipick">Change mini workout</button>
    </div>

    <p class="sub" style="margin-top:16px">Your plan. Tap an exercise to edit it, reorder it or remove it. Add anything new at the bottom of each day.</p>
    ${edgeOn ? `<div style="margin-bottom:12px">${gymButtons(shownGym)}</div>` : ''}
    ${planHtml}

    <div class="card">
      <h3>Backup</h3>
      <div class="small muted">Everything lives on this phone. Last backup: ${lastExport || 'never'}.</div>
      <button class="btn" data-act="export">Export backup file</button>
      <label class="btn secondary" style="text-align:center;line-height:52px">Import backup file
        <input type="file" id="import" hidden></label>
      <button class="btn secondary" data-act="csv">Export a table as CSV</button>
    </div>

    <div class="card">
      <h3>Data on this phone</h3>
      <div class="row"><div>Storage</div><div class="scheme">${persisted}</div></div>
      ${counts.join('')}
      <button class="btn secondary" data-act="resetprog" style="color:var(--warn)">Reset progress</button>
      <div class="small muted" style="margin-top:6px">Clears the logs you choose. Your plan and presets stay.</div>
      <button class="btn secondary" data-act="reset" style="color:var(--warn)">Reset everything</button>
      <button class="btn secondary" data-act="notme">I'm not Mahi</button>
      <div class="small muted" style="margin-top:6px">Wipes this phone and starts a fresh setup for someone else.</div>
    </div>
  `;

  el.onclick = async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    const again = () => render(el);
    if (act === 'copylog') {
      const text = `Tracker problem log\n${navigator.userAgent}\n\n${EL.logText()}`;
      try { await navigator.clipboard.writeText(text); btn.textContent = 'Copied'; }
      catch { await shareOrDownload(`tracker-problems-${dateStr()}.txt`, text, 'text/plain'); }
      return;
    }
    if (act === 'clearlog') { EL.clearLog(); return again(); }
    if (act === 'checkupdate') return checkForUpdate(btn);
    if (act === 'applyupdate') {
      const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : null;
      if (reg && reg.waiting) { btn.textContent = 'Updating'; reg.waiting.postMessage('SKIP_WAITING'); }
      else location.reload();
      return;
    }
    if (act === 'goal') { await setSetting('goal', btn.dataset.val); return again(); }
    if (act === 'recalc') return recalcSheet(again);
    if (act === 'font') { applyFont(btn.dataset.val); await setSetting('font', btn.dataset.val); return again(); }
    if (act === 'theme') { applyTheme(btn.dataset.val, { fresh: true }); await setSetting('theme', btn.dataset.val); return again(); }
    if (act === 'textsizeset') { await setSetting('textSize', applyTextSize(btn.dataset.val)); return again(); }
    if (act === 'startscreen') { await setSetting('startScreen', btn.dataset.val); return again(); }
    if (act === 'rule') { await setSetting('moveUpRule', btn.dataset.val); return again(); }
    if (act === 'rest') { await setSetting('restTimerSeconds', Number(btn.dataset.val)); return again(); }
    if (act === 'notifyon') { await NT.enable(); return again(); }
    if (act === 'notifyoff') { await NT.disable(); return again(); }
    if (act === 'notifytest') {
      try { await NT.sendTest(); } catch (err) { alert(`Could not send: ${err.message || err}`); }
      return;
    }
    if (act === 'bodyset') return openBodySheet(again);
    if (act === 'edit') {
      const slot = slotsAll.find((s) => s.id === btn.dataset.slot);
      const sibs = slotsAll.filter((x) => x.exerciseId === slot.exerciseId && x.id !== slot.id);
      return openEditSlot(slot, exercises.get(slot.exerciseId), again, sibs);
    }
    if (act === 'add') return openAddExercise(btn.dataset.day, again);
    if (act === 'gym') { planGym = btn.dataset.val; return again(); }
    if (act === 'renameday') return renameDay(dayList, btn.dataset.day, again);
    if (act === 'targets') return editTargets(target, again);
    if (act === 'export') { await exportJsonFile(); return again(); }
    if (act === 'csv') return csvSheet();
    if (act === 'reset') return resetSheet();
    if (act === 'resetprog') return resetProgressSheet();
    if (act === 'notme') return friendSetupSheet();
    if (act === 'minipick') return openMiniPicker(again);
  };
  // Dragging the slider resizes the text live. The page is not redrawn mid drag, so the slider stays under the finger.
  el.oninput = (e) => {
    if (!e.target.dataset.ts) return;
    const p = applyTextSize(e.target.value);
    const lab = el.querySelector('#textsizeval');
    if (lab) lab.textContent = `${p}%`;
    el.querySelectorAll('[data-act="textsizeset"]').forEach((b) => b.classList.toggle('on', Number(b.dataset.val) === p));
  };
  el.onchange = async (e) => {
    if (e.target.dataset.ts) { await setSetting('textSize', applyTextSize(e.target.value)); return; }
    if (e.target.dataset.extra) { await setSetting(e.target.dataset.extra, e.target.checked); return render(el); }
    if (e.target.dataset.act === 'water') { await setSetting('waterOn', e.target.checked); return; }
    if (e.target.dataset.act === 'autoprotein') { await setSetting('autoProtein', e.target.checked); await rebaseline(); return render(el); }
    if (e.target.dataset.act === 'autokcal') { await setSetting('autoKcal', e.target.checked); await rebaseline(); return render(el); }
    if (e.target.id === 'import' && e.target.files[0]) importSheet(e.target.files[0]);
  };
}

function editTargets(t, done) {
  const { root, close } = openSheet(`
    <h2>Nutrition targets</h2>
    <div class="muted small">A change is saved as a new dated target, so your history keeps the old one.</div>
    <div class="grid2">
      <label class="field">Calories<input id="t-kcal" inputmode="numeric" value="${t.kcal}"></label>
      <label class="field">Protein g<input id="t-pro" inputmode="numeric" value="${t.protein}"></label>
      <label class="field">Carbs g, soft<input id="t-carb" inputmode="numeric" value="${t.carbs}"></label>
      <label class="field">Fat g, soft<input id="t-fat" inputmode="numeric" value="${t.fat}"></label>
    </div>
    <div class="small muted" id="t-sum" style="margin:-4px 4px 12px"></div>
    <button class="btn" data-act="save">Save</button>
    <button class="btn secondary" data-act="cancel">Cancel</button>`);
  // Auto fill: changing calories sets fat to 27% of calories (same split as the goal recalculation)
  // and carbs take what is left after protein and fat. Changing protein or fat refits carbs.
  // Typing carbs yourself leaves everything else alone; the line below shows what it adds up to.
  const box = (id) => root.querySelector(id);
  const val = (id) => num(box(id).value);
  const refitCarbs = () => {
    const kcal = val('#t-kcal'), pro = val('#t-pro') || 0, fat = val('#t-fat') || 0;
    if (kcal > 0) box('#t-carb').value = Math.max(0, Math.round((kcal - pro * 4 - fat * 9) / 4));
  };
  const showSum = () => {
    const pro = val('#t-pro') || 0, carb = val('#t-carb') || 0, fat = val('#t-fat') || 0, kcal = val('#t-kcal') || 0;
    const total = Math.round(pro * 4 + carb * 4 + fat * 9);
    const off = total - kcal;
    box('#t-sum').innerHTML = `Protein ${n0(pro * 4)} + carbs ${n0(carb * 4)} + fat ${n0(fat * 9)} = ${n0(total)} kcal`
      + (kcal > 0 && Math.abs(off) > 20 ? ` <span style="color:var(--warn)">(${off > 0 ? n0(off) + ' over' : n0(-off) + ' under'})</span>` : '');
  };
  root.addEventListener('input', (e) => {
    const id = e.target.id;
    if (id === 't-kcal') {
      const kcal = val('#t-kcal');
      if (kcal > 0) box('#t-fat').value = Math.round((kcal * 0.27) / 9);
      refitCarbs();
    } else if (id === 't-pro' || id === 't-fat') {
      refitCarbs();
    }
    showSum();
  });
  showSum();
  root.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'cancel') return close();
    if (act !== 'save') return;
    const g = (id) => num(root.querySelector(id).value);
    if (!(g('#t-kcal') > 0) || !(g('#t-pro') > 0)) return;
    await put('nutritionTargets', { effectiveDate: dateStr(), kcal: g('#t-kcal'), protein: g('#t-pro'), carbs: g('#t-carb') || 0, fat: g('#t-fat') || 0, reason: 'Manual change' });
    const plan = await getSetting('goalPlan', null);
    if (plan) await setSetting('goalPlan', { ...plan, custom: { kcal: Math.round(g('#t-kcal')), protein: Math.round(g('#t-pro')), since: dateStr() } });
    await rebaseline();
    close();
    done();
  });
}

function csvSheet() {
  const { root, close } = openSheet(`
    <h2>Export a table</h2>
    <div class="muted small">Opens the share sheet so you can save it to Files or send it to a spreadsheet.</div>
    ${STORE_NAMES.filter((n) => n !== 'photos').map((n) => `<button class="btn secondary" data-store="${n}">${n}</button>`).join('')}
    <button class="btn secondary" data-act="cancel">Close</button>`);
  root.addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.act === 'cancel') return close();
    if (b.dataset.store) await shareOrDownload(`${b.dataset.store}-${dateStr()}.csv`, await csvOf(b.dataset.store), 'text/csv');
  });
}

async function importSheet(file) {
  let data;
  // No file type filter on the picker: Android greys out .json files it does not recognize, and a backup
  // shared through Drive comes back as .txt. The contents are checked here instead.
  try { data = JSON.parse(await file.text()); } catch { return alert('That file could not be read. Pick a tracker backup file (.json, or .txt if it was shared from Android).'); }
  if (!data || data.app !== 'tracker') return alert('This is not a tracker backup file.');
  const counts = countsOf(data);
  const { root, close } = openSheet(`
    <h2>Replace everything with this backup?</h2>
    <div class="muted small">Backup from ${esc((data.exportedAt || '').slice(0, 10))}. Importing erases what is on this phone now.</div>
    ${Object.entries(counts).filter(([, n]) => n).map(([k, n]) => `<div class="row"><div>${k}</div><div class="scheme">${n}</div></div>`).join('')}
    <button class="btn" data-act="go">Replace and import</button>
    <button class="btn secondary" data-act="cancel">Cancel</button>`);
  root.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'cancel') return close();
    if (act !== 'go') return;
    try { await importAll(data); } catch (err) { return alert(`Import failed. Nothing on this phone was changed.\n\n${err.message || err}`); }
    close();
    location.hash = '#/today';
    location.reload();
  });
}

// The version on this phone is the name of the app's saved copy, like tracker-v44.
async function installedVersion() {
  try {
    const keys = 'caches' in window ? await caches.keys() : [];
    const v = keys.map((k) => (k.match(/^tracker-(v\d+)$/) || [])[1]).filter(Boolean)
      .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))[0]; // a newer one waiting to install is saved too, so take the lower
    return v ? `You have ${v}.` : 'Updates arrive on their own when the app opens.';
  } catch { return 'Updates arrive on their own when the app opens.'; }
}

const UPDATE_READY = 'A new version is ready. <button class="link" data-act="applyupdate">Update now</button>';
async function updateWaiting() {
  try { const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : null; return !!(reg && reg.waiting); } catch { return false; }
}

// Asks GitHub for a newer version right now, instead of waiting for the app to come back to the front.
async function checkForUpdate(btn) {
  const status = document.getElementById('updstatus');
  const say = (html) => { if (status) status.innerHTML = html; };
  if (!('serviceWorker' in navigator)) return say('Updates work in the app added to your Home Screen.');
  btn.disabled = true;
  btn.textContent = 'Checking';
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg) { say('Updates arrive the next time the app opens.'); return; }
    await reg.update();
    const w = reg.installing;
    if (w) {
      // Wait until the new version is saved on the phone, at most 20 seconds.
      await new Promise((res) => {
        const done = () => { if (w.state !== 'installing') res(); };
        w.addEventListener('statechange', done);
        setTimeout(res, 20000);
      });
    }
    if (reg.waiting) {
      say(UPDATE_READY);
    } else {
      say(`${esc(await installedVersion())} That is the newest one.`);
    }
  } catch {
    say('Could not check. Make sure you have internet and try again.');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Check for updates';
  }
}

function resetSheet() {
  const { root, close } = openSheet(`
    <h2>Reset everything?</h2>
    <div class="muted small">This erases every workout, weigh in, meal and photo on this phone. Export a backup first. Type RESET to continue.</div>
    <label class="field"><input id="r-word" autocapitalize="characters" placeholder="RESET"></label>
    <button class="btn" data-act="go" style="background:var(--warn);color:var(--on-warn)">Erase everything</button>
    <button class="btn secondary" data-act="cancel">Cancel</button>`);
  root.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'cancel') return close();
    if (act !== 'go') return;
    if (root.querySelector('#r-word').value.trim() !== 'RESET') return root.querySelector('#r-word').classList.add('shake');
    await resetAll();
    close();
    location.hash = '#/today';
    location.reload();
  });
}

function resetProgressSheet() {
  const { root, close } = openSheet(`
    <h2>Reset progress</h2>
    <div class="muted small">Pick what to clear. Your plan, exercises, presets and settings stay. Your two starting history entries (triceps and machine chest press) stay too. Export a backup first if you might want this data. Clearing workouts also restarts your baseline week.</div>
    <label class="check-line"><input type="checkbox" id="rp-workouts" checked> Workouts and targets</label>
    <label class="check-line"><input type="checkbox" id="rp-weight" checked> Weigh ins and waist</label>
    <label class="check-line"><input type="checkbox" id="rp-food" checked> Food log</label>
    <label class="check-line"><input type="checkbox" id="rp-checkins" checked> Check ins</label>
    <label class="check-line"><input type="checkbox" id="rp-photos" checked> Progress photos</label>
    <label class="field">Type RESET to continue<input id="rp-word" autocapitalize="characters" placeholder="RESET"></label>
    <button class="btn" data-act="go" style="background:var(--warn);color:var(--on-warn)">Clear selected</button>
    <button class="btn secondary" data-act="cancel">Cancel</button>`);
  root.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'cancel') return close();
    if (act !== 'go') return;
    if (root.querySelector('#rp-word').value.trim() !== 'RESET') return root.querySelector('#rp-word').classList.add('shake');
    const on = (id) => root.querySelector(id).checked;
    await resetProgress({
      workouts: on('#rp-workouts'), weight: on('#rp-weight'), food: on('#rp-food'),
      checkins: on('#rp-checkins'), photos: on('#rp-photos'),
    });
    close();
    location.hash = '#/today';
    location.reload();
  });
}

function renameDay(dayList, key, done) {
  const info = dayList.find((d) => d.key === key);
  const { root, close } = openSheet(`
    <h2>Rename ${DAY_NAMES[key]}</h2>
    <label class="field">Title<input id="d-title" value="${esc(info.title)}"></label>
    <label class="field">Subtitle, optional<input id="d-sub" value="${esc(info.subtitle || '')}"></label>
    <button class="btn" data-act="save">Save</button>
    <button class="btn secondary" data-act="cancel">Cancel</button>`);
  root.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'cancel') return close();
    if (act !== 'save') return;
    const next = dayList.map((d) => (d.key === key
      ? { ...d, title: root.querySelector('#d-title').value.trim() || d.title, subtitle: root.querySelector('#d-sub').value.trim() }
      : d));
    await setSetting('days', next);
    close();
    done();
  });
}

async function recalcSheet(done) {
  const daily = await dailyWeights();
  if (!daily.length) return alert('Log a weigh in first, then I can work out your numbers.');
  const weight = (await steadyWeight()) || daily[daily.length - 1].lb;
  const goal = await getSetting('goal', 'bulk');
  const activity = await getSetting('activity', 'moderate');
  const { root, close } = openSheet(`
    <h2>Targets for ${GOALS[goal].label.toLowerCase()}</h2>
    <div class="muted small" style="line-height:1.45">Based on about ${weight.toFixed(1)} lb. This is an estimate, and your check ins fine tune it.</div>
    <label class="field">Activity
      <select id="r-act">${Object.entries(ACTIVITY).map(([k, a]) => `<option value="${k}" ${k === activity ? 'selected' : ''}>${a.label}</option>`).join('')}</select></label>
    <div id="r-out"></div>
    <button class="btn" data-act="apply">Use these targets</button>
    <button class="btn secondary" data-act="cancel">Cancel</button>`);
  let t;
  const show = () => {
    t = suggestTargets(goal, weight, root.querySelector('#r-act').value);
    root.querySelector('#r-out').innerHTML = `
      <div class="row"><div class="muted">Maintenance estimate</div><div class="scheme">${t.maintenance} kcal</div></div>
      <div class="row"><div>Calories</div><div class="scheme">${t.kcal} kcal</div></div>
      <div class="row"><div>Protein</div><div class="scheme">${t.protein} g</div></div>`;
  };
  show();
  root.querySelector('#r-act').addEventListener('change', show);
  root.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'cancel') return close();
    if (act !== 'apply') return;
    await setSetting('activity', root.querySelector('#r-act').value);
    await put('nutritionTargets', { effectiveDate: dateStr(), kcal: t.kcal, protein: t.protein, fat: t.fat, carbs: t.carbs, reason: `Goal: ${GOALS[goal].label}` });
    await rebaseline();
    close();
    done();
  });
}

return { render };
})();

/* ===== js/changelog.js ===== */
__m['js/changelog.js'] = (function () {
// What's new: reads changelog.json (newest first) and remembers the last version you read.
// The file is fetched fresh each time the app opens, so a new entry shows as soon as it is pushed.
const { getSetting, setSetting } = __m['js/db.js'];
const { esc, fmtDate } = __m['js/ui.js'];

let cache = null;
let loadedAt = 0;

async function load(force = false) {
  if (cache && !force && Date.now() - loadedAt < 5 * 60 * 1000) return cache;
  try {
    // Weak gym signal can hang for a minute, so give up after 4 seconds.
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), 4000);
    try {
      const res = await fetch('changelog.json', { cache: 'no-store', signal: stop.signal });
      if (res.ok) { cache = (await res.json()).entries || []; loadedAt = Date.now(); }
    } finally { clearTimeout(timer); }
  } catch (e) { /* offline: keep what we had */ }
  return cache || [];
}

const vnum = (v) => parseInt(String(v || '').replace(/\D/g, ''), 10) || 0;

async function unread() {
  const entries = await load();
  const raw = await getSetting('changelogSeen', null);
  // Never opened the list: only the newest update counts as unread, not the whole history.
  const seen = raw === null ? vnum(entries[1] && entries[1].version) : vnum(raw);
  return entries.filter((e) => vnum(e.version) > seen);
}

async function markSeen() {
  const entries = await load();
  if (entries.length) await setSetting('changelogSeen', entries[0].version);
}

const TAG = { new: 'New', fix: 'Fix', change: 'Changed' };

function counts(items) {
  const c = { new: 0, fix: 0, change: 0 };
  for (const i of items) c[i.type] = (c[i.type] || 0) + 1;
  const parts = [];
  if (c.new) parts.push(`${c.new} new`);
  if (c.fix) parts.push(`${c.fix} ${c.fix === 1 ? 'fix' : 'fixes'}`);
  if (c.change) parts.push(`${c.change} ${c.change === 1 ? 'change' : 'changes'}`);
  return parts.join(', ');
}

// Card shown on Goal and Today after an update you have not read yet.
async function bannerHtml() {
  const list = await unread();
  if (!list.length) return '';
  const items = list.flatMap((e) => e.items || []);
  const title = list.length === 1 ? esc(list[0].title) : `${list.length} updates`;
  return `
    <div class="card whatsnew" id="whatsnew">
      <a class="linkcard" href="#/changes">
        <h3>Updated to ${esc(list[0].version)}</h3>
        <div class="name">${title}</div>
        <div class="small muted" style="margin-top:4px">${counts(items)}. Tap to read what changed.</div>
      </a>
      <button class="icon-btn wn-close" data-wn="close" aria-label="Close">&times;</button>
    </div>`;
}

let filter = 'all';

async function render(el) {
  const entries = await load(true);
  const raw = await getSetting('changelogSeen', null);
  const seen = raw === null ? vnum(entries[1] && entries[1].version) : vnum(raw);
  const show = (i) => filter === 'all' || i.type === filter;
  const cards = entries.map((e) => {
    const items = (e.items || []).filter(show);
    if (!items.length) return '';
    const fresh = vnum(e.version) > seen;
    return `
      <div class="card cl-entry">
        <div class="cl-top"><span class="cl-ver">${esc(e.version)}</span><span class="small muted">${fmtDate(e.date)}</span>${fresh ? '<span class="cl-tag new">Unread</span>' : ''}</div>
        <h2 style="margin:6px 0 4px">${esc(e.title)}</h2>
        ${items.map((i) => `
          <div class="cl-item"><span class="cl-tag ${esc(i.type)}">${TAG[i.type] || esc(i.type)}</span><span>${esc(i.text)}</span></div>`).join('')}
      </div>`;
  }).join('');
  const seg = (k, label) => `<button class="seg ${filter === k ? 'on' : ''}" data-f="${k}">${label}</button>`;
  el.innerHTML = `
    <a class="back" href="#/settings">Settings</a>
    <div class="header"><h1>What's new</h1></div>
    <p class="sub">Every update to the app, newest first. New updates show here as soon as they are pushed.</p>
    <div class="segs" style="margin-bottom:12px">${seg('all', 'All')}${seg('new', 'New')}${seg('fix', 'Fixes')}${seg('change', 'Changes')}</div>
    ${cards || (entries.length ? '<div class="card muted small">Nothing in this filter.</div>' : '<div class="card muted small">Could not load the list. Connect to the internet once and open this again.</div>')}`;
  el.onclick = (e) => {
    const b = e.target.closest('[data-f]');
    if (b) { filter = b.dataset.f; render(el); }
  };
  await markSeen();
}

return { render, bannerHtml, markSeen, load };
})();

/* ===== js/app.js ===== */
__m['js/app.js'] = (function () {
// Router, tab bar and boot.
const { openDB, getSetting, setSetting, dateStr } = __m['js/db.js'];
const { esc, applyFont, applyTheme, applyTextSize } = __m['js/ui.js'];
const { seedIfEmpty, migratePlan, migrateTimed, mergeSameMachine, fixSetNumbers, fixSteps, splitCrunch, sidesDefault } = __m['js/seed.js'];
const { ensureWeekTargets, dropDoubleTargets, refreshAfterPlanEdit } = __m['js/targets.js'];
const today = __m['js/screens/today.js'];
const workout = __m['js/screens/workout.js'];
const food = __m['js/screens/food.js'];
const weight = __m['js/screens/weight.js'];
const progress = __m['js/screens/progress.js'];
const settings = __m['js/screens/settings.js'];
const setup = __m['js/screens/setup.js'];
const goal = __m['js/screens/goal.js'];
const GP = __m['js/goalplan.js'];
const changes = __m['js/changelog.js'];
const EX = __m['js/extras.js'];
const { logError } = __m['js/errlog.js'];
const report = { render: EX.renderReport };
const help = { render: EX.renderHelp };
const privacy = { render: EX.renderPrivacy };

const ROUTES = { goal, today, workout, food, weight, progress, settings, setup, changes, report, help, privacy };
const app = document.getElementById('app');

// The update card goes right under the screen title.
async function addWhatsNew(name) {
  const drawn = draws;
  const html = await changes.bannerHtml();
  if (drawn !== draws) return; // moved to another screen while it loaded
  if (!html || document.getElementById('whatsnew')) return;
  const head = app.querySelector('.header');
  const sub = head && head.nextElementSibling && head.nextElementSibling.classList.contains('sub') ? head.nextElementSibling : head;
  // The Sunday reminder stays on top, so the update card goes under it.
  const anchor = document.getElementById('sundaytop') || sub;
  if (anchor) anchor.insertAdjacentHTML('afterend', html); else app.insertAdjacentHTML('afterbegin', html);
  const card = document.getElementById('whatsnew');
  card.querySelector('[data-wn="close"]').addEventListener('click', async (e) => {
    e.stopPropagation();
    await changes.markSeen();
    card.remove();
  });
}

// One screen draws at a time. Tapping two tabs fast used to let the slower screen land on top of the one you
// picked last. Now the last tap always wins.
let lastHash = '';
let draws = 0;
let routing = false;
let routeAgain = false;
async function route() {
  if (routing) { routeAgain = true; return; }
  routing = true;
  try {
    do { routeAgain = false; await drawRoute(); } while (routeAgain);
  } finally { routing = false; }
}
async function drawRoute() {
  draws += 1;
  // Help and the data page send Back to the screen you came from, not just the tab.
  const prevHash = lastHash;
  lastHash = location.hash;
  const pname = (prevHash.replace('#/', '').split('?')[0].split('/')[0]);
  const nname = (location.hash.replace('#/', '').split('?')[0].split('/')[0]);
  if ((nname === 'help' || nname === 'privacy') && pname !== 'help' && pname !== 'privacy') EX.setFrom(prevHash);
  if (nname === 'food' && pname !== 'food' && pname !== 'help') food.showToday();
  const home = await getSetting('startScreen', 'goal');
  let [name, arg] = (location.hash.replace('#/', '') || home).split('?')[0].split('/');
  if (await getSetting('needsSetup', false)) name = 'setup';
  document.body.classList.toggle('setup', name === 'setup');
  const screen = ROUTES[name] || goal;
  const tab = ROUTES[name] ? name : 'goal';

  document.querySelectorAll('#tabbar a').forEach((a) => {
    a.classList.toggle('active', a.dataset.tab === (['settings', 'changes', 'report', 'help', 'privacy'].includes(tab) ? 'today' : tab));
  });

  app.classList.toggle('has-bar', name === 'workout' && !!arg);
  app.onclick = null;
  app.onchange = null;
  app.oninput = null;
  app.ontouchstart = app.ontouchend = app.ontouchmove = app.ontouchcancel = app.oncontextmenu = null;
  renderedDay = dateStr();
  try { await GP.applyPlanTargets(); } catch (e) { logError('plan targets', e); }
  // A sheet left open from the last screen (for example after a failed import) would cover the new one.
  document.querySelectorAll('.sheet-backdrop').forEach((s) => s.remove());
  try {
    await screen.render(app, arg);
    // Not waited for: it reads from the internet, and the screen must not hang or jump to the top because of it.
    if (name === 'goal' || name === 'today') addWhatsNew(name).catch((e) => logError('update card', e));
  } catch (err) {
    logError(`${name} screen`, err);
    app.innerHTML = `<div class="card"><h2>This screen hit a problem</h2>
      <div class="muted small" style="line-height:1.45">${esc(String((err && err.message) || err))}</div>
      <div class="small" style="margin-top:10px;line-height:1.45">Your data is safe. The other tabs still work. The problem was saved in Settings, Problem log, so you can copy it and send it over.</div>
      <a class="btn secondary" href="#/settings">Open Settings</a></div>`;
  }
  window.scrollTo(0, 0);
}

// iPhone keeps the app in memory overnight. When it comes back on a new day, redraw so Today shows
// the new date and an empty weigh in. A workout going on right now is left alone, but one only left open
// on the screen is opened again, or today's sets would be saved under the day you last looked at it.
let renderedDay = null;
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !renderedDay || renderedDay === dateStr()) return;
  if (workout.inUse()) return;
  route();
});

async function boot() {
  try {
    await openDB();
    applyFont(await getSetting('font', 'system'));
    const savedTheme = await getSetting('theme', 'navy');
    const usedTheme = applyTheme(savedTheme);
    if (usedTheme !== savedTheme) await setSetting('theme', usedTheme);
    applyTextSize(await getSetting('textSize', 100));
    await seedIfEmpty();
    await migratePlan();
    await migrateTimed();
    await mergeSameMachine();
    await fixSetNumbers();
    await sidesDefault();
    // Split first, or 30 and 60 on two machines would look like jumps on one.
    await dropDoubleTargets();
    const newSteps = [...await splitCrunch(), ...await fixSteps()];
    await __m['js/gym.js'].addEdgeDays();
    await ensureWeekTargets();
    if (newSteps.length) await refreshAfterPlanEdit(newSteps);
    await GP.ensureGoalPlan();
    // Ask the browser not to evict our data.
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
  } catch (err) {
    app.innerHTML = `<div class="card"><h2>Storage problem</h2><div class="muted small">${esc(String(err))}</div></div>`;
    console.error(err);
    return;
  }

  // ?action=weight opens the weigh in screen with the input focused.
  if (new URLSearchParams(location.search).get('action') === 'weight' && !location.hash) location.hash = '#/weight';

  window.addEventListener('hashchange', route);
  await route();

  if ('serviceWorker' in navigator) {
    try {
      const hadController = !!navigator.serviceWorker.controller;
      const reg = await navigator.serviceWorker.register('sw.js');
      const offer = (worker) => showUpdateBanner(worker);
      if (reg.waiting && navigator.serviceWorker.controller) offer(reg.waiting);
      reg.addEventListener('updatefound', () => {
        const w = reg.installing;
        if (!w) return;
        w.addEventListener('statechange', () => {
          if (w.state === 'installed' && navigator.serviceWorker.controller) offer(w);
        });
      });
      // Check for a new version each time the app comes back to the front.
      document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); });
      let reloading = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (reloading || !hadController) return; // first install needs no reload
        reloading = true;
        location.reload();
      });
    } catch (e) { console.warn('SW failed', e); }
  }
}

function showUpdateBanner(worker) {
  if (document.getElementById('updatebar')) return;
  const bar = document.createElement('div');
  bar.id = 'updatebar';
  bar.innerHTML = '<span>Update available</span><button>Tap to reload</button>';
  bar.querySelector('button').onclick = () => worker.postMessage('SKIP_WAITING');
  document.body.appendChild(bar);
}

boot();

return {  };
})();

})();
