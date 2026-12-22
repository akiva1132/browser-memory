import fs from 'node:fs/promises';
import path from 'node:path';

import { withLock } from '../lib/lock.ts';

/**
 * Closing the tabs we opened, including the ones we never got to close.
 *
 * Each session takes its own tab so that concurrent agents cannot steer each
 * other's page — measured: three agents sharing a tab, one of them navigated
 * and got back somebody else's destination. The cost of that decision is that
 * every session now owes the user a tab back, and a session that is killed
 * rather than asked to stop never pays. After six benchmark runs the browser
 * had four abandoned pages in it, which is the kind of thing that makes someone
 * stop leaving an agent connected to their real browser.
 *
 * Graceful shutdown alone cannot fix this: the whole problem is the exits that
 * are not graceful. So ownership is written down instead. Tabs are identified
 * by their CDP target id — the only identifier here that is stable, since the
 * MCP tab listing offers nothing but an index and indices shift the moment any
 * tab closes — and each is recorded against the pid that opened it. Whoever
 * starts next closes the tabs whose owner is gone.
 *
 * Only ever tabs this system opened. A page the user opened has no entry and is
 * never touched.
 */

type Owned = { target: string; pid: number; session: string; at: string };

const CDP = process.env['BROWSER_CDP_URL'] || 'http://127.0.0.1:9222';
/** Long enough that a hung browser cannot delay a session's first call. */
const TIMEOUT_MS = 2000;

const alive = (pid: number): boolean => {
  try {
    // Signal 0 tests for existence without touching the process.
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function cdp(pathname: string): Promise<unknown> {
  const response = await fetch(`${CDP}${pathname}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export class TabRegistry {
  private readonly _file: string;
  private readonly _lock: string;
  private readonly _session: string;
  private _owned: string | undefined;

  constructor(dir: string, session: string) {
    this._file = path.join(dir, 'tabs.json');
    this._lock = path.join(dir, 'tabs.lock');
    this._session = session;
  }

  /**
   * Page target ids, in CDP's order, or undefined when the browser could not be
   * asked.
   *
   * The distinction is load-bearing. A tab missing from the list is gone, and
   * its session opens another; a list nobody could read says nothing, and taking
   * it for "gone" abandons a half-filled form or drops every ownership record.
   */
  async targets(): Promise<string[] | undefined> {
    return (await this.pages())?.map(page => page.id);
  }

  /** The same, with the address each page is on. */
  async pages(): Promise<{ id: string; url: string }[] | undefined> {
    const list = await cdp('/json/list').catch(() => undefined);
    if (!Array.isArray(list))
      return undefined;
    return list.filter((item): item is { id: string; url: string } =>
      Boolean(item) && typeof item === 'object' &&
      (item as { type?: string }).type === 'page' &&
      typeof (item as { id?: string }).id === 'string');
  }

  private async _read(): Promise<Owned[]> {
    try {
      const parsed = JSON.parse(await fs.readFile(this._file, 'utf8')) as { tabs?: Owned[] };
      return Array.isArray(parsed.tabs) ? parsed.tabs : [];
    } catch {
      return [];
    }
  }

  /**
   * Named for this process, like `SiteFile` and for the reason stated there —
   * except that reason is sharper here. This is the one document every gateway
   * on the machine writes to, and it is the document that makes a session
   * survive SIGKILL: lose it and no orphaned tab is ever closed again. A shared
   * `<file>.tmp` had two starting sessions writing the same temporary path and
   * renaming it out from under each other, which is a lost registry rather than
   * a lost write. The lock makes that rare; the name makes it impossible.
   */
  private async _write(tabs: Owned[]): Promise<void> {
    const tmp = `${this._file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify({ tabs }, null, 2)}\n`, 'utf8');
    await fs.rename(tmp, this._file);
  }

  private async _mutate<T>(fn: (tabs: Owned[]) => Promise<[Owned[], T]>): Promise<T> {
    await fs.mkdir(path.dirname(this._file), { recursive: true });
    return withLock('tabs', this._lock, async () => {
      const [next, result] = await fn(await this._read());
      await this._write(next);
      return result;
    });
  }

  /** The CDP target id of this session's own tab, once it has one. */
  get owned(): string | undefined {
    return this._owned;
  }

  /**
   * A tab of our own in a window of its own (agent-company B.9: one window per
   * agent). A tab sharing a window with other agents' tabs is in the background
   * whenever one of theirs is in front, and Chrome stops painting background
   * tabs — so when the user is handed this tab on their phone, the screencast
   * would show nothing. Its own window keeps it the front tab of something.
   *
   * Opened over CDP at a unique marker URL, because that is the only way to
   * find it again in the Playwright listing, which offers indices and URLs but
   * no target ids. Returns the target id, or undefined when the browser could
   * not be asked — the caller then opens a plain tab as before.
   */
  async openWindow(marker: string): Promise<string | undefined> {
    const version = await cdp('/json/version').catch(() => undefined) as { webSocketDebuggerUrl?: string } | undefined;
    const url = version?.webSocketDebuggerUrl;
    if (!url)
      return undefined;
    const socket = new WebSocket(url);
    try {
      await new Promise((resolve, reject) => {
        socket.addEventListener('open', resolve, { once: true });
        socket.addEventListener('error', reject, { once: true });
        setTimeout(() => reject(new Error('timeout')), TIMEOUT_MS);
      });
      const reply = await new Promise<{ result?: { targetId?: string } }>((resolve, reject) => {
        socket.addEventListener('message', event => resolve(JSON.parse(String(event.data))), { once: true });
        socket.send(JSON.stringify({
          id: 1, method: 'Target.createTarget', params: { url: `about:blank#${marker}`, newWindow: true },
        }));
        setTimeout(() => reject(new Error('timeout')), TIMEOUT_MS);
      });
      return reply.result?.targetId;
    } catch {
      return undefined;
    } finally {
      socket.close();
    }
  }

  /** Close a target we opened and could not use. */
  async discard(target: string): Promise<void> {
    await cdp(`/json/close/${target}`).catch(() => {});
  }

  /** Record a tab whose target id we already know (openWindow) as ours. */
  async adopt(target: string): Promise<void> {
    this._owned = target;
    const entry: Owned = { target, pid: process.pid, session: this._session, at: new Date().toISOString() };
    await this._mutate(async tabs => [[...tabs.filter(tab => tab.target !== target), entry], undefined])
        .catch(() => {});
  }

  /** Drop our record once the tab has been handed back through the normal path. */
  async release(): Promise<void> {
    const target = this._owned;
    if (!target)
      return;
    this._owned = undefined;
    await this._mutate(async tabs => [tabs.filter(tab => tab.target !== target), undefined]).catch(() => {});
  }

  /**
   * Closes tabs whose owning process is gone. Runs at startup rather than on a
   * timer: the moment a new session begins is both when a stale tab is most
   * likely to exist and when closing one cannot interrupt anybody's work.
   */
  async sweep(): Promise<number> {
    const targets = await this.targets();
    // A browser that cannot be asked has not told us anything, and treating its
    // silence as "no tabs exist" would drop every ownership record on the
    // machine — including the live ones.
    if (!targets)
      return 0;
    const live = new Set(targets);
    const orphans = await this._mutate(async tabs => {
      const dead = tabs.filter(tab => !alive(tab.pid));
      const keep = tabs.filter(tab => alive(tab.pid) && live.has(tab.target));
      return [keep, dead];
    }).catch(() => [] as Owned[]);

    let closed = 0;
    for (const orphan of orphans) {
      if (!live.has(orphan.target))
        continue;
      // A tab we opened, owned by a process that no longer exists.
      await cdp(`/json/close/${orphan.target}`).then(() => { closed += 1; }).catch(() => {});
    }
    return closed;
  }
}
