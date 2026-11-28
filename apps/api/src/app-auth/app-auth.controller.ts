import {
  Controller,
  Post,
  Get,
  Put,
  Delete,
  Patch,
  Body,
  Param,
  Query,
  Req,
  Res,
  UseGuards,
  HttpCode,
  HttpStatus,
  ParseIntPipe,
  DefaultValuePipe,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { AppAuthService, SessionMeta } from './app-auth.service';
import { AppAuthExtensionsService } from './app-auth-extensions.service';
import {
  AppRegisterDto,
  AppLoginDto,
  AppRefreshDto,
  AppSwitchTenantDto,
  AppUpdateProfileDto,
  AppChangePasswordDto,
  AppResetPasswordRequestDto,
  AppResetPasswordDto,
  AppVerifyEmailDto,
  AppMagicLinkRequestDto,
  AppMagicLinkVerifyDto,
  UpdateAuthProviderDto,
  AppMfaCodeDto,
  AppMfaChallengeDto,
} from './dto/app-auth.dto';
import { ProjectAppAuthGuard } from './guards/project-app-auth.guard';
import type { AppAuthRequestContext } from './guards/project-app-auth.guard';
import { AppCurrentUser, AppAuthContext } from './decorators/app-current-user.decorator';
import { AuthGuard } from '../common/guards/auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';

@Controller('projects/:ref/auth')
export class AppAuthController {
  constructor(
    private readonly appAuthService: AppAuthService,
    private readonly appAuthExtensions: AppAuthExtensionsService,
  ) {}

  private extractSessionMeta(req: Request): SessionMeta {
    const ua = req.headers['user-agent'];
    const forwarded = req.headers['x-forwarded-for'];
    const ip =
      (Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(',')[0]?.trim()) ||
      req.ip ||
      undefined;
    return {
      userAgent: typeof ua === 'string' ? ua.slice(0, 255) : undefined,
      ip,
    };
  }

  @Post('register')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async register(@Param('ref') ref: string, @Body() dto: AppRegisterDto, @Req() req: Request) {
    return this.appAuthService.register(
      ref,
      dto.email,
      dto.password,
      dto.full_name,
      this.extractSessionMeta(req),
    );
  }

  @Post('login')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  async login(@Param('ref') ref: string, @Body() dto: AppLoginDto, @Req() req: Request) {
    return this.appAuthService.login(
      ref,
      dto.email,
      dto.password,
      dto.tenant_id,
      this.extractSessionMeta(req),
    );
  }

  // ── Magic Link / Email OTP Passwordless Auth ─────────────────────────────

  @Post('magic-link')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  async sendMagicLink(@Param('ref') ref: string, @Body() dto: AppMagicLinkRequestDto) {
    return this.appAuthExtensions.sendMagicLink(ref, dto);
  }

  @Post('magic-link/verify')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  async verifyMagicLink(
    @Param('ref') ref: string,
    @Body() dto: AppMagicLinkVerifyDto,
    @Req() req: Request,
  ) {
    return this.appAuthExtensions.verifyMagicLink(ref, dto, this.extractSessionMeta(req));
  }

  // ── Public Providers & End-User OAuth Flow ───────────────────────────────

  @Get('providers')
  async getPublicProviders(@Param('ref') ref: string) {
    return this.appAuthExtensions.listPublicProviders(ref);
  }

  @Get('oauth/:provider')
  async startOAuth(
    @Param('ref') ref: string,
    @Param('provider') provider: string,
    @Query('redirect_to') redirectTo: string | undefined,
    @Query('tenant_id') tenantId: string | undefined,
    @Query('format') format: string | undefined,
    @Res() res: Response,
  ) {
    const result = await this.appAuthExtensions.buildOAuthStartUrl(
      ref,
      provider,
      redirectTo,
      tenantId,
    );
    if (format === 'json') {
      return res.status(HttpStatus.OK).json({ success: true, statusCode: 200, data: result });
    }
    return res.redirect(result.url);
  }

  @Get('oauth/:provider/callback')
  async handleOAuthCallback(
    @Param('ref') ref: string,
    @Param('provider') provider: string,
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Query('error') oauthError: string | undefined,
    @Query('format') format: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    if (oauthError) {
      return res.status(HttpStatus.BAD_REQUEST).json({
        success: false,
        statusCode: 400,
        message: `OAuth authorization error: ${oauthError}`,
      });
    }

    const result = await this.appAuthExtensions.handleOAuthCallback(
      ref,
      provider,
      code ?? '',
      state ?? '',
      this.extractSessionMeta(req),
    );

    if (result.redirectTo && format !== 'json') {
      const hash = new URLSearchParams();
      if ('mfa_required' in result.auth && result.auth.mfa_required) {
        hash.set('mfa_required', 'true');
        hash.set('mfa_token', result.auth.mfa_token);
      } else {
        const tokens = result.auth as any;
        hash.set('access_token', tokens.access_token);
        hash.set('refresh_token', tokens.refresh_token);
        hash.set('token_type', 'bearer');
        hash.set('expires_in', String(tokens.expires_in));
        hash.set('provider', provider);
      }
      return res.redirect(`${result.redirectTo}#${hash.toString()}`);
    }

    return res.status(HttpStatus.OK).json({
      success: true,
      statusCode: 200,
      data: result.auth,
    });
  }

  // ── Multi-Factor Authentication (TOTP & Backup Codes) ────────────────────

  @Get('mfa/status')
  @UseGuards(ProjectAppAuthGuard)
  async getMfaStatus(@Param('ref') ref: string, @AppCurrentUser() userId: string) {
    return this.appAuthExtensions.getMfaStatus(ref, userId);
  }

  @Post('mfa/enroll')
  @UseGuards(ProjectAppAuthGuard)
  async enrollMfa(@Param('ref') ref: string, @AppCurrentUser() userId: string) {
    return this.appAuthExtensions.enrollMfa(ref, userId);
  }

  @Post('mfa/verify')
  @UseGuards(ProjectAppAuthGuard)
  @HttpCode(HttpStatus.OK)
  async verifyMfaEnrollment(
    @Param('ref') ref: string,
    @AppCurrentUser() userId: string,
    @Body() dto: AppMfaCodeDto,
  ) {
    return this.appAuthExtensions.verifyMfaEnrollment(ref, userId, dto.code);
  }

  @Post('mfa/challenge')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  async verifyMfaChallenge(
    @Param('ref') ref: string,
    @Body() dto: AppMfaChallengeDto,
    @Req() req: Request,
  ) {
    return this.appAuthExtensions.verifyMfaChallenge(
      ref,
      dto.mfa_token,
      dto.code,
      dto.tenant_id,
      this.extractSessionMeta(req),
    );
  }

  @Post('mfa/unenroll')
  @UseGuards(ProjectAppAuthGuard)
  @HttpCode(HttpStatus.OK)
  async unenrollMfa(
    @Param('ref') ref: string,
    @AppCurrentUser() userId: string,
    @Body() dto: AppMfaCodeDto,
  ) {
    return this.appAuthExtensions.unenrollMfa(ref, userId, dto.code);
  }

  // ── Active End-User Sessions ─────────────────────────────────────────────

  @Get('sessions')
  @UseGuards(ProjectAppAuthGuard)
  async listSessions(
    @Param('ref') ref: string,
    @AppAuthContext() authCtx: AppAuthRequestContext,
  ) {
    return this.appAuthExtensions.listUserSessions(ref, authCtx.userId, authCtx.sessionId);
  }

  @Delete('sessions/:sessionId')
  @UseGuards(ProjectAppAuthGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  async revokeSession(
    @Param('ref') ref: string,
    @AppCurrentUser() userId: string,
    @Param('sessionId') sessionId: string,
  ) {
    await this.appAuthExtensions.revokeUserSession(ref, userId, sessionId);
  }

  @Delete('sessions')
  @UseGuards(ProjectAppAuthGuard)
  async revokeOtherSessions(
    @Param('ref') ref: string,
    @AppAuthContext() authCtx: AppAuthRequestContext,
    @Query('scope') scope: 'others' | 'all' = 'others',
  ) {
    return this.appAuthExtensions.revokeOtherUserSessions(
      ref,
      authCtx.userId,
      authCtx.sessionId,
      scope,
    );
  }

  @Post('token/refresh')
  @HttpCode(HttpStatus.OK)
  async refresh(@Param('ref') ref: string, @Body() dto: AppRefreshDto) {
    return this.appAuthService.refreshToken(ref, dto.refresh_token);
  }

  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(@Param('ref') ref: string, @Body() dto: AppRefreshDto) {
    await this.appAuthService.logout(ref, dto.refresh_token);
  }

  @Post('recover')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  async requestPasswordReset(
    @Param('ref') ref: string,
    @Body() dto: AppResetPasswordRequestDto,
  ) {
    return this.appAuthService.requestPasswordReset(ref, dto.email);
  }

  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  async resetPassword(@Param('ref') ref: string, @Body() dto: AppResetPasswordDto) {
    return this.appAuthService.resetPassword(ref, dto.token, dto.new_password);
  }

  @Post('verify-email')
  @HttpCode(HttpStatus.OK)
  async verifyEmail(@Param('ref') ref: string, @Body() dto: AppVerifyEmailDto) {
    return this.appAuthService.verifyEmail(ref, dto.token);
  }

  @Post('resend-verification')
  @UseGuards(ProjectAppAuthGuard)
  @HttpCode(HttpStatus.OK)
  async resendVerification(@Param('ref') ref: string, @AppCurrentUser() userId: string) {
    return this.appAuthService.resendVerification(ref, userId);
  }

  @Get('user')
  @UseGuards(ProjectAppAuthGuard)
  async getUser(@Param('ref') ref: string, @AppCurrentUser() userId: string) {
    return this.appAuthService.getUser(ref, userId);
  }

  @Put('user')
  @UseGuards(ProjectAppAuthGuard)
  async updateUser(
    @Param('ref') ref: string,
    @AppCurrentUser() userId: string,
    @Body() dto: AppUpdateProfileDto,
  ) {
    return this.appAuthService.updateUser(ref, userId, {
      full_name: dto.full_name,
      email: dto.email,
    });
  }

  @Post('user/change-password')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(ProjectAppAuthGuard)
  async changePassword(
    @Param('ref') ref: string,
    @AppCurrentUser() userId: string,
    @Body() dto: AppChangePasswordDto,
  ) {
    await this.appAuthService.changePassword(ref, userId, dto.current_password, dto.new_password);
  }

  // ── Multi-Tenant Membership & Switching Endpoints ────────────────────────

  @Get(['tenants', 'v1/tenants'])
  @UseGuards(ProjectAppAuthGuard)
  async getUserTenants(@Param('ref') ref: string, @AppCurrentUser() userId: string) {
    return this.appAuthService.getUserTenants(ref, userId);
  }

  @Post(['tenant/switch', 'v1/tenant/switch'])
  @UseGuards(ProjectAppAuthGuard)
  @HttpCode(HttpStatus.OK)
  async switchTenant(
    @Param('ref') ref: string,
    @AppAuthContext() authCtx: AppAuthRequestContext,
    @Body() dto: AppSwitchTenantDto,
  ) {
    return this.appAuthService.switchTenant(ref, authCtx.userId, authCtx.sessionId, dto.tenant_id);
  }

  // ── Admin endpoints (platform auth required) ─────────────────────────────

  @Get('admin/stats')
  @UseGuards(AuthGuard)
  async getStats(@Param('ref') ref: string) {
    return this.appAuthService.getStats(ref);
  }

  @Post('admin/users')
  @UseGuards(AuthGuard)
  async createUser(@Param('ref') ref: string, @Body() dto: AppRegisterDto) {
    return this.appAuthService.register(ref, dto.email, dto.password, dto.full_name);
  }

  @Get('admin/users')
  @UseGuards(AuthGuard)
  async listUsers(
    @Param('ref') ref: string,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit: number,
  ) {
    return this.appAuthService.listUsers(ref, page, Math.min(limit, 100));
  }

  @Patch('admin/users/:userId/ban')
  @UseGuards(AuthGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  async banUser(@Param('ref') ref: string, @Param('userId') userId: string) {
    await this.appAuthService.banUser(ref, userId, true);
  }

  @Patch('admin/users/:userId/unban')
  @UseGuards(AuthGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  async unbanUser(@Param('ref') ref: string, @Param('userId') userId: string) {
    await this.appAuthService.banUser(ref, userId, false);
  }

  @Delete('admin/users/:userId')
  @UseGuards(AuthGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteUser(@Param('ref') ref: string, @Param('userId') userId: string) {
    await this.appAuthService.deleteUser(ref, userId);
  }

  @Delete('admin/users/:userId/mfa')
  @UseGuards(AuthGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  async resetUserMfa(
    @Param('ref') ref: string,
    @Param('userId') userId: string,
    @CurrentUser('userId') ownerId: string,
  ) {
    await this.appAuthExtensions.adminResetUserMfa(ref, ownerId, userId);
  }

  // ── Admin Provider & Session Management ──────────────────────────────────

  @Get('admin/providers')
  @UseGuards(AuthGuard)
  async listAdminProviders(
    @Param('ref') ref: string,
    @CurrentUser('userId') ownerId: string,
  ) {
    return this.appAuthExtensions.listAdminProviders(ref, ownerId);
  }

  @Put('admin/providers/:provider')
  @UseGuards(AuthGuard)
  async upsertAdminProvider(
    @Param('ref') ref: string,
    @Param('provider') provider: string,
    @CurrentUser('userId') ownerId: string,
    @Body() dto: UpdateAuthProviderDto,
  ) {
    return this.appAuthExtensions.upsertProvider(ref, ownerId, provider, dto);
  }

  @Delete('admin/providers/:provider')
  @UseGuards(AuthGuard)
  async disableAdminProvider(
    @Param('ref') ref: string,
    @Param('provider') provider: string,
    @CurrentUser('userId') ownerId: string,
  ) {
    return this.appAuthExtensions.disableProvider(ref, ownerId, provider);
  }

  @Get('admin/sessions')
  @UseGuards(AuthGuard)
  async adminListSessions(
    @Param('ref') ref: string,
    @Query('userId') userId: string | undefined,
    @CurrentUser('userId') ownerId: string,
  ) {
    return this.appAuthExtensions.adminListSessions(ref, ownerId, userId);
  }

  @Delete('admin/sessions/:sessionId')
  @UseGuards(AuthGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  async adminRevokeSession(
    @Param('ref') ref: string,
    @Param('sessionId') sessionId: string,
    @CurrentUser('userId') ownerId: string,
  ) {
    await this.appAuthExtensions.adminRevokeSession(ref, ownerId, sessionId);
  }
}
