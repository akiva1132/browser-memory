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
const { askUserTools, ownerCard } = await import('../../src/browser/askUser.ts');
const { hideTyped, AuditLog } = await import('../../src/lib/audit.ts');
const { readFileSync } = await import('node:fs');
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

// What only the owner can give: one card in the app, by the company's `ask`, with no screenshot and no link.
const cards: Record<string, RegExp> = {
  code: /"קוד אימות מ-\u2060checkout\.stripe\.com"/,
  approve: /"אישור באפליקציה של checkout\.stripe\.com"\. question: .* options: \["סיום"\]/,
  payment: /"פרטי תשלום ל-\u2060checkout\.stripe\.com"/,
  login: /"סיסמה ל-\u2060checkout\.stripe\.com".*browser_credentials_save.*browser_credentials_fill/,
  'form-field': /"פרט חסר ב-\u2060checkout\.stripe\.com"/,
};
for (const [need, headline] of Object.entries(cards)) {
  const shots = called.filter((n) => n === 'browser_take_screenshot').length;
  const r = await ask.handle({ need, what: 'הקוד שהתקבל ב-SMS' });
  assert.match(r, /company's `ask`/);
  assert.match(r, headline);
  assert.match(r, /no screenshot/);
  assert.doesNotMatch(r, /tell\` \(to:/);
  assert.equal(called.filter((n) => n === 'browser_take_screenshot').length, shots, `${need}: no screenshot taken`);
}
console.log('  what only the owner can give is one card in the app, with no screenshot');

// The rest that is stuck: to the manager, with the worker's screenshot.
for (const need of ['captcha', 'other']) {
  const r = await ask.handle({ need, what: 'משהו', attempts: 2 });
  assert.match(r, /Not sent to the owner/);
  assert.match(r, /to: "yoav"/);
  assert.match(r, /checkout\.stripe\.com/);
  assert.ok(r.includes(shotFile));
}
assert.equal(asked, 0, 'no Telegram message to the owner');
assert.equal(handoffs, 0, 'no phone link to the owner');
assert.deepEqual(readdirSync(staging), [], 'nothing staged for sending');
console.log('  the rest goes to the manager, with a screenshot, and nothing from the browser to the owner');

// No page address: Hebrew headlines, with no hyphen hanging off nothing.
for (const need of ['code', 'approve', 'payment', 'login', 'form-field']) {
  const h = /copied exactly[^"]*"([^"]*)"/.exec(ownerCard(need, '', 'x'))![1]!;
  assert.doesNotMatch(h, /-/, need);
  assert.doesNotMatch(h, /האתר/, need);
}
console.log('  without a page address the headline is plain Hebrew');

// What is typed is not kept in the audit log: it can be the owner's code, password or card.
assert.deepEqual(hideTyped('browser_type', { ref: 'e1', text: '4580123412341234' }), { ref: 'e1', text: '«typed, 16 chars»' });
assert.deepEqual(hideTyped('browser_fill_form', { fields: [{ name: 'cvv', value: '123' }] }), { fields: [{ name: 'cvv', value: '«typed, 3 chars»' }] });
assert.equal((hideTyped('browser_credentials_save', { domain: 'x', password: 'pw' }) as { password: string }).password, '«typed, 2 chars»');
assert.deepEqual(hideTyped('browser_click', { ref: 'e2' }), { ref: 'e2' });
const auditDir = mkdtempSync(join(tmpdir(), 'audit-'));
new AuditLog(auditDir, 's1').record({ tool: 'browser_type', args: { ref: 'e1', text: '4580123412341234' }, outcome: 'ok', ms: 1 });
const line = readFileSync(join(auditDir, 'audit.jsonl'), 'utf8');
assert.ok(line.includes('typed, 16 chars') && !line.includes('4580123412341234'), 'the written line hides it');
console.log('  typed values are hidden in the audit log');

assert.match(INSTRUCTIONS, /never sent one/);
assert.doesNotMatch(INSTRUCTIONS, /the moment you recognise one/);
console.log('askManager: ok');
