// Loads db/*.sql migrations into a PGlite instance for tests.
// 005a2 is a plain CREATE INDEX now; the CONCURRENTLY strip below is a harmless no-op kept for safety.
// db.exec runs a multi-statement script as one implicit transaction, so the keyword is removed
// here only. The migration file itself keeps CONCURRENTLY for production.
import {readFile} from 'node:fs/promises';

export async function applyMigration(db,name) {
 let sql=await readFile(new URL('../db/'+name,import.meta.url),'utf8');
 if (name.startsWith('005a2_')) sql=sql.replace(/\bCONCURRENTLY\b\s*/g,'');
 await db.exec(sql);
}
