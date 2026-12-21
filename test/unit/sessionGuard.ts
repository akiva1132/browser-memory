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
// A separate context has no cookies of the profile.
assert.equal(run(`async (page) => { const ctx = await page.context().browser().newContext(); await ctx.clearCookies(); }`), undefined);
// Asked for by the owner, said in the code.
assert.equal(run(`async (page) => { // end-session: עקיבא ביקש להחליף חשבון ב-X\n await p.goto('https://x.com/logout'); }`), undefined);
// Ordinary calls.
assert.equal(sessionHazard('browser_navigate', { url: 'https://www.facebook.com/groups/feed/' }), undefined);
assert.equal(sessionHazard('browser_navigate', { url: 'https://example.com/blog/logout-best-practices' }), undefined);
assert.equal(run(`async (page) => { return page.url(); }`, 'facebook.com'), undefined);
assert.equal(sessionHazard('browser_click', { element: 'Log out' }), undefined);

console.log('sessionGuard: ok');
