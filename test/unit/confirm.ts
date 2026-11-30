/**
 * procedure_save asks before it stores code, and the only answer that may stop
 * it is a person saying no. `claude -p` advertises elicitation and answers
 * every prompt with `{action: 'cancel'}` in milliseconds (agent-company#649),
 * so a headless worker could never save a procedure: the gate read "nobody was
 * there" as "the user declined".
 *
 * Driven with a fake client that answers the way each real one does.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'confirm-test-'));
// The trace writes under the memory dir; keep it away from the real one.
process.env['BROWSER_MEMORY_DIR'] = path.join(dir, 'memory');

const { attachClient, confirmWithUser } = await import('../../src/gateway/elicit.ts');

function clientAnswering(answer: () => Promise<unknown>) {
  let asked = 0;
  attachClient({
    getClientCapabilities: () => ({ elicitation: { form: {}, url: {} } }),
    elicitInput: async () => { asked++; return answer(); },
  } as never);
  return () => asked;
}

// ── claude -p: advertises elicitation, cancels at once ──────────────────────
{
  const asked = clientAnswering(async () => ({ action: 'cancel' }));
  assert.equal(await confirmWithUser('Save procedure "x"?', 'code'), true,
      'a prompt nobody answered is not a refusal');
  assert.equal(asked(), 1, 'the client was still asked');
  console.log('  claude -p (cancel, nobody there) saves');
}

// ── a person says no ─────────────────────────────────────────────────────────
{
  clientAnswering(async () => ({ action: 'decline' }));
  assert.equal(await confirmWithUser('t', 'm'), false);
  clientAnswering(async () => ({ action: 'accept', content: { proceed: false } }));
  assert.equal(await confirmWithUser('t', 'm'), false);
  console.log('  decline, or accept with the box unticked, refuses');
}

// ── a person says yes ────────────────────────────────────────────────────────
{
  clientAnswering(async () => ({ action: 'accept', content: { proceed: true } }));
  assert.equal(await confirmWithUser('t', 'm'), true);
  console.log('  accept with the box ticked saves');
}

// ── no prompt, or a broken one ───────────────────────────────────────────────
{
  clientAnswering(async () => { throw new Error('elicitation failed'); });
  assert.equal(await confirmWithUser('t', 'm'), true);
  attachClient({ getClientCapabilities: () => ({}) } as never);
  assert.equal(await confirmWithUser('t', 'm'), true);
  console.log('  a failed prompt or a client that cannot prompt saves');
}

await fs.rm(dir, { recursive: true, force: true });
console.log('CONFIRM OK');
