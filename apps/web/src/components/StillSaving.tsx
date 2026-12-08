/**
 * A run's files are still locked by the worker that just stopped (see platform/stored-scan.ts). The run is on
 * disk; it is just not readable yet. Says so, and offers a manual re-check — never "nothing was saved".
 */
export function StillSaving({ checking, onCheckAgain }: { checking: boolean; onCheckAgain: () => void }) {
  return (
    <div className="stack still-saving" role="status">
      <p className="muted">
        {checking
          ? 'Still saving where it stopped…'
          : 'Your phone is still finishing saving where it stopped. Nothing is lost — check again in a moment.'}
      </p>
      <button type="button" className="button button--secondary" disabled={checking} onClick={onCheckAgain}>
        Check again
      </button>
    </div>
  );
}
