import { REFRESH } from '../config';
import { isRoleTitle } from './titles';
import { parseSalaryFromText } from './salary';
import { isoDate, stripHtml } from './text';
import { httpsRequest } from './http';
import type { BoardFetchResult, EmployerRow, RawJob } from './types';

interface MyJobsSite {
  clientName?: string;
  orgoid?: string;
  myJobsToken?: string;
}

interface MyJobsRequisition {
  reqId?: string;
  jobTitle?: string;
  requisitionLocations?: {
    nameCode?: { longName?: string | null; codeValue?: string | null } | null;
    address?: {
      cityName?: string | null;
      country?: { longName?: string | null; codeValue?: string | null } | null;
      countrySubdivisionLevel1?: { longName?: string | null; codeValue?: string | null } | null;
    } | null;
  }[] | null;
  postedDate?: string | null;
  postDate?: string | null;
  requisitionTitle?: string | null;
  requisitionDescription?: string | null;
  itemID?: string | number;
  postingInstructions?: { timestampLastPosted?: string | null; postingChannel?: { internetAddress?: string | null } | null }[] | null;
}

async function getJson<T>(url: string, deadline: number, headers?: Record<string, string>): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('employer budget exceeded');
  const response = await httpsRequest(url, {
    method: 'GET',
    headers: { Accept: 'application/json', 'Accept-Language': 'en-US', 'User-Agent': 'Mozilla/5.0', ...headers },
    timeoutMs: Math.min(REFRESH.timeoutMs, remaining),
  });
  if (response.status < 200 || response.status >= 300) throw new Error(`HTTP ${response.status}`);
  return JSON.parse(response.text) as T;
}

function locationsOf(job: MyJobsRequisition): string[] {
  return [...new Set((job.requisitionLocations ?? []).map((location) => {
    const label = location.nameCode?.longName?.trim() || location.nameCode?.codeValue?.trim();
    const address = location.address;
    return [label, address?.cityName, address?.countrySubdivisionLevel1?.longName, address?.country?.longName]
      .filter((value, index, values): value is string => Boolean(value) && values.indexOf(value) === index)
      .join(', ');
  }).filter(Boolean))];
}

export async function adpMyJobs(employer: EmployerRow, known?: Set<string>): Promise<BoardFetchResult> {
  const site = employer.slug.trim();
  if (!/^[a-z0-9_-]+$/i.test(site)) {
    return { jobs: [], ok: false, error: 'invalid ADP MyJobs site slug', totalListed: 0 };
  }
  const deadline = Date.now() + REFRESH.employerBudgetMs;
  const config = await getJson<MyJobsSite>(
    `https://myjobs.adp.com/public/staffing/v1/career-site/${encodeURIComponent(site)}`,
    deadline,
  );
  if (!config.orgoid || !config.myJobsToken) throw new Error('ADP MyJobs site response omitted its public job-list credentials');
  const headers = { orgoid: config.orgoid, myjobstoken: config.myJobsToken };
  const pageSize = 100;
  const requisitions = new Map<string, MyJobsRequisition>();
  let total = 0;
  let truncated = false;
  for (let skip = 0; ; skip += pageSize) {
    const page = await getJson<{ count?: number; jobRequisitions?: MyJobsRequisition[] }>(
      `https://my.adp.com/myadp_prefix/mycareer/public/staffing/v1/job-requisitions/apply-custom-filters?$top=${pageSize}&$skip=${skip}&tz=UTC`,
      deadline,
      headers,
    );
    const rows = Array.isArray(page.jobRequisitions) ? page.jobRequisitions : [];
    total = Number(page.count ?? total);
    for (const row of rows) {
      if (row.reqId) requisitions.set(row.reqId, row);
    }
    if (!rows.length || requisitions.size >= total) break;
    if (Date.now() >= deadline) { truncated = true; break; }
  }

  const jobs: RawJob[] = [];
  for (const [reqId, row] of requisitions) {
    if (!isRoleTitle(row.jobTitle ?? '', undefined, employer)) continue;
    if (Date.now() >= deadline) { truncated = true; break; }
    const source = `adp-myjobs:${site}`;
    const applyUrl = `https://myjobs.adp.com/${encodeURIComponent(site)}/cx/job-details?reqId=${encodeURIComponent(reqId)}`;
    if (known?.has(`${source}:${reqId}`)) {
      jobs.push({
        source, ats: 'adp-myjobs', board: site, externalId: reqId, company: employer.name,
        title: row.jobTitle ?? '', locations: locationsOf(row), applyUrl, linkType: 'employer',
        postedAt: isoDate(row.postedDate ?? row.postDate), unchanged: true,
      });
      continue;
    }
    let detail: Record<string, unknown> = {};
    try {
      detail = await getJson<Record<string, unknown>>(
        `https://my.adp.com/myadp_prefix/mycareer/public/staffing/v1/job-requisitions/search-meta/${encodeURIComponent(reqId)}`,
        deadline,
        headers,
      );
    } catch {
      truncated = true;
    }
    const envelope = (detail.result && typeof detail.result === 'object' ? detail.result : detail) as Record<string, unknown>;
    const detailRows = Array.isArray(envelope.jobRequisitions) ? envelope.jobRequisitions : [];
    const record = (detailRows[0] && typeof detailRows[0] === 'object'
      ? detailRows[0]
      : envelope.jobRequisition && typeof envelope.jobRequisition === 'object' ? envelope.jobRequisition : envelope) as Record<string, unknown>;
    const html = String(record.jobDescription ?? record.requisitionDescription ?? record.description ?? '');
    const postingInstructions = Array.isArray(record.postingInstructions) ? record.postingInstructions as MyJobsRequisition['postingInstructions'] : [];
    const postedFromInstruction = postingInstructions?.[0]?.timestampLastPosted;
    const text = stripHtml(html);
    const originalPostedAt = [record.postedDate, record.postDate, row.postedDate, row.postDate]
      .map((value) => isoDate(value == null ? null : String(value)))
      .find((value): value is string => value !== null) ?? null;
    // Many ADP MyJobs sites (e.g. World Wide Technology) publish only timestampLastPosted;
    // it is accepted as the posting date.
    const postedAt = originalPostedAt ?? isoDate(String(postedFromInstruction ?? ''));
    const locationNames = locationsOf(row);
    const remote = locationNames.some((value) => /\bremote\b/i.test(value));
    jobs.push({
      source, ats: 'adp-myjobs', board: site, externalId: reqId, company: employer.name,
      title: String(record.requisitionTitle ?? record.jobTitle ?? row.jobTitle ?? ''), locations: locationNames,
      workplaceType: remote ? 'remote' : null, isRemote: remote || null,
      descriptionHtml: html || null, descriptionText: text || null, applyUrl, linkType: 'employer',
      postedAt, postedConfidence: postedAt ? 'confirmed' : 'unknown', salary: parseSalaryFromText(text, 'ADP MyJobs description'),
      requisitionId: reqId,
    });
  }
  return { jobs, ok: true, totalListed: total, uniqueRead: requisitions.size, truncated };
}
