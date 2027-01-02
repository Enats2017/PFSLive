// The app config is copied into the app and into every EAS update, so no secret may end up in it.
// Runs app.config.js with a fake token (never the real .env) and checks the result.
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const FAKE = 'sk.TEST-ONLY-not-a-real-token-1234567890';
// Only the Mapbox download token (sk.) is a real secret: it is needed while building, never in the app.
// The location licence keys must be in the app and only work for its bundle id.
process.env.RNMAPBOX_MAPS_DOWNLOAD_TOKEN = FAKE;

const mod = await import(pathToFileURL(path.resolve('app.config.js')).href);
const out = JSON.stringify(mod.default({ config: {} }));

let failed = 0;
const ck = (name, ok) => { console.log((ok ? 'PASS ' : 'FAIL ') + name); if (!ok) failed++; };
ck('the Mapbox download token is not in the app config', !out.includes(FAKE));
ck('the @rnmapbox/maps plugin is still there', out.includes('@rnmapbox/maps'));
console.log(`${failed ? 'FAILED' : 'OK'}: ${2 - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
