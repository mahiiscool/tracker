// Goal plan math. Pure functions, no storage and no screen code.
// The app and the printable calendar both use this file, so the numbers always match.
(function (root) {
'use strict';

const KCAL_PER_LB = 3500;

// Pounds to lose in each week of the cut, front loaded because losing gets harder as you get leaner.
// All of these stay at or under about 0.65 percent of body weight a week, which protects muscle.
const RATES = [1, 1, 1, 1, 0.9, 0.9, 0.9, 0.9, 0.8, 0.8, 0.8, 0.5, 0.5];
const PACE = { fast: 1, steady: 0.7 };

const DEFAULTS = {
  startDate: '2026-11-23',      // a Monday
  startWeight: 157,
  targetWeight: 146,
  deadline: '2027-05-09',       // a Sunday
  pace: 'fast',
  maintenance: 2450,            // kcal a day that keeps weight flat, before any stair master
  protein: 160,
  stairSessions: 3,             // per week while cutting
  stairMinutes: 30,
  holdStairSessions: 2,         // per week once the goal weight is reached
  kcalPerStairMin: 9,           // a cautious number, the machine screen usually reads higher
  floorKcal: 1900,              // never plan below this
};

const pad = (n) => String(n).padStart(2, '0');
function parse(s) { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); }
function fmt(d) { return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; }
function addDays(s, n) { const d = parse(s); d.setUTCDate(d.getUTCDate() + n); return fmt(d); }
function diffDays(a, b) { return Math.round((parse(b) - parse(a)) / 86400000); }
function mondayOf(s) { return addDays(s, -((parse(s).getUTCDay() + 6) % 7)); }
const r1 = (x) => Math.round(x * 10) / 10;
const roundTo = (x, step) => Math.round(x / step) * step;
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

// Builds every week of the plan.
// Calories for a cut week: maintenance, minus the deficit that week needs, plus what the stair master burns.
//   deficit per day = loss per week x 3500 / 7 = 500 x loss
//   kcal = maintenance - 500 x loss + stair kcal per day
function buildSchedule(input) {
  const p = { ...DEFAULTS, ...input };
  const factor = PACE[p.pace] || 1;
  const total = Math.max(0, p.startWeight - p.targetWeight);
  const stairPerDay = (p.stairSessions * p.stairMinutes * p.kcalPerStairMin) / 7;
  const weeks = [];
  let lost = 0;
  let i = 0;
  while (lost < total - 1e-9 && i < 120) {
    const loss = Math.min(RATES[Math.min(i, RATES.length - 1)] * factor, total - lost);
    lost += loss;
    const start = addDays(p.startDate, 7 * i);
    const kcal = Math.max(p.floorKcal, roundTo(p.maintenance - (KCAL_PER_LB / 7) * loss + stairPerDay, 50));
    weeks.push({
      n: i + 1, start, end: addDays(start, 6), phase: 'cut', loss: Math.round(loss * 100) / 100,
      checkpoint: r1(p.startWeight - lost), kcal, protein: p.protein,
      stairSessions: p.stairSessions, stairMinutes: p.stairMinutes,
    });
    i += 1;
  }
  const cutWeeks = weeks.length;
  if (cutWeeks) weeks[cutWeeks - 1].checkpoint = r1(p.targetWeight);
  const deadlineWeeks = Math.max(1, Math.ceil((diffDays(p.startDate, p.deadline) + 1) / 7));
  for (let k = cutWeeks; k < deadlineWeeks; k++) {
    const start = addDays(p.startDate, 7 * k);
    weeks.push({
      n: k + 1, start, end: addDays(start, 6), phase: 'hold', loss: 0,
      checkpoint: r1(p.targetWeight), kcal: roundTo(p.maintenance, 50), protein: p.protein,
      stairSessions: p.holdStairSessions, stairMinutes: p.stairMinutes,
    });
  }
  weeks.forEach((w) => { w.milestone = w.n % 4 === 0 || (w.phase === 'cut' && w.n === cutWeeks); });
  return {
    plan: p, weeks, cutWeeks, stairPerDay,
    reachDate: cutWeeks ? weeks[cutWeeks - 1].end : p.startDate,
    endDate: weeks.length ? weeks[weeks.length - 1].end : p.startDate,
  };
}

// Which week a date falls in: 0 before the plan starts, otherwise 1 and up (can pass the last week).
function weekIndex(plan, date) {
  const d = diffDays(plan.startDate, date);
  return d < 0 ? 0 : Math.floor(d / 7) + 1;
}

function weekFor(schedule, date) {
  const n = weekIndex(schedule.plan, date);
  if (n < 1) return null;
  return schedule.weeks[Math.min(n, schedule.weeks.length) - 1] || null;
}

// Where the plan says your 7 day average should be on a given day (straight line inside each week).
function expectedWeight(schedule, date) {
  const p = schedule.plan;
  if (date < p.startDate) return p.startWeight;
  const ws = schedule.weeks;
  for (let i = 0; i < ws.length; i++) {
    if (date >= ws[i].start && date <= ws[i].end) {
      const prev = i === 0 ? p.startWeight : ws[i - 1].checkpoint;
      const frac = diffDays(addDays(ws[i].start, -1), date) / 7;
      return prev + (ws[i].checkpoint - prev) * frac;
    }
  }
  return ws.length ? ws[ws.length - 1].checkpoint : p.startWeight;
}

// Straight line fit, returns slope in units of y per unit of x.
function slopeOf(xs, ys) {
  const n = xs.length;
  const mx = mean(xs);
  const my = mean(ys);
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) { num += (xs[i] - mx) * (ys[i] - my); den += (xs[i] - mx) ** 2; }
  return den ? num / den : 0;
}

// Real maintenance from what you logged: intake plus what your weight change says you burned.
//   maintenance = average kcal eaten - (slope in lb per day x 3500) - average stair kcal per day
// Needs most days logged and weigh ins spread over the window, otherwise returns null and the plan keeps its number.
function estimateMaintenance({ weights, food, stairKcal = {}, today, window = 14, minFoodDays = 10, minWeights = 6 }) {
  const from = addDays(today, -window);
  const to = addDays(today, -1);
  const w = weights.filter((d) => d.date >= from && d.date <= to);
  if (w.length < minWeights) return null;
  if (diffDays(w[0].date, w[w.length - 1].date) < 8) return null;
  const slope = slopeOf(w.map((d) => diffDays(from, d.date)), w.map((d) => d.lb));
  const kcal = [];
  let stair = 0;
  for (let d = from; d <= to; d = addDays(d, 1)) {
    if ((food[d] || 0) >= 1000) kcal.push(food[d]);
    stair += stairKcal[d] || 0;
  }
  if (kcal.length < minFoodDays) return null;
  const value = roundTo(mean(kcal) - slope * KCAL_PER_LB - stair / window, 10);
  if (!(value >= 1800 && value <= 3600)) return null;
  return { value, slope, avgKcal: Math.round(mean(kcal)), foodDays: kcal.length, weighIns: w.length };
}

// Where you are heading at your real pace. Needs about 3 weeks of weigh ins.
function projectFinish({ weights, today, target, current }) {
  const from = addDays(today, -21);
  const w = weights.filter((d) => d.date >= from && d.date <= today);
  if (w.length < 8 || diffDays(w[0].date, w[w.length - 1].date) < 12) return null;
  const slope = slopeOf(w.map((d) => diffDays(from, d.date)), w.map((d) => d.lb));
  if (current <= target) return { reached: true, lbPerWeek: -slope * 7 };
  if (slope > -0.01) return { stalled: true, lbPerWeek: -slope * 7 };
  const days = (current - target) / -slope;
  if (days > 400) return { stalled: true, lbPerWeek: -slope * 7 };
  return { date: addDays(today, Math.round(days)), lbPerWeek: -slope * 7 };
}

const api = {
  KCAL_PER_LB, RATES, PACE, DEFAULTS,
  addDays, diffDays, mondayOf, r1, roundTo, mean,
  buildSchedule, weekIndex, weekFor, expectedWeight, estimateMaintenance, projectFinish,
};
if (typeof module !== 'undefined' && module.exports) module.exports = api;
root.GoalCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
