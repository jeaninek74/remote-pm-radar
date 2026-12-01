/**
 * Reads one or more employer boards exactly as a refresh does, without a database.
 *
 *   npx tsx scripts/check-board.ts greenhouse:stripe smartrecruiters:caci \
 *       workday:https://accenture.wd103.myworkdayjobs.com/AccentureCareers \
 *       'icims:careers-peraton.icims.com|Peraton' \
 *       'neogov:www.schooljobs.com/hawaiiedu|University of Hawaiʻi'
 *
 * Prints postings listed, role-family matches, and the time taken, so pagination and the
 * per-employer budget can be proven against live boards instead of inferred from a run.
 * Exit code is 1 when any board fails for a non-retryable reason.
 */
import { fetchBoard } from '../server/engine/sources';
import { evaluateLocation } from '../server/engine/location';
import { classifyCategory } from '../server/engine/category';
import { extractContacts } from '../server/engine/contacts';
import { evaluateRawDetailed, PROJECT_RESPONSIBILITY } from '../server/engine/ingest';
import { needsProjectEvidence, titleFamily } from '../server/engine/titles';
import type { EmployerRow } from '../server/engine/types';

interface ContactSample {
  board: string;
  title: string;
  applyDirect: boolean;
  applyDirectEvidence: string | null;
  contactName: string | null;
  contactTitle: string | null;
  contactEmail: string | null;
  reportsTo: string | null;
  department: string | null;
  likelyManagerTitle: string;
  likelyManagerBasis: string;
}

function employerFor(spec: string, index: number): EmployerRow {
  const [atsName, ...rest] = spec.split(':');
  const target = rest.join(':');
  const ats = atsName as EmployerRow['ats'];
  const isManual = atsName === 'manual';
  const isWorkday = atsName === 'workday';
  const isIcims = atsName === 'icims';
  const isNewDirectAts = ['adp', 'adp-myjobs', 'bamboohr', 'paylocity', 'rippling', 'ukg', 'taleo', 'successfactors', 'neogov', 'phenom'].includes(atsName);
  const boardTarget = target.split('|')[0];
  const icimsTarget = isIcims ? boardTarget : target;
  const defaultName = atsName === 'adp' ? 'ADP Workforce Now' : atsName === 'adp-myjobs' ? 'ADP MyJobs'
    : atsName === 'bamboohr' ? 'BambooHR' : atsName === 'paylocity' ? 'Paylocity' : atsName === 'rippling' ? 'Rippling' : atsName === 'oracle'
    ? target.startsWith('egud.') ? 'AutoZone' : 'International Paper'
    : atsName === 'dayforce' ? 'Bristol Bay Native Corporation'
      : isIcims ? target.split('|')[1] ?? icimsTarget.replace(/^careers-/i, '').split('.')[0]
        : atsName === 'neogov' ? target.split('|')[1] ?? boardTarget.split('/')[1] ?? target
          : isNewDirectAts ? target.split('|')[1] ?? boardTarget.split('/')[0].split('.')[0] : target;
  const sourceName = target.split('|')[1] ?? defaultName;
  return {
    id: -(index + 1),
    ats,
    slug: isWorkday ? boardTarget.replace(/^https?:\/\//, '') : isIcims || isNewDirectAts || isManual || target.includes('|') ? boardTarget : target,
    name: isWorkday ? target.split('|')[1] ?? boardTarget.replace(/^https?:\/\/([^.]+).*/, '$1') : sourceName,
    industry: null, company_size: null, hq_state: null,
    careers_url: isManual ? boardTarget
      : isWorkday ? boardTarget
      : atsName === 'bamboohr' ? `https://${boardTarget}.bamboohr.com/careers/list`
      : atsName === 'paylocity' ? `https://recruiting.paylocity.com/Recruiting/Jobs/All/${boardTarget}`
          : atsName === 'rippling' ? boardTarget.startsWith('ats.rippling.com/')
            ? `https://${boardTarget}/jobs`
            : `https://${boardTarget}.rippling-ats.com/jobs`
            : atsName === 'adp-myjobs' ? `https://myjobs.adp.com/${boardTarget}/cx` : null,
    black_owned: false, ownership_status: 'Not researched', ownership_source: null,
    last_searched_at: null, last_resolve_at: null, active: true,
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const contactsMode = args.includes('--contacts');
  const specs = args.filter((arg) => arg !== '--contacts');
  if (!specs.length) {
    console.error('usage: npx tsx scripts/check-board.ts [--contacts] <ats>:<slug|url> [...]');
    process.exitCode = 2;
    return;
  }
  let hardFailures = 0;
  const contactSamples: ContactSample[] = [];
  const contactCounts = { jobs: 0, applyDirect: 0, contactEmail: 0, contactName: 0, reportsTo: 0 };
  for (const [index, spec] of specs.entries()) {
    const employer = employerFor(spec, index);
    const isNewDirectAts = ['adp', 'adp-myjobs', 'bamboohr', 'paylocity', 'rippling', 'ukg', 'taleo', 'successfactors', 'neogov'].includes(employer.ats);
    const started = Date.now();
    const result = await fetchBoard(employer);
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    if (!result.ok) {
      if (!result.retryable) hardFailures += 1;
      console.log(`FAIL ${spec}  ${result.error}${result.retryable ? '  (retryable: not counted against the board)' : ''}  ${seconds}s`);
      continue;
    }
    if (contactsMode) {
      const extracted = result.jobs.map((job): ContactSample => {
        const contacts = extractContacts({
          title: job.title,
          company: job.company,
          description: job.descriptionText ?? '',
          descriptionHtml: job.descriptionHtml,
          department: job.department,
          category: classifyCategory(job.title, job.descriptionText ?? ''),
        });
        return { board: spec, title: job.title, ...contacts };
      });
      contactCounts.jobs += extracted.length;
      contactCounts.applyDirect += extracted.filter((sample) => sample.applyDirect).length;
      contactCounts.contactEmail += extracted.filter((sample) => sample.contactEmail).length;
      contactCounts.contactName += extracted.filter((sample) => sample.contactName).length;
      contactCounts.reportsTo += extracted.filter((sample) => sample.reportsTo).length;
      contactSamples.push(...extracted);
      console.log(
        `ok   ${spec}  listed=${result.totalListed} uniqueRead=${result.uniqueRead ?? result.jobs.length} ` +
        `descriptions=${result.jobs.filter((job) => job.descriptionText?.trim()).length} ` +
        `applyDirect=${extracted.filter((sample) => sample.applyDirect).length} ` +
        `contactEmail=${extracted.filter((sample) => sample.contactEmail).length} ` +
        `contactName=${extracted.filter((sample) => sample.contactName).length} ` +
        `reportsTo=${extracted.filter((sample) => sample.reportsTo).length} truncated=${result.truncated === true}`,
      );
      continue;
    }
    const withSalary = result.jobs.filter((job) => job.salary?.min).length;
    const dated = result.jobs.filter((job) => job.postedAt).length;
    const withDescription = result.jobs.filter((job) => job.descriptionText?.trim()).length;
    console.log(
      `ok   ${spec}  listed=${result.totalListed} uniqueRead=${result.uniqueRead ?? result.jobs.length} matches=${result.jobs.length} withDescription=${withDescription} withSalary=${withSalary} dated=${dated} truncated=${result.truncated === true}  ${seconds}s`,
    );
    const projectEvidenceJobs = result.jobs.filter((job) => needsProjectEvidence(job.title));
    console.log(`       description-gated title variants=${projectEvidenceJobs.length}`);
    for (const job of projectEvidenceJobs) {
      const passed = PROJECT_RESPONSIBILITY.test(job.descriptionText ?? '');
      console.log(`       variant ${job.title} | descriptionGate=${passed ? 'passed' : 'failed'} | descriptionLength=${job.descriptionText?.length ?? 0}`);
    }
    const procurementJobs = result.jobs.filter((job) => titleFamily(job.title) === 'Procurement / Supply Chain');
    console.log(`       procurement/supply-chain titles=${procurementJobs.length}`);
    for (const job of procurementJobs) {
      const evaluation = evaluateRawDetailed(job, employer);
      const bucket = evaluation.job?.bucket ?? 'excluded';
      const bucketReason = evaluation.job ? evaluation.job.bucketReason : evaluation.reason;
      const category = classifyCategory(job.title, job.descriptionText ?? '');
      console.log(`       procurement ${job.title} | category=${category} | bucket=${bucket} | reason=${bucketReason}`);
    }
    const pmJobs = result.jobs.filter((job) => /\b(project|program|portfolio|pmo|operations manager)\b/i.test(job.title));
    console.log(`       PM jobs=${pmJobs.length}`);
    for (const job of pmJobs) {
      const verdict = evaluateLocation({
        locations: job.locations,
        workplaceType: job.workplaceType,
        isRemote: job.isRemote,
        description: job.descriptionText,
        title: job.title,
      });
      console.log(`       PM ${job.title} | ${job.locations.join('; ') || 'location not listed'} | remote=${verdict.remote} ca=${verdict.ca} | ${job.applyUrl}`);
    }
    for (const job of result.jobs.slice(0, isNewDirectAts ? 2 : 3)) {
      const verdict = evaluateLocation({
        locations: job.locations,
        workplaceType: job.workplaceType,
        isRemote: job.isRemote,
        description: job.descriptionText,
        title: job.title,
      });
      if (employer.ats === 'icims') {
        console.log(`       sample ${JSON.stringify({
          title: job.title,
          postedAt: job.postedAt,
          workplaceType: job.workplaceType,
          isRemote: job.isRemote,
          locationVerdict: { remote: verdict.remote, ca: verdict.ca },
          locations: job.locations,
          restrictions: job.restrictions ?? [],
          descriptionLength: job.descriptionText?.length ?? 0,
          salary: job.salary ? {
            min: job.salary.min,
            max: job.salary.max,
            interval: job.salary.interval,
            hourlyRate: job.salary.hourlyRate,
          } : null,
          applyUrl: job.applyUrl,
        })}`);
      } else if (isNewDirectAts) {
        console.log(`       sample ${JSON.stringify({
          title: job.title,
          postedAt: job.postedAt,
          workplaceType: job.workplaceType,
          isRemote: job.isRemote,
          locationVerdict: { remote: verdict.remote, ca: verdict.ca },
          locations: job.locations,
          salary: job.salary ? {
            min: job.salary.min,
            max: job.salary.max,
            interval: job.salary.interval,
            hourlyRate: job.salary.hourlyRate,
          } : null,
          descriptionLength: job.descriptionText?.length ?? 0,
          description: (job.descriptionText ?? '').slice(0, 150),
          applyUrl: job.applyUrl,
        })}`);
      } else {
        console.log(`       ${job.title} | ${job.locations.join('; ').slice(0, 50)} | ${job.postedAt ?? 'no date'} | ${job.applyUrl}`);
      }
    }
  }
  if (contactsMode) {
    console.log(
      `TOTAL jobs=${contactCounts.jobs} applyDirect=${contactCounts.applyDirect} ` +
      `contactEmail=${contactCounts.contactEmail} contactName=${contactCounts.contactName} reportsTo=${contactCounts.reportsTo}`,
    );
    const withContacts = contactSamples.filter((sample) => sample.applyDirect || sample.contactEmail || sample.contactName || sample.reportsTo);
    const samples = [...withContacts, ...contactSamples.filter((sample) => !withContacts.includes(sample))].slice(0, 10);
    console.log('SAMPLES board | title | applyDirect | contactName | contactTitle | contactEmail | reportsTo | department | likelyManager');
    for (const sample of samples) {
      console.log([
        sample.board,
        sample.title,
        String(sample.applyDirect),
        sample.contactName ?? '',
        sample.contactTitle ?? '',
        sample.contactEmail ?? '',
        sample.reportsTo ?? '',
        sample.department ?? '',
        `${sample.likelyManagerTitle} (${sample.likelyManagerBasis})`,
      ].join(' | '));
    }
  }
  if (hardFailures) process.exitCode = 1;
}

void main();
