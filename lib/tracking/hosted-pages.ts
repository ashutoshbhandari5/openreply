import { prisma } from "@/lib/db/client";

// Guide pages copied onto OpenReply's own domain (see HostedPage in the
// schema). /r/<slug> serves the copy instead of redirecting to claude.ai, so a
// DM button opens one plain page in Instagram's in-app browser.

export type HostedPageView = {
  id: string;
  html: string;
  version: number;
  filePaths: string[];
};

const CACHE_TTL_MS = 60_000;
const cache = new Map<string, { at: number; page: HostedPageView | null }>();

/** Clears the in-memory cache (tests, and after an upload on this instance). */
export function clearHostedPageCache() {
  cache.clear();
}

export async function findHostedPage(
  workspaceId: string,
  sourceUrl: string
): Promise<HostedPageView | null> {
  const key = `${workspaceId}\n${sourceUrl}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.page;

  const row = await prisma.hostedPage.findUnique({
    where: { workspaceId_sourceUrl: { workspaceId, sourceUrl } },
    select: {
      id: true,
      html: true,
      updatedAt: true,
      files: { select: { path: true } },
    },
  });
  const page = row
    ? {
        id: row.id,
        html: row.html,
        version: row.updatedAt.getTime(),
        filePaths: row.files.map((file) => file.path),
      }
    : null;
  cache.set(key, { at: Date.now(), page });
  return page;
}

/**
 * Points the page's references to its own files (hero.jpg, css/site.css) at
 * /p/<id>/<version>/<path>. Only exact references to stored files are
 * rewritten, so in-page anchors (#step-2) and outside links keep working. The
 * version changes on every upload, so the files can be cached forever.
 */
export function renderHostedPage(page: HostedPageView) {
  let html = page.html;
  for (const path of page.filePaths) {
    const target = `/p/${page.id}/${page.version}/${path}`;
    const escaped = escapeRegExp(path);
    html = html
      .replace(
        new RegExp(`((?:src|href|poster|srcset)\\s*=\\s*)(["'])(?:\\./)?${escaped}\\2`, "g"),
        `$1$2${target}$2`
      )
      .replace(
        new RegExp(`url\\(\\s*(["']?)(?:\\./)?${escaped}\\1\\s*\\)`, "g"),
        `url($1${target}$1)`
      );
  }
  return html;
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const SAFE_PATH = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

export function isSafeHostedFilePath(path: string) {
  return SAFE_PATH.test(path) && !path.split("/").some((part) => part === ".." || part === ".");
}
