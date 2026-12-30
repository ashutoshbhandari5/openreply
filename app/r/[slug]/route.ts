import { after, NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import { TRACKED_LINK_ORDER } from "@/lib/tracking/link-order";
import {
  getRequestIp,
  hashClickIp,
  hashRecipientId,
  parseRecipientToken,
} from "@/lib/tracking/server";
import { renderHostedPage } from "@/lib/tracking/hosted-pages";
import {
  LinkNotFoundError,
  resolveLink,
  type ResolvedLink,
} from "@/lib/tracking/link-cache";

type RedirectRouteProps = {
  params: Promise<{ slug: string }>;
};

// Long enough for a slow lookup, short enough that nobody stares at a blank
// screen waiting for the database's own 15 second timeout.
const LOOKUP_TIMEOUT_MS = 6_000;

export async function GET(request: NextRequest, { params }: RedirectRouteProps) {
  const { slug } = await params;

  let link: ResolvedLink;
  try {
    const lookup = resolveLink(slug);
    // Keep a slow lookup going after the retry page is sent, so it can still
    // fill the cache for the next try.
    keepAlive(lookup.catch(() => {}));
    link = await withTimeout(lookup, LOOKUP_TIMEOUT_MS);
  } catch (error) {
    if (error instanceof LinkNotFoundError) {
      return handleMissingLink(request).catch((cause) => retryPage(slug, cause));
    }
    return retryPage(slug, error);
  }

  // HEAD is a link checker or our own cache warm-up, not a person.
  if (request.method !== "HEAD") {
    const clickData = {
      workspaceId: link.workspaceId,
      automationId: link.automationId,
      instagramAccountId: link.instagramAccountId,
      trackedLinkId: link.id,
      ipHash: hashClickIp(getRequestIp(request)),
      recipientHash: parseRecipientToken(
        new URL(request.url).searchParams.get("r")
      ),
      userAgent: request.headers.get("user-agent"),
      referrer: request.headers.get("referer"),
    };
    // The click is written after the response goes out, so a slow database
    // never holds up the person who tapped the button.
    await afterResponse(async () => {
      try {
        await prisma.linkClick.create({ data: clickData });
      } catch (error) {
        console.error("[r] failed to log link click", error);
      }
    });
  }

  // Guide pages copied onto our own domain open as one plain page inside
  // Instagram's browser, instead of bouncing to claude.ai.
  if (link.hosted) {
    return new NextResponse(renderHostedPage(link.hosted), {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "private, no-cache",
        "x-robots-tag": "noindex",
      },
    });
  }

  return NextResponse.redirect(link.destinationUrl, { status: 302 });
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function keepAlive(promise: Promise<unknown>) {
  try {
    after(promise);
  } catch {
    // Outside a request (tests, scripts) there is nothing to keep alive.
  }
}

// The database is unreachable and this link is not cached yet. Say so and try
// again by itself, instead of the blank error page people used to get.
function retryPage(slug: string, error: unknown) {
  console.error(`[r] lookup failed for ${slug}, sent the retry page`, error);
  return new NextResponse(RETRY_PAGE, {
    status: 503,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "retry-after": "3",
    },
  });
}

// `after` only works inside a request; outside one (tests, scripts) the work
// just runs inline.
async function afterResponse(task: () => Promise<void>) {
  try {
    after(task);
  } catch {
    await task();
  }
}

// A link whose campaign was deleted (a disconnect wipes every campaign on the
// account) used to bounce people to the OpenReply homepage, which reads as a
// bait and switch. Instead: if the link carries the recipient token, find the
// live campaign that most recently dealt with that person and send them to its
// link. Otherwise show a short page listing the live links to pick from.
async function handleMissingLink(request: NextRequest) {
  const recipient = parseRecipientToken(
    new URL(request.url).searchParams.get("r")
  );

  if (recipient) {
    const logs = await prisma.dmLog.findMany({
      where: {
        createdAt: { gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) },
        automation: { isActive: true },
      },
      select: { commenterId: true, automationId: true },
      orderBy: { createdAt: "desc" },
      take: 20000,
    });
    const hit = logs.find((log) => hashRecipientId(log.commenterId) === recipient);
    if (hit) {
      const link = await prisma.trackedLink.findFirst({
        where: { automationId: hit.automationId },
        orderBy: TRACKED_LINK_ORDER,
        select: { slug: true },
      });
      if (link) {
        const next = new URL(`/r/${link.slug}`, request.url);
        next.searchParams.set("r", recipient);
        return NextResponse.redirect(next, { status: 302 });
      }
    }
  }

  const automations = await prisma.automation.findMany({
    where: { isActive: true, trackedLinks: { some: {} } },
    orderBy: { createdAt: "desc" },
    take: 30,
    select: {
      name: true,
      trackedLinks: {
        orderBy: TRACKED_LINK_ORDER,
        take: 1,
        select: { slug: true },
      },
    },
  });

  const items = automations
    .filter((a) => a.trackedLinks[0])
    .map(
      (a) =>
        `<li><a href="/r/${encodeURIComponent(a.trackedLinks[0].slug)}">${escapeHtml(a.name)}<span aria-hidden="true">→</span></a></li>`
    )
    .join("");

  return new NextResponse(movedPage(items), {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function movedPage(items: string) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>This link moved</title>
<style>
  :root { --bg: #f6f5f2; --card: #ffffff; --ink: #1b1a17; --muted: #6b675f; --line: #e3e0d9; --accent: #1b1a17; }
  @media (prefers-color-scheme: dark) { :root { --bg: #121212; --card: #1c1c1c; --ink: #f1efea; --muted: #a29d94; --line: #2e2d2a; --accent: #f1efea; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--ink); font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  main { max-width: 440px; margin: 0 auto; padding: 48px 16px; }
  h1 { font-size: 24px; line-height: 1.2; margin: 0 0 8px; letter-spacing: -0.01em; }
  p { margin: 0 0 24px; color: var(--muted); }
  ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
  a { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 14px 16px; background: var(--card); border: 1px solid var(--line); border-radius: 12px; color: var(--ink); text-decoration: none; font-weight: 600; }
  a:hover, a:focus-visible { border-color: var(--accent); outline: none; }
  a span { color: var(--muted); font-weight: 400; }
</style>
</head>
<body>
<main>
  <h1>This link moved</h1>
  <p>Sorry about that. Tap the one you came for and it opens right away.</p>
  <ul>${items}</ul>
</main>
</body>
</html>`;
}

const RETRY_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta http-equiv="refresh" content="3">
<title>Opening your guide</title>
<style>
  :root { --bg: #f6f5f2; --ink: #1b1a17; --muted: #6b675f; --line: #d9d5cc; }
  @media (prefers-color-scheme: dark) { :root { --bg: #121212; --ink: #f1efea; --muted: #a29d94; --line: #3a3834; } }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--ink); font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  main { max-width: 360px; padding: 24px 16px; text-align: center; }
  h1 { font-size: 22px; line-height: 1.25; margin: 0 0 8px; }
  p { margin: 0 0 20px; color: var(--muted); }
  a { display: inline-block; padding: 12px 20px; border: 1px solid var(--line); border-radius: 12px; color: var(--ink); text-decoration: none; font-weight: 600; }
</style>
</head>
<body>
<main>
  <h1>Opening your guide</h1>
  <p>It's taking a little longer than usual. This page tries again by itself every few seconds.</p>
  <a href="">Try now</a>
</main>
</body>
</html>`;
