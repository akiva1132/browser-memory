/**
 * The browser this session talks to, and the one tab it owns there.
 *
 * Everything in here is about a resource held for the length of a session: a
 * connection that outlives any single call, a tab claimed at the start and
 * handed back at the end, and a timer that reads the page's traffic after it has
 * settled. The dispatcher used to own all three as loose module variables and
 * poke at them from the middle of a tool call — `opened.add(path)`, compare
 * against `currentDomain`, flush the old domain's places, restart the timer —
 * which is four statements of bookkeeping inlined into the one function that
 * should be about routing a call.
 *
 * So the dispatcher now says what happened (`noteNavigation`) and this decides
 * what that means.
 */
import { PagesSeen } from '../capture/pagesSeen.ts';
import { prune } from '../lib/rotate.ts';
import { bodyOf, failure } from '../lib/toolResult.ts';
import type { ToolResult } from '../lib/toolResult.ts';
import {
  apiMap, audit, observer, OUTPUT_DIR, OUTPUT_KEEP_DAYS, places, session, tabs,
} from './context.ts';
import { callOn, disconnect, getLink, neverRan, retire } from './connection.ts';
import type { Link } from './connection.ts';
import { reportActivity } from './hq.ts';

/**
 * Each gateway process serves exactly one agent, so it takes exactly one tab.
 *
 * Playwright already tracks a current tab per MCP session — the problem is that
 * a fresh session adopts whatever page happens to exist instead of opening its
 * own. Measured with three concurrent agents: one of them navigated and got
 * back another agent's destination. On a navigate-and-report task that costs a
 * retry; on a fill-the-form-then-submit task it silently produces the wrong
 * result. Claiming a tab up front is what makes concurrent agents safe, and it
 * also stops an agent from steering a tab the user is reading.
 */
let hasTab = false;
/** The tab the agent works in: the one it was given, or another it opened or selected since. */
let current: string | undefined;
/** Every tab this session opened, as far as it knows. */
const mine = new Set<string>();

/**
 * The connection that was taken to this session's tab, and the taking of it.
 *
 * Kept per connection because the current tab is upstream's, per connection. A
 * new one (upstream restarted, or this one was let go while idle) adopts some
 * existing page: another agent's, or a bank's. It used to count as claimed
 * already, and the agent's click landed there.
 */
let standing: { on: Link; done: Promise<void> } | undefined;

/** Said to the agent once, with the next reply: it is no longer on the page it left. */
let tabNote: string | undefined;
export const takeTabNote = (): string | undefined => {
  const note = tabNote;
  tabNote = undefined;
  return note;
};

/** The tab is gone; the next call opens another. */
async function forgetTab(): Promise<void> {
  hasTab = false;
  current = undefined;
  mine.clear();
  await tabs.release().catch(() => {});
}

/** Bookkeeping calls: an error answer is a failure here, not a reply for the agent. */
async function ask(on: Link, name: string, args: Record<string, unknown>): Promise<string> {
  const result = await callOn(on, name, args);
  const body = bodyOf(result);
  if (result.isError)
    throw new Error(body.replace(/^### Error\s*/, '').slice(0, 300));
  return body;
}

/**
 * Which tab is which, by CDP target id: Playwright's listing has only an index,
 * a title and a URL, and two agents can be on the same URL. `all` is in the
 * listing's order. A page that does not answer is null rather than a wait.
 */
const WHERE = `async page => {
  const id = async p => {
    let cdp;
    try {
      cdp = await p.context().newCDPSession(p);
      return (await cdp.send('Target.getTargetInfo')).targetInfo.targetId;
    } catch { return null; } finally { cdp?.detach().catch(() => {}); }
  };
  const soon = p => Promise.race([id(p), page.waitForTimeout(3000).then(() => null, () => null)]);
  const all = await Promise.all(page.context().pages().map(soon));
  return { all, at: all[page.context().pages().indexOf(page)] ?? null };
}`;

type Where = { all: (string | null)[]; at: string | null };

async function where(on: Link): Promise<Where> {
  const body = await ask(on, 'browser_run_code_unsafe', { code: WHERE });
  const found = /^### Result\n(.*)$/m.exec(body)?.[1];
  if (!found)
    throw new Error('the browser did not say which tab this is');
  return JSON.parse(found) as Where;
}

async function goTo(on: Link, target: string): Promise<boolean> {
  const seen = await where(on);
  if (seen.at === target)
    return true;
  const index = seen.all.indexOf(target);
  if (index < 0) {
    // Not answering is not the same as gone, and opening another tab would abandon a half-filled form.
    if ((await tabs.targets().catch(() => undefined))?.includes(target))
      throw new Error('this session\'s tab is open but does not answer');
    return false;
  }
  await ask(on, 'browser_tabs', { action: 'select', index });
  // Indices shift when any tab closes, so the select is believed only once the tab says who it is.
  if ((await where(on)).at !== target)
    throw new Error('the tabs moved while returning to this session\'s tab');
  return true;
}

/** The tab the agent is in now. When its first one is closed, this one is recorded instead, so it is still handed back. */
async function workIn(target: string): Promise<void> {
  current = target;
  if (target === tabs.owned || !mine.has(target))
    return;
  const open = await tabs.targets().catch(() => undefined);
  if (open && !(tabs.owned && open.includes(tabs.owned)))
    await tabs.adopt(target);
}

/** Back to this session's tab on a new connection, or false when it is gone. */
async function returnToTab(on: Link): Promise<boolean> {
  const wanted = [...new Set([current, tabs.owned, ...mine])].filter(target => target !== undefined);
  if (!wanted.length)
    return false;
  let scratch: string | null = null;
  try {
    await where(on).catch(async error => {
      if (!/modal state/i.test((error as Error).message))
        throw error;
      // The page this connection was dropped on has a dialog open, and nothing runs there. Asked from a blank tab instead.
      await ask(on, 'browser_tabs', { action: 'new' });
      scratch = (await where(on)).at;
    });
    for (const target of wanted) {
      if (await goTo(on, target)) {
        await workIn(target);
        return true;
      }
    }
    return false;
  } finally {
    if (scratch)
      await tabs.discard(scratch);
  }
}

/**
 * Returns the target snapshot to claim against once the caller's own call has
 * returned, and only to the caller that caused the tab to be opened.
 *
 * Held in a local rather than a module variable because MCP may have several
 * calls in flight: a shared slot is consumed by whichever call returns first,
 * which is usually not the one that opened the tab. That call then diffs
 * against targets taken before a tab that does not exist yet, claims nothing,
 * and the tab is leaked.
 *
 * Throws when it cannot stand on a tab of its own, and then the agent's call is
 * not made: carrying on means acting on whatever page is current.
 */
async function ensureOwnTab(opensItsOwn: boolean): Promise<{ on: Link; claimAfter?: string[] | undefined }> {
  const on = await getLink();
  if (standing?.on === on) {
    await standing.done;
    return { on };
  }
  let claimAfter: string[] | undefined;
  const taking = { on, done: (async () => {
    if (hasTab) {
      if (await returnToTab(on))
        return;
      await forgetTab();
      tabNote = 'The tab this session was working in is gone, so this ran in a new blank tab. Navigate again.';
      audit.record({ tool: '_tabs', outcome: 'ok', note: 'the session\'s tab is gone; opening a new one' });
    }
    claimAfter = await openTab(on, opensItsOwn);
    hasTab = true;
  })() };
  standing = taking;
  // Cleared on failure, so the next call tries again instead of awaiting a rejection forever.
  await taking.done.catch(error => {
    if (standing === taking)
      standing = undefined;
    void retire(on);
    throw error;
  });
  return { on, claimAfter };
}

async function openTab(on: Link, opensItsOwn: boolean): Promise<string[] | undefined> {
  // Sweeping first means a session killed last time gets its tab closed now,
  // before this one adds another.
  const swept = await tabs.sweep().catch(() => 0);
  if (swept)
    audit.record({ tool: '_tabs', outcome: 'ok', note: `closed ${swept} tab(s) left by dead sessions` });
  // The upstream writes a page snapshot and two console logs per session into
  // its output directory and never removes any of them. Same moment, same
  // reasoning as the tabs: the start of a session is when clearing something
  // up cannot interrupt anyone.
  const pruned = await prune(OUTPUT_DIR, OUTPUT_KEEP_DAYS).catch(() => 0);
  if (pruned)
    audit.record({ tool: '_output', outcome: 'ok', note: `removed ${pruned} file(s) older than ${OUTPUT_KEEP_DAYS}d` });
  // undefined, not [], when the browser could not be asked: a diff against a
  // list that was never read makes every tab on the machine look like ours.
  const before = await tabs.targets().catch(() => undefined);
  // If the agent's own first move is to open a tab, that tab is ours — but it
  // does not exist yet, so the claim happens on the other side of the call.
  if (opensItsOwn)
    return before;
  if (!await openOwnWindow(on)) {
    await ask(on, 'browser_tabs', { action: 'new' });
    await noteClaim(await tabs.claim(before).catch(() => 'unenumerable' as const));
  }
  current = tabs.owned ?? (await where(on).catch(() => undefined))?.at ?? undefined;
  if (current)
    mine.add(current);
  return undefined;
}

/**
 * This session's tab in a window of its own, made current in the Playwright
 * session. Playwright notices the new page on its own; finding it means
 * matching the marker URL in the listing, which may take a moment to include
 * it. Anything short of selecting it gives the target back and returns false,
 * so the caller opens an ordinary tab the way it always did.
 */
async function openOwnWindow(on: Link): Promise<boolean> {
  const marker = `browser-memory-${process.pid}-${Date.now().toString(36)}`;
  const target = await tabs.openWindow(marker);
  if (!target)
    return false;
  const list = async (): Promise<string[]> =>
    bodyOf(await callOn(on, 'browser_tabs', { action: 'list' })).split('\n');
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      const line = (await list()).find(entry => entry.includes(marker));
      const index = line ? Number(/(\d+)/.exec(line)?.[1]) : NaN;
      if (Number.isFinite(index)) {
        await callOn(on, 'browser_tabs', { action: 'select', index });
        // Indices shift when any tab closes; only a listing that marks ours current proves the select landed.
        if ((await list()).some(entry => entry.includes(marker) && /current/i.test(entry))) {
          await tabs.adopt(target);
          return true;
        }
      }
    } catch {
      // The upstream restarting is ordinary; the attempts are the budget for it.
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  await tabs.discard(target);
  return false;
}

/**
 * A tab this session opened and could not put its name to is open for good: the
 * sweep only closes tabs with an ownership record, so unlike a session that is
 * killed — which leaves one — there is no route back to it. Recorded rather
 * than shrugged off, so a browser filling up with orphans is something anyone
 * can see in the log instead of something they notice weeks later.
 */
async function noteClaim(outcome: 'claimed' | 'unenumerable' | 'ambiguous'): Promise<void> {
  if (outcome === 'claimed')
    return;
  audit.record({
    tool: '_tabs',
    outcome: 'error',
    note: outcome === 'unenumerable'
      ? 'opened a tab but could not list targets to identify it — it will never be swept'
      : 'opened a tab at the same moment as another session — neither could be told apart, so it is unowned',
  });
}

/** Safe to ask twice: these only read the page. */
const READS = new Set([
  'browser_snapshot', 'browser_take_screenshot', 'browser_find', 'browser_wait_for',
  'browser_console_messages', 'browser_network_requests', 'browser_network_request',
]);
const onlyReads = (name: string, args: Record<string, unknown>): boolean =>
  READS.has(name) || (name === 'browser_tabs' && args['action'] === 'list');

/** Upstream lost Chrome under the same session. Its next call starts over on some other tab. */
const LOST_BROWSER = /has been closed|has disconnected|not connected|initializeServer/i;

/**
 * One call, on this session's tab, with one more try when that cannot do harm:
 * the call never reached the browser, or only reads it. A click or a send whose
 * answer was lost is reported, not repeated: it may have gone through.
 */
async function onOwnTab(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  for (let attempt = 0; ; attempt++) {
    const last = attempt > 0;
    const { on, claimAfter } = await ensureOwnTab(name === 'browser_tabs' && args['action'] === 'new')
        .catch(error => {
          // The agent's own call has not gone out yet, so starting over is free.
          if (!last && neverRan(error))
            return { on: undefined, claimAfter: undefined };
          throw error;
        });
    if (!on)
      continue;
    let result: ToolResult;
    try {
      result = await callOn(on, name, args);
    } catch (error) {
      void retire(on);
      if (!last && (neverRan(error) || onlyReads(name, args)))
        continue;
      if (neverRan(error))
        throw error;
      return failure(
          `The connection to the browser was lost during \`${name}\` (${(error as Error).message}). ` +
          `It may have happened: it was not repeated. Take a snapshot and check before doing it again.`);
    }
    on.modal = /^### Modal state/m.test(bodyOf(result));
    if (claimAfter) {
      await noteClaim(await tabs.claim(claimAfter).catch(() => 'unenumerable' as const));
      if (tabs.owned)
        mine.add(tabs.owned);
    }
    await noteTabChange(on, name, args, result);
    return result;
  }
}

/** Follows the agent between its tabs, so a new connection returns to the one it was in. */
async function noteTabChange(on: Link, name: string, args: Record<string, unknown>, result: ToolResult): Promise<void> {
  if (result.isError) {
    if (LOST_BROWSER.test(bodyOf(result)) && standing?.on === on)
      standing = undefined;
    return;
  }
  if (name === 'browser_close') {
    // Upstream closes no page here: it drops its browser, and the session's next call starts on some other tab.
    const closing = new Set([current, tabs.owned].filter(target => target !== undefined && mine.has(target)));
    for (const target of closing)
      await tabs.discard(target!);
    standing = undefined;
    await forgetTab();
    return;
  }
  if (name !== 'browser_tabs' || args['action'] === 'list')
    return;
  const at = (await where(on).catch(() => undefined))?.at ?? undefined;
  if (args['action'] === 'new' && at)
    mine.add(at);
  // Closing a tab leaves upstream on its neighbour, which may be another agent's.
  if (args['action'] === 'close' && !(at && mine.has(at))) {
    if (standing?.on === on)
      standing = undefined;
    current = undefined;
    return;
  }
  if (at)
    await workIn(at);
  else
    current = undefined;
}

/** Closed by the user, by the page itself, or with Chrome: upstream has moved on to a tab that is not this session's. */
async function tabIsGone(): Promise<boolean> {
  if (!hasTab || !current)
    return false;
  const open = await tabs.targets().catch(() => undefined);
  return open !== undefined && !open.includes(current);
}

/** A browser call made on this session's own tab, claiming one first if needed. */
export async function callUpstream(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  if (!name.startsWith('browser_'))
    return callOn(await getLink(), name, args);
  // hq records whatever tab appears during this call as this session's (hq.ts reportActivity), so the report
  // goes out before the call reaches the browser and the end after its answer.
  // With the tab it works in, so hq keeps that one (and only that one) touched, and adopts it if its opening was missed.
  const { lost, sent } = await reportActivity('begin', session, { target: tabs.owned });
  try {
    // hq closed this session's tab (left idle for hours). Playwright has moved its current tab to whatever is
    // left — somebody else's page — so the session opens a new one of its own before it touches anything.
    if (lost) {
      standing = undefined;
      await forgetTab();
      tabNote = 'This session\'s tab sat idle and was closed, so this ran in a new blank tab. Navigate again.';
      audit.record({ tool: '_tabs', outcome: 'ok', note: 'hq closed this session\'s idle tab; opening a new one' });
    } else if (await tabIsGone()) {
      standing = undefined;
    }
    return await onOwnTab(name, args);
  } finally {
    if (sent)
      void reportActivity('end', session, { target: tabs.owned, force: true });
  }
}

/**
 * The requests worth learning from are the ones a single-page app fires after
 * the navigation has already resolved, so reading the log at that moment
 * catches almost nothing. Deferred and never awaited: this is the gateway's
 * own bookkeeping and must not sit in front of the agent's next call.
 */
const MINE_AFTER_MS = 3000;
let mineTimer: ReturnType<typeof setTimeout> | undefined;

/** Where this session's tab has been — never the user's. */
const pages = new PagesSeen();

/** The site this session's tab is on, for anything that needs it by name. */
export const currentDomain = (): string => pages.domain;

async function mineApi(domain: string): Promise<void> {
  // Only on a connection that stands on this session's tab: a new one would read somebody else's traffic.
  const on = standing?.on;
  if (!on || on.retired)
    return;
  await standing?.done;
  const result = await callOn(on, 'browser_network_requests', { static: false });
  await apiMap.learn(domain, bodyOf(result), pages.paths);
}

/**
 * This agent went somewhere. Everything that follows from that is here rather
 * than at the call site: the path is a page because a navigation reached it,
 * the site it left has a place map worth writing out, and the new one has
 * traffic worth reading once it settles.
 */
export async function noteNavigation(domain: string, path: string): Promise<void> {
  const left = pages.domain;
  if (!pages.saw(domain, path))
    return;
  // Written out when the agent leaves the site, not on every hop: nothing reads
  // a place map before the next session. There is no site to leave on the first
  // navigation, and asking for one by an empty name used to mean "flush
  // everything" — which wrote the page just landed on straight to disk.
  if (left)
    await places.flush(left).catch(() => {});
  clearTimeout(mineTimer);
  mineTimer = setTimeout(() => void mineApi(domain).catch(() => {}), MINE_AFTER_MS);
}

/**
 * Hand the tab back when the agent goes away, or a browser used by many
 * short-lived agents fills up with abandoned pages.
 *
 * The last page is mined here rather than left to the timer: a turn that ends
 * within three seconds of its final navigation would otherwise throw away
 * exactly the traffic from the page the agent cared about most. It happens in
 * this process, before the tab closes, because this is the only place that
 * knows which tab is ours — a separate cleanup process would read whatever
 * page the user themselves happened to be on.
 */

/**
 * The one release in flight, shared by every trigger.
 *
 * A boolean here was the bug. Closing a stdio server fires at least two of the
 * three triggers — stdin end, then SIGTERM — and the second one used to find
 * `releasing` already true, return immediately, and run its own
 * `.finally(exit)` while the first was still four seconds deep in flushing the
 * observer and closing the tab. The process left in the middle of exactly the
 * work this function exists to guarantee: tab leaked, observations and places
 * lost. Returning the promise makes the second trigger wait for the first
 * rather than overtake it.
 */
let releasing: Promise<void> | undefined;

export function releaseTab(): Promise<void> {
  releasing ??= releaseNow();
  return releasing;
}

async function releaseNow(): Promise<void> {
  clearTimeout(mineTimer);
  /*
   * Flushed whether or not this session ever owned a tab.
   *
   * This used to return early on `!ownTab`, which reads as "nothing to hand
   * back" and meant "nothing to write down" — two different facts. A session
   * that lost its tab, or closed it, still has a flow and a place map from the
   * work it did there. The recording is the session's; the tab is only the
   * browser's.
   */
  // A task that ends on its last form would otherwise throw away the selectors
  // it just proved work, and the last site it was on would lose every place it
  // reached there — which for a single-domain task is all of them.
  await observer.flush().catch(() => {});
  await places.flush().catch(() => {});
  // Mining is given its own small budget so that a slow browser cannot eat the
  // whole shutdown window and leave the tab behind — the traffic is a bonus,
  // the tab is a debt.
  if (pages.domain) {
    await Promise.race([
      mineApi(pages.domain).catch(() => {}),
      new Promise(resolve => setTimeout(resolve, 1500)),
    ]);
  }
  /*
   * By its target id, never "close the current tab": after the upstream restarted
   * or let an idle connection go, the current tab of a new connection is somebody
   * else's page. Only where Chrome cannot be asked directly is the tool used, and
   * then only on a connection already standing on this session's tab.
   */
  const target = tabs.owned;
  if (target) {
    await tabs.discard(target);
    await tabs.release().catch(() => {});
  } else if (hasTab && standing && !standing.on.retired) {
    await Promise.race([
      callOn(standing.on, 'browser_tabs', { action: 'close' }).catch(() => {}),
      new Promise(resolve => setTimeout(resolve, 2500)),
    ]);
  }
  await disconnect();
  // Every other tab this session opened (run_code's newPage, a popup, a second browser_tabs new) is hq's to
  // close: it knows them, this process only ever knew the first.
  await reportActivity('bye', session);
}
