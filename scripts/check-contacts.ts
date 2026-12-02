import { buildOutreachNote } from '../client/src/outreach';
import { extractContacts } from '../server/engine/contacts';
import { unescapeHtml } from '../server/engine/sources';

let failures = 0;

function check(label: string, passed: boolean): void {
  console.log(`${passed ? 'PASS' : 'FAIL'} ${label}`);
  if (!passed) failures += 1;
}

function extract(overrides: Partial<Parameters<typeof extractContacts>[0]> = {}) {
  return extractContacts({
    title: 'Program Manager',
    company: 'Acme Inc.',
    description: '',
    category: 'Nontechnical',
    ...overrides,
  });
}

const apply = extract({
  description: 'To apply, send your resume to jobs@acme.com. The team reviews applications weekly.',
});
check('application email is kept and marks direct application', apply.contactEmail === 'jobs@acme.com' && apply.applyDirect);
check('direct evidence is the qualifying sentence', apply.applyDirectEvidence?.startsWith('To apply, send your resume') === true);

const mailto = extract({
  description: 'Please send your resume to the hiring manager.',
  descriptionHtml: '<p>Please send your resume to <a href="mailto:manager@acme.com">the hiring manager</a>.</p>',
});
check('mailto links are read with their surrounding sentence', mailto.contactEmail === 'manager@acme.com' && mailto.applyDirect);
const escapedMailto = extract({
  description: '',
  descriptionHtml: unescapeHtml('&lt;p&gt;Please send your resume to &lt;a href=&quot;mailto:hrefonly@acme.com&quot;&gt;the hiring team&lt;/a&gt;.&lt;/p&gt;'),
});
check('escaped Greenhouse mailto href is decoded and extracted when its address is only in the href', escapedMailto.contactEmail === 'hrefonly@acme.com'
  && escapedMailto.applyDirect);

const accommodation = extract({
  description: 'For reasonable accommodations, contact disability@acme.com. To apply, email hiring@acme.com with your resume.',
});
check('accommodation email is rejected while application email remains', accommodation.contactEmail === 'hiring@acme.com');

const info = extract({ description: 'To apply, send your resume to info@acme.com.' });
check('info address is allowed only in an application sentence', info.contactEmail === 'info@acme.com');
check('info address without application wording is rejected', extract({ description: 'Questions? Email info@acme.com.' }).contactEmail === null);
check('EEO addresses are rejected as non-hiring contacts', extract({
  description: 'For EEO questions, contact eeo@acme.com.',
}).contactEmail === null);

const contact = extract({
  description: 'Hiring Manager: Maria Lopez, Senior Program Director.\nPlease contact Maria Lopez at maria.lopez@acme.com to apply.',
});
check('named hiring manager and title are extracted', contact.contactName === 'Maria Lopez' && contact.contactTitle === 'Senior Program Director');
check('named contact email is linked to direct-application evidence', contact.contactEmail === 'maria.lopez@acme.com' && contact.applyDirect);
check('a named recruiter is kept with a Recruiter title', extract({
  description: 'Recruiter: Taylor Morgan.',
}).contactName === 'Taylor Morgan' && extract({
  description: 'Recruiter: Taylor Morgan.',
}).contactTitle === 'Recruiter');

const contactPhrase = extract({
  description: 'Questions? Please contact Jordan Lee, Senior PMO Director, at jordan.lee@acme.com.',
});
check('please-contact name, title, and email are extracted', contactPhrase.contactName === 'Jordan Lee'
  && contactPhrase.contactTitle === 'Senior PMO Director'
  && contactPhrase.contactEmail === 'jordan.lee@acme.com');

const reportsTo = extract({
  description: 'Reporting to the VP, Operations, you will lead cross-functional programs and improve delivery.',
});
check('reporting line retains the role title and basis', reportsTo.reportsTo === 'VP, Operations'
  && reportsTo.likelyManagerTitle === 'VP, Operations'
  && reportsTo.likelyManagerBasis === 'posting');
check('reporting line excludes the following role clause', extract({
  description: 'Reporting to the Director of Commercial Project Management, the Project Manager will coordinate delivery.',
}).reportsTo === 'Director of Commercial Project Management');
check('reporting line stops before the comma-separated custom antibodies title', extract({
  description: 'Reporting to the Director of Commercial Project Management, the Project Manager, Custom Antibodies will coordinate multiple simultaneous projects…',
}).reportsTo === 'Director of Commercial Project Management');
check('reporting line preserves uppercase IS within a manager title', extract({
  description: 'Reports to the Director of IS Operations.',
}).reportsTo === 'Director of IS Operations');
check('reporting line preserves an article-led capitalized title', extract({
  description: 'Reporting to the Vice President, the Americas.',
}).reportsTo === 'Vice President, the Americas');
check('reporting line stops at an article-led subordinate clause after a capitalized role', extract({
  description: 'Reporting to the Director of Commercial Project Management, the Project Manager will lead delivery.',
}).reportsTo === 'Director of Commercial Project Management');
check('reporting line stops before a lowercase article clause', extract({
  description: 'Reports to the Senior Director II, Franchise Operations, the role translates strategy into delivery.',
}).reportsTo === 'Senior Director II, Franchise Operations');
check('reporting line stops before a but clause', extract({
  description: 'Reports to the VP of Marketing, but you will collaborate across teams.',
}).reportsTo === 'VP of Marketing');
check('reporting line strips an above-level suffix', extract({
  description: 'Reports to the Technology Project Manager or above.',
}).reportsTo === 'Technology Project Manager');
check('comma-separated reporting titles remain intact', extract({
  description: 'Reports to the Senior Consultant, Director, or AVP.',
}).reportsTo === 'Senior Consultant, Director, or AVP');
check('comma-separated reporting title retains a lowercase rank after an article', extract({
  description: 'Reports to the Senior Consultant, a director, or an AVP.',
}).reportsTo === 'Senior Consultant, a director, or an AVP');
check('reporting line stops before a relative clause', extract({
  description: 'Reports directly to the VP of Operations who oversees enterprise delivery.',
}).reportsTo === 'VP of Operations');

check('department from the ATS takes priority over description', extract({
  department: 'Clinical Operations',
  description: 'Department: Finance',
}).department === 'Clinical Operations');
check('leading numeric department code is removed', extract({
  department: '6425 Finance Operations',
}).department === 'Finance Operations');
check('leading department code preserves remaining punctuation and wording', extract({
  department: '2315 Marketing - Marketing Operations',
}).department === 'Marketing - Marketing Operations');
check('plain department names remain unchanged', extract({
  department: 'Finance',
}).department === 'Finance');
check('trailing parenthesized department code is removed', extract({
  department: 'Finance Operations (6425)',
}).department === 'Finance Operations');
check('codes are also removed from description-derived departments', extract({
  description: 'Department: 2315 Marketing - Marketing Operations',
}).department === 'Marketing - Marketing Operations');
check('department is extracted from a team sentence', extract({
  description: 'This role joins our Clinical Operations team to improve services.',
}).department === 'Clinical Operations');

const falsePositive = extract({
  description: 'Contact: Equal Opportunity Employer. The United States team is hiring.',
});
check('common label and organization phrases are not extracted as names', falsePositive.contactName === null);
check('employer name is rejected as a contact', extract({
  description: 'Contact: Acme Inc. at jobs@acme.com',
}).contactName === null);
check('recruitment fraud address and sentence are rejected', extract({
  description: 'Warning: recruitment scam. Report fraud@acme.com.',
}).contactEmail === null && !extract({
  description: 'Warning: recruitment scam. Report fraud@acme.com.',
}).applyDirect);
check('direct-to-hiring-manager wording marks a direct application without an address', extract({
  description: 'Please apply directly to the hiring manager.',
}).applyDirect);
const questionsEmail = extract({ description: 'Questions? Email careers@acme.com.' });
check('questions-only email does not establish direct application but remains a contact email', !questionsEmail.applyDirect
  && questionsEmail.contactEmail === 'careers@acme.com');
check('negated resume email is not direct application evidence', !extract({
  description: 'Please do not email your resume to jane@acme.com; apply online.',
}).applyDirect);
check('sending a resume to a hiring address establishes direct application', extract({
  description: 'Send your resume to jane@acme.com.',
}).applyDirect);
check('applying directly to the hiring manager with an email establishes direct application', extract({
  description: 'Apply directly to the hiring manager at pmo@acme.com',
}).applyDirect);

check('program title infers program management', extract({ title: 'Program Manager' }).likelyManagerTitle === 'Director of Program Management');
check('project title includes department in inferred manager title', extract({
  title: 'Project Manager',
  department: 'Project Controls',
}).likelyManagerTitle === 'Director of Project Management (PMO), Project Controls');
check('operations title infers operations leadership', extract({ title: 'Operations Manager' }).likelyManagerTitle === 'Director of Operations');
check('employment-type contract suffix does not infer contracts leadership', extract({
  title: 'Operations Manager, Nursing & Med (6-Month Contract)',
}).likelyManagerTitle === 'Director of Operations');
check('senior buyer falls back to the Chief Procurement Officer', extract({
  title: 'Senior Buyer',
}).likelyManagerTitle === 'Chief Procurement Officer');
check('contracts manager infers contracts leadership', extract({
  title: 'Contracts Manager',
}).likelyManagerTitle === 'Director of Contracts');
check('manager of government contracts infers contracts leadership', extract({
  title: 'Manager of Government Contracts',
}).likelyManagerTitle === 'Director of Contracts');
check('procurement specialist with an employment contract infers procurement leadership', extract({
  title: 'Procurement Specialist (Contract)',
}).likelyManagerTitle === 'Director of Procurement');
check('supply chain integration manager infers supply chain leadership', extract({
  title: 'Supply Chain Integration Manager',
}).likelyManagerTitle === 'Director of Supply Chain');
check('supply chain transformation lead infers supply chain leadership', extract({
  title: 'Supply Chain Transformation Lead',
}).likelyManagerTitle === 'Director of Supply Chain');
check('procurement specialist infers procurement leadership', extract({
  title: 'Procurement Specialist',
}).likelyManagerTitle === 'Director of Procurement');
check('supply chain manager infers supply chain leadership', extract({
  title: 'Supply Chain Manager',
}).likelyManagerTitle === 'Director of Supply Chain');
check('procurement program manager keeps program leadership inference', extract({
  title: 'Procurement Program Manager',
}).likelyManagerTitle === 'Director of Program Management');
check('delivery and implementation titles infer delivery leadership', extract({
  title: 'Implementation Manager',
}).likelyManagerTitle === 'Director of Delivery');
check('technical program title infers engineering programs', extract({
  title: 'Technical Program Manager',
}).likelyManagerTitle === 'Director of Engineering Programs');
check('senior title infers a vice president in the department', extract({
  title: 'Senior Project Manager',
  department: 'Clinical Operations',
}).likelyManagerTitle === 'Vice President of Clinical Operations');
check('all category values have deterministic fallback titles', [
  ['Technical', 'Director of Engineering Programs'],
  ['Nontechnical', 'Director of Program Management'],
  ['Hybrid', 'Director of Project Management (PMO)'],
].every(([category, expected]) => extract({
  title: 'Coordinator',
  category,
}).likelyManagerTitle === expected));

const note = buildOutreachNote({
  title: 'Senior Program Manager',
  company: 'Acme Inc.',
  requisitionId: 'REQ-104',
  contactName: 'Maria Lopez',
  likelyManagerTitle: 'Director of Program Management',
  category: 'Nontechnical',
  matchReasons: ['Program governance — portfolio planning and delivery', 'Stakeholder alignment — cross-functional teams'],
  applyDirect: true,
  contactEmail: 'maria.lopez@acme.com',
});
const wordCount = note.trim().split(/\s+/).length;
check('outreach note includes the direct-application subject and requisition', note.includes('Subject: Application: Senior Program Manager (REQ-104)'));
check('outreach note greets by first name, references careers page and attached resume', note.includes('Hello Maria,')
  && note.includes("Acme Inc.'s careers page")
  && note.includes("I've attached my resume."));
check('outreach note formats real reasons, asks for 15 minutes, and has required sign-off', note.includes('program governance (portfolio planning and delivery)')
  && note.includes('stakeholder alignment (cross-functional teams)')
  && note.includes('15-minute conversation')
  && !note.includes('contributing to I')
  && note.endsWith('Best regards,\nJeanine Kendricks'));
check('outreach note stays near 90–120 words', wordCount >= 90 && wordCount <= 120);

const inferredGreeting = buildOutreachNote({
  title: 'Program Manager',
  company: 'Acme',
  requisitionId: null,
  contactName: null,
  likelyManagerTitle: 'Director of Program Management',
  category: 'Technical',
  matchReasons: [],
  applyDirect: false,
  contactEmail: null,
});
check('outreach fallback greets the likely manager and uses category-based reasons', inferredGreeting.startsWith('Hello Director of Program Management,')
  && inferredGreeting.includes('technical program delivery across engineering teams')
  && !inferredGreeting.includes('Subject:'));

const limitedOverlapNote = buildOutreachNote({
  title: 'Program Manager',
  company: 'Acme',
  requisitionId: null,
  contactName: 'Alex Rivera',
  likelyManagerTitle: 'Director of Program Management',
  category: 'Technical',
  matchReasons: ['Limited overlap with the engineering profile'],
  applyDirect: false,
  contactEmail: null,
});
check('limited-overlap reasons are omitted in favor of fallback and greet the contact by first name', limitedOverlapNote.startsWith('Hello Alex,')
  && limitedOverlapNote.includes('technical program delivery across engineering teams')
  && limitedOverlapNote.includes('cross-team coordination and on-time delivery')
  && !limitedOverlapNote.includes('Limited overlap')
  && !limitedOverlapNote.includes('contributing to I'));

if (failures) throw new Error(`${failures} contact check(s) failed`);
