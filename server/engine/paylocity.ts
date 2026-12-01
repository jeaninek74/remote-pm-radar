import { REFRESH } from '../config';
import { isRoleTitle } from './titles';
import { parseSalaryFromText } from './salary';
import { isoDate, stripHtml } from './text';
import { httpsRequest } from './http';
import type { BoardFetchResult, EmployerRow, RawJob } from './types';

interface PublicJob {
  JobId?: string | number;
  JobTitle?: string;
  LocationName?: string;
  JobLocation?: { Name?: string; City?: string; State?: string; Country?: string } | null;
  IsRemote?: boolean;
  IndeedRemoteType?: number;
  PublishedDate?: string;
  Description?: string;
  HiringDepartment?: string;
  id?: string | number;
  jobId?: string | number;
  title?: string;
  jobTitle?: string;
  location?: string;
  locationName?: string;
  description?: string;
  descriptionHtml?: string;
  postedDate?: string;
  publishedDate?: string;
  url?: string;
  applyUrl?: string;
  salary?: string;
  isRemote?: boolean;
}

async function getText(url: string, deadline: number): Promise<string> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('employer budget exceeded');
  const response = await httpsRequest(url, {
    method: 'GET',
    headers: { Accept: 'text/html,application/json,application/xhtml+xml', 'User-Agent': 'Mozilla/5.0' },
    timeoutMs: Math.min(REFRESH.timeoutMs, remaining),
  });
  if (response.status < 200 || response.status >= 300) throw new Error(`HTTP ${response.status}`);
  return response.text;
}

function decode(value: string): string {
  return value.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

function jobsFromJson(value: unknown): PublicJob[] {
  if (!value || typeof value !== 'object') return [];
  const record = value as Record<string, unknown>;
  const candidates = [record.Jobs, record.jobs, record.jobPostings, record.results, record.data, record.items];
  const rows = candidates.find(Array.isArray);
  return Array.isArray(rows) ? rows as PublicJob[] : [];
}

function pageData(html: string): unknown {
  const marker = html.indexOf('window.pageData');
  const start = html.indexOf('{', marker);
  if (marker < 0 || start < 0) return null;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = start; index < html.length; index += 1) {
    const char = html[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === '{') depth += 1;
    else if (char === '}' && --depth === 0) {
      try { return JSON.parse(html.slice(start, index + 1)); } catch { return null; }
    }
  }
  return null;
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

function paylocityDescriptionFromHtml(html: string): string {
  const container = /<div\b[^>]*class=(["'])[^"']*\bjob-preview-details\b[^"']*\1[^>]*>/gi.exec(html);
  if (!container) return '';
  const start = container.index + container[0].length;
  const divTags = /<\/?div\b[^>]*>/gi;
  divTags.lastIndex = start;
  let depth = 1;
  for (let tag = divTags.exec(html); tag; tag = divTags.exec(html)) {
    if (/^<\//.test(tag[0])) depth -= 1;
    else if (!/\/>$/.test(tag[0])) depth += 1;
    if (depth === 0) return html.slice(start, tag.index).trim();
  }
  return '';
}

function paylocityLocation(row: PublicJob, posting?: Record<string, unknown> | null): string {
  const jobLocation = row.JobLocation;
  const structuredLocation = posting?.jobLocation;
  const structuredAddress = Array.isArray(structuredLocation) ? structuredLocation[0] : structuredLocation;
  const address = structuredAddress && typeof structuredAddress === 'object'
    ? (structuredAddress as Record<string, unknown>).address as Record<string, unknown> | undefined : undefined;
  const addressCountry = address?.addressCountry;
  const country = addressCountry && typeof addressCountry === 'object'
    ? (addressCountry as Record<string, unknown>).name ?? (addressCountry as Record<string, unknown>).addressCountry
    : addressCountry;
  return [
    row.LocationName,
    jobLocation?.Name,
    [jobLocation?.City, jobLocation?.State, jobLocation?.Country].filter(Boolean).join(', '),
    [address?.addressLocality, address?.addressRegion, country].filter(Boolean).join(', '),
    row.location,
    row.locationName,
  ].map((value) => String(value ?? '').trim()).find(Boolean) ?? '';
}

export async function paylocity(employer: EmployerRow, known?: Set<string>): Promise<BoardFetchResult> {
  const guid = employer.slug.trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(guid)) {
    return { jobs: [], ok: false, error: 'invalid Paylocity company GUID', totalListed: 0 };
  }
  const boardUrl = employer.careers_url || `https://recruiting.paylocity.com/Recruiting/Jobs/All/${guid}`;
  const deadline = Date.now() + REFRESH.employerBudgetMs;
  const html = await getText(boardUrl, deadline);
  const rows = jobsFromJson(pageData(html));
  const unique = new Map<string, PublicJob>();
  for (const [index, row] of rows.entries()) {
    const id = String(row.JobId ?? row.id ?? row.jobId ?? index);
    unique.set(id, row);
  }
  const jobs: RawJob[] = [];
  let truncated = false;
  for (const [id, row] of unique) {
    const title = String(row.JobTitle ?? row.jobTitle ?? row.title ?? '');
    if (!isRoleTitle(title, undefined, employer)) continue;
    if (Date.now() >= deadline) { truncated = true; break; }
    const source = `paylocity:${guid}`;
    const applyUrl = String(row.applyUrl ?? `https://recruiting.paylocity.com/Recruiting/Jobs/Details/${encodeURIComponent(id)}`);
    const listLocation = paylocityLocation(row);
    if (known?.has(`${source}:${id}`)) {
      jobs.push({ source, ats: 'paylocity', board: guid, externalId: id, company: employer.name, title, locations: listLocation ? [listLocation] : [], applyUrl, linkType: 'employer', unchanged: true });
      continue;
    }
    const detail = await getText(applyUrl, deadline).catch(() => { truncated = true; return ''; });
    const posting = postingFromHtml(detail);
    const detailHtml = [
      posting?.description,
      paylocityDescriptionFromHtml(detail),
    ].map((value) => String(value ?? '').trim()).find(Boolean) ?? '';
    if (!detailHtml) truncated = true;
    const descriptionText = stripHtml(decode(String(detailHtml)));
    const location = paylocityLocation(row, posting);
    const isRemote = row.IsRemote === true || row.isRemote === true || posting?.jobLocationType === 'TELECOMMUTE' || /\bremote\b/i.test(location);
    const baseSalary = posting?.baseSalary;
    const salaryRecord = baseSalary && typeof baseSalary === 'object' ? baseSalary as Record<string, unknown> : {};
    const salaryValue = salaryRecord.value && typeof salaryRecord.value === 'object'
      ? salaryRecord.value as Record<string, unknown> : {};
    const salaryText = [
      salaryValue.minValue ?? salaryValue.value,
      salaryValue.maxValue,
      salaryValue.unitText,
      salaryRecord.currency,
    ].filter(Boolean).join(' ');
    const salary = parseSalaryFromText(String(row.salary ?? '').trim(), 'Paylocity posting')
      ?? parseSalaryFromText(salaryText, 'Paylocity structured salary')
      ?? parseSalaryFromText(descriptionText, 'Paylocity posting');
    jobs.push({
      source, ats: 'paylocity', board: guid, externalId: id, company: employer.name, title,
      locations: location ? [location] : [], workplaceType: isRemote ? 'remote' : null,
      isRemote: isRemote || null, descriptionHtml: String(detailHtml) || null,
      descriptionText: descriptionText || null, department: row.HiringDepartment ?? null, applyUrl, linkType: 'employer',
      postedAt: isoDate(String(posting?.datePosted ?? row.PublishedDate ?? row.publishedDate ?? row.postedDate ?? '')),
      postedConfidence: isoDate(String(posting?.datePosted ?? row.PublishedDate ?? row.publishedDate ?? row.postedDate ?? '')) ? 'confirmed' : 'unknown',
      salary,
      requisitionId: id,
    });
  }
  return { jobs, ok: true, totalListed: unique.size, uniqueRead: unique.size, truncated };
}
