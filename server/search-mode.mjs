// Search v2 rollout mode, stored in a2z_private.mail_search_config (key 'search_mode').
// 'old'  : read and write the old table only (default when config was never read successfully).
// 'dual' : write old and v2 in the same transaction; read old.
// 'v2'   : read and write v2 only; the old table is not touched.
// Successful reads are cached for 10 s. A failed read keeps the last successful value, even after
// the cache expires, so a transient error never flips reads back to the old table.
// Unknown values from a successful read resolve to 'old'.
// With no last known value, only SQLSTATE 42P01 (config table not created yet, before 005b) resolves
// to 'old' (cached 10 s). Any other error throws: callers fail sync or fall back to IONOS.
const TTL_MS=10_000;
const MISSING_CONFIG_CODE='42P01';
const OLD_TABLE='mail_search_messages',V2_TABLE='mail_search_v2';
let cache=null;
let lastKnown=null;

export function resetSearchModeCache() {cache=null;lastKnown=null;}

export function normalizeSearchMode(value) {
 return value==='dual'||value==='v2'?value:'old';
}

export async function searchMode({query,now=Date.now}={}) {
 if (typeof query!=='function') return 'old';
 if (cache&&now()-cache.at<TTL_MS) return cache.mode;
 try {
  const result=await query("SELECT value FROM a2z_private.mail_search_config WHERE key='search_mode'",[]);
  const mode=normalizeSearchMode(String(result?.rows?.[0]?.value??'').trim());
  cache={mode,at:now()};
  lastKnown={mode};
  return mode;
 } catch(error) {
  if (lastKnown) return lastKnown.mode;
  if (error?.code===MISSING_CONFIG_CODE) {cache={mode:'old',at:now()};return 'old';}
  throw error;
 }
}

// Maps a mode to the table reads come from and every table writes must reach.
// Table names come from this fixed list only, never from request input.
export function tablesForMode(mode) {
 const normalized=normalizeSearchMode(mode);
 return {
  mode:normalized,
  readTable:normalized==='v2'?V2_TABLE:OLD_TABLE,
  writeTables:normalized==='old'?[OLD_TABLE]:normalized==='v2'?[V2_TABLE]:[OLD_TABLE,V2_TABLE],
 };
}
export const SEARCH_TABLES={old:OLD_TABLE,v2:V2_TABLE};
