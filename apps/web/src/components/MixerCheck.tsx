import { useState } from 'react';
import type { MixerCheckResult } from '../audio/mixer-selfcheck.ts';
import { checkSyncedMixer } from '../audio/mixer-selfcheck.ts';

/**
 * "Can this device play all the stems together?", answered by actually doing
 * it rather than by feature detection alone. See `audio/mixer-selfcheck.ts`.
 *
 * It exists because the device that matters most, a phone, is the one we
 * cannot drive from a test runner.
 */
export function MixerCheck({ disabled }: { disabled: boolean }) {
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<MixerCheckResult | null>(null);

  async function run() {
    setRunning(true);
    setResult(null);
    try {
      setResult(await checkSyncedMixer());
    } catch (error) {
      setResult({
        ok: false,
        lines: [`Check failed: ${error instanceof Error ? error.message : String(error)}`],
        needsGesture: false,
      });
    } finally {
      setRunning(false);
    }
  }

  return (
    <section className="card mixer-check">
      <h2>Synced mixer check</h2>
      <p>
        Plays three short test stems together straight from this device&rsquo;s storage, the way the stems screen does, and
        reports whether they stayed in step. Takes a few seconds, downloads nothing, and deletes what it writes.
      </p>
      <button type="button" className="button" disabled={disabled || running} onClick={() => void run()}>
        {running ? 'Checking…' : 'Check the synced mixer'}
      </button>
      {result && (
        <>
          <p className={result.ok ? 'mixer-check__verdict mixer-check__verdict--ok' : 'mixer-check__verdict'} role="status">
            {result.ok ? 'Works on this device' : result.needsGesture ? 'Could not measure playback' : 'Not available on this device'}
          </p>
          <pre>{result.lines.join('\n')}</pre>
        </>
      )}
    </section>
  );
}
