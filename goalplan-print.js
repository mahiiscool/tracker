// Printable plan: an overview page, an all weeks table and 4 week calendars with write in lines.
// Shared by the in app print view and the PDF build. Needs goalplan-core.js.
(function (root) {
'use strict';

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const md = (s) => { const [, m, d] = s.split('-').map(Number); return `${MON[m - 1]} ${d}`; };
const mdy = (s) => { const [y, m, d] = s.split('-').map(Number); return `${MON[m - 1]} ${d}, ${y}`; };
const n1 = (x) => (Math.round(x * 10) / 10).toFixed(1);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const box = '<i class="cb"></i>';

// opts: { liftLabels: 7 short labels Monday first or null, liftDaysText: 'Monday, Wednesday and Friday' }
function build(G, schedule, opts = {}) {
  const P = schedule.plan;
  const W = schedule.weeks;
  const dir = schedule.dir;
  const cardio = P.cardioLabel || 'Cardio';
  const labels = opts.liftLabels || [];
  const hasLifts = labels.some(Boolean);
  const name = G.planName(P);
  const blocks = Math.ceil(W.length / 4);
  const total = 2 + blocks;
  const startW = P.startWeight;
  const hold = dir === 0;

  // Group consecutive weeks that share the same plan numbers.
  const groups = [];
  for (const w of W) {
    const g = groups[groups.length - 1];
    if (g && g.phase === w.phase && g.kcal === w.kcal && g.rate === w.rate && g.stairSessions === w.stairSessions) { g.end = w; g.to = w.n; }
    else groups.push({ phase: w.phase, kcal: w.kcal, rate: w.rate, stairSessions: w.stairSessions, start: w, end: w, from: w.n, to: w.n });
  }
  const cardioText = (w) => (w.stairSessions > 0 ? `${w.stairSessions} x ${w.stairMinutes} min` : 'None');

  function chart() {
    const cw = 600, ch = 400, ml = 46, mr = 16, mt = 18, mb = 40;
    const pw = cw - ml - mr, ph = ch - mt - mb;
    const cps = [startW].concat(W.map((w) => w.checkpoint));
    const range = Math.max(...cps) - Math.min(...cps);
    const step = range <= 6 ? 1 : range <= 16 ? 2 : 5;
    const lo = Math.floor((Math.min(...cps) - 1) / step) * step;
    const hi = Math.ceil((Math.max(...cps) + 1) / step) * step;
    const X = (week) => ml + (week / W.length) * pw;
    const Y = (lb) => mt + ph - ((lb - lo) / (hi - lo)) * ph;
    const act = schedule.activeWeeks;
    let s = `<svg viewBox="0 0 ${cw} ${ch}" width="100%" xmlns="http://www.w3.org/2000/svg" font-family="Liberation Sans, Arial, sans-serif">`;
    if (act < W.length) {
      s += `<rect x="${X(act)}" y="${mt}" width="${X(W.length) - X(act)}" height="${ph}" fill="#E7F5EC"/>`;
      s += `<text x="${(X(act) + X(W.length)) / 2}" y="${mt + 16}" text-anchor="middle" font-size="12" font-weight="700" fill="#1E7A46">HOLD</text>`;
    }
    if (act > 0) s += `<text x="${(X(0) + X(act)) / 2}" y="${mt + 16}" text-anchor="middle" font-size="12" font-weight="700" fill="#1D4ED8">${dir > 0 ? 'BULK' : 'CUT'}</text>`;
    for (let v = lo; v <= hi; v += step) {
      s += `<line x1="${ml}" x2="${cw - mr}" y1="${Y(v)}" y2="${Y(v)}" stroke="#C9D1E0" stroke-width="1"/>`;
      s += `<text x="${ml - 8}" y="${Y(v) + 4}" text-anchor="end" font-size="11" fill="#444">${v}</text>`;
    }
    const d0 = G.addDays(P.startDate, -1);
    for (let k = 0; k <= W.length; k += 4) {
      const lab = md(G.addDays(d0, 7 * k));
      const anc = k === W.length ? 'end' : 'middle';
      s += `<line x1="${X(k)}" x2="${X(k)}" y1="${mt}" y2="${mt + ph}" stroke="#E1E6F0" stroke-width="1"/>`;
      s += `<text x="${X(k)}" y="${ch - 22}" text-anchor="${anc}" font-size="11" fill="#444">${lab}</text>`;
      s += `<text x="${X(k)}" y="${ch - 8}" text-anchor="${anc}" font-size="10" fill="#777">week ${k}</text>`;
    }
    const pts = [[0, startW]].concat(W.map((w) => [w.n, w.checkpoint]));
    s += `<polyline fill="none" stroke="#0A1222" stroke-width="3" stroke-linejoin="round" points="${pts.map(([k, v]) => `${X(k)},${Y(v)}`).join(' ')}"/>`;
    const big = new Set([0, 4, 8, 12, 16, 20, 24, act, W.length]);
    for (const [k, v] of pts) s += `<circle cx="${X(k)}" cy="${Y(v)}" r="${big.has(k) ? 5 : 2.5}" fill="#0A1222"/>`;
    const label = (k, v, text, dx, dy, anchor = 'start') =>
      `<text x="${X(k) + dx}" y="${Y(v) + dy}" font-size="12" font-weight="700" fill="#0A1222" text-anchor="${anchor}">${text}</text>`;
    const below = dir > 0 ? 18 : -9;
    s += label(0, startW, `Start ${n1(startW)} lb`, 10, dir > 0 ? 18 : -8);
    for (const k of [4, 8]) if (act > k + 1) s += label(k, W[k - 1].checkpoint, `${n1(W[k - 1].checkpoint)} lb, ${md(W[k - 1].end)}`, 10, below);
    if (act > 0) {
      const end = W[act - 1];
      s += dir > 0
        ? label(act, end.checkpoint, `Goal ${n1(P.targetWeight)} lb, ${md(schedule.reachDate)}`, -8, -12, 'end')
        : label(act, end.checkpoint, `Goal ${n1(P.targetWeight)} lb, ${md(schedule.reachDate)}`, 10, -16);
    } else {
      s += label(W.length, startW, `Hold ${n1(startW)} lb`, -8, -12, 'end');
    }
    return `${s}</svg>`;
  }

  function page1() {
    const rows = groups.map((g) => `
      <tr class="${g.phase}">
        <td>${g.from === g.to ? `Week ${g.from}` : `Weeks ${g.from} to ${g.to}`}</td>
        <td>${md(g.start.start)} to ${md(g.end.end)}</td>
        <td>${g.phase === 'cut' ? `Lose ${n1(g.rate)} lb a week` : g.phase === 'bulk' ? `Gain ${n1(g.rate)} lb a week` : 'Hold'}</td>
        <td class="num">${g.kcal}</td>
        <td class="num">${cardioText(g.start)}</td>
        <td class="num">${n1(g.end.checkpoint)}</td>
      </tr>`).join('');
    const amount = Math.abs(P.targetWeight - startW);
    const goalList = dir < 0
      ? [`Lose ${n1(amount)} lb of fat and keep your muscle. Slow and steady protects the muscle you are building.`,
        `Reach ${n1(P.targetWeight)} lb by ${mdy(schedule.reachDate)}, then hold and build until ${md(P.deadline)}.`,
        'Never lose more than about 1 percent of your body weight a week. Faster costs muscle.']
      : dir > 0
        ? [`Gain ${n1(amount)} lb, mostly muscle, with a small calorie surplus so fat gain stays low.`,
          `Reach ${n1(P.targetWeight)} lb by ${mdy(schedule.reachDate)}, then hold until ${md(P.deadline)} and decide what comes next.`,
          'Gaining much faster than the plan is mostly fat. If your weight runs ahead, trim the surplus.']
        : [`Keep your weight near ${n1(startW)} lb from ${md(P.startDate)} to ${md(P.deadline)} while you train.`,
          `Eat at maintenance, about ${P.maintenance} kcal a day.`,
          'Use the weekly average to catch drift early, then fix it with small food changes.'];
    const food = dir < 0 ? 'Cut sugar and sauces, keep a carb portion around lifting, and drink plenty of water.'
      : dir > 0 ? 'Hit your calories every day. The surplus is small, so a skipped meal is a skipped day of growth.'
        : 'Keep meals steady from day to day and drink plenty of water.';
    const every = [
      'Weigh in every morning, after the bathroom and before food or water. Judge by the weekly average, never one morning.',
      `Eat the calories for the week and hit ${P.protein} g of protein.`,
      food,
      `${opts.liftDaysText ? `Lift ${esc(opts.liftDaysText)}. ` : 'Stick to your lifting days. '}${P.stairSessions > 0 ? `${esc(cardio)} ${P.stairSessions} times a week, ${P.stairMinutes} minutes at a pace where you could still talk.` : ''}`,
      'Sunday morning: measure your waist. Every 4 weeks: take a progress photo in the same spot and light.',
    ];
    const sign = dir < 0 ? 'minus' : 'plus';
    const how = hold
      ? 'You eat at maintenance every week.'
      : `Changing 1 lb of body weight takes about 3500 kcal, so each pound a week is about 500 kcal a day. Calories for the week equal maintenance, ${sign} that daily amount${P.stairSessions > 0 ? `, plus what ${esc(cardio.toLowerCase())} burns (about ${Math.round(schedule.stairPerDay)} kcal a day)` : ''}.`;
    return `
    <section class="page">
      <div class="top">
        <div><h1>${esc(name)}</h1><div class="sub">${W.length} week plan, ${mdy(P.startDate)} to ${mdy(P.deadline)}</div></div>
        <div class="hero">${hold ? `Hold <b>${n1(startW)}</b> lb` : `<b>${n1(startW)}</b> to <b>${n1(P.targetWeight)}</b> lb`}</div>
      </div>
      <div class="cols">
        <div class="left">
          <div class="panel"><h2>The goal</h2><ul>${goalList.map((t) => `<li>${t}</li>`).join('')}</ul></div>
          <table class="phases">
            <thead><tr><th>Weeks</th><th>Dates</th><th>Pace</th><th class="num">kcal a day</th><th class="num">${esc(cardio)}</th><th class="num">Ends at lb</th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
          <div class="panel"><h2>Every day</h2><ol>${every.map((t) => `<li>${t}</li>`).join('')}</ol></div>
        </div>
        <div class="right">
          <div class="panel"><h2>Weight road map</h2>${chart()}
            <div class="small">Goal weights are 7 day averages. One odd morning means nothing, one odd week means look at the food log.</div></div>
          <div class="panel"><h2>How the calories are set</h2>
            <div class="small" style="line-height:1.5">${how} Maintenance is estimated at ${P.maintenance} kcal. The tracker app re checks it every week from your real weight and food.
            <b>If the app changes your calories, cross out the number on these pages and write the new one.</b></div></div>
        </div>
      </div>
      <div class="foot">${esc(name)}. Page 1 of ${total}</div>
    </section>`;
  }

  function page2() {
    const rows = W.map((w) => `
      <tr class="${w.phase} ${w.milestone ? 'mile' : ''}">
        <td class="num">${w.n}</td><td>${md(w.start)} to ${md(w.end)}</td>
        <td>${w.phase === 'cut' ? 'Cut' : w.phase === 'bulk' ? 'Bulk' : 'Hold'}</td>
        <td class="num">${n1(w.checkpoint)}</td><td class="num">${w.kcal}</td><td class="num">${w.protein}</td>
        <td class="num">${w.stairSessions > 0 ? `${w.stairSessions} x ${w.stairMinutes}` : 'None'}</td>
        <td class="write"></td><td class="write"></td><td class="num">${box}</td>
      </tr>`).join('');
    return `
    <section class="page">
      <div class="top"><div><h1>All ${W.length} weeks at a glance</h1>
        <div class="sub">Write your real 7 day average at the end of each week. Bold weeks are check ins: photo, waist and a look at the trend.</div></div></div>
      <table class="glance">
        <thead><tr><th class="num">Week</th><th>Dates</th><th>Phase</th><th class="num">Goal lb</th><th class="num">kcal a day</th><th class="num">Protein g</th><th class="num">${esc(cardio)}</th><th>Real avg lb</th><th>Waist in</th><th class="num">Done</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <div class="foot">${esc(name)}. Page 2 of ${total}</div>
    </section>`;
  }

  function calendarPage(block) {
    const weeks = W.slice(block * 4, block * 4 + 4);
    const first = weeks[0], last = weeks[weeks.length - 1];
    const dayNames = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
    let grid = `<div class="hd wk">Week plan</div>${dayNames.map((d) => `<div class="hd">${d}</div>`).join('')}`;
    for (const w of weeks) {
      const stairBoxes = Array.from({ length: w.stairSessions }, () => box).join(' ');
      grid += `
        <div class="wkcell ${w.phase}">
          <div class="wkn">WEEK ${w.n} <span class="tag2">${w.phase === 'cut' ? 'CUT' : w.phase === 'bulk' ? 'BULK' : 'HOLD'}</span></div>
          <div class="kcal"><b>${w.kcal}</b> kcal a day</div>
          <div class="line">${w.protein} g protein</div>
          <div class="line">Goal <b>${n1(w.checkpoint)}</b> lb by Sunday</div>
          ${w.stairSessions > 0 ? `<div class="line">${esc(cardio)} ${w.stairMinutes} min ${stairBoxes}</div>` : ''}
          <div class="line real">Real avg ______ lb</div>
        </div>`;
      for (let i = 0; i < 7; i++) {
        const date = G.addDays(w.start, i);
        const [, m, d] = date.split('-').map(Number);
        const showMonth = d === 1 || (w === weeks[0] && i === 0);
        const sunday = i === 6;
        grid += `
          <div class="day">
            <div class="dnum">${showMonth ? `<span class="mo">${MON[m - 1]}</span> ` : ''}${d}${labels[i] ? `<span class="lift">${esc(labels[i])}</span>` : ''}</div>
            <div class="wr">lb <span></span></div>
            <div class="wr">kcal <span></span></div>
            ${sunday ? `<div class="wr tagline">${box} Waist ____ in${w.milestone ? `<br>${box} Photo` : ''}</div>` : ''}
          </div>`;
      }
    }
    const chk = weeks.filter((w) => w.milestone).map((w) => `
      <div class="chk"><b>Week ${w.n} check in</b> (${md(w.end)}): ${box} Photo &nbsp; ${box} Waist ______ in &nbsp; 7 day avg ______ lb &nbsp; Goal <b>${n1(w.checkpoint)}</b> lb &nbsp; ${box} On track</div>`).join('');
    const cal = first.kcal === last.kcal ? `${first.kcal}` : `${first.kcal} to ${last.kcal}`;
    return `
    <section class="page">
      <div class="top"><div><h1>Weeks ${first.n} to ${last.n}</h1><div class="sub">${md(first.start)} to ${md(last.end)}, ${last.end.slice(0, 4)}</div></div>
        <div class="hero small"><b>${cal}</b> kcal a day &nbsp; <b>${P.protein}</b> g protein</div></div>
      <div class="cal">${grid}</div>
      ${chk}
      <div class="foot">${esc(name)}. Page ${block + 3} of ${total}. ${hasLifts ? 'Dark tags are lifting days. ' : ''}Write your weight each morning and your calories each night.</div>
    </section>`;
  }

  const pages = page1() + page2() + Array.from({ length: blocks }, (_, i) => calendarPage(i)).join('');
  return { pages, css: CSS, pageCss: '@page { size: 11in 8.5in; margin: 0; }', totalPages: total };
}

// Every rule starts with .pp so it cannot leak into the app.
const CSS = `
.pp, .pp * { box-sizing: border-box; }
.pp { font-family: 'Liberation Sans', Arial, Helvetica, sans-serif; color: #0A1222; font-size: 9.5pt; background: #fff; }
.pp .page { width: 11in; height: 8.5in; padding: 0.38in 0.42in 0.42in; page-break-after: always; break-after: page; position: relative; overflow: hidden; background: #fff; }
.pp .top { display: flex; justify-content: space-between; align-items: flex-end; margin-bottom: 0.14in; }
.pp h1 { margin: 0; font-size: 24pt; letter-spacing: -0.5px; color: #0A1222; font-weight: 700; }
.pp h2 { font-weight: 700; }
.pp .sub { color: #44506a; font-size: 10pt; margin-top: 2px; }
.pp .hero { font-size: 22pt; font-weight: 400; } .pp .hero b { font-weight: 800; } .pp .hero.small { font-size: 13pt; }
.pp .foot { position: absolute; left: 0.42in; right: 0.42in; bottom: 0.2in; font-size: 8pt; color: #66718a; }
.pp .cols { display: grid; grid-template-columns: 5.55in 1fr; gap: 0.2in; }
.pp .panel { border: 1.4px solid #0A1222; border-radius: 8px; padding: 0.11in 0.14in; margin-bottom: 0.13in; background: #fff; }
.pp .panel h2 { margin: 0 0 5px; font-size: 10.5pt; text-transform: uppercase; letter-spacing: 0.7px; color: #1D4ED8; }
.pp .panel ul, .pp .panel ol { margin: 0; padding-left: 17px; line-height: 1.42; font-size: 10pt; }
.pp .panel li { margin-bottom: 3px; }
.pp .small { font-size: 9.2pt; color: #44506a; margin-top: 4px; }
.pp table { border-collapse: collapse; width: 100%; }
.pp .phases { margin-bottom: 0.13in; font-size: 9.4pt; }
.pp .phases th, .pp .phases td { border: 1px solid #0A1222; padding: 7px 6px; text-align: left; white-space: nowrap; }
.pp .phases th { background: #0A1222; color: #fff; font-weight: 600; font-size: 8pt; }
.pp .phases tr.cut td, .pp .phases tr.bulk td { background: #EEF3FF; } .pp .phases tr.hold td { background: #E7F5EC; }
.pp .num { text-align: right !important; font-variant-numeric: tabular-nums; }
.pp .glance { font-size: 9.4pt; }
.pp .glance th, .pp .glance td { border: 1px solid #8794b3; padding: 0 7px; height: 0.262in; text-align: left; }
.pp .glance th { background: #0A1222; color: #fff; font-size: 8.4pt; height: 0.3in; }
.pp .glance tr.cut td, .pp .glance tr.bulk td { background: #FFFFFF; } .pp .glance tr.hold td { background: #F2FAF5; }
.pp .glance tr.mile td { font-weight: 800; background: #E3ECFF; border-color: #0A1222; }
.pp .glance tr.hold.mile td { background: #D4EFDC; }
.pp .glance td.write { width: 1.15in; }
.pp .cb { display: inline-block; width: 0.135in; height: 0.135in; border: 1.4px solid #0A1222; border-radius: 2px; vertical-align: -2px; background: #fff; }
.pp .cal { display: grid; grid-template-columns: 1.78in repeat(7, 1fr); border-top: 1.4px solid #0A1222; border-left: 1.4px solid #0A1222; }
.pp .cal > div { border-right: 1.4px solid #0A1222; border-bottom: 1.4px solid #0A1222; }
.pp .hd { background: #0A1222; color: #fff; font-weight: 700; font-size: 8.6pt; text-align: center; padding: 4px 0; letter-spacing: 0.3px; }
.pp .hd.wk { text-align: left; padding-left: 8px; }
.pp .wkcell { padding: 6px 8px; font-size: 8.6pt; line-height: 1.38; }
.pp .wkcell.cut, .pp .wkcell.bulk { background: #EEF3FF; } .pp .wkcell.hold { background: #E7F5EC; }
.pp .wkn { font-weight: 800; font-size: 10.5pt; display: flex; justify-content: space-between; align-items: center; }
.pp .tag2 { font-size: 7pt; letter-spacing: 0.6px; border: 1.2px solid #0A1222; border-radius: 3px; padding: 0 4px; }
.pp .kcal { font-size: 9pt; margin: 3px 0 2px; } .pp .kcal b { font-size: 19pt; letter-spacing: -0.5px; }
.pp .line { color: #1b2742; margin-top: 1px; }
.pp .line.real { margin-top: 5px; }
.pp .day { height: 1.44in; padding: 4px 6px; position: relative; background: #fff; }
.pp .dnum { font-weight: 800; font-size: 13pt; display: flex; align-items: baseline; gap: 4px; }
.pp .dnum .mo { font-size: 8pt; font-weight: 700; color: #1D4ED8; }
.pp .lift { margin-left: auto; font-size: 6.4pt; font-weight: 800; background: #0A1222; color: #fff; border-radius: 3px; padding: 1px 4px; letter-spacing: 0.3px; align-self: center; white-space: nowrap; }
.pp .wr { display: flex; gap: 4px; align-items: flex-end; font-size: 8pt; color: #44506a; margin-top: 11px; }
.pp .wr span { flex: 1; border-bottom: 1px solid #66718a; height: 0.14in; }
.pp .wr.tagline { display: block; margin-top: 7px; font-size: 7.4pt; line-height: 1.7; }
.pp .chk { margin-top: 0.1in; border: 1.4px solid #0A1222; border-radius: 6px; padding: 6px 10px; font-size: 9pt; background: #F6F8FC; }
`;

const api = { build };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
root.GoalPrint = api;
})(typeof window !== 'undefined' ? window : globalThis);
