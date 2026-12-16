import {
  Injectable,
  Logger,
  BadRequestException,
  NotFoundException,
  ConflictException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  S3Client,
  ListBucketsCommand,
  CreateBucketCommand,
  DeleteBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadBucketCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { PrismaService } from '../prisma/prisma.service';
import { resolveS3Settings } from '../config/storage.config';
import {
  isLookupableIdentifier,
  pickProjectByIdentifier,
  projectIdentifierConditions,
} from '../common/utils/project-identifier.util';

export interface StorageBucket {
  name: string;
  originalName: string;
  createdAt: Date;
  isPublic: boolean;
}

export interface StorageFile {
  key: string;
  name: string;
  size: number;
  lastModified: Date;
  contentType?: string;
}

export interface StorageStats {
  totalBuckets: number;
  totalFiles: number;
  totalSizeBytes: number;
}

@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);
  private readonly s3Client?: S3Client;
  /** Origin of the S3 API in use (no credentials), or undefined when storage is off. */
  readonly endpoint?: string;

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
  ) {
    const keys = [
      'NODE_ENV',
      'S3_ENDPOINT',
      'S3_REGION',
      'S3_ACCESS_KEY_ID',
      'S3_SECRET_ACCESS_KEY',
      'S3_FORCE_PATH_STYLE',
      'MINIO_ENDPOINT',
      'MINIO_PORT',
      'MINIO_USE_SSL',
      'MINIO_ACCESS_KEY',
      'MINIO_SECRET_KEY',
      'MINIO_REGION',
    ] as const;
    const env: Record<string, string | undefined> = {};
    for (const key of keys) {
      const value = this.config.get<string | number | boolean>(key);
      env[key] = value === undefined || value === null ? undefined : String(value);
    }

    const s3 = resolveS3Settings(env);
    if (s3.status === 'ok') {
      this.endpoint = s3.settings.endpoint;
      this.s3Client = new S3Client({
        endpoint: s3.settings.endpoint,
        region: s3.settings.region,
        credentials: {
          accessKeyId: s3.settings.accessKeyId,
          secretAccessKey: s3.settings.secretAccessKey,
        },
        forcePathStyle: s3.settings.forcePathStyle,
      });
      this.logger.log(`Storage: S3-compatible API at ${s3.settings.endpoint} (${s3.settings.source})`);
    } else if (s3.status === 'invalid') {
      this.logger.error(`Storage: settings are invalid, file storage is OFF: ${s3.problems.join('; ')}`);
    } else {
      this.logger.warn('Storage: S3_ENDPOINT is not set, file storage is OFF (storage requests answer 503)');
    }
  }

  /** The S3 client, or 503 when file storage is not configured. */
  private client(): S3Client {
    if (!this.s3Client) throw new ServiceUnavailableException('File storage is not configured');
    return this.s3Client;
  }

  private async resolveProjectRef(identifier: string): Promise<string> {
    if (!isLookupableIdentifier(identifier)) {
      throw new NotFoundException('Project not found');
    }
    const rows = await this.prisma.project.findMany({
      where: {
        status: { not: 'DELETED' },
        OR: projectIdentifierConditions(identifier),
      },
      select: { id: true, ref: true, slug: true },
      take: 3,
    });
    // Deterministic: an exact ref match always wins over another project's look-alike slug.
    const project = pickProjectByIdentifier(rows, identifier);
    if (!project) throw new NotFoundException(`Project "${identifier}" not found`);
    return project.ref;
  }

  getTenantBucketPrefix(projectRef: string): string {
    return `skynode-p-${projectRef}-`;
  }

  getTenantBucketName(projectRef: string, bucketName: string): string {
    const prefix = this.getTenantBucketPrefix(projectRef);
    if (bucketName.startsWith(prefix)) return bucketName;
    return `${prefix}${bucketName.toLowerCase()}`;
  }

  extractOriginalBucketName(projectRef: string, tenantBucketName: string): string {
    const prefix = this.getTenantBucketPrefix(projectRef);
    if (tenantBucketName.startsWith(prefix)) {
      return tenantBucketName.slice(prefix.length);
    }
    return tenantBucketName;
  }

  async listBuckets(identifier: string): Promise<StorageBucket[]> {
    const projectRef = await this.resolveProjectRef(identifier);
    const s3 = this.client();
    const prefix = this.getTenantBucketPrefix(projectRef);

    try {
      const res = await s3.send(new ListBucketsCommand({}));
      const buckets = res.Buckets ?? [];

      return buckets
        .filter((b) => b.Name?.startsWith(prefix))
        .map((b) => ({
          name: b.Name!,
          originalName: this.extractOriginalBucketName(projectRef, b.Name!),
          createdAt: b.CreationDate ?? new Date(),
          isPublic: false,
        }));
    } catch (err: any) {
      this.logger.error(`Failed to list buckets: ${err.message}`);
      return [];
    }
  }

  async createBucket(
    identifier: string,
    bucketName: string,
    isPublic = false,
  ): Promise<StorageBucket> {
    const projectRef = await this.resolveProjectRef(identifier);
    const s3 = this.client();
    const tenantBucket = this.getTenantBucketName(projectRef, bucketName);

    try {
      await s3.send(new CreateBucketCommand({ Bucket: tenantBucket }));
      return {
        name: tenantBucket,
        originalName: bucketName.toLowerCase(),
        createdAt: new Date(),
        isPublic,
      };
    } catch (err: any) {
      if (err.name === 'BucketAlreadyOwnedByYou' || err.name === 'BucketAlreadyExists') {
        throw new ConflictException(`Bucket "${bucketName}" already exists`);
      }
      this.logger.error(`Failed to create bucket ${tenantBucket}: ${err.message}`);
      throw new BadRequestException(`Could not create bucket: ${err.message}`);
    }
  }

  async deleteBucket(identifier: string, bucketName: string): Promise<void> {
    const projectRef = await this.resolveProjectRef(identifier);
    const s3 = this.client();
    const tenantBucket = this.getTenantBucketName(projectRef, bucketName);

    try {
      // Check if bucket has objects
      const objects = await s3.send(
        new ListObjectsV2Command({ Bucket: tenantBucket, MaxKeys: 1 }),
      );
      if (objects.KeyCount && objects.KeyCount > 0) {
        throw new BadRequestException('Bucket is not empty. Delete all objects first.');
      }
      await s3.send(new DeleteBucketCommand({ Bucket: tenantBucket }));
    } catch (err: any) {
      if (err instanceof BadRequestException) throw err;
      throw new NotFoundException(`Bucket "${bucketName}" not found or delete failed`);
    }
  }

  async listFiles(
    identifier: string,
    bucketName: string,
    prefix?: string,
  ): Promise<StorageFile[]> {
    const projectRef = await this.resolveProjectRef(identifier);
    const s3 = this.client();
    const tenantBucket = this.getTenantBucketName(projectRef, bucketName);

    try {
      const res = await s3.send(
        new ListObjectsV2Command({
          Bucket: tenantBucket,
          Prefix: prefix,
        }),
      );

      return (res.Contents ?? []).map((item) => ({
        key: item.Key ?? '',
        name: item.Key?.split('/').pop() ?? item.Key ?? '',
        size: item.Size ?? 0,
        lastModified: item.LastModified ?? new Date(),
      }));
    } catch (err: any) {
      this.logger.error(`Failed to list files in ${tenantBucket}: ${err.message}`);
      return [];
    }
  }

  async getUploadUrl(
    identifier: string,
    bucketName: string,
    fileName: string,
    contentType = 'application/octet-stream',
  ): Promise<{ uploadUrl: string; key: string; bucket: string }> {
    const projectRef = await this.resolveProjectRef(identifier);
    const s3 = this.client();
    const tenantBucket = this.getTenantBucketName(projectRef, bucketName);
    const key = `${Date.now()}-${fileName.replace(/[^a-zA-Z0-9._-]/g, '_')}`;

    const command = new PutObjectCommand({
      Bucket: tenantBucket,
      Key: key,
      ContentType: contentType,
    });

    const uploadUrl = await getSignedUrl(s3, command, { expiresIn: 900 });

    return {
      uploadUrl,
      key,
      bucket: bucketName,
    };
  }

  async getDownloadUrl(
    identifier: string,
    bucketName: string,
    key: string,
  ): Promise<{ downloadUrl: string; key: string; expiresIn: number }> {
    const projectRef = await this.resolveProjectRef(identifier);
    const s3 = this.client();
    const tenantBucket = this.getTenantBucketName(projectRef, bucketName);

    const command = new GetObjectCommand({
      Bucket: tenantBucket,
      Key: key,
    });

    const expiresIn = 3600;
    const downloadUrl = await getSignedUrl(s3, command, { expiresIn });

    return {
      downloadUrl,
      key,
      expiresIn,
    };
  }

  async deleteFile(identifier: string, bucketName: string, key: string): Promise<void> {
    const projectRef = await this.resolveProjectRef(identifier);
    const s3 = this.client();
    const tenantBucket = this.getTenantBucketName(projectRef, bucketName);

    try {
      await s3.send(
        new DeleteObjectCommand({
          Bucket: tenantBucket,
          Key: key,
        }),
      );
    } catch (err: any) {
      throw new BadRequestException(`Could not delete file: ${err.message}`);
    }
  }

  async getStats(identifier: string): Promise<StorageStats> {
    const buckets = await this.listBuckets(identifier);
    let totalFiles = 0;
    let totalSizeBytes = 0;

    for (const b of buckets) {
      const files = await this.listFiles(identifier, b.originalName);
      totalFiles += files.length;
      totalSizeBytes += files.reduce((acc, f) => acc + f.size, 0);
    }

    return {
      totalBuckets: buckets.length,
      totalFiles,
      totalSizeBytes,
    };
  }
}
