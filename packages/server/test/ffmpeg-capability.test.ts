import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { CreateJobRequest, ModelIO, SegmentRunner } from '@stemsplit/core';
import { PRIMARY_SEPARATION_MODEL } from '@stemsplit/core';
import { ENCODE_FORMATS, encodableFormats, resetEncodableFormats, unsupportedFormatMessage } from '../src/ffmpeg.ts';
import { createApiServer, signedUrl } from '../src/http.ts';
import { JobStore } from '../src/job-store.ts';
import { JobWorker } from '../src/worker.ts';

const realPath = process.env.PATH ?? '';

/** A stand-in `ffmpeg` on PATH that fails whenever its arguments contain `refuse`. */
function stubFfmpeg(refuse: string | null): string {
  const dir = mkdtempSync(join(tmpdir(), 'stemsplit-stub-'));
  const script = refuse === null ? '#!/bin/sh\nexit 0\n' : `#!/bin/sh\ncase "$*" in *${refuse}*) exit 1 ;; esac\nexit 0\n`;
  writeFileSync(join(dir, 'ffmpeg'), script);
  chmodSync(join(dir, 'ffmpeg'), 0o755);
  return dir;
}

afterEach(() => {
  process.env.PATH = realPath;
  resetEncodableFormats();
});

describe('encodableFormats', () => {
  it('finds every format on a full FFmpeg (the one this suite runs against)', async () => {
    const ok = await encodableFormats();
    for (const f of ENCODE_FORMATS) expect(ok.has(f)).toBe(true);
  });

  it('spots a build without libmp3lame, which is the one that really goes missing', async () => {
    process.env.PATH = `${stubFfmpeg('libmp3lame')}:${realPath}`;
    const ok = await encodableFormats();
    expect(ok.has('mp3')).toBe(false);
    expect(ok.has('wav24')).toBe(true);
    expect(ok.has('flac')).toBe(true);
  });

  it('spots a build without soxr, which breaks every format rather than just MP3', async () => {
    // soxr is in the filter for all four, so every format fails while the control run
    // (no filter) still works. That is a limited FFmpeg, not a broken box: refuse.
    process.env.PATH = `${stubFfmpeg('soxr')}:${realPath}`;
    expect((await encodableFormats()).size).toBe(0);
    expect(unsupportedFormatMessage(['wav24'], new Set())).toMatch(/without the soxr resampler/);
  });

  it('refuses nothing when the probe itself is broken — a bad probe must not block jobs', async () => {
    const logged: string[] = [];
    process.env.PATH = stubFfmpeg('anullsrc'); // even the control run fails: the box, not FFmpeg
    expect([...(await encodableFormats((m) => logged.push(m)))].sort()).toEqual([...ENCODE_FORMATS].sort());
    expect(logged.join(' ')).toMatch(/could not write even a plain WAV/);

    resetEncodableFormats();
    process.env.PATH = '/nonexistent'; // ffmpeg not installed at all
    expect((await encodableFormats()).size).toBe(ENCODE_FORMATS.length);
  });

  it('probes once per process, however many callers ask', async () => {
    process.env.PATH = `${stubFfmpeg('libmp3lame')}:${realPath}`;
    const [a, b] = await Promise.all([encodableFormats(), encodableFormats()]);
    expect(a).toBe(b); // same Set identity: one probe, shared
    process.env.PATH = realPath; // a re-probe would now find mp3
    expect((await encodableFormats()).has('mp3')).toBe(false);
  });
});

describe('unsupportedFormatMessage', () => {
  const all = new Set(ENCODE_FORMATS);

  it('says nothing when every format asked for can be written', () => {
    expect(unsupportedFormatMessage(['wav24', 'mp3'], all)).toBeNull();
    expect(unsupportedFormatMessage([], all)).toBeNull();
  });

  it('names what is missing, why, and what to ask for instead', () => {
    const msg = unsupportedFormatMessage(['wav24', 'mp3'], new Set(['wav24', 'wav16', 'flac'] as const));
    expect(msg).toMatch(/cannot write mp3/);
    expect(msg).toMatch(/without libmp3lame/);
    expect(msg).toMatch(/Ask for flac, wav16, wav24 instead/);
  });

  it('ignores a format it does not encode at all, leaving that to the request validator', () => {
    expect(unsupportedFormatMessage(['ogg'], all)).toBeNull();
  });
});

/**
 * The point of the probe: a format this host cannot write is refused at submit, not
 * four minutes later in the pipeline's last stage with the separation already paid for.
 */
describe('POST /v1/jobs against a limited FFmpeg', () => {
  const io: ModelIO = { ...PRIMARY_SEPARATION_MODEL.io!, segmentFrames: 44_100 };
  const runner: SegmentRunner = { io, async run() { return new Float32Array(io.stems.length * 2 * io.segmentFrames); } };
  let dir: string;
  let base: string;
  let store: JobStore;
  let close: () => Promise<void>;

  const body = (formats: readonly string[]): CreateJobRequest => ({
    scope: 'full',
    options: { refinePiano: false, formats: formats as CreateJobRequest['options']['formats'] },
    input: { filename: 'x.wav', bytes: 1024, contentType: 'audio/wav', durationSec: 2.5 },
    clientModelSha256: null,
    idempotencyKey: `fmt-${Math.random().toString(36).slice(2, 12)}`,
  });
  const post = (b: CreateJobRequest) =>
    fetch(`${base}/v1/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'stemsplit-fmt-'));
    store = new JobStore(join(dir, 'jobs'));
    await store.load();
    const worker = new JobWorker({ store, runner, modelLabel: 'fake', rtf: 0.1, signUrl: (id, f, e) => signedUrl(base, 's', `/v1/jobs/${id}/stems/${f}`, e) });
    const server = createApiServer({
      store, worker, primary: PRIMARY_SEPARATION_MODEL, publicBaseUrl: () => base, signingSecret: 's', corsOrigin: '*',
      encodable: new Set(['wav24', 'wav16', 'flac'] as const), // a build without libmp3lame
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => new Promise<void>((r) => server.close(() => r()));
  });
  afterAll(async () => {
    await close();
    await rm(dir, { recursive: true, force: true });
  });

  it('refuses MP3 with a message naming the cause, and stores no job', async () => {
    const before = store.all().length;
    const res = await post(body(['wav24', 'mp3']));
    expect(res.status).toBe(422);
    const json = (await res.json()) as { error: { code: string; message: string } };
    expect(json.error.code).toBe('unsupported_format');
    expect(json.error.message).toMatch(/cannot write mp3/);
    expect(json.error.message).toMatch(/libmp3lame/);
    // Refused before store.create, so nothing is left behind for the sweeper.
    expect(store.all().length).toBe(before);
  });

  it('accepts what the host can write', async () => {
    const res = await post(body(['wav24', 'flac']));
    expect(res.status).toBe(201);
  });
});
