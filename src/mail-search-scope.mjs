export function dateOnly(value) {
 if (typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
 const date=new Date(value+'T12:00:00Z');
 return Number.isFinite(date.getTime())&&date.toISOString().slice(0,10)===value?date:null;
}

export function scopedMailMatches(message,scope) {
 if (scope.folder&&message.folder!==scope.folder) return false;
 const day=message.date?.slice(0,10)||'';
 return (!scope.fromDate||day>=scope.fromDate)&&(!scope.toDate||day<=scope.toDate);
}

export function searchTerms(query) {
 return query.match(/(?:[^\s"]+|"[^"]*")+/g)||[];
}

// Case and accent folding shared by the browser filter and the index search.
export function fold(value) {
 return String(value??'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
}

// A leading "-" excludes a term: -invoice, -from:noreply. A lone "-" is ignored.
export function splitNegation(term) {
 return term.length>1&&term[0]==='-'?{negated:true,term:term.slice(1)}:{negated:false,term};
}

// Search reads newest mail first. Each IMAP call scans a bounded UID window per folder (SEARCH_WINDOW),
// and one run keeps going until SEARCH_SCAN_LIMIT messages per folder are covered, enough hits are on
// screen, or the mailbox is exhausted. "Search older messages" starts the next 15,000.
export const SEARCH_WINDOW=4096;
export const SEARCH_SCAN_LIMIT=15000;
export const SEARCH_RESULT_TARGET=10;
export const SEARCH_MAX_CALLS=24;

// Folders whose scanned span has reached the limit are paused for this run but stay available for the next one.
export function splitByScanBudget(cursors,scanned,limit=SEARCH_SCAN_LIMIT) {
 const active=[],paused=[];
 for (const cursor of cursors) ((scanned[cursor.path]||0)>=limit?paused:active).push(cursor);
 return {active,paused};
}

export function addSpans(scanned,spans=[]) {
 for (const {path,span} of spans) if (Number.isFinite(span)&&span>0) scanned[path]=(scanned[path]||0)+span;
 return scanned;
}

// A failed folder stops the run so retries are user-driven instead of hammering a down folder.
export function shouldContinueSearch({activeCursors,resultsSeen,callsDone,failedFolders=0}) {
 return activeCursors>0&&failedFolders===0&&resultsSeen<SEARCH_RESULT_TARGET&&callsDone<SEARCH_MAX_CALLS;
}
