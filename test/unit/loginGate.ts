/**
 * A login the store can do never reaches the owner (agent-company task 3533): on 21/12 he was asked to sign in
 * to Facebook from his phone while its password sat in the store. `browser_ask_user` with need "login" is refused
 * until this session typed the stored password with `browser_credentials_fill`.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { askUserTools } from '../../src/browser/askUser.ts';
import { INSTRUCTIONS } from '../../src/gateway/instructions.ts';
import { credentialTools, untriedSignIn } from '../../src/browser/credentials.ts';
import type { ToolResult } from '../../src/lib/toolResult.ts';

const dir = mkdtempSync(join(tmpdir(), 'login-gate-'));
process.env['BROWSER_CREDENTIALS_FILE'] = join(dir, 'vault.json');
writeFileSync(process.env['BROWSER_CREDENTIALS_FILE'], JSON.stringify({
  'site.example': { username: 'me@example.com', password: 'pw', updated: '2026-12-21' },
  'sso.example': { googleAccount: 'me@example.com', updated: '2026-12-21' },
}));

const text = (value: string): ToolResult => ({ content: [{ type: 'text', text: value }] });
let url = 'https://www.site.example/login';
const call = async (name: string, args: Record<string, unknown>): Promise<ToolResult> => {
  if (name === 'browser_evaluate') {
    const fn = String(args['function']);
    return text(fn.includes('probe:') ? `"probe:${url} marker:false"` : `"at:${url}"`);
  }
  if (name === 'browser_tabs') return text('0: x (current)');
  return text('ok');
};
const ask = askUserTools({ call, ask: async () => ({ ok: false, reason: 'not sent in tests' }) })[0]!;
const fill = credentialTools({ call }).find(t => t.name === 'browser_credentials_fill')!;

// Stored and untried: refused, and told what to do.
assert.equal(untriedSignIn(url), 'site.example');
await assert.rejects(ask.handle({ need: 'login', what: 'להתחבר' }), /stored.*browser_credentials_fill/s);
console.log('  a login with an untried stored password is refused');

// A captcha on the same page is not a login: not refused by this.
await assert.rejects(ask.handle({ need: 'captcha', what: 'לסמן', timeoutSeconds: 5 }), (e: Error) => !/stored/.test(e.message));

// After the stored password was typed, the ask goes on (here it fails later, on delivery).
await fill.handle({ usernameRef: 'e1', passwordRef: 'e2' });
assert.equal(untriedSignIn(url), undefined);
await assert.rejects(ask.handle({ need: 'login', what: 'להתחבר' }), (e: Error) => !/stored/.test(e.message));
console.log('  after browser_credentials_fill it is not refused');

// Only a Google account stored, or nothing: not refused.
url = 'https://sso.example/login';
assert.equal(untriedSignIn(url), undefined);
url = 'https://nothing.example/login';
assert.equal(untriedSignIn(url), undefined);
// Without BROWSER_ASK_MANAGER the instructions keep asking the owner, as before.
assert.match(INSTRUCTIONS, /the moment you recognise one/);
assert.doesNotMatch(INSTRUCTIONS, /never sent one/);
console.log('loginGate: ok');
