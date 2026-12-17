import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

// Checked rows must clear when the visible list's query or scope changes (src/main.tsx).
// Source-level check: main.tsx has no React test harness.
test('checked rows clear on query, filter, project, or search-scope change', async () => {
 const source=await readFile(new URL('../src/main.tsx',import.meta.url),'utf8');
 const effect=source.match(/useEffect\(\(\)=>\{setAllSelected\(false\);setMarked\(\[\]\);[^\n]*?\},\[([^\]]*)\]\);/);
 assert.ok(effect,'list-change effect clears marked rows');
 for (const dep of ['nav','query','filter','projectFilter','searchKey']) assert.ok(effect[1].split(',').includes(dep),'dependency '+dep);
});
