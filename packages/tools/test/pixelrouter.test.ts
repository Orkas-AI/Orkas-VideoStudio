import { describe, expect, it } from 'vitest';
import { nativeVideoRequest } from '../src/video/native.js';
import { pixelRouterImage } from '../src/pixelrouter.js';

const cfg = { provider: 'pixelrouter', api_key: 'pr_live_fixture' } as const;
const params = { prompt: 'An alpine lake', output: 'lake.mp4' };
describe('Pixel Router BYO generation', () => {
  it('preserves frames and binds receipts to a single live job', async () => {
    const first = 'https://example.org/first.png';
    const req = await nativeVideoRequest(cfg, { ...params, first_frame_url: first });
    expect(req.body).toMatchObject({ first_frame: first, duration: 5, max_cost: 0.8 });
    expect(req.headers).not.toHaveProperty('Idempotency-Key');
    expect(req.createHeaders?.['Idempotency-Key']).toBeTruthy();
    const id = 'live_' + '1'.repeat(36);
    expect(req.query(id).url).toBe(req.url + '/' + id);
    const job = { id, sandbox: false, status: 'unknown' };
    expect(req.state(job, id).state).toBe('pending');
    expect(() => req.state({ ...job, sandbox: true }, id)).toThrow();
    expect(() => req.query('../secret')).toThrow();
    expect(req.state({ ...job, status: 'completed', type: 'video', model: 'test/clip',
      output: 'https://example.org/output.mp4', cost_usd: 0.2 }, id).url).toBe('https://example.org/output.mp4');
  });
  it('refuses local references and incompatible video inputs before sending', async () => {
    await expect(pixelRouterImage({ ...params, reference_images: ['private.png'] }, cfg, params.prompt)).rejects.toThrow(/HTTPS/);
    await expect(nativeVideoRequest(cfg, { ...params, last_frame_url: 'https://example.org/end' })).rejects.toThrow(/first/);
  });
});
