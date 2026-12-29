import { describe, expect, it, vi } from 'vitest';
import { buildS3ObjectUrl, S3FileStorageProvider, signS3Request } from './fileStorage';

describe('S3FileStorageProvider (cloud-agnostic China mainland object storage)', () => {
  const baseConfig = {
    endpoint: 'https://oss-cn-hangzhou.aliyuncs.com',
    region: 'cn-hangzhou',
    bucket: 'archai-assets',
    accessKeyId: 'AKID_TEST_12345',
    secretAccessKey: 'SECRET_TEST_67890',
    forcePathStyle: false,
  };

  it('builds virtual-host URLs for Aliyun OSS / Tencent COS / Huawei OBS and path-style URLs for MinIO', () => {
    expect(buildS3ObjectUrl(baseConfig, 'users/u1/images/demo.png')).toBe(
      'https://archai-assets.oss-cn-hangzhou.aliyuncs.com/users/u1/images/demo.png',
    );

    expect(
      buildS3ObjectUrl(
        { endpoint: 'http://minio:9000', bucket: 'archai-assets', forcePathStyle: true },
        'users/u1/models/house 01.glb',
      ),
    ).toBe('http://minio:9000/archai-assets/users/u1/models/house%2001.glb');
  });

  it('signs requests with deterministic AWS4-HMAC-SHA256 headers', () => {
    const signed = signS3Request({
      config: baseConfig,
      method: 'PUT',
      key: 'users/u1/images/test.png',
      body: Buffer.from('hello-archai'),
      contentType: 'image/png',
      now: new Date('2026-08-01T10:20:30.000Z'),
    });

    expect(signed.url).toBe('https://archai-assets.oss-cn-hangzhou.aliyuncs.com/users/u1/images/test.png');
    expect(signed.headers['x-amz-date']).toBe('20260801T102030Z');
    expect(signed.headers['x-amz-content-sha256']).toMatch(/^[a-f0-9]{64}$/u);
    expect(signed.headers.Authorization).toContain(
      'AWS4-HMAC-SHA256 Credential=AKID_TEST_12345/20260801/cn-hangzhou/s3/aws4_request',
    );
    expect(signed.headers.Authorization).toContain('SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date');
    expect(signed.headers.Authorization).toMatch(/Signature=[a-f0-9]{64}$/u);
  });

  it('uploads images and models with custom CDN publicBaseUrl and keyPrefix', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
    const provider = new S3FileStorageProvider(
      {
        ...baseConfig,
        publicBaseUrl: 'https://cdn.archai.cn/',
        keyPrefix: 'prod',
      },
      fetchMock as unknown as typeof fetch,
    );

    const stored = await provider.uploadImage({
      userId: 'wx_user_1',
      filename: 'render.png',
      mimeType: 'image/png',
      content: Buffer.from([1, 2, 3, 4]),
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [requestUrl, requestInit] = fetchMock.mock.calls[0];
    expect(requestUrl).toBe(
      'https://archai-assets.oss-cn-hangzhou.aliyuncs.com/prod/users/wx_user_1/images/render.png',
    );
    expect(requestInit.method).toBe('PUT');
    expect(stored.storageProvider).toBe('s3');
    expect(stored.publicUrl).toBe('https://cdn.archai.cn/prod/users/wx_user_1/images/render.png');
    expect(stored.size).toBe(4);
  });

  it('deletes objects cleanly and tolerates 404 on already-removed keys', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 404 }));
    const provider = new S3FileStorageProvider(baseConfig, fetchMock as unknown as typeof fetch);

    await expect(provider.deleteFile('users/u1/images/missing.png')).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith(
      'https://archai-assets.oss-cn-hangzhou.aliyuncs.com/users/u1/images/missing.png',
      expect.objectContaining({ method: 'DELETE' }),
    );
  });
});
