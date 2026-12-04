/**
 * The cross-site write guard and the CORS allow-list (http.ts).
 *
 * The attack these are against needs no preflight and no readable reply: a page the user
 * visits does `fetch(server + '/v1/jobs', {method: 'POST', mode: 'no-cors', body})`, the
 * browser sends it as a simple request with a `text/plain` content type, and a server that
 * parses the body anyway has queued a job for whoever asked. So the tests below send exactly
 * that shape — an unannounced JSON body with a foreign `Origin` — and assert it is refused
 * before `store.create` can run.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CreateJobRequest, ModelIO, SegmentRunner } from '@stemsplit/core';
import { PRIMARY_SEPARATION_MODEL } from '@stemsplit/core';
import { corsEchoFor, crossSiteWrite, createApiServer, parseAllowedOrigins, signedUrl } from '../src/http.ts';
import { JobStore } from '../src/job-store.ts';
import { JobWorker } from '../src/worker.ts';

const ALLOWED = 'https://quantumq1981.github.io,http://localhost:4173';
const io: ModelIO = { ...PRIMARY_SEPARATION_MODEL.io!, segmentFrames: 44_100 };
const runner: SegmentRunner = { io, async run() { return new Float32Array(io.stems.length * 2 * io.segmentFrames); } };

const request = (): CreateJobRequest => ({
  scope: 'full',
  options: { refinePiano: false, formats: ['wav24'] },
  input: { filename: 'x.wav', bytes: 1024, contentType: 'audio/wav', durationSec: 2.5 },
  clientModelSha256: null,
  idempotencyKey: `origin-${Math.random().toString(36).slice(2, 12)}`,
});

let dir: string;
let base: string;
let store: JobStore;
let close: () => Promise<void>;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'stemsplit-origin-'));
  store = new JobStore(join(dir, 'jobs'));
  await store.load();
  const worker = new JobWorker({
    store, runner, modelLabel: 'fake', rtf: 0.1,
    signUrl: (id, file, exp) => signedUrl(base, 'secret', `/v1/jobs/${id}/stems/${file}`, exp),
  });
  const server = createApiServer({
    store, worker, primary: PRIMARY_SEPARATION_MODEL,
    publicBaseUrl: () => base, signingSecret: 'secret', corsOrigin: ALLOWED,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => new Promise((r) => server.close(() => r()));
});

afterAll(async () => {
  await close();
  await rm(dir, { recursive: true, force: true });
});

const post = (origin?: string, contentType = 'text/plain;charset=UTF-8') =>
  fetch(`${base}/v1/jobs`, {
    method: 'POST',
    headers: origin ? { 'content-type': contentType, origin } : { 'content-type': contentType },
    body: JSON.stringify(request()),
  });

describe('parseAllowedOrigins', () => {
  it('reads a comma-separated list and ignores a trailing slash', () => {
    const set = parseAllowedOrigins(' https://a.example/ ,https://b.example ');
    expect(set).not.toBeNull();
    expect([...set!]).toEqual(['https://a.example', 'https://b.example']);
  });

  it('treats * as every origin', () => {
    expect(parseAllowedOrigins('*')).toBeNull();
    expect(parseAllowedOrigins(' * ')).toBeNull();
  });
});

describe('corsEchoFor', () => {
  const set = parseAllowedOrigins(ALLOWED);

  it('echoes an allowed origin, never a wildcard', () => {
    expect(corsEchoFor(set, 'http://localhost:4173')).toBe('http://localhost:4173');
  });

  it('echoes nothing for an origin that is not on the list', () => {
    expect(corsEchoFor(set, 'https://evil.example')).toBeNull();
  });

  it('sends no header when the request carries no Origin', () => {
    expect(corsEchoFor(set, undefined)).toBeNull();
  });

  it('answers * only when every origin is allowed', () => {
    expect(corsEchoFor(null, 'https://evil.example')).toBe('*');
  });
});

describe('crossSiteWrite', () => {
  const set = parseAllowedOrigins(ALLOWED);

  it('refuses every unsafe method from a foreign origin', () => {
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE', 'post']) {
      expect(crossSiteWrite(set, m, 'https://evil.example')).toBe(true);
    }
  });

  it('allows the same methods from an allowed origin', () => {
    expect(crossSiteWrite(set, 'POST', 'https://quantumq1981.github.io')).toBe(false);
  });

  it('allows reads from anywhere — only the reply is withheld, by CORS', () => {
    for (const m of ['GET', 'HEAD', 'OPTIONS']) {
      expect(crossSiteWrite(set, m, 'https://evil.example')).toBe(false);
    }
  });

  it('allows a client that sends no Origin: not a browser, and nothing better is knowable here', () => {
    expect(crossSiteWrite(set, 'POST', undefined)).toBe(false);
  });

  it('refuses nothing when every origin is allowed', () => {
    expect(crossSiteWrite(null, 'POST', 'https://evil.example')).toBe(false);
  });
});

describe('POST /v1/jobs over HTTP', () => {
  it('refuses the no-preflight cross-site post and creates no job', async () => {
    const before = store.all().length;
    const res = await post('https://evil.example');
    expect(res.status).toBe(403);
    expect((await res.json() as { error: { code: string } }).error.code).toBe('origin_not_allowed');
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(store.all().length).toBe(before);
  });

  it('accepts the same body from the published PWA', async () => {
    const res = await post('https://quantumq1981.github.io', 'application/json');
    expect(res.status).toBe(201);
    expect(res.headers.get('access-control-allow-origin')).toBe('https://quantumq1981.github.io');
    expect(res.headers.get('vary')).toBe('Origin');
  });

  it('accepts a client with no Origin, e.g. the CLI', async () => {
    const res = await post(undefined, 'application/json');
    expect(res.status).toBe(201);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('answers a preflight from a foreign origin without granting it anything', async () => {
    const res = await fetch(`${base}/v1/jobs`, {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });
});
