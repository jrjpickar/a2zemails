// Pure helpers for bulk mail actions on checked rows. No React, no network.

export const MAX_BULK_SELECTION = 200;
export const DEFAULT_BULK_CONCURRENCY = 4;

export type BulkResult = {ok:string[];failed:string[]};
export type BulkProgress = {done:number;total:number;ok:number;failed:number};

// Runs perId for each unique id with at most `concurrency` requests in flight.
// Never throws: a throwing perId marks that id failed. Results keep input order.
export async function runBulk(
 ids:readonly string[],
 perId:(id:string)=>unknown,
 {concurrency=DEFAULT_BULK_CONCURRENCY,onProgress}:{concurrency?:number;onProgress?:(progress:BulkProgress)=>void}={},
):Promise<BulkResult> {
 const unique=[...new Set(ids)];
 const total=unique.length;
 const outcome:(boolean|undefined)[]=new Array(total);
 const limit=Math.max(1,Math.min(Math.floor(Number.isFinite(concurrency)?concurrency:DEFAULT_BULK_CONCURRENCY),total||1));
 let next=0;
 let done=0;
 let okCount=0;
 const report=()=>{
  try {onProgress?.({done,total,ok:okCount,failed:done-okCount});} catch {/* progress hooks must not break the run */}
 };
 const worker=async()=>{
  while (next<total) {
   const index=next++;
   let succeeded=false;
   try {
    await perId(unique[index]);
    succeeded=true;
   } catch {
    succeeded=false;
   }
   outcome[index]=succeeded;
   done++;
   if (succeeded) okCount++;
   report();
  }
 };
 await Promise.all(Array.from({length:limit},worker));
 return {
  ok:unique.filter((_,index)=>outcome[index]===true),
  failed:unique.filter((_,index)=>outcome[index]===false),
 };
}

// Clip a selection to the per-run cap. `skipped` ids stay selected.
export function clipBulkSelection(ids:readonly string[]):{chosen:string[];skipped:string[]} {
 return {chosen:ids.slice(0,MAX_BULK_SELECTION),skipped:ids.slice(MAX_BULK_SELECTION)};
}

export type BulkToolbarState = {
 visible:boolean;
 label:string;
 deleteMode:'trash'|'forever';
 deleteLabel:string;
 deleteTitle:string;
 selectionFull:boolean;
};

// Toolbar copy and mode for the current selection and folder.
export function bulkToolbarState({count,folder}:{count:number;folder:string}):BulkToolbarState {
 const forever=folder==='Trash';
 return {
  visible:count>0,
  label:`${count} selected`,
  deleteMode:forever?'forever':'trash',
  deleteLabel:forever?'Delete forever':'Delete',
  deleteTitle:forever?'Delete selected forever':'Move selected to Trash',
  selectionFull:count>=MAX_BULK_SELECTION,
 };
}

// Result message, e.g. "12 deleted, 2 failed".
export function bulkResultMessage({verb,ok,failed}:{verb:string;ok:number;failed:number}):string {
 const parts=[];
 if (ok) parts.push(`${ok} ${verb}`);
 if (failed) parts.push(`${failed} failed`);
 return parts.length?parts.join(', '):`0 ${verb}`;
}

export function bulkForeverConfirmText(count:number):string {
 return `Delete ${count} ${count===1?'message':'messages'} forever? This cannot be undone.`;
}
