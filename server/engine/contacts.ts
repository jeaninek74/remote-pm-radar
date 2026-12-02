import { stripHtml } from './text';
import { titleFamily } from './titles';

export const CONTACT_RULES_VERSION = 4;

export interface JobContacts {
  applyDirect: boolean;
  applyDirectEvidence: string | null;
  contactName: string | null;
  contactTitle: string | null;
  contactEmail: string | null;
  reportsTo: string | null;
  department: string | null;
  likelyManagerTitle: string;
  likelyManagerBasis: 'posting' | 'inferred';
}

interface ContactInput {
  title: string;
  company: string;
  description: string;
  descriptionHtml?: string | null;
  department?: string | null;
  category: string;
}

interface EmailContext {
  email: string;
  sentence: string;
}

const EMAIL_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const MAILTO_LINK = /<a\b[^>]*\bhref\s*=\s*["']mailto:([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
const APPLY_WORDING = /\b(?:resume|cv|cover letter|apply|application|submit|send|interested candidates)\b/i;
const APPLY_DIRECT_WORDING = /\bapply\s+directly\s+to\s+(?:(?:the|our)\s+)?(?:hiring manager|hiring team)\b|\bemail\s+(?:(?:the|our)\s+)?(?:hiring manager|hiring team)\b|\bsend\s+(?:your\s+)?resume(?:\s+directly)?\s+to\b|\bcontact\s+(?:(?:the|our)\s+)?(?:hiring manager|hiring team)\b/i;
const APPLICATION_ACTION_WORDING = /\b(?:resume|cv|cover letter|apply|application|submit)\b/i;
const NEGATED_APPLICATION_WORDING = /\b(?:do not|don't|please do not|never|not)\b[^.]{0,40}\b(?:email|send|submit|apply|contact)\b/i;
const QUESTIONS_WORDING = /\bquestions?\b/i;
const NON_HIRING_LOCAL_PART = /(?:accommodat|disabilit|privacy|gdpr|benefits?|payroll|noreply|no[-_]?reply|donotreply|fraud|scam|verify|compliance|ethics|security|support|help|(?:^|[._+-])(?:ada|eeo)(?:$|[._+-])|equal.?opportunity)/i;
const NON_HIRING_SENTENCE = /\b(?:accommodat\w*|reasonable adjustments?|disabilit\w*|ada|eeo|equal opportunity|privacy|gdpr|benefits?|payroll|fraud|scam|recruitment scams?)\b/i;
const ROLE_NOUN = /\b(?:director|manager|vp|vice president|head|chief|officer|lead|supervisor|executive|president|partner|principal|superintendent|administrator|dean|recruiter)\b/i;
const NAME_SOURCE = String.raw`[A-Z][A-Za-z'’.-]+(?:\s+[A-Z][A-Za-z'’.-]*){1,2}`;
const FALSE_NAMES = new Set([
  'equal opportunity',
  'united states',
  'human resources',
  'talent acquisition',
  'job description',
  'hiring manager',
  'the company',
]);
const FALSE_NAME_PREFIXES = [
  'equal opportunity',
  'united states',
  'human resources',
  'talent acquisition',
  'job description',
  'project manager',
  'program manager',
  'senior director',
];
const SENTENCE_BOUNDARIES = /[.!?;\n]/;

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function normalizeDepartment(value: string | null | undefined): string | null {
  const department = normalizeWhitespace(
    (value ?? '')
      .replace(/^\s*[A-Z]{0,3}\d{2,}[A-Z0-9]*\s*[-\u2013:|]?\s*/i, '')
      .replace(/\s*\([A-Z]{0,3}\d{2,}[A-Z0-9]*\)\s*$/i, ''),
  );
  return department || null;
}

function lastBoundary(value: string): number {
  return Math.max(
    value.lastIndexOf('.'),
    value.lastIndexOf('!'),
    value.lastIndexOf('?'),
    value.lastIndexOf(';'),
    value.lastIndexOf('\n'),
  );
}

function sentenceAround(text: string, start: number, end: number): string {
  const before = text.slice(0, start);
  const after = text.slice(end);
  const nextBoundary = after.search(SENTENCE_BOUNDARIES);
  return normalizeWhitespace(
    `${text.slice(lastBoundary(before) + 1, start)}${text.slice(start, end)}${nextBoundary < 0 ? after : after.slice(0, nextBoundary)}`,
  );
}

function emailContexts(text: string): EmailContext[] {
  return [...text.matchAll(EMAIL_PATTERN)].map((match) => {
    const start = match.index ?? 0;
    return { email: match[0], sentence: sentenceAround(text, start, start + match[0].length) };
  });
}

function decodeMailto(value: string): string {
  const address = value.replace(/&amp;/gi, '&').split('?')[0];
  try {
    return decodeURIComponent(address);
  } catch {
    return address;
  }
}

function mailtoContexts(html: string): EmailContext[] {
  const contexts: EmailContext[] = [];
  for (const match of html.matchAll(MAILTO_LINK)) {
    const index = match.index ?? 0;
    const before = stripHtml(html.slice(0, index));
    const after = stripHtml(html.slice(index + match[0].length));
    const nextBoundary = after.search(SENTENCE_BOUNDARIES);
    const anchorText = stripHtml(match[2]);
    const sentence = normalizeWhitespace(
      `${before.slice(lastBoundary(before) + 1)} ${anchorText} ${nextBoundary < 0 ? after : after.slice(0, nextBoundary)}`,
    );
    contexts.push(...emailContexts(decodeMailto(match[1])).map((candidate) => ({
      ...candidate,
      sentence: sentence || candidate.sentence,
    })));
  }
  return contexts;
}

function emailIsNonHiring(email: string, sentence: string): boolean {
  const localPart = email.split('@')[0] ?? '';
  if (NON_HIRING_LOCAL_PART.test(localPart) || NON_HIRING_SENTENCE.test(sentence)) return true;
  return /^info(?:[._+-]|$)/i.test(localPart)
    && !/\b(?:resume|cv|cover letter|apply|application|submit|send)\b/i.test(sentence);
}

function sentenceBlocksDirectApplication(sentence: string): boolean {
  return NEGATED_APPLICATION_WORDING.test(sentence)
    || (QUESTIONS_WORDING.test(sentence) && !APPLICATION_ACTION_WORDING.test(sentence));
}

function truncateEvidence(sentence: string): string {
  const clean = normalizeWhitespace(sentence);
  return clean.length <= 200 ? clean : `${clean.slice(0, 197).trimEnd()}…`;
}

function nameIsValid(name: string, company: string): boolean {
  const clean = normalizeWhitespace(name);
  const normalized = clean.toLowerCase().replace(/[.'’]/g, '').replace(/\s+/g, ' ');
  const normalizedCompany = normalizeWhitespace(company).toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ');
  return !FALSE_NAMES.has(normalized)
    && !FALSE_NAME_PREFIXES.some((prefix) => normalized.startsWith(prefix))
    && normalized !== normalizedCompany
    && !(normalizedCompany && normalizedCompany.includes(normalized))
    && !(normalizedCompany && normalized.includes(normalizedCompany))
    && clean.split(/\s+/).length >= 2
    && clean.split(/\s+/).length <= 3;
}

function titleFromTail(value: string): string | null {
  let title = value
    .replace(/^\s*[,:\u2013\u2014-]+\s*/, '')
    .replace(/\s*,?\s*at\s+[^\s@]+@[^\s,;]+.*$/i, '')
    .replace(/\s*\([^)]*@[^)]*\)\s*$/, '')
    .trim();
  title = title.split(/[.!?;\n]/, 1)[0] ?? '';
  title = title.split(/\b(?:and|who|you will|you are|you'll)\b/i, 1)[0] ?? '';
  title = title.split(/\s+/).slice(0, 8).join(' ').replace(/[.,;:!?]+$/, '').trim();
  return title && ROLE_NOUN.test(title) ? title : null;
}

function leadingName(value: string): { name: string; tail: string } | null {
  const match = new RegExp(`^\\s*(${NAME_SOURCE})([\\s\\S]*)`).exec(value);
  return match ? { name: match[1].replace(/[.,;:!?]+$/, ''), tail: match[2] } : null;
}

function contactFromText(text: string, company: string): { name: string; title: string | null } | null {
  const labeled = /\b(hiring manager|contact|recruiter)\s*(?::|[-\u2013\u2014]|\bis\b)\s*/gi;
  for (const match of text.matchAll(labeled)) {
    const phraseStart = match.index ?? 0;
    if (NON_HIRING_SENTENCE.test(sentenceAround(text, phraseStart, phraseStart + match[0].length))) continue;
    const start = (match.index ?? 0) + match[0].length;
    const parsed = leadingName(text.slice(start));
    if (!parsed || !nameIsValid(parsed.name, company)) continue;
    const title = titleFromTail(parsed.tail) ?? (match[1].toLowerCase() === 'recruiter' ? 'Recruiter' : null);
    return { name: parsed.name, title };
  }

  const contactPhrase = /\b(?:please\s+)?contact\s+/gi;
  for (const match of text.matchAll(contactPhrase)) {
    const phraseStart = match.index ?? 0;
    if (NON_HIRING_SENTENCE.test(sentenceAround(text, phraseStart, phraseStart + match[0].length))) continue;
    const start = (match.index ?? 0) + match[0].length;
    const parsed = leadingName(text.slice(start));
    if (!parsed || !nameIsValid(parsed.name, company)) continue;
    return { name: parsed.name, title: titleFromTail(parsed.tail) };
  }

  const emailWithName = new RegExp(`(?:^|[^A-Za-z0-9])(${NAME_SOURCE})\\s*,\\s*([^.!?;\\n]*)`, 'g');
  for (const sentence of text.split(/[.!?;\n]+/)) {
    if (NON_HIRING_SENTENCE.test(sentence)) continue;
    if (!EMAIL_PATTERN.test(sentence)) continue;
    EMAIL_PATTERN.lastIndex = 0;
    for (const match of sentence.matchAll(emailWithName)) {
      const name = match[1];
      if (!nameIsValid(name, company)) continue;
      const title = titleFromTail(match[2]);
      if (title) return { name, title };
    }
  }
  return null;
}

function reportsToFromText(text: string): string | null {
  const pattern = /\b(?:reports?(?:\s+directly)?\s+to|reporting\s+to|under\s+the\s+direction\s+of)\s+(?:(?:the|our)\s+)?([^.!?;\n]+)/gi;
  for (const match of text.matchAll(pattern)) {
    const captured = normalizeWhitespace(match[1]);
    const articleClause = /,\s+(?:the|this|a|an|our)\s+(?:[A-Z][\w&\/-]*,?\s+){0,6}(?:will|is|are|serves|works|must|has|plays|leads|manages|oversees|supports)\b/.exec(captured);
    const lowercaseArticleClause = /,\s+(?:the|this|a|an|our)\s+(?!(?:senior|sr\.?|associate|assistant|executive|group|regional)?\s*(?:director|manager|vp|avp|svp|evp|head|lead|leader|officer|chief|president|vice president|executive|supervisor|partner|principal)\b)[a-z]/.exec(captured);
    const commaClause = [...captured.matchAll(/,\s+(?:that|you|we|who|which|and|with|where|in|on|as|for|to|will|but|so|while|although|though|however)\b/gi)]
      .find((candidate) => !/^[A-Z]/.test(/,\s+(\S+)/.exec(candidate[0])?.[1] ?? ''));
    const otherClause = /\s+(?:who|which|that|will|is|to help|to drive)\b/.exec(captured);
    const cutAt = [articleClause?.index, lowercaseArticleClause?.index, commaClause?.index, otherClause?.index]
      .filter((index): index is number => index !== undefined)
      .reduce<number | undefined>((earliest, index) => earliest === undefined ? index : Math.min(earliest, index), undefined);
    let title = (cutAt === undefined ? captured : captured.slice(0, cutAt))
      .replace(/\b(?:you will|you are|you'll|who|and|to)\b[\s\S]*$/i, '')
      .trim()
      .split(/\s+/)
      .slice(0, 8)
      .join(' ')
      .replace(/[,:]+$/, '')
      .replace(/\s+or\s+(?:above|higher|equivalent|designee)$/i, '')
      .trim();
    title = title.replace(/^(?:the|our)\s+/i, '');
    if (ROLE_NOUN.test(title)) return title;
  }
  return null;
}

function departmentFromText(text: string): string | null {
  const labeled = /\bdepartment\s*:\s*([^\n.;]+)/i.exec(text);
  const joinedTeam = /\bjoins?\s+our\s+([^.;\n]{1,100}?)\s+team\b/i.exec(text);
  return normalizeDepartment(labeled?.[1] ?? joinedTeam?.[1]);
}

function withDepartment(title: string, department: string | null): string {
  if (!department || title.toLowerCase().includes(department.toLowerCase())) return title;
  return `${title}, ${department}`;
}

function inferredManagerTitle(title: string, department: string | null, category: string): string {
  const hasProjectManagementTitle = /\b(?:program(?:me)?|project|pmo|portfolio)\b/i.test(title);
  const procurementTitle = !hasProjectManagementTitle
    && (/\b(?:supply chain|vendor|supplier|procurement|purchasing|sourcing|buyer|purchaser|category|commodity)\b/i.test(title)
      || titleFamily(title) === 'Procurement / Supply Chain');
  if (/\b(?:senior|sr\.?|director|head|vice president|vp|chief|principal)\b/i.test(title)) {
    if (!department && procurementTitle) return 'Chief Procurement Officer';
    return `Vice President of ${department ?? 'Operations'}`;
  }
  let inferred: string;
  if (/\b(?:technical|it|information technology)\b/i.test(title) && /\b(?:program|project|portfolio|pmo)\b/i.test(title)) {
    inferred = 'Director of Engineering Programs';
  } else if (procurementTitle && /\bsupply chain\b/i.test(title)) {
    inferred = 'Director of Supply Chain';
  } else if (procurementTitle && /\b(?:vendor|supplier)\b/i.test(title)) {
    inferred = 'Director of Vendor Management';
  } else if (procurementTitle && /\bcontracts?\s+(?:management\s+)?(?:manager|director|lead|specialist|administrator|analyst|coordinator|officer|negotiator|professional|supervisor|consultant)\b|(?:\bof|,)\s*(?:[a-z&-]+\s+){0,2}contracts\b/i.test(title)) {
    inferred = 'Director of Contracts';
  } else if (procurementTitle) {
    inferred = 'Director of Procurement';
  } else if (/\boperations?\b/i.test(title)) {
    inferred = 'Director of Operations';
  } else if (/\b(?:delivery|implementation)\b/i.test(title)) {
    inferred = 'Director of Delivery';
  } else if (/\bprogram(?:me)?\b/i.test(title)) {
    inferred = 'Director of Program Management';
  } else if (/\b(?:project|pmo|portfolio)\b/i.test(title)) {
    inferred = 'Director of Project Management (PMO)';
  } else if (category === 'Technical') {
    inferred = 'Director of Engineering Programs';
  } else if (category === 'Hybrid') {
    inferred = 'Director of Project Management (PMO)';
  } else {
    inferred = 'Director of Program Management';
  }
  return withDepartment(inferred, department);
}

export function extractContacts(input: ContactInput): JobContacts {
  const htmlText = stripHtml(input.descriptionHtml ?? '');
  const text = [input.description, htmlText].filter(Boolean).join('\n');
  const emailCandidates = [...emailContexts(text), ...mailtoContexts(input.descriptionHtml ?? '')];
  const validEmails = emailCandidates.filter(({ email, sentence }) => !emailIsNonHiring(email, sentence));
  const bestEmailContext = validEmails.find(({ sentence }) => APPLY_WORDING.test(sentence)) ?? validEmails[0] ?? null;
  const sentenceForDirectPhrase = text.split(/(?<=[.!?;\n])\s*/)
    .find((sentence) => APPLY_DIRECT_WORDING.test(sentence)
      && !NON_HIRING_SENTENCE.test(sentence)
      && !sentenceBlocksDirectApplication(sentence)) ?? null;
  const directEmailContext = validEmails.find(({ sentence }) => APPLY_WORDING.test(sentence)
    && !sentenceBlocksDirectApplication(sentence)) ?? null;
  const applyDirectEvidence = directEmailContext?.sentence ?? sentenceForDirectPhrase;
  const contact = contactFromText(text, input.company);
  const reportsTo = reportsToFromText(text);
  const department = normalizeDepartment(input.department) ?? departmentFromText(text);
  const likelyManagerTitle = reportsTo ?? inferredManagerTitle(input.title, department, input.category);

  return {
    applyDirect: Boolean(applyDirectEvidence),
    applyDirectEvidence: applyDirectEvidence ? truncateEvidence(applyDirectEvidence) : null,
    contactName: contact?.name ?? null,
    contactTitle: contact?.title ?? null,
    contactEmail: bestEmailContext?.email.toLowerCase() ?? null,
    reportsTo,
    department,
    likelyManagerTitle,
    likelyManagerBasis: reportsTo ? 'posting' : 'inferred',
  };
}
