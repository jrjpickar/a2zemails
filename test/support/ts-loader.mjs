import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {transformWithEsbuild} from 'vite';

export async function load(url,context,nextLoad) {
 if (!url.startsWith('file:')||!url.endsWith('.ts')) return nextLoad(url,context);
 const path=fileURLToPath(url);
 const {code}=await transformWithEsbuild(await readFile(path,'utf8'),path,{loader:'ts',format:'esm'});
 return {format:'module',source:code,shortCircuit:true};
}
