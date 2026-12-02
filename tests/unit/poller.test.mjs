// D. Changing the basketball date while an earlier request was running could prevent the new date from loading.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createPoller} from '../../lib/poller.mjs';
import {liveDelay} from '../../lib/poller.mjs';
const nextDelayForTest = (d, f) => liveDelay(Boolean(d?.live), f);

function harness() {
  const timers = new Map(); let id = 0;
  const doc = {hidden: false, l: new Set(), addEventListener(_, f) { this.l.add(f); }, removeEventListener(_, f) { this.l.delete(f); }, fire() { for (const f of this.l) f(); }};
  return {doc, timers, setTimer: (f, ms) => { timers.set(++id, {f, ms}); return id; }, clearTimer: t => timers.delete(t),
    runDelay: ms => { for (const [k, t] of [...timers]) if (t.ms === ms) { timers.delete(k); t.f(); } }};
}
const flush = () => new Promise(r => setImmediate(r));

test('D: a new date loads immediately even while the earlier date is still loading; the stale answer is dropped', async () => {
  const h = harness(), calls = [], shown = [];
  const pending = {};
  const request = view => signal => { calls.push(view); return new Promise((res, rej) => { pending[view] = res; signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), {name: 'AbortError'}))); }); };
  const start = view => createPoller({request: request(view), delay: nextDelayForTest, onData: d => shown.push(d), onError: () => {}, doc: h.doc, setTimer: h.setTimer, clearTimer: h.clearTimer});
  const a = start('2026-12-01'); assert.deepEqual(calls, ['2026-12-01']);
  a.stop(); const b = start('2026-12-02');            // the visitor changes the date mid-request
  assert.deepEqual(calls, ['2026-12-01', '2026-12-02'], 'the new date is requested at once');
  pending['2026-12-01']?.('old'); pending['2026-12-02']('new'); await flush();
  assert.deepEqual(shown, ['new'], 'only the current date is shown');
  b.stop();
});

test('no overlapping requests; hidden pages pause and refresh on return; errors back off', async () => {
  const h = harness(); let n = 0, fail = true; const errors = [];
  const p = createPoller({request: async () => { n++; if (fail) throw new Error('down'); return {live: true}; }, delay: nextDelayForTest, onData: () => {}, onError: e => errors.push(e.message), doc: h.doc, setTimer: h.setTimer, clearTimer: h.clearTimer});
  await flush(); assert.equal(n, 1); assert.deepEqual(errors, ['down']);
  assert.ok([...h.timers.values()].some(t => t.ms === 20000), 'backs off after an error');
  fail = false; h.runDelay(20000); await flush(); assert.equal(n, 2);
  assert.ok([...h.timers.values()].some(t => t.ms === 10000), '10 s while live');
  h.doc.hidden = true; h.runDelay(10000); await flush(); assert.equal(n, 2, 'no request while hidden');
  h.doc.hidden = false; h.doc.fire(); await flush(); assert.equal(n, 3, 'refreshes immediately on return');
  p.stop(); assert.equal(h.doc.l.size, 0);
});
