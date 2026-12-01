import type { Job } from './types';

type OutreachJob = Pick<
  Job,
  'title' | 'company' | 'requisitionId' | 'contactName' | 'likelyManagerTitle' | 'category'
  | 'matchReasons' | 'applyDirect' | 'contactEmail'
>;

function reasonPhrase(reason: string): string | null {
  const clean = reason.replace(/[.!?]+$/g, '').trim();
  if (/^limited overlap\b/i.test(clean)) return null;
  const [rawLabel, rawDetails] = clean.split(/\s+[—–]\s+/, 2);
  if (!rawDetails) return clean;
  const label = rawLabel.split(/\s+/).map((word) => {
    const match = /^([^A-Za-z0-9]*)([A-Za-z0-9&/+-]+)([^A-Za-z0-9]*)$/.exec(word);
    if (!match) return word.toLowerCase();
    const core = match[2];
    return `${match[1]}${core.length > 1 && core === core.toUpperCase() ? core : core.toLowerCase()}${match[3]}`;
  }).join(' ');
  const details = rawDetails.split(',').map((part) => part.trim()).filter(Boolean).slice(0, 2);
  return details.length ? `${label} (${details.join(', ')})` : label;
}

function fallbackReasons(category: Job['category']): [string, string] {
  if (category === 'Technical') {
    return [
      'technical program delivery across engineering teams',
      'cross-team coordination and on-time delivery',
    ];
  }
  if (category === 'Hybrid') {
    return [
      'connecting business operations with technology delivery',
      'stakeholder alignment and on-time delivery',
    ];
  }
  return [
    'operational planning and project delivery',
    'stakeholder coordination and on-time delivery',
  ];
}

export function buildOutreachNote(job: OutreachJob): string {
  const firstName = job.contactName?.trim().split(/\s+/)[0];
  const greeting = firstName
    ? `Hello ${firstName},`
    : `Hello ${job.likelyManagerTitle ?? 'Hiring Team'},`;
  const requisition = job.requisitionId ? ` (Req ID ${job.requisitionId})` : '';
  const directApplication = job.applyDirect && job.contactEmail;
  const reasons = job.matchReasons.map(reasonPhrase).filter((reason): reason is string => Boolean(reason));
  const fallbacks = fallbackReasons(job.category);
  const reasonOne = reasons[0] ?? fallbacks[0];
  const reasonTwo = reasons[1] ?? fallbacks[1];
  const lines = [
    ...(directApplication ? [`Subject: Application: ${job.title}${requisition ? ` (${job.requisitionId})` : ''}`, ''] : []),
    greeting,
    '',
    `I'm reaching out about the ${job.title} role${requisition}. I'm applying through ${job.company}'s careers page and would welcome the chance to support your team.`,
    `My experience lines up with the posting's emphasis on ${reasonOne}, and I'd bring the same focus to ${reasonTwo}.`,
    `Would you be available for a brief 15-minute conversation about the team's priorities and how my project and program management experience might fit? I'm happy to work around your schedule and can provide any additional information that would be useful.`,
    ...(directApplication ? ["I've attached my resume."] : []),
    '',
    'Best regards,',
    'Jeanine Kendricks',
  ];
  return lines.join('\n');
}
