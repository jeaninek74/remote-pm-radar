import { parseNeogovFeed } from '../server/engine/neogov';
import { bamboohrWorkplaceType } from '../server/engine/bamboohr';
import { detect, namesAgree, neogovVerbiageMatches, resolveBoard } from '../server/engine/resolve';

let failures = 0;

function check(label: string, condition: boolean): void {
  if (condition) {
    console.log(`PASS ${label}`);
  } else {
    failures += 1;
    console.error(`FAIL ${label}`);
  }
}

async function main(): Promise<void> {
  const workday = detect(
    '<a href="https://cigna.wd5.myworkdayjobs.com/cignacareers">Search jobs</a>',
    'https://employer.example/careers',
  );
  check('detect Workday URL', workday.kind === 'board' && workday.ats === 'workday' && workday.slug === 'cigna/cignacareers');

  const greenhouse = detect(
    '<a href="https://boards.greenhouse.io/stripe">Open roles</a>',
    'https://employer.example/careers',
  );
  check('detect Greenhouse URL', greenhouse.kind === 'board' && greenhouse.ats === 'greenhouse' && greenhouse.slug === 'stripe');

  const icims = detect('<iframe src="https://careers-peraton.icims.com/jobs/search"></iframe>', 'https://employer.example/jobs');
  check('detect iCIMS host in HTML', icims.kind === 'board' && icims.ats === 'icims' && icims.slug === 'careers-peraton.icims.com');

  const icimsFinal = detect('<main>Current openings</main>', 'https://careers-peraton.icims.com/jobs/search');
  check('detect iCIMS host in final URL', icimsFinal.kind === 'board' && icimsFinal.ats === 'icims' && icimsFinal.slug === 'careers-peraton.icims.com');

  const icimsSharedHost = detect('<script src="https://cdn.icims.com/widget.js"></script>', 'https://employer.example/jobs');
  check('ignore shared iCIMS CDN host', icimsSharedHost.kind === 'none');

  const ukg = detect(
    '<a href="https://recruiting.ultipro.com/FRA1012FRANK/JobBoard/e51857cc-39da-44b8-a30e-839c982ff791">Careers</a>',
    'https://employer.example/careers',
  );
  check(
    'detect UKG board URL',
    ukg.kind === 'board' && ukg.ats === 'ukg'
      && ukg.slug === 'recruiting.ultipro.com/FRA1012FRANK/e51857cc-39da-44b8-a30e-839c982ff791',
  );
  const ukgFinal = detect('', 'https://recruiting2.ultipro.com/CKE1000CKER/JobBoard/8d7aeff6-90f7-47bf-9f70-771c5260877f');
  check('detect UKG board in final URL', ukgFinal.kind === 'board' && ukgFinal.ats === 'ukg');
  const ukgRecPro = detect(
    '<a href="https://myifmc.rec.pro.ukg.net/SAB1501STIL/JobBoard/d5ed6a45-132e-4635-96d6-65377be649b1">Jobs</a>',
    'https://employer.example/careers',
  );
  check('detect UKG rec.pro host in a link',
    ukgRecPro.kind === 'board' && ukgRecPro.ats === 'ukg'
      && ukgRecPro.slug === 'myifmc.rec.pro.ukg.net/SAB1501STIL/d5ed6a45-132e-4635-96d6-65377be649b1');
  const adpIframe = detect(
    '<iframe src="https://workforcenow.adp.com/mascsr/default/mdf/recruitment/recruitment.html?ccId=19000101_000001&amp;cid=856f0547-6210-4057-add7-4ef48d092619"></iframe>',
    'https://employer.example/careers',
  );
  check('detect ADP Workforce Now CID from an encoded iframe URL',
    adpIframe.kind === 'board' && adpIframe.ats === 'adp'
      && adpIframe.slug === '856f0547-6210-4057-add7-4ef48d092619');
  const adpMyJobs = detect('', 'https://myjobs.adp.com/wwtexternalcareersite/cx');
  check('detect ADP MyJobs site', adpMyJobs.kind === 'board' && adpMyJobs.ats === 'adp-myjobs' && adpMyJobs.slug === 'wwtexternalcareersite');
  for (const segment of ['public', 'api', 'static', 'assets', 'cx']) {
    const reserved = detect('', `https://myjobs.adp.com/${segment}/staffing/v1/career-site`);
    check(`ignore reserved ADP MyJobs path ${segment}`, reserved.kind !== 'board' || reserved.ats !== 'adp-myjobs');
  }
  const greenhousePreferred = detect(
    '<a href="https://powersandsons.bamboohr.com/careers/list">BambooHR</a><a href="https://boards.greenhouse.io/acme">Greenhouse</a>',
    'https://employer.example/careers',
  );
  check('preserve Greenhouse precedence over BambooHR link',
    greenhousePreferred.kind === 'board' && greenhousePreferred.ats === 'greenhouse' && greenhousePreferred.slug === 'acme');
  const greenhouseWithRippling = detect(
    '<a href="https://bithgroup-technologies.rippling-ats.com/jobs">Rippling</a><a href="https://boards.greenhouse.io/acme">Greenhouse</a>',
    'https://employer.example/careers',
  );
  check('preserve Greenhouse precedence over Rippling link',
    greenhouseWithRippling.kind === 'board' && greenhouseWithRippling.ats === 'greenhouse' && greenhouseWithRippling.slug === 'acme');
  const bamboohr = detect('', 'https://powersandsons.bamboohr.com/careers/list');
  check('detect BambooHR tenant', bamboohr.kind === 'board' && bamboohr.ats === 'bamboohr' && bamboohr.slug === 'powersandsons');
  const bambooRemote = bamboohrWorkplaceType('1', false);
  check('map BambooHR location type 1 to remote', bambooRemote.workplaceType === 'remote' && bambooRemote.isRemote === true);
  const bambooHybrid = bamboohrWorkplaceType('2', true);
  check('map BambooHR location type 2 to hybrid, not remote',
    bambooHybrid.workplaceType === 'hybrid' && bambooHybrid.isRemote !== true);
  const bambooOnsite = bamboohrWorkplaceType('0', true);
  check('map BambooHR location type 0 to onsite, not remote',
    bambooOnsite.workplaceType === 'onsite' && bambooOnsite.isRemote !== true);
  const paylocity = detect('', 'https://recruiting.paylocity.com/Recruiting/Jobs/All/14bb98e5-6efc-4bd8-b6d7-b899ea185e15/Systems-Application-Technologies-Inc');
  check('detect Paylocity company GUID', paylocity.kind === 'board' && paylocity.ats === 'paylocity' && paylocity.slug === '14bb98e5-6efc-4bd8-b6d7-b899ea185e15');
  const ripplingSubdomain = detect('', 'https://bithgroup-technologies.rippling-ats.com/jobs');
  check('detect Rippling ATS subdomain', ripplingSubdomain.kind === 'board' && ripplingSubdomain.ats === 'rippling' && ripplingSubdomain.slug === 'bithgroup-technologies');
  const ripplingHost = detect('', 'https://ats.rippling.com/acme/jobs');
  check('detect Rippling ATS host', ripplingHost.kind === 'board' && ripplingHost.ats === 'rippling' && ripplingHost.slug === 'ats.rippling.com/acme');

  const ukgSubstring = detect('<main>ukgtools helps teams hire</main>', 'https://employer.example/careers');
  check('do not flag a UKG substring as an ATS signature', ukgSubstring.kind === 'none');

  const taleo = detect(
    '<a href="https://hdr.taleo.net/careersection/ex/jobsearch.ftl?lang=en">Careers</a>',
    'https://employer.example/careers',
  );
  check('detect Taleo board URL', taleo.kind === 'board' && taleo.ats === 'taleo' && taleo.slug === 'hdr.taleo.net/ex');
  const taleoPreferred = detect(
    '<a href="https://towson.taleo.net/careersection/in/jobsearch.ftl">Internal</a><a href="https://towson.taleo.net/careersection/ex/jobsearch.ftl">External</a>',
    'https://employer.example/careers',
  );
  check('prefer an external Taleo section', taleoPreferred.kind === 'board' && taleoPreferred.slug === 'towson.taleo.net/ex');

  const successFactors = detect(
    '<a href="https://career4.successfactors.com?company=HALprod">Careers</a>',
    'https://employer.example/careers',
  );
  check(
    'detect SuccessFactors RMK company link',
    successFactors.kind === 'board' && successFactors.ats === 'successfactors'
      && successFactors.successFactors?.company === 'HALprod',
  );

  const neogovHtml = detect(
    '<a href="https://www.schooljobs.com/careers/hawaiiedu/jobs/12345">Open positions</a>',
    'https://employer.example/careers',
  );
  check(
    'detect NEOGOV agency in HTML',
    neogovHtml.kind === 'board' && neogovHtml.ats === 'neogov'
      && neogovHtml.slug === 'www.schooljobs.com/hawaiiedu',
  );
  const neogovFinal = detect('', 'https://www.governmentjobs.com/careers/lccc/jobs/5543608-0');
  check(
    'detect NEOGOV agency in final URL',
    neogovFinal.kind === 'board' && neogovFinal.ats === 'neogov'
      && neogovFinal.slug === 'www.governmentjobs.com/lccc',
  );
  const neogovHome = detect('', 'https://www.governmentjobs.com/careers/home');
  check('keep NEOGOV home URL unreadable', neogovHome.kind === 'unreadable' && neogovHome.platform === 'NEOGOV');
  check(
    'NEOGOV verbiage matches a contiguous agency name',
    neogovVerbiageMatches('Lehigh Carbon Community College', 'Find current opportunities at Lehigh Carbon Community College.'),
  );
  check(
    'NEOGOV verbiage does not match separated employer tokens',
    !neogovVerbiageMatches('Lehigh Valley Hospital', 'The Lehigh Valley has many hospital partners.'),
  );
  const mixedNeogovFeed = parseNeogovFeed(
    '<rss><channel>'
      + '<item><title>Missing job ID</title><link>https://example.com/jobs/1</link></item>'
      + '<item><title>Valid role</title><link>https://example.com/jobs/2</link><joblisting:jobId>2</joblisting:jobId></item>'
      + '<item><title>Missing link</title><joblisting:jobId>3</joblisting:jobId></item>'
      + '</channel></rss>',
  );
  check(
    'NEOGOV feed skips malformed items',
    mixedNeogovFeed.length === 1 && mixedNeogovFeed[0].title === 'Valid role',
  );
  let rejectedNonRssNeogovResponse = false;
  try {
    parseNeogovFeed('<html>blocked</html>');
  } catch {
    rejectedNonRssNeogovResponse = true;
  }
  check('NEOGOV feed rejects non-RSS response', rejectedNonRssNeogovResponse);

  const phenom = detect('<script src="https://careers.phenompeople.com/widget.js"></script>', 'https://employer.example/jobs');
  check('detect Phenom signature', phenom.kind === 'unreadable' && phenom.platform === 'Phenom');
  const phenomBoard = detect(
    '<title>Careers at Acme Corp</title><script>phApp.phAppConfig={"widgetApiEndpoint":"https://jobs.acme.com/widgets","refNum":"ACMEUS","locale":"en_us","siteType":"external","baseUrl":"https://jobs.acme.com/us/en/","pageName":"home"};</script>',
    'https://jobs.acme.com/us/en',
  );
  check('detect configured Phenom board', phenomBoard.kind === 'board'
    && phenomBoard.ats === 'phenom' && phenomBoard.slug === 'jobs.acme.com/us/en');

  const oracle = detect(
    '<a href="https://egud.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1/requisitions">Careers</a>',
    'https://employer.example/careers',
  );
  check('detect Oracle site number', oracle.kind === 'board' && oracle.ats === 'oracle' && oracle.slug === 'egud.fa.us2.oraclecloud.com/CX_1');

  check('detect no board or portal signature', detect('<main>Current openings</main>', 'https://employer.example/jobs').kind === 'none');

  const nameCases: [string, string, boolean][] = [
    ['Rush University Medical Center', 'rush', false],
    ['Inova Health Care Services', 'inova', false],
    ['Loyola University of Chicago', 'Loyola Marymount', false],
    ['OneUnited Bank', 'OneUnited Bank', true],
    ['World Wide Technology', 'WWT', false],
    ['Carver Bancorp Inc. (Carver Federal Savings Bank)', 'Carver Federal Savings Bank', true],
    ['Thompson Hospitality', 'Thompson Hospitality Corporation', true],
    ['Snorkel AI', 'Snorkel', true],
    ['CFA Institute', 'cfa', false],
    ['Trinity Health-Michigan', 'trinity', false],
    ['Stripe', 'Stripe, Inc.', true],
    ['Act 1 Group', 'ActOne Group', false],
  ];

  for (const [company, boardName, expected] of nameCases) {
    check(`namesAgree ${company} | ${boardName} = ${expected}`, namesAgree(company, boardName) === expected);
  }

  if (failures) throw new Error(`${failures} resolver unit check(s) failed`);

  const liveChecks: [string, string][] = [
    ['Accenture', 'https://www.accenture.com/us-en/careers'],
    ['Guidehouse', 'https://careers.guidehouse.com/'],
    ['Protiviti', 'https://www.protiviti.com/us-en/careers'],
    ['Viable Engineering Solutions', 'https://workforcenow.adp.com/mascsr/default/mdf/recruitment/recruitment.html?cid=f235e091-e446-4050-a9fd-156e35c53a12&ccId=19000101_000001&lang=en_US'],
    ['AutoZone', 'https://egud.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1/requisitions?mode=location'],
    ['PwC', 'https://www.pwc.com/us/en/careers.html'],
    ['Mayo Clinic', 'https://www.mayoclinic.org/careers'],
  ];

  for (const [name, url] of liveChecks) {
    const result = await resolveBoard(name, url, Date.now() + 20_000);
    console.log(`[live] ${name} ${url} -> ${JSON.stringify(result)}`);
  }

  const mismatchedSuccessFactors = await resolveBoard(
    'Definitely Unrelated Employer',
    'https://jobs.halliburton.com/',
    Date.now() + 30_000,
  );
  check(
    'reject SuccessFactors feed with mismatched g:employer',
    mismatchedSuccessFactors.kind === 'unknown'
      && mismatchedSuccessFactors.reason === 'SuccessFactors board name did not match employer',
  );
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
