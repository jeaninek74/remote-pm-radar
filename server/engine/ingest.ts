import { getHeapStatistics } from 'node:v8';
import { acquireRefreshLock, migrate, one, q, type RefreshLock } from '../db';
import { PROFILE, REFRESH, RULES } from '../config';
import { WATCHLIST, employersForRoleFamily } from '../data/employers.seed';
import { OWNERSHIP_RECORDS } from '../data/ownership';
import { BLACK_OWNED_DIRECTORY } from '../data/black-owned-directory';
import { MANUAL_EMPLOYERS } from '../data/manual-employers';
import { TRACKED_STATE_EMPLOYERS } from '../data/state-employers';
import { fetchBoard, parseWorkdayUrl } from './sources';
import { evaluateLocation, LOCATION_RULES_VERSION } from './location';
import { matchLocalArea } from './local-area';
import { classifyCategory } from './category';
import { CONTACT_RULES_VERSION, extractContacts } from './contacts';
import { classifySalary } from './salary';
import { scoreJob } from './match';
import { detectUrgency } from './urgency';
import { isOwnershipWatchTitle, isRoleTitle, needsProjectEvidence } from './titles';
import { ACTIVE_ROLE_FAMILY } from './roles/active';
import { companyKey, daysBetween, norm, slugify, truncate } from './text';
import { checkLink, fetchJson, mapLimit } from './http';
import { forEachWhileLocked } from './sweep-guard';
import type { Ats, BoardFetchResult, EmployerRow, RawJob } from './types';
import { adpBoardUrl, adpCoordinates } from './adp';
import type { EvaluatedJob } from './types';
import { nameTokens, namesAgree, resolveBoard } from './resolve';
import { dedupeKeys, duplicateLosers, type DedupeRow } from './dedupe';
import { isNonEmployerBoard, NON_EMPLOYER_BOARDS, validateBoardCandidate } from './harvest';
import { discoveryBudget } from './discovery-budget';
import { memoryIsHigh, memoryLimitBytes } from './memory';

export { sharedBoardPostingKey } from './dedupe';

export { nameTokens, namesAgree };

let running = false;
let followUpRequested = false;
let followUpsEnabled = true;
const inFlight = new Map<string, number>();

export function employersInFlight(now = Date.now()): string[] {
  return [...inFlight]
    .map(([employer, startedAt]) => ({ employer, elapsed: Math.max(0, now - startedAt) }))
    .sort((a, b) => b.elapsed - a.elapsed)
    .map(({ employer, elapsed }) => `${employer} (${Math.floor(elapsed / 1000)}s)`);
}

const REFRESH_LOCK_LOST_MESSAGE = 'Refresh lock connection lost; stopping so a second sweep cannot overlap';

class RefreshLockLostError extends Error {
  constructor() {
    super(REFRESH_LOCK_LOST_MESSAGE);
    this.name = 'RefreshLockLostError';
  }
}

export const SWEEP_EMPLOYER_WHERE = "active = TRUE AND careers_url IS NOT NULL AND ats <> 'browser'";

const normalizedEmployerNameSql = (expression: string): string =>
  `regexp_replace(lower(regexp_replace(${expression}, '[^a-zA-Z0-9]', '', 'g')), '(incorporated|inc|limited|ltd|company|co|corporation|corp|llc)$', '', 'g')`;

const seedRowsCte = `seed AS (
  SELECT * FROM unnest(
    $1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[]
  ) WITH ORDINALITY AS s(name, ats, slug, industry, company_size, hq_state, careers_url, seed_order)
)`;

export function isRefreshing(): boolean {
  return running;
}

export function requestFollowUpSweep(): void {
  if (running && followUpsEnabled) followUpRequested = true;
}

export function stopFollowUps(): void {
  followUpRequested = false;
  followUpsEnabled = false;
}

export async function archiveNonEmployerBoards(): Promise<{ employers: number; jobs: number }> {
  const boards = [...NON_EMPLOYER_BOARDS].map((key) => {
    const separator = key.indexOf(':');
    return [key.slice(0, separator), key.slice(separator + 1)] as const;
  });
  if (!boards.length) return { employers: 0, jobs: 0 };

  const values = boards.flatMap(([ats, slug]) => [ats, slug]);
  const boardPredicate = boards
    .map((_, index) => `(ats = $${index * 2 + 1} AND slug = $${index * 2 + 2})`)
    .join(' OR ');
  const status = 'Job aggregator — not an employer board';
  const reason = 'Removed: job aggregator that reposts other employers’ roles, not the employer.';
  const employers = await q<{ id: number }>(
    `UPDATE employers
        SET active = FALSE, last_status = $${values.length + 1}
      WHERE (${boardPredicate})
        AND (active IS DISTINCT FROM FALSE OR last_status IS DISTINCT FROM $${values.length + 1})
      RETURNING id`,
    [...values, status],
  );
  const jobs = await q<{ id: number }>(
    `UPDATE jobs
        SET bucket = 'archived', bucket_reason = $${values.length + 1}, updated_at = now()
      WHERE bucket IS DISTINCT FROM 'archived'
        AND employer_id IN (
          SELECT id FROM employers WHERE (${boardPredicate})
        )
      RETURNING id`,
    [...values, reason],
  );
  return { employers: employers.length, jobs: jobs.length };
}

/* ------------------------------------------------------------------ seeding */

export async function seedEmployers(): Promise<number> {
  let inserted = 0;
  const seededEmployers = employersForRoleFamily(ACTIVE_ROLE_FAMILY.id)
    .filter((seed) => !isNonEmployerBoard(seed.ats, seed.slug));
  const seedValues = [
    seededEmployers.map((seed) => seed.name),
    seededEmployers.map((seed) => seed.ats),
    seededEmployers.map((seed) => seed.slug),
    seededEmployers.map((seed) => seed.industry),
    seededEmployers.map((seed) => seed.size),
    seededEmployers.map((seed) => seed.hq),
    seededEmployers.map((seed) =>
      seed.careersUrl ?? (seed.ats === 'manual' ? null : careersUrlFor(seed.ats, seed.slug)),
    ),
  ];
  await q(
    `WITH ${seedRowsCte},
     eligible_seeds AS (
       SELECT DISTINCT ON (seed.ats, seed.slug)
              seed.*, ${normalizedEmployerNameSql('seed.name')} AS normalized_name
         FROM seed
        WHERE NOT EXISTS (
          SELECT 1 FROM employers AS board
           WHERE board.ats = seed.ats AND board.slug = seed.slug
        )
        ORDER BY seed.ats, seed.slug, seed.seed_order
     ),
     ranked_seeds AS (
       SELECT eligible_seeds.*,
              row_number() OVER (PARTITION BY normalized_name ORDER BY seed_order) AS seed_rank
         FROM eligible_seeds
     ),
     manual_candidates AS (
       SELECT manual.id, ${normalizedEmployerNameSql('manual.name')} AS normalized_name
         FROM employers AS manual
        WHERE manual.ats = 'manual'
     ),
     ranked_manual AS (
       SELECT manual_candidates.*,
              row_number() OVER (PARTITION BY normalized_name ORDER BY id) AS manual_rank
         FROM manual_candidates
     ),
     chosen AS (
       SELECT ranked_seeds.*, ranked_manual.id AS manual_id
         FROM ranked_seeds
         JOIN ranked_manual USING (normalized_name)
        WHERE ranked_manual.manual_rank = ranked_seeds.seed_rank
     )
     UPDATE employers AS existing
        SET name = chosen.name, ats = chosen.ats, slug = chosen.slug,
            industry = COALESCE(chosen.industry, existing.industry),
            company_size = COALESCE(chosen.company_size, existing.company_size),
            hq_state = COALESCE(chosen.hq_state, existing.hq_state), careers_url = chosen.careers_url,
            active = TRUE, last_status = NULL, last_error = NULL, fail_count = 0,
            discovered_via = 'Seed inventory'
       FROM chosen
      WHERE existing.id = chosen.manual_id`,
    seedValues,
  );
  // Only the employers whose industries this role family actually recruits from.
  for (const seed of seededEmployers) {
    const res = await q<{ id: number }>(
      `INSERT INTO employers (name, ats, slug, industry, company_size, hq_state, careers_url, discovered_via, active)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'Seed inventory',TRUE)
       ON CONFLICT (ats, slug) DO NOTHING
       RETURNING id`,
      [seed.name, seed.ats, seed.slug, seed.industry, seed.size, seed.hq, seed.careersUrl ?? careersUrlFor(seed.ats, seed.slug)],
    );
    inserted += res.length;
  }
  await q(
    `WITH ${seedRowsCte},
     manual_matches AS (
       SELECT manual.id AS manual_id, board.id AS board_id,
              row_number() OVER (PARTITION BY manual.id ORDER BY seed.seed_order) AS seed_claim_rank
         FROM seed
         JOIN employers AS manual
           ON manual.ats = 'manual'
          AND ${normalizedEmployerNameSql('manual.name')} = ${normalizedEmployerNameSql('seed.name')}
         JOIN employers AS board
           ON board.ats = seed.ats AND board.slug = seed.slug
          AND board.id <> manual.id
     )
     UPDATE jobs AS job
        SET employer_id = manual_matches.board_id
       FROM manual_matches
      WHERE manual_matches.seed_claim_rank = 1
        AND job.employer_id = manual_matches.manual_id`,
    seedValues,
  );
  await q(
    `WITH ${seedRowsCte},
     manual_matches AS (
       SELECT manual.id AS manual_id,
              row_number() OVER (PARTITION BY manual.id ORDER BY seed.seed_order) AS seed_claim_rank
         FROM seed
         JOIN employers AS manual
           ON manual.ats = 'manual'
          AND ${normalizedEmployerNameSql('manual.name')} = ${normalizedEmployerNameSql('seed.name')}
         JOIN employers AS board
           ON board.ats = seed.ats AND board.slug = seed.slug
          AND board.id <> manual.id
        WHERE manual.ats = 'manual'
     )
     DELETE FROM employers AS manual
      USING manual_matches
      WHERE manual.id = manual_matches.manual_id
        AND manual_matches.seed_claim_rank = 1`,
    seedValues,
  );
  for (const manual of MANUAL_EMPLOYERS) {
    const res = await q<{ id: number }>(
      `INSERT INTO employers (name, ats, slug, industry, company_size, hq_state, careers_url, discovered_via, active, last_status)
       SELECT $1,'manual',$2,$3,$4,$5,$6,'50-state careers sweep',FALSE,$7
        WHERE NOT EXISTS (
          SELECT 1 FROM employers
           WHERE ${normalizedEmployerNameSql('name')} = ${normalizedEmployerNameSql('$1')}
             AND ats <> 'manual'
        )
       ON CONFLICT (ats, slug) DO NOTHING
       RETURNING id`,
      [manual.name, slugify(manual.name), manual.industry, manual.size, manual.hq, manual.careersUrl,
       'Careers page tracked \u2014 postings sit behind Workday/iCIMS; open the link to search this employer'],
    );
    inserted += res.length;
  }
  // States where no public board could be resolved: tracked with their own careers link so
  // every state is represented. Skipped when the employer is already in the registry under
  // a different ATS, so nothing is listed twice.
  for (const tracked of TRACKED_STATE_EMPLOYERS) {
    const res = await q<{ id: number }>(
      `INSERT INTO employers (name, ats, slug, industry, company_size, hq_state, careers_url, discovered_via, active, last_status)
       SELECT $1,'manual',$2,$3,$4,$5,$6,'State coverage sweep',FALSE,$7
        WHERE NOT EXISTS (
          SELECT 1 FROM employers
           WHERE lower(regexp_replace(name, '[^a-zA-Z0-9]', '', 'g'))
               = lower(regexp_replace($1, '[^a-zA-Z0-9]', '', 'g'))
        )
       ON CONFLICT (ats, slug) DO NOTHING
       RETURNING id`,
      [tracked.name, slugify(tracked.name), tracked.industry, tracked.size, tracked.state, tracked.careersUrl,
       'Careers page tracked — no public job feed; open the link to search this employer'],
    );
    inserted += res.length;
  }
  for (const watch of WATCHLIST.filter((entry) => entry.roleFamilies.includes(ACTIVE_ROLE_FAMILY.id))) {
    const res = await q<{ id: number }>(
      `INSERT INTO employers (name, ats, slug, industry, company_size, hq_state, careers_url, discovered_via, active, last_status)
       SELECT $1,'manual',$2,$3,$4,$5,$6,'Ownership watchlist',FALSE,$7
        WHERE NOT EXISTS (
          SELECT 1 FROM employers
           WHERE ${normalizedEmployerNameSql('name')} = ${normalizedEmployerNameSql('$1')}
             AND ats <> 'manual'
        )
       ON CONFLICT (ats, slug) DO UPDATE SET careers_url = EXCLUDED.careers_url
       RETURNING (xmax = 0) AS inserted`,
      [watch.name, slugify(watch.name), watch.industry, watch.size, watch.hq, watch.careersUrl, watch.note],
    );
    inserted += (res as unknown as { inserted: boolean }[]).filter((r) => r.inserted).length;
  }
  // Black-owned businesses from citable directories enter discovery so their boards are probed;
  // ownership is applied once a board is found (see the discovery stage).
  for (const entry of BLACK_OWNED_DIRECTORY) {
    await q(
      `INSERT INTO discovery_queue (name, industry, hq_state) VALUES ($1,$2,$3) ON CONFLICT (name) DO NOTHING`,
      [entry.name, entry.industry, entry.hq],
    );
  }
  await applyOwnership();
  return inserted;
}

export function careersUrlFor(ats: string, slug: string): string {
  switch (ats) {
    case 'adp': {
      const coordinates = adpCoordinates(slug);
      return coordinates ? adpBoardUrl(coordinates) : '';
    }
    case 'adp-myjobs': return `https://myjobs.adp.com/${encodeURIComponent(slug)}/cx`;
    case 'bamboohr': return `https://${slug}.bamboohr.com/careers`;
    case 'paylocity': return `https://recruiting.paylocity.com/Recruiting/Jobs/All/${slug}`;
    case 'rippling': return slug.startsWith('ats.rippling.com/')
      ? `https://${slug}/jobs`
      : `https://${slug}.rippling-ats.com/jobs`;
    // Workday slugs carry their own tenant/site pair, e.g. "accenture/AccentureCareers".
    case 'workday': return slug.includes('/') ? `https://${slug.split('/')[0]}.wd1.myworkdayjobs.com/${slug.split('/')[1]}` : '';
    case 'greenhouse': return `https://boards.greenhouse.io/${slug}`;
    case 'lever': return `https://jobs.lever.co/${slug}`;
    case 'ashby': return `https://jobs.ashbyhq.com/${slug}`;
    case 'workable': return `https://apply.workable.com/${slug}/`;
    case 'recruitee': return `https://${slug}.recruitee.com/`;
    case 'smartrecruiters': return `https://jobs.smartrecruiters.com/${slug}`;
    case 'ukg': {
      const [host, tenant, boardGuid] = slug.split('/');
      return host && tenant && boardGuid ? `https://${host}/${tenant}/JobBoard/${boardGuid}` : '';
    }
    case 'taleo': {
      const [host, section] = slug.split('/');
      return host && section ? `https://${host}/careersection/${section}/jobsearch.ftl?lang=en` : '';
    }
    case 'successfactors': return `https://${slug}/`;
    case 'neogov': {
      const [host, folder] = slug.split('/');
      return host && folder ? `https://${host}/careers/${folder}` : '';
    }
    default: return '';
  }
}

async function applyOwnership(): Promise<void> {
  for (const record of OWNERSHIP_RECORDS) {
    await q(
      `UPDATE employers
          SET black_owned = $2,
              ownership_status = $3,
              ownership_source = $4
        WHERE lower(regexp_replace(name, '[^a-zA-Z0-9]', '', 'g')) = lower(regexp_replace($1, '[^a-zA-Z0-9]', '', 'g'))`,
      [record.name, record.blackOwned, record.status, record.source],
    );
  }
}

/* --------------------------------------------------------------- evaluation */

function ownershipLabel(employer: EmployerRow | null | undefined): { label: string; source: string | null } {
  if (!employer?.black_owned) return { label: 'Not verified', source: null };
  return {
    label: employer.ownership_status === 'Verified' ? 'Verified Black-owned' : standardiseOwnership(employer.ownership_status),
    source: employer.ownership_source,
  };
}

function standardiseOwnership(status: string): string {
  if (status === 'Verified') return 'Verified Black-owned';
  if (status === 'Self-reported') return 'Self-reported';
  if (status === 'Not verified') return 'Not verified';
  return 'Not researched';
}

/**
 * Applies every placement rule. Returns null when a job should not be stored at
 * all (not remote, non-US, state-restricted). Placement failures that a human
 * could still act on land in the verification queue instead of the tabs.
 */
/** A verb of ownership within a clause of the noun: "lead cross-functional projects", "manage the program budget". */
export const PROJECT_RESPONSIBILITY = /\b(?:manag\w*|lead(?!ership)\w*|oversee\w*|own\w*|driv\w*|deliver\w*|coordinat\w*|direct\w*|run\w*|execut\w*|plan\w*|schedul\w*)\b[^.;]{0,60}\b(?:projects?|programs?|programmes?|(?:project|program|programme)\s+management|initiatives?|pmo|portfolio|implementations?)\b/i;
const EXPLICIT_REMOTE_STATEMENT = /\b(?:fully|100%|completely|entirely|100 percent)\s+remote\b|\bremote[- ]first\b/gi;
const NEGATED_REMOTE_STATEMENT = /\b(?:not|isn't|is\s+not|non|never|no\s+longer)\b(?:\W+\w+){0,3}\W*$/i;
const LOCAL_ARRANGEMENT_WORDING = /\b(?:hybrid|on[- ]?site|onsite|in[- ]office|in[- ]person)\b/i;

function hasUnnegatedExplicitRemoteStatement(text: string): boolean {
  for (const match of text.matchAll(EXPLICIT_REMOTE_STATEMENT)) {
    const index = match.index ?? 0;
    const textBeforeMatch = text.slice(0, index);
    const clauseStart = Math.max(
      textBeforeMatch.lastIndexOf('.'),
      textBeforeMatch.lastIndexOf('!'),
      textBeforeMatch.lastIndexOf('?'),
      textBeforeMatch.lastIndexOf(';'),
      textBeforeMatch.lastIndexOf('\n'),
    );
    const precedingText = textBeforeMatch.slice(clauseStart + 1);
    if (!NEGATED_REMOTE_STATEMENT.test(precedingText)) return true;
  }
  return false;
}

function rawJobKey(raw: RawJob): string {
  return `${raw.source}:${raw.externalId}`.slice(0, 190);
}

function localWorkArrangement(raw: RawJob, inferred: 'remote' | 'hybrid' | 'onsite' | 'unknown'): 'hybrid' | 'onsite' | 'unknown' {
  const workplace = String(raw.workplaceType ?? '').replace(/_/g, ' ');
  const title = raw.title;
  const locations = raw.locations.join(' ');
  const description = raw.descriptionText ?? '';
  const text = `${workplace} ${title} ${locations} ${description}`;
  const hybrid = /\bhybrid\b/i.test(text);
  const onsite = /\b(?:on[- ]?site|onsite|in[- ]office|in[- ]person)\b/i.test(text);

  if (/\bhybrid\b/i.test(workplace)) return 'hybrid';
  if (/\b(?:on[- ]?site|onsite|in[- ]office|in[- ]person)\b/i.test(workplace)) return 'onsite';
  if (/\bhybrid\b/i.test(title)) return 'hybrid';
  if (/\b(?:on[- ]?site|onsite|in[- ]office|in[- ]person)\b/i.test(title)) return 'onsite';
  if (inferred === 'hybrid' && hybrid && !onsite) return 'hybrid';
  if (onsite) return 'onsite';
  return 'unknown';
}

export function evaluateRawDetailed(
  raw: RawJob,
  employer?: EmployerRow | null,
): { job: EvaluatedJob; reason: null } | { job: null; reason: string } {
  const description = (raw.descriptionText ?? '').replace(/\s+/g, ' ').trim();
  const postedAt = raw.postedAt ?? null;
  const age = daysBetween(postedAt);

  // A watched title at a Black-owned employer (master prompt §9) qualifies only when the posting
  // actually describes project or program responsibilities; the title alone is not evidence.
  if (!isRoleTitle(raw.title) && isOwnershipWatchTitle(raw.title, employer)) {
    if (!PROJECT_RESPONSIBILITY.test(description)) {
      return {
        job: null,
        reason: 'Black-owned watchlist title lacks project or program responsibilities in the description.',
      };
    }
  }

  if (needsProjectEvidence(raw.title) && !PROJECT_RESPONSIBILITY.test(description)) {
    return { job: null, reason: 'Title needs project or program responsibilities in the description.' };
  }

  const loc = evaluateLocation({
    locations: raw.locations,
    workplaceType: raw.workplaceType,
    isRemote: raw.isRemote,
    restrictions: raw.restrictions,
    description,
    title: raw.title,
  });

  // Nothing is discarded silently: a role that fails a location rule is still stored, in the
  // verification queue, with the exact reason. The salary tabs stay untouched, but Jeanine can
  // see every posting that was found and why it did not qualify.
  let forced: { bucket: 'queue'; reason: string } | null = null;
  // A posting outside the United States can never be applied to from California, so it is the one
  // case that is dropped rather than queued.
  if (loc.ca === 'not_us') {
    return { job: null, reason: loc.note || 'All listed locations are outside the United States.' };
  }
  const arrangementText = `${raw.workplaceType ?? ''} ${raw.title} ${raw.locations.join(' ')} ${description}`;
  const explicitRemote = hasUnnegatedExplicitRemoteStatement(description)
    && !LOCAL_ARRANGEMENT_WORDING.test(arrangementText);
  const localMatch = loc.remote !== 'remote' && !explicitRemote ? matchLocalArea(raw.locations) : null;
  if (!localMatch && age !== null && age > RULES.archiveDays) {
    return { job: null, reason: `Posting is older than the ${RULES.archiveDays}-day archive window.` };
  }
  // Jeanine, 7 Nov 2026: "there should be no hybrid / on-site at all" — those postings, and roles
  // that demand routine travel, are dropped at ingestion rather than queued (RULES.md §4.1).
  if (!localMatch && (loc.remote === 'hybrid' || loc.remote === 'onsite' || loc.travelHeavy)) {
    return { job: null, reason: 'Work arrangement is hybrid, on-site or travel-heavy.' };
  }
  // Jeanine's no-hybrid rule also applies when office or hybrid wording appears only in the title.
  if (!localMatch && /\b(hybrid|in[- ]office|in[- ]person)\b/i.test(raw.title)) {
    return { job: null, reason: 'Title says hybrid, in-office or in-person.' };
  }
  if (!localMatch && /\bon[- ]?site\b/i.test(raw.title) && loc.remote !== 'remote') {
    return { job: null, reason: 'Title says on-site but the work arrangement is not remote.' };
  }
  if (loc.remote !== 'remote') {
    if (!localMatch) {
      forced = { bucket: 'queue', reason: `Work arrangement not confirmed remote — ${loc.note || loc.remoteLabel}.` };
    }
  } else if (loc.ca === 'state_restricted') {
    forced = { bucket: 'queue', reason: `Residency restricted to ${(loc.states ?? []).join(', ') || 'another state'}; California applicants cannot be considered.` };
  }

  const category = classifyCategory(raw.title, description, ACTIVE_ROLE_FAMILY);
  const contacts = extractContacts({
    title: raw.title,
    company: raw.company,
    description: raw.descriptionText ?? '',
    descriptionHtml: raw.descriptionHtml,
    department: raw.department,
    category,
  });
  const match = scoreJob({
    title: raw.title,
    description,
    category,
    industry: raw.industry ?? employer?.industry ?? null,
    family: ACTIVE_ROLE_FAMILY,
  });
  const urgency = detectUrgency(`${raw.title}. ${description}`);
  const salary = raw.salary ?? null;
  const ownership = ownershipLabel(employer);

  let bucket: EvaluatedJob['bucket'] = 'queue';
  let reason = '';
  let remoteStatus = loc.remoteLabel || 'Remote';
  let caEligibility = loc.ca;
  let caNote = loc.note;

  if (localMatch) {
    const areaLabel = PROFILE.localArea?.label ?? 'the local area';
    const arrangementKind = localWorkArrangement(raw, loc.remote);
    const arrangement = arrangementKind === 'onsite'
      ? 'On-site'
      : arrangementKind === 'hybrid'
        ? 'Hybrid'
        : 'Work arrangement not stated';
    const locationDescription = `${localMatch.miles} mi of ${areaLabel} (${localMatch.place})`;
    remoteStatus = arrangementKind === 'onsite'
      ? `On-site · ${localMatch.place}, CA (${localMatch.miles} mi)`
      : arrangementKind === 'hybrid'
        ? `Hybrid · ${localMatch.place}, CA (${localMatch.miles} mi)`
        : `On-site or hybrid (not stated) · ${localMatch.place}, CA (${localMatch.miles} mi)`;
    caEligibility = 'confirmed';
    caNote = `Within ${locationDescription}.`;

    if (!postedAt) {
      reason = `Original posting date is not published \u2014 the ${RULES.windowDays}-day rule cannot be verified.`;
    } else if (age !== null && age > RULES.windowDays - 1) {
      bucket = 'archived';
      reason = `Posted ${age} days ago \u2014 outside the ${RULES.windowDays}-day window.`;
    } else if (raw.postedConfidence !== 'confirmed') {
      reason = 'Board publishes only a last-updated date, so the original posting date is unverified.';
    } else if (raw.linkType !== 'employer') {
      reason = 'Direct employer application link not located yet \u2014 only a job-board listing is available.';
    } else {
      bucket = 'local';
      reason = arrangementKind === 'unknown'
        ? `${arrangement}; listed within ${locationDescription}.`
        : `${arrangement} within ${locationDescription}.`;
    }
    reason = `Nearby on-site/hybrid — ${reason}`;
  } else if (forced) {
    bucket = forced.bucket;
    reason = forced.reason;
  } else if (!postedAt) {
    reason = `Original posting date is not published \u2014 the ${RULES.windowDays}-day rule cannot be verified.`;
  } else if (age !== null && age > RULES.windowDays - 1) {
    bucket = 'archived';
    reason = `Posted ${age} days ago \u2014 outside the ${RULES.windowDays}-day window.`;
  } else if (raw.postedConfidence !== 'confirmed') {
    reason = 'Board publishes only a last-updated date, so the original posting date is unverified.';
  } else if (!salary) {
    // Live, not rejected: the role passes every other rule but the employer publishes no pay.
    bucket = 'unsalaried';
    reason = 'No salary published on the employer posting \u2014 listed in the "Pay not published" tab.';
  } else if (salary.isOTE) {
    bucket = 'unsalaried';
    reason = 'Only OTE / total-compensation figures are published; base salary is not stated.';
  } else {
    const cls = classifySalary(salary.min, salary.max, salary.interval, salary.hourlyRate);
    if (cls.bucket === 'none') {
      reason = cls.reason;
    } else if (raw.linkType !== 'employer') {
      reason = 'Direct employer application link not located yet \u2014 only a job-board listing is available.';
    } else {
      bucket = cls.bucket;
      reason = cls.reason;
    }
  }

  const jobKey = rawJobKey(raw);

  return {
    job: {
      jobKey,
      employerId: employer?.id ?? null,
      company: raw.company,
      title: raw.title,
      category,
      industry: raw.industry ?? employer?.industry ?? null,
      companySize: raw.companySize ?? employer?.company_size ?? null,
      hqState: raw.hqState ?? employer?.hq_state ?? null,
      remoteStatus,
      caEligibility,
      caNote,
      employmentType: raw.employmentType ?? null,
      salaryMin: salary?.min ?? null,
      salaryMax: salary?.max ?? null,
      salaryInterval: salary?.interval ?? null,
      hourlyRate: salary?.hourlyRate ?? null,
      salarySource: raw.salarySource ?? (salary ? 'Employer posting' : null),
      salaryNote: salary?.evidence ?? null,
      matchScore: match.score,
      bestResume: match.bestResume,
      matchReasons: match.reasons,
      gaps: match.gaps,
      urgency: urgency.level,
      urgencyEvidence: urgency.evidence,
      blackOwnedVerification: ownership.label,
      ownershipSource: ownership.source,
      applyUrl: raw.applyUrl,
      linkType: raw.linkType,
      requisitionId: raw.requisitionId ?? null,
      postedAt,
      postedSource: raw.source,
      postedConfidence: raw.postedConfidence ?? 'unknown',
      bucket,
      bucketReason: reason,
      descriptionExcerpt: truncate(description, 900),
      ...contacts,
      contactRulesVersion: CONTACT_RULES_VERSION,
      source: raw.source,
      remoteLabel: remoteStatus,
    },
    reason: null,
  };
}

export function evaluateRaw(raw: RawJob, employer?: EmployerRow | null): EvaluatedJob | null {
  return evaluateRawDetailed(raw, employer).job;
}

/* -------------------------------------------------------------------- upsert */

interface UpsertOutcome {
  id: number;
  inserted: boolean;
  bucket: string;
  duplicate_of: number | null;
}

async function upsertJob(ev: EvaluatedJob): Promise<UpsertOutcome> {
  const rows = await q<{ id: number; inserted: boolean; bucket: string; duplicate_of: number | null }>(
    `INSERT INTO jobs (
        job_key, employer_id, company, title, category, industry, company_size, hq_state,
        remote_status, ca_eligibility, ca_eligibility_note, employment_type,
        salary_min, salary_max, salary_interval, hourly_rate, salary_source, salary_note,
        match_score, best_resume, match_reasons, gaps, urgency, urgency_evidence,
        black_owned_verification, ownership_source, apply_url, link_type, requisition_id,
        posted_at, posted_source, posted_confidence, last_verified_at,
        bucket, bucket_reason, description_excerpt, source, location_rules_version,
        apply_direct, apply_direct_evidence, contact_name, contact_title, contact_email,
        reports_to, department, likely_manager_title, likely_manager_basis, contact_rules_version
     ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,
        $21::jsonb,$22::jsonb,$23,$24,$25,$26,$27,$28,$29,$30::date,$31,$32,now(),$33,$34,$35,$36,$37,
        $38,$39,$40,$41,$42,$43,$44,$45,$46,$47
     )
     ON CONFLICT (job_key) DO UPDATE SET
        company = EXCLUDED.company,
        title = EXCLUDED.title,
        category = EXCLUDED.category,
        industry = COALESCE(EXCLUDED.industry, jobs.industry),
        company_size = COALESCE(EXCLUDED.company_size, jobs.company_size),
        hq_state = COALESCE(EXCLUDED.hq_state, jobs.hq_state),
        remote_status = EXCLUDED.remote_status,
        ca_eligibility = EXCLUDED.ca_eligibility,
        ca_eligibility_note = EXCLUDED.ca_eligibility_note,
        employment_type = COALESCE(EXCLUDED.employment_type, jobs.employment_type),
        salary_min = EXCLUDED.salary_min,
        salary_max = EXCLUDED.salary_max,
        salary_interval = EXCLUDED.salary_interval,
        hourly_rate = EXCLUDED.hourly_rate,
        salary_source = EXCLUDED.salary_source,
        salary_note = EXCLUDED.salary_note,
        match_score = EXCLUDED.match_score,
        best_resume = EXCLUDED.best_resume,
        match_reasons = EXCLUDED.match_reasons,
        gaps = EXCLUDED.gaps,
        urgency = CASE WHEN jobs.urgency = 'High' THEN jobs.urgency ELSE EXCLUDED.urgency END,
        urgency_evidence = CASE WHEN EXCLUDED.urgency = 'High' AND jobs.urgency IS DISTINCT FROM 'High'
                                THEN EXCLUDED.urgency_evidence
                                ELSE COALESCE(jobs.urgency_evidence, EXCLUDED.urgency_evidence) END,
        black_owned_verification = EXCLUDED.black_owned_verification,
        ownership_source = EXCLUDED.ownership_source,
        apply_url = EXCLUDED.apply_url,
        link_type = EXCLUDED.link_type,
        requisition_id = COALESCE(EXCLUDED.requisition_id, jobs.requisition_id),
        posted_at = COALESCE(EXCLUDED.posted_at, jobs.posted_at),
        posted_source = EXCLUDED.posted_source,
        posted_confidence = EXCLUDED.posted_confidence,
        last_seen_at = now(),
        last_verified_at = now(),
        bucket = EXCLUDED.bucket,
        bucket_reason = EXCLUDED.bucket_reason,
        location_rules_version = EXCLUDED.location_rules_version,
        description_excerpt = EXCLUDED.description_excerpt,
        apply_direct = EXCLUDED.apply_direct,
        apply_direct_evidence = EXCLUDED.apply_direct_evidence,
        contact_name = EXCLUDED.contact_name,
        contact_title = EXCLUDED.contact_title,
        contact_email = EXCLUDED.contact_email,
        reports_to = EXCLUDED.reports_to,
        department = EXCLUDED.department,
        likely_manager_title = EXCLUDED.likely_manager_title,
        likely_manager_basis = EXCLUDED.likely_manager_basis,
        contact_rules_version = EXCLUDED.contact_rules_version,
        employer_id = COALESCE(EXCLUDED.employer_id, jobs.employer_id),
        updated_at = now()
     RETURNING id, (xmax = 0) AS inserted, bucket, duplicate_of`,
    [
      ev.jobKey, ev.employerId, ev.company, ev.title, ev.category, ev.industry, ev.companySize, ev.hqState,
      ev.remoteStatus, ev.caEligibility, ev.caNote, ev.employmentType,
      ev.salaryMin, ev.salaryMax, ev.salaryInterval, ev.hourlyRate, ev.salarySource, ev.salaryNote,
      ev.matchScore, ev.bestResume, JSON.stringify(ev.matchReasons), JSON.stringify(ev.gaps), ev.urgency, ev.urgencyEvidence,
      ev.blackOwnedVerification, ev.ownershipSource, ev.applyUrl, ev.linkType, ev.requisitionId,
      ev.postedAt, ev.postedSource, ev.postedConfidence,
      ev.bucket, ev.bucketReason, ev.descriptionExcerpt, ev.source,
      LOCATION_RULES_VERSION, ev.applyDirect, ev.applyDirectEvidence, ev.contactName, ev.contactTitle,
      ev.contactEmail, ev.reportsTo, ev.department, ev.likelyManagerTitle, ev.likelyManagerBasis,
      ev.contactRulesVersion,
    ],
  );
  const inserted = rows[0];
  if (inserted.inserted && ['tab0', 'tab1', 'tab2', 'local', 'unsalaried', 'queue'].includes(inserted.bucket)) {
    const existingRows = await q<DedupeRow>(
      `SELECT id, company, title, job_key, requisition_id, posted_at::text, bucket, bucket_reason
         FROM jobs
        WHERE id <> $1
          AND duplicate_of IS NULL
          AND bucket IN ('tab0','tab1','tab2','local','unsalaried','queue')
          AND (lower(company) = lower($2) OR requisition_id = $3)`,
      [inserted.id, ev.company, ev.requisitionId],
    );
    const keys = new Set(dedupeKeys({
      id: inserted.id,
      job_key: ev.jobKey,
      company: ev.company,
      title: ev.title,
      requisition_id: ev.requisitionId,
      posted_at: ev.postedAt,
      bucket: ev.bucket,
      bucket_reason: ev.bucketReason,
    }));
    const match = existingRows.find((row) => dedupeKeys(row).some((key) => keys.has(key)));
    if (match) {
      await q(`UPDATE jobs SET duplicate_of = $2 WHERE id = $1`, [inserted.id, match.id]);
      inserted.duplicate_of = match.id;
    }
  }
  return inserted;
}

export interface BoardIngestCounts {
  inserted: number;
  unchanged: number;
  skipped: number;
  closed: number;
}

export function browserPullAllowsClosure(
  complete: boolean,
  timedOut: boolean,
  listedUrlCount: number,
): boolean {
  return complete && !timedOut && listedUrlCount > 0;
}

export function shouldCloseMissing(result: BoardFetchResult, closeMissing: boolean): boolean {
  return closeMissing && !result.truncated;
}

export async function ingestBoardResult(
  employer: EmployerRow,
  result: BoardFetchResult,
  counters: RunCounters,
  linkCandidates: number[],
  closeMissing = true,
): Promise<BoardIngestCounts> {
  if (!result.ok) throw new Error('Cannot ingest an unsuccessful board result');
  counters.employersSearched += 1;
  counters.jobsFetched += result.totalListed;

  const counts: BoardIngestCounts = {
    inserted: 0,
    unchanged: 0,
    skipped: Math.max(0, result.totalListed - result.jobs.length),
    closed: 0,
  };
  const seenKeys = new Set<string>();
  let matched = 0;

  const archiveUnchangedNonRoleRows = async (rows: { id: number; title: string; bucket: string }[]): Promise<void> => {
    for (const row of rows) {
      if (!['tab0', 'tab1', 'tab2', 'local', 'unsalaried', 'queue'].includes(row.bucket) || isRoleTitle(row.title, undefined, employer)) continue;
      const archived = await q<{ id: number }>(
        `UPDATE jobs
            SET bucket = 'archived',
                bucket_reason = 'No longer qualifies: title is outside the tracked roles.',
                updated_at = now()
          WHERE id = $1
          RETURNING id`,
        [row.id],
      );
      counts.closed += archived.length;
      counters.closed += archived.length;
    }
  };

  const markUnchanged = async (raw: RawJob): Promise<void> => {
    const key = rawJobKey(raw);
    if (raw.ats === 'phenom' && raw.requisitionId) {
      const rows = await q<{ id: number; title: string; bucket: string }>(
        `UPDATE jobs
            SET last_seen_at = now(), requisition_id = COALESCE(requisition_id, $2)
          WHERE job_key = $1
          RETURNING id, title, bucket`,
        [key, raw.requisitionId],
      );
      await archiveUnchangedNonRoleRows(rows);
    } else {
      const rows = await q<{ id: number; title: string; bucket: string }>(
        `UPDATE jobs SET last_seen_at = now() WHERE job_key = $1
         RETURNING id, title, bucket`,
        [key],
      );
      await archiveUnchangedNonRoleRows(rows);
    }
    seenKeys.add(key);
    matched += 1;
    counts.unchanged += 1;
  };

  for (const raw of result.jobs) {
    if (raw.unchanged) {
      await markUnchanged(raw);
      continue;
    }
    if (!(raw.descriptionText ?? '').trim()) {
      const stored = await one<{
        id: number;
        bucket: string;
        bucket_reason: string | null;
        location_rules_version: number | null;
      }>(
        `SELECT id, bucket, bucket_reason, location_rules_version FROM jobs WHERE job_key = $1 LIMIT 1`,
        [rawJobKey(raw)],
      );
      const localAreaRecheck = stored?.bucket === 'excluded'
        && (stored.location_rules_version ?? 0) < LOCATION_RULES_VERSION
        && (
          stored.bucket_reason?.startsWith('No longer qualifies: Work arrangement is hybrid, on-site')
          || stored.bucket_reason?.startsWith('No longer qualifies: Title says')
        );
      if (stored && !localAreaRecheck) {
        await markUnchanged(raw);
        continue;
      }
    }
    const evaluation = evaluateRawDetailed(raw, employer);
    if (evaluation.job === null) {
      await q(
        `UPDATE jobs
            SET bucket = 'excluded',
                bucket_reason = $2,
                location_rules_version = $3,
                updated_at = now(),
                last_seen_at = now()
          WHERE job_key = $1
            AND (
              bucket IN ('tab0','tab1','tab2','local','unsalaried','queue')
              OR (bucket = 'excluded' AND COALESCE(location_rules_version, 0) < $3)
            )`,
        [rawJobKey(raw), `No longer qualifies: ${evaluation.reason}`, LOCATION_RULES_VERSION],
      );
      counts.skipped += 1;
      continue;
    }
    const ev = evaluation.job;
    matched += 1;
    seenKeys.add(ev.jobKey);
    const outcome = await upsertJob(ev);
    if (outcome.inserted) {
      counts.inserted += 1;
      counters.newJobs += 1;
      if (outcome.bucket === 'tab0' || outcome.bucket === 'tab1') counters.addedTab1 += 1;
      if (outcome.bucket === 'tab2') counters.addedTab2 += 1;
      if (outcome.bucket === 'unsalaried') counters.queued += 0;
      if (outcome.bucket === 'queue') counters.queued += 1;
      // Every new live-tab posting gets its application link verified — no count cap; the
      // verification stage is bounded by time only.
      if (
        outcome.duplicate_of === null
        && (outcome.bucket === 'tab0' || outcome.bucket === 'tab1' || outcome.bucket === 'tab2' || outcome.bucket === 'local' || outcome.bucket === 'unsalaried')
      ) {
        linkCandidates.push(outcome.id);
      }
    } else {
      counts.unchanged += 1;
    }
  }
  counters.jobsMatched += matched;

  if (shouldCloseMissing(result, closeMissing) && (seenKeys.size || matched === 0)) {
    const missingBucketList = employer.ats === 'browser'
      ? "'tab0','tab1','tab2','local'"
      : "'tab0','tab1','tab2','local','unsalaried','queue'";
    const closed = await q<{ id: number }>(
      `UPDATE jobs
          SET bucket='archived',
              bucket_reason=(CASE WHEN bucket='local' THEN 'Nearby on-site/hybrid — ' ELSE '' END) ||
                'No longer listed on the employer''s job board (closed or filled).',
              updated_at=now()
        WHERE employer_id = $1
          AND bucket IN (${missingBucketList})
          AND last_seen_at < now() - INTERVAL '10 minutes'
        RETURNING id`,
      [employer.id],
    );
    counts.closed = closed.length;
    counters.closed += closed.length;
  }

  if (result.closedKeys?.length) {
    const closed = await q<{ id: number }>(
      `UPDATE jobs
          SET bucket='archived',
              bucket_reason=(CASE WHEN bucket='local' THEN 'Nearby on-site/hybrid — ' ELSE '' END) ||
                'No longer listed on the employer''s job board (closed or filled).',
              updated_at=now()
        WHERE employer_id = $1
          AND job_key = ANY($2)
          AND bucket IN ('tab0','tab1','tab2','local','unsalaried','queue')
        RETURNING id`,
      [employer.id, result.closedKeys],
    );
    counts.closed += closed.length;
    counters.closed += closed.length;
  }

  await q(
    `UPDATE employers
        SET last_searched_at = now(), last_status = $2, last_error = NULL,
            jobs_seen = $3, fail_count = 0
      WHERE id = $1`,
    [employer.id, `${result.totalListed} postings, ${matched} ${ACTIVE_ROLE_FAMILY.jobNoun}`, result.totalListed],
  );
  await recordSource(`${employer.ats}:${employer.slug}`, employer.name, true, result.totalListed);
  return counts;
}

/* ---------------------------------------------------------------- discovery */

async function probeAts(name: string, deadline = Infinity): Promise<{ ats: Ats; slug: string } | null> {
  const base = slugify(name);
  if (!base || base.length < 3) return null;
  // Only the full name, hyphenated or not. A first-word slug ("rush" for Rush University
  // Medical Center) matches whoever owns that board name, which is almost never the company.
  const variants = [...new Set([base, base.replace(/-/g, '')])].filter((v) => v.length >= 3);
  for (const slug of variants) {
    if (Date.now() > deadline) return null;
    try {
      const gh = await fetchJson<{ jobs?: unknown[] }>(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=false`, 12_000);
      if (Array.isArray(gh.jobs)) {
        const meta = await fetchJson<{ name?: string }>(`https://boards-api.greenhouse.io/v1/boards/${slug}`, 12_000).catch(() => ({ name: undefined }));
        if (namesAgree(name, meta.name)) return { ats: 'greenhouse', slug };
      }
    } catch { /* not this one */ }
    if (Date.now() > deadline) return null;
    try {
      const ab = await fetchJson<{ jobs?: unknown[] }>(`https://api.ashbyhq.com/posting-api/job-board/${slug}`, 12_000);
      if (Array.isArray(ab.jobs) && ab.jobs.length) return { ats: 'ashby', slug };
    } catch { /* not this one */ }
    if (Date.now() > deadline) return null;
    try {
      if (isNonEmployerBoard('lever', slug)) continue;
      const lv = await fetchJson<unknown[]>(`https://api.lever.co/v0/postings/${slug}?mode=json`, 12_000);
      if (Array.isArray(lv) && lv.length) return { ats: 'lever', slug };
    } catch { /* not this one */ }
    if (Date.now() > deadline) return null;
    try {
      const sr = await fetchJson<{ content?: unknown[] }>(`https://api.smartrecruiters.com/v1/companies/${slug}/postings?limit=1`, 12_000);
      if (Array.isArray(sr.content) && sr.content.length) {
        const meta = await fetchJson<{ name?: string }>(`https://api.smartrecruiters.com/v1/companies/${slug}`, 12_000).catch(() => ({ name: undefined }));
        if (namesAgree(name, meta.name)) return { ats: 'smartrecruiters', slug };
      }
    } catch { /* not this one */ }
    if (Date.now() > deadline) return null;
    try {
      const wk = await fetchJson<{ name?: string; jobs?: unknown[] }>(`https://apply.workable.com/api/v1/widget/accounts/${slug}`, 12_000);
      if (Array.isArray(wk.jobs) && wk.jobs.length && namesAgree(name, wk.name)) return { ats: 'workable', slug };
    } catch { /* not this one */ }
  }
  return null;
}

/**
 * Probes the discovery queue until the deadline: least-tried first, largest first, then
 * least-recently touched, a page at a time (the queue holds hundreds of thousands of names).
 * Every board found becomes an active employer for the next sweep. No count cap unless given.
 */
export async function discoverEmployers(
  deadline: number,
  progress?: (message: string) => Promise<void>,
  maxProbes = 0,
): Promise<{ probed: number; found: number }> {
  const pageSize = 100;
  let probed = 0;
  let queueProbed = 0;
  let found = 0;
  const seenIds = new Set<number>();
  const existingEmployerNames = (await q<{ name: string }>(`SELECT name FROM employers`))
    .map((row) => row.name);
  let boardInsertQueue: Promise<void> = Promise.resolve();

  const insertBoardEmployer = async (
    ats: string,
    slug: string,
    name: string,
    careersUrl: string,
  ): Promise<boolean> => {
    let release!: () => void;
    const previous = boardInsertQueue;
    boardInsertQueue = new Promise((resolve) => { release = resolve; });
    await previous;
    try {
      if (isNonEmployerBoard(ats, slug)) return false;
      if (existingEmployerNames.some((existingName) => namesAgree(existingName, name))) return false;
      const inserted = await q<{ id: number }>(
        `INSERT INTO employers (name, ats, slug, industry, company_size, hq_state, careers_url, discovered_via, active)
         VALUES ($1,$2,$3,NULL,'Unknown',NULL,$4,'Board directory',TRUE)
         ON CONFLICT (ats, slug) DO NOTHING
         RETURNING id`,
        [name, ats, slug, careersUrl],
      );
      if (!inserted.length) return false;
      existingEmployerNames.push(name);
      return true;
    } finally {
      release();
    }
  };

  const passStartedAt = await one<{ started_at: string }>(`SELECT now()::text AS started_at`);
  while (Date.now() < passDeadline(deadline)) {
    const candidates = await q<{ id: number; ats: string; slug: string }>(
      `SELECT id, ats, slug
         FROM board_candidates
        WHERE status = 'pending'
          AND tries < 3
          AND (checked_at IS NULL OR checked_at < $1)
        ORDER BY tries ASC, id ASC
        LIMIT $2`,
      [passStartedAt?.started_at ?? new Date().toISOString(), pageSize],
    );
    if (!candidates.length) break;
    await mapLimit(candidates, 6, async (candidate) => {
      if (Date.now() >= passDeadline(deadline)) return;
      probed += 1;
      try {
        if (isNonEmployerBoard(candidate.ats, candidate.slug)) {
          await q(
            `UPDATE board_candidates
                SET status = 'aggregator', note = 'Job aggregator — not an employer board.', checked_at = now()
              WHERE id = $1`,
            [candidate.id],
          );
          return;
        }
        const alreadyRegistered = await one<{ id: number }>(
          `SELECT id FROM employers WHERE ats = $1 AND slug = $2 LIMIT 1`,
          [candidate.ats, candidate.slug],
        );
        if (alreadyRegistered) {
          await q(
            `UPDATE board_candidates
                SET status = 'duplicate', note = 'ATS board is already registered.', checked_at = now()
              WHERE id = $1`,
            [candidate.id],
          );
          return;
        }

        const validation = await validateBoardCandidate(
          candidate.ats,
          candidate.slug,
          passDeadline(deadline),
          (name) => existingEmployerNames.some((existingName) => namesAgree(existingName, name)),
        );
        if (validation.status !== 'added') {
          const note = {
            empty: 'The public board has no postings.',
            no_name: 'The public board did not provide a company name.',
            foreign: 'Every posting is located outside the United States.',
            duplicate: 'An existing employer name matches the board company name.',
            added: null,
            aggregator: 'Job aggregator — not an employer board.',
          }[validation.status];
          await q(
            `UPDATE board_candidates SET status = $2, note = $3, checked_at = now() WHERE id = $1`,
            [candidate.id, validation.status, note],
          );
          return;
        }

        if (Date.now() >= passDeadline(deadline)) return;
        const inserted = await insertBoardEmployer(
          candidate.ats,
          candidate.slug,
          validation.name!,
          validation.careersUrl!,
        );
        await q(
          `UPDATE board_candidates
              SET status = $2, note = $3, checked_at = now()
            WHERE id = $1`,
          [
            candidate.id,
            inserted ? 'added' : 'duplicate',
            inserted ? null : 'An employer with this name or ATS board was added during validation.',
          ],
        );
        if (inserted) found += 1;
      } catch (err) {
        await q(
          `UPDATE board_candidates
              SET tries = tries + 1, note = $2, checked_at = now()
            WHERE id = $1`,
          [candidate.id, truncate((err as Error).message, 300)],
        );
      }
    });
    if (progress) await progress(`Validated ${probed} employer candidates, ${found} new boards`);
  }

  while (Date.now() < passDeadline(deadline) && (maxProbes <= 0 || queueProbed < maxProbes)) {
    const limit = maxProbes > 0 ? Math.min(pageSize, maxProbes - queueProbed) : pageSize;
    const pending = await q<{ id: number; name: string; industry: string | null; hq_state: string | null; company_size: string | null }>(
      `SELECT id, name, industry, hq_state, company_size FROM discovery_queue
        WHERE status='pending' AND tries < 3
        -- Ordered by measured hit rate (7 Nov 2026: Small 46%, Midsize 36%, Startup 26%, Enterprise
        -- 2.6%, Large 3%): most large institutions run Workday/iCIMS, which name probing cannot find.
        ORDER BY tries ASC,
                 CASE company_size WHEN 'Small' THEN 0 WHEN 'Midsize' THEN 1 WHEN 'Startup' THEN 2 WHEN 'Large' THEN 3 WHEN 'Enterprise' THEN 4 ELSE 5 END,
                 checked_at ASC NULLS FIRST, id ASC
        LIMIT $1`,
      [limit],
    );
    const fresh = pending.filter((row) => !seenIds.has(row.id));
    if (!fresh.length) break;
    for (const row of fresh) seenIds.add(row.id);
    await mapLimit(fresh, 6, async (row) => {
      if (Date.now() > passDeadline(deadline)) return;
      probed += 1;
      queueProbed += 1;
      const detected = await probeAts(row.name, passDeadline(deadline));
      const hit = detected && !isNonEmployerBoard(detected.ats, detected.slug) ? detected : null;
      if (hit) {
        const inserted = await q<{ id: number }>(
          `INSERT INTO employers (name, ats, slug, industry, company_size, hq_state, careers_url, discovered_via, active)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'Portfolio discovery',TRUE)
           ON CONFLICT (ats, slug) DO NOTHING
           RETURNING id`,
          [row.name, hit.ats, hit.slug, row.industry, row.company_size ?? 'Midsize', row.hq_state, careersUrlFor(hit.ats, hit.slug)],
        );
        if (inserted.length) found += 1;
        await q(
          `UPDATE discovery_queue SET status='found', tries=tries+1, found_ats=$2, found_slug=$3, checked_at=now() WHERE id=$1`,
          [row.id, hit.ats, hit.slug],
        );
      } else if (Date.now() <= passDeadline(deadline)) {
        await q(`UPDATE discovery_queue SET tries=tries+1, checked_at=now() WHERE id=$1`, [row.id]);
      } else {
        await q(`UPDATE discovery_queue SET checked_at=now() WHERE id=$1`, [row.id]);
      }
    });
    if (progress && probed % 500 < pageSize) await progress(`Probed ${probed} companies, ${found} new boards`);
  }
  if (progress && probed) await progress(`Probed ${probed} new employers`);
  await applyOwnership();
  return { probed, found };
}

let discoveryPass: { startedAt: string; probed: number; found: number; cutoff: number } | null = null;

/** Deadline for the running pass, pulled forward when a sweep needs the lock. */
function passDeadline(deadline: number): number {
  return discoveryPass ? Math.min(deadline, discoveryPass.cutoff) : deadline;
}

/**
 * A sweep always wins over discovery: if a pass holds the lock when a sweep is due, the pass is
 * told to stop and the sweep waits (up to a minute) for it to release the lock.
 */
async function yieldDiscoveryTo(acquire: () => Promise<RefreshLock | null>): Promise<RefreshLock | null> {
  if (!discoveryPass) return null;
  discoveryPass.cutoff = Date.now();
  const until = Date.now() + 60_000;
  while (discoveryPass && Date.now() < until) await new Promise((r) => setTimeout(r, 500));
  return acquire();
}

/** Current standalone discovery pass, if one is running. */
export function discoveryStatus(): { running: boolean; startedAt?: string } {
  return discoveryPass ? { running: true, startedAt: discoveryPass.startedAt } : { running: false };
}

/**
 * A discovery pass between sweeps. It holds the same database lock as a refresh, so it never
 * overlaps one; a sweep that arrives while the pass runs is reported as "already running" by the
 * lock and the pass budget is sized to end before the next slot.
 */
export async function startDiscovery(budgetMs: number): Promise<{ started: boolean; reason?: string }> {
  if (discoveryPass) return { started: false, reason: 'A discovery pass is already running.' };
  const now = Date.now();
  const budget = discoveryBudget(now, budgetMs);
  if (budget === null) return { started: false, reason: 'Too close to the next sweep slot.' };
  const lock = await acquireRefreshLock();
  if (!lock) return { started: false, reason: 'A refresh is running; discovery waits for the next gap.' };
  const deadline = now + budget;
  if (Date.now() >= deadline) {
    await lock.release().catch(() => undefined);
    return { started: false, reason: 'Too close to the next sweep slot.' };
  }
  const pass = { startedAt: new Date().toISOString(), probed: 0, found: 0, cutoff: Infinity };
  discoveryPass = pass;
  void (async () => {
    try {
      const result = await discoverEmployers(deadline);
      pass.probed = result.probed;
      pass.found = result.found;
      console.log(`[discovery] pass finished: ${result.probed} probed, ${result.found} new employers`);
    } catch (err) {
      console.error('[discovery] pass failed', err);
    } finally {
      discoveryPass = null;
      await lock.release().catch(() => undefined);
    }
  })();
  return { started: true };
}

/* -------------------------------------------------------------- run summary */

export interface RunCounters {
  employersSearched: number;
  sourcesChecked: number;
  sourcesFailed: number;
  jobsFetched: number;
  jobsMatched: number;
  newJobs: number;
  addedTab1: number;
  addedTab2: number;
  queued: number;
  duplicates: number;
  archived: number;
  closed: number;
  newEmployers: number;
  linksChecked: number;
  linksValid: number;
  errors: { source: string; message: string }[];
}

export function emptyCounters(): RunCounters {
  return {
    employersSearched: 0, sourcesChecked: 0, sourcesFailed: 0, jobsFetched: 0, jobsMatched: 0,
    newJobs: 0, addedTab1: 0, addedTab2: 0, queued: 0, duplicates: 0, archived: 0, closed: 0,
    newEmployers: 0, linksChecked: 0, linksValid: 0, errors: [],
  };
}

async function recordSource(source: string, label: string, ok: boolean, jobs: number, error?: string): Promise<void> {
  await q(
    `INSERT INTO source_health (source, label, last_attempt, last_ok, last_jobs, ok, error, attempts, failures)
     VALUES ($1,$2,now(),CASE WHEN $3 THEN now() ELSE NULL END,$4,$3,$5,1,CASE WHEN $3 THEN 0 ELSE 1 END)
     ON CONFLICT (source) DO UPDATE SET
        label = EXCLUDED.label,
        last_attempt = now(),
        last_ok = CASE WHEN $3 THEN now() ELSE source_health.last_ok END,
        last_jobs = $4,
        ok = $3,
        error = $5,
        attempts = source_health.attempts + 1,
        failures = source_health.failures + CASE WHEN $3 THEN 0 ELSE 1 END`,
    [source, label, ok, jobs, error ?? null],
  );
}

/* ---------------------------------------------------------------- main cycle */

async function createRunRow(trigger: string): Promise<number> {
  const run = await one<{ id: number }>(
    `INSERT INTO refresh_runs (trigger, status, progress) VALUES ($1,'running','Starting') RETURNING id`,
    [trigger],
  );
  return run!.id;
}

async function currentRunningRun(): Promise<number | null> {
  const existing = await one<{ id: number }>(
    `SELECT id FROM refresh_runs WHERE status='running' ORDER BY id DESC LIMIT 1`,
  );
  return existing?.id ?? null;
}

/**
 * Blocking refresh used by the CLI and the schedule. Only one sweep may run per database,
 * whichever process asks: a second caller gets the id of the run already in flight.
 */
export async function runRefresh(
  trigger: string,
  { discoverAfter = true }: { discoverAfter?: boolean } = {},
): Promise<number> {
  await migrate();
  const lock = await acquireRefreshLock();
  if (!lock) {
    const existing = await currentRunningRun();
    if (existing) return existing;
    throw new Error('A refresh is already running in another process');
  }
  return executeRun(await claimRun(trigger, lock), lock, discoverAfter);
}

/** Creates the run row; if that fails the lock is given back rather than held until exit. */
async function claimRun(trigger: string, lock: RefreshLock): Promise<number> {
  try {
    return await createRunRow(trigger);
  } catch (err) {
    await lock.release();
    throw err;
  }
}

/**
 * Fire-and-forget refresh used by the REFRESH JOBS NOW button: the run id comes
 * back immediately so the dashboard can poll live progress.
 */
export async function startRefresh(trigger: string): Promise<{ runId: number; alreadyRunning: boolean }> {
  await migrate();
  const lock = (await acquireRefreshLock()) ?? (await yieldDiscoveryTo(acquireRefreshLock));
  if (!lock) {
    const existing = await currentRunningRun();
    return { runId: existing ?? 0, alreadyRunning: true };
  }
  const runId = await claimRun(trigger, lock);
  void executeRun(runId, lock).catch((err) => console.error('[refresh] run failed', err));
  return { runId, alreadyRunning: false };
}

/** Counter columns written on every progress update, on completion and on failure. */
const COUNTER_COLUMNS = `
  employers_searched=$3, sources_checked=$4, sources_failed=$5,
  jobs_fetched=$6, jobs_matched=$7, new_jobs=$8, added_tab1=$9, added_tab2=$10,
  queued=$11, duplicates=$12, archived=$13, closed=$14, new_employers=$15,
  links_checked=$16, links_valid=$17, errors=$18::jsonb`;

function counterValues(c: RunCounters): unknown[] {
  return [
    c.employersSearched, c.sourcesChecked, c.sourcesFailed, c.jobsFetched, c.jobsMatched, c.newJobs,
    c.addedTab1, c.addedTab2, c.queued, c.duplicates, c.archived, c.closed, c.newEmployers,
    c.linksChecked, c.linksValid, JSON.stringify(c.errors.slice(0, 25)),
  ];
}

async function executeRun(
  runId: number,
  lock: RefreshLock,
  discoverAfter = true,
): Promise<number> {
  running = true;
  const counters = emptyCounters();
  let completedSuccessfully = false;
  let lockLost = false;

  // Progress writes carry the live counters too, so a run that dies mid-sweep still shows
  // how many employers it searched and how many postings it read, instead of zeros.
  const progress = async (message: string) => {
    // The lock lives on its own connection. If Neon dropped that connection the lock went
    // with it and another process may already be sweeping; stop rather than run two at once.
    if (!lock.held) throw new RefreshLockLostError();
    await q(
      `UPDATE refresh_runs SET progress=$2, ${COUNTER_COLUMNS} WHERE id=$1`,
      [runId, message.slice(0, 300), ...counterValues(counters)],
    );
  };

  try {
    await dedupeJobs();
    const retiredBoardRows = await q<{ id: number }>(
      `UPDATE jobs
          SET bucket = 'archived',
              bucket_reason = (CASE WHEN jobs.bucket='local' THEN 'Nearby on-site/hybrid — ' ELSE '' END) ||
                'Employer''s job board no longer exists.',
              updated_at = now()
         FROM employers
        WHERE jobs.employer_id = employers.id
          AND employers.active = FALSE
          AND employers.last_error ILIKE '%404%'
          AND jobs.bucket IN ('tab0','tab1','tab2','local','unsalaried','queue')
        RETURNING jobs.id`,
    );
    counters.archived += retiredBoardRows.length;
    const employerCount = await one<{ count: string }>(`SELECT count(*)::text AS count FROM employers`);
    if (!employerCount || employerCount.count === '0') {
      await progress('Seeding employer inventory');
      await seedEmployers();
    } else {
      await applyOwnership();
    }

    const employers = await q<EmployerRow>(
      `SELECT id, slug, ats, name, industry, company_size, hq_state, careers_url,
              black_owned, ownership_status, ownership_source, last_searched_at::text,
              last_resolve_at::text, active
        FROM employers
        WHERE ${SWEEP_EMPLOYER_WHERE}
        ORDER BY last_searched_at ASC NULLS FIRST
        ${REFRESH.employersPerRun > 0 ? 'LIMIT $1' : ''}`,
      REFRESH.employersPerRun > 0 ? [REFRESH.employersPerRun] : [],
    );

    const byCompany = new Map<string, EmployerRow>();
    for (const employer of employers) byCompany.set(companyKey(employer.name), employer);

    const linkCandidates: number[] = [];
    let processed = 0;

    // Ordinary employer failures are recorded against that employer and the sweep moves on.
    // The lock-aware guard below stops the run if the refresh lock itself is lost.
    const { stoppedEarly } = await forEachWhileLocked(employers, REFRESH.concurrency, lock, async (employer) => {
      processed += 1;
      const key = `${employer.ats}:${employer.slug}`;
      inFlight.set(key, Date.now());
      try {
        try {
          if (processed % 12 === 0) await progress(`Searching employer boards (${processed}/${employers.length})`);
          await sweepEmployer(employer);
        } catch (err) {
          counters.sourcesFailed += 1;
          counters.errors.push({ source: `${employer.ats}:${employer.slug}`, message: (err as Error).message.slice(0, 160) });
          console.error(`[refresh] ${employer.ats}:${employer.slug} failed`, (err as Error).message);
        }
      } finally {
        inFlight.delete(key);
      }
    });
    if (stoppedEarly) throw new RefreshLockLostError();

    async function sweepEmployer(employer: EmployerRow): Promise<void> {
      // Postings already stored for this employer are recognised by key and not re-read in
      // detail; they are marked seen below. Only new postings cost a detail request.
      const knownRows = await q<{ job_key: string }>(
        `SELECT job_key
           FROM jobs
          WHERE employer_id = $1
            AND NOT (
              bucket IN ('tab0','tab1','tab2','local','unsalaried','queue')
              AND ca_eligibility = 'unknown'
              AND COALESCE(location_rules_version, 0) < $2
            )
            AND NOT (
              bucket IN ('tab0','tab1','tab2','local','unsalaried','queue')
              AND COALESCE(contact_rules_version, 0) < $3
            )
            AND NOT (
              bucket = 'queue' AND posted_confidence = 'inferred' AND source LIKE 'adp-myjobs:%'
            )
            AND NOT (
              bucket = 'queue' AND COALESCE(bucket_reason, '') LIKE '%$130,001%'
            )
            AND NOT (
              bucket = 'excluded'
              AND COALESCE(location_rules_version, 0) < $2
              AND (
                COALESCE(bucket_reason, '') LIKE 'No longer qualifies: Work arrangement is hybrid, on-site%'
                OR COALESCE(bucket_reason, '') LIKE 'No longer qualifies: Title says%'
              )
            )`,
        [employer.id, LOCATION_RULES_VERSION, CONTACT_RULES_VERSION],
      );
      const known = new Set(knownRows.map((row) => row.job_key));
      const storedRows = parseWorkdayUrl(employer.careers_url)
        ? await q<{ job_key: string }>(
          `SELECT job_key
             FROM jobs
            WHERE employer_id = $1
              AND bucket IN ('tab0','tab1','tab2','local','unsalaried','queue')`,
          [employer.id],
        )
        : [];
      const stored = parseWorkdayUrl(employer.careers_url)
        ? new Set(storedRows.map((row) => row.job_key))
        : undefined;
      const result = await fetchBoard(employer, known, stored);
      counters.sourcesChecked += 1;

      if (!result.ok) {
        counters.sourcesFailed += 1;
        counters.errors.push({ source: `${employer.ats}:${employer.slug}`, message: result.error ?? 'Unknown error' });
        if (employer.ats === 'manual') {
          const lastResolved = employer.last_resolve_at ? Date.parse(employer.last_resolve_at) : Number.NaN;
          const shouldResolve = !Number.isFinite(lastResolved) || Date.now() - lastResolved >= 24 * 60 * 60 * 1000;
          if (!shouldResolve) {
            await q(
              `UPDATE employers SET last_searched_at = now(), last_error = $2 WHERE id = $1`,
              [employer.id, (result.error ?? '').slice(0, 200)],
            );
          } else {
            const resolution = await resolveBoard(employer.name, employer.careers_url ?? '', Date.now() + 20_000);
            const error = (result.error ?? '').slice(0, 200);
            if (resolution.kind === 'board' && isNonEmployerBoard(resolution.ats, resolution.slug)) {
              const status = 'Resolved board is a job aggregator — not an employer board';
              await q(
                `UPDATE employers
                    SET last_searched_at = now(), last_resolve_at = now(), last_error = $2, last_status = $3
                  WHERE id = $1`,
                [employer.id, error, status],
              );
              counters.errors.push({ source: `resolve:${employer.slug}`, message: status });
            } else if (resolution.kind === 'board') {
              const existing = await one<{ id: number }>(
                `SELECT id FROM employers WHERE ats = $1 AND slug = $2 AND id <> $3 LIMIT 1`,
                [resolution.ats, resolution.slug, employer.id],
              );
              if (existing) {
                const status = `Covered by existing ${resolution.ats} board ${resolution.slug}`;
                await q(
                  `UPDATE employers
                      SET active = FALSE, last_searched_at = now(), last_resolve_at = now(), last_error = $2, last_status = $3
                    WHERE id = $1`,
                  [employer.id, error, status],
                );
                counters.errors.push({ source: `resolve:${resolution.slug}`, message: status });
              } else {
                const status = `Board moved — now read from ${resolution.ats} (${resolution.total} postings)`;
                await q(
                  `UPDATE employers
                      SET ats = $2, slug = $3, careers_url = $4, active = TRUE,
                          fail_count = 0, last_error = NULL, last_status = $5,
                          last_searched_at = now(), last_resolve_at = now()
                    WHERE id = $1`,
                  [employer.id, resolution.ats, resolution.slug, resolution.careersUrl, status],
                );
                counters.errors.push({ source: `resolve:${resolution.slug}`, message: status });
              }
            } else if (resolution.kind === 'unreadable') {
              const status = `Not readable — ${resolution.platform} portal has no public feed`;
              await q(
                `UPDATE employers
                    SET active = TRUE, last_searched_at = now(), last_resolve_at = now(), last_error = $2, last_status = $3
                  WHERE id = $1`,
                [employer.id, error, status],
              );
              counters.errors.push({ source: `resolve:${employer.slug}`, message: status });
            } else {
              const status = `Board temporarily unavailable — will retry next run (no board found: ${resolution.reason})`;
              await q(
                `UPDATE employers
                    SET last_searched_at = now(), last_resolve_at = now(), last_error = $2, last_status = $3
                  WHERE id = $1`,
                [employer.id, error, status],
              );
              counters.errors.push({ source: `resolve:${employer.slug}`, message: status });
            }
          }
          await recordSource(`${employer.ats}:${employer.slug}`, employer.name, false, 0, result.error);
          return;
        }
        // A board is retired after three failures that say the board is gone (404, wrong
        // slug, unsupported ATS). Timeouts, 5xx and Workday's maintenance window are the
        // moment's fault, not the board's: they are recorded but never move fail_count, so a
        // maintenance window cannot retire every Workday employer in one sweep.
        await q(
          result.retryable
            ? `UPDATE employers
                  SET last_searched_at = now(),
                      last_status = 'Board temporarily unavailable — will retry next run',
                      last_error = $2
                WHERE id = $1`
            : `UPDATE employers
                  SET last_searched_at = now(),
                      last_status = CASE WHEN fail_count + 1 >= 3
                                         THEN 'No public feed (retired after 3 failed checks)'
                                         ELSE 'Unreachable board' END,
                      last_error = $2,
                      fail_count = fail_count + 1,
                      active = CASE WHEN fail_count + 1 >= 3 THEN FALSE ELSE active END
                WHERE id = $1`,
          [employer.id, (result.error ?? '').slice(0, 200)],
        );
        await recordSource(`${employer.ats}:${employer.slug}`, employer.name, false, 0, result.error);
        return;
      }

      await ingestBoardResult(employer, result, counters, linkCandidates);
    }

    // Employer job boards only. Aggregator feeds are deliberately not ingested:
    // every role must come from the employer's own career site so the link and
    // the posting date are first-party.

    // --- Employer discovery -------------------------------------------------
    // Master prompt s.14: a refresh must discover additional employers, not only re-check known
    // ones. The bulk of discovery runs as its own pass between sweeps (startDiscovery); a sweep
    // still spends its small budget here so every run adds employers.
    await progress('Discovering new employers');
    try {
      const result = await discoverEmployers(Date.now() + REFRESH.discoverBudgetMs, progress, REFRESH.discoverPerRun);
      counters.newEmployers += result.found;
    } catch (err) {
      if (err instanceof RefreshLockLostError) throw err;
      counters.errors.push({ source: 'discovery', message: (err as Error).message.slice(0, 160) });
    }

    // --- Post-processing ---------------------------------------------------
    await progress('Rechecking job titles');
    counters.archived += await archiveNonRoleJobs();

    await progress('Removing duplicates');
    counters.duplicates += await dedupeJobs();

    await progress('Rechecking explicit hiring urgency');
    await flagExplicitUrgency();

    await progress('Flagging employers hiring several similar roles');
    await flagMultiRoleUrgency();

    await progress(`Applying the ${RULES.windowDays}-day window`);
    counters.archived += await archiveByAge();

    // New postings first, then every live row still unverified (a previous run may have run out
    // of time), newest first, so no live link stays unchecked across runs.
    const unverified = await q<{ id: number }>(
      `SELECT id FROM jobs
        WHERE duplicate_of IS NULL
          AND bucket IN ('tab0','tab1','tab2','local','unsalaried') AND link_verified_at IS NULL
        ORDER BY first_seen_at DESC`,
    );
    const linkIds = [...new Set([...linkCandidates, ...unverified.map((row) => row.id)])];
    await progress(`Verifying ${linkIds.length} application links`);
    const linkDeadline = Date.now() + REFRESH.linkBudgetMs;
    await mapLimit(linkIds, 8, async (id) => {
      if (Date.now() > linkDeadline) return;
      const job = await one<{ id: number; apply_url: string; bucket: string }>(
        `SELECT id, apply_url, bucket FROM jobs WHERE id=$1 AND duplicate_of IS NULL`,
        [id],
      );
      // A row deduplicated or archived since it was queued is not moved back into a bucket.
      if (!job || !['tab0', 'tab1', 'tab2', 'local', 'unsalaried'].includes(job.bucket)) return;
      const check = await checkLink(job.apply_url);
      counters.linksChecked += 1;
      if (check.ok) {
        counters.linksValid += 1;
        await q(
          `UPDATE jobs SET link_verified_at=now(), link_status=$2 WHERE id=$1`,
          [job.id, `HTTP ${check.status}`],
        );
      } else {
        await q(
          `UPDATE jobs
              SET link_status=$2, bucket='queue',
                  bucket_reason=(CASE WHEN bucket='local' THEN 'Nearby on-site/hybrid — ' ELSE '' END) ||
                    'Application link did not respond during verification \u2014 re-check before applying.',
                  updated_at=now()
            WHERE id=$1`,
          [job.id, check.error ?? `HTTP ${check.status}`],
        );
      }
    });

    try {
      const archivedAggregators = await archiveNonEmployerBoards();
      if (archivedAggregators.employers || archivedAggregators.jobs) {
        counters.archived += archivedAggregators.jobs;
        console.log(
          `[refresh] deactivated ${archivedAggregators.employers} aggregator employers and archived ${archivedAggregators.jobs} jobs`,
        );
      }
    } catch (err) {
      console.error('[refresh] aggregator archive failed', (err as Error).message);
    }

    await progress('Finalising');
    await q(
      `UPDATE refresh_runs SET
          status='completed', finished_at=now(), progress='Complete', ${COUNTER_COLUMNS},
          message=$2
        WHERE id=$1`,
      [
        runId,
        `${counters.newJobs} new leads, ${counters.addedTab1 + counters.addedTab2} added to salary tabs.`,
        ...counterValues(counters),
      ],
    );
    completedSuccessfully = true;
    return runId;
  } catch (err) {
    const message = (err as Error).message;
    counters.errors.unshift({ source: 'engine', message });
    if (err instanceof RefreshLockLostError) {
      lockLost = true;
      // Keep the row running so the watchdog can close it and start the catch-up sweep.
      try {
        await q(
          `UPDATE refresh_runs SET message=$2, ${COUNTER_COLUMNS} WHERE id=$1 AND status='running'`,
          [runId, 'Refresh lock connection lost; the watchdog restarts the sweep.', ...counterValues(counters)],
        );
      } catch (writeErr) {
        console.error('[refresh] could not record lock loss', (writeErr as Error).message);
      }
      throw err;
    }
    try {
      await q(
        `UPDATE refresh_runs SET status='failed', finished_at=now(), message=$2, ${COUNTER_COLUMNS} WHERE id=$1`,
        [runId, message.slice(0, 300), ...counterValues(counters)],
      );
    } catch (writeErr) {
      // The failure itself was probably a lost connection; if the record cannot be written
      // the row stays 'running' and markInterruptedRuns() closes it on the next boot.
      console.error('[refresh] could not record failure', (writeErr as Error).message);
    }
    throw err;
  } finally {
    running = false;
    await lock.release();
    const { heapUsed, rss } = process.memoryUsage();
    const heapLimit = getHeapStatistics().heap_size_limit;
    const memoryLimit = memoryLimitBytes();
    console.log(
      `[memory] after refresh ${runId}: heapUsed ${(heapUsed / 1024 / 1024).toFixed(1)} MB, rss ${(rss / 1024 / 1024).toFixed(1)} MB, heap limit ${(heapLimit / 1024 / 1024).toFixed(1)} MB, container limit ${(memoryLimit / 1024 / 1024).toFixed(1)} MB`,
    );
    if (followUpRequested) {
      followUpRequested = false;
      if (lockLost) {
        console.log(`[refresh] refresh ${runId} lost its lock; the watchdog will restart the sweep`);
      } else if (followUpsEnabled && memoryIsHigh({ heapUsed, heapLimit, rss, memoryLimit })) {
        console.log(`[memory] memory high after refresh ${runId}; skipping follow-up so the server can restart before the next slot`);
      } else if (followUpsEnabled) {
        void startRefresh('follow-up')
          .then(({ runId: followUpRunId, alreadyRunning }) => {
            console.log(
              `[refresh] previous slot was skipped; follow-up sweep ${followUpRunId}${alreadyRunning ? ' joined an existing run' : ' started'}`,
            );
          })
          .catch((err) => console.error('[refresh] follow-up sweep failed', err));
      }
    } else if (completedSuccessfully && discoverAfter) {
      void startDiscovery(REFRESH.discoverPassBudgetMs)
        .then((result) => {
          console.log(`[discovery] post-refresh ${result.started ? 'started' : `not started: ${result.reason ?? 'unknown reason'}`}`);
        })
        .catch((err) => console.error('[discovery] post-refresh start failed', err));
    }
  }
}

/* ------------------------------------------------------------ post-processors */

export async function archiveNonRoleJobs(): Promise<number> {
  const rows = await q<{ id: number; title: string; black_owned: boolean | null }>(
    `SELECT j.id, j.title, e.black_owned
       FROM jobs j
       LEFT JOIN employers e ON e.id = j.employer_id
      WHERE j.bucket IN ('tab0','tab1','tab2','local','unsalaried','queue')`,
  );
  const badIds: number[] = [];
  for (const row of rows) {
    if (!isRoleTitle(row.title, undefined, { black_owned: row.black_owned })) {
      badIds.push(row.id);
    }
  }
  if (!badIds.length) return 0;
  const archived = await q<{ id: number }>(
    `UPDATE jobs
        SET bucket = 'archived',
            bucket_reason = 'No longer qualifies: title is outside the tracked roles.',
            updated_at = now()
      WHERE id = ANY($1::int[])
      RETURNING id`,
    [badIds],
  );
  return archived.length;
}

export async function dedupeJobs(): Promise<number> {
  const rows = await q<DedupeRow>(
    // Winner order: a role the user is tracking (even if previously archived, so a Viewed or
    // Applied role never re-enters the main review cycle when re-posted), then an employer link,
    // then the most useful bucket (a salary tab beats Pay not published beats the queue), then
    // the oldest posting.
    `SELECT id, job_key, company, title, apply_url, requisition_id, posted_at::text, app_status, link_type, bucket, bucket_reason
       FROM jobs
      WHERE bucket IN ('tab0','tab1','tab2','local','unsalaried','queue')
         OR (app_status IS NOT NULL AND app_status <> 'Not Applied')
      ORDER BY (app_status IS NOT NULL AND app_status <> 'Not Applied') DESC,
               (link_type = 'employer') DESC,
               CASE bucket WHEN 'tab2' THEN 0 WHEN 'tab1' THEN 1 WHEN 'tab0' THEN 2 WHEN 'local' THEN 3 WHEN 'unsalaried' THEN 4 WHEN 'queue' THEN 5 ELSE 6 END,
               posted_at ASC NULLS LAST, id ASC`,
  );
  const losers = duplicateLosers(rows);
  const loserIds = [...losers.keys()];
  if (loserIds.length) {
    await q(
      `UPDATE jobs AS job
          SET duplicate_of = mapping.winner_id
         FROM unnest($1::int[], $2::int[]) AS mapping(id, winner_id)
        WHERE job.id = mapping.id`,
      [loserIds, [...losers.values()]],
    );
  }
  await q(
    `UPDATE jobs
        SET duplicate_of = NULL
      WHERE duplicate_of IS NOT NULL
        AND NOT (id = ANY($1::int[]))`,
    [loserIds],
  );
  return losers.size;
}

async function flagMultiRoleUrgency(): Promise<void> {
  const rows = await q<{ company: string; open_roles: string }>(
    `SELECT company, count(*)::text AS open_roles
       FROM jobs
      WHERE duplicate_of IS NULL
        AND bucket IN ('tab0','tab1','tab2')
      GROUP BY company
     HAVING count(*) >= 2`,
  );
  for (const row of rows) {
    await q(
      `UPDATE jobs
          SET urgency='Medium',
              urgency_evidence=COALESCE(urgency_evidence, $2)
        WHERE company=$1 AND duplicate_of IS NULL AND bucket IN ('tab0','tab1','tab2') AND urgency='Low'`,
      [row.company, `Employer is recruiting ${row.open_roles} project/program roles at the same time (inferred, not stated in the posting).`],
    );
  }
}

async function flagExplicitUrgency(): Promise<number> {
  const rows = await q<{ id: number; title: string; description_excerpt: string | null }>(
    `SELECT id, title, description_excerpt
       FROM jobs
      WHERE duplicate_of IS NULL
        AND bucket IN ('tab0','tab1','tab2','local','unsalaried','queue')
        AND urgency IS DISTINCT FROM 'High'`,
  );
  let updated = 0;
  for (const row of rows) {
    const verdict = detectUrgency(`${row.title}. ${row.description_excerpt ?? ''}`);
    if (verdict.level !== 'High' || !verdict.evidence) continue;
    const changed = await q<{ id: number }>(
      `UPDATE jobs
          SET urgency='High', urgency_evidence=$2, updated_at=now()
        WHERE id=$1 AND duplicate_of IS NULL AND urgency IS DISTINCT FROM 'High'
        RETURNING id`,
      [row.id, verdict.evidence],
    );
    updated += changed.length;
  }
  return updated;
}

async function archiveByAge(): Promise<number> {
  const closed = await q<{ id: number }>(
    `UPDATE jobs
        SET bucket='archived',
            bucket_reason=(CASE WHEN bucket='local' THEN 'Nearby on-site/hybrid — ' ELSE '' END) ||
              'Exceeded the ' || $1 || '-day posting window (posted ' ||
              to_char(posted_at,'Mon DD') || ').',
            updated_at=now()
      WHERE bucket IN ('tab0','tab1','tab2','local')
        AND posted_at IS NOT NULL
        AND posted_at < (CURRENT_DATE - ($1::int - 1))
      RETURNING id`,
    [RULES.windowDays],
  );
  return closed.length;
}
