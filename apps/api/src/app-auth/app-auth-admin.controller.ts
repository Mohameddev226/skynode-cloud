import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
  ParseIntPipe,
  DefaultValuePipe,
} from '@nestjs/common';
import { AppAuthService } from './app-auth.service';
import { AppAuthExtensionsService } from './app-auth-extensions.service';
import { AppRegisterDto, UpdateAuthProviderDto } from './dto/app-auth.dto';
import { AuthGuard } from '../common/guards/auth.guard';
import { ProjectOwnerGuard } from '../common/guards/project-owner.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { OwnedProjectRef } from '../common/decorators/owned-project.decorator';

/**
 * Project-auth administration (dashboard) endpoints.
 *
 * Every route requires a platform session (AuthGuard) AND ownership of the
 * project in the URL (ProjectOwnerGuard). The guards sit on the class, so a
 * route added here later cannot skip them. Handlers act on the canonical ref
 * the guard resolved, never on the raw `:ref` parameter.
 */
@Controller('projects/:ref/auth/admin')
@UseGuards(AuthGuard, ProjectOwnerGuard)
export class AppAuthAdminController {
  constructor(
    private readonly appAuthService: AppAuthService,
    private readonly appAuthExtensions: AppAuthExtensionsService,
  ) {}

  @Get('stats')
  async getStats(@OwnedProjectRef() ref: string) {
    return this.appAuthService.getStats(ref);
  }

  @Post('users')
  async createUser(@OwnedProjectRef() ref: string, @Body() dto: AppRegisterDto) {
    return this.appAuthService.register(ref, dto.email, dto.password, dto.full_name);
  }

  @Get('users')
  async listUsers(
    @OwnedProjectRef() ref: string,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit: number,
  ) {
    return this.appAuthService.listUsers(ref, page, Math.min(limit, 100));
  }

  @Patch('users/:userId/ban')
  @HttpCode(HttpStatus.NO_CONTENT)
  async banUser(@OwnedProjectRef() ref: string, @Param('userId') userId: string) {
    await this.appAuthService.banUser(ref, userId, true);
  }

  @Patch('users/:userId/unban')
  @HttpCode(HttpStatus.NO_CONTENT)
  async unbanUser(@OwnedProjectRef() ref: string, @Param('userId') userId: string) {
    await this.appAuthService.banUser(ref, userId, false);
  }

  @Delete('users/:userId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteUser(@OwnedProjectRef() ref: string, @Param('userId') userId: string) {
    await this.appAuthService.deleteUser(ref, userId);
  }

  @Delete('users/:userId/mfa')
  @HttpCode(HttpStatus.NO_CONTENT)
  async resetUserMfa(
    @OwnedProjectRef() ref: string,
    @Param('userId') userId: string,
    @CurrentUser('userId') ownerId: string,
  ) {
    await this.appAuthExtensions.adminResetUserMfa(ref, ownerId, userId);
  }

  // ── Providers & sessions ──────────────────────────────────────────────────

  @Get('providers')
  async listAdminProviders(
    @OwnedProjectRef() ref: string,
    @CurrentUser('userId') ownerId: string,
  ) {
    return this.appAuthExtensions.listAdminProviders(ref, ownerId);
  }

  @Put('providers/:provider')
  async upsertAdminProvider(
    @OwnedProjectRef() ref: string,
    @Param('provider') provider: string,
    @CurrentUser('userId') ownerId: string,
    @Body() dto: UpdateAuthProviderDto,
  ) {
    return this.appAuthExtensions.upsertProvider(ref, ownerId, provider, dto);
  }

  @Delete('providers/:provider')
  async disableAdminProvider(
    @OwnedProjectRef() ref: string,
    @Param('provider') provider: string,
    @CurrentUser('userId') ownerId: string,
  ) {
    return this.appAuthExtensions.disableProvider(ref, ownerId, provider);
  }

  @Get('sessions')
  async adminListSessions(
    @OwnedProjectRef() ref: string,
    @Query('userId') userId: string | undefined,
    @CurrentUser('userId') ownerId: string,
  ) {
    return this.appAuthExtensions.adminListSessions(ref, ownerId, userId);
  }

  @Delete('sessions/:sessionId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async adminRevokeSession(
    @OwnedProjectRef() ref: string,
    @Param('sessionId') sessionId: string,
    @CurrentUser('userId') ownerId: string,
  ) {
    await this.appAuthExtensions.adminRevokeSession(ref, ownerId, sessionId);
  }
}
