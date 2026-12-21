/**
 * The shared profile stays signed in (agent-company task 3533). The cases are the
 * real calls from the audit log that ended sessions, and the dev-server calls
 * that must keep working.
 */
import assert from 'node:assert/strict';

import { sessionHazard } from '../../src/browser/sessionGuard.ts';

const run = (code: string, host = '') => sessionHazard('browser_run_code_unsafe', { code }, host);

// 26/11: cleared all of facebook.com, datr included.
assert.match(run(`async (page) => { const ctx = page.context(); await ctx.clearCookies({domain:'.facebook.com'}); await p.goto('https://www.facebook.com/login/'); }`) ?? '', /clearCookies/);
// 20/12: signed the browser out of X.
assert.match(run(`async (page) => { await p.goto('https://x.com/logout', {waitUntil: 'domcontentloaded'}); }`) ?? '', /x\.com/);
assert.ok(sessionHazard('browser_navigate', { url: 'https://login.tailscale.com/logout' }));
assert.ok(sessionHazard('browser_tabs', { action: 'new', url: 'https://wise.com/login/logout?autoLogout=true' }));
// 20/11: wiped a real site's storage, which logged it out.
assert.ok(run(`async (page) => { await p.evaluate(() => localStorage.clear()); await p.goto('https://app.example.com/login'); }`));
assert.ok(sessionHazard('browser_evaluate', { function: '() => { localStorage.clear(); }' }, 'app.example.com'));
assert.ok(sessionHazard('browser_evaluate', { function: '() => fetch("/x"); Network.clearBrowserCookies' }, 'github.com'));

// Our own dev servers: clearing is fine.
assert.equal(run(`async (page) => { const p = page.context().pages().find(x => x.url().includes('localhost:5174')); await p.evaluate(() => localStorage.clear()); await p.goto('http://localhost:5174/login'); }`), undefined);
assert.equal(sessionHazard('browser_evaluate', { function: '() => localStorage.clear()' }, '127.0.0.1'), undefined);
assert.equal(sessionHazard('browser_navigate', { url: 'http://127.0.0.1:5394/logout' }), undefined);
// A separate context has no cookies of the profile, and nothing to clear: working in it is fine.
assert.equal(run(`async (page) => { const ctx = await page.context().browser().newContext(); const p = await ctx.newPage(); await p.goto('https://www.facebook.com/'); await ctx.close(); }`), undefined);
// Asked for by the owner, said in the code.
assert.equal(run(`async (page) => { // end-session: עקיבא ביקש להחליף חשבון ב-X\n await p.goto('https://x.com/logout'); }`), undefined);
// Ordinary calls.
assert.equal(sessionHazard('browser_navigate', { url: 'https://www.facebook.com/groups/feed/' }), undefined);
assert.equal(sessionHazard('browser_navigate', { url: 'https://example.com/blog/logout-best-practices' }), undefined);
assert.equal(run(`async (page) => { return page.url(); }`, 'facebook.com'), undefined);
assert.equal(sessionHazard('browser_click', { element: 'Log out' }), undefined);

console.log('sessionGuard: ok');

// ── after the review ─────────────────────────────────────────────────────────
// A profile-wide wipe is never local, whatever page it runs on.
assert.ok(run(`async (page) => { await page.context().clearCookies(); await p.goto('http://localhost:3000/'); }`), 'clearCookies() with no filter');
assert.ok(sessionHazard('browser_evaluate', { function: '() => 1; Network.clearBrowserCookies' }, 'localhost'));
// A named real site from a local page.
assert.ok(run(`async (page) => { await page.context().clearCookies({ domain: '.facebook.com' }); }`, 'localhost'));
assert.ok(run(`async (page) => { await page.context().clearCookies({ domain: /facebook\\.com$/ }); }`, 'localhost'));
assert.equal(run(`async (page) => { await page.context().clearCookies({ domain: 'localhost' }); }`, 'localhost'), undefined);
// newContext does not excuse clearing the shared one.
assert.ok(run(`async (page) => { const c = await page.context().browser().newContext(); await page.context().clearCookies({domain:'.x.com'}); }`));
// Relative sign-out paths, as in the audit log of 27/09.
assert.ok(sessionHazard('browser_evaluate', { function: "async () => { await fetch('/api/customer/logout', { method: 'POST' }); }" }, 'sendychat.app'));
assert.ok(sessionHazard('browser_evaluate', { function: "() => { location.href = '/logout'; }" }, 'github.com'));
assert.ok(sessionHazard('browser_evaluate', { function: "() => fetch('/account?action=logout')" }, 'example.com'));
assert.equal(sessionHazard('browser_evaluate', { function: "() => fetch('/api/logout')" }, 'localhost'), undefined);
// Tailscale and bare machine names are local.
assert.equal(sessionHazard('browser_navigate', { url: 'http://100.121.121.85:8080/logout' }), undefined);
assert.equal(sessionHazard('browser_navigate', { url: 'http://devbox:8080/logout' }), undefined);

console.log('sessionGuard (review): ok');

// ── after the narrow review ──────────────────────────────────────────────────
// `//` inside a string is not a comment: the code is checked as written.
assert.ok(run(`async (page) => { const u = 'https:' + '//www.facebook.com'; await page.context().clearCookies({ domain: '.facebook.com' }); }`));
assert.ok(run(`async (page) => { await page.setExtraHTTPHeaders({ accept: '*/*' }); await page.context().clearCookies(); }`));
// newContext in the code does not let a sign-out through, nor a clear of the shared context.
assert.ok(run(`async (page) => { const c = await page.context().browser().newContext(); await page.goto('https://x.com/logout'); }`));
assert.ok(run(`async (page) => { const n = await page.context().browser().newContext(); const ctx = await page.context(); await ctx.clearCookies(); }`));
// Any clearCookies without a literal dev-server domain, on any page.
for (const f of [`{name:'datr'}`, `{}`, `{ domain: d }`, `{ domain: 'localhost', name: 'x' }`])
  assert.ok(run(`async (page) => { await page.context().clearCookies(${f}); }`, 'localhost'), f);
assert.equal(run(`async (page) => { await page.context().clearCookies({ domain: '.localhost' }); }`, 'localhost'), undefined);
// The page decides: a "localhost" mention does not make code on facebook.com local.
assert.ok(sessionHazard('browser_evaluate', { function: "() => { /* localhost */ localStorage.clear(); }" }, 'facebook.com'));

console.log('sessionGuard (narrow review): ok');
