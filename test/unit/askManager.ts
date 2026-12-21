/**
 * Nothing from the browser reaches the owner (agent-company task 3533, 21/12/2026: a Stripe CAPTCHA on his Telegram,
 * «תסתדר עם זה לבד כמו שצריך לדבר עם המנהל»). With BROWSER_ASK_MANAGER set, a CAPTCHA and a consent banner are the
 * worker's, and the rest goes to the manager: no message, no screenshot and no phone link to the owner.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env['BROWSER_ASK_MANAGER'] = 'yoav';
const staging = mkdtempSync(join(tmpdir(), 'ask-staging-'));
process.env['BROWSER_ASK_MEDIA_DIR'] = staging;
process.env['BROWSER_CREDENTIALS_FILE'] = join(mkdtempSync(join(tmpdir(), 'ask-manager-')), 'vault.json');
const { askUserTools } = await import('../../src/browser/askUser.ts');
const { INSTRUCTIONS } = await import('../../src/gateway/instructions.ts');
import type { ToolResult } from '../../src/lib/toolResult.ts';

// A real file, so a staging copy would succeed if it were made.
const shotFile = join(mkdtempSync(join(tmpdir(), 'ask-shot-')), 'shot-1.png');
writeFileSync(shotFile, 'png');
const text = (value: string): ToolResult => ({ content: [{ type: 'text', text: value }] });
const called: string[] = [];
const call = async (name: string, args: Record<string, unknown>): Promise<ToolResult> => {
  called.push(name);
  if (name === 'browser_evaluate') return text(String(args['function']).includes('probe:') ? '"probe:https://checkout.stripe.com/pay marker:false"' : '"at:x"');
  if (name === 'browser_take_screenshot') return text(`Saved (${shotFile})`);
  return text('ok');
};
let asked = 0;
let handoffs = 0;
const ask = askUserTools({
  call,
  ask: async () => { asked++; return { ok: true }; },
  handoffs: { identity: 'shaked', create: async () => { handoffs++; return { ok: false, reason: 'x', noHq: true }; } } as never,
})[0]!;

await assert.rejects(ask.handle({ need: 'captcha', what: 'לסמן' }), /yourself first/);
await assert.rejects(ask.handle({ need: 'captcha', what: 'לסמן', attempts: 1 }), /attempts: 2/);
console.log('  a CAPTCHA is refused until two attempts of the worker');
await assert.rejects(ask.handle({ need: 'consent', what: 'לאשר עוגיות' }), /yours to handle/);
console.log('  a consent banner is the worker\'s');

for (const need of ['captcha', 'payment', 'form-field', 'other', 'login']) {
  const r = await ask.handle({ need, what: 'משהו', attempts: 2 });
  assert.match(r, /Not sent to the owner/);
  assert.match(r, /to: "yoav"/);
  assert.match(r, /checkout\.stripe\.com/);
  assert.ok(r.includes(shotFile));
}
assert.equal(asked, 0, 'no message to the owner');
assert.equal(handoffs, 0, 'no phone link to the owner');
assert.deepEqual(readdirSync(staging), [], 'nothing staged for sending');
console.log('  the rest goes to the manager, with a screenshot, and nothing to the owner');

assert.match(INSTRUCTIONS, /never sent one/);
assert.doesNotMatch(INSTRUCTIONS, /the moment you recognise one/);
console.log('askManager: ok');
