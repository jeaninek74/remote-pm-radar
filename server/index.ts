import path from 'node:path';
import fs from 'node:fs';
import { getHeapStatistics } from 'node:v8';
import express from 'express';
import cron from 'node-cron';
import { healthCheck, migrate, q, refreshLockHeldElsewhere, one } from './db';
import { APP, REFRESH, RULES } from './config';
import {
  archiveNonEmployerBoards,
  archiveNonRoleJobs,
  browserPullAllowsClosure,
  dedupeJobs,
  discoveryStatus,
  employersInFlight,
  emptyCounters,
  ingestBoardResult,
  isRefreshing,
  requestFollowUpSweep,
  runRefresh,
  seedEmployers,
  startDiscovery,
  startRefresh,
  stopFollowUps,
} from './engine/ingest';
import { runIsOrphaned } from './engine/orphan';
import { msToNextSlot, slotMissed } from './engine/discovery-budget';
import { memoryLimitBytes, peakToLog, shouldRecycle } from './engine/memory';
import {
  browserJobsFromPages,
  isBrowserIngestAuthorized,
  isBrowserIngestPayload,
} from './engine/browser-pull';
import {
  CAREERS_SITES_OIDC_POLICY,
  HARVEST_BOARDS_OIDC_POLICY,
  verifyGithubOidcToken,
  type GithubOidcPolicy,
} from './engine/github-oidc';
import { isBoardCandidatePayload, isHarvestAts, isNonEmployerBoard, normalizeHarvestSlug } from './engine/harvest';
import { namesAgree } from './engine/resolve';
import { registrableDomain } from './engine/registrable-domain';
import { CONTACT_RULES_VERSION } from './engine/contacts';
import {
  careersSlug,
  isCareersSitesPayload,
  normalizedCareersUrl,
} from './engine/website';
import {
  getStats, listEmployers, listJobs, listRuns, listSources, queueSummary, updateTracking,
} from './queries';
import { buildCsv, buildWorkbook } from './export';
import { PROFILE, describeProfile } from './profile';
import { buildIdFromHtml } from '../client/src/buildVersion';
import type { EmployerRow } from './engine/types';

/** Filename stem for exports, derived from the board name so nothing is branded by hand. */
function exportSlug(): string {
  return PROFILE.boardName.trim().replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'job-radar';
}

const PORT = Number(process.env.PORT ?? 3000);
// Opt-in, not opt-out. Two processes sweeping one Neon database produce
// "Authentication timed out" and corrupt each other's run bookkeeping, so a copy of
// this app only schedules work when it is explicitly told to. The production service
// sets ENABLE_CRON=1; every other copy (previews, scratch containers) stays quiet.
const CRON_ENABLED = process.env.ENABLE_CRON === '1';
const CRON_EXPRESSION = process.env.REFRESH_CRON ?? '*/30 * * * *';
let shuttingDown = false;
let memorySampler: NodeJS.Timeout | undefined;

process.once('SIGTERM', () => {
  shuttingDown = true;
  if (memorySampler) clearInterval(memorySampler);
  stopFollowUps();
  console.log('[shutdown] SIGTERM received; no new refreshes will start');
  process.kill(process.pid, 'SIGTERM');
});

/** Works whether the server runs from dist/ (production) or server/ (tsx dev). */
const PUBLIC_DIR = [
  path.join(__dirname, 'client'),
  path.join(process.cwd(), 'dist', 'client'),
  path.join(__dirname, '..', 'dist', 'client'),
].find((candidate) => fs.existsSync(path.join(candidate, 'index.html'))) ?? path.join(process.cwd(), 'dist', 'client');

function readBuildId(): string {
  const indexPath = path.join(PUBLIC_DIR, 'index.html');
  try {
    const html = fs.readFileSync(indexPath, 'utf8');
    const buildId = buildIdFromHtml(html);
    if (buildId) return buildId;
  } catch {
    // Fall through to the file timestamp when the asset name is unavailable.
  }
  try {
    return `mtime-${fs.statSync(indexPath).mtimeMs}`;
  } catch {
    return 'unavailable';
  }
}

const BUILD_ID = readBuildId();

const app = express();
app.disable('x-powered-by');
const apiJsonParser = express.json({ limit: '256kb' });
app.use((req, res, next) => {
  if (
    req.path === '/api/browser-ingest'
    || req.path === '/api/board-candidates'
    || req.path === '/api/careers-sites'
  ) return next();
  return apiJsonParser(req, res, next);
});

function requireGithubOidcPolicy(policy: GithubOidcPolicy): express.RequestHandler {
  return (req, res, next) => {
    void (async () => {
      const bearer = /^Bearer\s+(.+)$/i.exec(req.get('Authorization') ?? '')?.[1];
      if (!bearer || !await verifyGithubOidcToken(bearer, policy)) {
        res.sendStatus(401);
        return;
      }
      next();
    })().catch(() => res.sendStatus(401));
  };
}

function requireBrowserIngestToken(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
): Promise<void> {
  return (async () => {
    try {
      const authorization = req.get('Authorization');
      if (!await isBrowserIngestAuthorized(
        authorization,
        process.env.BROWSER_INGEST_TOKEN,
        verifyGithubOidcToken,
      )) {
        res.sendStatus(401);
        return;
      }
      next();
    } catch {
      res.sendStatus(401);
    }
  })();
}

function nextScheduledRefresh(from = new Date()): string | null {
  // The schedule is every thirty minutes, so the next run is the next :00 or :30 in
  // UTC. A custom cron expression cannot be predicted this cheaply, so it reports
  // nothing rather than guessing a time the scheduler will not honour.
  if (!CRON_ENABLED || CRON_EXPRESSION !== '*/30 * * * *') return null;
  const next = new Date(from);
  next.setUTCSeconds(0, 0);
  const minutes = next.getUTCMinutes();
  next.setUTCMinutes(minutes + (minutes < 30 ? 30 - minutes : 60 - minutes));
  return next.toISOString();
}

/* ------------------------------------------------------------------- health */

app.get('/api/health', async (_req, res) => {
  const db = await healthCheck();
  res.status(db.ok ? 200 : 503).json({
    ok: db.ok,
    app: APP.name,
    version: APP.version,
    buildId: BUILD_ID,
    database: db.ok ? 'connected' : db.error,
    refreshing: isRefreshing(),
    time: new Date().toISOString(),
  });
});

/* ---------------------------------------------------------------- dashboard */

app.get('/api/bootstrap', async (_req, res, next) => {
  try {
    const [stats, runs, sources, reasons] = await Promise.all([
      getStats(),
      listRuns(8),
      listSources(),
      queueSummary(),
    ]);
    res.json({
      stats,
      runs,
      sources,
      queueReasons: reasons,
      nextRefresh: nextScheduledRefresh(),
      cronEnabled: CRON_ENABLED,
      cronExpression: CRON_EXPRESSION,
      windowDays: RULES.windowDays,
      profile: describeProfile(),
      buildId: BUILD_ID,
      refreshing: isRefreshing(),
    });
  } catch (err) {
    next(err);
  }
});

app.get('/api/profile', (_req, res) => {
  res.json(describeProfile());
});

app.get('/api/jobs', async (_req, res, next) => {
  try {
    res.json({ jobs: await listJobs() });
  } catch (err) {
    next(err);
  }
});

app.get('/api/employers', async (_req, res, next) => {
  try {
    res.json({ employers: await listEmployers() });
  } catch (err) {
    next(err);
  }
});

app.get('/api/browser-employers', requireBrowserIngestToken, async (_req, res, next) => {
  try {
    const employers = await q<{
      id: number;
      name: string;
      slug: string;
      careers_url: string;
      job_keys: string[];
    }>(
      `SELECT e.id, e.name, e.slug, e.careers_url,
              COALESCE(array_agg(j.job_key) FILTER (
                WHERE j.job_key IS NOT NULL
                  AND NOT (
                    j.bucket IN ('tab0','tab1','tab2','local','unsalaried','queue')
                    AND COALESCE(j.contact_rules_version, 0) < $1
                  )
              ), ARRAY[]::text[]) AS job_keys
         FROM employers e
         LEFT JOIN jobs j ON j.employer_id = e.id
        WHERE e.active = TRUE AND e.ats = 'browser' AND e.careers_url IS NOT NULL
        GROUP BY e.id
        ORDER BY e.id`,
      [CONTACT_RULES_VERSION],
    );
    res.json({ employers });
  } catch (err) {
    next(err);
  }
});

app.post(
  '/api/board-candidates',
  requireGithubOidcPolicy(HARVEST_BOARDS_OIDC_POLICY),
  express.json({ limit: '8mb' }),
  async (req, res, next) => {
    try {
      if (!isBoardCandidatePayload(req.body)) {
        res.status(400).json({ error: 'Invalid board candidate payload' });
        return;
      }
      const candidates = req.body.candidates;
      const inserted = await q<{ id: number }>(
        `INSERT INTO board_candidates (ats, slug, source)
         SELECT incoming.ats, incoming.slug, incoming.source
           FROM unnest($1::text[], $2::text[], $3::text[]) AS incoming(ats, slug, source)
          WHERE NOT EXISTS (
            SELECT 1 FROM employers
             WHERE employers.ats = incoming.ats
               AND employers.slug = incoming.slug
          )
         ON CONFLICT (ats, slug) DO NOTHING
         RETURNING id`,
        [
          candidates.map((candidate) => candidate.ats),
          candidates.map((candidate) => candidate.slug),
          candidates.map((candidate) => candidate.source),
        ],
      );
      res.json({ received: candidates.length, inserted: inserted.length });
    } catch (err) {
      next(err);
    }
  },
);

app.get(
  '/api/careers-sites/known',
  requireGithubOidcPolicy(CAREERS_SITES_OIDC_POLICY),
  async (_req, res, next) => {
    try {
      const [candidateRows, employerRows] = await Promise.all([
        q<{ domain: string }>(
          `SELECT domain
             FROM website_candidates
            WHERE status NOT IN ('unknown', 'unreadable')
               OR checked_at >= now() - INTERVAL '30 days'`,
        ),
        q<{ careers_url: string }>(
          `SELECT careers_url
             FROM employers
            WHERE careers_url IS NOT NULL AND btrim(careers_url) <> ''`,
        ),
      ]);
      const domains = new Set(candidateRows.map((row) => row.domain));
      for (const employer of employerRows) {
        const domain = registrableDomain(employer.careers_url);
        if (domain) domains.add(domain);
      }
      res.json({ domains: [...domains] });
    } catch (err) {
      next(err);
    }
  },
);

app.post(
  '/api/careers-sites',
  requireGithubOidcPolicy(CAREERS_SITES_OIDC_POLICY),
  express.json({ limit: '8mb' }),
  async (req, res, next) => {
    try {
      if (!isCareersSitesPayload(req.body)) {
        res.status(400).json({ error: 'Invalid careers site payload' });
        return;
      }

      const candidates = req.body.results;
      const existingEmployers = await q<{
        name: string;
        careers_url: string | null;
      }>(`SELECT name, careers_url FROM employers`);
      const existingNames = existingEmployers.map((employer) => employer.name);
      const existingCareersUrls = new Set<string>();
      for (const employer of existingEmployers) {
        if (!employer.careers_url) continue;
        try {
          existingCareersUrls.add(normalizedCareersUrl(employer.careers_url));
        } catch {
          continue;
        }
      }

      const boardCandidates: { ats: string; slug: string; source: string }[] = [];
      for (const candidate of candidates) {
        const result = candidate.result;
        if (result.kind !== 'board' || !isHarvestAts(result.ats)) continue;
        const slug = normalizeHarvestSlug(result.ats, result.slug);
        if (isNonEmployerBoard(result.ats, slug)) continue;
        boardCandidates.push({ ats: result.ats, slug, source: candidate.source });
      }
      let boardCandidatesInserted = 0;
      if (boardCandidates.length) {
        const inserted = await q<{ id: number }>(
          `INSERT INTO board_candidates (ats, slug, source)
           SELECT incoming.ats, incoming.slug, incoming.source
             FROM unnest($1::text[], $2::text[], $3::text[]) AS incoming(ats, slug, source)
            WHERE NOT EXISTS (
              SELECT 1 FROM employers
               WHERE employers.ats = incoming.ats
                 AND employers.slug = incoming.slug
            )
           ON CONFLICT (ats, slug) DO NOTHING
           RETURNING id`,
          [
            boardCandidates.map((candidate) => candidate.ats),
            boardCandidates.map((candidate) => candidate.slug),
            boardCandidates.map((candidate) => candidate.source),
          ],
        );
        boardCandidatesInserted = inserted.length;
      }

      let verifiedBoardsAdded = 0;
      for (const candidate of candidates) {
        if (
          candidate.result.kind !== 'board'
          || isHarvestAts(candidate.result.ats)
          || isNonEmployerBoard(candidate.result.ats, candidate.result.slug)
          || candidate.result.total < 1
          || existingNames.some((name) => namesAgree(candidate.name, name))
        ) continue;
        const inserted = await q<{ id: number }>(
          `INSERT INTO employers
             (name, ats, slug, industry, company_size, hq_state, careers_url, discovered_via, active)
           VALUES ($1, $2, $3, NULL, NULL, NULL, $4, $5, TRUE)
           ON CONFLICT (ats, slug) DO NOTHING
           RETURNING id`,
          [
            candidate.name,
            candidate.result.ats,
            candidate.result.slug,
            candidate.result.careersUrl,
            'Website board resolution (Web Data Commons JobPosting)',
          ],
        );
        if (inserted.length) {
          verifiedBoardsAdded += 1;
          existingNames.push(candidate.name);
        }
      }

      const statuses: string[] = [];
      const notes: (string | null)[] = [];
      let employersAdded = 0;
      for (const candidate of candidates) {
        const { result } = candidate;
        if (result.kind === 'board') {
          if (isNonEmployerBoard(result.ats, result.slug)) {
            statuses.push('aggregator');
            notes.push('non-employer board');
          } else if (result.total < 1) {
            statuses.push('unknown');
            notes.push('board validation found no open roles');
          } else {
            statuses.push('board');
            notes.push(null);
          }
          continue;
        }
        if (result.kind === 'careers' && result.postings > 0) {
          const careersUrlKey = normalizedCareersUrl(result.careersUrl);
          const duplicateUrl = existingCareersUrls.has(careersUrlKey);
          const duplicateName = existingNames.some((name) => namesAgree(candidate.name, name));
          if (duplicateUrl || duplicateName) {
            statuses.push('duplicate');
            notes.push(duplicateUrl ? 'careers URL already exists' : 'employer name already exists');
            existingCareersUrls.add(careersUrlKey);
            continue;
          }
          const inserted = await q<{ id: number }>(
            `INSERT INTO employers
               (name, ats, slug, industry, company_size, hq_state, careers_url, discovered_via, active)
             VALUES ($1, 'manual', $2, NULL, NULL, NULL, $3, $4, TRUE)
             ON CONFLICT (ats, slug) DO NOTHING
             RETURNING id`,
            [
              candidate.name,
              careersSlug(result.careersUrl),
              result.careersUrl,
              'Website careers-page (Web Data Commons JobPosting)',
            ],
          );
          existingCareersUrls.add(careersUrlKey);
          if (inserted.length) {
            statuses.push('added');
            notes.push(null);
            employersAdded += 1;
            existingNames.push(candidate.name);
          } else {
            statuses.push('duplicate');
            notes.push('employer already exists');
          }
          continue;
        }
        if (result.kind === 'careers') {
          statuses.push('careers');
          notes.push('no job postings found');
        } else if (result.kind === 'unknown') {
          statuses.push('unknown');
          notes.push(result.reason);
        } else {
          statuses.push('unreadable');
          notes.push(result.reason ?? result.platform);
        }
      }

      const updatedCandidates = await q<{ domain: string }>(
        `INSERT INTO website_candidates (domain, name, source, status, note)
         SELECT incoming.domain, incoming.name, incoming.source, incoming.status, incoming.note
           FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[])
             AS incoming(domain, name, source, status, note)
         ON CONFLICT (domain) DO UPDATE
           SET name = EXCLUDED.name,
               source = EXCLUDED.source,
               status = EXCLUDED.status,
               note = EXCLUDED.note,
               checked_at = now()
         RETURNING domain`,
        [
          candidates.map((candidate) => candidate.domain),
          candidates.map((candidate) => candidate.name),
          candidates.map((candidate) => candidate.source),
          statuses,
          notes,
        ],
      );
      const counts = statuses.reduce<Record<string, number>>((result, status) => {
        result[status] = (result[status] ?? 0) + 1;
        return result;
      }, {});
      res.json({
        received: candidates.length,
        updated: updatedCandidates.length,
        boardCandidatesInserted,
        verifiedBoardsAdded,
        employersAdded,
        counts,
      });
    } catch (err) {
      next(err);
    }
  },
);

app.post(
  '/api/browser-ingest',
  requireBrowserIngestToken,
  express.json({ limit: '8mb' }),
  async (req, res, next) => {
    try {
      if (!isBrowserIngestPayload(req.body)) {
        res.status(400).json({ error: 'Invalid browser ingest payload' });
        return;
      }
      if (isRefreshing()) {
        res.status(409).json({ error: 'A refresh is running; retry the browser ingest later' });
        return;
      }
      const runningRun = await one<{ id: number }>(
        `SELECT id FROM refresh_runs WHERE status='running' ORDER BY id DESC LIMIT 1`,
      );
      if (runningRun) {
        res.status(409).json({ error: 'A refresh is running; retry the browser ingest later' });
        return;
      }

      const employerRows = await q<EmployerRow>(
        `SELECT id, slug, ats, name, industry, company_size, hq_state, careers_url,
                black_owned, ownership_status, ownership_source, last_searched_at::text,
                last_resolve_at::text, active
           FROM employers
          WHERE id = $1 AND active = TRUE AND ats = 'browser'`,
        [req.body.employerId],
      );
      const employer = employerRows[0];
      if (!employer) {
        res.status(404).json({ error: 'Active browser employer not found' });
        return;
      }
      const knownRows = await q<{ job_key: string }>(
        `SELECT job_key FROM jobs WHERE employer_id = $1`,
        [employer.id],
      );
      const listedUrls = [...new Set(req.body.listedUrls)];
      const jobs = browserJobsFromPages(
        employer,
        new Set(knownRows.map((row) => row.job_key)),
        listedUrls,
        req.body.pages,
      );
      const result = {
        jobs,
        ok: true,
        totalListed: listedUrls.length,
        truncated: !req.body.complete || req.body.timedOut,
      };
      const counts = await ingestBoardResult(
        employer,
        result,
        emptyCounters(),
        [],
        browserPullAllowsClosure(req.body.complete, req.body.timedOut, listedUrls.length),
      );
      res.json(counts);
    } catch (err) {
      next(err);
    }
  },
);

app.get('/api/runs', async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit ?? 40), 100);
    res.json({ runs: await listRuns(limit), sources: await listSources() });
  } catch (err) {
    next(err);
  }
});

app.patch('/api/jobs/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      res.status(400).json({ error: 'Invalid job id' });
      return;
    }
    const updated = await updateTracking(id, req.body ?? {});
    if (!updated) {
      res.status(400).json({ error: 'No valid tracking fields supplied' });
      return;
    }
    res.json({ job: updated });
  } catch (err) {
    next(err);
  }
});

/* ------------------------------------------------------------------ refresh */

app.post('/api/discover', async (req, res, next) => {
  try {
    const budget = Number(req.body?.budgetMs) > 0 ? Number(req.body.budgetMs) : REFRESH.discoverPassBudgetMs;
    const result = await startDiscovery(budget);
    res.status(result.started ? 202 : 409).json({ ...result, ...discoveryStatus() });
  } catch (err) {
    next(err);
  }
});

app.post('/api/refresh', async (req, res, next) => {
  try {
    const { runId, alreadyRunning } = await startRefresh(req.body?.trigger === 'schedule' ? 'schedule' : 'manual');
    res.status(alreadyRunning ? 409 : 202).json({
      runId,
      alreadyRunning,
      message: alreadyRunning
        ? 'A refresh is already running; attach to its progress.'
        : 'Refresh started. Live progress is available on this run.',
    });
  } catch (err) {
    next(err);
  }
});

app.get('/api/refresh/status', async (_req, res, next) => {
  try {
    const rows = await q<{
      id: number; status: string; progress: string | null; started_at: string; finished_at: string | null;
      new_jobs: number; added_tab1: number; added_tab2: number; queued: number; employers_searched: number;
      sources_checked: number; sources_failed: number; duplicates: number; archived: number;
      new_employers: number; links_checked: number; links_valid: number; message: string | null;
      errors: { source: string; message: string }[];
    }>(
      `SELECT id, status, progress, started_at::text, finished_at::text, new_jobs, added_tab1, added_tab2,
              queued, employers_searched, sources_checked, sources_failed, duplicates, archived,
              new_employers, links_checked, links_valid, message, errors
         FROM refresh_runs ORDER BY id DESC LIMIT 1`,
    );
    res.json({ run: rows[0] ?? null, refreshing: isRefreshing(), buildId: BUILD_ID });
  } catch (err) {
    next(err);
  }
});

/* ------------------------------------------------------------------- export */

app.get('/api/export.xlsx', async (_req, res, next) => {
  try {
    const [jobs, employers, runs, stats] = await Promise.all([
      listJobs(), listEmployers(), listRuns(40), getStats(),
    ]);
    const buffer = await buildWorkbook({
      jobs,
      employers,
      runs,
      stats: {
        'Report generated': new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC',
        'Active jobs in $90K–$110K tab': stats.tab0,
        'Active jobs in $110K–$150K tab': stats.tab1,
        'Active jobs in $150K+ tab': stats.tab2,
        'Nontechnical roles': stats.nontechnical,
        'Technical roles': stats.technical,
        'Business-tech roles': stats.hybrid,
        'Urgently hiring (confirmed)': stats.urgent,
        'Verified Black-owned employers with openings': stats.blackOwnedEmployers,
        'Needs verification': stats.queue,
        'Archived': stats.archived,
        'Employers tracked': stats.employersTracked,
        'Employers searched': stats.employersSearched,
        'States represented': stats.statesSearched,
        'Last successful refresh': stats.lastRefresh ?? 'Not yet run',
        'Posting window (days)': stats.windowDays,
      },
    });
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${exportSlug()}-${stamp}.xlsx"`);
    res.send(buffer);
  } catch (err) {
    next(err);
  }
});

app.get('/api/export.csv', async (req, res, next) => {
  try {
    const bucket = String(req.query.bucket ?? 'all');
    const jobs = (await listJobs()).filter((job) => bucket === 'all' || job.bucket === bucket);
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${exportSlug()}-${bucket}-${stamp}.csv"`);
    res.send(buildCsv(jobs));
  } catch (err) {
    next(err);
  }
});

/* --------------------------------------------------------------- static app */

app.use(express.static(PUBLIC_DIR, {
  index: false,
  maxAge: '1h',
  setHeaders: (res, filePath) => {
    if (path.resolve(filePath) === path.join(PUBLIC_DIR, 'index.html')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  },
}));
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'), {
    headers: { 'Cache-Control': 'no-cache' },
  });
});

app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('[api]', err.message);
  res.status(500).json({ error: err.message });
});

/* ------------------------------------------------------------------ startup */

async function markInterruptedRuns(): Promise<void> {
  // Another container may be mid-sweep right now (rolling deploy, second service). Its run
  // row is live, not orphaned; only close rows when nobody holds the refresh lock.
  if (await refreshLockHeldElsewhere()) {
    console.log('[boot] a refresh is running in another process; leaving its run open');
    return;
  }
  await q(
    `UPDATE refresh_runs
        SET status='interrupted', finished_at=now(), message='Process restarted before this run finished.'
      WHERE status='running'`,
  );
}

let orphanWatchdogChecking = false;

async function checkForOrphanedRun(): Promise<void> {
  if (shuttingDown || orphanWatchdogChecking) return;
  orphanWatchdogChecking = true;
  try {
    const runningRun = await one<{ id: number }>(
      `SELECT id FROM refresh_runs WHERE status='running' ORDER BY id DESC LIMIT 1`,
    );
    if (!runningRun || shuttingDown) return;
    const lockHeldElsewhere = await refreshLockHeldElsewhere();
    if (!runIsOrphaned({
      runningRunId: runningRun.id,
      refreshingHere: isRefreshing(),
      lockHeldElsewhere,
    })) return;
    if (shuttingDown) return;
    const interrupted = await q<{ id: number }>(
      `UPDATE refresh_runs
          SET status='interrupted', finished_at=now(), message='Owner process stopped before this run finished.'
        WHERE id=$1 AND status='running'
        RETURNING id`,
      [runningRun.id],
    );
    if (!interrupted.length || shuttingDown) return;
    console.log(`[watchdog] refresh ${runningRun.id} was orphaned; marked interrupted`);
    const { runId, alreadyRunning } = await startRefresh('catch-up');
    console.log(
      `[watchdog] catch-up refresh ${runId}${alreadyRunning ? ' joined an existing run' : ' started'}`,
    );
  } catch (err) {
    console.error('[watchdog] orphan recovery check failed', (err as Error).message);
  } finally {
    orphanWatchdogChecking = false;
  }
}

function checkMemoryForRecycle(): void {
  if (shuttingDown || CRON_EXPRESSION !== '*/30 * * * *') return;
  const { heapUsed, rss } = process.memoryUsage();
  const heapLimit = getHeapStatistics().heap_size_limit;
  const memoryLimit = memoryLimitBytes();
  if (!shouldRecycle({
    heapUsed,
    heapLimit,
    rss,
    memoryLimit,
    refreshing: isRefreshing(),
    discoveryRunning: discoveryStatus().running,
    msToNextSlot: msToNextSlot(Date.now()),
  })) return;
  console.log(
    `[memory] rss ${(rss / 1024 / 1024).toFixed(1)} MB of ${(memoryLimit / 1024 / 1024).toFixed(1)} MB (heap ${(heapUsed / 1024 / 1024).toFixed(1)} MB of ${(heapLimit / 1024 / 1024).toFixed(1)} MB) with no sweep running; restarting between sweeps`,
  );
  shuttingDown = true;
  stopFollowUps();
  process.exit(0);
}

async function main(): Promise<void> {
  await migrate();
  const archivedAggregators = await archiveNonEmployerBoards();
  console.log(
    `[startup] deactivated ${archivedAggregators.employers} aggregator employers and archived ${archivedAggregators.jobs} jobs`,
  );
  const archivedNonRole = await archiveNonRoleJobs();
  const dedupedOnBoot = await dedupeJobs();
  console.log(`[startup] archived ${archivedNonRole} non-PM jobs and deduplicated ${dedupedOnBoot} rows`);
  await markInterruptedRuns();

  // Seeding is idempotent (ON CONFLICT DO NOTHING) and runs on every boot so a
  // deploy that grows the registry actually reaches the live database instead of
  // waiting for an empty table.
  const inserted = await seedEmployers();
  console.log(`[startup] seeded ${inserted} new employers`);
  // A deploy that lands on a slot boundary kills the run that just started and the next one is
  // thirty minutes away. If the latest run was interrupted, or no run has started in the last
  // slot, start one now so no half hour is skipped.
  try {
    const last = await one<{ status: string; started_epoch: string | null }>(
      `SELECT status, extract(epoch FROM started_at)::text AS started_epoch
         FROM refresh_runs ORDER BY id DESC LIMIT 1`,
    );
    // Missed slot: the last completed sweep began before the current half-hour boundary.
    const slotMs = 30 * 60_000;
    const nowMs = Date.now();
    const missedSlot =
      CRON_EXPRESSION === '*/30 * * * *' &&
      last?.status === 'completed' &&
      last.started_epoch !== null &&
      slotMissed({
        status: last.status,
        startedMs: Number(last.started_epoch) * 1000,
        nowMs,
        slotMs,
      });
    if (!shuttingDown && CRON_ENABLED && last && (last.status === 'interrupted' || missedSlot)) {
      console.log(`[startup] last run ${last.status}${missedSlot ? ', slot missed' : ''} — starting a catch-up refresh`);
      startRefresh('catch-up')
        .then(({ runId, alreadyRunning }) => console.log(`[startup] catch-up refresh ${runId}${alreadyRunning ? ' joined an existing run' : ' started'}`))
        .catch((err) => console.error('[startup] catch-up refresh failed', err));
    }
  } catch (err) {
    console.error('[startup] could not check last run', (err as Error).message);
  }
  // A new database has a schema and an employer registry but no postings, and the
  // scheduled cycle can be hours away — a deploy would come up as an empty board and
  // look broken. When the table is empty, start one refresh immediately and let it run
  // in the background so the server still begins listening on time.
  try {
    const [row] = await q<{ count: string }>('SELECT count(*)::text AS count FROM jobs');
    if (!shuttingDown && Number(row?.count ?? 0) === 0) {
      console.log('[startup] no postings yet — starting a bootstrap refresh');
      startRefresh('manual')
        .then(({ runId, alreadyRunning }) =>
          console.log(`[startup] bootstrap refresh ${runId}${alreadyRunning ? ' joined an existing run' : ' started'}`),
        )
        .catch((err) => console.error('[startup] bootstrap refresh failed', err));
    }
  } catch (err) {
    console.error('[startup] could not check job count', (err as Error).message);
  }

  if (CRON_ENABLED && cron.validate(CRON_EXPRESSION)) {
    cron.schedule(CRON_EXPRESSION, () => {
      if (shuttingDown) return;
      if (isRefreshing()) {
        requestFollowUpSweep();
        console.log('[cron] previous sweep still running; next sweep starts as soon as it finishes');
        return;
      }
      console.log('[cron] scheduled refresh starting');
      runRefresh('schedule')
        .then((id) => console.log(`[cron] refresh ${id} complete`))
        .catch((err) => console.error('[cron] refresh failed', err));
    }, { timezone: 'UTC' });
    console.log(`[cron] scheduled refresh active: ${CRON_EXPRESSION} (UTC)`);
  } else {
    console.log('[cron] scheduled refresh disabled; manual refresh only');
  }

  let lastLoggedPeak = 0;
  memorySampler = setInterval(() => {
    if (shuttingDown) return;
    const { rss, heapUsed, heapTotal, external, arrayBuffers } = process.memoryUsage();
    const memoryLimit = memoryLimitBytes();
    const peak = peakToLog(rss, memoryLimit, lastLoggedPeak);
    lastLoggedPeak = peak.lastLoggedPeak;
    if (!peak.log) return;
    const reading = employersInFlight().join(', ') || 'no employers';
    console.log(
      `[memory] rss ${(rss / 1024 / 1024).toFixed(1)} MB of ${(memoryLimit / 1024 / 1024).toFixed(1)} MB (heapUsed ${(heapUsed / 1024 / 1024).toFixed(1)} MB, heapTotal ${(heapTotal / 1024 / 1024).toFixed(1)} MB, external ${(external / 1024 / 1024).toFixed(1)} MB, arrayBuffers ${(arrayBuffers / 1024 / 1024).toFixed(1)} MB); reading: ${reading}`,
    );
  }, 15_000);
  memorySampler.unref();

  if (CRON_ENABLED) {
    const maintenanceWatchdog = setInterval(() => {
      if (shuttingDown) return;
      void checkForOrphanedRun().then(
        () => checkMemoryForRecycle(),
        (err) => {
          console.error('[watchdog] orphan recovery check failed', (err as Error).message);
          checkMemoryForRecycle();
        },
      );
    }, 60_000);
    maintenanceWatchdog.unref();
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`[server] ${APP.name} listening on :${PORT}`);
  });
  // The refresh endpoint can legitimately run for several minutes.
  server.requestTimeout = 0;
  server.headersTimeout = 65_000;
}

void main().catch((err) => {
  console.error('[startup] fatal', err);
  process.exitCode = 1;
});
