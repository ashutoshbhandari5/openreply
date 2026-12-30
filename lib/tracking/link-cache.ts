import { getCache } from "@vercel/functions";
import { after } from "next/server";
import { prisma } from "@/lib/db/client";
import { loadHostedPage, type HostedPageView } from "@/lib/tracking/hosted-pages";

// What a DM button opens, kept in Vercel's runtime cache so a tap does not need
// the database. The free database stalls for a minute at a time under load, and
// every stall used to turn into a blank error page for whoever tapped a link.
//
// An entry older than REFRESH_AFTER_SECONDS is still served at once and
// refreshed in the background. If that refresh fails, the old entry stays, so a
// link that has opened once keeps opening through a database outage.
//
// Not Next's unstable_cache: it keeps the response open until its background
// refresh ends, so a stalled database would still stall the tap.

export type ResolvedLink = {
  id: string;
  workspaceId: string;
  automationId: string;
  instagramAccountId: string;
  destinationUrl: string;
  hosted: HostedPageView | null;
};

const REFRESH_AFTER_SECONDS = 300;
const KEEP_FOR_SECONDS = 30 * 24 * 60 * 60;

type CachedLink = { savedAt: number; link: ResolvedLink };

const cacheKey = (slug: string) => `tracked-link:${slug}`;

/** Thrown, not returned as null, so "no such link" is never cached. */
export class LinkNotFoundError extends Error {
  constructor(slug: string) {
    super(`No tracked link for ${slug}`);
    this.name = "LinkNotFoundError";
  }
}

async function loadLink(slug: string): Promise<ResolvedLink> {
  const link = await prisma.trackedLink.findUnique({
    where: { slug },
    select: {
      id: true,
      workspaceId: true,
      automationId: true,
      destinationUrl: true,
      automation: { select: { instagramAccountId: true } },
    },
  });
  if (!link) throw new LinkNotFoundError(slug);

  // A failure here must fail the whole load. Falling back to "no hosted copy"
  // would cache a redirect to claude.ai, which opens blank inside Instagram.
  const hosted = await loadHostedPage(link.workspaceId, link.destinationUrl);

  return {
    id: link.id,
    workspaceId: link.workspaceId,
    automationId: link.automationId,
    instagramAccountId: link.automation.instagramAccountId,
    destinationUrl: link.destinationUrl,
    hosted,
  };
}

async function loadAndSave(slug: string): Promise<ResolvedLink> {
  const link = await loadLink(slug);
  const entry: CachedLink = { savedAt: Date.now(), link };
  try {
    await getCache().set(cacheKey(slug), entry, { ttl: KEEP_FOR_SECONDS });
  } catch (error) {
    console.error(`[r] could not cache link ${slug}`, error);
  }
  return link;
}

export async function resolveLink(slug: string): Promise<ResolvedLink> {
  const entry = (await getCache()
    .get(cacheKey(slug))
    .catch(() => null)) as CachedLink | null | undefined;
  if (!entry) return loadAndSave(slug);

  if (Date.now() - entry.savedAt > REFRESH_AFTER_SECONDS * 1000) {
    after(() =>
      loadAndSave(slug).catch((error) =>
        console.error(`[r] refresh failed for ${slug}, kept the saved copy`, error)
      )
    );
  }
  return entry.link;
}

/** Call after a link's destination or its hosted page changes. */
export async function expireLinks(slugs: string[]) {
  const results = await Promise.allSettled(
    slugs.map((slug) => getCache().delete(cacheKey(slug)))
  );
  for (const result of results) {
    if (result.status === "rejected") {
      console.error("[r] could not clear a cached link", result.reason);
    }
  }
}
