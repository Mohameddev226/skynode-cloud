import { createParamDecorator, ExecutionContext, InternalServerErrorException } from '@nestjs/common';
import type { OwnedProject, RequestWithOwnedProject } from '../guards/project-owner.guard';

function ownedProjectFrom(ctx: ExecutionContext): OwnedProject {
  const req = ctx.switchToHttp().getRequest<RequestWithOwnedProject>();
  const project = req.ownedProject;
  if (!project) {
    // Only reachable if a route forgot ProjectOwnerGuard — fail closed.
    throw new InternalServerErrorException('Project authorization was not performed');
  }
  return project;
}

/**
 * The project ProjectOwnerGuard authorized for this request.
 *
 *   @UseGuards(AuthGuard, ProjectOwnerGuard)
 *   handler(@OwnedProjectInfo() project: OwnedProject) { ... }
 */
export const OwnedProjectInfo = createParamDecorator((_: unknown, ctx: ExecutionContext) =>
  ownedProjectFrom(ctx),
);

/** The canonical ref of the project ProjectOwnerGuard authorized for this request. */
export const OwnedProjectRef = createParamDecorator(
  (_: unknown, ctx: ExecutionContext) => ownedProjectFrom(ctx).ref,
);
