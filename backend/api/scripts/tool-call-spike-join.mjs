/* eslint-disable no-console */
// Joins the web call `spike:tools --voice` minted, from headless Chrome with a fake (muted)
// microphone, and records what the browser was sent until the call ends.
//
//   CHROME_PATH=/usr/bin/google-chrome node scripts/tool-call-spike-join.mjs <evidence dir>
import { createServer } from 'node:http';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { launch } from '../../../frontend/web/scripts/cdp.mjs';

const out = path.resolve(process.argv[2] ?? '.');
const tokenFile = path.join(out, 'voice-token.json');
const started = Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let token;
for (let i = 0; i < 60 && !token; i++) {
  try {
    if (statSync(tokenFile).mtimeMs > started - 2000) token = JSON.parse(readFileSync(tokenFile, 'utf8'));
  } catch {
    /* not minted yet */
  }
  if (!token) await sleep(1000);
}
if (!token) throw new Error(`no fresh ${tokenFile}; is spike:tools --voice running?`);

const PAGE = `<!doctype html><meta charset="utf-8"><title>spike</title><script type="module">
import { RetellClient } from 'https://esm.sh/retell-client-js-sdk@3.0.1';
const log = (window.__log = []);
const t0 = Date.now();
const put = (type, data) => log.push({ ms: Date.now() - t0, type, data });
const minted = ${JSON.stringify(token)};
// The SDK's own create-web-call is answered with the call the spike already minted.
const client = new RetellClient({ key: 'minted-by-the-spike', fetch: async () => new Response(JSON.stringify(minted), { status: 200, headers: { 'content-type': 'application/json' } }) });
const s = client.createWebCall({
  agent_id: minted.agent_id,
  hooks: {
    onStatus: (st) => { put('status', st); if (st === 'live') s.mute(); if (st === 'ended') window.__done = true; },
    onAgentStartTalking: () => put('agent_start_talking'),
    onAgentStopTalking: () => put('agent_stop_talking'),
    onUpdate: (u) => put('update', (u.transcript ?? []).slice(-2).map((l) => ({ role: l.role, content: l.content }))),
    onEnd: (e) => put('end', e ?? null),
    onError: (e) => { put('error', String(e?.message ?? e)); window.__done = true; },
  },
});
s.ready.catch((e) => put('ready_rejected', String(e)));
</script>`;
const server = createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE));
await new Promise((r) => server.listen(4478, r));

const b = await launch({ port: 9334, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
await b.goto('http://localhost:4478/');
console.log(`joined ${token.call_id}`);
for (let i = 0; i < 150; i++) {
  if (await b.evaluate('window.__done === true')) break;
  await sleep(1000);
}
const log = await b.evaluate('JSON.stringify(window.__log ?? [])');
writeFileSync(path.join(out, 'voice-browser.json'), JSON.stringify({ call_id: token.call_id, events: JSON.parse(log), console: b.logs.map((l) => l.replace(/(access_token|join_request)=[^\s&'"]+/g, '$1=<redacted>')) }, null, 2));
console.log(`wrote ${path.join(out, 'voice-browser.json')}`);
b.close();
server.close();
