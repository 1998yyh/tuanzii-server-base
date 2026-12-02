import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';

export class QueryStocksDto {
  @ApiProperty({
    example: '茅台',
    description: '股票名称关键字或代码（支持 sh/sz 前缀）',
  })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString({ message: '请输入股票名称或代码' })
  @MinLength(1, { message: '请输入股票名称或代码' })
  @MaxLength(30, { message: '搜索词不能超过 30 个字符' })
  q!: string;

  @ApiPropertyOptional({
    example: 15,
    description: '返回候选条数上限，默认 15，最大 30',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    value === undefined || value === '' ? undefined : Number(value),
  )
  @IsInt({ message: 'limit 必须为整数' })
  @Min(1, { message: 'limit 至少为 1' })
  @Max(30, { message: 'limit 最多为 30' })
  limit?: number;
}
