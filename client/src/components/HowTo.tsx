import type { LocalArea } from '../types';

export function HowTo({ onClose, windowDays, localArea }: { onClose: () => void; windowDays: number; localArea?: LocalArea | null }) {
  return (
    <div className="modal-backdrop" onClick={onClose} role="presentation">
      <div className="modal" onClick={(event) => event.stopPropagation()} role="dialog" aria-modal="true" aria-label="How to use Remote PM Radar">
        <div className="modal-head">
          <div>
            <h2>How to use this board</h2>
            <div className="muted" style={{ fontSize: 12.5, marginTop: 4 }}>
              Seven steps from seeing a role to closing the loop.
            </div>
          </div>
          <button className="close-x" onClick={onClose} aria-label="Close">×</button>
        </div>
        <div className="modal-body">
          <h3>1. Refresh before you browse</h3>
          <p>
            Press <strong>Refresh jobs now</strong>. The radar then searches every employer career site in the database,
            checks each posting against all placement rules, removes duplicates, and re-verifies application links.
            A scheduled refresh also runs every thirty minutes on its own.
          </p>

          <h3>2. Check the remote salary tabs</h3>
          <p>
            A role only reaches a tab when it is <em>fully remote</em>, <em>California-eligible</em>, posted in the
            <em> last {windowDays} days</em>, has a <em>verified direct employer application link</em>, and publishes a
            <em> base salary whose minimum</em> falls in the band: $90,000–$110,000 for the first tab, $110,000–$149,999 for the second,
            $150,000+ for the third. Nothing is estimated or annualised into a tab.
          </p>
          <p>
            California eligibility is flagged, not assumed. A posting that names California, or is US-wide with no
            state exclusion, is marked <em>CA confirmed</em> or <em>US-wide</em>. A role whose posting never says who
            may live where still appears on the board with a <em>CA not stated</em> flag — confirm with the recruiter
            before applying. Only postings that explicitly exclude California, or sit outside the United States,
            are dropped.
          </p>
          {localArea ? (
            <p>
              <strong>Near {localArea.label.split(',')[0]}</strong> is a separate tab for on-site and hybrid
              project/program roles within {localArea.radiusMiles} miles, at any pay level. Remote roles stay in
              the remote salary and Pay not published tabs.
            </p>
          ) : null}

          <h3>3. Confirm urgency yourself</h3>
          <p>
            <strong>High</strong> only appears when the posting itself says the role is urgent or the start is immediate.
            <strong> Medium</strong> means the employer has several project/program roles open at once, which is an
            inference and is labelled as one. <strong>Low</strong> means the posting is silent — not that hiring is slow.
          </p>

          <h3>4. Apply through the employer link</h3>
          <p>
            Use <strong>Open employer application</strong> in the drawer. Every tabbed role links to the employer's own
            applicant-tracking system. The link was checked during the last refresh; the date and HTTP
            result sit in the verification facts.
          </p>

          <h3>5. Track the application where the job lives</h3>
          <p>
            Set the status inline in the table or in the drawer. Add the applied date, interview date, follow-up date,
            recruiter notes and personal notes. These fields are yours: a refresh never overwrites them.
          </p>

          <h3>6. Work the verification queue weekly</h3>
          <p>
            The queue holds roles that look promising but fail a hard rule — no published salary, only a last-updated
            date, or a link that is not the employer’s own. Each row explains its own blocker.
            Clear or ignore them; they never pollute the salary tabs.
          </p>

          <h3>7. Export when you need it offline</h3>
          <p>
            <strong>Export Excel</strong> produces the full workbook: the salary tabs, the configured local-area tab, the queue, the archive,
            a summary sheet, the employer database with ownership sourcing, and refresh history. CSV exports the
            current view only.
          </p>

          <h3>What this board will not do</h3>
          <p>
            It will not invent a salary, treat an updated posting as a new one, call a hybrid role remote, guess
            California eligibility, or label a company Black-owned without a citable source. When a rule cannot be
            verified, the role moves to the queue with the reason attached rather than being guessed into a tab.
          </p>
        </div>
      </div>
    </div>
  );
}
