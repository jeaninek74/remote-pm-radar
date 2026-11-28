import { REFRESH } from '../config';
import { isRoleTitle } from './titles';
import { parseSalaryFromText } from './salary';
import { isoDate, stripHtml } from './text';
import { httpsRequest } from './http';
import type { BoardFetchResult, EmployerRow, RawJob } from './types';

interface BambooJob {
  id: string | number;
  jobOpeningName?: string;
  jobOpeningShareUrl?: string;
  location?: { city?: string | null; state?: string | null; addressCountry?: string | null } | null;
  atsLocation?: { city?: string | null; state?: string | null; province?: string | null; country?: string | null } | null;
  isRemote?: boolean | null;
  locationType?: string | null;
  postedDate?: string | null;
  datePosted?: string | null;
  description?: string | null;
  compensation?: string | null;
  salary?: string | null;
}

export function bamboohrWorkplaceType(
  value: unknown,
  explicitlyRemote: boolean,
): { workplaceType: string | null; isRemote: boolean | null } {
  const locationType = String(value ?? '').trim().toLowerCase();
  const isHybrid = locationType === '2' || /hybrid/i.test(locationType);
  const isOnsite = locationType === '0' || /on.?site/i.test(locationType);
  const isRemote = !isHybrid && !isOnsite
    && (locationType === '1' || explicitlyRemote || /remote/i.test(locationType));
  return {
    workplaceType: isHybrid ? 'hybrid' : isOnsite ? 'onsite' : isRemote ? 'remote' : null,
    isRemote: isRemote || null,
  };
}

async function getJson<T>(url: string, deadline: number): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('employer budget exceeded');
  const response = await httpsRequest(url, {
    method: 'GET', headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' }, timeoutMs: Math.min(REFRESH.timeoutMs, remaining),
  });
  if (response.status < 200 || response.status >= 300) throw new Error(`HTTP ${response.status}`);
  return JSON.parse(response.text) as T;
}

export async function bamboohr(employer: EmployerRow, known?: Set<string>): Promise<BoardFetchResult> {
  const tenant = employer.slug.trim().replace(/\.bamboohr\.com$/i, '');
  if (!/^[a-z0-9-]+$/i.test(tenant)) return { jobs: [], ok: false, error: 'invalid BambooHR tenant', totalListed: 0 };
  const deadline = Date.now() + REFRESH.employerBudgetMs;
  const base = `https://${tenant}.bamboohr.com/careers`;
  const all = new Map<string, BambooJob>();
  let total = 0;
  let page = 1;
  while (true) {
    const payload = await getJson<{ meta?: { totalCount?: number }; result?: BambooJob[] }>(
      `${base}/list${page === 1 ? '' : `?page=${page}`}`,
      deadline,
    );
    const rows = Array.isArray(payload.result) ? payload.result : [];
    total = Number(payload.meta?.totalCount ?? total);
    const before = all.size;
    for (const job of rows) all.set(String(job.id), job);
    if (!rows.length || all.size >= total || all.size === before) break;
    page += 1;
    if (Date.now() >= deadline) break;
  }
  const jobs: RawJob[] = [];
  let truncated = false;
  for (const row of all.values()) {
    const title = row.jobOpeningName ?? '';
    if (!isRoleTitle(title, undefined, employer)) continue;
    if (Date.now() >= deadline) { truncated = true; break; }
    const id = String(row.id);
    const source = `bamboohr:${tenant}`;
    const applyUrl = row.jobOpeningShareUrl || `${base}/${encodeURIComponent(id)}`;
    const locationOf = (opening: BambooJob) => [
      opening.location?.city ?? opening.atsLocation?.city,
      opening.location?.state ?? opening.atsLocation?.state ?? opening.atsLocation?.province,
      opening.location?.addressCountry ?? opening.atsLocation?.country,
    ].filter(Boolean).join(', ');
    const location = locationOf(row);
    if (known?.has(`${source}:${id}`)) {
      jobs.push({ source, ats: 'bamboohr', board: tenant, externalId: id, company: employer.name, title, locations: location ? [location] : [], applyUrl, linkType: 'employer', unchanged: true });
      continue;
    }
    let detail: { result?: { jobOpening?: BambooJob } } = {};
    try {
      detail = await getJson<{ result?: { jobOpening?: BambooJob } }>(`${base}/${encodeURIComponent(id)}/detail`, deadline);
    } catch {
      truncated = true;
    }
    const opening = detail.result?.jobOpening ?? row;
    const detailLocation = locationOf(opening) || location;
    const { workplaceType, isRemote } = bamboohrWorkplaceType(
      opening.locationType ?? row.locationType,
      opening.isRemote === true || row.isRemote === true,
    );
    const html = opening.description ?? '';
    const text = stripHtml(html);
    jobs.push({
      source, ats: 'bamboohr', board: tenant, externalId: id, company: employer.name,
      title: opening.jobOpeningName ?? title, locations: detailLocation ? [detailLocation] : [],
      workplaceType, isRemote: isRemote || null,
      descriptionHtml: html || null, descriptionText: text || null, applyUrl, linkType: 'employer',
      postedAt: isoDate(opening.postedDate ?? opening.datePosted ?? row.postedDate ?? row.datePosted),
      postedConfidence: isoDate(opening.postedDate ?? opening.datePosted ?? row.postedDate ?? row.datePosted) ? 'confirmed' : 'unknown',
      salary: parseSalaryFromText(opening.compensation ?? opening.salary ?? text, 'BambooHR posting'),
      requisitionId: id,
    });
  }
  return { jobs, ok: true, totalListed: total || all.size, uniqueRead: all.size, truncated: truncated || all.size < total };
}
