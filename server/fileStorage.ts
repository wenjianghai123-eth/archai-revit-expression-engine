import { createHash, createHmac, randomUUID } from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createClient, SupabaseClient } from '@supabase/supabase-js';

export const uploadsDir = path.resolve(process.cwd(), process.env.UPLOADS_DIR || 'uploads');
export const modelUploadsDir = path.join(uploadsDir, 'models');
export const generatedUploadsDir = path.join(uploadsDir, 'generated');

export type StorageProviderKind = 'local' | 'supabase' | 's3';

export interface StoredFile {
  url: string;
  publicUrl: string;
  path: string;
  storageProvider: StorageProviderKind;
  filename: string;
  mimeType: string;
  size: number;
}

export interface FileStorageProvider {
  ensureReady(): Promise<void>;
  uploadImage(input: FileUploadInput): Promise<StoredFile>;
  uploadModel(input: FileUploadInput): Promise<StoredFile>;
  getPublicUrl(filename: string): string;
  deleteFile(filename: string): Promise<void>;
}

export interface FileUploadInput {
  content: Buffer;
  filename: string;
  mimeType: string;
  userId?: string;
}

export interface S3StorageConfig {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  publicBaseUrl?: string;
  forcePathStyle: boolean;
  keyPrefix?: string;
}

export class LocalFileStorageProvider implements FileStorageProvider {
  async ensureReady(): Promise<void> {
    await mkdir(uploadsDir, { recursive: true });
    await mkdir(modelUploadsDir, { recursive: true });
    await mkdir(generatedUploadsDir, { recursive: true });
  }

  async uploadImage(input: FileUploadInput): Promise<StoredFile> {
    const filename = input.filename;
    const filePath = path.join(uploadsDir, filename);
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, input.content);

    return {
      url: this.getPublicUrl(filename),
      publicUrl: this.getPublicUrl(filename),
      path: filename.replace(/\\/g, '/'),
      storageProvider: 'local',
      filename,
      mimeType: input.mimeType,
      size: input.content.length,
    };
  }

  async uploadModel(input: FileUploadInput): Promise<StoredFile> {
    const filename = `models/${input.filename}`;
    const filePath = path.join(uploadsDir, filename);
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, input.content);

    return {
      url: this.getPublicUrl(filename),
      publicUrl: this.getPublicUrl(filename),
      path: filename.replace(/\\/g, '/'),
      storageProvider: 'local',
      filename,
      mimeType: input.mimeType,
      size: input.content.length,
    };
  }

  getPublicUrl(filename: string): string {
    return `/uploads/${filename.replace(/\\/g, '/')}`;
  }

  async deleteFile(filename: string): Promise<void> {
    const candidates = [
      path.resolve(uploadsDir, filename),
      path.resolve(modelUploadsDir, filename),
    ];

    for (const candidate of candidates) {
      if (!candidate.startsWith(uploadsDir)) continue;
      await unlink(candidate).then(() => undefined).catch(() => undefined);
    }
  }
}

export class SupabaseFileStorageProvider implements FileStorageProvider {
  private readonly client: SupabaseClient;
  private readonly bucket: string;

  constructor() {
    const supabaseUrl = process.env.SUPABASE_URL;
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const bucket = process.env.SUPABASE_STORAGE_BUCKET;

    if (!supabaseUrl || !serviceRoleKey || !bucket) {
      throw new Error(
        'FILE_STORAGE=supabase requires SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, and SUPABASE_STORAGE_BUCKET.',
      );
    }

    this.client = createClient(supabaseUrl, serviceRoleKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    });
    this.bucket = bucket;
  }

  async ensureReady(): Promise<void> {
    const { error } = await this.client.storage.from(this.bucket).list('', { limit: 1 });
    if (error) {
      throw new Error(`Supabase file storage is not ready: ${error.message}`);
    }
  }

  uploadImage(input: FileUploadInput): Promise<StoredFile> {
    return this.uploadFile(`users/${input.userId || 'unknown'}/images/${input.filename}`, input);
  }

  uploadModel(input: FileUploadInput): Promise<StoredFile> {
    return this.uploadFile(`users/${input.userId || 'unknown'}/models/${input.filename}`, input);
  }

  getPublicUrl(filename: string): string {
    const { data } = this.client.storage.from(this.bucket).getPublicUrl(filename);
    return data.publicUrl;
  }

  async deleteFile(filename: string): Promise<void> {
    const { error } = await this.client.storage.from(this.bucket).remove([filename]);
    if (error) {
      throw new Error(`Supabase file delete failed: ${error.message}`);
    }
  }

  private async uploadFile(filename: string, input: FileUploadInput): Promise<StoredFile> {
    const { error } = await this.client.storage.from(this.bucket).upload(filename, input.content, {
      contentType: input.mimeType,
      upsert: false,
    });

    if (error) {
      throw new Error(`Supabase file upload failed: ${error.message}`);
    }

    return {
      url: this.getPublicUrl(filename),
      publicUrl: this.getPublicUrl(filename),
      path: filename,
      storageProvider: 'supabase',
      filename,
      mimeType: input.mimeType,
      size: input.content.length,
    };
  }
}

/**
 * 通用 S3 兼容对象存储实现（基于 AWS Signature Version 4，无第三方重型 SDK 依赖）。
 * 兼容：阿里云 OSS、腾讯云 COS、华为云 OBS、七牛云 Kodo、火山引擎 TOS、自建 MinIO。
 */
export class S3FileStorageProvider implements FileStorageProvider {
  private readonly config: S3StorageConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(config?: Partial<S3StorageConfig>, fetchImpl: typeof fetch = fetch) {
    const endpoint = (config?.endpoint ?? process.env.S3_ENDPOINT ?? '').trim().replace(/\/+$/u, '');
    const bucket = (config?.bucket ?? process.env.S3_BUCKET ?? '').trim();
    const accessKeyId = (config?.accessKeyId ?? process.env.S3_ACCESS_KEY_ID ?? '').trim();
    const secretAccessKey = (config?.secretAccessKey ?? process.env.S3_SECRET_ACCESS_KEY ?? '').trim();
    const region = (config?.region ?? process.env.S3_REGION ?? 'cn-east-1').trim() || 'cn-east-1';
    const publicBaseUrl = (config?.publicBaseUrl ?? process.env.S3_PUBLIC_BASE_URL ?? '').trim().replace(/\/+$/u, '') || undefined;
    const keyPrefix = (config?.keyPrefix ?? process.env.S3_KEY_PREFIX ?? '').trim().replace(/^\/+|\/+$/gu, '') || undefined;
    const forcePathStyle = config?.forcePathStyle ?? parseBooleanEnv(process.env.S3_FORCE_PATH_STYLE, false);

    if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
      throw new Error(
        'FILE_STORAGE=s3 需要配置 S3_ENDPOINT、S3_BUCKET、S3_ACCESS_KEY_ID 和 S3_SECRET_ACCESS_KEY。',
      );
    }

    this.config = {
      endpoint,
      region,
      bucket,
      accessKeyId,
      secretAccessKey,
      publicBaseUrl,
      forcePathStyle,
      keyPrefix,
    };
    this.fetchImpl = fetchImpl;
  }

  async ensureReady(): Promise<void> {
    const signed = signS3Request({
      config: this.config,
      method: 'HEAD',
      key: '',
    });
    const response = await this.fetchImpl(signed.url, {
      method: 'HEAD',
      headers: signed.headers,
    });

    if (!response.ok && response.status !== 405) {
      throw new Error(`S3 对象存储连通性检查失败（HTTP ${response.status}），请确认 Bucket 名称、Endpoint、Region 和 AK/SK 权限。`);
    }
  }

  uploadImage(input: FileUploadInput): Promise<StoredFile> {
    const key = this.buildObjectKey(`users/${sanitizeKeySegment(input.userId || 'unknown')}/images/${sanitizeRelativePath(input.filename)}`);
    return this.putObject(key, input);
  }

  uploadModel(input: FileUploadInput): Promise<StoredFile> {
    const key = this.buildObjectKey(`users/${sanitizeKeySegment(input.userId || 'unknown')}/models/${sanitizeRelativePath(input.filename)}`);
    return this.putObject(key, input);
  }

  getPublicUrl(key: string): string {
    const normalizedKey = sanitizeRelativePath(key);
    const encodedPath = encodeS3Path(normalizedKey);
    if (this.config.publicBaseUrl) {
      return `${this.config.publicBaseUrl}/${encodedPath}`;
    }
    return buildS3ObjectUrl(this.config, normalizedKey);
  }

  async deleteFile(key: string): Promise<void> {
    const normalizedKey = sanitizeRelativePath(key);
    const signed = signS3Request({
      config: this.config,
      method: 'DELETE',
      key: normalizedKey,
    });
    const response = await this.fetchImpl(signed.url, {
      method: 'DELETE',
      headers: signed.headers,
    });

    if (!response.ok && response.status !== 404) {
      const detail = await response.text().catch(() => '');
      throw new Error(`S3 文件删除失败（HTTP ${response.status}）${detail ? `: ${detail.slice(0, 200)}` : ''}`);
    }
  }

  private buildObjectKey(relativePath: string): string {
    const clean = sanitizeRelativePath(relativePath);
    return this.config.keyPrefix ? `${this.config.keyPrefix}/${clean}` : clean;
  }

  private async putObject(key: string, input: FileUploadInput): Promise<StoredFile> {
    const signed = signS3Request({
      config: this.config,
      method: 'PUT',
      key,
      body: input.content,
      contentType: input.mimeType || 'application/octet-stream',
      extraHeaders: {
        'cache-control': 'public, max-age=31536000, immutable',
      },
    });

    const response = await this.fetchImpl(signed.url, {
      method: 'PUT',
      headers: signed.headers,
      body: new Uint8Array(input.content),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`S3 文件上传失败（HTTP ${response.status}）${detail ? `: ${detail.slice(0, 240)}` : ''}`);
    }

    const publicUrl = this.getPublicUrl(key);
    return {
      url: publicUrl,
      publicUrl,
      path: key,
      storageProvider: 's3',
      filename: key,
      mimeType: input.mimeType,
      size: input.content.length,
    };
  }
}

export function buildS3ObjectUrl(config: Pick<S3StorageConfig, 'endpoint' | 'bucket' | 'forcePathStyle'>, key: string): string {
  const endpointUrl = new URL(config.endpoint);
  const encodedKey = key ? encodeS3Path(key) : '';
  const basePath = endpointUrl.pathname.replace(/\/+$/u, '');

  if (config.forcePathStyle) {
    endpointUrl.pathname = `${basePath}/${encodeURIComponent(config.bucket)}${encodedKey ? `/${encodedKey}` : ''}`;
    return endpointUrl.toString();
  }

  endpointUrl.hostname = `${config.bucket}.${endpointUrl.hostname}`;
  endpointUrl.pathname = `${basePath}/${encodedKey}`;
  return endpointUrl.toString();
}

export function signS3Request(input: {
  config: S3StorageConfig;
  method: 'GET' | 'HEAD' | 'PUT' | 'DELETE';
  key: string;
  body?: Buffer;
  contentType?: string;
  extraHeaders?: Record<string, string>;
  now?: Date;
}): { url: string; headers: Record<string, string> } {
  const urlString = buildS3ObjectUrl(input.config, input.key);
  const parsedUrl = new URL(urlString);
  const now = input.now ?? new Date();
  const amzDate = formatAmzDate(now);
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(input.body ?? Buffer.alloc(0));

  const canonicalHeadersMap: Record<string, string> = {
    host: parsedUrl.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  if (input.contentType) {
    canonicalHeadersMap['content-type'] = input.contentType;
  }
  if (input.extraHeaders) {
    for (const [headerName, headerValue] of Object.entries(input.extraHeaders)) {
      canonicalHeadersMap[headerName.toLowerCase()] = headerValue.trim();
    }
  }

  const sortedHeaderKeys = Object.keys(canonicalHeadersMap).sort();
  const canonicalHeaders = sortedHeaderKeys
    .map(key => `${key}:${canonicalHeadersMap[key].replace(/\s+/gu, ' ')}\n`)
    .join('');
  const signedHeaders = sortedHeaderKeys.join(';');

  const canonicalQuery = [...parsedUrl.searchParams.entries()]
    .sort(([aKey, aVal], [bKey, bVal]) => aKey.localeCompare(bKey) || aVal.localeCompare(bVal))
    .map(([k, v]) => `${awsEncode(k)}=${awsEncode(v)}`)
    .join('&');

  const canonicalRequest = [
    input.method,
    parsedUrl.pathname || '/',
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${input.config.region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = deriveSigningKey(input.config.secretAccessKey, dateStamp, input.config.region, 's3');
  const signature = hmacHex(signingKey, stringToSign);
  const authorization = `AWS4-HMAC-SHA256 Credential=${input.config.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const headers: Record<string, string> = {
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    Authorization: authorization,
  };
  if (input.contentType) {
    headers['Content-Type'] = input.contentType;
  }
  if (input.extraHeaders) {
    for (const [headerName, headerValue] of Object.entries(input.extraHeaders)) {
      headers[headerName] = headerValue;
    }
  }

  return { url: urlString, headers };
}

function deriveSigningKey(secretKey: string, dateStamp: string, region: string, service: string): Buffer {
  const kDate = hmacRaw(Buffer.from(`AWS4${secretKey}`, 'utf8'), dateStamp);
  const kRegion = hmacRaw(kDate, region);
  const kService = hmacRaw(kRegion, service);
  return hmacRaw(kService, 'aws4_request');
}

function hmacRaw(key: Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function hmacHex(key: Buffer, data: string): string {
  return createHmac('sha256', key).update(data, 'utf8').digest('hex');
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function formatAmzDate(date: Date): string {
  return date.toISOString().replace(/[:-]|\.\d{3}/gu, '');
}

function awsEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/gu, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeS3Path(key: string): string {
  return key
    .split('/')
    .filter(Boolean)
    .map(segment => awsEncode(segment))
    .join('/');
}

function sanitizeKeySegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/gu, '_') || 'unknown';
}

function sanitizeRelativePath(value: string): string {
  return value.replace(/\\/gu, '/').replace(/^\/+/u, '').replace(/\/+/gu, '/');
}

function parseBooleanEnv(value: string | undefined, fallback: boolean): boolean {
  if (!value) return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  return fallback;
}

export const fileStorageProvider: FileStorageProvider = createFileStorageProvider();

export function createStoredFilename(extension: string, prefix?: string): string {
  return `${Date.now()}-${randomUUID()}${prefix ? `-${prefix}` : ''}.${extension}`;
}

export function createFileStorageProvider(mode = process.env.FILE_STORAGE || 'local'): FileStorageProvider {
  if (mode === 'local') {
    return new LocalFileStorageProvider();
  }

  if (mode === 'supabase') {
    return new SupabaseFileStorageProvider();
  }

  if (mode === 's3') {
    return new S3FileStorageProvider();
  }

  throw new Error(`Unsupported FILE_STORAGE=${mode}. Expected "local", "supabase", or "s3".`);
}
