// Goal plan math. Pure functions, no storage and no screen code.
// The app, the in app print view and the PDF build all use this file, so the numbers always match.
//
// Three kinds of goal:
//   cut       lose weight at a pace that protects muscle, then hold
//   bulk      gain weight slowly (lean bulk), then hold
//   maintain  hold a weight
(function (root) {
'use strict';

const KCAL_PER_LB = 3500;

const GOAL_TYPES = {
  cut:      { label: 'Cut',       phase: 'Cutting phase',  dir: -1 },
  bulk:     { label: 'Lean bulk', phase: 'Bulking phase',  dir: 1 },
  maintain: { label: 'Hold',      phase: 'Hold phase',     dir: 0 },
};

// Pounds to lose in each week of a cut, measured for a 157 lb start and stored as a share of start weight,
// so a heavier or lighter person gets a proportional pace. Front loaded because losing gets harder as you get leaner.
const CUT_RATES_157 = [1, 1, 1, 1, 0.9, 0.9, 0.9, 0.9, 0.8, 0.8, 0.8, 0.5, 0.5];
const CUT_PCT = CUT_RATES_157.map((r) => r / 157);
// Weekly gain in a lean bulk as a share of start weight. Slow on purpose: gaining faster is mostly fat.
const BULK_PCT = { fast: 0.0035, steady: 0.002 };
const PACE = { fast: 1, steady: 0.7 };

const DEFAULTS = {
  goalType: 'cut',
  startDate: '2026-11-23',      // a Monday
  startWeight: 157,
  targetWeight: 146,
  deadline: '2027-05-09',       // a Sunday
  pace: 'fast',
  maintenance: 2450,            // kcal a day that keeps weight flat, before any cardio
  protein: 160,
  stairSessions: 3,             // cardio sessions per week while the goal is active
  stairMinutes: 30,
  holdStairSessions: 2,         // per week once the goal weight is reached
  kcalPerStairMin: 9,           // a cautious number, the machine screen usually reads higher
  floorKcal: 1900,              // never plan a cut below this
  cardioLabel: 'Stair master',
};

const pad = (n) => String(n).padStart(2, '0');
function parse(s) { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); }
function fmt(d) { return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; }
function addDays(s, n) { const d = parse(s); d.setUTCDate(d.getUTCDate() + n); return fmt(d); }
function diffDays(a, b) { return Math.round((parse(b) - parse(a)) / 86400000); }
function mondayOf(s) { return addDays(s, -((parse(s).getUTCDay() + 6) % 7)); }
const round2 = (x) => Math.round(x * 100) / 100;
const r1 = (x) => Math.round(x * 10) / 10;
const roundTo = (x, step) => Math.round(x / step) * step;
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

const dirOf = (type) => (GOAL_TYPES[type] || GOAL_TYPES.cut).dir;
function planName(plan) {
  return plan.name || `${(GOAL_TYPES[plan.goalType] || GOAL_TYPES.cut).label} plan`;
}

// Pounds per week for week number i (0 based), always positive.
function rateFor(p, i) {
  let r;
  if (p.goalType === 'bulk') r = (BULK_PCT[p.pace] || BULK_PCT.fast) * p.startWeight;
  else r = CUT_PCT[Math.min(i, CUT_PCT.length - 1)] * p.startWeight * (PACE[p.pace] || 1);
  return Math.min(2, Math.max(0.1, round2(roundTo(r, 0.05))));
}

// Builds every week of the plan.
// Calories for an active week: maintenance, plus or minus the daily surplus or deficit that week needs,
// plus what the cardio burns.
//   change per day = pounds per week x 3500 / 7 = 500 x pounds per week
//   kcal = maintenance + (direction x 500 x pounds per week) + cardio kcal per day
function buildSchedule(input) {
  const p = { ...DEFAULTS, ...input };
  const dir = dirOf(p.goalType);
  const total = dir === 0 ? 0 : Math.max(0, dir * (p.targetWeight - p.startWeight));
  const stairPerDay = (p.stairSessions * p.stairMinutes * p.kcalPerStairMin) / 7;
  const weeks = [];
  let moved = 0;
  let i = 0;
  while (moved < total - 1e-9 && i < 150) {
    const rate = Math.min(rateFor(p, i), total - moved);
    moved += rate;
    const start = addDays(p.startDate, 7 * i);
    let kcal = roundTo(p.maintenance + dir * (KCAL_PER_LB / 7) * rate + stairPerDay, 50);
    if (dir < 0) kcal = Math.max(p.floorKcal, kcal);
    weeks.push({
      n: i + 1, start, end: addDays(start, 6), phase: dir < 0 ? 'cut' : 'bulk',
      rate: round2(rate), change: round2(dir * rate), loss: round2(rate),
      checkpoint: r1(p.startWeight + dir * moved), kcal, protein: p.protein,
      stairSessions: p.stairSessions, stairMinutes: p.stairMinutes,
    });
    i += 1;
  }
  const activeWeeks = weeks.length;
  if (activeWeeks) weeks[activeWeeks - 1].checkpoint = r1(p.targetWeight);
  const holdWeight = dir === 0 ? p.startWeight : p.targetWeight;
  const deadlineWeeks = Math.max(1, Math.ceil((diffDays(p.startDate, p.deadline) + 1) / 7));
  for (let k = activeWeeks; k < deadlineWeeks; k++) {
    const start = addDays(p.startDate, 7 * k);
    weeks.push({
      n: k + 1, start, end: addDays(start, 6), phase: 'hold', rate: 0, change: 0, loss: 0,
      checkpoint: r1(holdWeight), kcal: roundTo(p.maintenance, 50), protein: p.protein,
      stairSessions: Math.min(p.holdStairSessions, p.stairSessions), stairMinutes: p.stairMinutes,
    });
  }
  weeks.forEach((w) => { w.milestone = w.n % 4 === 0 || (w.phase !== 'hold' && w.n === activeWeeks); });
  return {
    plan: p, dir, weeks, activeWeeks, cutWeeks: activeWeeks, stairPerDay,
    reachDate: activeWeeks ? weeks[activeWeeks - 1].end : p.startDate,
    endDate: weeks.length ? weeks[weeks.length - 1].end : p.startDate,
  };
}

// Sensible starting values for a new goal.
function suggestGoalWeight(type, startWeight) {
  if (type === 'cut') return roundTo(startWeight * 0.93, 0.5);
  if (type === 'bulk') return roundTo(startWeight * 1.04, 0.5);
  return startWeight;
}

// A new plan runs 8 weeks past the point where the goal weight is reached, or 12 weeks for a hold.
function defaultDeadline(input) {
  const p = { ...DEFAULTS, ...input };
  if (dirOf(p.goalType) === 0) return addDays(p.startDate, 12 * 7 - 1);
  const s = buildSchedule({ ...p, deadline: addDays(p.startDate, 6) });
  return addDays(s.reachDate, 8 * 7);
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

// On track, ahead or behind, from how far the 7 day average is from where the plan says it should be.
// diff is average minus expected, in lb. kind is ok, low or warn (the screen colors).
function statusFor(dir, diff) {
  const d = r1(diff);
  if (dir < 0) {
    if (d >= 1) return { label: `Behind plan by ${Math.abs(d).toFixed(1)} lb`, kind: 'low', behind: true };
    if (d <= -1) return { label: `Ahead of plan by ${Math.abs(d).toFixed(1)} lb`, kind: 'ok' };
    return { label: 'On track', kind: 'ok' };
  }
  if (dir > 0) {
    if (d <= -1) return { label: `Behind plan by ${Math.abs(d).toFixed(1)} lb`, kind: 'low', behind: true };
    if (d >= 1) return { label: `Gaining faster than plan by ${Math.abs(d).toFixed(1)} lb`, kind: 'warn', fast: true };
    return { label: 'On track', kind: 'ok' };
  }
  if (Math.abs(d) >= 1.5) return { label: `Drifting ${Math.abs(d).toFixed(1)} lb from your weight`, kind: 'low', behind: true };
  return { label: 'Holding steady', kind: 'ok' };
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
//   maintenance = average kcal eaten - (slope in lb per day x 3500) - average cardio kcal per day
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
  if (!(value >= 1200 && value <= 4500)) return null;
  return { value, slope, avgKcal: Math.round(mean(kcal)), foodDays: kcal.length, weighIns: w.length };
}

// Where you are heading at your real pace. Needs about 3 weeks of weigh ins.
// lbPerWeek is positive when you are moving toward the goal.
function projectFinish({ weights, today, target, current, dir = -1 }) {
  if (dir === 0) return null;
  const from = addDays(today, -21);
  const w = weights.filter((d) => d.date >= from && d.date <= today);
  if (w.length < 8 || diffDays(w[0].date, w[w.length - 1].date) < 12) return null;
  const slope = slopeOf(w.map((d) => diffDays(from, d.date)), w.map((d) => d.lb));
  const toward = slope * dir;               // lb per day in the right direction
  const lbPerWeek = toward * 7;
  if (dir < 0 ? current <= target : current >= target) return { reached: true, lbPerWeek };
  if (toward < 0.01) return { stalled: true, lbPerWeek };
  const days = Math.abs(target - current) / toward;
  if (days > 400) return { stalled: true, lbPerWeek };
  return { date: addDays(today, Math.round(days)), lbPerWeek };
}

const api = {
  KCAL_PER_LB, GOAL_TYPES, CUT_PCT, BULK_PCT, PACE, DEFAULTS,
  addDays, diffDays, mondayOf, r1, roundTo, mean, dirOf, planName,
  buildSchedule, suggestGoalWeight, defaultDeadline, weekIndex, weekFor, expectedWeight,
  statusFor, estimateMaintenance, projectFinish,
};
if (typeof module !== 'undefined' && module.exports) module.exports = api;
root.GoalCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
