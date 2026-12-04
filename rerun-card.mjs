// Evidence for amd/gaia#9855: a re-run of a declined call on the permission card.
//
// Serves a built Agent UI from a local static server, lets the page send a
// message, and answers POST /api/chat/send with a real `text/event-stream` body
// carrying one permission_request — the same bytes the backend sends. The event
// goes through the shipping SSE parser, showPermissionRequest, the store and
// PermissionPrompt, so the screenshot is of the real path, not a test seam.
//
// Every other API route is answered by the repo's own `mockApi` from
// visual/fixtures.ts — the fixtures CI's screenshots are taken against.
//
//   node --experimental-strip-types rerun-card.mjs <webui-dir> <out.png>
//
// Lives outside the repo on purpose: the PR's diff stays the reviewed change.

import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join, extname } from 'node:path';
import { pathToFileURL } from 'node:url';

const [webuiDir, outPath] = process.argv.slice(2);
if (!webuiDir || !outPath) {
    console.error('usage: node --experimental-strip-types rerun-card.mjs <webui-dir> <out.png>');
    process.exit(2);
}
const dist = join(webuiDir, 'dist');
if (!existsSync(join(dist, 'index.html'))) {
    console.error(`no build at ${dist} — run \`vite build\` first`);
    process.exit(2);
}

// Both resolved from the Agent UI's own tree: this file lives outside the repo,
// and ES module resolution ignores NODE_PATH.
const require = createRequire(join(webuiDir, 'package.json'));
const { chromium } = require('@playwright/test');
const { mockApi, ANSWER_SESSION } = await import(pathToFileURL(join(webuiDir, 'visual', 'fixtures.ts')).href);

// The backend's own wording and layout, from Agent._rerun_question: three
// paragraphs, with the call set off by blank lines. Built the same way, from the
// same pieces (a person's no, the user's request, the rendered call).
// The backend's own words and layout (Agent._rerun_question): three paragraphs,
// the call set off by blank lines. The middle one is render_call's result — for
// a shell call that is the bare command, exactly as it would run.
const QUESTION = [
    'You declined `git fetch origin` earlier in this request. My next step to finish “tidy the repo” runs `git fetch origin main` another way:',
    'git fetch origin main',
    'I stopped instead of running it. Allow it once?',
].join('\n\n');

// Exactly the event sse_handler.py emits for a re-run: the question lifted off
// the arguments, needs_person set, and no always_scope (allowed once or not at all).
const permissionRequest = {
    type: 'permission_request',
    tool: 'run_shell_command',
    tool_label: 'running a shell command',
    confirm_id: 'c-rerun-1',
    args: {
        command: 'git fetch origin main',
        _risk_note: 'Can run any code with your permissions. It can read and write files, or send data, anywhere you can.',
    },
    risk: 'write',
    rerun_question: QUESTION,
    needs_person: true,
    timeout_seconds: 600,
    expires_at: Math.floor(Date.now() / 1000) + 600,
};
const sse = (events) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');

// A static server for dist/ with an SPA fallback, so no proxy or backend is needed.
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json' };
const server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    let file = join(dist, path);
    if (!existsSync(file) || !extname(path)) file = join(dist, 'index.html');
    try {
        res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' });
        res.end(readFileSync(file));
    } catch {
        res.writeHead(404);
        res.end();
    }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1100, height: 820 }, deviceScaleFactor: 2 });
page.on('pageerror', (e) => console.log(`  [page error] ${e.message}`));
const afterSend = [];
page.on('request', (r) => { if (r.url().includes('/api/')) afterSend.push(new URL(r.url()).pathname); });

// The repo's fixtures for everything, then this one route on top of them: a
// route registered later is matched first, so the stream is mine and the rest
// is theirs.
const unhandled = await mockApi(page);
// The backend holds the run's stream open while it waits for the person's
// answer, and a stream that ends dismisses the prompt (the run is over). A
// route's body can only be a finished one, so — as the repo's own visual tests
// do — the page's fetch answers this one URL with a ReadableStream that stays
// open. Every other request still goes out and meets the fixtures.
await page.addInitScript((line) => {
    const realFetch = window.fetch;
    window.fetch = (input, init) => (String(input).endsWith('/chat/send')
        ? Promise.resolve(new Response(new ReadableStream({
            start: (out) => out.enqueue(new TextEncoder().encode(line)),
        }), { headers: { 'Content-Type': 'text/event-stream' } }))
        : realFetch(input, init));
}, sse([
    { type: 'step_start', step: 1 },
    { type: 'tool_start', tool: 'run_shell_command', tool_label: 'running a shell command', args: { command: 'git fetch origin main' } },
    permissionRequest,
]));

await page.goto(`${origin}/#${ANSWER_SESSION}`);
await page.evaluate(() => document.fonts.ready);
await page.waitForTimeout(600);

const shown = (await page.locator('body').innerText()).split('\n').filter(Boolean).slice(0, 6);
console.log(`  page text (first lines): ${shown.join(' | ').slice(0, 220)}`);
console.log(`  routes the fixtures did not know: ${unhandled.length ? unhandled.join(', ') : '(none)'}`);

// Send a message the way a person does; the reply is the stream above.
const composer = page.locator('textarea').first();
await composer.waitFor({ state: 'visible', timeout: 15000 });
await composer.fill('tidy the repo');
await composer.press('Enter');
await page.waitForTimeout(2500);

// Did the stream reach the card? Say what happened before waiting on it, so a
// missed event is seen and not just a timeout.
console.log(`  chat/send requested: ${afterSend.includes('/api/chat/send') ? 'yes' : 'NO'}`);
console.log(`  card count: ${await page.locator('.perm-card').count()}`);
const afterText = (await page.locator('body').innerText()).split('\n').filter(Boolean);
console.log(`  page text (last 8 lines):\n${afterText.slice(-8).map((l) => '    | ' + l).join('\n')}`);

const card = page.locator('.perm-card').first();
await card.waitFor({ state: 'visible', timeout: 15000 });
await page.waitForTimeout(500);

const cardText = (await card.innerText()).replace(/[ \t]+\n/g, '\n');
const questionEl = page.locator('[data-testid="perm-rerun-question"]');
const buttons = (await card.getByRole('button').allInnerTexts()).map((b) => b.trim());
console.log(`  card text:\n${cardText.split('\n').map((l) => '    | ' + l).join('\n')}`);
console.log(`  rerun-question element present: ${(await questionEl.count()) > 0}`);
console.log(`  buttons: ${JSON.stringify(buttons)}`);
console.log(`  "always" offered: ${buttons.some((b) => /always/i.test(b))}`);

// The card alone, and the card in the page for context.
await card.screenshot({ path: outPath });
await page.screenshot({ path: outPath.replace(/\.png$/, '-page.png') });
console.log(`  wrote ${outPath}`);

await browser.close();
server.close();
