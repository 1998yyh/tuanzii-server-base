import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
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
import {
  UPDATE_PLAN_LEVELS,
  UPDATE_PLAN_STAGES,
  UpdatePlanLevel,
  UpdatePlanStage,
} from '../update-plans.constants';
import type { OptionId } from '../entities/admin-update-plan-message.entity';

const GITHUB_ID_RE = /^[1-9][0-9]*$/;
const ERROR_CODE_RE = /^[A-Z][A-Z0-9_]*$/;
const OPTION_IDS = ['o1', 'o2', 'o3'] as const;

function isDefined(_: unknown, value: unknown): boolean {
  return value !== undefined;
}

function isDefinedAndNotNull(_: unknown, value: unknown): boolean {
  return value !== undefined && value !== null;
}

export class QueryStudioDto {
  @ApiPropertyOptional({ description: '向更早的消息翻页，不含此序号' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(4294967295)
  beforeSeq?: number;

  @ApiPropertyOptional({ default: 30, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class StudioDraftDto {
  @ApiProperty({ maxLength: 120 })
  @IsString()
  @MaxLength(120)
  title: string;

  @ApiProperty({ maxLength: 16000 })
  @IsString()
  @MaxLength(16000)
  body: string;

  @ApiProperty({ nullable: true })
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @MinLength(1)
  @MaxLength(32)
  @Matches(GITHUB_ID_RE, { message: 'repositoryId 格式无效' })
  repositoryId: string | null;

  @ApiProperty({ nullable: true })
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  @Matches(/\S/, { message: 'label 不能为空白' })
  label: string | null;
}

export class StudioPlanPatchDto {
  @ValidateIf(isDefined)
  @IsString()
  @MaxLength(120)
  title?: string;

  @ValidateIf(isDefined)
  @IsString()
  @MaxLength(4000)
  goal?: string;

  @ValidateIf(isDefined)
  @IsString()
  @MaxLength(4000)
  criteria?: string;

  @ValidateIf(isDefined)
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  @Matches(/\S/, { message: '项目名称不能为空白' })
  project?: string;

  @ValidateIf(isDefined)
  @IsIn(UPDATE_PLAN_STAGES)
  stage?: UpdatePlanStage;

  @ValidateIf(isDefined)
  @IsIn(UPDATE_PLAN_LEVELS)
  level?: UpdatePlanLevel;

  @ValidateIf(isDefinedAndNotNull)
  @IsString()
  @MinLength(1)
  @MaxLength(40)
  @Matches(/\S/, { message: '目标版本不能为空白' })
  targetVersion?: string | null;
}

export class SaveStudioDto {
  @ApiProperty()
  @IsInt()
  @Min(1)
  @Max(4294967295)
  revision: number;

  @ApiProperty()
  @IsInt()
  @Min(0)
  @Max(4294967295)
  version: number;

  @ApiProperty({ enum: ['save', 'accept', 'keep'] })
  @IsIn(['save', 'accept', 'keep'])
  action: 'save' | 'accept' | 'keep';

  @ApiPropertyOptional({ type: StudioDraftDto })
  @ValidateIf((o: SaveStudioDto) => o.action === 'save' || o.draft !== undefined)
  @IsDefined({ message: 'draft 不能为空' })
  @IsObject({ message: 'draft 必须为对象' })
  @ValidateNested()
  @Type(() => StudioDraftDto)
  draft?: StudioDraftDto;

  @ApiPropertyOptional({ type: StudioPlanPatchDto })
  @ValidateIf((o: SaveStudioDto) => o.planPatch !== undefined)
  @IsObject({ message: 'planPatch 必须为对象' })
  @ValidateNested()
  @Type(() => StudioPlanPatchDto)
  planPatch?: StudioPlanPatchDto;

  @ApiPropertyOptional()
  @ValidateIf((o: SaveStudioDto) => o.action !== 'save' || o.suggestionTurnId !== undefined)
  @IsUUID()
  suggestionTurnId?: string;
}

export class UndoTurnDto {
  @ApiProperty()
  @IsInt()
  @Min(1)
  @Max(4294967295)
  revision: number;

  @ApiProperty()
  @IsInt()
  @Min(0)
  @Max(4294967295)
  version: number;

  @ApiProperty()
  @IsUUID()
  turnId: string;
}

export class TurnInputDto {
  @ApiProperty({ enum: ['start', 'text', 'answer'] })
  @IsIn(['start', 'text', 'answer'])
  kind: 'start' | 'text' | 'answer';

  @ApiPropertyOptional()
  @ValidateIf((o: TurnInputDto) => o.kind === 'text' || o.text !== undefined)
  @IsString()
  @MinLength(1)
  @MaxLength(4000)
  @Matches(/\S/, { message: '输入内容不能为空白' })
  text?: string;

  @ApiPropertyOptional()
  @ValidateIf((o: TurnInputDto) => o.kind === 'answer' || o.questionId !== undefined)
  @IsUUID()
  questionId?: string;

  @ApiPropertyOptional({ type: [String] })
  @ValidateIf((o: TurnInputDto) => o.kind === 'answer' || o.optionIds !== undefined)
  @IsArray()
  @ArrayMaxSize(3)
  @ArrayUnique()
  @IsIn(OPTION_IDS, { each: true })
  optionIds?: OptionId[];

  @ApiPropertyOptional()
  @ValidateIf((o: TurnInputDto) => o.replacesAnswerId !== undefined)
  @IsUUID()
  replacesAnswerId?: string;
}

export class SubmitTurnDto {
  @ApiProperty()
  @IsUUID()
  clientRequestId: string;

  @ApiProperty()
  @IsInt()
  @Min(1)
  @Max(4294967295)
  revision: number;

  @ApiProperty()
  @IsInt()
  @Min(0)
  @Max(4294967295)
  version: number;

  @ApiProperty({ type: TurnInputDto })
  @IsDefined({ message: 'input 不能为空' })
  @IsObject({ message: 'input 必须为对象' })
  @ValidateNested()
  @Type(() => TurnInputDto)
  input: TurnInputDto;
}

export class SuggestionDraftDto {
  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  @Matches(/\S/)
  title: string;

  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(16000)
  @Matches(/\S/)
  body: string;
}

export class QuestionDraftDto {
  @ApiProperty({ enum: ['single', 'multiple', 'confirm'] })
  @IsIn(['single', 'multiple', 'confirm'])
  kind: 'single' | 'multiple' | 'confirm';

  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(300)
  @Matches(/\S/)
  prompt: string;

  @ApiPropertyOptional({ type: [String] })
  @ValidateIf((o: QuestionDraftDto) => o.kind !== 'confirm' || o.options !== undefined)
  @IsArray()
  @ArrayMinSize(2)
  @ArrayMaxSize(3)
  @ArrayUnique()
  @IsString({ each: true })
  @MinLength(1, { each: true })
  @MaxLength(60, { each: true })
  @Matches(/\S/, { each: true })
  options?: string[];
}

export class FinishTurnDto {
  @ApiProperty({ enum: ['success', 'failure'] })
  @IsIn(['success', 'failure'])
  outcome: 'success' | 'failure';

  @ApiProperty()
  @IsInt()
  @Min(1)
  @Max(4294967295)
  beginVersion: number;

  @ApiPropertyOptional()
  @ValidateIf((o: FinishTurnDto) => o.outcome === 'success' || o.modelName !== undefined)
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  modelName?: string;

  @ApiPropertyOptional()
  @ValidateIf((o: FinishTurnDto) => o.outcome === 'success' || o.reply !== undefined)
  @IsString()
  @MinLength(1)
  @MaxLength(4000)
  @Matches(/\S/)
  reply?: string;

  @ApiPropertyOptional({ type: SuggestionDraftDto })
  @ValidateIf((o: FinishTurnDto) => o.suggestion !== undefined)
  @IsObject({ message: 'suggestion 必须为对象' })
  @ValidateNested()
  @Type(() => SuggestionDraftDto)
  suggestion?: SuggestionDraftDto;

  @ApiPropertyOptional({ type: QuestionDraftDto })
  @ValidateIf((o: FinishTurnDto) => o.question !== undefined)
  @IsObject({ message: 'question 必须为对象' })
  @ValidateNested()
  @Type(() => QuestionDraftDto)
  question?: QuestionDraftDto;

  @ApiPropertyOptional()
  @ValidateIf((o: FinishTurnDto) => o.outcome === 'failure' || o.errorCode !== undefined)
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  @Matches(ERROR_CODE_RE)
  errorCode?: string;
}
