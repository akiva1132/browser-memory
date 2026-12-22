/**
 * A Chrome and a Playwright MCP of the test's own, on free ports.
 *
 * Never the shared ones: these tests restart the server under a session and open
 * tabs that belong to nobody, and the shared browser holds people's bank logins.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

const CLI = process.env['PLAYWRIGHT_MCP_CLI'];
const CHROME = process.env['CHROME'] || 'google-chrome';

export const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

const freePort = (): Promise<number> => new Promise(resolve => {
  const probe = http.createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as AddressInfo;
    probe.close(() => resolve(port));
  });
});

async function until(what: string, ready: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (await ready().catch(() => false))
      return;
    await sleep(200);
  }
  throw new Error(`${what} did not come up`);
}

export type Page = { id: string; url: string; title: string };

export class OwnStack {
  readonly dir: string;
  readonly site: string;
  readonly cdp: string;
  readonly mcp: string;
  readonly log: string;
  readonly clicks: string[] = [];
  private _chrome: ChildProcess | undefined;
  private _server: ChildProcess | undefined;
  private readonly _site: http.Server;
  /** The server reaches Chrome through here, so that its connection can drop with both ends alive. */
  private readonly _wires = new Set<net.Socket>();
  private readonly _wire = net.createServer(server => {
    const chrome = net.connect(Number(new URL(this.cdp).port), '127.0.0.1');
    for (const end of [server, chrome]) {
      this._wires.add(end);
      end.on('error', () => {});
      end.on('close', () => {
        server.destroy();
        chrome.destroy();
        this._wires.delete(end);
      });
    }
    server.pipe(chrome).pipe(server);
  });

  private constructor(dir: string, site: http.Server, cdp: number, mcp: number) {
    this.dir = dir;
    this._site = site;
    this.site = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
    this.cdp = `http://127.0.0.1:${cdp}`;
    this.mcp = `http://localhost:${mcp}/mcp`;
    this.log = path.join(dir, 'server.log');
  }

  /** `pages`: tabs that belong to somebody else and never stop making requests. */
  static async start(pages: number, pollMs = 200): Promise<OwnStack> {
    if (!CLI) {
      console.log('SKIPPED: set PLAYWRIGHT_MCP_CLI to the cli.js of an installed @playwright/mcp');
      process.exit(0);
    }
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-memory-stack-'));
    const holder: { stack?: OwnStack } = {};
    const site = http.createServer((request, response) => {
      const url = request.url ?? '/';
      if (url.startsWith('/click'))
        holder.stack?.clicks.push(url);
      if (url.startsWith('/click') || url.startsWith('/poll')) {
        response.end('{}');
        return;
      }
      const polls = url.startsWith('/bank')
        ? `setInterval(() => fetch('/poll', { method: 'POST', body: 'x'.repeat(500) }).then(() => console.log('polled', 1, 2)), ${pollMs});` : '';
      response.setHeader('content-type', 'text/html');
      response.end(`<title>${url}</title><button onclick="fetch('/click${url}')">Pay</button><input aria-label="Amount"><script>${polls}</script>`);
    });
    await new Promise<void>(resolve => site.listen(0, '127.0.0.1', resolve));
    const stack = new OwnStack(dir, site, await freePort(), await freePort());
    holder.stack = stack;
    await new Promise<void>(resolve => stack._wire.listen(0, '127.0.0.1', resolve));
    process.on('exit', () => {
      stack._server?.kill('SIGKILL');
      stack._chrome?.kill('SIGKILL');
    });
    stack._chrome = spawn(CHROME, [
      '--headless=new', `--user-data-dir=${path.join(dir, 'profile')}`, `--remote-debugging-port=${new URL(stack.cdp).port}`,
      '--remote-allow-origins=*', '--no-first-run',
      // Tabs in the background would otherwise poll once a second at most.
      '--disable-background-timer-throttling', '--disable-renderer-backgrounding', 'about:blank',
    ], { stdio: 'ignore' });
    await until('Chrome', async () => (await fetch(`${stack.cdp}/json/version`)).ok);
    for (let index = 0; index < pages; index++)
      await stack.open(`/bank${index}`);
    await sleep(1000);
    await stack.startServer();
    return stack;
  }

  async startServer(): Promise<void> {
    const log = await fs.open(this.log, 'a');
    this._server = spawn('node', [
      CLI!, '--host', '127.0.0.1', '--port', new URL(this.mcp).port, '--cdp-endpoint', `http://127.0.0.1:${(this._wire.address() as AddressInfo).port}`,
      '--output-dir', path.join(this.dir, 'output'), '--init-page', path.join(import.meta.dirname, '../upstream/boundMemory.cjs'),
    ], { cwd: this.dir, stdio: ['ignore', log.fd, log.fd] });
    await log.close();
    await until('Playwright MCP', async () => (await fetch(this.mcp)).status === 400);
  }

  async stopServer(): Promise<void> {
    const gone = new Promise(resolve => this._server?.once('exit', resolve));
    this._server?.kill('SIGKILL');
    await gone;
  }

  /** The server's connection to Chrome drops. Neither of them does. */
  cutChrome(): void {
    for (const end of this._wires)
      end.destroy();
  }

  get serverPid(): number {
    return this._server!.pid!;
  }

  async pages(): Promise<Page[]> {
    const all = await (await fetch(`${this.cdp}/json/list`)).json() as (Page & { type: string })[];
    return all.filter(page => page.type === 'page');
  }

  async open(where: string): Promise<Page> {
    return await (await fetch(`${this.cdp}/json/new?${this.site}${where}`, { method: 'PUT' })).json() as Page;
  }

  async stop(): Promise<void> {
    this._server?.kill('SIGKILL');
    const gone = new Promise(resolve => this._chrome?.once('exit', resolve));
    this._chrome?.kill('SIGTERM');
    await gone;
    this.cutChrome();
    this._wire.close();
    this._site.closeAllConnections();
    this._site.close();
    await fs.rm(this.dir, { recursive: true, force: true, maxRetries: 5 });
  }
}
