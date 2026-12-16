import {
  CanActivate,
  ExecutionContext,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';
import { PrismaService } from '../../prisma/prisma.service';
import {
  isLookupableIdentifier,
  pickProjectByIdentifier,
  projectIdentifierConditions,
} from '../utils/project-identifier.util';

/** The project a request was authorized for, attached by ProjectOwnerGuard. */
export interface OwnedProject {
  id: string;
  ref: string;
  slug: string;
  status: string;
}

export type RequestWithOwnedProject = Request & {
  user?: { userId?: string };
  ownedProject?: OwnedProject;
};

/**
 * Lets a request through only when the signed-in platform user owns the
 * project named by the `:ref` (or `:identifier`) route parameter.
 *
 * Must run after AuthGuard. Projects the user does not own — and projects that
 * do not exist — get the same 404, so the guard does not reveal which projects
 * exist. On success the resolved project is attached to the request; handlers
 * must act on that project's canonical ref (see @OwnedProjectRef) rather than
 * the raw route parameter, which could also match a different project's slug.
 */
@Injectable()
export class ProjectOwnerGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<RequestWithOwnedProject>();

    const userId = req.user?.userId;
    if (typeof userId !== 'string' || userId.length === 0) {
      throw new UnauthorizedException('Authentication required');
    }

    const raw = req.params?.['ref'] ?? req.params?.['identifier'];
    const identifier = Array.isArray(raw) ? raw[0] : raw;
    if (!isLookupableIdentifier(identifier)) {
      throw new NotFoundException('Project not found');
    }

    const rows = await this.prisma.project.findMany({
      where: {
        ownerId: userId,
        status: { not: 'DELETED' },
        OR: projectIdentifierConditions(identifier),
      },
      select: { id: true, ref: true, slug: true, status: true },
      take: 3,
    });
    const project = pickProjectByIdentifier(rows, identifier);
    if (!project) {
      throw new NotFoundException('Project not found');
    }

    req.ownedProject = {
      id: project.id,
      ref: project.ref,
      slug: project.slug,
      status: String(project.status),
    };
    return true;
  }
}
