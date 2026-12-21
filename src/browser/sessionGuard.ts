/**
 * Keeps the shared profile signed in.
 *
 * The browser is the owner's, and every worker shares its sessions. Investigation
 * of 21/12/2026 (agent-company task 3533): the sessions that were gone had been
 * ended by workers, not by Chrome. On 26/11 one ran `clearCookies` on all of
 * facebook.com, following a lesson saved on 14/10, which also deleted `datr`, the
 * cookie that makes this browser a known device; every login since looks like a
 * new device and Facebook refuses it. On 20/12 another navigated to x.com/logout.
 *
 * So a call that would end a session on a real site is stopped before it reaches
 * the browser, with what to do instead. This is about reliability, not access:
 * when the owner did ask for a sign-out (to switch accounts, say), the worker says
 * so in the code with `// end-session: <why>`, and the call goes through and is
 * audited like any other.
 */

/** Hosts where clearing state ends nobody's session: our own dev servers (also on Tailscale, or a bare machine name). */
const LOCAL = /^(localhost|[a-z0-9-]+|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+|[^/]*\.local)$/i;

/** A sign-out path segment or query value: /logout, /log_out, /signout, /sign-out, ?logout=…, ?action=logout. */
const SIGN_OUT = String.raw`(log[-_]?out|sign[-_]?out|log[-_]?off)`;
const SIGN_OUT_URL = new RegExp(String.raw`([/?&]|=)${SIGN_OUT}(?=$|[/?#&=.])`, 'i');
/** The same as a relative URL in code: fetch('/api/logout'), location.href = '/logout', '?action=logout'. */
const SIGN_OUT_PATH = new RegExp(String.raw`['"\x60]([/?][^'"\x60\s]*?)?([/?&]|=)${SIGN_OUT}(?=['"\x60/?#&=.])`, 'i');

/** Code that wipes cookies or site storage of the shared profile. */
const WIPES: Array<[RegExp, string]> = [
  [/\bclearCookies\s*\(/, 'clearCookies'],
  [/Network\.clearBrowserCookies/, 'Network.clearBrowserCookies'],
  [/Network\.deleteCookies/, 'Network.deleteCookies'],
  [/Storage\.clear(Cookies|DataForOrigin|DataForStorageKey)/, 'Storage.clear*'],
  [/\b(localStorage|sessionStorage)\.clear\s*\(/, 'localStorage.clear'],
  [/indexedDB\.deleteDatabase/, 'indexedDB.deleteDatabase'],
  [/document\.cookie\s*=[^;\n]*(expires=Thu, 01 Jan 1970|max-age=0)/i, 'expiring cookies via document.cookie'],
];

/** Wipes the whole profile at once, whatever page the code runs on: never local. */
const PROFILE_WIDE = /clearCookies\s*\(\s*\)|Network\.clearBrowserCookies|Storage\.clearCookies/;

/** The explicit, audited way through, for a sign-out the owner asked for. */
const DELIBERATE = /end-session:\s*\S/;

/** `newContext()` is a separate, empty profile; code that never touches the shared one (`page.context()`, `contexts()`) clears nobody's session. */
const ISOLATED = /\.newContext\s*\(/;
const SHARED = /page\.context\s*\(\s*\)\s*\.\s*clear|=\s*page\.context\s*\(\s*\)\s*;|\.contexts\s*\(\s*\)|newCDPSession/;

/** Comments are not code: `// clearCookies(...)` in a note does not run. */
const stripComments = (code: string): string => code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');

function hostOf(url: string): string {
  try { return new URL(url).hostname; } catch { return ''; }
}

function urlsIn(text: string): string[] {
  return text.match(/https?:\/\/[^\s'"`)\]]+/g) ?? [];
}

/** A local dev server named in code without a scheme, as in `x.url().includes('localhost:5174')`. */
const MENTIONS_LOCAL = /\b(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+)\b/;

const INSTEAD =
  'This browser holds the owner\'s live sessions, shared by every worker, and a session ended here stays ' +
  'ended for all of them: on 26/11 clearing facebook.com\'s cookies cost the owner a new-device login that ' +
  'Facebook still refuses. Instead:\n' +
  '- to see a site logged out, or to start from a clean slate, use a separate context: ' +
  '`const ctx = await page.context().browser().newContext(); const p = await ctx.newPage(); … await ctx.close();` ' +
  '(it has no cookies and shares nothing with the profile);\n' +
  '- for a local dev server, clear only its own cookies: `clearCookies({ domain: \'localhost\' })`;\n' +
  '- a login form stuck on a remembered profile tile: pick "use another profile" on the page, or ask with ' +
  '`browser_ask_user`; do not clear the site\'s cookies;\n' +
  '- if the owner asked for a sign-out (to switch accounts), add `// end-session: <what they asked>` to the code ' +
  'and run it again.';

/**
 * Why this call must not run as written, or undefined when it may.
 * `name` and `args` are the upstream tool call exactly as the agent sent it; `currentHost` is the page it runs on.
 * A click on a "Log out" button is not caught here: only the instructions cover it.
 */
export function sessionHazard(name: string, args: Record<string, unknown>, currentHost = ''): string | undefined {
  if (name === 'browser_navigate' || name === 'browser_tabs') {
    const url = String(args['url'] ?? '');
    if (!url || LOCAL.test(hostOf(url)) || !SIGN_OUT_URL.test(url))
      return undefined;
    return `Not opened: ${url} signs the shared browser out of ${hostOf(url)}.\n\n${INSTEAD}`;
  }
  if (name !== 'browser_run_code_unsafe' && name !== 'browser_evaluate')
    return undefined;
  const raw = String(args['code'] ?? args['function'] ?? '');
  if (!raw || DELIBERATE.test(raw))
    return undefined;
  const code = stripComments(raw);
  if (ISOLATED.test(code) && !SHARED.test(code))
    return undefined;
  const external = urlsIn(code).filter(u => !LOCAL.test(hostOf(u)));
  // Code about our own dev servers only (named in it, or the page it runs on) clears nobody's session,
  // unless it wipes the whole profile at once.
  const local = !external.length && (MENTIONS_LOCAL.test(code) || LOCAL.test(currentHost));
  const signOut = external.find(u => SIGN_OUT_URL.test(u));
  if (signOut)
    return `Not run: the code opens ${signOut}, which signs the shared browser out of ${hostOf(signOut)}.\n\n${INSTEAD}`;
  if (!local && SIGN_OUT_PATH.test(code))
    return `Not run: the code calls a sign-out path (${SIGN_OUT_PATH.exec(code)![0].slice(1)})` +
      `${currentHost ? ` on ${currentHost}` : ''}, which signs the shared browser out of the site.\n\n${INSTEAD}`;
  if (PROFILE_WIDE.test(code))
    return `Not run: \`${PROFILE_WIDE.exec(code)![0]}\` deletes the cookies of every site in the shared browser at once.\n\n${INSTEAD}`;
  // clearCookies({ domain: '.facebook.com' }) from a local page still clears Facebook.
  const named = /clearCookies\s*\(\s*\{[^}]*domain\s*:\s*['"`/]([^'"`/$]+)/.exec(code)?.[1]?.replace(/\\/g, '').replace(/^\./, '');
  if (named && !LOCAL.test(named))
    return `Not run: \`clearCookies\` on ${named} would delete that site's stored session in the shared browser.\n\n${INSTEAD}`;
  if (local)
    return undefined;
  const hit = WIPES.find(([re]) => re.test(code));
  if (hit)
    return `Not run: \`${hit[1]}\` would delete the stored session of a site in the shared browser.\n\n${INSTEAD}`;
  return undefined;
}
