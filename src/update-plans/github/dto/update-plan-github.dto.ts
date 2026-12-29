import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsDefined,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import type { PlanRepoVisibility } from '../../entities/admin-update-plan-publication.entity';

const GITHUB_ID_RE = /^[1-9][0-9]*$/;
const REPO_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const VISIBILITIES: readonly PlanRepoVisibility[] = ['private', 'public', 'internal'];

function isDefinedAndNotNull(_: unknown, value: unknown): boolean {
  return value !== undefined && value !== null;
}

export class SaveGitHubTokenDto {
  @ApiProperty({ description: 'GitHub Fine-grained PAT 或 Classic Token，仅在提交时传输' })
  @IsString()
  @MinLength(20)
  @MaxLength(255)
  @Matches(/^\S+$/, { message: '令牌不能包含空白字符' })
  token: string;
}

export class ClearGitHubTokenDto {
  @ApiPropertyOptional({ description: '可选乐观锁版本' })
  @IsOptional()
  @IsInt()
  @Min(1)
  version?: number;
}

export class AddGitHubRepositoryDto {
  @ApiProperty({ description: 'owner/repo 或 https://github.com/owner/repo' })
  @IsString()
  @MinLength(3)
  @MaxLength(255)
  @Matches(/\S/, { message: '仓库地址不能为空白' })
  input: string;
}

export class RemoveGitHubRepositoryDto {
  @ApiPropertyOptional({
    description: '仅在不影响项目默认仓库、草稿或 Issue 时取消关联，否则返回 REPO_IN_USE',
    example: true,
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  onlyIfUnused?: boolean;
}

export class ProjectDefaultItemDto {
  @ApiProperty({ description: '自定义项目名称（不可为「未分类」）' })
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  @Matches(/\S/, { message: '项目名称不能为空白' })
  project: string;

  @ApiPropertyOptional({ nullable: true, description: '默认 GitHub 仓库 ID（十进制字符串）' })
  @ValidateIf(isDefinedAndNotNull)
  @IsString()
  @MaxLength(32)
  @Matches(GITHUB_ID_RE, { message: 'repositoryId 必须为正整数十进制字符串或 null' })
  repositoryId: string | null;
}

export class SaveProjectsAndDefaultsDto {
  @ApiPropertyOptional({ description: '打开设置时的配置版本' })
  @ValidateIf((_, value) => value !== undefined)
  @IsInt()
  @Min(0)
  version?: number;

  @ApiProperty({ type: [ProjectDefaultItemDto] })
  @IsArray()
  @ArrayMaxSize(50)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => ProjectDefaultItemDto)
  items: ProjectDefaultItemDto[];
}

export class QueryGitHubPageDto {
  @ApiPropertyOptional({ description: 'GitHub 列表页码', default: 1, minimum: 1, maximum: 1000 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  page?: number;
}

export class LookupIssuesDto {
  @ApiProperty({ description: '支持空串、正整数、#编号、owner/repo#编号、Issue URL 或标题' })
  @IsString()
  @MaxLength(180)
  query: string;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  page?: number;
}

export class RefreshIssuesDto {
  @ApiProperty({ description: '需要刷新的 linkId 列表（最多 10 条）' })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  linkIds: string[];
}

export class LinkPlanIssueDto {
  @ApiProperty()
  @IsInt()
  @Min(1)
  revision: number;

  @ApiProperty()
  @IsInt()
  @Min(0)
  version: number;

  @ApiProperty()
  @IsString()
  @MaxLength(32)
  @Matches(GITHUB_ID_RE)
  repositoryId: string;

  @ApiProperty()
  @IsInt()
  @Min(1)
  @Max(4294967295)
  number: number;

  @ApiProperty()
  @IsString()
  @MaxLength(32)
  @Matches(GITHUB_ID_RE)
  issueId: string;
}

export class UnlinkPlanIssueDto {
  @ApiProperty()
  @IsInt()
  @Min(1)
  revision: number;

  @ApiProperty()
  @IsInt()
  @Min(0)
  version: number;

  @ApiProperty()
  @IsUUID('all')
  linkId: string;
}

export class ApprovedDraftDto {
  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  @Matches(/\S/, { message: 'Issue 标题不能为空' })
  title: string;

  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(16000)
  @Matches(/\S/, { message: 'Issue 正文不能为空' })
  body: string;

  @ApiProperty()
  @IsString()
  @MaxLength(32)
  @Matches(GITHUB_ID_RE)
  repositoryId: string;

  @ApiPropertyOptional({ nullable: true })
  @ValidateIf(isDefinedAndNotNull)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  @Matches(/\S/)
  label: string | null;
}

export class PublishPlanIssueDto {
  @ApiProperty()
  @IsUUID('all')
  clientRequestId: string;

  @ApiProperty()
  @IsInt()
  @Min(1)
  revision: number;

  @ApiProperty()
  @IsInt()
  @Min(0)
  version: number;

  @ApiProperty({ type: ApprovedDraftDto })
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => ApprovedDraftDto)
  approved: ApprovedDraftDto;

  @ApiProperty()
  @IsString()
  @MinLength(3)
  @MaxLength(255)
  @Matches(REPO_NAME_RE)
  repositoryName: string;

  @ApiProperty({ enum: VISIBILITIES })
  @IsIn(VISIBILITIES)
  visibility: PlanRepoVisibility;
}

export class ResolvePublicationDto {
  @ApiProperty()
  @IsInt()
  @Min(1)
  revision: number;

  @ApiProperty()
  @IsInt()
  @Min(0)
  version: number;

  @ApiProperty({ enum: ['bind', 'release'] })
  @IsIn(['bind', 'release'])
  action: 'bind' | 'release';

  @ApiPropertyOptional()
  @ValidateIf((o: ResolvePublicationDto) => o.action === 'bind')
  @IsString()
  @MaxLength(32)
  @Matches(GITHUB_ID_RE)
  repositoryId?: string;

  @ApiPropertyOptional()
  @ValidateIf((o: ResolvePublicationDto) => o.action === 'bind')
  @IsInt()
  @Min(1)
  @Max(4294967295)
  number?: number;

  @ApiPropertyOptional()
  @ValidateIf((o: ResolvePublicationDto) => o.action === 'bind')
  @IsString()
  @MaxLength(32)
  @Matches(GITHUB_ID_RE)
  issueId?: string;

  @ApiPropertyOptional()
  @ValidateIf((o: ResolvePublicationDto) => o.action === 'release')
  @IsBoolean()
  acknowledgeDuplicateRisk?: boolean;
}
