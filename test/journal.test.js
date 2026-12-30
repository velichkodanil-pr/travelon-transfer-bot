// The orders journal as JSON (29.12.2026): with the new journal version the old list page is an empty shell, so the bot
// must read the JSON — and open the chat by the internal id, not by the booking number.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { firstDate, range, siteDate, shiftDmy, journalQuery, orderRow, readJournal, journalOptions, compareRows, BundleIds } from '../src/journal.js';

const order = (number, over = {}) => ({
  id: number + 40, reservation: number, created_at: '2026-12-29T18:12:48.953+02:00', from_date: '2027-06-07', to_date: '2027-06-16',
  transport_depart_line: '↑ 06.06.2027 06:00 - 15:00', state_name: 'Греція', resort_name: 'Неос Мармарас', hotel_name: 'LAGOMANDRA HOTEL & SPA',
  company_name: 'ФОП  Тест', status_name: 'In Work', agency_amount: 1000, agency_paid: 300, agency_paid_pct: 30, children: [],
  providers: [
    { module_key: 'transport', module_label: 'Transport', provider: 'Itravel', order: '93700' },
    { module_key: 'transfer', module_label: 'Трансфер', provider: 'Itravel', order: '' },
    { module_key: 'insurance', module_label: 'Страхування', provider: 'ЄТС', order: '11900489' },
  ], ...over,
});
const answer = (pages, total) => async (url) => {
  const p = Number(new URL(url).searchParams.get('page'));
  return { status: 200, json: { data: pages[p - 1] || [], total: total ?? pages.flat().length, total_pages: pages.length } };
};

test('dates: the site time as it is, shifts over the year end', () => {
  assert.equal(siteDate('2026-12-29T18:12:48.953+02:00'), '29.12.2026 18:12:48');
  assert.equal(siteDate('2027-06-07'), '07.06.2027');
  assert.equal(siteDate(null), '');
  assert.equal(shiftDmy('01.01.2027', -2), '30.12.2026');
});

test('departure date in any form the account language gives', () => {
  for (const s of ['↑ 06.06.2027 06:00 - 15:00', '↑ 2027-06-06 06:00', '06/06/2027', '↑ 6 червня 2027 06:00', '6 чер. 2027'])
    assert.equal(firstDate(s), '06.06.2027', s);
  for (const s of [null, undefined, '', '↑ 06:00 - 15:00']) assert.equal(firstDate(s), '');
});

test('a range with one end is completed: the site ignores it otherwise', () => {
  assert.deepEqual(range({ from_entry: '27.12.2026' }), { from_entry: '27.12.2026', to_entry: '26.12.2028' });
  assert.deepEqual(range({ to_order: '29.12.2026' }), { to_order: '29.12.2026', from_order: '01.01.2020' });
  assert.deepEqual(range({ partner_id: '1' }), { partner_id: '1' });
});

test('query: arrays, empty values out, no per_page (it is saved in the account)', () => {
  const q = new URLSearchParams(journalQuery({ partner_id: '', status_ids: ['2', '3'], from_order: '27.12.2026', to_order: '29.12.2026' }, 2));
  assert.deepEqual(q.getAll('filter[status_ids][]'), ['2', '3']);
  assert.equal(q.has('filter[partner_id]'), false);
  assert.equal(q.has('per_page'), false);
  assert.equal(q.get('page'), '2');
});

test('row: the number and the creation date lead, the modules read as on the page', () => {
  const r = orderRow(order(76614));
  assert.match(r.text, /^76614 29\.12\.2026 18:12:48 Греція/);
  assert.match(r.text, /Transport: Itravel - 93700/);
  assert.match(r.text, /Insurance: ЄТС - 11900489/);
  assert.equal(r.bundleId, '76654');
  assert.equal(r.status, '');
  assert.equal(r.statusName, 'In Work');
  assert.equal(r.checkin, '07.06.2027');
  assert.equal(r.departure, '06.06.2027');
  assert.equal(r.transfer, 'Transfer: Itravel');
  assert.equal(r.agent, 'ФОП Тест');
  assert.equal(r.payInfo, '1000.00 300.00 (30.0%)');
  assert.equal(orderRow(order(1, { providers: [] })).transfer, '');
});

test('an account without the transport fields: the day before the check-in stands in, nothing to compare', () => {
  const o = order(76614);
  delete o.transport_depart_line;
  const r = orderRow(o);
  assert.equal(r.departure, undefined);
  assert.equal(r.departureGuess, '06.06.2027');
  assert.equal(orderRow(order(76614)).departureGuess, '');
  assert.equal(compareRows([{ ...orderRow(order(76614)) }], [r]).same, true);
});

test('all the pages in order, child bookings after the parent, the cap', async () => {
  const pages = [[order(70001, { children: [order(70009)] }), order(70002)], [order(70003), order(70004)], [order(70005)]];
  const numbers = (rows) => rows.map((r) => r.text.slice(0, 5));
  assert.deepEqual(numbers(await readJournal(answer(pages), 'https://t.test', {})), ['70001', '70009', '70002', '70003', '70004', '70005']);
  assert.deepEqual(numbers(await readJournal(answer(pages), 'https://t.test', {}, { max: 3 })), ['70001', '70009', '70002', '70003', '70004']);
  assert.deepEqual(await readJournal(answer([[]]), 'https://t.test', {}), []);
});

test('a broken answer is an error, never «0 bookings»', async () => {
  const bad = [
    async () => ({ status: 401, json: { error: 'sign in' } }), async () => ({ status: 200, json: null }),
    answer([[]], 7), answer([[{ id: 5 }]]),
  ];
  for (const f of bad) await assert.rejects(() => readJournal(f, 'https://t.test', {}), /journal JSON/);
  await assert.rejects(() => journalOptions(async () => ({ status: 200, json: {} }), 'https://t.test'), /filter options/);
});

test('page against JSON: equal, or what exactly differs', () => {
  const json = [76614, 76613, 76612, 76500].map((n) => orderRow(order(n)));
  const page = [76614, 76613, 76612].map((n) => ({ text: `${n} x`, bookingDate: '29.12.2026 18:12:48', checkin: '07.06.2027', departure: '06.06.2027', transfer: 'Трансфер: Itravel', bundleId: String(n + 40) }));
  assert.equal(compareRows([...page, { text: 'Разом' }], json).same, true, 'older rows of a deeper read do not count');
  const r = compareRows([{ ...page[0], checkin: '08.06.2027' }, page[2], { text: '76610 x' }], json);
  assert.equal(r.same, false);
  assert.match(r.text, /only page: 76610/);
  assert.match(r.text, /only JSON: 76613/);
  assert.match(r.text, /76614\.checkin: 08\.06\.2027≠07\.06\.2027/);
});

test('booking number -> internal id', () => {
  const ids = new BundleIds();
  ids.learn([orderRow(order(76614)), { text: '70001 x' }]);
  assert.equal(ids.of('76614'), '76654');
  assert.equal(ids.of(70001), '70001');
});

// --- the client: old page / new journal -------------------------------------------------------------------
function browser(c, { form, dom = [], json = {}, bus = true }) {
  const seen = { goto: [], get: [], opened: [] };
  c.context = { request: { async get(url) {
    seen.get.push(url);
    const u = new URL(url);
    const body = u.pathname.endsWith('/filter_options') ? json.options : (await answer(json.pages || [[]])(url)).json;
    return { status: () => 200, json: async () => body };
  } } };
  let at = 'about:blank';
  c.page = {
    url: () => at,
    async goto(u) { at = u; seen.goto.push(u); return { status: () => 200 }; },
    async waitForTimeout() {}, async waitForSelector() {}, async waitForNavigation() { return { status: () => 200 }; },
    async evaluate(fn, arg) {
      const src = String(fn);
      if (src.includes('chatbox:open')) { seen.opened.push(arg); return true; }
      if (src.includes('EventBus')) return bus || !/bundle\/index/.test(at);
      return true;
    },
    locator: () => ({ count: async () => (form ? 1 : 0), evaluateAll: async () => dom }),
  };
  return seen;
}

const { TravelonClient, rowHasTransfer, rowBusCarrier } = await import('../src/travelon.js');
const { config } = await import('../src/config.js');

test('new journal: the rows come from the JSON, page by page', async () => {
  const c = new TravelonClient();
  const many = Array.from({ length: 60 }, (_, i) => order(76000 - i));
  const seen = browser(c, { form: false, json: { pages: [many.slice(0, 30), many.slice(30)] } });
  await c.applyBusFilter('6572', ['2', '3'], '27.12.2026');
  const first = await c.scanRows();
  assert.equal(first.length, 50);
  await c.goToListPage(2);
  assert.equal((await c.scanRows()).length, 10);
  await c.goToListPage(3);
  assert.deepEqual(await c.scanRows(), []);
  assert.equal(new URL(seen.get[0]).searchParams.get('filter[to_entry]'), '26.12.2028');
  assert.equal(rowHasTransfer(first[0]), true);
  assert.equal(rowBusCarrier(first[0]), 'Itravel');
});

test('old page: it is read as before, the JSON only compared', async () => {
  const c = new TravelonClient();
  const dom = [{ text: '76614 x', bookingDate: '29.12.2026', checkin: '07.06.2027', departure: '06.06.2027', transfer: 'Transfer: Itravel', bundleId: '76654' }];
  const seen = browser(c, { form: true, dom, json: { pages: [[order(76614)]] } });
  await c.applyBusFilter('6572', ['2'], '27.12.2026');
  assert.deepEqual(await c.scanRows(), dom);
  assert.equal(seen.get.length, 1);
  await c.goToListPage(2);
  assert.match(seen.goto.at(-1), /index\?page=2$/);
  config.journalShadow = false;
  await c.applyBusFilter('6572', ['2'], '27.12.2026');
  assert.equal(seen.get.length, 1);
  config.journalShadow = true;
});

test('the chat page: the list, or the booking page when the list has no chat', async () => {
  const c = new TravelonClient();
  let seen = browser(c, { form: true });
  await c.openChatPage('76614');
  assert.deepEqual(seen.goto, [config.requestsUrl]);
  seen = browser(c, { form: false, bus: false });
  await c.openChatPage('76614');
  assert.deepEqual(seen.goto, [config.requestsUrl, c.editUrl('76614')]);
});
