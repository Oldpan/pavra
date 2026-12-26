import { PAVRA_TOPIC_CHARS, PAVRA_TOPIC_PATTERN } from "@t3tools/contracts/pavraJournal";
import { parseUrl } from "../url.ts";

// One policy for settings, the RSS reader, the on-disk projection and both clients.
// Links point at individual articles. Search, login and arbitrary redirects are not articles.
export function pavraNewsUrl(value: string) {
  if (
    value.length > 2048 ||
    /[\p{Cc}\\]/u.test(value) ||
    !/^https:\/\/news\.google\.com(?::443)?\//iu.test(value.trim())
  )
    return null;
  const url = parseUrl(value.trim());
  if (
    !url ||
    url.protocol !== "https:" ||
    url.origin !== "https://news.google.com" ||
    url.username ||
    url.password ||
    !/^\/(?:rss\/articles|articles|read)\/[\w=-]+$/u.test(url.pathname)
  )
    return null;
  url.hash = "";
  return url.href.length <= 2048 ? url.href : null;
}

export function pavraTopicQuery(raw: string) {
  if (raw.length > 512 || !PAVRA_TOPIC_PATTERN.test(raw)) return null;
  const query = raw.trim().replace(/\s+/gu, " ");
  return query.length && query.length <= PAVRA_TOPIC_CHARS ? query : null;
}
