// Test preload: lets Node 20 import the project's .ts helpers and run React DOM without a browser.
// Newer Node strips types natively; this loader is then unused for .ts but harmless.
import {register} from 'node:module';
globalThis.navigator??={userAgent:'node'};
register('./ts-loader.mjs',import.meta.url);
