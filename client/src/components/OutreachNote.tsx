import { useState } from 'react';
import type { Job } from '../types';
import { buildOutreachNote } from '../outreach';

export function OutreachNote({ job, always = false }: { job: Job; always?: boolean }) {
  const [copied, setCopied] = useState(false);
  if (!always && job.appStatus !== 'Interested') return null;
  const note = buildOutreachNote(job);

  async function copyNote() {
    try {
      await navigator.clipboard.writeText(note);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="outreach-note">
      <label htmlFor={`outreach-${job.id}`}>Outreach note</label>
      <textarea id={`outreach-${job.id}`} value={note} readOnly rows={7} />
      <button type="button" className="btn mini" onClick={() => void copyNote()}>
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}
