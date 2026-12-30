import { isPmTitle, isRoleTitle, needsProjectEvidence, titleFamilies, titleFamily } from '../server/engine/titles';
import { MASTER_PROMPT_NONTECHNICAL_TITLES, MASTER_PROMPT_TECHNICAL_TITLES } from '../server/engine/roles/families/project-management';

/** The master-prompt title lists live in the role family so they are also searched verbatim. */
const NONTECH = MASTER_PROMPT_NONTECHNICAL_TITLES;

const TECHNICAL = MASTER_PROMPT_TECHNICAL_TITLES;

const misses = NONTECH.filter((title) => !isPmTitle(title));
const techMisses = TECHNICAL.filter((title) => !isPmTitle(title));

console.log(`nontechnical recognised: ${NONTECH.length - misses.length}/${NONTECH.length}`);
if (misses.length) console.log('  MISSED:', misses.join(' | '));
console.log(`technical recognised: ${TECHNICAL.length - techMisses.length}/${TECHNICAL.length}`);
if (techMisses.length) console.log('  MISSED:', techMisses.join(' | '));

// Non-PM roles must stay out.
const mustReject = [
  'Software Engineer', 'Registered Nurse', 'Account Executive', 'Data Scientist',
  'Product Manager', 'Office Manager', 'Account Manager', 'Sales Manager', 'Engineering Manager',
  'Customer Success Manager', 'General Manager', 'Quality Manager', 'Release Engineer', 'Medical Scheduler',
  'Talent Acquisition Manager', 'Media Buyer', 'Customer Acquisition Manager', 'Assistant Buyer',
  'Sourcer', 'Technical Sourcer', 'Mergers and Acquisitions Manager', "Buyer's Agent",
  'Talent Sourcing Specialist', 'Contract Data Analyst', 'Contract Business Analyst',
  'Contract Marketing Coordinator', 'Director of Talent Sourcing', 'Manager, Talent Sourcing',
  'Director, Contracts & Senior Commercial Counsel', 'Senior Counsel, Commercial Contracts',
  'Director, Contracts & Associate General Counsel',
  'Lead Sales Operations Specialist', 'Senior Manager Sales Operations', 'Director of Sales Operations',
  'Revenue Operations Lead (Compensation)', 'Head of GTM Operations', 'Design Operations Manager',
  'Payroll & Benefits Operations Manager', 'People Operations Manager', 'People & Talent Operations Manager',
  'Manager Privacy Operations', 'Product Operations Manager', 'Client Operations Lead',
  'Senior Web Operations Manager', 'Senior Manager, Public Sector Compliance Operations',
  'IT & Compliance Operations Lead', 'Marketing Operations Manager', 'Loan Funding & Servicing Operations Lead',
  'Procurement Specialist', 'Sr. Analyst, Customer Supply Chain Solutions', 'Buyer, Trading Cards',
  'Senior Product Marketing Manager, Sourcing', 'Account Manager, Supply Chain ESG',
  'Director, Government Contracts', 'Budgets and Contracts Manager', 'R&D Contracts Administrator',
  'Science Portfolio Coordinator', 'CRE Portfolio Manager - Affordable Housing',
  'Program Controller - Construction Management', 'Senior Director, Program Evaluation',
  'Work From Home - Client Onboarding Specialist', 'Virtual - Client Portfolio Specialist',
  'Operations Supervisor Night', '1st Shift Warehouse Operations Supervisor',
  'Sales and Operations Management Trainee', 'Director, Power Delivery',
  'Senior Business Intelligence Manager, Operations', 'Sr. Manager, Service Strategy & Operations Analytics',
  'Working Student (m/f/d) Data Management & International Project Support',
  'Technical Program Management Support',
];
const wrong = mustReject.filter((title) => isPmTitle(title));
console.log(`correctly rejected: ${mustReject.length - wrong.length}/${mustReject.length}`);
if (wrong.length) console.log('  WRONGLY ACCEPTED:', wrong.join(' | '));

const mustAcceptTitles = [
  'Senior Program Manager', 'Project Manager, Legal Operations',
  'Operations Manager, Office of General Counsel',
  "Program Manager, General Counsel's Office",
  'Procurement Project Manager', 'Vendor Management Program Manager',
  'Contract Management Program Manager', 'Supply Chain Project Manager',
  'Project Manager – Power Delivery Engineering',
  'Director, Technical Program Management', 'Manager, PMO',
];
const missedMustAcceptTitles = mustAcceptTitles.filter((title) => !isRoleTitle(title));
console.log(`required titles accepted: ${mustAcceptTitles.length - missedMustAcceptTitles.length}/${mustAcceptTitles.length}`);
if (missedMustAcceptTitles.length) console.log('  MISSED:', missedMustAcceptTitles.join(' | '));

const projectEvidenceTitles = [
  'Chief of Staff', 'Business Operations Manager', 'Director, Business Operations',
  'Strategy and Operations Manager', 'Strategy & Operations Lead', 'Manager, Strategy & Operations',
  'Operations Manager', 'Senior Operations Manager', 'Director of Operations', 'Head of Operations',
  'VP of Operations', 'Engagement Manager', 'Initiative Lead', 'Launch Manager', 'Rollout Manager',
  'Transition Manager', 'Workstream Lead', 'Project Executive', 'Scrum Master', 'Agile Coach',
  'Release Train Engineer', 'Release Manager', 'Construction Manager', 'Capital Projects Manager',
  'Project Scheduler', 'Planner Scheduler', 'Project Analyst', 'Program Analyst', 'Project Coordinator',
  'Management Analyst', 'Clinical Trial Manager', 'Study Manager', 'Grants Manager',
  'Process Improvement Manager', 'Governance Manager',
];
const missedProjectEvidenceTitles = projectEvidenceTitles.filter((title) => !isRoleTitle(title));
const ungatedProjectEvidenceTitles = projectEvidenceTitles.filter((title) => !needsProjectEvidence(title));
const seniorProjectManagerNeedsEvidence = needsProjectEvidence('Senior Project Manager');
console.log(`project-evidence titles recognised: ${projectEvidenceTitles.length - missedProjectEvidenceTitles.length}/${projectEvidenceTitles.length}`);
if (missedProjectEvidenceTitles.length) console.log('  MISSED:', missedProjectEvidenceTitles.join(' | '));
console.log(`project-evidence titles gated: ${projectEvidenceTitles.length - ungatedProjectEvidenceTitles.length}/${projectEvidenceTitles.length}`);
if (ungatedProjectEvidenceTitles.length) console.log('  NOT GATED:', ungatedProjectEvidenceTitles.join(' | '));
console.log(`${seniorProjectManagerNeedsEvidence ? 'FAIL' : 'PASS'} Senior Project Manager does not require project evidence`);

const procurementFamilyPresent = titleFamilies().includes('Procurement / Supply Chain');
const projectFamilyRetained = titleFamily('Procurement Project Manager') === 'Project';
const employmentContractNotProcurement = titleFamily('Operations Manager, Nursing & Med (6-Month Contract)') !== 'Procurement / Supply Chain';
console.log(`${procurementFamilyPresent ? 'PASS' : 'FAIL'} Procurement / Supply Chain title family is available`);
console.log(`${projectFamilyRetained ? 'PASS' : 'FAIL'} project title family remains ahead of procurement for PM titles`);
console.log(`${employmentContractNotProcurement ? 'PASS' : 'FAIL'} employment-type contract suffix is not a procurement title family`);

const mustRejectOperations = [
  'IT Operations Manager', 'Network Operations Manager', 'Security Operations Lead',
  'Cloud Operations Manager', 'Data Center Operations Manager', 'NOC Operations Manager',
  'Technical Operations Director', 'Operations Analyst', 'Operations Specialist',
  'Operations Coordinator', 'Operations Associate', 'Operations Engineer', 'DevOps Manager',
];
const wrongOperations = mustRejectOperations.filter((title) => isPmTitle(title));
console.log(`technical and junior operations titles rejected: ${mustRejectOperations.length - wrongOperations.length}/${mustRejectOperations.length}`);
if (wrongOperations.length) console.log('  WRONGLY ACCEPTED:', wrongOperations.join(' | '));

if (misses.length || techMisses.length || wrong.length || missedMustAcceptTitles.length || missedProjectEvidenceTitles.length
  || ungatedProjectEvidenceTitles.length || seniorProjectManagerNeedsEvidence
  || !procurementFamilyPresent || !projectFamilyRetained || !employmentContractNotProcurement
  || wrongOperations.length) {
  throw new Error('Title checks failed');
}
