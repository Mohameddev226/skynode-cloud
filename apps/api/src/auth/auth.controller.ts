import {
  Controller,
  Post,
  Get,
  Patch,
  Delete,
  Body,
  Req,
  Res,
  Param,
  Query,
  HttpCode,
  HttpStatus,
  UseGuards,
  Logger,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiCookieAuth } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { AuthService } from './auth.service';
import {
  RegisterDto,
  LoginDto,
  ForgotPasswordDto,
  ResetPasswordDto,
  VerifyEmailDto,
  UpdateProfileDto,
  ChangePasswordDto,
} from './dto';
import { AuthGuard } from '../common/guards/auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import {
  GITHUB_LOGIN_MESSAGES,
  GITHUB_MOCK_CODE,
  GITHUB_STATE_COOKIE,
  GITHUB_STATE_COOKIE_PATH,
  GITHUB_STATE_TTL_MS,
  GithubLoginError,
  GithubLoginFailure,
  apiBaseUrl,
  generateOAuthState,
  isMockRequestedButRefused,
  logSafe,
  oauthStatesMatch,
  resolveGithubOAuthMode,
} from './github-oauth';

const COOKIE_NAME = 'skynode_session';
const IS_PROD = process.env.NODE_ENV === 'production';

function setSessionCookie(res: Response, token: string, expiresAt: Date) {
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    secure: IS_PROD,
    sameSite: IS_PROD ? 'none' : 'lax',
    path: '/',
    expires: expiresAt,
  });
}

function clearSessionCookie(res: Response) {
  res.clearCookie(COOKIE_NAME, {
    httpOnly: true,
    secure: IS_PROD,
    sameSite: IS_PROD ? 'none' : 'lax',
    path: '/',
  });
}

/**
 * The OAuth state cookie only travels to the GitHub routes. SameSite=Lax is
 * enough (GitHub returns the browser with a top-level GET) and keeps it off
 * cross-site sub-requests.
 */
function oauthStateCookieOptions() {
  return {
    httpOnly: true,
    secure: IS_PROD || apiBaseUrl(process.env).startsWith('https://'),
    sameSite: 'lax' as const,
    path: GITHUB_STATE_COOKIE_PATH,
  };
}

function dashboardBaseUrl(): string {
  return (process.env.DASHBOARD_URL || 'http://localhost:3000').replace(/\/+$/, '');
}

/** Errors are shown on the dashboard's login page; only fixed messages are ever sent. */
function githubLoginErrorUrl(failure: GithubLoginFailure): string {
  return `${dashboardBaseUrl()}/login?error=${encodeURIComponent(GITHUB_LOGIN_MESSAGES[failure])}`;
}

@ApiTags('Auth')
@Controller('auth')
export class AuthController {
  private readonly logger = new Logger(AuthController.name);

  constructor(private readonly authService: AuthService) {}

  @Post('register')
  @HttpCode(HttpStatus.CREATED)
  @Throttle({ short: { ttl: 60000, limit: 5 } })
  @ApiOperation({ summary: 'Register a new platform user' })
  @ApiResponse({ status: 201, description: 'User created' })
  @ApiResponse({ status: 409, description: 'Email already exists' })
  async register(@Body() dto: RegisterDto) {
    const user = await this.authService.register(dto);
    return { data: user };
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @Throttle({ short: { ttl: 60000, limit: 10 } })
  @ApiOperation({ summary: 'Login with email and password' })
  @ApiResponse({ status: 200, description: 'Login successful' })
  @ApiResponse({ status: 401, description: 'Invalid credentials' })
  async login(
    @Body() dto: LoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const userAgent = req.headers['user-agent'] || '';

    const result = await this.authService.login(dto, ip, userAgent);

    setSessionCookie(res, result.token, result.expiresAt);

    return { data: result.user };
  }

  @Get('github')
  @ApiOperation({ summary: 'Initiate GitHub OAuth login' })
  @ApiResponse({
    status: 302,
    description:
      'Redirect to GitHub; when GitHub sign-in is not configured, redirect to the dashboard login page with an error message',
  })
  githubLogin(@Res() res: Response) {
    const env = process.env;
    if (isMockRequestedButRefused(env)) {
      this.logger.error(
        'GITHUB_OAUTH_MOCK=true is ignored: the mock only runs with NODE_ENV=development on a loopback API_URL',
      );
    }
    const mode = resolveGithubOAuthMode(env);
    if (mode === 'disabled') {
      this.logger.warn('GitHub sign-in requested, but GITHUB_CLIENT_ID/GITHUB_CLIENT_SECRET are not configured');
      return res.redirect(githubLoginErrorUrl('not_configured'));
    }

    // CSRF protection: the callback must present the same random value as this cookie.
    const state = generateOAuthState();
    res.cookie(GITHUB_STATE_COOKIE, state, { ...oauthStateCookieOptions(), maxAge: GITHUB_STATE_TTL_MS });
    const callbackUrl = `${apiBaseUrl(env)}/api/v1/auth/github/callback`;

    if (mode === 'mock') {
      this.logger.warn('GitHub sign-in MOCK — local development only');
      return res.redirect(`${callbackUrl}?${new URLSearchParams({ code: GITHUB_MOCK_CODE, state })}`);
    }

    const query = new URLSearchParams({
      client_id: (env.GITHUB_CLIENT_ID ?? '').trim(),
      redirect_uri: callbackUrl,
      scope: 'user:email',
      state,
    });
    return res.redirect(`https://github.com/login/oauth/authorize?${query}`);
  }

  @Get('github/callback')
  @ApiOperation({ summary: 'GitHub OAuth callback' })
  async githubCallback(
    @Query('code') code: unknown,
    @Query('state') state: unknown,
    @Query('error') oauthError: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const expectedState = req.cookies?.[GITHUB_STATE_COOKIE];
    // Single use: the state cookie is cleared whatever happens next.
    res.clearCookie(GITHUB_STATE_COOKIE, oauthStateCookieOptions());

    try {
      if (!oauthStatesMatch(expectedState, state)) {
        throw new GithubLoginError('state', 'missing or mismatched OAuth state');
      }
      if (oauthError !== undefined) {
        throw new GithubLoginError('denied', `GitHub returned error=${logSafe(oauthError)}`);
      }
      if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{1,255}$/.test(code)) {
        throw new GithubLoginError('state', 'missing or malformed authorization code');
      }

      const ip = req.ip || req.socket.remoteAddress || 'unknown';
      const userAgent = (req.headers['user-agent'] as string) || '';

      const result = await this.authService.handleGitHubCallback(code, ip, userAgent);

      setSessionCookie(res, result.token, result.expiresAt);

      return res.redirect(`${dashboardBaseUrl()}/projects`);
    } catch (err: any) {
      if (err instanceof GithubLoginError) {
        this.logger.warn(`GitHub sign-in refused [${err.failure}]: ${err.detail}`);
        return res.redirect(githubLoginErrorUrl(err.failure));
      }
      this.logger.error(`GitHub sign-in failed: ${err?.message}`, err?.stack);
      return res.redirect(githubLoginErrorUrl('upstream'));
    }
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Logout and destroy session' })
  @ApiCookieAuth()
  async logout(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const token = req.cookies?.[COOKIE_NAME];
    await this.authService.logout(token);
    clearSessionCookie(res);
    return { data: { message: 'Logged out successfully' } };
  }

  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  @Throttle({ short: { ttl: 60000, limit: 5 } })
  @ApiOperation({ summary: 'Request password reset email' })
  @ApiResponse({ status: 200, description: 'Reset email triggered' })
  async forgotPassword(@Body() dto: ForgotPasswordDto) {
    const result = await this.authService.forgotPassword(dto.email);
    return { data: result };
  }

  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  @Throttle({ short: { ttl: 60000, limit: 5 } })
  @ApiOperation({ summary: 'Reset password using token' })
  @ApiResponse({ status: 200, description: 'Password reset successfully' })
  async resetPassword(@Body() dto: ResetPasswordDto) {
    const result = await this.authService.resetPassword(dto.token, dto.newPassword);
    return { data: result };
  }

  @Post('verify-email')
  @HttpCode(HttpStatus.OK)
  @Throttle({ short: { ttl: 60000, limit: 10 } })
  @ApiOperation({ summary: 'Confirm the account e-mail address with the token from the verification e-mail' })
  @ApiResponse({ status: 200, description: 'Email address verified' })
  @ApiResponse({ status: 400, description: 'Invalid or expired verification link' })
  async verifyEmail(@Body() dto: VerifyEmailDto) {
    const result = await this.authService.verifyEmail(dto.token);
    return { data: result };
  }

  @Post('resend-verification')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard)
  @Throttle({ short: { ttl: 60000, limit: 3 } })
  @ApiOperation({ summary: 'Send a new verification e-mail to the signed-in user' })
  async resendVerification(@CurrentUser() user: { userId: string }) {
    const result = await this.authService.resendVerificationEmail(user.userId);
    return { data: result };
  }

  @Get('me')
  @UseGuards(AuthGuard)
  @ApiOperation({ summary: 'Get current user profile' })
  @ApiCookieAuth()
  @ApiResponse({ status: 200, description: 'Current user' })
  async me(@CurrentUser() user: { userId: string }) {
    const profile = await this.authService.getProfile(user.userId);
    return { data: profile };
  }

  @Patch('profile')
  @UseGuards(AuthGuard)
  @ApiOperation({ summary: 'Update user profile' })
  @ApiCookieAuth()
  async updateProfile(
    @CurrentUser() user: { userId: string },
    @Body() dto: UpdateProfileDto,
  ) {
    const updated = await this.authService.updateProfile(user.userId, dto);
    return { data: updated };
  }

  @Post('change-password')
  @UseGuards(AuthGuard)
  @HttpCode(HttpStatus.OK)
  @Throttle({ short: { ttl: 60000, limit: 5 } })
  @ApiOperation({ summary: 'Change password' })
  @ApiCookieAuth()
  async changePassword(
    @CurrentUser() user: { userId: string },
    @Body() dto: ChangePasswordDto,
  ) {
    const result = await this.authService.changePassword(user.userId, dto);
    return { data: result };
  }

  @Get('sessions')
  @UseGuards(AuthGuard)
  @ApiOperation({ summary: 'List active sessions' })
  @ApiCookieAuth()
  async listSessions(@CurrentUser() user: { userId: string }) {
    const sessions = await this.authService.listSessions(user.userId);
    return { data: sessions };
  }

  @Delete('sessions/:sessionId')
  @UseGuards(AuthGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Revoke a specific session' })
  @ApiCookieAuth()
  async revokeSession(
    @CurrentUser() user: { userId: string },
    @Param('sessionId') sessionId: string,
  ) {
    const result = await this.authService.revokeSession(user.userId, sessionId);
    return { data: result };
  }
}
