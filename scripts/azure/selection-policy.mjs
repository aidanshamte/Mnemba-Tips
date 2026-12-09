// Owner-approved step only: record activation or deactivation of the possible-selection policy (append-only).
//   node scripts/azure/selection-policy.mjs status
//   node scripts/azure/selection-policy.mjs activate --confirm "note"
//   node scripts/azure/selection-policy.mjs deactivate --confirm "note"
// Forecasts saved before an activation keep the previous policy; deactivation affects forecasts saved after it only.
import {createPool, postgresDatabase} from '../../lib/azure/postgres.mjs';
import {Store} from '../../lib/football/store.mjs';
import {loadSelectionPolicy, recordSelectionDecision} from '../../lib/football/selection-policy.mjs';

const [cmd, flag, note = ''] = process.argv.slice(2);
const pool = createPool(), s = new Store(postgresDatabase(pool));
try {
  if (cmd === 'activate' || cmd === 'deactivate') {
    if (flag !== '--confirm') throw Error('Pass --confirm (owner approval required)');
    await recordSelectionDecision(s, cmd === 'activate' ? 'activated' : 'deactivated', Date.now(), note);
  } else if (cmd !== 'status') throw Error('Usage: status | activate --confirm "note" | deactivate --confirm "note"');
  const p = await loadSelectionPolicy(s);
  console.log('selection_policy ' + JSON.stringify({events: p.events.map(e => ({at: new Date(e.at).toISOString(), state: e.state})), activeNow: p.at(Date.now())}));
} finally { await pool.end(); }
