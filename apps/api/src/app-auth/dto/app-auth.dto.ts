import {
  IsEmail,
  IsString,
  MinLength,
  IsOptional,
  MaxLength,
  IsBoolean,
  IsArray,
} from 'class-validator';

export class AppRegisterDto {
  @IsEmail()
  email!: string;

  @IsString()
  @MinLength(8)
  @MaxLength(72)
  password!: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  full_name?: string;
}

export class AppLoginDto {
  @IsEmail()
  email!: string;

  @IsString()
  password!: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  tenant_id?: string;
}

export class AppRefreshDto {
  @IsString()
  refresh_token!: string;
}

export class AppSwitchTenantDto {
  @IsString()
  @MaxLength(128)
  tenant_id!: string;
}

export class AppUpdateProfileDto {
  @IsOptional()
  @IsString()
  @MaxLength(255)
  full_name?: string;

  @IsOptional()
  @IsEmail()
  email?: string;
}

export class AppChangePasswordDto {
  @IsString()
  current_password!: string;

  @IsString()
  @MinLength(8)
  @MaxLength(72)
  new_password!: string;
}

export class AppResetPasswordRequestDto {
  @IsEmail()
  email!: string;
}

export class AppResetPasswordDto {
  @IsString()
  token!: string;

  @IsString()
  @MinLength(8)
  @MaxLength(72)
  new_password!: string;
}

export class AppVerifyEmailDto {
  @IsString()
  token!: string;
}

export class AppMagicLinkRequestDto {
  @IsEmail()
  email!: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  redirect_to?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  tenant_id?: string;

  @IsOptional()
  @IsBoolean()
  create_user?: boolean;
}

export class AppMagicLinkVerifyDto {
  @IsOptional()
  @IsString()
  @MaxLength(512)
  token?: string;

  @IsOptional()
  @IsEmail()
  email?: string;

  @IsOptional()
  @IsString()
  @MaxLength(16)
  otp?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  tenant_id?: string;
}

export class UpdateAuthProviderDto {
  @IsBoolean()
  enabled!: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  client_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  client_secret?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  scopes?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(512)
  redirect_url?: string;
}

export class AppMfaCodeDto {
  @IsString()
  @MaxLength(24)
  code!: string;
}

export class AppMfaChallengeDto {
  @IsString()
  mfa_token!: string;

  @IsString()
  @MaxLength(24)
  code!: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  tenant_id?: string;
}
