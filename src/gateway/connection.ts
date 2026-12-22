/**
 * The connection to the shared Playwright MCP, held only while it is used.
 *
 * Upstream gives every session that made one browser call its own CDP connection
 * to Chrome, and that connection follows every tab in the browser, not only this
 * session's: each request of each tab is kept once per session. On 22/12/2026
 * eleven sessions, most of them done with the browser after a call or two, held
 * 7GB that way. So a connection nobody used for a while is ended, and the next
 * call opens another. What makes that safe is `upstream.ts`, which takes a new
 * connection back to this session's tab before anything runs on it.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { bodyOf } from '../lib/toolResult.ts';
import type { ToolResult } from '../lib/toolResult.ts';
import { UPSTREAM } from './context.ts';

/** Ten minutes: of 213 pauses between a session's browser calls on 22/12, eleven were longer. */
const IDLE_MS = Number(process.env['BROWSER_IDLE_MS']) || 10 * 60_000;
/** A server that is gone cannot hold up whoever is hanging up on it. */
const HANG_UP_MS = 2000;

export type Link = {
  client: Client;
  transport: StreamableHTTPClientTransport;
  inFlight: number;
  retired: boolean;
  /** The dialog or file chooser the agent was told is open. It belongs to this connection, so idling must not end it. */
  modal: string | undefined;
  /** This session's tab was brought to the front on it once. Behind another, a page draws nothing and a click waits for it forever. */
  placed: boolean;
};

let link: Link | undefined;
let connecting: Promise<Link> | undefined;
let idle: ReturnType<typeof setTimeout> | undefined;

async function connect(): Promise<Link> {
  const client = new Client({ name: 'browser-gateway', version: '1.0.0' }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(UPSTREAM));
  await client.connect(transport);
  const made: Link = { client, transport, inFlight: 0, retired: false, modal: undefined, placed: false };
  client.onclose = () => {
    if (link === made)
      link = undefined;
  };
  // A server that dies mid-call only drops the stream, and the call would wait out its full minute. A stream can
  // also drop on its own, so the server is asked whether it still knows this session before the calls are failed.
  client.onerror = error => {
    if (!/stream disconnected/i.test(error.message))
      return;
    void client.ping({ timeout: 5000 }).catch(async reason => {
      if (neverRan(reason))
        await client.close();
    });
  };
  return made;
}

/** The live connection, if there is one. */
export const openLink = (): Link | undefined => link;

/** The live connection, opened if there is none. A new one stands on whatever tab upstream picked. */
export async function getLink(): Promise<Link> {
  if (link)
    return link;
  connecting ??= connect()
      .then(made => (link = made))
      .finally(() => (connecting = undefined));
  return connecting;
}

/**
 * Closing the client alone leaves the session, and everything it holds, alive on
 * the server. It is the DELETE that ends it.
 */
async function hangUp(gone: Link): Promise<void> {
  await Promise.race([
    gone.transport.terminateSession().catch(() => {}),
    new Promise(resolve => setTimeout(resolve, HANG_UP_MS).unref()),
  ]);
  await gone.client.close().catch(() => {});
}

/** No new call goes out on it. It ends once the calls already on it have answered. */
export function retire(old: Link): Promise<void> {
  if (link === old)
    link = undefined;
  if (old.retired)
    return Promise.resolve();
  old.retired = true;
  return old.inFlight ? Promise.resolve() : hangUp(old);
}

/** For the end of the session. Never opens a connection in order to close it. */
export const disconnect = async (): Promise<void> => {
  clearTimeout(idle);
  if (link)
    await retire(link);
};

/**
 * Code to run in the browser server that answers by throwing. On a throw
 * upstream forgets a listener of its own, and with it the whole call, so that is
 * removed here. It was added last, just before this code began.
 */
export const throwing = (code: string): string => `async page => {
  const tab = Object.getOwnPropertySymbols(page).map(symbol => page[symbol]).find(value => value?.modalStates);
  const left = tab?.listeners('modalState').at(-1);
  if (left) tab.off('modalState', left);
  ${code}
}`;

/**
 * Whether something open would be lost with this connection: a context the agent
 * made (a logged-out view of a site), or a dialog in any tab. Undefined when it
 * did not say.
 */
export async function holds(on: Link): Promise<boolean | undefined> {
  try {
    const answer = bodyOf(await callOn(on, 'browser_run_code_unsafe', {
      code: throwing(`const dialogs = tab?.context.tabs().filter(other => other.modalStates().length).length ?? 0;
  throw new Error('open:' + (page.context().browser()?.contexts().length - 1 + dialogs));`),
    }));
    const open = /open:(\d+)/.exec(answer)?.[1];
    return open === undefined ? /modal state/i.test(answer) || undefined : open !== '0';
  } catch (error) {
    return neverRan(error) ? false : undefined;
  }
}

function restartIdle(on: Link): void {
  clearTimeout(idle);
  idle = setTimeout(() => void (async () => {
    const free = () => link === on && !on.inFlight && !on.modal;
    if (free() && await holds(on) === false && free())
      await retire(on);
  })(), IDLE_MS);
  idle.unref();
}

/** Everything that goes out on a connection, so it is never ended under a call. */
export async function using<T>(on: Link, work: (client: Client) => Promise<T>): Promise<T> {
  on.inFlight += 1;
  try {
    return await work(on.client);
  } finally {
    on.inFlight -= 1;
    if (!on.inFlight) {
      if (on.retired)
        void hangUp(on);
      else
        restartIdle(on);
    }
  }
}

export const callOn = (on: Link, name: string, args: Record<string, unknown>): Promise<ToolResult> =>
  using(on, async client => await client.callTool({ name, arguments: args }) as ToolResult);

/**
 * Whether a failed call certainly never reached the browser: nothing was
 * listening, or the server did not know the session (it restarted). Anything
 * else, a timeout above all, may have clicked or sent before the answer was lost.
 */
export function neverRan(error: unknown): boolean {
  const { code, cause } = (error ?? {}) as { code?: unknown; cause?: { code?: unknown } };
  return code === 404 || code === 'ECONNREFUSED' || cause?.code === 'ECONNREFUSED';
}

/** What the browser server offers. Asked again once when it restarted since the last call. */
export async function listBrowserTools(): ReturnType<Client['listTools']> {
  const ask = async (on: Link): ReturnType<Client['listTools']> => {
    try {
      return await using(on, client => client.listTools());
    } catch (error) {
      void retire(on);
      throw error;
    }
  };
  return ask(await getLink()).catch(async error => {
    if (!neverRan(error))
      throw error;
    return ask(await getLink());
  });
}
