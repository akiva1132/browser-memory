/**
 * A new connection to Playwright MCP starts on whatever tab it finds, so after
 * every way of losing the old one the session has to be back in its own tab
 * before anything runs, and an action that may have happened is not repeated.
 *
 * What it guards: a worker's click landing in another worker's tab, on a bank.
 */
import assert from 'node:assert/strict';
import path from 'node:path';

import { Harness, textOf } from '../harness.ts';
import { OwnStack, sleep } from '../ownStack.ts';

const IDLE_MS = 3000;
const stack = await OwnStack.start(3);
const theirs = new Set((await stack.pages()).map(page => page.id));
const env = {
  PLAYWRIGHT_MCP_URL: stack.mcp, BROWSER_CDP_URL: stack.cdp, BROWSER_IDLE_MS: String(IDLE_MS),
  PLAYWRIGHT_MCP_OUTPUT_DIR: path.join(stack.dir, 'output'), BROWSER_ASK_HQ: 'off',
};
const agent = await Harness.start(path.join(stack.dir, 'memory'), env);

const here = async (): Promise<string> => {
  const body = await agent.text('browser_evaluate', { function: '() => "at:" + location.pathname + ":" + document.querySelector("input")?.value' });
  return /"at:([^"]*)"/.exec(body)?.[1] ?? body;
};
const own = async () => (await stack.pages()).filter(page => !theirs.has(page.id));
const type = (value: string) => agent.call('browser_evaluate', { function: `() => { document.querySelector('input').value = '${value}' }` });
const click = () => agent.call('browser_click', { target: 'button', element: 'Pay' });

try {
  await agent.call('browser_navigate', { url: `${stack.site}/mine` });
  await type('120');
  assert.equal(await here(), '/mine:120');
  const [mine] = await own();
  assert.ok(mine);
  // A new connection starts on the newest tab, so somebody else's has to be newer than ours for this to test anything.
  theirs.add((await stack.open('/bank-late')).id);

  await sleep(IDLE_MS + 2500);
  assert.equal((await stack.pages()).length, theirs.size + 1, 'letting an idle connection go closes no tab, ours or theirs');
  assert.equal(await here(), '/mine:120', 'after idling: the same tab, with what was typed in it');
  console.log('  an idle connection is let go, and the next call is back in the same tab');

  await stack.stopServer();
  await stack.startServer();
  const restarted = await click();
  assert.ok(!restarted.isError, textOf(restarted));
  await sleep(300);
  assert.deepEqual(stack.clicks, ['/click/mine'], 'one click, in our tab');
  assert.equal(await here(), '/mine:120');
  assert.equal((await own()).length, 1, 'and no tab was added');
  console.log('  after a restart the click lands once, in the same tab');

  // Killed under a call that already acted: the answer is lost, the click is not.
  stack.clicks.length = 0;
  const cut = agent.call('browser_run_code_unsafe', {
    code: 'async page => { await page.click("button"); await page.waitForTimeout(20000); }',
  });
  await sleep(4000);
  assert.deepEqual(stack.clicks, ['/click/mine']);
  await stack.stopServer();
  await stack.startServer();
  const answer = await cut;
  assert.ok(answer.isError);
  assert.match(textOf(answer), /may have happened/);
  assert.equal(await here(), '/mine:120');
  assert.deepEqual(stack.clicks, ['/click/mine'], 'the click was not repeated');
  console.log('  a call cut in the middle is reported, not repeated');

  await agent.call('browser_tabs', { action: 'new', url: `${stack.site}/second` });
  assert.match(await here(), /^\/second/);
  await stack.stopServer();
  await stack.startServer();
  assert.match(await here(), /^\/second/, 'the tab it was working in, not the first one');
  console.log('  it returns to the tab it was in, not only to its first');

  await agent.call('browser_tabs', { action: 'close' });
  assert.match(await here(), /^\/mine/, 'closing one of ours leaves us on another of ours');
  await fetch(`${stack.cdp}/json/close/${mine.id}`);
  await sleep(500);
  const moved = await click();
  assert.match(textOf(moved), /new blank tab/);
  assert.equal(stack.clicks.length, 1, 'with its tab closed, a click reaches nobody else\'s page');
  assert.equal((await own()).length, 1);
  console.log('  with its tab gone it gets a new one, never a neighbour');

  await agent.call('browser_navigate', { url: `${stack.site}/again` });
  await agent.call('browser_close');
  assert.equal((await own()).length, 0, 'browser_close closes the tab');
  await click();
  assert.equal(stack.clicks.length, 1, 'and the next call is not on somebody else\'s');
  console.log('  after browser_close the next call gets a tab of its own');

  await stack.stopServer();
  await agent.close();
  await sleep(3000);
  assert.deepEqual(new Set((await stack.pages()).map(page => page.id)), theirs, 'its tabs are closed, theirs are all there');
  console.log('  ending with the server down closes its own tab and no other');
} finally {
  await agent.close().catch(() => {});
  await stack.stop();
}
console.log('RECONNECT OK');
process.exit(0);
