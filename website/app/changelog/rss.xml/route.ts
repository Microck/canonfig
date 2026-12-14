import { buildChangelogRss, loadChangelog } from '@/lib/changelog';
import { siteUrl } from '@/lib/site';

export const dynamic = 'force-static';

export function GET(): Response {
  const xml = buildChangelogRss(loadChangelog(), siteUrl.origin);
  return new Response(xml, {
    headers: {
      'content-type': 'application/rss+xml; charset=utf-8',
    },
  });
}
