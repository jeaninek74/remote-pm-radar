import { matchLocalArea } from '../server/engine/local-area';
import { evaluateRawDetailed } from '../server/engine/ingest';
import { isLocationBlocked, isPayOnlyBlocker } from '../client/src/lib';
import type { EmployerRow, RawJob } from '../server/engine/types';

let failures = 0;

function check(label: string, passed: boolean): void {
  console.log(`${passed ? 'PASS' : 'FAIL'} ${label}`);
  if (!passed) failures += 1;
}

function checkMatch(label: string, location: string, expectedPlace?: string): void {
  const match = matchLocalArea([location]);
  const passed = expectedPlace
    ? match?.place === expectedPlace
    : match === null;
  console.log(`${passed ? 'PASS' : 'FAIL'} ${label}${match ? ` → ${match.place} (${match.miles} mi)` : ''}`);
  if (!passed) failures += 1;
}

checkMatch('Temecula CA', 'Temecula, CA', 'Temecula');
checkMatch('Murrieta California', 'Murrieta, California', 'Murrieta');
checkMatch('Calif abbreviation', 'Temecula, Calif.', 'Temecula');
checkMatch('Workday US-CA-Irvine', 'US-CA-Irvine', 'Irvine');
checkMatch('Irvine ZIP uses centroid', 'Irvine, CA 92618', 'Irvine');
checkMatch('Lake Elsinore ZIP', '92530', 'ZIP 92530');
checkMatch('Lake Elsinore CA rounds to zero', 'Lake Elsinore, CA', 'Lake Elsinore');
checkMatch('Riverside County does not match city', 'Riverside County, CA');
checkMatch('Lake Forest IL', 'Lake Forest, IL');
checkMatch('Corona NY', 'Corona, NY');
checkMatch('San Diego outside radius', 'San Diego, CA');
checkMatch('Los Angeles outside radius', 'Los Angeles, CA');
checkMatch('Duplicate Burbank place name', 'Burbank, CA');
checkMatch('Palm Springs outside radius', 'Palm Springs, CA');
checkMatch('Ontario Canada', 'Ontario, ON, Canada');
checkMatch('Remote', 'Remote');
const nearBurbank = matchLocalArea(['Burbank, CA'], {
  label: 'Burbank, CA',
  lat: 34.1808,
  lon: -118.309,
  radiusMiles: 30,
});
if (nearBurbank !== null) {
  console.log('FAIL ambiguous Burbank name should be ignored');
  failures += 1;
} else {
  console.log('PASS ambiguous Burbank name is ignored');
}
const nearest = matchLocalArea(['Temecula, CA', 'Murrieta, CA']);
if (nearest?.place !== 'Murrieta') {
  console.log(`FAIL nearest location match: expected Murrieta, got ${nearest?.place ?? 'no match'}`);
  failures += 1;
} else {
  console.log(`PASS nearest location match → ${nearest.place} (${nearest.miles} mi)`);
}

const lakeElsinore = matchLocalArea(['Lake Elsinore, CA']);
if (lakeElsinore?.miles !== 0) {
  console.log(`FAIL Lake Elsinore rounds to zero: expected 0, got ${lakeElsinore?.miles ?? 'no match'}`);
  failures += 1;
}

const employer: EmployerRow = {
  id: 1,
  slug: 'local-check',
  ats: 'workday',
  name: 'Local Check Employer',
  industry: 'Technology',
  company_size: 'Large',
  hq_state: 'CA',
  careers_url: 'https://example.wd1.myworkdayjobs.com/careers',
  black_owned: false,
  ownership_status: 'Not researched',
  ownership_source: null,
  last_searched_at: null,
  last_resolve_at: null,
  active: true,
};

function rawJob(overrides: Partial<RawJob> = {}): RawJob {
  return {
    source: 'workday:local-check',
    ats: 'workday',
    externalId: 'local-check-1',
    company: employer.name,
    title: 'Technical Project Manager',
    locations: ['Temecula, CA'],
    workplaceType: 'onsite',
    isRemote: false,
    descriptionText: 'Leads project delivery and cross-functional initiatives.',
    applyUrl: 'https://example.wd1.myworkdayjobs.com/careers/job/local-check',
    linkType: 'employer',
    postedAt: new Date().toISOString().slice(0, 10),
    postedConfidence: 'confirmed',
    ...overrides,
  };
}

function checkEvaluation(label: string, raw: RawJob, expectedBucket: string | null): void {
  const result = evaluateRawDetailed(raw, employer);
  const passed = expectedBucket === null
    ? result.job === null
    : result.job?.bucket === expectedBucket;
  console.log(`${passed ? 'PASS' : 'FAIL'} ${label}${result.job ? ` → ${result.job.bucket}` : result.reason ? ` → dropped: ${result.reason}` : ''}`);
  if (!passed) failures += 1;
}

const onsiteNoSalary = evaluateRawDetailed(rawJob(), employer);
checkEvaluation('on-site Temecula PM with confirmed date and no salary', rawJob(), 'local');
if (onsiteNoSalary.job && (
  onsiteNoSalary.job.salaryMin !== null
  || onsiteNoSalary.job.caEligibility !== 'confirmed'
  || !onsiteNoSalary.job.remoteStatus.startsWith('On-site · Temecula, CA (')
  || !onsiteNoSalary.job.bucketReason.startsWith('Nearby on-site/hybrid — On-site within')
)) {
  console.log('FAIL local on-site display fields');
  failures += 1;
} else if (onsiteNoSalary.job) {
  console.log('PASS local on-site place, distance, and CA fields');
}
const unspecifiedLocal = evaluateRawDetailed(rawJob({
  externalId: 'local-check-unknown',
  workplaceType: null,
  isRemote: null,
}), employer);
checkEvaluation('local posting with unstated arrangement', rawJob({
  externalId: 'local-check-unknown',
  workplaceType: null,
  isRemote: null,
}), 'local');
if (!unspecifiedLocal.job?.remoteStatus.startsWith('On-site or hybrid (not stated) ·')) {
  console.log('FAIL local unknown arrangement display');
  failures += 1;
} else {
  console.log('PASS local unknown arrangement display');
}

const fullyRemoteNearby = evaluateRawDetailed(rawJob({
  externalId: 'local-check-fully-remote',
  locations: ['Temecula, CA'],
  workplaceType: null,
  isRemote: null,
  descriptionText: 'This is a fully remote role.',
}), employer);
check('fully remote Temecula role stays out of the local bucket', fullyRemoteNearby.job?.bucket !== 'local');

const remoteAfterPriorNegation = evaluateRawDetailed(rawJob({
  externalId: 'local-check-remote-after-prior-negation',
  locations: ['Irvine, CA'],
  workplaceType: null,
  isRemote: null,
  descriptionText: 'Travel is not required. This fully remote position supports our team.',
}), employer);
check('prior-sentence negation does not block fully remote Irvine', remoteAfterPriorNegation.job?.bucket !== 'local');

checkEvaluation('negated fully remote with office days in Irvine remains local', rawJob({
  externalId: 'local-check-not-fully-remote-office',
  title: 'Program Manager',
  locations: ['Irvine, CA'],
  workplaceType: null,
  isRemote: null,
  descriptionText: 'This role is not fully remote; 3 days in office.',
}), 'local');

checkEvaluation('negated fully remote with hybrid location remains local', rawJob({
  externalId: 'local-check-not-fully-remote-hybrid-location',
  title: 'Program Manager',
  locations: ['Irvine, CA (Hybrid)'],
  workplaceType: null,
  isRemote: null,
  descriptionText: 'This position is not fully remote.',
}), 'local');

checkEvaluation('hybrid role with three office days in Irvine remains local', rawJob({
  externalId: 'local-check-hybrid-office',
  title: 'Program Manager',
  locations: ['Irvine, CA'],
  workplaceType: 'hybrid',
  descriptionText: 'Hybrid, 3 days in office in Irvine.',
}), 'local');

checkEvaluation('hybrid Irvine at $80K enters local bucket', rawJob({
  externalId: 'local-check-2',
  title: 'Program Manager',
  locations: ['Irvine, CA'],
  workplaceType: 'hybrid',
  salary: {
    min: 80_000,
    max: 80_000,
    interval: 'year',
    hourlyRate: null,
    isOTE: false,
    evidence: '$80,000 per year',
  },
}), 'local');
const localOte = evaluateRawDetailed(rawJob({
  externalId: 'local-check-ote',
  title: 'Program Manager',
  salary: {
    min: 100_000,
    max: 200_000,
    interval: 'year',
    hourlyRate: null,
    isOTE: true,
    evidence: '$100,000–$200,000 OTE',
  },
}), employer);
checkEvaluation('local OTE role remains in the local bucket', rawJob({
  externalId: 'local-check-ote',
  title: 'Program Manager',
  salary: {
    min: 100_000,
    max: 200_000,
    interval: 'year',
    hourlyRate: null,
    isOTE: true,
    evidence: '$100,000–$200,000 OTE',
  },
}), 'local');
if (localOte.job?.salaryMin !== 100_000 || localOte.job.salaryMax !== 200_000) {
  console.log('FAIL local OTE salary values remain available');
  failures += 1;
} else {
  console.log('PASS local OTE salary values remain available');
}
checkEvaluation('remote Irvine remains in remote Pay not published bucket', rawJob({
  externalId: 'local-check-3',
  locations: ['Irvine, CA'],
  workplaceType: 'remote',
  isRemote: true,
}), 'unsalaried');
checkEvaluation('on-site Austin remains dropped', rawJob({
  externalId: 'local-check-4',
  locations: ['Austin, TX'],
  workplaceType: 'onsite',
}), null);
const oldLocal = evaluateRawDetailed(rawJob({
  externalId: 'local-check-5',
  postedAt: new Date(Date.now() - 20 * 86_400_000).toISOString().slice(0, 10),
}), employer);
checkEvaluation('20-day-old local posting is archived', rawJob({
  externalId: 'local-check-5',
  postedAt: new Date(Date.now() - 20 * 86_400_000).toISOString().slice(0, 10),
}), 'archived');
if (!oldLocal.job?.bucketReason.startsWith('Nearby on-site/hybrid — ')) {
  console.log('FAIL archived local reason has local marker');
  failures += 1;
} else {
  console.log('PASS archived local reason has local marker');
}
const undatedLocal = evaluateRawDetailed(rawJob({
  externalId: 'local-check-6',
  postedAt: null,
}), employer);
checkEvaluation('local posting without a date is queued', rawJob({
  externalId: 'local-check-6',
  postedAt: null,
}), 'queue');
if (!undatedLocal.job?.bucketReason.startsWith('Nearby on-site/hybrid — ')) {
  console.log('FAIL queued local reason has local marker');
  failures += 1;
} else {
  console.log('PASS queued local reason has local marker');
}
check(
  'local queue reasons are hidden from remote fallback',
  isLocationBlocked({ bucketReason: undatedLocal.job?.bucketReason ?? '' }),
);
check(
  'local queue reasons cannot enter the pay-not-published tab',
  !isPayOnlyBlocker({
    salaryMin: null,
    bucketReason: 'Nearby on-site/hybrid — No salary published on the employer posting.',
  }),
);

if (failures) throw new Error(`${failures} local-area check(s) failed`);
