"""Automatic checks for the tracker app.

Run from the repo folder:  python3 tests/run_tests.py
Needs: pip install playwright, then: python3 -m playwright install chromium

It serves the app on a local port, opens it like an iPhone, and walks through the main flows.
Every test starts from an empty phone. It exits with code 1 if anything fails, so GitHub
can mark the push as broken before the update reaches the phone.
"""
import asyncio, datetime, functools, http.server, json, os, socketserver, sys, threading
from playwright.async_api import async_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
UA = ('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 '
      '(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1')
SUNDAY = datetime.datetime(2026, 11, 29, 10, 0)   # a Sunday morning
WEDNESDAY = datetime.datetime(2026, 12, 2, 21, 0)  # a Wednesday night

failures = []
def check(cond, msg):
    print(('  ok    ' if cond else '  FAIL  ') + msg)
    if not cond:
        failures.append(msg)

def serve():
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *a): pass
    handler = functools.partial(Quiet, directory=ROOT)
    srv = socketserver.TCPServer(('127.0.0.1', 0), handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, f'http://127.0.0.1:{srv.server_address[1]}/index.html'

DB_DUMP = """new Promise(r=>{const q=indexedDB.open('fitness-tracker');q.onsuccess=()=>{const db=q.result;
  const names=[...db.objectStoreNames];const t=db.transaction(names);const out={};
  for(const n of names){const g=t.objectStore(n).getAll();g.onsuccess=()=>out[n]=g.result;}
  t.oncomplete=()=>r(out)}})"""

def db_put(store, rows):
    return f"""new Promise(r=>{{const q=indexedDB.open('fitness-tracker');q.onsuccess=()=>{{
      const t=q.result.transaction(['{store}'],'readwrite');for(const x of {json.dumps(rows)})t.objectStore('{store}').put(x);
      t.oncomplete=()=>r()}}}})"""

class App:
    def __init__(self, browser, url):
        self.browser, self.url = browser, url

    async def open(self, when=SUNDAY, hash='#/today'):
        self.ctx = await self.browser.new_context(viewport={'width': 390, 'height': 844}, user_agent=UA,
                                                  service_workers='block')
        self.pg = await self.ctx.new_page()
        self.errors = []
        self.pg.on('pageerror', lambda e: self.errors.append(str(e)))
        await self.pg.clock.install(time=when)
        await self.go(hash)
        return self.pg

    async def go(self, hash, wait=700):
        await self.pg.goto(self.url + hash)
        await self.pg.wait_for_timeout(wait)

    async def close(self, name):
        check(not self.errors, f'{name}: no page errors {self.errors[:2] if self.errors else ""}')
        log = await self.pg.evaluate("localStorage.getItem('errorLog')")
        check(not log or log == '[]', f'{name}: problem log is empty {log[:200] if log else ""}')
        await self.ctx.close()

async def add_food(pg, query, src):
    await pg.click('[data-act="add"]')
    await pg.fill('#fp-q', query)
    await pg.click(f'.sheet [data-src="{src}"]')
    await pg.wait_for_timeout(150)

# ---------------------------------------------------------------- tests

async def t_every_screen_loads(app):
    pg = await app.open()
    for h in ['#/goal', '#/today', '#/workout', '#/food', '#/weight', '#/progress', '#/settings',
              '#/changes', '#/food/review', '#/food/build', '#/food/foods', '#/report', '#/help', '#/help/meals',
              '#/privacy']:
        await app.go(h, 500)
        bad = await pg.locator('text=This screen hit a problem').count()
        check(bad == 0, f'screen {h} loads')
    for h in ['#/goal', '#/today', '#/workout', '#/food', '#/weight', '#/progress', '#/settings']:
        await app.go(h, 400)
        check(await pg.locator('.helpbtn').count() == 1, f'screen {h} has a help button')
    await app.close('every screen')

async def t_sandwich(app):
    pg = await app.open(hash='#/food')
    await pg.click('[data-act="build"]'); await pg.wait_for_timeout(300)
    await pg.fill('#mb-name', 'Steak sandwich')
    await pg.click('[data-act="add"]'); await pg.click('.sheet [data-act="typed"]')
    await pg.fill('#ty-name', '2 slices bread'); await pg.fill('#ty-kcal', '140'); await pg.fill('#ty-pro', '8')
    await pg.click('.sheet [data-act="save"]'); await pg.wait_for_timeout(150)
    await add_food(pg, 'bottom round raw', 'b:beef-bottom-round-raw')
    await pg.locator('.ingqty').nth(0).fill('300')
    await add_food(pg, 'mayo', 'b:mayo')
    macs = await pg.locator('.ingmac').all_inner_texts()
    check(macs == ['140 kcal, 8 g protein', '447 kcal, 68.1 g protein', '94 kcal, 0.1 g protein'], f'sandwich lines {macs}')
    total = await pg.inner_text('#mb-total')
    check('681' in total and '76.2' in total, 'sandwich total is 681 kcal, 76.2 g protein')
    # unit switch keeps the amount of food
    await pg.locator('.ingunit').nth(0).select_option('oz'); await pg.wait_for_timeout(100)
    check(await pg.locator('.ingqty').nth(0).input_value() == '10.58', '300 g switches to 10.58 oz')
    await pg.locator('.ingunit').nth(0).select_option('g'); await pg.wait_for_timeout(100)
    check(await pg.locator('.ingqty').nth(0).input_value() == '300', 'and back to 300 g')
    # survives closing the app
    await pg.reload(); await pg.wait_for_timeout(800)
    check('681' in await pg.inner_text('#mb-total'), 'meal in progress survives a reload')
    # double tap logs once
    await pg.evaluate("const b=document.querySelector('[data-act=\"log\"]');b.click();b.click()")
    await pg.wait_for_timeout(800)
    db = await pg.evaluate(DB_DUMP)
    check(len(db['foodEntries']) == 1 and db['foodEntries'][0]['kcal'] == 681, 'logged once at 681 kcal')
    check(len(db['meals']) == 1, 'saved as a meal')
    check(db['foodEntries'][0].get('parts', [])[1:] == ['300 g Beef bottom round steak, raw', '1 tbsp Mayonnaise'], 'entry keeps what went in')
    # saved meal: quick add and change amount
    await pg.click('[data-act="mealadd"]'); await pg.wait_for_timeout(400)
    await pg.click('[data-act="meal"]'); await pg.wait_for_timeout(400)
    await pg.locator('.ingqty').nth(0).fill('150')
    check('457' in await pg.inner_text('#mb-total'), 'saved meal with 150 g steak is 457 kcal')
    await pg.click('[data-act="log"]'); await pg.wait_for_timeout(500)
    db = await pg.evaluate(DB_DUMP)
    check(sorted(e['kcal'] for e in db['foodEntries']) == [457, 681, 681], 'three entries logged')
    check(len(db['meals']) == 1, 'logging a changed amount does not change the saved meal')
    await app.close('sandwich')

async def t_label_food(app):
    pg = await app.open(hash='#/food/build')
    await pg.click('[data-act="add"]'); await pg.click('.sheet [data-act="label"]')
    await pg.fill('#ff-name', 'Bread'); await pg.fill('#ff-sname', 'slice'); await pg.fill('#ff-sg', '28')
    await pg.fill('#ff-kcal', '70'); await pg.fill('#ff-pro', '4')
    await pg.click('.sheet [data-act="save"]'); await pg.wait_for_timeout(300)
    await pg.locator('.ingqty').nth(0).fill('2')
    check(await pg.locator('.ingmac').nth(0).inner_text() == '140 kcal, 8 g protein', '2 slices from a label')
    await pg.locator('.ingunit').nth(0).select_option('g'); await pg.wait_for_timeout(100)
    check(await pg.locator('.ingqty').nth(0).input_value() == '56', '2 slices become 56 g')
    # no name with save ticked asks for a name
    await pg.click('[data-act="log"]'); await pg.wait_for_timeout(200)
    check(await pg.locator('#mb-namehint').count() == 1, 'asks for a name before saving')
    check(await pg.evaluate('location.hash') == '#/food/build', 'stays on the builder')
    await app.close('label food')

async def t_draft_and_help(app):
    pg = await app.open(when=WEDNESDAY, hash='#/food')
    await pg.click('[data-act="build"]'); await pg.wait_for_timeout(300)
    await pg.fill('#mb-name', 'Eggs')
    await add_food(pg, 'egg', 'b:egg')
    await pg.click('.helpbtn'); await pg.wait_for_timeout(400)
    await pg.click('a.back'); await pg.wait_for_timeout(400)
    check(await pg.evaluate('location.hash') == '#/food/build', 'help Back returns to the builder')
    await pg.click('#tabbar a[data-tab="food"]'); await pg.wait_for_timeout(400)
    check('Meal in progress' in await pg.inner_text('#app'), 'Food shows the meal in progress')
    await pg.clock.fast_forward(5 * 3600 * 1000)  # past midnight
    await pg.click('[data-act="resume"]'); await pg.wait_for_timeout(400)
    check(await pg.inner_text('[data-act="log"]') == 'Add to today', 'a meal finished after midnight goes to the new day')
    await app.close('draft and help')

async def t_report_card(app):
    pg = await app.open()
    await pg.evaluate(db_put('settings', [{'key': 'extraReport', 'value': True}]))
    rows = [{'date': f'2026-11-{d}', 'time': '12:00', 'name': 'x', 'kcal': 2000, 'protein': 200, 'carbs': 0, 'fat': 0}
            for d in range(23, 30)]
    await pg.evaluate(db_put('foodEntries', rows))
    await app.go('#/goal', 300); await app.go('#/today')
    check(await pg.locator('a[href="#/report"]').count() == 1, 'Sunday shows the report card on Today')
    await pg.click('a[href="#/report"]'); await pg.wait_for_timeout(500)
    text = await pg.inner_text('#app')
    check('Protein goal hit on 7 of 7 days.' in text and 'Food logged every day.' in text, 'report counts food and protein')
    check('45 out of 100' in text, f'grade is 45 with no workouts or weigh ins')
    await app.go('#/today')
    check(await pg.locator('a[href="#/report"]').count() == 0, 'card goes away once read')
    await app.close('report card')

async def t_report_midweek(app):
    pg = await app.open(when=WEDNESDAY)
    await pg.evaluate(db_put('settings', [{'key': 'extraReport', 'value': True}]))
    await app.go('#/report/2026-11-30')
    check('0 of 2 workouts done' in await pg.inner_text('#app'), 'midweek only counts workouts reached so far')
    seen = await pg.evaluate("""new Promise(r=>{const q=indexedDB.open('fitness-tracker');q.onsuccess=()=>{
      const g=q.result.transaction(['settings']).objectStore('settings').get('reportSeen');g.onsuccess=()=>r(g.result)}})""")
    check(seen is None, 'peeking at the running week does not hide the Sunday card')
    await app.close('report midweek')

async def t_broken_card_isolated(app):
    pg = await app.open()
    await pg.evaluate("window.__trackerFail = 'Today food card'")
    await app.pg.evaluate("location.hash = '#/goal'"); await pg.wait_for_timeout(300)
    await pg.evaluate("window.__trackerFail = 'Today food card'; location.hash = '#/today'")
    await pg.wait_for_timeout(700)
    text = await pg.inner_text('#app')
    check('MORNING WEIGH IN' in text.upper(), 'a broken card leaves the rest of Today working')
    check('Food today' not in text, 'the broken card is left out')
    log = json.loads(await pg.evaluate("localStorage.getItem('errorLog')") or '[]')
    check(len(log) == 1 and log[0]['where'] == 'Today food card', 'the problem is saved in the log')
    await app.go('#/settings')
    check('1 problem saved' in await pg.inner_text('#problems'), 'Settings shows the problem log')
    await pg.click('[data-act="clearlog"]'); await pg.wait_for_timeout(300)
    check('No problems saved' in await pg.inner_text('#problems'), 'Clear empties the log')
    check(not app.errors, 'no page errors with a broken card')
    await app.ctx.close()

async def t_backup_roundtrip(app):
    pg = await app.open()
    await pg.evaluate(db_put('meals', [{'id': 7, 'name': 'Rice bowl', 'sortOrder': 0, 'items': []}]))
    await pg.evaluate(db_put('foods', [{'id': 3, 'name': 'Bread', 'basis': 'serving', 'servingName': 'slice', 'kcal': 70, 'protein': 4, 'carbs': 12, 'fat': 1}]))
    await pg.evaluate(db_put('foodEntries', [{'date': '2026-11-29', 'time': '09:00', 'name': 'Oats', 'kcal': 500, 'protein': 20, 'carbs': 0, 'fat': 0}]))
    before = await pg.evaluate(DB_DUMP)
    backup = {'app': 'tracker', 'version': 1, 'exportedAt': '2026-11-29T10:00:00Z', 'stores': before}
    # Wipe a store, then import the backup through the real Settings button.
    await pg.evaluate("""new Promise(r=>{const q=indexedDB.open('fitness-tracker');q.onsuccess=()=>{
      const t=q.result.transaction(['meals'],'readwrite');t.objectStore('meals').clear();t.oncomplete=()=>r()}})""")
    await app.go('#/settings')
    await pg.set_input_files('#import', files=[{'name': 'b.json', 'mimeType': 'application/json',
                                                'buffer': json.dumps(backup).encode()}])
    await pg.wait_for_timeout(400)
    async with pg.expect_navigation():
        await pg.click('.sheet [data-act="go"]')
    await pg.wait_for_timeout(800)
    after = await pg.evaluate(DB_DUMP)
    check([m['name'] for m in after['meals']] == ['Rice bowl'], 'backup brings saved meals back')
    check([f['name'] for f in after['foods']] == ['Bread'], 'backup brings label foods back')
    check(len(after['foodEntries']) == 1, 'backup brings food entries back')
    await app.close('backup')

async def t_organize(app):
    pg = await app.open(when=WEDNESDAY, hash='#/workout')
    db = await pg.evaluate(DB_DUMP)
    legs = next(s for s in db['planSlots'] if s['id'] == 'wed_dbRdl')
    await pg.evaluate(db_put('planSlots', [{**legs, 'order': 99}]))  # as if it had just been added
    await app.go('#/workout/wed')
    await pg.click('[data-act="organize"]'); await pg.wait_for_timeout(300)
    await pg.click('.sheet [data-act="save"]'); await pg.wait_for_timeout(500)
    check('Romanian' in await pg.locator('#cards > *').first.inner_text(), 'organize moves legs to the top of the open workout')
    db = await pg.evaluate(DB_DUMP)
    wed = sorted((s for s in db['planSlots'] if s['day'] == 'wed'), key=lambda s: s['order'])
    check(len(wed) == 13 and wed[-1]['exerciseId'] == 'cableCrunch', 'organize keeps every exercise and ends on abs')
    await app.go('#/workout')
    check(await pg.locator('[data-act="organize"]').count() == 3, 'every day has an organize button')
    await pg.locator('[data-act="organize"]').nth(1).click(); await pg.wait_for_timeout(300)
    check('already in order' in await pg.inner_text('.sheet'), 'an organized day says so')
    await app.close('organize')

async def t_timed(app):
    pg = await app.open(when=WEDNESDAY, hash='#/workout')
    await pg.evaluate(db_put('settings', [{'key': 'timedV1', 'value': False}]))  # as on a phone that has not updated yet
    await pg.evaluate(db_put('exercises', [{'id': 'plank', 'name': 'Plank', 'kind': 'bodyweight', 'increment': 5, 'weightLadder': None, 'notes': ''}]))
    await pg.evaluate(db_put('planSlots', [{'id': 'wed_plank', 'day': 'wed', 'order': 50, 'exerciseId': 'plank', 'label': 'Plank', 'sets': 2,
        'repMin': 30, 'repMax': 60, 'amrap': False, 'partialsOnLastSet': False, 'defaultScheme': False, 'startWeight': None,
        'variants': None, 'notes': 'Seconds go in the reps field. Squeeze glutes'}]))
    await pg.reload(); await pg.wait_for_timeout(800)  # boot runs the update step
    await app.go('#/workout/wed')
    card = pg.locator('.ex[data-slot="wed_plank"]')
    text = await card.inner_text()
    check('2 x 30 to 60 sec' in text, 'plank card shows seconds in the scheme')
    check('SECONDS' in text.upper() and 'REPS' not in text.upper().replace('REPS THIS', ''), 'plank column says Seconds')
    check('Seconds go in the reps field' not in text, 'the old seconds in the reps note is removed')
    check(await card.locator('[data-f="reps"]').first.get_attribute('placeholder') == 'sec', 'plank box says sec')
    await card.locator('[data-f="reps"]').first.fill('45')
    await card.locator('[data-act="check"]').first.click(); await pg.wait_for_timeout(300)
    check((await pg.inner_text('#reptotal')).strip() == '0', 'plank seconds stay out of the rep total')
    db = await pg.evaluate(DB_DUMP)
    check(any(s['exerciseId'] == 'plank' and s['reps'] == 45 for s in db['sets']), 'plank saved as 45 seconds')
    check(next(e for e in db['exercises'] if e['id'] == 'plank').get('timed') is True, 'plank is marked timed')
    await app.close('timed')

async def t_seat(app):
    pg = await app.open(when=WEDNESDAY, hash='#/workout/wed')
    card = pg.locator('.card.ex').first
    slot = await card.get_attribute('data-slot')
    check(await card.locator('[data-seat]').count() == 0, 'seat box stays hidden until asked for')
    await card.locator('[data-act="seat"]').click(); await pg.wait_for_timeout(200)
    card = pg.locator(f'.ex[data-slot="{slot}"]')
    await card.locator('[data-seat]').fill('5'); await pg.wait_for_timeout(300)
    db = await pg.evaluate(DB_DUMP)
    ex_id = next(x['exerciseId'] for x in db['planSlots'] if x['id'] == slot)
    check(next(e for e in db['exercises'] if e['id'] == ex_id).get('seat') == '5', 'seat setting saves on the exercise')
    await pg.reload(); await pg.wait_for_timeout(800)
    card = pg.locator(f'.ex[data-slot="{slot}"]')
    check(await card.locator('[data-seat]').input_value() == '5', 'seat setting is still there after reopening')
    check(await card.locator('[data-act="seat"]').count() == 0, 'the + seat button goes away once a seat is saved')
    await app.close('seat')

def _session(id, date, day, ws, finished=True):
    return {'id': id, 'date': date, 'day': day, 'weekStart': ws, 'startedAt': 1, 'finishedAt': 2 if finished else None,
            'notes': '', 'exerciseNotes': {}}

def _sets(sid, slot, ex, weight, reps, start_id):
    return [{'id': start_id + i, 'sessionId': sid, 'slotId': slot, 'exerciseId': ex, 'setNumber': i + 1, 'weight': weight,
             'reps': r, 'partials': None, 'completed': True, 'failure': r is None} for i, r in enumerate(reps)]

async def t_targets(app):
    pg = await app.open(when=WEDNESDAY, hash='#/today')
    await pg.evaluate(db_put('settings', [{'key': 'baselineWeek', 'value': '2026-11-02'}]))
    await pg.evaluate(db_put('sessions', [_session(901, '2026-11-16', 'mon', '2026-11-16'),
                                          _session(902, '2026-11-23', 'mon', '2026-11-23'),
                                          _session(903, '2026-11-18', 'wed', '2026-11-16'),
                                          _session(904, '2026-11-25', 'wed', '2026-11-23')]))
    rows = (_sets(901, 'mon_dips', 'dips', None, [15, 10, 7], 9000) + _sets(902, 'mon_dips', 'dips', None, [14, None], 9010)
            + _sets(901, 'mon_ohCableTriExt', 'ohCableTriExt', 38.5, [11, 9, 8], 9020)
            + _sets(902, 'mon_ohCableTriExt', 'ohCableTriExt', 38.5, [10, 9, 8], 9030)
            + _sets(903, 'wed_cableCurl', 'cableCurl', 38.5, [11, 9, 7], 9040)
            + _sets(904, 'wed_cableCurl', 'cableCurl', 38.5, [12, 11, 8], 9050))
    await pg.evaluate(db_put('sets', rows))
    # Reverse curl: done two weeks ago at 17 reps, missed last week, and the range is now 12 to 15.
    await pg.evaluate(db_put('sets', _sets(901, 'mon_reverseCurl', 'reverseCurl', 30, [17, 17, 17], 9060)))
    await pg.evaluate(db_put('weeklyTargets', [{'id': 9070, 'weekStart': '2026-11-23', 'slotId': 'mon_reverseCurl', 'exerciseId': 'reverseCurl',
        'overridden': False, 'targetWeight': 30, 'targetReps': [18, 18, 18], 'totalRepGoal': 54, 'suggestion': None, 'note': ''}]))
    db = await pg.evaluate(DB_DUMP)
    slot = next(x for x in db['planSlots'] if x['id'] == 'mon_reverseCurl')
    await pg.evaluate(db_put('planSlots', [{**slot, 'repMax': 15}]))
    await app.go('#/workout/mon')
    rc = await pg.locator('.ex[data-slot="mon_reverseCurl"] .tgt').inner_text()
    check('35 lb' in rc, f'a missed week follows the new rep range instead of copying the old target ({rc})')
    dips = await pg.locator('.ex[data-slot="mon_dips"] .tgt').inner_text()
    check('15 / 11 / 7' in dips, f'a lost set is filled from the session before, not the set before it ({dips})')
    tri = await pg.locator('.ex[data-slot="mon_ohCableTriExt"]').inner_text()
    db = await pg.evaluate(DB_DUMP)
    tgt = {t['slotId']: t for t in db['weeklyTargets'] if t['weekStart'] == '2026-11-30'}
    check('Stalled' in (tgt['mon_ohCableTriExt'].get('note') or ''), 'flat reps under the range still show Stalled')
    check('Stalled' not in (tgt['wed_cableCurl'].get('note') or ''), 'reps going up under the range is not called Stalled')
    # F lit by default on AMRAP dips, reps empty: the check logs the target reps, not a reps lost set.
    card = pg.locator('.ex[data-slot="mon_dips"]')
    await card.locator('[data-act="check"]').first.click(); await pg.wait_for_timeout(300)
    db = await pg.evaluate(DB_DUMP)
    mine = [x for x in db['sets'] if x['slotId'] == 'mon_dips' and x['sessionId'] not in (901, 902) and x['completed']]
    check(len(mine) == 1 and mine[0]['reps'] == 15 and mine[0]['failure'], f'F with empty reps logs the target reps and keeps F ({mine})')
    await app.close('targets')

async def t_scorecard_unfinished(app):
    pg = await app.open(when=WEDNESDAY, hash='#/today')
    plan = {'startDate': '2026-11-30', 'startWeight': 155.2, 'targetWeight': 161.5, 'deadline': '2027-06-20', 'pace': 'steady',
            'maintenance': 2450, 'protein': 155, 'stairSessions': 0, 'stairMinutes': 30, 'holdStairSessions': 2,
            'kcalPerStairMin': 9, 'floorKcal': 1900, 'createdAt': '2026-11-23', 'maintHistory': [], 'goalType': 'bulk',
            'name': 'Lean build', 'cardioLabel': 'Stair master'}
    await pg.evaluate(db_put('settings', [{'key': 'goalPlan', 'value': plan}, {'key': 'baselineWeek', 'value': '2026-11-02'}]))
    await pg.evaluate(db_put('sessions', [_session(911, '2026-11-30', 'mon', '2026-11-30', finished=False)]))
    await pg.evaluate(db_put('sets', _sets(911, 'mon_legPress', 'legPress', 130, [12], 9100)))
    await app.go('#/goal')
    body = await pg.inner_text('body')
    check('Lifting sessions' in body and '1 of' in body.split('Lifting sessions', 1)[1][:20],
          'a workout with logged sets counts even without Finish')
    await app.close('scorecard')

async def t_check_updates(app):
    pg = await app.open(when=WEDNESDAY, hash='#/settings')
    check(await pg.locator('[data-act="checkupdate"]').count() == 1, 'Settings has a Check for updates button')
    before = await pg.inner_text('#updstatus')
    await pg.click('[data-act="checkupdate"]'); await pg.wait_for_timeout(500)
    after = await pg.inner_text('#updstatus')
    check(after and after != before, f'checking for updates says what happened ({after})')
    check(await pg.inner_text('[data-act="checkupdate"]') == 'Check for updates', 'the button is ready again after checking')
    await app.close('check updates')

async def t_same_machine(app):
    # Plate loaded and machine chest press are one machine: Friday shares Wednesday's history and weight.
    pg = await app.open(when=WEDNESDAY, hash='#/today')
    db = await pg.evaluate(DB_DUMP)
    check(not any(e['id'] == 'machineChestPress' for e in db['exercises']), 'the second chest press name is merged away')
    fri = next(x for x in db['planSlots'] if x['id'] == 'fri_machineChestPress')
    check(fri['exerciseId'] == 'chestPressA' and fri['label'] == 'Plate loaded chest press', 'Friday chest press uses the same exercise as Wednesday')
    # Old data logged under the second name moves over too.
    await pg.evaluate(db_put('exercises', [{'id': 'machineChestPress', 'name': 'Machine chest press', 'kind': 'weighted', 'increment': 10, 'weightLadder': None, 'notes': ''}]))
    await pg.evaluate(db_put('planSlots', [{**fri, 'exerciseId': 'machineChestPress', 'label': 'Machine chest press'}]))
    await pg.evaluate(db_put('settings', [{'key': 'merge_chestPress_v1', 'value': False}, {'key': 'baselineWeek', 'value': '2026-11-02'}]))
    await pg.evaluate(db_put('sessions', [_session(951, '2026-11-20', 'fri', '2026-11-16')]))
    await pg.evaluate(db_put('sets', _sets(951, 'fri_machineChestPress', 'machineChestPress', 90, [13, 9], 9500)))
    await pg.reload(); await pg.wait_for_timeout(800)
    db = await pg.evaluate(DB_DUMP)
    check(all(s['exerciseId'] == 'chestPressA' for s in db['sets'] if s['slotId'] == 'fri_machineChestPress'), 'old Friday sets move to the shared chest press')
    check(next(x for x in db['planSlots'] if x['id'] == 'fri_machineChestPress')['exerciseId'] == 'chestPressA', 'Friday is connected after the merge')
    # Cable row is one machine too. The crunch pair only exists on Mahi's phone, so it is checked the same way.
    check(not any(e['id'] == 'cableMachineRow' for e in db['exercises']), 'the second cable row name is merged away')
    check(next(x for x in db['planSlots'] if x['id'] == 'fri_cableMachineRow')['exerciseId'] == 'seatedCableRow', 'Friday cable row uses the same exercise as Wednesday')
    await pg.evaluate(db_put('exercises', [{'id': 'abs_crunch_machine_o0oj', 'name': 'ABS crunch machine', 'kind': 'weighted', 'increment': 10, 'weightLadder': None, 'notes': ''},
                                           {'id': 'machine_crunch_hs5j', 'name': 'Machine Crunch', 'kind': 'weighted', 'increment': 5, 'weightLadder': None, 'notes': ''}]))
    await pg.evaluate(db_put('planSlots', [{**fri, 'id': 'wed_machine_crunch_hs5j', 'day': 'wed', 'exerciseId': 'machine_crunch_hs5j', 'label': 'Machine Crunch', 'order': 20}]))
    await pg.evaluate(db_put('settings', [{'key': 'merge_crunch_v1', 'value': False}]))
    await pg.reload(); await pg.wait_for_timeout(800)
    db = await pg.evaluate(DB_DUMP)
    check(next(x for x in db['planSlots'] if x['id'] == 'wed_machine_crunch_hs5j')['exerciseId'] == 'abs_crunch_machine_o0oj', 'Wednesday crunch joins the other crunch days')
    await app.close('same machine')
    # Friday of the same week starts at the weight from Wednesday (105), read with Wednesday's 6 to 10 range.
    pg = await app.open(when=datetime.datetime(2026, 12, 4, 18, 0), hash='#/today')
    await pg.evaluate(db_put('settings', [{'key': 'baselineWeek', 'value': '2026-11-02'}]))
    await pg.evaluate(db_put('sessions', [_session(961, '2026-12-02', 'wed', '2026-11-30')]))
    await pg.evaluate(db_put('sets', _sets(961, 'wed_chestPressA', 'chestPressA', 100, [10], 9600)
                             + [{**r, 'setNumber': r['setNumber'] + 1} for r in _sets(961, 'wed_chestPressA', 'chestPressA', 105, [7, 7], 9610)]))
    await app.go('#/workout/fri', 900)
    card = pg.locator('.ex[data-slot="fri_machineChestPress"]')
    w = await card.locator('[data-f="weight"]').first.input_value()
    check(w == '105', f'Friday chest press starts at Wednesday weight ({w})')
    txt = await card.inner_text()
    check('Target: 105 lb' in txt, 'Friday target shows the weight from Wednesday even without Finish')
    await app.close('same machine week')

async def t_sides(app):
    # Lateral raise logs left and right. The weaker side is the set's reps.
    pg = await app.open(when=WEDNESDAY, hash='#/workout/wed')
    card = pg.locator('.ex[data-slot="wed_lateralRaise"]')
    check(await card.locator('[data-f="repsL"]').count() > 0 and await card.locator('[data-f="reps"]').count() == 0, 'lateral raise has left and right boxes')
    await card.locator('[data-f="weight"]').first.fill('7.5')
    await card.locator('[data-f="repsL"]').first.fill('9')
    await card.locator('[data-f="repsR"]').first.fill('8')
    await card.locator('[data-act="check"]').first.click(); await pg.wait_for_timeout(300)
    card = pg.locator('.ex[data-slot="wed_lateralRaise"]')
    await card.locator('[data-f="weight"]').nth(1).fill('7.5')
    await card.locator('[data-f="repsL"]').nth(1).fill('7')
    await card.locator('[data-act="check"]').nth(1).click(); await pg.wait_for_timeout(300)
    db = await pg.evaluate(DB_DUMP)
    rows = sorted([x for x in db['sets'] if x['slotId'] == 'wed_lateralRaise' and x['completed']], key=lambda x: x['setNumber'])
    check(len(rows) == 2 and rows[0]['reps'] == 8 and rows[0]['repsL'] == 9 and rows[0]['repsR'] == 8, 'left 9 right 8 saves 8 reps with both sides kept')
    check(len(rows) == 2 and rows[1]['repsL'] == 7 and rows[1]['repsR'] == 7 and rows[1]['reps'] == 7, 'one side typed counts for both sides')
    check(not any(x.get('repsL') for x in db['sets'] if x['exerciseId'] != 'lateralRaise' and x['completed']), 'two arm lifts are unchanged')
    await app.close('left and right')

TESTS = [t_sides, t_same_machine, t_check_updates, t_targets, t_scorecard_unfinished, t_seat, t_timed, t_organize, t_every_screen_loads, t_sandwich, t_label_food, t_draft_and_help, t_report_card,
         t_report_midweek, t_broken_card_isolated, t_backup_roundtrip]

async def main():
    srv, url = serve()
    async with async_playwright() as p:
        browser = await p.chromium.launch()
        for t in TESTS:
            print(t.__name__)
            try:
                await t(App(browser, url))
            except Exception as e:  # a crash in a test is a failure, not a stop
                check(False, f'{t.__name__} crashed: {str(e).splitlines()[0]}')
        await browser.close()
    srv.shutdown()
    print(f'\n{len(failures)} failed' if failures else '\nAll checks passed')
    sys.exit(1 if failures else 0)

if __name__ == '__main__':
    asyncio.run(main())
