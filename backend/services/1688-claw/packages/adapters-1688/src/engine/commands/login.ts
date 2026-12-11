import type { BrowserContext, Cookie, Page } from 'playwright';
import QRCode from 'qrcode';
import { withSession } from '../session/context.js';
import { parseIdentity, type Identity } from '../auth/cookies.js';
import { writeState, readState } from '../session/state.js';
import { emit, info, isJson } from '../io/output.js';
import { CliError } from '../io/errors.js';
import { nowIso } from '../util/time.js';
import { defaultProfileName, loginQrFile, ensureRoot } from '../session/paths.js';
import { sleep } from '../session/wait.js';

export interface LoginOpts {
  force?: boolean;
  timeout?: string;
  profile?: string;
  headed?: boolean;
}

const LOGIN_URL = 'https://login.1688.com/member/signin.htm?tbpm=1';
const WARMUP_URL =
  'https://air.1688.com/app/ctf-page/trade-order-list/buyer-order-list.html';

export async function run(opts: LoginOpts): Promise<void> {
  const profile = defaultProfileName(opts.profile);
  const timeoutMs = Math.max(30, parseInt(opts.timeout ?? '300', 10)) * 1000;
  const headed = opts.headed === true;

  if (!opts.force) {
    // 只信 state.json。曾有“cookie 里已有 taobao 身份、但 state.json 没落盘”
    // 的情况：这里若据此返回 alreadyLoggedIn，登录态就永远补不上，
    // 采集侧会一直 Session expired。没有 state.json 就重新走一次会话流程。
    const cached = await peekFromState(profile);
    if (cached) {
      const name = cached.nick ?? cached.memberId;
      emit({
        human: () =>
          info(
            `Already logged in as ${name} (memberId: ${cached.memberId}). Use --force to re-login.`,
          ),
        data: {
          ok: true,
          alreadyLoggedIn: true,
          memberId: cached.memberId,
          nick: cached.nick,
        },
      });
      return;
    }
  }

  const identity = await withSession(
    { headless: !headed, profile: opts.profile },
    async (ctx) => {
      if (opts.force) await clearAlibabaCookies(ctx);
      const page = await ctx.newPage();
      if (headed) {
        info('Opening 1688-claw login page in a browser window...');
        info('Scan the QR code with your 1688 or Taobao app.');
      } else {
        printInteractive('Generating QR code...');
        attachQrRenderer(page);
      }
      await page.goto(LOGIN_URL);
      await waitForLogin(ctx, page, timeoutMs, headed);
      printInteractive('Confirmed. Finalizing session...');
      await sync1688Session(ctx, page);
      const id = parseIdentity(await ctx.cookies());
      if (!id) {
        throw new CliError(
          8,
          'LOGIN_INCOMPLETE',
          'Login flow finished but identity cookies are missing. Try --headed.',
        );
      }
      return id;
    },
  );

  await writeState({
    version: 1,
    memberId: identity.memberId,
    nick: identity.nick ?? undefined,
    loggedInAt: nowIso(),
    lastVerifiedAt: nowIso(),
  }, profile);

  const name = identity.nick ?? identity.memberId;
  emit({
    human: () =>
      process.stdout.write(
        `Logged in as ${name} (memberId: ${identity.memberId})\n`,
      ),
    data: { ok: true, memberId: identity.memberId, nick: identity.nick },
  });
}

/**
 * Quick already-logged-in check that doesn't touch the browser. Reads only the
 * cached state.json.
 */
async function peekFromState(profile?: string): Promise<Identity | null> {
  try {
    const s = await readState(profile);
    if (!s.memberId || !s.nick) return null;
    return { memberId: s.memberId, nick: s.nick };
  } catch {
    return null;
  }
}

async function clearAlibabaCookies(ctx: BrowserContext): Promise<void> {
  const all = await ctx.cookies();
  try {
    await ctx.clearCookies({ domain: /\.1688\.com$/ });
    await ctx.clearCookies({ domain: /\.taobao\.com$/ });
    return;
  } catch {
    const keep = all.filter(
      (c) =>
        !c.domain.endsWith('.1688.com') && !c.domain.endsWith('.taobao.com'),
    );
    await ctx.clearCookies();
    if (keep.length) await ctx.addCookies(keep);
  }
}

async function waitForLogin(
  ctx: BrowserContext,
  page: Page,
  timeoutMs: number,
  headed: boolean,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (page.isClosed()) {
      throw new CliError(
        130,
        'CANCELED',
        headed
          ? 'Login canceled (browser closed).'
          : 'Login canceled.',
      );
    }
    let cookies;
    try {
      cookies = await ctx.cookies();
    } catch {
      throw new CliError(130, 'CANCELED', 'Login canceled.');
    }
    if (hasLoginCookie(cookies)) {
      return;
    }
    await sleep(1000);
  }
  throw new CliError(
    7,
    'LOGIN_TIMEOUT',
    `Login timed out after ${Math.round(timeoutMs / 1000)}s. ` +
      `If the QR never appeared, try \`1688-claw login --headed\`.`,
  );
}

/**
 * 扫码确认后，身份 cookie 先落在 .taobao.com；.1688.com 的 unb 要访问站点才下发。
 * 只认 .1688.com 会让扫码成功却一直等到超时（实测踩过）。
 */
function hasLoginCookie(cookies: Cookie[]): boolean {
  return cookies.some(
    (c) =>
      c.name === 'unb' &&
      (c.domain.endsWith('.1688.com') || c.domain.endsWith('.taobao.com')),
  );
}

/** 访问 1688 触发 SSO 同步，确认 .1688.com 下真的拿到了 unb（否则采集必然 Session expired） */
async function sync1688Session(ctx: BrowserContext, page: Page): Promise<void> {
  const urls = ['https://www.1688.com/', WARMUP_URL];
  for (const url of urls) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    } catch {
      continue;
    }
    for (let i = 0; i < 20; i += 1) {
      const cookies = await ctx.cookies().catch(() => [] as Cookie[]);
      if (
        cookies.some(
          (c) => c.name === 'unb' && c.domain.endsWith('.1688.com'),
        )
      ) {
        return;
      }
      await sleep(1000);
    }
  }
  throw new CliError(
    8,
    'LOGIN_INCOMPLETE',
    'Scanned login confirmed on taobao.com, but the 1688 session was not issued. ' +
      'Retry with `1688-claw login --force`, or run `1688-claw login --headed` and finish the login in the browser window.',
  );
}

// ── QR rendering ──────────────────────────────────────────────────────────

function attachQrRenderer(page: Page): void {
  let lastContent: string | undefined;
  page.on('response', async (resp) => {
    const url = resp.url();
    if (!/qrcode\/generate/i.test(url)) return;
    let json: unknown;
    try {
      json = await resp.json();
    } catch {
      try {
        const txt = await resp.text();
        json = JSON.parse(txt);
      } catch {
        return;
      }
    }
    const content = findValue(json, 'codeContent');
    if (!content || content === lastContent) return;
    const refreshing = lastContent !== undefined;
    lastContent = content;
    await renderQrToTerminal(content, refreshing);
  });
}

async function renderQrToTerminal(
  content: string,
  refreshing: boolean,
): Promise<void> {
  const out = process.stderr;
  out.write('\n');
  if (refreshing) {
    out.write('QR refreshed — scan the new code:\n\n');
  } else {
    out.write('Scan with your 1688 or Taobao app:\n\n');
  }
  // ASCII render only works in a real terminal. Agents (Codex / Claude
  // Code) usually run the CLI without a TTY for stderr, so the ASCII art
  // would not display correctly. Always also save a PNG copy that the
  // agent can surface to the user as an image attachment.
  if (out.isTTY) {
    try {
      const ascii = await QRCode.toString(content, {
        type: 'terminal',
        small: true,
      });
      out.write(ascii);
    } catch (e) {
      out.write(`(QR render failed: ${(e as Error).message})\n`);
    }
  }
  try {
    await ensureRoot();
    const pngPath = loginQrFile();
    await QRCode.toFile(pngPath, content, { width: 400, margin: 2 });
    if (!out.isTTY) {
      out.write(
        `(non-TTY — agent: show the PNG below to the user; user: open it on a screen the phone can see, then scan with the 1688 app)\n`,
      );
    }
    out.write(`QR saved as PNG: ${pngPath}\n`);
  } catch (e) {
    out.write(`(QR PNG save failed: ${(e as Error).message})\n`);
  }
  out.write(`Raw QR content: ${content}\n`);
  out.write('\nWaiting for scan + confirmation...\n');
}

function printInteractive(msg: string): void {
  // Always write to stderr — keeps stdout JSON clean for pipes/agents.
  if (!isJson()) {
    process.stderr.write(`→ ${msg}\n`);
  }
}

function findValue(obj: unknown, key: string): string | undefined {
  if (!obj || typeof obj !== 'object') return undefined;
  const o = obj as Record<string, unknown>;
  if (typeof o[key] === 'string') return o[key];
  for (const v of Object.values(o)) {
    const r = findValue(v, key);
    if (r) return r;
  }
  return undefined;
}
