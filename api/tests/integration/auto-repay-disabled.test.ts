import request from 'supertest';
import { createApp } from '../../src/app';
import { runAutoRepay } from '../../src/modules/auto-repay/auto-repay.runner';
import { closeConnections, createUserWithWallet, resetDatabase } from '../helpers/factories';

const app = createApp();

describe('Auto-repay without AUTO_REPAY_ENABLED=true', () => {
  beforeEach(resetDatabase);
  afterAll(closeConnections);

  it('has no endpoints and collects nothing', async () => {
    const { token } = await createUserWithWallet(0);
    const auth = { Authorization: `Bearer ${token}` };
    expect((await request(app).put('/loans/1/auto-repay').set(auth).send({ enabled: true })).status).toBe(404);
    expect((await request(app).get('/loans/1/auto-repay/attempts').set(auth)).status).toBe(404);
    expect((await request(app).get('/notifications').set(auth)).status).toBe(404);
    expect(await runAutoRepay()).toBe(0);
  });
});
