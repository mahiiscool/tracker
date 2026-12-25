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
    # Cable row is one machine too. The two crunch machines are different, so they must stay apart,
    # and a phone where v46 joined them gets them split again.
    check(not any(e['id'] == 'cableMachineRow' for e in db['exercises']), 'the second cable row name is merged away')
    check(next(x for x in db['planSlots'] if x['id'] == 'fri_cableMachineRow')['exerciseId'] == 'seatedCableRow', 'Friday cable row uses the same exercise as Wednesday')
    abs_ = {'id': 'abs_crunch_machine_o0oj', 'name': 'ABS crunch machine', 'kind': 'weighted', 'increment': 10, 'weightLadder': None, 'notes': ''}
    slot = {**fri, 'sets': 2, 'repMin': 8, 'repMax': 12, 'exerciseId': abs_['id'], 'label': abs_['name'], 'startWeight': 30}
    await pg.evaluate(db_put('exercises', [abs_]))
    await pg.evaluate(db_put('planSlots', [{**slot, 'id': 'wed_machine_crunch_hs5j', 'day': 'wed', 'order': 20, 'startWeight': 60},
                                           {**slot, 'id': 'fri_abs_crunch_machine_o0oj', 'day': 'fri', 'order': 20}]))
    await pg.evaluate(db_put('sessions', [_session(952, '2026-11-25', 'wed', '2026-11-23'), _session(953, '2026-11-27', 'fri', '2026-11-23')]))
    await pg.evaluate(db_put('sets', _sets(952, 'wed_machine_crunch_hs5j', abs_['id'], 60, [11, 10], 9520)
                             + _sets(953, 'fri_abs_crunch_machine_o0oj', abs_['id'], 30, [9, 8], 9530)))
    await pg.evaluate(db_put('settings', [{'key': 'baselineWeek', 'value': '2026-11-02'}, {'key': 'merge_crunch_v1', 'value': True},
                                          {'key': 'splitCrunchV1', 'value': False}]))
    ws = datetime.date.fromisoformat(await pg.evaluate("(()=>{const d=new Date();d.setDate(d.getDate()-(d.getDay()+6)%7);return d.toLocaleDateString('en-CA')})()")).isoformat()
    await pg.evaluate(db_put('weeklyTargets', [{**_target(9520, 'wed_machine_crunch_hs5j', abs_['id'], 30, [10, 9]), 'weekStart': ws}]))
    await pg.reload(); await pg.wait_for_timeout(900)
    db = await pg.evaluate(DB_DUMP)
    check({x['weight']: x['exerciseId'] for x in db['sets'] if x['sessionId'] in (952, 953)} == {60: 'machine_crunch_hs5j', 30: abs_['id']},
          'the two crunch machines keep their own sets')
    check(next(x for x in db['planSlots'] if x['id'] == 'wed_machine_crunch_hs5j')['label'] == 'Machine Crunch', 'Wednesday shows its own crunch machine')
    t = (await _targets(pg, ws)).get('wed_machine_crunch_hs5j') or {}
    check(t.get('targetWeight') == 60, f'and its target is back at 60 ({t.get("targetWeight")})')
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

async def _slots(pg):
    return {x['id']: x for x in (await pg.evaluate(DB_DUMP))['planSlots']}

async def _targets(pg, ws='2026-11-30'):
    return {x['slotId']: x for x in (await pg.evaluate(DB_DUMP))['weeklyTargets'] if x['weekStart'] == ws}

FRIDAY = datetime.datetime(2026, 12, 4, 18, 0)

def _target(id, slot, ex, weight, reps, overridden=False):
    return {'id': id, 'weekStart': '2026-11-30', 'slotId': slot, 'exerciseId': ex, 'overridden': overridden, 'targetWeight': weight,
            'targetReps': reps, 'totalRepGoal': sum(reps), 'suggestion': None, 'note': ''}

async def t_other_day_reps(app):
    # Friday's target was built for 90 lb. Wednesday was 105 for 7 and 7, so Friday must not ask for 105 x 12.
    pg = await app.open(when=FRIDAY, hash='#/privacy')
    await pg.evaluate(db_put('settings', [{'key': 'baselineWeek', 'value': '2026-11-02'}]))
    await pg.evaluate(db_put('weeklyTargets', [_target(9700, 'fri_machineChestPress', 'chestPressA', 90, [12, 12, 11]),
                                               _target(9701, 'fri_lateralRaise', 'lateralRaise', 12, [15, 15, 15], True),
                                               _target(9702, 'mon_hammerCurl', 'hammerCurl', 25, [10, 10, 10])]))
    await pg.evaluate(db_put('sessions', [_session(971, '2026-12-02', 'wed', '2026-11-30', finished=False)]))
    await pg.evaluate(db_put('sets', _sets(971, 'wed_chestPressA', 'chestPressA', 105, [7, 7, 6], 9700)
                             + _sets(971, 'wed_lateralRaise', 'lateralRaise', 7.5, [8, 8], 9710)))
    await app.go('#/workout/fri', 900)
    t = await _targets(pg)
    check(t['fri_machineChestPress']['targetWeight'] == 105 and t['fri_machineChestPress']['targetReps'] == [8, 8, 7],
          f"a target moved to another day's weight gets reps for that weight ({t['fri_machineChestPress']['targetReps']})")
    card = pg.locator('.ex[data-slot="fri_lateralRaise"]')
    check(await card.locator('[data-f="weight"]').first.input_value() == '12', 'a target typed by hand fills the boxes too')
    await app.close('other day reps')

async def t_finish_sync(app):
    # Finish on Friday: Monday is already done, so its target stays. A hand edit on Wednesday stays too.
    pg = await app.open(when=FRIDAY, hash='#/privacy')
    await pg.evaluate(db_put('settings', [{'key': 'baselineWeek', 'value': '2026-11-02'}]))
    await pg.evaluate(db_put('weeklyTargets', [_target(9800, 'mon_wristCurl', 'wristCurl', 15, [14, 14, 14]),
                                               _target(9801, 'wed_wristCurl', 'wristCurl', 16, [14, 14], True),
                                               _target(9802, 'fri_wristCurl', 'wristCurl', 15, [14, 14])]))
    await pg.evaluate(db_put('sessions', [_session(981, '2026-11-30', 'mon', '2026-11-30')]))
    await pg.evaluate(db_put('sets', _sets(981, 'mon_wristCurl', 'wristCurl', 15, [13, 13, 13], 9800)))
    await app.go('#/workout/fri', 900)
    card = pg.locator('.ex[data-slot="fri_wristCurl"]')
    await card.locator('[data-f="weight"]').first.fill('20')
    await card.locator('[data-f="reps"]').first.fill('12')
    await card.locator('[data-act="check"]').first.click(); await pg.wait_for_timeout(200)
    # A second set typed but never checked, and a left and right set too.
    card = pg.locator('.ex[data-slot="fri_wristCurl"]')
    await card.locator('[data-f="weight"]').nth(1).fill('20'); await card.locator('[data-f="reps"]').nth(1).fill('11')
    lat = pg.locator('.ex[data-slot="fri_lateralRaise"]')
    await lat.locator('[data-f="weight"]').first.fill('10'); await lat.locator('[data-f="repsL"]').first.fill('9')
    await pg.wait_for_timeout(200)
    asked = []
    async def yes(d):
        asked.append(d.message); await d.accept()
    pg.on('dialog', yes)
    await pg.clock.fast_forward(9 * 3600 * 1000)
    await pg.click('[data-act="finish"]'); await pg.wait_for_timeout(700)
    t = await _targets(pg)
    check(t['mon_wristCurl']['targetWeight'] == 15, 'finishing Friday does not rewrite the goal of a day already done')
    check(t['wed_wristCurl']['targetWeight'] == 16, 'finishing Friday keeps a target typed by hand')
    check(any('typed reps for 2 sets' in m for m in asked), f'Finish asks about sets typed but not checked ({asked})')
    db = await pg.evaluate(DB_DUMP)
    got = sorted(x['reps'] for x in db['sets'] if x['slotId'] in ('fri_wristCurl', 'fri_lateralRaise') and x['completed'])
    check(got == [9, 11, 12], f'and logs them ({got})')
    check('540' not in await pg.inner_text('.stats'), 'tapping Finish hours later does not count as workout time')
    await app.close('finish sync')

async def t_opened_early(app):
    # Friday was opened on Monday just to look. Wednesday changed the weight. Friday's empty boxes must follow.
    pg = await app.open(when=FRIDAY, hash='#/privacy')
    await pg.evaluate(db_put('settings', [{'key': 'baselineWeek', 'value': '2026-11-02'}]))
    await pg.evaluate(db_put('sessions', [_session(991, '2026-11-30', 'fri', '2026-11-30', finished=False),
                                          _session(992, '2026-12-02', 'wed', '2026-11-30')]))
    stale = [{**r, 'reps': None, 'completed': False, 'failure': False} for r in _sets(991, 'fri_machineChestPress', 'chestPressA', 90, [1, 1, 1], 9900)]
    await pg.evaluate(db_put('sets', stale + _sets(992, 'wed_chestPressA', 'chestPressA', 105, [7, 7, 7], 9910)))
    await app.go('#/workout/fri', 900)
    card = pg.locator('.ex[data-slot="fri_machineChestPress"]')
    w = [await x.input_value() for x in await card.locator('[data-f="weight"]').all()]
    check(w == ['105', '105', '105'], f'boxes filled in early follow the new target ({w})')
    # A weight you typed yourself is kept.
    await card.locator('[data-f="weight"]').first.fill('95'); await pg.wait_for_timeout(200)
    await app.go('#/today'); await app.go('#/workout/fri', 900)
    w = await pg.locator('.ex[data-slot="fri_machineChestPress"] [data-f="weight"]').first.input_value()
    check(w == '95', f'a weight you typed stays ({w})')
    await app.close('opened early')

async def t_set_numbers(app):
    # Finish with set 1 skipped, then reopen: numbers must be 1, 2, 3 and never 2, 2, 3.
    pg = await app.open(when=WEDNESDAY, hash='#/privacy')
    await pg.evaluate(db_put('settings', [{'key': 'baselineWeek', 'value': '2026-11-02'}, {'key': 'setNumbersV2', 'value': False}]))
    await pg.evaluate(db_put('sessions', [_session(995, '2026-12-02', 'wed', '2026-11-30'), _session(996, '2026-11-25', 'wed', '2026-11-23')]))
    one = [{**_sets(995, 'wed_cableCurl', 'cableCurl', 44, [8], 9950)[0], 'setNumber': 2}]
    dup = [{**r, 'setNumber': n} for r, n in zip(_sets(996, 'wed_cableCurl', 'cableCurl', 44, [8, 9, 4], 9960), [2, 2, 3])]
    await pg.evaluate(db_put('sets', one + dup))
    await pg.reload(); await pg.wait_for_timeout(700)
    db = await pg.evaluate(DB_DUMP)
    old = sorted(((x['setNumber'], x['reps']) for x in db['sets'] if x['sessionId'] == 996))
    check(old == [(1, 8), (2, 9), (3, 4)], f'old doubled set numbers are repaired ({old})')
    await app.go('#/workout/wed')
    await pg.click('[data-act="reopen"]'); await pg.wait_for_timeout(600)
    nums = await pg.locator('.ex[data-slot="wed_cableCurl"] .setnum').all_inner_texts()
    check(nums == ['1', '2', '3'], f'reopening fills the missing set number ({nums})')
    await app.close('set numbers')

async def t_plan_edit(app):
    # Wednesday is 6 to 10 and Friday is 8 to 12 on the same machine. Saving a seat must not change Friday.
    pg = await app.open(when=WEDNESDAY, hash='#/privacy')
    await pg.evaluate(db_put('settings', [{'key': 'baselineWeek', 'value': '2026-11-02'}]))
    s = await _slots(pg)
    await pg.evaluate(db_put('planSlots', [{**s['fri_machineChestPress'], 'repMin': 8, 'repMax': 12}]))
    await app.go('#/workout'); await app.go('#/settings')
    before = (await _targets(pg))['wed_chestPressA']['targetReps']
    await pg.click('[data-act="edit"][data-slot="wed_chestPressA"]')
    await pg.fill('#e-seat', '5'); await pg.click('.sheet [data-act="save"]'); await pg.wait_for_timeout(500)
    s = await _slots(pg)
    check((s['fri_machineChestPress']['repMin'], s['fri_machineChestPress']['repMax']) == (8, 12), 'saving a seat keeps the other day\'s rep range')
    await pg.click('[data-act="edit"][data-slot="wed_chestPressA"]')
    await pg.fill('#e-sets', '2'); await pg.click('.sheet [data-act="save"]'); await pg.wait_for_timeout(500)
    after = (await _targets(pg))['wed_chestPressA']['targetReps']
    check(len(before) == 3 and len(after) == 2, f'changing the sets changes this week\'s target ({before} to {after})')
    await app.close('plan edit')

async def t_goal_numbers(app):
    pg = await app.open(when=WEDNESDAY, hash='#/privacy')
    plan = {'startDate': '2026-11-23', 'startWeight': 155.2, 'targetWeight': 161.5, 'deadline': '2027-06-20', 'pace': 'steady',
            'maintenance': 2450, 'protein': 155, 'stairSessions': 0, 'stairMinutes': 30, 'holdStairSessions': 2, 'kcalPerStairMin': 9,
            'floorKcal': 1900, 'createdAt': '2026-11-23', 'maintHistory': [], 'goalType': 'bulk', 'name': 'Lean build',
            'cardioLabel': 'Stair master', 'customChecked': True, 'custom': {'kcal': 2400, 'protein': 155, 'since': '2026-11-26'}}
    await pg.evaluate(db_put('settings', [{'key': 'goalPlan', 'value': plan}, {'key': 'baselineWeek', 'value': '2026-11-02'}]))
    await pg.evaluate(db_put('nutritionTargets', [
        {'id': 50, 'effectiveDate': '2026-11-10', 'kcal': 1800, 'protein': 160, 'fat': 54, 'carbs': 173, 'reason': 'Goal plan week 1'},
        {'id': 51, 'effectiveDate': '2026-11-26', 'kcal': 2400, 'protein': 155, 'fat': 72, 'carbs': 283, 'reason': 'Manual change'}]))
    await pg.evaluate(db_put('sessions', [{**_session(921, '2026-12-02', 'wed', '2026-11-30'), 'comboDays': ['mon', 'wed'], 'comboSlotIds': []}]))
    await pg.evaluate(db_put('sets', _sets(921, 'wed_cableCurl', 'cableCurl', 44, [10], 9210)))
    await app.go('#/goal')
    kcal = await pg.evaluate("[...document.querySelectorAll('.wkrow')].slice(0,4).map(r=>r.children[3].textContent)")
    check(kcal == ['2400'] * 4, f'the week table shows the calories really set, not an old plan ({kcal})')
    body = await pg.inner_text('body')
    check('2 of 3' in body.split('Lifting sessions', 1)[1][:20], 'a combined workout counts for both days')
    await app.go('#/settings')
    check(await pg.locator('[data-act="recalc"]').count() == 0, 'no recalculate button that the goal plan would undo')
    await app.close('goal numbers')

async def t_rep_goal_no_seconds(app):
    pg = await app.open(when=WEDNESDAY, hash='#/privacy')
    await pg.evaluate(db_put('settings', [{'key': 'baselineWeek', 'value': '2026-11-02'}]))
    await pg.evaluate(db_put('exercises', [{'id': 'plank', 'name': 'Plank', 'kind': 'bodyweight', 'increment': 5, 'weightLadder': None, 'notes': '', 'timed': True}]))
    s = await _slots(pg)
    await pg.evaluate(db_put('planSlots', [{**s['wed_cableCurl'], 'id': 'wed_plank', 'exerciseId': 'plank', 'label': 'Plank', 'sets': 2, 'startWeight': None}]))
    await pg.evaluate(db_put('weeklyTargets', [_target(9300, 'wed_plank', 'plank', None, [5000, 5000])]))
    await app.go('#/workout')
    db = await pg.evaluate(DB_DUMP)
    want = sum(t['totalRepGoal'] or 0 for t in db['weeklyTargets'] if t['weekStart'] == '2026-11-30' and t['slotId'] != 'wed_plank' and '@edge' not in t['slotId'])
    check(f'{want} rep goal' in await pg.inner_text('#app'), 'plank seconds stay out of the weekly rep goal')
    await app.go('#/today')
    check(f'Week goal {want} reps' in await pg.inner_text('#app'), 'and out of the goal on Today')
    await app.close('rep goal')

async def t_food_polish(app):
    pg = await app.open(when=WEDNESDAY, hash='#/food')
    await pg.fill('#q-kcal', '700'); await pg.fill('#q-pro', '170')
    await pg.check('#q-preset'); await pg.click('[data-act="quick"]'); await pg.wait_for_timeout(300)
    db = await pg.evaluate(DB_DUMP)
    check(not db['foodEntries'], 'Save as preset with no name asks for the name')
    await pg.fill('#q-name', 'Shake')
    await pg.evaluate("const b=document.querySelector('[data-act=\"quick\"]');b.click();b.click()"); await pg.wait_for_timeout(400)
    db = await pg.evaluate(DB_DUMP)
    check(len(db['foodEntries']) == 1 and any(p['name'] == 'Shake' for p in db['foodPresets']), 'a double tap on Add logs once')
    check(await pg.locator('.ringbox').nth(1).locator('.low').count() == 0, 'going past the protein goal is not a warning')
    await pg.click('[data-act="prev"]'); await pg.wait_for_timeout(300)
    await pg.click('#tabbar a[data-tab="today"]'); await pg.wait_for_timeout(500)
    await pg.click('#tabbar a[data-tab="food"]'); await pg.wait_for_timeout(500)
    check('Today' in await pg.inner_text('.datebar'), 'coming back to Food starts on today')
    await app.close('food polish')

async def t_slow_network(app):
    # The update list is slow. The screen must not jump to the top or put the card on another tab.
    pg = await app.open(when=WEDNESDAY, hash='#/privacy')
    async def slow(route):
        await asyncio.sleep(1.2)
        try: await route.continue_()
        except Exception: pass
    await pg.route('**/changelog.json', slow)
    await pg.reload(); await pg.wait_for_timeout(500)
    await pg.evaluate("location.hash='#/today'"); await pg.wait_for_timeout(500)
    await pg.evaluate("window.scrollTo(0, 300)"); await pg.wait_for_timeout(1500)
    check(await pg.evaluate("window.scrollY") > 100, 'the page does not jump to the top when the update list loads')
    await pg.reload(); await pg.wait_for_timeout(400)
    await pg.evaluate("location.hash='#/weight'"); await pg.wait_for_timeout(1700)
    check(await pg.inner_text('h1') == 'Weight' and await pg.locator('#whatsnew').count() == 0, 'the update card stays off other tabs')
    # Two tabs tapped fast: the last one wins.
    for _ in range(3):
        await pg.evaluate("location.hash='#/goal'"); await pg.evaluate("location.hash='#/weight'"); await pg.wait_for_timeout(400)
        check(await pg.inner_text('h1') == 'Weight', 'the last tab tapped is the one shown')
    await app.close('slow network')

async def t_sides_old_sets(app):
    # A set logged before left and right was on shows its reps in both boxes, and editing one side works.
    pg = await app.open(when=WEDNESDAY, hash='#/privacy')
    await pg.evaluate(db_put('sessions', [_session(931, '2026-12-02', 'wed', '2026-11-30', finished=False)]))
    await pg.evaluate(db_put('sets', _sets(931, 'wed_lateralRaise', 'lateralRaise', 7.5, [8], 9310)))
    await app.go('#/workout/wed')
    card = pg.locator('.ex[data-slot="wed_lateralRaise"]')
    check(await card.locator('[data-f="repsL"]').first.input_value() == '8', 'an older set shows its reps on both sides')
    await card.locator('[data-f="repsR"]').first.fill('6'); await pg.wait_for_timeout(300)
    row = next(x for x in (await pg.evaluate(DB_DUMP))['sets'] if x['id'] == 9310)
    check((row['repsL'], row['repsR'], row['reps']) == (8, 6, 6), 'editing one side of it updates the reps')
    await app.close('older sides')

async def t_sides_button(app):
    # Every exercise has a button that turns left and right on or off, without losing anything typed or logged.
    pg = await app.open(when=WEDNESDAY, hash='#/workout/wed')
    n = await pg.locator('.card.ex').count()
    check(n > 0 and await pg.locator('.card.ex [data-act="sides"]').count() == n, f'all {n} exercises have the left and right button')
    card = pg.locator('.ex[data-slot="wed_cableCurl"]')
    btn = card.locator('[data-act="sides"]')
    saved = lambda db: sorted([x for x in db['sets'] if x['slotId'] == 'wed_cableCurl'], key=lambda x: x['setNumber'])
    await card.locator('[data-f="weight"]').first.fill('44'); await card.locator('[data-f="reps"]').first.fill('10')
    await card.locator('[data-act="check"]').first.click(); await pg.wait_for_timeout(300)
    await card.locator('[data-f="reps"]').nth(1).fill('9'); await pg.wait_for_timeout(200)
    await btn.click(); await pg.wait_for_timeout(450)
    check(await btn.get_attribute('aria-pressed') == 'true', 'the button lights up when it is on')
    L, R = card.locator('[data-f="repsL"]'), card.locator('[data-f="repsR"]')
    check([await L.nth(0).input_value(), await R.nth(0).input_value()] == ['10', '10'], 'a logged set keeps its reps')
    check([await L.nth(1).input_value(), await R.nth(1).input_value()] == ['9', '9'], 'reps typed but not checked are kept')
    await R.nth(1).fill('7'); await card.locator('[data-act="check"]').nth(1).click(); await pg.wait_for_timeout(300)
    r = saved(await pg.evaluate(DB_DUMP))[1]
    check((r['repsL'], r['repsR'], r['reps']) == (9, 7, 7), 'left 9 right 7 saves with the weaker side counting')
    await btn.click(); await pg.wait_for_timeout(450)
    check(await card.locator('[data-f="reps"]').nth(1).input_value() == '7', 'turned off it shows one box with the weaker side')
    r = saved(await pg.evaluate(DB_DUMP))[1]
    check((r['repsL'], r['repsR']) == (9, 7), 'turning it off does not erase the logged sides')
    await btn.click(); await pg.wait_for_timeout(450)
    await pg.reload(); await pg.wait_for_timeout(900)
    check(await btn.get_attribute('aria-pressed') == 'true' and await L.nth(1).input_value() == '9', 'it stays on after the app is reopened')
    # A timed hold can be split too, and still counts as seconds.
    ex = next(x for x in (await pg.evaluate(DB_DUMP))['exercises'] if x['id'] == 'cableCurl')
    await pg.evaluate(db_put('exercises', [{**ex, 'timed': True}]))
    await pg.reload(); await pg.wait_for_timeout(900)
    check(await L.count() > 0 and 'LEFT / RIGHT SEC' in (await card.inner_text()).upper(), 'a timed hold logs left and right seconds')
    await app.close('left and right button')

async def t_fits_the_phone(app):
    pg = await app.open(WEDNESDAY)
    # With a week logged, every button under an exercise shows, Refresh target included.
    await pg.evaluate(db_put('settings', [{'key': 'baselineWeek', 'value': '2026-11-02'}]))
    await pg.evaluate(db_put('sessions', [_session(9400, '2026-11-23', 'mon', '2026-11-23')]))
    await pg.evaluate(db_put('sets', _sets(9400, 'mon_dips', 'dips', None, [8, 8, 8], 9400)))
    for day in ['mon', 'wed', 'fri']:
        await app.go(f'#/workout/{day}')
        over = await pg.evaluate("document.documentElement.scrollWidth - innerWidth")
        out = await pg.evaluate("[...document.querySelectorAll('.exfoot button')].filter(b => b.getBoundingClientRect().right > innerWidth).length")
        check(over <= 0 and out == 0, f'{day} workout fits the screen width ({over}px over, {out} buttons cut off)')
        # Again with left and right on for every exercise, which is the widest a card gets.
        for i in range(await pg.locator('[data-act="sides"]').count()):
            b = pg.locator('[data-act="sides"]').nth(i)
            if await b.get_attribute('aria-pressed') == 'false':
                await b.click(); await pg.wait_for_timeout(120)
        off = await pg.locator('[data-act="sides"][aria-pressed="false"]').count()
        out = await pg.evaluate("[...document.querySelectorAll('.card.ex button, .card.ex input')].filter(b => b.getBoundingClientRect().right > innerWidth).length")
        check(off == 0 and out == 0, f'{day} fits with left and right on for every exercise ({off} off, {out} cut off)')
    await app.close('fits the phone')

async def t_real_data(app):
    # Things a real backup showed: half logged days, a step size bigger than the jumps really used, old notes.
    pg = await app.open(when=WEDNESDAY, hash='#/privacy')
    s = await _slots(pg)
    ex = next(x for x in (await pg.evaluate(DB_DUMP))['exercises'] if x['id'] == 'chestPressA')
    await pg.evaluate(db_put('settings', [{'key': 'baselineWeek', 'value': '2026-11-02'}, {'key': 'stepsV1', 'value': False}]))
    await pg.evaluate(db_put('exercises', [{**ex, 'increment': 10}]))
    await pg.evaluate(db_put('planSlots', [{**s['wed_chestPressA'], 'repMin': 6, 'repMax': 10,
                                            'notes': 'Last time two 45 lb plates. Log the total plate weight loaded.'},
                                           {**s['wed_cableCurl'], 'notes': 'Superset with some gone lift'}]))
    await pg.evaluate(db_put('sessions', [_session(9500, '2026-11-18', 'wed', '2026-11-16'), _session(9501, '2026-11-25', 'wed', '2026-11-23')]))
    await pg.evaluate(db_put('sets', _sets(9500, 'wed_chestPressA', 'chestPressA', 100, [10, 8, 8], 9500)
                             + _sets(9501, 'wed_chestPressA', 'chestPressA', 105, [10, 8, 8], 9510)))
    await pg.evaluate(db_put('weeklyTargets', [_target(9500, 'wed_chestPressA', 'chestPressA', 115, [6, 6, 6])]))
    food = lambda i, d, k, p: {'id': i, 'date': d, 'time': '10:00', 'name': 'x', 'kcal': k, 'protein': p, 'carbs': 0, 'fat': 0, 'presetId': None}
    await pg.evaluate(db_put('foodEntries', [food(1, '2026-11-29', 270, 0), food(2, '2026-11-30', 2000, 150)]))
    await pg.reload(); await pg.wait_for_timeout(900)
    db = await pg.evaluate(DB_DUMP)
    check(next(x for x in db['exercises'] if x['id'] == 'chestPressA')['increment'] == 5, 'a step bigger than the jumps really used gets smaller')
    check((await _targets(pg))['wed_chestPressA']['targetWeight'] == 110, 'and this week moves up by the smaller step')
    await app.go('#/workout/wed')
    text = await pg.inner_text('#app')
    check('some gone lift' not in text and 'two 45 lb' not in text, 'old notes about lifts no longer there are gone')
    await app.go('#/progress'); await pg.click('#app button:has-text("Body")'); await pg.wait_for_timeout(400)
    check('CHECK INS' in (await pg.inner_text('#app')).upper(), 'the Body part of Progress opens')
    await pg.click('#app button:has-text("Food")'); await pg.wait_for_timeout(400)
    text = await pg.inner_text('#app')
    check('2000' in text and 'average of 1 full day' in text, 'half logged days stay out of the average')
    await app.close('real data')

async def t_skipped_set_no_stall(app):
    # 10, 8 with the third set skipped beats 9, 8, 7 set by set, so it is not a stall.
    pg = await app.open(when=WEDNESDAY, hash='#/privacy')
    await pg.evaluate(db_put('settings', [{'key': 'baselineWeek', 'value': '2026-11-02'}]))
    await pg.evaluate(db_put('sessions', [_session(9600, '2026-11-18', 'wed', '2026-11-16'), _session(9601, '2026-11-25', 'wed', '2026-11-23')]))
    await pg.evaluate(db_put('sets', _sets(9600, 'wed_cableCurl', 'cableCurl', 44, [9, 8, 7], 9600)
                             + _sets(9601, 'wed_cableCurl', 'cableCurl', 44, [10, 8], 9610)))
    await pg.reload(); await pg.wait_for_timeout(900)
    t = (await _targets(pg))['wed_cableCurl']
    check(t['targetWeight'] == 44 and not t['suggestion'], f'a skipped set is not called a stall ({t["note"]})')
    await app.close('skipped set')

async def t_move_up_mid_workout(app):
    # 15 x 18, then 20 x 8: the 15 lb reps must not be used at 20, today, later this week or next week.
    pg = await app.open(when=datetime.datetime(2026, 11, 30, 18, 0), hash='#/privacy')
    s = await _slots(pg)
    await pg.evaluate(db_put('settings', [{'key': 'baselineWeek', 'value': '2026-11-02'}]))
    await pg.evaluate(db_put('planSlots', [{**s['mon_wristCurl'], 'sets': 3, 'repMin': 12, 'repMax': 15}, {**s['fri_wristCurl'], 'sets': 2, 'repMin': 12, 'repMax': 15}]))
    await pg.evaluate(db_put('weeklyTargets', [_target(9900, 'mon_wristCurl', 'wristCurl', 15, [13, 11, 11]),
                                               _target(9901, 'fri_wristCurl', 'wristCurl', 15, [13, 11])]))
    await app.go('#/workout/mon', 900)
    card = pg.locator('.ex[data-slot="mon_wristCurl"]')
    reps, check_ = card.locator('[data-f="reps"]'), card.locator('[data-act="check"]')
    await card.locator('[data-f="weight"]').first.fill('15'); await reps.first.fill('18')
    await check_.first.click(); await pg.wait_for_timeout(200)
    await card.locator('[data-act="moveup"]').click(); await pg.wait_for_timeout(200)
    check(await reps.nth(1).get_attribute('placeholder') == '12', 'the first set after moving up aims for the bottom of the range')
    await reps.nth(1).fill('8'); await check_.nth(1).click(); await pg.wait_for_timeout(200)
    check('below' not in await card.locator('.setrow').nth(1).get_attribute('class'), 'and is not marked as a miss')
    check(await reps.nth(2).get_attribute('placeholder') == '8', 'the next set aims for what you just did at the new weight')
    await check_.nth(2).click(); await pg.wait_for_timeout(200)
    check(await reps.nth(2).input_value() == '8', 'one tap logs it')
    await pg.click('[data-act="finish"]'); await pg.wait_for_timeout(600)
    t = (await _targets(pg))['fri_wristCurl']
    check((t['targetWeight'], t['targetReps']) == (20, [9, 9]), f"Friday takes the new weight and its reps ({t['targetWeight']}, {t['targetReps']})")
    await pg.clock.set_fixed_time(datetime.datetime(2026, 12, 7, 18, 0))
    await app.go('#/workout/mon'); await pg.reload(); await pg.wait_for_timeout(900)
    t = (await _targets(pg, '2026-12-07'))['mon_wristCurl']
    check((t['targetWeight'], t['targetReps']) == (20, [9, 9, 9]), f"next week does too ({t['targetWeight']}, {t['targetReps']})")
    await app.close('move up mid workout')

async def t_workout_time(app):
    pg = await app.open(when=datetime.datetime(2026, 11, 30, 17, 0), hash='#/privacy')
    await pg.evaluate(db_put('settings', [{'key': 'baselineWeek', 'value': '2026-11-02'}]))
    await app.go('#/workout/mon', 900)
    pg.on('dialog', lambda d: asyncio.ensure_future(d.accept()))
    bar = pg.locator('#worktime')
    row = lambda i: pg.locator('.setrow').nth(i)
    async def fill(i, reps):
        w = row(i).locator('[data-f="weight"]')
        if await w.count(): await w.fill('50')
        await row(i).locator('[data-f="reps"], [data-f="repsL"]').first.fill(str(reps))
        await pg.wait_for_timeout(100)
    async def tap(i):
        await row(i).locator('[data-act="check"]').click(); await pg.wait_for_timeout(400)
    async def later(m):
        await pg.clock.fast_forward(m * 60000)
    check(not await bar.is_visible(), 'no workout time before the first set')
    await later(10)  # standing around with the workout open does not count
    await fill(0, 10); await tap(0)
    check(await bar.inner_text() == 'First set logged 5:10 PM', f'the first set shows its time ({await bar.inner_text()})')
    await later(20); await fill(1, 9); await tap(1)
    await later(45); await fill(2, 8)  # typed at 6:15, never checked
    check('5:30' in await bar.inner_text() and '20 min' in await bar.inner_text(), f'bar runs first to last ({await bar.inner_text()})')
    # Fixing a typo later keeps the time of the set.
    await later(10); await tap(1); await fill(1, 7); await tap(1)
    check('last set 5:30 PM, 20 min' in await bar.inner_text(), f'a typo fix keeps the time ({await bar.inner_text()})')
    # A set unchecked and really done later takes the new time.
    await tap(1); await later(5); await tap(1)
    check('last set 6:30 PM, 1 hr 20 min' in await bar.inner_text(), f'a set redone later takes the new time ({await bar.inner_text()})')
    await app.go('#/workout')
    check('1 hr 20 min' in await pg.inner_text('#app, body'), 'the Workout tab shows the time without Finish')
    await app.go('#/workout/mon', 900)
    check('1 hr 20 min' in await bar.inner_text(), 'the time is still there after leaving and coming back')
    # A forgotten set added at night is left out.
    await later(180); await fill(3, 6); await tap(3)
    check('1 hr 20 min' in await bar.inner_text(), f'a set added hours later is left out ({await bar.inner_text()})')
    await pg.click('[data-act="finish"]'); await pg.wait_for_timeout(700)
    card = await pg.inner_text('#timecard')
    check('5:10 PM' in card and '6:30 PM' in card and '1 hr 20 min' in card and '1 set logged at another time' in card, f'the summary shows it ({card!r})')
    check('80' in await pg.inner_text('.stats'), 'and the minutes match')
    db = await pg.evaluate(DB_DUMP)
    at = [datetime.datetime.fromtimestamp(x['at'] / 1000).strftime('%H:%M') for x in db['sets'] if x['completed'] and x['reps'] == 8]
    check(at == ['18:15'], f'reps typed but not checked keep the time they were typed ({at})')
    await pg.click('#timecard summary')
    check(await pg.locator('#timecard details .row').count() == 3, 'every set is listed with its time')
    over = await pg.evaluate('document.documentElement.scrollWidth - innerWidth')
    check(over <= 0, 'nothing runs off the side')
    await app.close('workout time')

async def t_quick_taps(app):
    pg = await app.open(when=WEDNESDAY, hash='#/privacy')
    await pg.evaluate(db_put('settings', [{'key': 'baselineWeek', 'value': '2026-11-02'}, {'key': 'setNumbersV2', 'value': False}]))
    await pg.evaluate(db_put('sessions', [_session(9700, '2026-11-25', 'wed', '2026-11-23')]))
    await pg.evaluate(db_put('sets', _sets(9700, 'wed_cableCurl', 'cableCurl', 44, [12, 10, 9], 9700)))
    # Two targets for one exercise, saved by an older version. The hand edited one stays.
    await pg.evaluate(db_put('weeklyTargets', [_target(9701, 'wed_cableCurl', 'cableCurl', 50, [11, 11, 11], True), _target(9702, 'wed_cableCurl', 'cableCurl', 44, [12, 11, 10])]))
    await pg.reload(); await pg.wait_for_timeout(900)
    mine = lambda db: [t for t in db['weeklyTargets'] if t['weekStart'] == '2026-11-30' and t['slotId'] == 'wed_cableCurl']
    rows = lambda db, slot='wed_cableCurl': sorted((r for r in db['sets'] if r['slotId'] == slot and r['sessionId'] != 9700), key=lambda r: r['setNumber'])
    t = mine(await pg.evaluate(DB_DUMP))
    check([x['targetWeight'] for x in t] == [50], 'a doubled target is cleaned up and the hand edited one stays')
    await app.go('#/workout/wed')
    twice = "sel => { const b = document.querySelector('.ex[data-slot=\"wed_cableCurl\"] ' + sel); b.click(); b.click(); }"
    await pg.evaluate(twice, '[data-act="refreshtgt"]'); await pg.wait_for_timeout(500)
    check(len(mine(await pg.evaluate(DB_DUMP))) == 1, 'a double tap on Refresh target leaves one target')
    await pg.evaluate(twice, '[data-act="addset"]'); await pg.wait_for_timeout(400)
    nums = [r['setNumber'] for r in rows(await pg.evaluate(DB_DUMP))]
    check(nums == [1, 2, 3, 4, 5], f'fast taps on add set keep the numbers right {nums}')
    card = pg.locator('.ex[data-slot="wed_cableCurl"]')
    await card.locator('[data-f="reps"]').first.fill('10')
    await pg.evaluate(twice, '[data-act="check"]'); await pg.wait_for_timeout(400)
    r = rows(await pg.evaluate(DB_DUMP))[0]
    check(r['completed'] and r['reps'] == 10, 'a double tap on the check logs the set once')
    check(not await pg.locator('[data-act="skipday"]').is_visible(), 'Skip this day hides once a set is logged')
    # Clearing a logged set unchecks it. While typing, the last good number stays saved.
    box = card.locator('[data-f="reps"]').first
    await box.fill(''); await pg.wait_for_timeout(150)
    check(rows(await pg.evaluate(DB_DUMP))[0]['reps'] == 10, 'the old reps stay saved while you retype')
    await box.blur(); await pg.wait_for_timeout(300)
    r = rows(await pg.evaluate(DB_DUMP))[0]
    check(not r['completed'] and r['reps'] is None, 'a logged set left empty is unchecked')
    check(await pg.locator('[data-act="skipday"]').is_visible(), 'and Skip this day is back when nothing is logged')
    # Double tap on Remove exercise.
    pg.on('dialog', lambda d: asyncio.ensure_future(d.accept()))
    await pg.evaluate(twice, '[data-act="rmex"]'); await pg.wait_for_timeout(400)
    check(await card.count() == 0, 'a double tap on Remove exercise removes it once')
    await app.close('quick taps')

async def t_edge_gym(app):
    pg = await app.open(when=WEDNESDAY, hash='#/privacy')
    await pg.evaluate(db_put('settings', [{'key': 'baselineWeek', 'value': '2026-11-02'}]))
    await pg.evaluate(db_put('weeklyTargets', [_target(9730, 'wed_chestPressA', 'chestPressA', 100, [8, 8, 8]),
                                               _target(9731, 'fri_machineChestPress', 'chestPressA', 100, [9, 9, 9])]))
    await pg.evaluate(db_put('sessions', [_session(9730, '2026-11-25', 'wed', '2026-11-23')]))
    await pg.evaluate(db_put('sets', _sets(9730, 'wed_chestPressA', 'chestPressA', 100, [8, 8, 8], 9730)
                             + _sets(9730, 'wed_reverseCurl', 'reverseCurl', 30, [12, 12], 9740)))
    db = await pg.evaluate(DB_DUMP)
    home = [s for s in db['planSlots'] if '@' not in s['day']]
    edge = {s['id']: s for s in db['planSlots'] if '@' in s['day']}
    check(len(home) == len(edge) and all(s['id'] + '@edge' in edge for s in home), 'every plan exercise has an Edge version')
    check(edge['wed_chestPressA@edge']['exerciseId'] == 'chestPressA@edge' and edge['wed_chestPressA@edge']['startWeight'] is None,
          'a machine gets its own Edge exercise with no weight')
    check(edge['wed_reverseCurl@edge']['exerciseId'] == 'reverseCurl' and edge['mon_dips@edge']['exerciseId'] == 'dips',
          'free weights and bodyweight share one history')
    # Home first, then move the workout to Edge with a logged set in it.
    await app.go('#/workout/wed')
    n = await pg.locator('.card.ex').count()
    pg.on('dialog', lambda d: asyncio.ensure_future(d.accept()))
    card = pg.locator('.card.ex[data-slot="wed_chestPressA"]')
    check(await card.locator('[data-f="weight"]').first.input_value() == '100', 'your gym still prefills 100')
    await card.locator('[data-f="reps"]').first.fill('9'); await card.locator('[data-act="check"]').first.click()
    await pg.wait_for_timeout(300)
    await pg.click('[data-act="gym"][data-val="edge"]'); await pg.wait_for_timeout(700)
    check(await pg.locator('.card.ex').count() == n, 'the Edge day shows the same exercises')
    db = await pg.evaluate(DB_DUMP)
    ses = [s for s in db['sessions'] if s['date'] == '2026-12-02']
    done = [r for r in db['sets'] if r['sessionId'] == ses[0]['id'] and r['completed']]
    check(len(ses) == 1 and ses[0]['gym'] == 'edge' and ses[0]['day'] == 'wed', 'still one workout, now at Edge')
    check([(r['slotId'], r['exerciseId'], r['reps']) for r in done] == [('wed_chestPressA@edge', 'chestPressA@edge', 9)], 'the logged set moved over')
    keys = [(r['slotId'], r['setNumber']) for r in db['sets'] if r['sessionId'] == ses[0]['id']]
    check(len(keys) == len(set(keys)) and all('@edge' in k[0] for k in keys), 'no doubled or left over sets')
    row = pg.locator('.card.ex[data-slot="wed_seatedCableRow@edge"]')
    check(await row.locator('[data-f="weight"]').first.input_value() == '', 'a machine new at Edge starts empty')
    check(await pg.locator('.card.ex[data-slot="wed_reverseCurl@edge"] [data-f="weight"]').first.input_value() == '30', 'reverse curl brings its 30 lb')
    # Log at Edge, finish: home targets stay, Friday at Edge takes the Edge weight.
    for i in range(3):
        await row.locator('[data-f="weight"]').nth(i).fill('70'); await row.locator('[data-f="reps"]').nth(i).fill('8')
        await row.locator('[data-act="check"]').nth(i).click(); await pg.wait_for_timeout(150)
    await pg.click('[data-act="finish"]'); await pg.wait_for_timeout(700)
    check('at Edge Fitness' in await pg.inner_text('.sub'), 'the summary says Edge Fitness')
    tg = {r['slotId']: r for r in (await pg.evaluate(DB_DUMP))['weeklyTargets'] if r['weekStart'] == '2026-11-30'}
    check(tg['fri_machineChestPress']['targetWeight'] == 100, 'your gym target did not change')
    await app.go('#/workout')
    txt = await pg.inner_text('#app') if await pg.locator('#app').count() else await pg.inner_text('body')
    check('WEDNESDAY AT EDGE FITNESS' in txt.upper() and 'FRIDAY AT EDGE FITNESS' in txt.upper(), 'the week shows Edge days')
    goal_edge = await pg.inner_text('h2:has-text("rep goal")')
    await pg.click('[data-act="gym"][data-val="home"]'); await pg.wait_for_timeout(500)
    txt = await pg.inner_text('body')
    check('WEDNESDAY AT EDGE FITNESS' in txt.upper() and 'FRIDAY AT EDGE FITNESS' not in txt.upper(), 'a finished Edge day stays at Edge after switching back')
    check(goal_edge != await pg.inner_text('h2:has-text("rep goal")'), 'the week goal follows the gym')
    # Next week at Edge builds from the Edge lifts.
    await pg.clock.set_fixed_time(datetime.datetime(2026, 12, 9, 18, 0))
    await pg.click('[data-act="gym"][data-val="edge"]')
    await app.go('#/today'); await pg.reload(); await pg.wait_for_timeout(700)
    tg = {r['slotId']: r for r in (await pg.evaluate(DB_DUMP))['weeklyTargets'] if r['weekStart'] == '2026-12-07'}
    check(tg['wed_seatedCableRow@edge']['targetWeight'] == 70, 'next week at Edge asks for the Edge weight')
    check(tg['wed_chestPressA']['targetWeight'] == 100, 'next week at your gym still builds from 100')
    # Settings: a separate plan per gym, and a home machine added at Edge becomes an Edge machine.
    await app.go('#/settings')
    await pg.click('[data-act="gym"][data-val="edge"]'); await pg.wait_for_timeout(300)
    await pg.locator('[data-act="add"][data-day="mon@edge"]').click(); await pg.wait_for_timeout(300)
    opts = await pg.locator('#a-ex option').evaluate_all('o=>o.map(x=>x.value)')
    check('chestPressA' not in opts and 'chestPressA@edge' in opts, 'the Edge list shows Edge machines only')
    await pg.click('.sheet [data-tab="new"]'); await pg.fill('#n-name', 'Hack squat machine')
    await pg.click('.sheet [data-act="add"]'); await pg.wait_for_timeout(400)
    db = await pg.evaluate(DB_DUMP)
    ex = [e for e in db['exercises'] if e['name'].startswith('Hack squat')]
    sl = [s for s in db['planSlots'] if s['label'] == 'Hack squat machine']
    check(len(ex) == 1 and ex[0].get('gym') == 'edge' and len(sl) == 1 and sl[0]['day'] == 'mon@edge', 'a new Edge exercise lands on the Edge day only')
    await app.go('#/progress')
    check(await pg.locator('optgroup[label="Wednesday at Edge Fitness"]').count() == 1, 'Progress lists the Edge lifts on their own')
    await app.close('edge gym')

async def t_edge_moves(app):
    # Moving a workout between gyms: exercises added later, numbers typed a moment ago, and old workouts.
    pg = await app.open(when=WEDNESDAY, hash='#/privacy')
    await pg.evaluate(db_put('settings', [{'key': 'baselineWeek', 'value': '2026-11-02'}]))
    s = await _slots(pg)
    new = {'id': 'hack_ab12', 'name': 'Hack squat machine', 'kind': 'weighted', 'increment': 10, 'weightLadder': None, 'notes': '', 'custom': True, 'timed': False}
    await pg.evaluate(db_put('exercises', [new]))
    await pg.evaluate(db_put('planSlots', [{**s['wed_cableCurl'], 'id': 'wed_hack_ab12', 'exerciseId': 'hack_ab12', 'label': 'Hack squat machine', 'order': 60}]))
    dialogs = []
    pg.on('dialog', lambda d: (dialogs.append(d.message), asyncio.ensure_future(d.accept())))
    await app.go('#/workout/wed')
    card = pg.locator('.card.ex[data-slot="wed_hack_ab12"]')
    await card.locator('[data-f="weight"]').first.fill('120'); await card.locator('[data-f="reps"]').first.fill('9')
    await pg.locator('.card.ex[data-slot="wed_reverseCurl"] [data-f="weight"]').first.fill('35')
    # Still in the box when the gym button is tapped.
    await pg.evaluate("""() => { const c = document.querySelector('.card.ex[data-slot="wed_cableCurl"]');
      const w = c.querySelector('[data-f="weight"]'), r = c.querySelector('[data-f="reps"]');
      w.value = '44'; w.dispatchEvent(new Event('input', { bubbles: true }));
      r.value = '11'; r.dispatchEvent(new Event('input', { bubbles: true })); r.dispatchEvent(new Event('change', { bubbles: true }));
      document.querySelector('[data-act="gym"][data-val="edge"]').click(); }""")
    await pg.wait_for_timeout(900)
    db = await pg.evaluate(DB_DUMP)
    ses = [x for x in db['sessions'] if x['date'] == '2026-12-02'][0]
    mine = [r for r in db['sets'] if r['sessionId'] == ses['id']]
    got = sorted((r['exerciseId'], r['weight'], r['reps']) for r in mine if r['reps'])
    check(ses.get('gym') == 'edge' and got == [('cableCurl@edge', 44, 11), ('hack_ab12@edge', 120, 9)], f'typed sets move, also for an exercise only one gym had {got} {dialogs}')
    byslot = {x['id']: x for x in db['planSlots']}
    check(any(r['slotId'] == 'wed_reverseCurl@edge' and r['weight'] == 35 for r in mine), 'a weight typed without reps moves too')
    check(all('@edge' in byslot[r['slotId']]['day'] for r in mine), 'no set is left on the other gym')
    # And back again: the exercise is not added a second time.
    await pg.click('[data-act="gym"][data-val="home"]'); await pg.wait_for_timeout(900)
    db = await pg.evaluate(DB_DUMP)
    got = sorted((r['slotId'], r['reps']) for r in db['sets'] if r['sessionId'] == ses['id'] and r['reps'])
    check(got == [('wed_cableCurl', 11), ('wed_hack_ab12', 9)], f'moving back lands on the first ones {got}')
    check(len([x for x in db['planSlots'] if x['label'] == 'Hack squat machine']) == 2, 'one of it per gym')
    await app.close('edge moves')

async def t_edge_old_workout(app):
    # Fixing which gym Monday was at must not change where today's workout is.
    pg = await app.open(when=WEDNESDAY, hash='#/privacy')
    await pg.evaluate(db_put('settings', [{'key': 'baselineWeek', 'value': '2026-11-02'}]))
    await pg.evaluate(db_put('sessions', [_session(9760, '2026-11-30', 'mon', '2026-11-30')]))
    await pg.evaluate(db_put('sets', _sets(9760, 'mon_legPress', 'legPress', 200, [10, 9, 8], 9760)))
    pg.on('dialog', lambda d: asyncio.ensure_future(d.accept()))
    await app.go('#/workout/mon')
    await pg.click('[data-act="reopen"]'); await pg.wait_for_timeout(600)
    await pg.click('[data-act="gym"][data-val="edge"]'); await pg.wait_for_timeout(800)
    db = await pg.evaluate(DB_DUMP)
    st = {x['key']: x['value'] for x in db['settings']}
    check(st.get('gym', 'home') == 'home', 'moving an older workout leaves the gym you are at now')
    check([r['exerciseId'] for r in db['sets'] if r['sessionId'] == 9760 and r['completed']] == ['legPress@edge'] * 3, 'and its sets moved')
    # A starting weight typed for a machine you have not used yet shows up as the target.
    await app.go('#/settings')
    await pg.click('[data-act="gym"][data-val="edge"]'); await pg.wait_for_timeout(300)
    await pg.locator('[data-act="edit"][data-slot="wed_seatedCableRow@edge"]').click(); await pg.wait_for_timeout(200)
    await pg.fill('#e-start', '65'); await pg.click('.sheet [data-act="save"]'); await pg.wait_for_timeout(500)
    tg = {r['slotId']: r for r in (await pg.evaluate(DB_DUMP))['weeklyTargets'] if r['weekStart'] == '2026-11-30'}
    check(tg['wed_seatedCableRow@edge']['targetWeight'] == 65, 'a new starting weight becomes the target')
    await app.close('edge old workout')

async def t_food_quick_taps(app):
    pg = await app.open(hash='#/privacy')
    await pg.evaluate(db_put('settings', [{'key': 'waterOn', 'value': True}]))
    await pg.evaluate(db_put('foodPresets', [{'id': 77, 'name': 'Shake', 'kcal': 300, 'protein': 30, 'carbs': 20, 'fat': 5, 'sortOrder': 9}]))
    await app.go('#/food')
    await pg.evaluate("const b=document.querySelector('[data-act=\"preset\"][data-id=\"77\"]');b.click();b.click()"); await pg.wait_for_timeout(500)
    db = await pg.evaluate(DB_DUMP)
    check(len(db['foodEntries']) == 1, 'a double tap on a preset logs it once')
    await pg.evaluate("const b=document.querySelector('[data-act=\"water\"][data-d=\"1\"]');b.click();b.click();b.click()"); await pg.wait_for_timeout(500)
    check('3 glasses' in await pg.inner_text('body'), 'three quick taps on water count three')
    await app.close('food quick taps')

async def t_reopen_twice_and_heavier(app):
    pg = await app.open(when=WEDNESDAY, hash='#/privacy')
    await pg.evaluate(db_put('settings', [{'key': 'baselineWeek', 'value': '2026-11-02'}]))
    await pg.evaluate(db_put('weeklyTargets', [_target(9710, 'wed_cableCurl', 'cableCurl', 38.5, [12, 12, 12])]))
    await pg.evaluate(db_put('sessions', [_session(9710, '2026-12-02', 'wed', '2026-11-30')]))
    await pg.evaluate(db_put('sets', _sets(9710, 'wed_cableCurl', 'cableCurl', 44, [10, 8], 9710)))
    await app.go('#/workout/wed')
    line = await pg.locator('.row:has-text("Cable curl") .scheme').last.inner_text()
    check('18, heavier' in line, f'fewer reps at a heavier weight is not shown as a miss ({line})')
    await pg.evaluate("const b=document.querySelector('[data-act=\"reopen\"]');b.click();b.click()"); await pg.wait_for_timeout(700)
    keys = [(r['slotId'], r['setNumber']) for r in (await pg.evaluate(DB_DUMP))['sets'] if r['sessionId'] == 9710]
    check(len(keys) == len(set(keys)) and len(keys) > 10, 'a double tap on Reopen adds each missing set once')
    await app.close('reopen twice')

async def t_target_same_other_days(app):
    # Wednesday chest is done. A target typed for Friday must not rewrite Wednesday's goal.
    pg = await app.open(when=FRIDAY, hash='#/privacy')
    await pg.evaluate(db_put('settings', [{'key': 'baselineWeek', 'value': '2026-11-02'}]))
    await pg.evaluate(db_put('weeklyTargets', [_target(9720, 'wed_chestPressA', 'chestPressA', 100, [8, 8, 8]), _target(9721, 'fri_machineChestPress', 'chestPressA', 100, [9, 9, 9])]))
    await pg.evaluate(db_put('sessions', [_session(9720, '2026-12-02', 'wed', '2026-11-30')]))
    await pg.evaluate(db_put('sets', _sets(9720, 'wed_chestPressA', 'chestPressA', 100, [8, 8, 8], 9720)))
    await app.go('#/workout')
    await pg.evaluate("document.querySelector('[data-act=\"target\"][data-slot=\"fri_machineChestPress\"]').click()"); await pg.wait_for_timeout(200)
    await pg.fill('#ow', '120'); await pg.click('.sheet [data-act="save"]'); await pg.wait_for_timeout(400)
    t = await _targets(pg)
    check((t['fri_machineChestPress']['targetWeight'], t['wed_chestPressA']['targetWeight']) == (120, 100), 'a target for your other days leaves finished days alone')
    await app.close('same other days')

THURSDAY = datetime.datetime(2026, 12, 3, 18, 0)

async def t_rest_add_after_done(app):
    # +15s after the rest ran out has to count down again, not freeze.
    pg = await app.open(when=WEDNESDAY, hash='#/workout/wed')
    row = pg.locator('.card.ex[data-slot="wed_chestPressA"] .setrow').first
    await row.locator('[data-f="reps"]').fill('8'); await row.locator('[data-act="check"]').click(); await pg.wait_for_timeout(300)
    await pg.clock.fast_forward(95000); await pg.wait_for_timeout(200)
    check('Rest done' in await pg.inner_text('#resttxt'), 'the rest runs out')
    await pg.click('[data-act="rest-add"]'); await pg.clock.fast_forward(6000); await pg.wait_for_timeout(200)
    left = await pg.inner_text('#resttxt')
    check(left in ('Rest 0:09', 'Rest 0:08'), f'15 more seconds count down ({left})')
    await pg.clock.fast_forward(12000); await pg.wait_for_timeout(200)
    check('Rest done' in await pg.inner_text('#resttxt'), 'and run out again')
    await app.close('rest add')

async def t_day_done_early(app):
    # Friday's workout was done on Thursday. On Friday, Today must not offer to start or skip it.
    pg = await app.open(when=FRIDAY, hash='#/privacy')
    await pg.evaluate(db_put('sessions', [_session(701, '2026-12-03', 'fri', '2026-11-30')]))
    await pg.evaluate(db_put('sets', _sets(701, 'fri_legCurl', 'legCurl', 70, [12, 11, 10], 7010)))
    await app.go('#/today')
    txt = await pg.inner_text('#app')
    check('View summary' in txt and 'Start workout' not in txt, 'a day done early shows as done on Today')
    check(await pg.locator('[data-act="skipday"]').count() == 0, 'and cannot be skipped')
    await app.close('done early')

async def t_skip_after_combine(app):
    # Combined Friday with Wednesday, logged nothing, then skipped Friday: Wednesday is not skipped with it.
    pg = await app.open(when=FRIDAY, hash='#/privacy')
    s = await _slots(pg)
    await pg.evaluate(db_put('sessions', [{**_session(711, '2026-12-04', 'fri', '2026-11-30', finished=False),
                                           'comboDays': ['fri', 'wed'], 'comboSlotIds': [x for x in s if x.startswith(('fri_', 'wed_')) and '@' not in x]}]))
    await app.go('#/today')
    await pg.click('[data-act="skipday"]'); await pg.wait_for_timeout(200)
    await pg.click('.sheet [data-act="next"]'); await pg.click('.sheet [data-act="no"]'); await pg.wait_for_timeout(500)
    await app.go('#/workout')
    wed = await pg.locator('.card:has([data-day="wed"])').first.inner_text()
    fri = await pg.locator('.card:has([data-day="fri"])').first.inner_text()
    check('Skipped' in fri and 'Skipped' not in wed, 'only the skipped day is skipped')
    await app.close('skip after combine')

async def t_erase_and_older_finish(app):
    pg = await app.open(when=THURSDAY, hash='#/privacy')
    pg.on('dialog', lambda d: asyncio.ensure_future(d.accept()))
    await pg.evaluate(db_put('settings', [{'key': 'baselineWeek', 'value': '2026-11-02'}]))
    await pg.evaluate(db_put('sessions', [_session(721, '2026-11-25', 'wed', '2026-11-23'), _session(722, '2026-12-02', 'wed', '2026-11-30')]))
    await pg.evaluate(db_put('sets', _sets(721, 'wed_chestPressA', 'chestPressA', 100, [8, 8, 8], 7210)
                             + _sets(722, 'wed_chestPressA', 'chestPressA', 250, [8, 8, 8], 7220)))
    await pg.evaluate(db_put('weeklyTargets', [_target(7200, 'fri_machineChestPress', 'chestPressA', 250, [9, 9, 9])]))
    await app.go('#/workout')
    await pg.click('[data-act="resetday"][data-day="wed"]'); await pg.click('.sheet [data-act="erase"]'); await pg.wait_for_timeout(600)
    t = await _targets(pg)
    check(t['fri_machineChestPress']['targetWeight'] == 100, f"erasing a day takes its weight out of Friday's target ({t['fri_machineChestPress']['targetWeight']})")
    # Monday was 30, Wednesday 35. Fixing Monday afterwards must not pull Friday back to 30.
    await pg.evaluate(db_put('sessions', [_session(723, '2026-11-30', 'mon', '2026-11-30'), _session(724, '2026-12-02', 'wed', '2026-11-30')]))
    await pg.evaluate(db_put('sets', _sets(723, 'mon_reverseCurl', 'reverseCurl', 30, [13, 13, 13], 7230) + _sets(724, 'wed_reverseCurl', 'reverseCurl', 35, [13, 13], 7240)))
    await pg.evaluate(db_put('weeklyTargets', [{**t['fri_reverseCurl'], 'targetWeight': 35, 'targetReps': [14, 14], 'totalRepGoal': 28}]))
    await app.go('#/workout/mon'); await pg.click('[data-act="reopen"]'); await pg.wait_for_timeout(500)
    await pg.click('[data-act="finish"]'); await pg.wait_for_timeout(600)
    w = (await _targets(pg))['fri_reverseCurl']['targetWeight']
    check(w == 35, f'finishing an older day again keeps the newest weight ({w})')
    await app.close('erase and older finish')

async def t_edge_made_there(app):
    # An exercise made at Edge, moved to my gym and back, stays one exercise.
    pg = await app.open(when=WEDNESDAY, hash='#/privacy')
    pg.on('dialog', lambda d: asyncio.ensure_future(d.accept()))
    s = await _slots(pg)
    await pg.evaluate(db_put('settings', [{'key': 'gym', 'value': 'edge'}]))
    await pg.evaluate(db_put('exercises', [{'id': 'hack_cd34', 'name': 'Hack squat machine (Edge)', 'kind': 'weighted', 'increment': 10, 'weightLadder': None, 'notes': '', 'custom': True, 'timed': False, 'gym': 'edge'}]))
    await pg.evaluate(db_put('planSlots', [{**s['wed_cableCurl'], 'id': 'wed@edge_hack_cd34', 'day': 'wed@edge', 'exerciseId': 'hack_cd34', 'label': 'Hack squat machine', 'order': 60}]))
    await app.go('#/workout/wed')
    row = pg.locator('.card.ex[data-slot="wed@edge_hack_cd34"] .setrow').first
    await row.locator('[data-f="weight"]').fill('120'); await row.locator('[data-f="reps"]').fill('9'); await row.locator('[data-act="check"]').click(); await pg.wait_for_timeout(300)
    for g in ['home', 'edge']:
        await pg.click(f'[data-act="gym"][data-val="{g}"]'); await pg.wait_for_timeout(900)
    db = await pg.evaluate(DB_DUMP)
    got = [r['exerciseId'] for r in db['sets'] if r['completed'] and r['reps'] == 9]
    check(got == ['hack_cd34'], f'the set comes back to the Edge exercise {got}')
    check(len([x for x in db['planSlots'] if x['label'] == 'Hack squat machine' and x['day'] == 'wed@edge']) == 1, 'it is on the Edge day once')
    await app.close('edge made there')

async def t_left_open_overnight(app):
    # Monday's workout was left open on the screen on Sunday night. Sets on Monday belong to Monday.
    wake = "document.dispatchEvent(new Event('visibilitychange'))"
    pg = await app.open(when=datetime.datetime(2026, 12, 6, 21, 0), hash='#/workout/mon')
    await pg.clock.set_fixed_time(datetime.datetime(2026, 12, 7, 17, 0)); await pg.evaluate(wake); await pg.wait_for_timeout(900)
    row = pg.locator('.card.ex[data-slot="mon_reverseCurl"] .setrow').first
    await row.locator('[data-f="weight"]').fill('30'); await row.locator('[data-f="reps"]').fill('12'); await row.locator('[data-act="check"]').click(); await pg.wait_for_timeout(400)
    db = await pg.evaluate(DB_DUMP)
    sid = [r['sessionId'] for r in db['sets'] if r['completed'] and r['reps'] == 12 and r['weight'] == 30][0]
    ses = [x for x in db['sessions'] if x['id'] == sid][0]
    check((ses['date'], ses['weekStart']) == ('2026-12-07', '2026-12-07'), f"sets count for the day you lift ({ses['date']}, week {ses['weekStart']})")
    # A workout that is really going on at midnight is left alone.
    await pg.clock.set_fixed_time(datetime.datetime(2026, 12, 7, 23, 50))
    await row.locator('[data-act="check"]').click(); await pg.wait_for_timeout(200)
    row2 = pg.locator('.card.ex[data-slot="mon_reverseCurl"] .setrow').nth(1)
    await row2.locator('[data-f="reps"]').fill('11'); await row2.locator('[data-act="check"]').click(); await pg.wait_for_timeout(300)
    await pg.evaluate("document.querySelector('.card.ex').dataset.same='1'")
    await pg.clock.set_fixed_time(datetime.datetime(2026, 12, 8, 0, 10)); await pg.evaluate(wake); await pg.wait_for_timeout(600)
    check(await pg.locator('[data-same="1"]').count() == 1, 'a workout going past midnight is not redrawn')
    await app.close('left open overnight')

async def t_check_in_once(app):
    pg = await app.open(hash='#/privacy')
    await pg.evaluate(db_put('settings', [{'key': 'goalPlan', 'value': None}, {'key': 'goalPlanOff', 'value': True}, {'key': 'goal', 'value': 'bulk'}, {'key': 'autoProtein', 'value': False}]))
    await pg.evaluate(db_put('weights', [{'date': f'2026-11-{d:02d}', 'time': '07:00', 'lb': 165 - d * 0.2} for d in range(9, 30)]))
    await app.go('#/today')
    before = (await pg.evaluate(DB_DUMP))['nutritionTargets'][-1]['kcal']
    await pg.evaluate("const b=document.querySelector('#checkin [data-act=\"apply\"]');b.click();b.click()"); await pg.wait_for_timeout(600)
    after = [r['kcal'] for r in (await pg.evaluate(DB_DUMP))['nutritionTargets'] if r['reason'].startswith('Check in')]
    check(after == [before + 100], f'a double tap on a check in button changes calories once ({before} to {after})')
    await app.close('check in once')

async def t_saved_meal_current_numbers(app):
    pg = await app.open(hash='#/privacy')
    old = {'src': 'u:5', 'name': 'Bread', 'basis': 'serving', 'servingName': 'slice', 'servingG': None, 'kcal': 70, 'protein': 4, 'carbs': 0, 'fat': 0, 'units': []}
    await pg.evaluate(db_put('foods', [{'id': 5, 'name': 'Bread', 'basis': 'serving', 'servingName': 'slice', 'servingG': None, 'kcal': 110, 'protein': 5, 'carbs': 0, 'fat': 0}]))
    await pg.evaluate(db_put('meals', [{'id': 9, 'name': 'Toast', 'items': [{'food': old, 'qty': 2, 'unit': 'slice'}], 'sortOrder': 0}]))
    await app.go('#/food')
    line = await pg.locator('.mealopen .meta').inner_text()
    check(line.startswith('220 kcal, 10 g protein'), f'a saved meal shows what Add will log ({line})')
    await app.close('saved meal numbers')

TESTS = [t_rest_add_after_done, t_day_done_early, t_skip_after_combine, t_erase_and_older_finish, t_edge_made_there, t_left_open_overnight, t_check_in_once, t_saved_meal_current_numbers,
         t_quick_taps, t_reopen_twice_and_heavier, t_target_same_other_days, t_workout_time, t_move_up_mid_workout, t_real_data, t_skipped_set_no_stall, t_fits_the_phone, t_other_day_reps, t_finish_sync, t_opened_early, t_set_numbers, t_plan_edit, t_goal_numbers, t_rep_goal_no_seconds,
         t_food_polish, t_slow_network, t_sides_old_sets, t_sides_button, t_sides, t_same_machine, t_check_updates, t_targets, t_scorecard_unfinished, t_seat, t_timed, t_organize, t_every_screen_loads, t_sandwich, t_label_food, t_draft_and_help, t_report_card,
         t_report_midweek, t_broken_card_isolated, t_backup_roundtrip, t_edge_gym, t_edge_moves, t_edge_old_workout, t_food_quick_taps]

async def main():
    srv, url = serve()
    async with async_playwright() as p:
        browser = await p.chromium.launch()
        names = sys.argv[1:]  # optional: only run the tests named on the command line
        for t in [x for x in TESTS if not names or x.__name__ in names]:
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
