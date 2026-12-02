import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export class QueryStockStatusDto {
  @ApiProperty({
    example: '600519',
    description: '沪深主板股票代码（可带 sh/sz 前缀）或股票名称',
  })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString({ message: '请输入股票名称或代码' })
  @MinLength(1, { message: '请输入股票名称或代码' })
  @MaxLength(30, { message: '查询内容不能超过 30 个字符' })
  query!: string;

  @ApiPropertyOptional({
    example: false,
    description: '是否忽略 60 秒内存缓存重新向新浪取数',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => {
    if (value === undefined || value === '') return undefined;
    if (value === true || value === 'true' || value === '1') return true;
    if (value === false || value === 'false' || value === '0') return false;
    return value;
  })
  @IsBoolean({ message: 'refresh 必须为布尔值' })
  refresh?: boolean;
}
