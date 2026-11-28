import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PORTER } from '../src/plan';
import { activeTimer, alerts, compareToPlan, currentIndex, dueAt, emptyBrew, fermentSchedule, mmss } from '../src/engine';

const at = (iso: string) => ({ at: iso });

test('starts on the first step and moves past done ones', () => {
  const b = emptyBrew(PORTER);
  assert.equal(currentIndex(PORTER, b), 0);
  b.done.ro = at('2026-11-29T09:00:00Z');
  assert.equal(PORTER.steps[currentIndex(PORTER, b)].id, 'mill');
});

test('step ids are unique and due anchors exist', () => {
  const ids = PORTER.steps.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const s of PORTER.steps) if (s.due) assert.ok(ids.includes(s.due.after), s.id);
  for (const t of PORTER.timers) assert.ok(ids.includes(t.from) && ids.includes(t.until), t.id);
});

test('boil steps fall due from the 60 min addition, with snooze', () => {
  const b = emptyBrew(PORTER);
  const hop25 = PORTER.steps.find((s) => s.id === 'hop25')!;
  assert.equal(dueAt(hop25, b), null);
  b.done.hop60 = at('2026-11-29T13:00:00Z');
  assert.equal(dueAt(hop25, b)!.toISOString(), '2026-11-29T13:35:00.000Z');
  b.snooze.hop25 = 2;
  assert.equal(dueAt(hop25, b)!.toISOString(), '2026-11-29T13:37:00.000Z');
});

test('the boil timer counts down and alerts are future-only', () => {
  const b = emptyBrew(PORTER);
  b.done.hop60 = at('2026-11-29T13:00:00Z');
  const now = new Date('2026-11-29T13:34:20Z');
  const t = activeTimer(PORTER, b, now)!;
  assert.equal(t.label, 'Boil');
  assert.equal(mmss(t.remaining), '25:40');
  const a = alerts(PORTER, b, now).map((x) => x.id);
  assert.deepEqual(a, ['hop25', 'sanitise', 'flameout']);
  assert.deepEqual(alerts(PORTER, b, new Date('2026-11-29T13:50:00Z')).map((x) => x.id), ['flameout']);
});

test('the latest timer wins', () => {
  const b = emptyBrew(PORTER);
  b.done.doughin = at('2026-11-29T11:00:00Z');
  b.done.mashout = at('2026-11-29T12:02:00Z');
  assert.equal(activeTimer(PORTER, b, new Date('2026-11-29T12:05:00Z'))!.label, 'Mash out');
});

test('fermentation schedule matches the plan', () => {
  const s = fermentSchedule(PORTER);
  assert.equal(s.steps.length, PORTER.ferment.length);
  assert.equal(s.steps[0].temperature, 12);
  assert.equal(s.steps[0].manual_advance_only, true);
  assert.equal(s.steps[6].duration_hours, 504);
});

test('readings compare at the plan precision', () => {
  assert.deepEqual(compareToPlan('1.053', '1.052'), { text: 'On target', ok: true });
  assert.deepEqual(compareToPlan('1.048', '1.052'), { text: '−0.004 from plan', ok: false });
  assert.deepEqual(compareToPlan('5.7', '5.52'), { text: '+0.18 from plan', ok: false });
  assert.equal(compareToPlan('abc', '1.052'), null);
});

test('a timer closes when its until step is done', () => {
  const b = emptyBrew(PORTER);
  b.done.hop60 = at('2026-11-29T13:00:00Z');
  b.done.flameout = at('2026-11-29T14:00:00Z');
  assert.equal(activeTimer(PORTER, b, new Date('2026-11-29T14:01:00Z')), null);
});
