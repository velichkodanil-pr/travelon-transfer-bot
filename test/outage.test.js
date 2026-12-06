import { test } from 'node:test';
import assert from 'node:assert/strict';
import { step, problemsOf } from '../src/outage.js';

const H = 3600 * 1000;
const t0 = new Date('2026-12-05T08:00:00Z');

test('outage: no alert before 24 h, one alert a day after, «відновилось» once', () => {
  const p = [{ key: 'itravel', text: 'Itravel: вхід у кабінет не вдається (429); без повідомлення 91 заявок' }];
  let r = step({}, p, { now: t0 });
  assert.equal(r.messages.length, 0);
  r = step(r.state, p, { now: new Date(+t0 + 23 * H) });
  assert.equal(r.messages.length, 0);
  r = step(r.state, p, { now: new Date(+t0 + 24 * H) });
  assert.equal(r.messages.length, 1);
  assert.match(r.messages[0].text, /Itravel: вхід у кабінет не вдається/);
  r = step(r.state, p, { now: new Date(+t0 + 26 * H) }); // same Kyiv day
  assert.equal(r.messages.length, 0);
  r = step(r.state, p, { now: new Date(+t0 + 48 * H) }); // next day
  assert.equal(r.messages.length, 1);
  r = step(r.state, [], { now: new Date(+t0 + 49 * H) });
  assert.deepEqual(r.messages.map((m) => m.kind), ['up']);
  assert.deepEqual(r.state, {});
});

test('outage: a muted key is tracked but never sent', () => {
  const p = [{ key: 'itravel', text: 'Itravel: x' }];
  const r = step({ itravel: { since: t0.toISOString(), text: 'x', alertedDay: '' } }, p, { now: new Date(+t0 + 30 * H), mute: ['itravel'] });
  assert.equal(r.messages.length, 0);
  assert.ok(r.state.itravel);
});

test('outage: problemsOf — cycle failure, Itravel down, booking errors', () => {
  const ps = problemsOf({
    errors: ['75631: Eline: timeout'],
    bulgaria: { itravelDown: 'Login form not found', itravelSkipped: [1, 2, 3], errors: ['75631: Itravel message failed: [Itravel] Login form not found'] },
  });
  assert.deepEqual(ps.map((p) => p.key), ['itravel', 'errors']);
  assert.match(ps[1].text, /\(1\)/);
  assert.deepEqual(problemsOf({ errors: ['cycle: page.goto: Timeout'] }).map((p) => p.key), ['cycle']);
  assert.deepEqual(problemsOf({ errors: [] }), []);
});
