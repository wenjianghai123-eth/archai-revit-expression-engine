import { describe, expect, it, vi } from 'vitest';
import {
  buildPostgresPoolConfig,
  PostgresStorageAdapter,
  type PostgresQueryable,
} from './postgresStorage';

describe('buildPostgresPoolConfig', () => {
  it('supports standard DATABASE_URL with optional TLS for China cloud PostgreSQL', () => {
    const cfg = buildPostgresPoolConfig({
      DATABASE_URL: 'postgres://archai:secret@pgm-bp1xxx.pg.rds.aliyuncs.com:5432/archai',
      DATABASE_SSL: 'require',
      PG_POOL_MAX: '20',
    });

    expect(cfg.connectionString).toContain('rds.aliyuncs.com');
    expect(cfg.ssl).toEqual({ rejectUnauthorized: false });
    expect(cfg.max).toBe(20);
  });

  it('supports discrete PGHOST/PGDATABASE/PGUSER env vars and throws when missing', () => {
    const cfg = buildPostgresPoolConfig({
      PGHOST: '10.0.0.12',
      PGPORT: '5433',
      PGDATABASE: 'archai_prod',
      PGUSER: 'archai',
      PGPASSWORD: 'pw',
    });
    expect(cfg.host).toBe('10.0.0.12');
    expect(cfg.port).toBe(5433);
    expect(cfg.database).toBe('archai_prod');

    expect(() => buildPostgresPoolConfig({})).toThrow(/DATA_BACKEND=postgres/u);
  });
});

describe('PostgresStorageAdapter', () => {
  it('resolves WeChat users by unionId first and falls back to openId', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'wx_u1',
            email: '',
            name: '张工',
            avatar_url: 'https://thirdwx.qlogo.cn/avatar.png',
            wechat_openid: 'openid_001',
            wechat_unionid: null,
            password_hash: null,
            role: 'member',
            status: 'active',
            created_at: new Date('2026-08-01T00:00:00.000Z'),
            updated_at: new Date('2026-08-01T00:00:00.000Z'),
          },
        ],
      });

    const adapter = new PostgresStorageAdapter({ query } as unknown as PostgresQueryable);
    const profile = await adapter.getUserProfileByWeChat({ openId: 'openid_001', unionId: 'unionid_001' });

    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0][0]).toContain('wechat_unionid = $1');
    expect(query.mock.calls[1][0]).toContain('wechat_openid = $1');
    expect(profile?.id).toBe('wx_u1');
    expect(profile?.name).toBe('张工');
    expect(profile?.avatarUrl).toBe('https://thirdwx.qlogo.cn/avatar.png');
  });

  it('invokes atomic PostgreSQL functions for credit adjustments and worker job claims', async () => {
    const now = new Date('2026-08-01T08:00:00.000Z');
    const query = vi.fn()
      .mockResolvedValueOnce({
        rows: [
          {
            balance_user_id: 'wx_u1',
            balance: 90,
            balance_updated_at: now,
            transaction_id: 'credit_tx_1',
            transaction_user_id: 'wx_u1',
            transaction_type: 'generate_charge',
            transaction_amount: -10,
            transaction_balance_after: 90,
            transaction_reason: 'style render',
            transaction_reference_type: 'generation_job',
            transaction_reference_id: 'job_1',
            transaction_created_at: now,
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ refunded: true }] });

    const adapter = new PostgresStorageAdapter({ query } as unknown as PostgresQueryable);

    const creditRes = await adapter.adjustCredits({
      userId: 'wx_u1',
      type: 'generate_charge',
      amount: -10,
      reason: 'style render',
      referenceType: 'generation_job',
      referenceId: 'job_1',
    });
    expect(creditRes?.balance.balance).toBe(90);
    expect(creditRes?.transaction.amount).toBe(-10);
    expect(query.mock.calls[0][0]).toContain('public.adjust_credits_atomic');

    const refunded = await adapter.refundGenerationJobOnce('job_1');
    expect(refunded).toBe(true);
    expect(query.mock.calls[1][0]).toContain('public.refund_generation_job_once');
  });
});
