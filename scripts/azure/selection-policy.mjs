// Owner-approved step only: record activation or deactivation of the possible-selection policy, one sport at a time
// (append-only rows in model_release_decisions; each sport has its own history and its own rollback).
//   node scripts/azure/selection-policy.mjs status
//   node scripts/azure/selection-policy.mjs activate   --sport football|basketball --confirm "note"
//   node scripts/azure/selection-policy.mjs deactivate --sport football|basketball --confirm "note"
// Forecasts/predictions saved before an activation keep the previous policy; a deactivation affects only those saved
// after it. Nothing already shown is re-selected.
import {createPool, postgresDatabase} from '../../lib/azure/postgres.mjs';
import {Store} from '../../lib/football/store.mjs';
import {loadSelectionPolicy, recordSelectionDecision} from '../../lib/football/selection-policy.mjs';

const args = process.argv.slice(2), cmd = args[0], opt = k => { const i = args.indexOf(k); return i > 0 ? args[i + 1] : undefined; };
const pool = createPool(), s = new Store(postgresDatabase(pool));
try {
  if (cmd === 'activate' || cmd === 'deactivate') {
    const sport = opt('--sport'), note = opt('--confirm');
    if (!['football', 'basketball'].includes(sport)) throw Error('Pass --sport football or --sport basketball (one sport per decision)');
    if (!note) throw Error('Pass --confirm "<note>" (owner approval required)');
    await recordSelectionDecision(s, cmd === 'activate' ? 'activated' : 'deactivated', Date.now(), note, sport);
  } else if (cmd !== 'status') throw Error('Usage: status | activate --sport <sport> --confirm "note" | deactivate --sport <sport> --confirm "note"');
  const p = await loadSelectionPolicy(s), cur = p.at(Date.now()), iso = t => t ? new Date(t).toISOString() : null;
  console.log('selection_policy ' + JSON.stringify({events: p.events.map(e => ({at: iso(e.at), sport: e.sport ?? 'both', state: e.state, version: e.version ?? null})),
    activeNow: {football: cur?.football ?? null, basketball: cur?.basketball ?? null, footballSince: iso(cur?.activatedAt?.football), basketballSince: iso(cur?.activatedAt?.basketball)}}));
} finally { await pool.end(); }
