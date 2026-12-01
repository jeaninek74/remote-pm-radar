import type { Job } from '../types';

export function HiringTeam({ job }: { job: Job }) {
  const searchName = job.contactName ?? job.likelyManagerTitle ?? '';
  const linkedinUrl = `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(`${job.company} ${searchName}`)}`;

  return (
    <section className="hiring-team">
      <strong>Hiring team</strong>
      {job.contactName || job.contactTitle || job.contactEmail ? (
        <div>
          {job.contactName ? <span>{job.contactName}</span> : null}
          {job.contactTitle ? <span>{job.contactName ? ` · ${job.contactTitle}` : job.contactTitle}</span> : null}
          {job.contactEmail ? <div><a href={`mailto:${job.contactEmail}`}>{job.contactEmail}</a></div> : null}
        </div>
      ) : null}
      {job.reportsTo ? <div>Reports to: {job.reportsTo}</div> : null}
      {job.likelyManagerTitle ? (
        <div>
          Likely manager: {job.likelyManagerTitle} ({job.likelyManagerBasis === 'posting' ? 'from posting' : 'best guess'})
        </div>
      ) : null}
      {job.department ? <div>Department: {job.department}</div> : null}
      <a href={linkedinUrl} target="_blank" rel="noreferrer">Find people on LinkedIn ↗</a>
    </section>
  );
}
