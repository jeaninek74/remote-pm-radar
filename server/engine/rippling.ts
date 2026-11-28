import { REFRESH } from '../config';
import { isRoleTitle } from './titles';
import { parseSalaryFromText } from './salary';
import { isoDate, stripHtml } from './text';
import { httpsRequest } from './http';
import type { BoardFetchResult, EmployerRow, RawJob } from './types';

interface RssJob {
  id: string;
  title: string;
  url: string;
  description: string;
  postedAt: string | null;
}

type RipplingLocation = { id?: string; label?: string } | string;

interface RipplingListJob {
  uuid?: string;
  name?: string;
  url?: string;
  workLocation?: RipplingLocation | null;
  workLocations?: RipplingLocation[] | null;
}

interface RipplingDetail {
  uuid?: string;
  name?: string;
  url?: string;
  description?: { company?: string; role?: string } | string | null;
  workLocations?: RipplingLocation[] | null;
  createdOn?: string | null;
  payRangeDetails?: { rangeStart?: string | number; rangeEnd?: string | number; currency?: string; frequency?: string }[] | null;
  jsonLd?: Record<string, unknown> | null;
}

async function getText(
  url: string,
  deadline: number,
  accept = 'application/rss+xml,application/json,text/html',
): Promise<string> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('employer budget exceeded');
  const response = await httpsRequest(url, {
    method: 'GET', headers: { Accept: accept, 'User-Agent': 'Mozilla/5.0' },
    timeoutMs: Math.min(REFRESH.timeoutMs, remaining),
  });
  if (response.status < 200 || response.status >= 300) throw new Error(`HTTP ${response.status}`);
  return response.text;
}

async function getJson<T>(url: string, deadline: number): Promise<T> {
  return JSON.parse(await getText(url, deadline)) as T;
}

function decode(value: string): string {
  return value.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/<\!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
}

function rssJobs(xml: string): RssJob[] {
  return [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)].map((item, index) => {
    const tag = (name: string) => decode(new RegExp(`<${name}[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i').exec(item[1])?.[1] ?? '').trim();
    const url = tag('link');
    const title = tag('title');
    const date = tag('pubDate') || tag('dc:date');
    return { id: /\/job\/([^/?#]+)/i.exec(url)?.[1] ?? String(index), title, url, description: tag('description'), postedAt: date || null };
  }).filter((job) => job.title && job.url);
}

function htmlJobs(html: string, base: string): RssJob[] {
  const jobs: RssJob[] = [];
  const cardPattern = /<a\b[^>]*href=["']([^"']*\/job\/([^"'/?#]+)[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi;
  for (const match of html.matchAll(cardPattern)) {
    jobs.push({ id: match[2], title: stripHtml(decode(match[3])).trim(), url: new URL(decode(match[1]), base).toString(), description: '', postedAt: null });
  }
  return jobs.filter((job) => job.title);
}

function postingFromHtml(html: string): Record<string, unknown> | null {
  for (const match of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const parsed = JSON.parse(match[1]) as Record<string, unknown> | Record<string, unknown>[];
      const candidates = Array.isArray(parsed) ? parsed : [parsed];
      const posting = candidates.find((item) => {
        const type = item['@type'];
        return type === 'JobPosting' || (Array.isArray(type) && type.includes('JobPosting'));
      });
      if (posting) return posting;
    } catch {
      continue;
    }
  }
  return null;
}

function ripplingRows(value: unknown): { rows: RipplingListJob[]; next: string | null } {
  if (Array.isArray(value)) return { rows: value as RipplingListJob[], next: null };
  if (!value || typeof value !== 'object') return { rows: [], next: null };
  const record = value as Record<string, unknown>;
  const rows = [record.results, record.jobs, record.data, record.items].find(Array.isArray) as RipplingListJob[] | undefined;
  const paging = record.pagination && typeof record.pagination === 'object' ? record.pagination as Record<string, unknown> : {};
  const next = record.next ?? record.nextPage ?? record.nextUrl ?? paging.next ?? paging.nextUrl;
  const cursor = record.nextCursor ?? record.next_cursor ?? paging.nextCursor ?? paging.next_cursor;
  return {
    rows: rows ?? [],
    next: typeof next === 'string' && next ? next
      : typeof cursor === 'string' && cursor ? `?cursor=${encodeURIComponent(cursor)}` : null,
  };
}

function labelOfLocation(location: RipplingLocation | null | undefined): string {
  if (typeof location === 'string') return location.trim();
  return location?.label?.trim() ?? '';
}

function nativeSalaryText(details: RipplingDetail): string {
  return (details.payRangeDetails ?? []).map((range) => [
    range.rangeStart, range.rangeEnd, range.currency, range.frequency,
  ].filter(Boolean).join(' ')).filter(Boolean).join('; ');
}

function nativeDescription(details: RipplingDetail): string {
  if (typeof details.description === 'string') return details.description;
  if (!details.description || typeof details.description !== 'object') return '';
  return [details.description.role, details.description.company].filter(Boolean).join('\n');
}

function nativeLocation(details: RipplingDetail): string[] {
  const values = (details.workLocations ?? []).map(labelOfLocation).filter(Boolean);
  const jsonLd = details.jsonLd;
  const jsonLocations = jsonLd?.jobLocation;
  const rows = Array.isArray(jsonLocations) ? jsonLocations : jsonLocations ? [jsonLocations] : [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const address = (row as Record<string, unknown>).address;
    if (!address || typeof address !== 'object') continue;
    const record = address as Record<string, unknown>;
    const label = [record.addressLocality, record.addressRegion, record.addressCountry]
      .filter(Boolean).join(', ');
    if (label) values.push(label);
  }
  return [...new Set(values)];
}

async function readNativeRippling(
  slug: string,
  employer: EmployerRow,
  known: Set<string> | undefined,
  deadline: number,
): Promise<BoardFetchResult> {
  const apiBase = `https://api.rippling.com/platform/api/ats/v1/board/${encodeURIComponent(slug)}/jobs`;
  const listed: RipplingListJob[] = [];
  let next: string | null = apiBase;
  const seenPages = new Set<string>();
  while (next && !seenPages.has(next)) {
    seenPages.add(next);
    const pageUrl = new URL(next.startsWith('http') ? next : next, apiBase);
    if (pageUrl.hostname !== 'api.rippling.com') throw new Error('Rippling pagination left the public ATS API host');
    const page = ripplingRows(await getJson<unknown>(pageUrl.toString(), deadline));
    listed.push(...page.rows);
    if (!page.next) next = null;
    else if (page.next.startsWith('http')) next = page.next;
    else if (page.next.startsWith('?')) next = `${apiBase}${page.next}`;
    else next = new URL(page.next, apiBase).toString();
  }

  const unique = new Map<string, { row: RipplingListJob; locations: string[] }>();
  for (const row of listed) {
    const id = String(row.uuid ?? '');
    if (!id) continue;
    const existing = unique.get(id);
    const locations = [
      ...((row.workLocations ?? []).map(labelOfLocation)),
      labelOfLocation(row.workLocation),
    ].filter(Boolean);
    if (existing) existing.locations.push(...locations);
    else unique.set(id, { row, locations });
  }

  const jobs: RawJob[] = [];
  let truncated = false;
  for (const [id, entry] of unique) {
    const title = entry.row.name ?? '';
    if (!isRoleTitle(title, undefined, employer)) continue;
    if (Date.now() >= deadline) { truncated = true; break; }
    const source = `rippling:${slug}`;
    const applyUrl = entry.row.url || `https://ats.rippling.com/${slug}/jobs/${encodeURIComponent(id)}`;
    if (known?.has(`${source}:${id}`)) {
      jobs.push({
        source, ats: 'rippling', board: slug, externalId: id, company: employer.name, title,
        locations: [...new Set(entry.locations)], applyUrl, linkType: 'employer', unchanged: true,
      });
      continue;
    }

    let details: RipplingDetail = {};
    try {
      details = await getJson<RipplingDetail>(`${apiBase}/${encodeURIComponent(id)}`, deadline);
    } catch {
      truncated = true;
    }
    const descriptionHtml = nativeDescription(details);
    const descriptionText = stripHtml(decode(descriptionHtml));
    const locations = [...new Set([...entry.locations, ...nativeLocation(details)])];
    const isRemote = details.jsonLd?.jobLocationType === 'TELECOMMUTE' || locations.some((location) => /\bremote\b/i.test(location));
    jobs.push({
      source, ats: 'rippling', board: slug, externalId: id, company: employer.name,
      title: details.name ?? title, locations, workplaceType: isRemote ? 'remote' : null,
      isRemote: isRemote || null, descriptionHtml: descriptionHtml || null,
      descriptionText: descriptionText || null, applyUrl: details.url ?? applyUrl, linkType: 'employer',
      postedAt: isoDate(details.createdOn),
      postedConfidence: isoDate(details.createdOn) ? 'confirmed' : 'unknown',
      salary: parseSalaryFromText(nativeSalaryText(details) || descriptionText, 'Rippling posting'),
      requisitionId: id,
    });
  }
  return { jobs, ok: true, totalListed: unique.size, uniqueRead: unique.size, truncated };
}

export async function rippling(employer: EmployerRow, known?: Set<string>): Promise<BoardFetchResult> {
  const rawSlug = employer.slug.trim().replace(/^https?:\/\//i, '');
  const slug = rawSlug.replace(/^ats\.rippling\.com\//i, '').replace(/\.rippling-ats\.com.*$/i, '').replace(/\/.*$/, '');
  if (!/^[a-z0-9-]+$/i.test(slug)) return { jobs: [], ok: false, error: 'invalid Rippling board slug', totalListed: 0 };
  const deadline = Date.now() + REFRESH.employerBudgetMs;
  const host = employer.careers_url
    ? new URL(employer.careers_url).host
    : rawSlug.startsWith('ats.rippling.com/') ? 'ats.rippling.com' : `${slug}.rippling-ats.com`;
  try {
    return await readNativeRippling(slug, employer, known, deadline);
  } catch (error) {
    if (host === 'ats.rippling.com' || !/HTTP (?:400|404)\b/.test(error instanceof Error ? error.message : String(error))) throw error;
  }
  const base = `https://${host}`;
  let raw = '';
  try {
    raw = await getText(`${base}/api/rss.xml`, deadline);
  } catch {
    raw = await getText(`${base}/jobs`, deadline);
  }
  const listed = rssJobs(raw).length ? rssJobs(raw) : htmlJobs(raw, base);
  const unique = new Map(listed.map((job) => [job.id, job]));
  const jobs: RawJob[] = [];
  let truncated = false;
  for (const [id, job] of unique) {
    if (!isRoleTitle(job.title, undefined, employer)) continue;
    if (Date.now() >= deadline) { truncated = true; break; }
    const source = `rippling:${slug}`;
    if (known?.has(`${source}:${id}`)) {
      jobs.push({ source, ats: 'rippling', board: slug, externalId: id, company: employer.name, title: job.title, locations: [], applyUrl: job.url, linkType: 'employer', unchanged: true });
      continue;
    }
    const detail = await getText(job.url, deadline, 'text/html,application/xhtml+xml,application/json')
      .catch(() => { truncated = true; return ''; });
    const posting = postingFromHtml(detail);
    const html = String(posting?.description ?? job.description);
    const descriptionText = stripHtml(decode(html));
    const jsonLocation = posting?.jobLocation;
    const jsonLocationItem = Array.isArray(jsonLocation) ? jsonLocation[0] : jsonLocation;
    const jsonAddress = jsonLocationItem && typeof jsonLocationItem === 'object'
      ? (jsonLocationItem as Record<string, unknown>).address as Record<string, unknown> | undefined : undefined;
    const location = [
      jsonAddress?.addressLocality, jsonAddress?.addressRegion,
      typeof jsonAddress?.addressCountry === 'string' ? jsonAddress.addressCountry
        : (jsonAddress?.addressCountry as Record<string, unknown> | undefined)?.name,
    ].filter(Boolean).join(', ') || /\b(?:remote|hybrid|[A-Z][a-z]+,\s*[A-Z]{2})\b/.exec(descriptionText)?.[0] || '';
    const isRemote = posting?.jobLocationType === 'TELECOMMUTE' || /\bremote\b/i.test(location);
    jobs.push({
      source, ats: 'rippling', board: slug, externalId: id, company: employer.name, title: job.title,
      locations: location ? [location] : [], workplaceType: isRemote ? 'remote' : null,
      isRemote: isRemote || null, descriptionHtml: html || null, descriptionText: descriptionText || null,
      applyUrl: String(posting?.url ?? job.url), linkType: 'employer',
      postedAt: isoDate(String(posting?.datePosted ?? job.postedAt ?? '')),
      postedConfidence: isoDate(String(posting?.datePosted ?? job.postedAt ?? '')) ? 'confirmed' : 'unknown',
      salary: parseSalaryFromText(descriptionText, 'Rippling posting'), requisitionId: id,
    });
  }
  return { jobs, ok: true, totalListed: unique.size, uniqueRead: unique.size, truncated };
}
