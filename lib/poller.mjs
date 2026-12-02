// One polling loop per view (date, filters). At most one request is in flight; when the view changes or unmounts the
// loop is stopped and its in-flight request aborted, so a slow earlier request can never block or overwrite the new
// view (regression: changing the basketball date during a request left the new date unloaded). Polling pauses while
// the page is hidden and refreshes immediately on return; each request has a timeout; errors back off via `delay`.
export function createPoller({request, delay, onData, onError, doc = globalThis.document, timeoutMs = 8000, setTimer = setTimeout, clearTimer = clearTimeout}) {
  let stopped = false, timer, inflight = null, fails = 0, last = null;
  const hidden = () => Boolean(doc?.hidden);
  const schedule = () => { clearTimer(timer); if (!stopped && !hidden()) timer = setTimer(tick, delay(last, fails)); };
  async function tick() {
    if (stopped || inflight || hidden()) return;
    const ctrl = new AbortController(), guard = setTimer(() => ctrl.abort(new Error('Request timed out')), timeoutMs); inflight = ctrl;
    try { const d = await request(ctrl.signal); if (!stopped) { last = d; fails = 0; onData(d); } }
    catch (e) { if (!stopped) { fails++; onError(e); } }
    finally { clearTimer(guard); if (inflight === ctrl) inflight = null; schedule(); }
  }
  const onVisible = () => { if (!hidden()) { clearTimer(timer); void tick(); } };
  doc?.addEventListener?.('visibilitychange', onVisible);
  void tick();
  return {stop() { stopped = true; clearTimer(timer); inflight?.abort(); inflight = null; doc?.removeEventListener?.('visibilitychange', onVisible); }};
}

/** Refresh interval: 10 s while something is live, otherwise 60 s; exponential backoff after errors (max 5 min). */
export const liveDelay = (live, failures) => failures ? Math.min(300000, 10000 * 2 ** failures) : live ? 10000 : 60000;
