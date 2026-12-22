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
import { bodyOf, failure, unanswered, withNote } from '../lib/toolResult.ts';
import type { ToolResult } from '../lib/toolResult.ts';
import {
  apiMap, audit, observer, OUTPUT_DIR, OUTPUT_KEEP_DAYS, places, session, tabs,
} from './context.ts';
import { callOn, disconnect, getLink, holds, neverRan, openLink, retire, throwing } from './connection.ts';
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
 *
 * And taking it once is not enough. Upstream moves to somebody else's page
 * whenever this tab closes, whenever its own connection to Chrome drops, and on
 * every new connection to it, and it says so nowhere. So the browser is asked
 * which tab it is on before every call, by CDP target id, and a call is made
 * only when the answer is this one. No answer is not a yes.
 */
let current: string | undefined;
/** Every tab this session opened, as far as it knows. */
const mine = new Set<string>();
/** How many times the agent's tab went away and it was put in another of its own. */
let losses = 0;

/** Said to the agent once, with the next reply: it is no longer on the page it left. */
let tabNote: string | undefined;
export const takeTabNote = (): string | undefined => {
  const note = tabNote;
  tabNote = undefined;
  return note;
};

/** The tab is gone; the next call opens another. */
async function forgetTab(): Promise<void> {
  current = undefined;
  mine.clear();
  await tabs.release().catch(() => {});
}

/*
 * Calls that move between tabs run alone; the rest may overlap each other. MCP
 * sends the calls of one turn together, and a click that overlaps the closing
 * of its tab lands on whichever page upstream moved to.
 */
let moving: Promise<unknown> = Promise.resolve();
const running = new Set<Promise<unknown>>();
/** A call that has been out this long has reached its page. Waiting for a hung one would keep the agent from closing its tab. */
const REACHED_MS = 3000;

/** `still`: whether no move was asked for since this call began, so what it learned about the tab holds. */
async function together<T>(work: (still: () => boolean) => Promise<T>): Promise<T> {
  for (let seen; seen !== moving;) {
    seen = moving;
    await seen;
  }
  const turn = moving;
  const mark = work(() => moving === turn);
  const settled = mark.catch(() => {});
  running.add(settled);
  void settled.then(() => running.delete(settled));
  return mark;
}

function alone<T>(work: () => Promise<T>): Promise<T> {
  const turn = moving.then(async () => {
    await Promise.race([Promise.all(running), new Promise(resolve => setTimeout(resolve, REACHED_MS))]);
    return work();
  });
  moving = turn.catch(() => {});
  return turn;
}

/** The server answered, and where this session stands is still not certain. Not a lost connection. */
class Unsure extends Error {}

/** Bookkeeping calls: an error answer is a failure here, not a reply for the agent. */
async function ask(on: Link, name: string, args: Record<string, unknown>): Promise<string> {
  const result = await callOn(on, name, args);
  const body = bodyOf(result);
  if (result.isError)
    throw new Unsure(body.replace(/^### Error\s*/, '').slice(0, 300));
  return body;
}

/**
 * Which tab is which, by CDP target id: Playwright's listing has only an index,
 * a title and a URL, and two agents can be on the same URL. `all` is in the
 * listing's order. A page that does not answer is null rather than a wait.
 *
 * Answered by throwing, because an answer that succeeds takes with it the
 * console messages and downloads upstream was keeping for the agent's next one.
 */
const LOOK = (every: boolean): string => throwing(`const id = async p => {
    let cdp;
    try {
      cdp = await p.context().newCDPSession(p);
      return (await cdp.send('Target.getTargetInfo')).targetInfo.targetId;
    } catch { return null; } finally { cdp?.detach().catch(() => {}); }
  };
  const soon = async p => ({ url: p.url(), id: await Promise.race([id(p), page.waitForTimeout(3000).then(() => null, () => null)]) });
  const at = await soon(page);
  const all = ${every ? 'await Promise.all(page.context().pages().map(soon))' : '[]'};
  throw new Error('tabs:' + JSON.stringify({ at: at.id, all }));`);

type Seen = { id: string | null; url: string };
type Look = { at: string | null; all: Seen[]; modal?: undefined } | { modal: string };

const modalIn = (body: string): string | undefined =>
  /modal state/i.test(body) ? (body.match(/^- \[.*$/gm) ?? []).join('\n') : undefined;

async function look(on: Link, every: boolean): Promise<Look> {
  const body = bodyOf(await callOn(on, 'browser_run_code_unsafe', { code: LOOK(every) }));
  const found = /tabs:(\{.*\})/.exec(body)?.[1];
  if (found)
    return JSON.parse(found) as Look;
  const modal = modalIn(body);
  if (modal !== undefined)
    return { modal };
  throw new Unsure(`the browser did not say which tab this is: ${body.slice(0, 200)}`);
}

/** The tabs in a listing upstream wrote, by index. */
const listingIn = (body: string): { current: boolean; url: string }[] =>
  [...body.matchAll(/^- \d+:( \(current\))? \[.*\]\((.*?)\)(?: \[crashed\])?$/gm)]
      .map(line => ({ current: Boolean(line[1]), url: line[2]! }));

/**
 * The current tab when a dialog is open in it: no code runs there, but the
 * listing still names its address. An answer only when a single tab has it.
 */
async function behindDialog(on: Link, among: (id: string) => boolean = () => true): Promise<string | undefined> {
  const url = listingIn(await ask(on, 'browser_tabs', { action: 'list' })).find(tab => tab.current)?.url;
  const there = (await tabs.pages())?.filter(page => page.url === url && among(page.id));
  return there?.length === 1 ? there[0]!.id : undefined;
}

/** Whether a call made now on this connection lands in the agent's tab. */
async function onMyTab(on: Link): Promise<boolean> {
  if (!current || !on.placed)
    return false;
  const seen = await look(on, false);
  if (seen.modal === undefined)
    return seen.at === current;
  return seen.modal === on.modal || await behindDialog(on) === current;
}

/** Makes a tab current, or says it is gone. Throws when neither is certain. */
async function goTo(on: Link, target: string, raise = false): Promise<boolean> {
  const seen = await look(on, true);
  if (seen.modal !== undefined)
    throw new Unsure('a dialog is open in the browser');
  if (seen.at === target && on.placed && !raise)
    return true;
  const index = seen.all.findIndex(tab => tab.id === target);
  if (index < 0) {
    // Not answering is not the same as gone, and opening another tab would abandon a half-filled form.
    const open = await tabs.targets();
    if (!open || open.includes(target))
      throw new Unsure('this session\'s tab does not answer');
    return false;
  }
  const listing = listingIn(await ask(on, 'browser_tabs', { action: 'select', index }));
  // Indices shift when any tab closes, so the select is believed only once the tab says who it is.
  const after = await look(on, false);
  const there = after.modal === undefined
    ? after.at === target
    : listing[index]?.current && listing[index].url === seen.all[index]!.url;
  if (!there)
    throw new Unsure('the tabs moved while returning to this session\'s tab');
  on.modal = after.modal;
  on.placed = true;
  return true;
}

/** Nothing runs in a page with a dialog open, not even a look at the other tabs. That is done from a blank one, closed after. */
async function pastDialog<T>(on: Link, work: () => Promise<T>): Promise<T> {
  let blank: string | null = null;
  try {
    if ((await look(on, false)).modal !== undefined) {
      await ask(on, 'browser_tabs', { action: 'new' });
      const seen = await look(on, false);
      blank = seen.modal === undefined ? seen.at : null;
    }
    return await work();
  } finally {
    if (blank)
      await tabs.discard(blank);
  }
}

/** The tab the agent is in now. When its first one is closed, this one is recorded instead, so it is still handed back. */
async function workIn(target: string): Promise<void> {
  current = target;
  if (target === tabs.owned || !mine.has(target))
    return;
  const open = await tabs.targets();
  if (open && !(tabs.owned && open.includes(tabs.owned)))
    await tabs.adopt(target);
}

/** Back to this session's tab, or to another of its own, or false when there is none left. */
async function returnToTab(on: Link): Promise<boolean> {
  const wanted = [...new Set([current, tabs.owned, ...mine])].filter(target => target !== undefined);
  if (!wanted.length)
    return false;
  return pastDialog(on, async () => {
    for (const target of wanted) {
      if (await goTo(on, target)) {
        await workIn(target);
        return true;
      }
    }
    return false;
  });
}

/**
 * Puts this connection on a tab of this session's: the one it was in, another of
 * its own, or a new one (true). Throws when it cannot, and then the agent's call
 * is not made: carrying on means acting on whatever page is current.
 */
async function stand(on: Link): Promise<boolean> {
  if (await onMyTab(on))
    return false;
  const was = current;
  if (await returnToTab(on)) {
    if (current !== was)
      losses += 1;
    return false;
  }
  if (was) {
    await forgetTab();
    tabNote = 'The tab this session was working in is gone, so this ran in a new blank tab. Navigate again.';
    audit.record({ tool: '_tabs', outcome: 'ok', note: 'the session\'s tab is gone; opening a new one' });
  }
  await openTab(on);
  return true;
}

async function openTab(on: Link): Promise<void> {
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
  if (!await openOwnWindow(on)) {
    await ask(on, 'browser_tabs', { action: 'new' });
    const seen = await look(on, false);
    if (seen.modal !== undefined || !seen.at) {
      // The sweep only closes tabs with an ownership record, so this one stays open for good. Recorded, so it can be seen.
      audit.record({ tool: '_tabs', outcome: 'error', note: 'opened a tab but could not identify it — it will never be swept' });
      throw new Unsure('a new tab was opened but could not be identified');
    }
    await tabs.adopt(seen.at);
  }
  current = tabs.owned!;
  mine.add(current);
  on.placed = true;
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

/** Safe to ask twice: these only read the page. */
const READS = new Set([
  'browser_snapshot', 'browser_take_screenshot', 'browser_find', 'browser_wait_for',
  'browser_console_messages', 'browser_network_requests', 'browser_network_request',
]);
const onlyReads = (name: string, args: Record<string, unknown>): boolean =>
  READS.has(name) || (name === 'browser_tabs' && args['action'] === 'list');

const MOVED = (name: string): ToolResult => unanswered(
    `The tab you were working in was closed, so \`${name}\` was not run. You are now in another tab you opened. ` +
    'Take a snapshot to see it before going on.');

/**
 * One call, on this session's tab, with one more try when that cannot do harm:
 * the call never reached the browser, or only reads it. A click or a send whose
 * answer was lost is reported, not repeated: it may have gone through.
 */
async function onOwnTab(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const moves = name === 'browser_close' || (name === 'browser_tabs' && args['action'] !== 'list');
  // Listing, opening and naming a tab by index mean the same from any tab. Everything else was meant for the one that closed.
  const anywhere = name === 'browser_tabs' && (args['action'] !== 'close' || args['index'] !== undefined);
  const known = losses;
  const elsewhere = () => !anywhere && losses !== known;
  let failed = false;
  for (let round = 0; round < 5; round++) {
    let on: Link | undefined;
    let sent = false;
    try {
      const link = on = await getLink();
      const result = moves
        ? await alone(async () => {
          const fresh = await stand(link);
          if (elsewhere())
            return MOVED(name);
          sent = true;
          return changeTabs(link, name, args, fresh);
        })
        : await together(async still => {
          if (!await onMyTab(link) || !still())
            return undefined;
          if (elsewhere())
            return MOVED(name);
          sent = true;
          const reply = await callOn(link, name, args);
          link.modal = modalIn(/^### Modal state[^]*/m.exec(bodyOf(reply))?.[0] ?? '');
          await noteListing(link, name, reply);
          return reply;
        });
      if (result)
        return result;
      await alone(() => stand(link));
    } catch (error) {
      const unsure = error instanceof Unsure;
      // A dialog or a logged-out page is lost with its connection, and a dialog nobody can answer keeps every new one out.
      if (on && !(unsure && await holds(on)))
        void retire(on);
      if (!failed && (!sent || neverRan(error) || onlyReads(name, args))) {
        failed = true;
        continue;
      }
      const why = (error as Error).message;
      if (!sent && unsure)
        return unanswered(`\`${name}\` was not run: ${why}. Call \`browser_tabs\` with action "list" to see where you are.`);
      if (!sent || neverRan(error))
        throw error;
      return unanswered(
          `${unsure ? `\`${name}\` could not be confirmed` : `The connection to the browser was lost during \`${name}\``} (${why}). ` +
          `It may have happened: it was not repeated. Take a snapshot and check before doing it again.`);
    }
  }
  return unanswered(`\`${name}\` was not run: the browser keeps leaving this session's tab.`);
}

/**
 * The tabs the agent last saw listed. It names a tab by its place there, and the
 * places are upstream's per connection: on another connection, or once any
 * agent's tab closed, the same index is a different page.
 */
let listed: Seen[] = [];

async function noteListing(on: Link, name: string, result: ToolResult): Promise<void> {
  const body = bodyOf(result);
  const listing = listingIn(name === 'browser_tabs' ? body : /^### Open tabs\n[^]*?(?=\n### |$(?![^]))/m.exec(body)?.[0] ?? '');
  if (!listing.length)
    return;
  // Asked for only with the listing itself: every snapshot carries one, and there an address usually tells.
  const seen = name === 'browser_tabs' ? await look(on, true) : undefined;
  const ids = seen?.modal === undefined && seen?.all.length === listing.length ? seen.all : [];
  listed = listing.map(({ url }, index) => ({ url, id: ids[index]?.url === url ? ids[index].id : null }));
}

async function listedAt(index: unknown): Promise<string | undefined> {
  const tab = listed[Number(index)];
  if (!tab || tab.id)
    return tab?.id ?? undefined;
  const there = (await tabs.pages())?.filter(page => page.url === tab.url);
  return there?.length === 1 ? there[0]!.id : undefined;
}

/** Opens, selects or closes a tab, and leaves the session knowing which one it is in. */
async function changeTabs(on: Link, name: string, args: Record<string, unknown>, fresh: boolean): Promise<ToolResult> {
  const { action, index, url } = args;
  if (name === 'browser_close') {
    const result = await callOn(on, name, args);
    // Upstream closes no page here: it drops its browser, and the session's next call starts on some other tab.
    for (const target of new Set([current, tabs.owned])) {
      if (target && mine.has(target))
        await tabs.discard(target);
    }
    await forgetTab();
    on.modal = undefined;
    return result;
  }
  const list = async (): Promise<ToolResult> => {
    let result = await callOn(on, 'browser_tabs', { action: 'list' });
    // Upstream cannot list its tabs while it is still finding out that one of them closed.
    for (let attempt = 0; result.isError && attempt < 5; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 200));
      result = await callOn(on, 'browser_tabs', { action: 'list' });
    }
    await noteListing(on, name, result);
    return result;
  };
  if (action === 'new' && fresh) {
    // The session had no tab, so it was just given one: that is the new tab.
    tabNote = undefined;
    return url === undefined ? list() : callOn(on, 'browser_navigate', { url });
  }
  if (action === 'new') {
    const before = await tabs.targets();
    if (!before)
      return failure('The browser did not list its tabs, so no tab was opened. Try again.');
    const result = await callOn(on, name, args);
    // On an error too: a tab whose navigation failed is open all the same, and it is where the agent now stands.
    const seen = await look(on, false);
    const at = seen.modal === undefined ? seen.at : await behindDialog(on, id => !before.includes(id));
    if (!at || (at !== current && before.includes(at)))
      throw new Unsure('the new tab could not be identified');
    if (seen.modal !== undefined)
      on.modal = seen.modal;
    if (at !== current) {
      mine.add(at);
      await workIn(at);
    }
    await noteListing(on, name, result);
    return result;
  }
  if (action !== 'close' && (action !== 'select' || index === undefined))
    return callOn(on, name, args);

  const target = index === undefined ? current! : await listedAt(index);
  const unknown = failure(`Tab ${String(index)} is not one you can be sure of: the tabs changed since you last saw them. ` +
      `Nothing was done. Call \`browser_tabs\` with action "list", and use the index from there.`);
  if (!target)
    return unknown;
  if (action === 'select') {
    if (!await pastDialog(on, () => goTo(on, target, true)))
      return unknown;
    await workIn(target);
    return list();
  }
  // By its id and not through upstream, whose index may shift under the call.
  await tabs.discard(target);
  for (let attempt = 0; (await tabs.targets())?.includes(target) !== false; attempt++) {
    if (attempt === 20)
      throw new Unsure('the tab did not close');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  mine.delete(target);
  if (target !== current)
    return list();
  on.modal = undefined;
  // Closing a tab leaves upstream on its neighbour, which may be another agent's.
  if (await returnToTab(on))
    return list();
  await forgetTab();
  return withNote(await list(), 'That was your last tab. Your next call opens a new blank one.');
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
      await alone(forgetTab);
      tabNote = 'This session\'s tab sat idle and was closed, so this ran in a new blank tab. Navigate again.';
      audit.record({ tool: '_tabs', outcome: 'ok', note: 'hq closed this session\'s idle tab; opening a new one' });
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
  // Never opens a connection for this, and never reads the traffic of a tab that is not this session's.
  const on = openLink();
  if (!on)
    return;
  const body = await together(async still =>
    await onMyTab(on) && still() ? bodyOf(await callOn(on, 'browser_network_requests', { static: false })) : undefined);
  if (body !== undefined)
    await apiMap.learn(domain, body, pages.paths);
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
  // By its target id and in no other way: "close the current tab" may be somebody else's page.
  if (tabs.owned) {
    await tabs.discard(tabs.owned);
    await tabs.release().catch(() => {});
  }
  await disconnect();
  // Every other tab this session opened (run_code's newPage, a popup, a second browser_tabs new) is hq's to
  // close: it knows them, this process only ever knew the first.
  await reportActivity('bye', session);
}
