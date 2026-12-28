import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';
import {
  UPDATE_PLAN_LEVELS,
  UPDATE_PLAN_STAGES,
  UpdatePlanLevel,
  UpdatePlanStage,
} from '../update-plans.constants';

function parseStrictBoolean({ value }: { value: unknown }): unknown {
  if (value === undefined || value === '') return undefined;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return value;
}

function isDefined(_: unknown, value: unknown): boolean {
  return value !== undefined;
}

function isDefinedAndNotNull(_: unknown, value: unknown): boolean {
  return value !== undefined && value !== null;
}

export class CreateUpdatePlanDto {
  @ApiProperty({ description: '客户端创建幂等请求号（UUID）' })
  @IsUUID()
  clientRequestId: string;

  @ApiProperty({ description: '原始想法，保存后不可覆盖' })
  @IsString()
  @MinLength(1)
  @MaxLength(10000)
  @Matches(/\S/, { message: '原话不能为空白' })
  raw: string;

  @ApiPropertyOptional({ description: '计划标题，留空时取原话首个非空行前 40 字' })
  @ValidateIf(isDefined)
  @IsString()
  @MaxLength(120)
  title?: string;

  @ApiPropertyOptional({ description: '期望效果' })
  @ValidateIf(isDefined)
  @IsString()
  @MaxLength(4000)
  goal?: string;

  @ApiPropertyOptional({ description: '验收说明' })
  @ValidateIf(isDefined)
  @IsString()
  @MaxLength(4000)
  criteria?: string;

  @ApiPropertyOptional({ description: '所属项目，默认未分类' })
  @ValidateIf(isDefined)
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  @Matches(/\S/, { message: '项目名称不能为空白' })
  project?: string;

  @ApiPropertyOptional({ enum: UPDATE_PLAN_STAGES, default: 'inbox' })
  @ValidateIf(isDefined)
  @IsIn(UPDATE_PLAN_STAGES)
  stage?: UpdatePlanStage;

  @ApiPropertyOptional({ enum: UPDATE_PLAN_LEVELS, default: 'unset' })
  @ValidateIf(isDefined)
  @IsIn(UPDATE_PLAN_LEVELS)
  level?: UpdatePlanLevel;

  @ApiPropertyOptional({ nullable: true, description: '目标版本' })
  @ValidateIf(isDefinedAndNotNull)
  @IsString()
  @MinLength(1)
  @MaxLength(40)
  @Matches(/\S/, { message: '目标版本不能为空白' })
  targetVersion?: string | null;
}

export class UpdateUpdatePlanDto {
  @ApiProperty({ description: '当前修订号，用于乐观锁校验' })
  @IsInt()
  @Min(1)
  revision: number;

  @ApiPropertyOptional({ description: '计划标题' })
  @ValidateIf(isDefined)
  @IsString()
  @MaxLength(120)
  title?: string;

  @ApiPropertyOptional({ description: '期望效果' })
  @ValidateIf(isDefined)
  @IsString()
  @MaxLength(4000)
  goal?: string;

  @ApiPropertyOptional({ description: '验收说明' })
  @ValidateIf(isDefined)
  @IsString()
  @MaxLength(4000)
  criteria?: string;

  @ApiPropertyOptional({ description: '所属项目' })
  @ValidateIf(isDefined)
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  @Matches(/\S/, { message: '项目名称不能为空白' })
  project?: string;

  @ApiPropertyOptional({ enum: UPDATE_PLAN_STAGES })
  @ValidateIf(isDefined)
  @IsIn(UPDATE_PLAN_STAGES)
  stage?: UpdatePlanStage;

  @ApiPropertyOptional({ enum: UPDATE_PLAN_LEVELS })
  @ValidateIf(isDefined)
  @IsIn(UPDATE_PLAN_LEVELS)
  level?: UpdatePlanLevel;

  @ApiPropertyOptional({ nullable: true, description: '目标版本，传 null 清空' })
  @ValidateIf(isDefinedAndNotNull)
  @IsString()
  @MinLength(1)
  @MaxLength(40)
  @Matches(/\S/, { message: '目标版本不能为空白' })
  targetVersion?: string | null;

  @ApiPropertyOptional({ description: '归档（true）或恢复（false）' })
  @ValidateIf(isDefined)
  @IsBoolean()
  archived?: boolean;
}

export class BaseQueryUpdatePlansDto {
  @ApiPropertyOptional({ description: '字面包含搜索' })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  q?: string;

  @ApiPropertyOptional({ description: '项目名称' })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  project?: string;

  @ApiPropertyOptional({ enum: UPDATE_PLAN_STAGES })
  @IsOptional()
  @IsIn(UPDATE_PLAN_STAGES)
  stage?: UpdatePlanStage;

  @ApiPropertyOptional({ enum: UPDATE_PLAN_LEVELS })
  @IsOptional()
  @IsIn(UPDATE_PLAN_LEVELS)
  level?: UpdatePlanLevel;

  @ApiPropertyOptional({ description: '精确匹配版本' })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(40)
  targetVersion?: string;

  @ApiPropertyOptional({ description: 'true 只查归档，false 只查未归档', default: false })
  @IsOptional()
  @Transform(parseStrictBoolean)
  @IsBoolean({ message: 'archived 必须为 true 或 false' })
  archived?: boolean;

  @ApiPropertyOptional({ description: '是否已关联 GitHub Issue' })
  @IsOptional()
  @Transform(parseStrictBoolean)
  @IsBoolean({ message: 'hasIssue 必须为 true 或 false' })
  hasIssue?: boolean;
}

export class QueryUpdatePlansDto extends BaseQueryUpdatePlansDto {
  @ApiPropertyOptional({ default: 30, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional({ description: '下一页游标' })
  @IsOptional()
  @IsString()
  @MaxLength(1024)
  cursor?: string;
}

export class QueryUpdatePlansBoardDto extends BaseQueryUpdatePlansDto {
  @ApiPropertyOptional({ default: 12, minimum: 1, maximum: 50 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  perStage?: number;
}
