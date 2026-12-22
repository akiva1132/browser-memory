/**
 * What may go wrong between a session and its tab while nothing restarts: a
 * worker's click must land in its own tab or nowhere, and it must be told.
 *
 * Each scenario is a way it once landed in somebody else's.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

import { Harness, textOf } from '../harness.ts';
import type { ToolResult } from '../harness.ts';
import { OwnStack, sleep } from '../ownStack.ts';

const stack = await OwnStack.start(3);
const failed: string[] = [];
let started = 0;

type Agent = {
  call: Harness['call'];
  visit: (where: string) => Promise<ToolResult>;
  /** Clicks the button of whatever page it is on, and says which that was. */
  click: () => Promise<ToolResult>;
  close: () => Promise<void>;
};

async function agent(extra: Record<string, string> = {}): Promise<Agent> {
  const harness = await Harness.start(path.join(stack.dir, `memory-${started++}`), {
    PLAYWRIGHT_MCP_URL: stack.mcp, BROWSER_CDP_URL: stack.cdp, BROWSER_IDLE_MS: '600000',
    PLAYWRIGHT_MCP_OUTPUT_DIR: path.join(stack.dir, 'output'), BROWSER_ASK_HQ: 'off', ...extra,
  });
  return {
    call: (name, args) => harness.call(name, args),
    visit: where => harness.call('browser_navigate', { url: `${stack.site}${where}` }),
    click: () => harness.call('browser_evaluate', {
      function: '() => { document.querySelector("button")?.click(); return "ran on " + location.href; }',
    }),
    close: () => harness.close(),
  };
}

const ranOn = (reply: ToolResult): string | undefined => /ran on ([^"\\#]*)/.exec(textOf(reply))?.[1]?.replace(stack.site, '');
const open = async (): Promise<string[]> => (await stack.pages()).map(page => page.url.replace(stack.site, ''));
const idOf = async (where: string): Promise<string> => {
  const page = (await stack.pages()).find(({ url }) => url === stack.site + where);
  assert.ok(page, `${where} is open`);
  return page.id;
};
const closeTab = async (where: string): Promise<void> => {
  await fetch(`${stack.cdp}/json/close/${await idOf(where)}`);
  await sleep(500);
};
const indexOf = (listing: ToolResult, where: string): number =>
  Number(new RegExp(`- (\\d+):.*\\(${stack.site}${where}\\)`).exec(textOf(listing))?.[1]);

/** Somebody else's tabs, and the clicks they must not get. */
async function scenario(name: string, run: () => Promise<void>): Promise<void> {
  if (!name.includes(process.env['ONLY'] ?? ''))
    return;
  stack.clicks.length = 0;
  const theirs = (await stack.pages()).filter(page => page.url.includes('/bank'));
  try {
    await run();
    await sleep(300);
    assert.deepEqual(stack.clicks.filter(url => url.includes('/bank')), [], 'nobody else\'s page was clicked');
    const left = new Set((await stack.pages()).map(page => page.id));
    assert.deepEqual(theirs.filter(page => !left.has(page.id)).map(page => page.url), [], 'and none of their tabs was closed');
    console.log(`  ${name}`);
  } catch (error) {
    failed.push(name);
    console.log(`  FAILED: ${name}\n    ${String((error as Error).message).split('\n').slice(0, 6).join('\n    ')}`);
  }
}

await scenario('the server\'s connection to Chrome drops, Chrome does not: the click is in our tab', async () => {
  const a = await agent();
  await stack.open('/bank-before');
  await a.visit('/drop');
  // More than once: where upstream lands after it reconnects depends on the order it finds the tabs in.
  for (let cut = 0; cut < 6; cut++) {
    await stack.open(`/bank-after-${cut}`);
    await sleep(3500);
    stack.cutChrome();
    await sleep(1000);
    assert.equal(ranOn(await a.click()), '/drop');
  }
  await a.close();
});

await scenario('an index from a listing made before the connection was let go still means the same tab', async () => {
  const a = await agent({ BROWSER_IDLE_MS: '2000' });
  await a.visit('/first');
  await a.call('browser_tabs', { action: 'new', url: `${stack.site}/extra` });
  await stack.open('/bank-late');
  const listing = await a.call('browser_tabs', { action: 'list' });
  await sleep(4500);
  const then = await a.call('browser_tabs', { action: 'select', index: indexOf(listing, '/first') });
  assert.equal(ranOn(await a.click()), '/first');
  await stack.open('/bank-later');
  await sleep(4500);
  await a.call('browser_tabs', { action: 'close', index: indexOf(then, '/extra') });
  assert.ok(!(await open()).includes('/extra'), 'the tab it named is the one that closed');
  assert.equal(ranOn(await a.click()), '/first');
  await a.close();
});

await scenario('an index that no longer names one tab is refused', async () => {
  const a = await agent();
  await a.visit('/first');
  // Seen only in passing, in the reply of another tool: two pages at one address cannot be told apart.
  await stack.open('/bank-twin');
  await stack.open('/bank-twin');
  await sleep(500);
  const seen = await a.call('browser_snapshot');
  const before = await stack.pages();
  const answer = await a.call('browser_tabs', { action: 'close', index: indexOf(seen, '/bank-twin') });
  assert.ok(answer.isError);
  assert.match(textOf(answer), /Nothing was done/);
  assert.equal((await stack.pages()).length, before.length);
  await a.close();
});

await scenario('a first call that opens a tab and fails leaves the session with one of its own', async () => {
  const a = await agent();
  await a.call('browser_tabs', { action: 'new', url: null as unknown as string });
  assert.equal(ranOn(await a.click()), 'about:blank');
  await a.close();
  await sleep(1500);
});

await scenario('a first call that opens a tab opens one, and a call beside it does not run elsewhere', async () => {
  for (const wait of [0, 10, 40]) {
    const a = await agent();
    const had = (await stack.pages()).length;
    const opening = a.call('browser_tabs', { action: 'new', url: `${stack.site}/beside` });
    await sleep(wait);
    assert.match(ranOn(await a.click()) ?? '', /^(\/beside|about:blank)$/);
    assert.ok(!(await opening).isError);
    assert.equal(ranOn(await a.click()), '/beside');
    assert.equal((await stack.pages()).length, had + 1);
    await a.close();
    await sleep(1000);
  }
});

await scenario('a call beside the closing of the tab does not run in a neighbour', async () => {
  for (const [name, args] of [['browser_close', {}], ['browser_tabs', { action: 'close' }]] as const) {
    for (const wait of [0, 8, 20, 40]) {
      const a = await agent();
      await a.visit('/closing');
      const closing = a.call(name, args);
      await sleep(wait);
      assert.doesNotMatch(ranOn(await a.click()) ?? '', /bank/);
      await closing;
      await a.close();
    }
  }
});

await scenario('with no answer on which tabs are open, a click whose tab is gone does not run', async () => {
  let deaf = false;
  const chrome = http.createServer((request, response) => void (async () => {
    if (deaf && request.url!.startsWith('/json/list'))
      await sleep(4000);
    response.end(await (await fetch(stack.cdp + request.url!, { method: request.method! })).text());
  })());
  await new Promise<void>(resolve => chrome.listen(0, '127.0.0.1', resolve));
  const a = await agent({ BROWSER_CDP_URL: `http://127.0.0.1:${(chrome.address() as AddressInfo).port}` });
  await a.visit('/deaf');
  await closeTab('/deaf');
  deaf = true;
  const answer = await a.click();
  assert.equal(ranOn(answer), undefined);
  assert.ok(answer.isError);
  deaf = false;
  assert.equal(ranOn(await a.click()), 'about:blank', 'and once it answers, a new tab');
  await a.close();
  chrome.close();
});

await scenario('a new tab whose navigation failed is still the tab it is in', async () => {
  const a = await agent();
  await a.visit('/first');
  await a.call('browser_tabs', { action: 'new', url: 'http://127.0.0.1:1/' });
  await a.visit('/second');
  await stack.stopServer();
  await stack.startServer();
  assert.equal(ranOn(await a.click()), '/second');
  await a.close();
});

await scenario('its tab closed under it: the click does not move to another of its tabs, and it is told', async () => {
  const a = await agent();
  await a.visit('/first');
  await a.call('browser_tabs', { action: 'new', url: `${stack.site}/second` });
  await closeTab('/second');
  const answer = await a.click();
  assert.ok(answer.isError);
  assert.match(textOf(answer), /was closed, so `browser_evaluate` was not run/);
  assert.deepEqual(stack.clicks, []);
  assert.equal(ranOn(await a.click()), '/first', 'having been told, it goes on there');
  await a.close();
});

await scenario('a logged-out context it opened is not closed by idling', async () => {
  const a = await agent({ BROWSER_IDLE_MS: '1500' });
  await a.visit('/context');
  await a.call('browser_run_code_unsafe', {
    code: `async page => { const c = await page.context().browser().newContext(); await (await c.newPage()).goto('${stack.site}/logged-out'); }`,
  });
  await sleep(5000);
  assert.ok((await open()).includes('/logged-out'));
  await a.close();
});

await scenario('a dialog is answered in our tab, also when it opened after the reply', async () => {
  const a = await agent();
  await a.visit('/dialog');
  await stack.open('/bank-dialog');
  await a.call('browser_evaluate', { function: '() => { setTimeout(() => { document.title = "said " + confirm("sure?"); }, 1000); }' });
  await sleep(2000);
  const refused = await a.click();
  assert.match(textOf(refused), /modal state/i);
  assert.ok(!(await a.call('browser_handle_dialog', { accept: true })).isError);
  assert.equal((await stack.pages()).find(page => page.url.endsWith('/dialog'))?.title, 'said true');
  assert.equal(ranOn(await a.click()), '/dialog');
  await a.close();
});

await scenario('with a dialog open it can go to another of its tabs, come back and answer', async () => {
  const a = await agent();
  await a.visit('/asks');
  await a.call('browser_tabs', { action: 'new', url: `${stack.site}/other` });
  const listing = await a.call('browser_tabs', { action: 'select', index: indexOf(await a.call('browser_tabs', { action: 'list' }), '/asks') });
  const asked = await a.call('browser_evaluate', { function: '() => { document.title = "said " + confirm("sure?"); }' });
  assert.match(textOf(asked), /modal state/i);
  const over = await a.call('browser_tabs', { action: 'select', index: indexOf(listing, '/other') });
  assert.ok(!over.isError, textOf(over));
  assert.equal(ranOn(await a.click()), '/other');
  const back = await a.call('browser_tabs', { action: 'select', index: indexOf(over, '/asks') });
  assert.ok(!back.isError, textOf(back));
  assert.ok(!(await a.call('browser_handle_dialog', { accept: true })).isError);
  assert.equal((await stack.pages()).find(page => page.url.endsWith('/asks'))?.title, 'said true');
  assert.equal(ranOn(await a.click()), '/asks');
  await a.close();
});

await scenario('checking the tab before every call leaves nothing behind in the server', async () => {
  const a = await agent();
  await a.visit('/many');
  for (let call = 0; call < 20; call++)
    await a.call('browser_snapshot');
  const left = await a.call('browser_run_code_unsafe', { code: `async page => {
    const tab = Object.getOwnPropertySymbols(page).map(symbol => page[symbol]).find(value => value?.modalStates);
    return 'listeners ' + tab.listenerCount('modalState');
  }` });
  // One is the call that asks, and upstream loses another when a page changes under it.
  assert.ok(Number(/listeners (\d+)/.exec(textOf(left))?.[1]) < 5, textOf(left));
  await a.close();
});

const PROCEDURE = {
  url: stack.site, origin: stack.site, name: 'own_tab_title', description: 'The title of the page.',
  code: 'return { title: document.title };',
};
await scenario('a procedure refused because its tab closed is not counted against it', async () => {
  const a = await agent();
  await a.visit('/saved');
  const saved = await a.call('procedure_save', PROCEDURE);
  assert.ok(!saved.isError, textOf(saved));
  for (let time = 0; time < 2; time++) {
    await a.call('browser_tabs', { action: 'new', url: `${stack.site}/doomed` });
    await closeTab('/doomed');
    assert.match(textOf(await a.call(PROCEDURE.name, {})), /was not run/);
  }
  const then = await a.call(PROCEDURE.name, {});
  assert.ok(!then.isError, textOf(then));
  await a.close();
});

await scenario('what the page said meanwhile still reaches the worker', async () => {
  const a = await agent();
  await a.visit('/said');
  // The gateway reads the page's traffic three seconds after a visit, and that reply takes what was kept till then.
  await sleep(4500);
  await a.call('browser_evaluate', { function: '() => { setTimeout(() => console.error("payment failed"), 2000); }' });
  await sleep(4000);
  assert.match(textOf(await a.call('browser_snapshot')), /New console entries/);
  await a.close();
});

await stack.stop();
assert.deepEqual(failed, []);
console.log('OWN TAB OK');
process.exit(0);
