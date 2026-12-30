import { companyKey, titleKey } from './text';
import { nameTokens } from './resolve';

export interface DedupeRow {
  id: number;
  job_key: string;
  company: string;
  title: string;
  apply_url?: string | null;
  requisition_id?: string | null;
  posted_at?: string | null;
  app_status?: string | null;
  link_type?: string | null;
  bucket?: string | null;
  bucket_reason?: string | null;
}

const REMOTE_TITLE_SUFFIX = /\b(?:fully\s+remote|100%\s+remote|us\s+remote|u\.s\.?\s+remote|remote)\b/gi;

function isTrackedStatus(status?: string | null): boolean {
  return Boolean(status) && status !== 'Not Applied';
}

const TRACKING_QUERY_PARAMS = new Set([
  'utm', 'source', 'src', 'ref', 'referrer', 'fbclid', 'gclid', 'mc_cid', 'mc_eid',
  'rx_source', 'rx_medium', 'rx_campaign', 'rx_job', 'rx_ch', 'rx_p',
  'lever-source', 'lever-origin', 'lever-via', 'gh_src', 'ashby_jid',
]);

function normalizedApplyUrl(url?: string | null): string | null {
  const raw = url?.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    const path = parsed.pathname.replace(/\/+$/, '');
    const keptParams: [string, string][] = [];
    for (const [k, v] of parsed.searchParams.entries()) {
      const key = k.toLowerCase();
      if (key.startsWith('utm_') || TRACKING_QUERY_PARAMS.has(key)) continue;
      keptParams.push([key, v.trim().toLowerCase()]);
    }
    keptParams.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    const query = keptParams.length
      ? `?${keptParams.map(([k, v]) => `${k}=${v}`).join('&')}`
      : '';
    return `${parsed.host.toLowerCase()}${path.toLowerCase()}${query}`;
  } catch {
    return null;
  }
}

export function sharedBoardPostingKey(
  jobKey: string,
  company: string,
  requisitionId?: string | null,
  title?: string | null,
  postedAt?: string | null,
): string | null {
  const oracleMatch = jobKey.match(/^oracle:([^/]+)\/[^:]+:(.+)$/);
  if (oracleMatch) return `oracle-posting:${oracleMatch[1].toLowerCase()}:${oracleMatch[2]}`;

  const postedDate = postedAt?.slice(0, 10);
  if (
    /^phenom:/i.test(jobKey)
    && requisitionId?.trim()
    && title?.trim()
    && postedDate
    && /^\d{4}-\d{2}-\d{2}$/.test(postedDate)
  ) {
    return `phenom-posting:${requisitionId.trim().toLowerCase()}:${titleKey(title)}:${postedDate}`;
  }

  if (
    requisitionId?.trim()
    && title?.trim()
    && postedDate
    && /^\d{4}-\d{2}-\d{2}$/.test(postedDate)
  ) {
    const companyName = nameTokens(company)[0] ?? companyKey(company);
    return `posting:${companyName}:${requisitionId.trim().toLowerCase()}:${titleKey(title)}:${postedDate}`;
  }
  return null;
}

export function dedupeKeys(row: DedupeRow): string[] {
  const local = row.bucket === 'local'
    || (row.bucket === 'queue' && row.bucket_reason?.startsWith('Nearby on-site/hybrid — '));
  const comp = companyKey(row.company);
  const tKey = titleKey(row.title);
  const baseKey = `${comp}::${tKey}`;
  const keys = [`${local ? 'local|' : ''}${baseKey}`];
  const strippedTitleKey = titleKey(row.title.replace(REMOTE_TITLE_SUFFIX, ' '));
  if (strippedTitleKey && strippedTitleKey !== tKey) {
    keys.push(`${local ? 'local|' : ''}${comp}::${strippedTitleKey}`);
  }
  if (isTrackedStatus(row.app_status)) {
    keys.push(baseKey, `local|${baseKey}`);
    if (strippedTitleKey && strippedTitleKey !== tKey) {
      keys.push(`${comp}::${strippedTitleKey}`, `local|${comp}::${strippedTitleKey}`);
    }
  }
  const urlKey = normalizedApplyUrl(row.apply_url);
  if (urlKey) keys.push(`url:${urlKey}`);
  const postingKey = sharedBoardPostingKey(row.job_key, row.company, row.requisition_id, row.title, row.posted_at);
  if (postingKey) keys.push(postingKey);
  return [...new Set(keys)];
}

/** Rows arrive pre-sorted in winner-priority order. */
export function duplicateLosers(rows: DedupeRow[]): Map<number, number> {
  const winners = new Map<string, number>();
  const losers = new Map<number, number>();

  for (const row of rows) {
    const keys = dedupeKeys(row);
    let winnerId: number | undefined;
    for (const key of keys) {
      winnerId = winners.get(key);
      if (winnerId !== undefined) break;
    }
    if (winnerId !== undefined) {
      losers.set(row.id, winnerId);
      continue;
    }
    for (const key of keys) winners.set(key, row.id);
  }
  return losers;
}
