import type { Job } from './types';

type OutreachJob = Pick<
  Job,
  'title' | 'company' | 'requisitionId' | 'contactName' | 'likelyManagerTitle' | 'category'
  | 'matchReasons' | 'applyDirect' | 'contactEmail'
>;

function reasonPhrase(reason: string): string {
  const clean = reason.replace(/[.!?]+$/g, '').trim();
  return clean.split(/\s+/).slice(0, 13).join(' ');
}

function fallbackReasons(category: Job['category']): [string, string] {
  if (category === 'Technical') {
    return [
      'My program management background aligns with technical delivery and cross-functional priorities',
      'I would bring a collaborative, organized approach to coordinating work across teams',
    ];
  }
  if (category === 'Hybrid') {
    return [
      'My program management background bridges business operations, stakeholders, and technology-enabled delivery',
      'I would bring a collaborative, organized approach to coordinating work across teams',
    ];
  }
  return [
    'My project and program management experience supports operational planning and delivery',
    'I would bring a collaborative, organized approach to coordinating work across teams',
  ];
}

export function buildOutreachNote(job: OutreachJob): string {
  const firstName = job.contactName?.trim().split(/\s+/)[0];
  const greeting = firstName
    ? `Hello ${firstName},`
    : `Hello ${job.likelyManagerTitle ?? 'Hiring Team'},`;
  const requisition = job.requisitionId ? ` (Req ID ${job.requisitionId})` : '';
  const directApplication = job.applyDirect && job.contactEmail;
  const reasons = job.matchReasons.filter(Boolean).slice(0, 2).map(reasonPhrase);
  const [reasonOne, reasonTwo] = reasons.length >= 2 ? reasons : fallbackReasons(job.category);
  const lines = [
    ...(directApplication ? [`Subject: Application: ${job.title}${requisition ? ` (${job.requisitionId})` : ''}`, ''] : []),
    greeting,
    '',
    `I'm reaching out about the ${job.title} role${requisition}. I'm applying through ${job.company}'s careers page and would welcome the chance to support your team.`,
    `My experience aligns with the posting's emphasis on ${reasonOne}. I'm also interested in contributing to ${reasonTwo}.`,
    `Would you be available for a brief 15-minute conversation about the team's priorities and how my project and program management experience might fit? I'm happy to work around your schedule and can provide any additional information that would be useful.`,
    ...(directApplication ? ["I've attached my resume."] : []),
    '',
    'Best regards,',
    'Jeanine Kendricks',
  ];
  return lines.join('\n');
}
