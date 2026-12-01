import { describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';

describe('Datatrans Android return', () => {
  it('publishes the Android association at the origin root without authentication', async () => {
    const response = await request(app).get('/.well-known/assetlinks.json');
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/^application\/json/);
    expect(response.headers.location).toBeUndefined();
    expect(response.body[0].target).toEqual({
      namespace: 'android_app',
      package_name: 'com.driveluxury.client',
      sha256_cert_fingerprints: [
        'FA:C6:17:45:DC:09:03:78:6F:B9:ED:E6:2A:96:2B:39:9F:73:48:F0:BB:6F:89:9B:83:32:66:75:91:03:3B:9C',
      ],
    });
  });

  it('returns a public fallback without changing payment status', async () => {
    const response = await request(app).get('/datatrans/callback?status=success');
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers.location).toBeUndefined();
    expect(response.text).toContain('check your payment status');
  });
});
