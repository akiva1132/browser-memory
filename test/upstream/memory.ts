/**
 * What a session keeps about tabs it does not use has to stay small, whatever
 * those tabs do. Read from inside the server, because the size of the process
 * takes hours to tell and this takes seconds.
 *
 * It reaches into Playwright exactly where `upstream/boundMemory.cjs` does, so
 * an upgrade that moves things fails here and not on the shared browser.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { bodyOf } from '../../src/lib/toolResult.ts';
import type { ToolResult } from '../../src/lib/toolResult.ts';
import { OwnStack, sleep } from '../ownStack.ts';

const PROBE = `async page => {
  const tab = Object.getOwnPropertySymbols(page).map(symbol => page[symbol]).find(value => value?._requests);
  const handles = [...page._connection._objects.values()].filter(object => object._type === 'JSHandle').length;
  return tab.context.tabs().map(other => ({
    handles,
    own: other.isCurrentTab(),
    requests: other._requests.length,
    events: other._recentEventEntries.length,
    body: Math.max(0, ...other._requests.map(request => request.postDataBuffer()?.buffer.byteLength ?? 0)),
  }));
}`;

const stack = await OwnStack.start(3, 100);
try {
  const clients = await Promise.all([1, 2].map(async () => {
    const client = new Client({ name: 'memory', version: '1.0.0' }, { capabilities: {} });
    await client.connect(new StreamableHTTPClientTransport(new URL(stack.mcp)));
    await client.callTool({ name: 'browser_tabs', arguments: { action: 'new' } });
    return client;
  }));
  // Calls, because each one looks at every tab.
  for (let second = 0; second < 10; second++) {
    await sleep(1000);
    await Promise.all(clients.map(client => client.callTool({ name: 'browser_evaluate', arguments: { function: '() => 1' } })));
  }
  for (const client of clients) {
    const body = bodyOf(await client.callTool({ name: 'browser_run_code_unsafe', arguments: { code: PROBE } }) as ToolResult);
    const tabs = JSON.parse(/^### Result\n(.*)$/m.exec(body)?.[1] ?? assert.fail(body)) as
      { handles: number; own: boolean; requests: number; events: number; body: number }[];
    const busy = tabs.filter(tab => !tab.own && tab.requests);
    assert.equal(busy.length, 3, 'the busy tabs are followed, so the bound is what is measured');
    assert.ok(tabs[0]!.handles < 400, `what other tabs print is not held: ${tabs[0]!.handles} handles`);
    for (const tab of busy) {
      assert.ok(tab.requests <= 50 && tab.events <= 50, `another tab is kept short: ${JSON.stringify(tab)}`);
      assert.ok(tab.body > 0 && tab.body < 4096, `a 500 byte body costs its own size, not a 64KB pool: ${tab.body}`);
    }
  }
  assert.doesNotMatch(await fs.readFile(stack.log, 'utf8'), /boundMemory/, 'every part of the hook found its place in this Playwright');
  for (const client of clients)
    await client.close();
} finally {
  await stack.stop();
}
console.log('MEMORY OK');
process.exit(0);
