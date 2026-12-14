import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';

export class VerifySessionDto {
  @IsString()
  @IsIn(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])
  method: string;

  @IsOptional()
  @IsString()
  authorization?: string;

  @IsOptional()
  @IsString()
  cookie?: string;

  @IsOptional()
  @IsString()
  origin?: string;

  @IsOptional()
  @IsString()
  secFetchSite?: string;

  @IsOptional()
  @IsString()
  csrfToken?: string;

  @IsOptional()
  @IsBoolean()
  touch?: boolean;
}

export class CheckSessionDto {
  @IsString()
  cookie: string;

  @IsOptional()
  @IsString()
  origin?: string;

  @IsOptional()
  @IsString()
  secFetchSite?: string;
}

export class QueryRolesDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  ids: string[];
}

export class ChannelsMetadataDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  channelIds: string[];
}

export class ValidateChatChannelDto {
  @IsUUID()
  channelId: string;

  @IsString()
  @MinLength(1)
  @MaxLength(100)
  modelName: string;
}

export class ResolveChatChannelDto {
  @IsUUID()
  channelId: string;

  @IsString()
  @MinLength(1)
  @MaxLength(100)
  modelName: string;
}

export class ReserveChannelRefDto {
  @IsUUID()
  agentId: string;

  @IsUUID()
  channelId: string;

  @IsString()
  @MinLength(1)
  @MaxLength(100)
  modelName: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  agentName?: string;
}

export class ReleaseChannelRefDto {
  @IsUUID()
  agentId: string;

  @IsUUID()
  channelId: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  bindingVersion?: string;
}

export class UpdateChannelRefMetadataDto {
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  agentName: string;
}

export class InvokeToolDto {
  @IsObject()
  args: Record<string, unknown>;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  operationId?: string;
}

export class ResearchEvidenceDto {
  @IsObject()
  context: Record<string, unknown>;
}

export class UpdateMaintenanceFlagsDto {
  @IsOptional()
  @IsBoolean()
  executionEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  schedulerEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  backgroundWorkerEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  writeEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  channelDeleteFrozen?: boolean;
}
