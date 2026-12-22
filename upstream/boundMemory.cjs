/**
 * Loaded into the shared Playwright MCP with `--init-page`: once per session per tab.
 *
 * Every session there follows every tab in the browser and keeps what it saw,
 * so memory grew as requests x sessions: 7GB in four hours on 22/12/2026, with
 * eleven sessions and a few bank pages that poll all day. Heap snapshots showed
 * three holders, and each is bounded here:
 *
 *  1. A session's list of a tab's requests and events is emptied only when that
 *     session navigates the tab. Nobody but its owner ever does.
 *  2. The body of a POST, however small, is cut from Node's shared 64KB pool and
 *     keeps the whole 64KB alive. Without the pool it costs its own size.
 *  3. Playwright's server side keeps 10,000 requests and 10,000 responses per
 *     connection before it drops old ones.
 *
 * 1 and 3 reach into Playwright (checked with @playwright/mcp 0.0.80;
 * `test/upstream` fails when they move). What is not where expected is left
 * alone with a line in the log, and nothing here may throw: an exception from an
 * init page makes the tab unusable for that session.
 */
const OTHERS_TAB = 50;
// The agent reads these by position, so its own tab is cut rarely, and by half.
const OWN_TAB = 1000;
/** Also the most element handles one `browser_run_code_unsafe` can hold at once, so not lower. */
const KEPT_PER_KIND = 4000;

const LISTS = ['_requests', '_recentEventEntries'];

Buffer.poolSize = 0;

try {
  require.main.require('playwright-core/lib/coreBundle').server.setMaxDispatchersForTest(KEPT_PER_KIND);
} catch (error) {
  console.error('boundMemory: could not lower what Playwright keeps per connection:', error.message);
}

function trim(tab) {
  const max = tab.isCurrentTab() ? OWN_TAB : OTHERS_TAB;
  for (const name of LISTS) {
    const list = tab[name];
    if (list.length > max)
      list.splice(0, list.length - max / 2);
  }
}

exports.default = async ({ page }) => {
  try {
    const tab = Object.getOwnPropertySymbols(page)
        .map(symbol => page[symbol])
        .find(value => value && LISTS.every(name => Array.isArray(value[name])) && typeof value.isCurrentTab === 'function');
    if (!tab) {
      console.error('boundMemory: Playwright\'s Tab is not where it was, so its lists are not bounded');
      return;
    }
    const onEvent = () => {
      try {
        trim(tab);
      } catch {}
    };
    for (const event of ['request', 'response', 'requestfailed', 'console', 'pageerror'])
      page.on(event, onEvent);
    onEvent();
  } catch (error) {
    console.error('boundMemory:', error);
  }
};
