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
 *  3. Every argument of every console message is a handle, in every session, of
 *     which Playwright keeps the last 100,000. Only a page's owner can use them,
 *     so the others let go at once, and do not count that tab's messages again
 *     with every call, which made a new handle for each of the last 200.
 *
 * The last 10,000 requests and responses of the whole process are kept besides.
 * Do not lower that: the one knob for it covers the handles too, and on a chatty
 * page they are then let go while an answer that names them is on its way, which
 * kills the server ("Object with guid handle@... was not bound in the connection").
 *
 * 1 and 3 reach into Playwright (checked with @playwright/mcp 0.0.80;
 * `test/upstream` fails when it moves). What is not where expected is left
 * alone with a line in the log, and nothing here may throw: an exception from an
 * init page makes the tab unusable for that session.
 */
const OTHERS_TAB = 50;
// The agent reads these by position, so its own tab is cut rarely, and by half.
const OWN_TAB = 1000;

const LISTS = ['_requests', '_recentEventEntries'];

Buffer.poolSize = 0;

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
        .find(value => value && LISTS.every(name => Array.isArray(value[name])) && ['isCurrentTab', 'consoleMessageCount'].every(name => typeof value[name] === 'function'));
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
    const letGo = message => {
      if (!tab.isCurrentTab())
        message.args().forEach(handle => handle.dispose().catch(() => {}));
    };
    page.on('console', letGo);
    // Playwright has just read what the page printed before this session came.
    page.consoleMessages().then(messages => messages.forEach(letGo)).catch(() => {});
    const count = tab.consoleMessageCount;
    tab.consoleMessageCount = async () => tab.isCurrentTab() ? count.call(tab) : { total: 0, errors: 0, warnings: 0 };
    onEvent();
  } catch (error) {
    console.error('boundMemory:', error);
  }
};
