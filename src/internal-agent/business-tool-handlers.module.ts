import { Module } from '@nestjs/common';
import { CanvasModule } from '../canvas/canvas.module';
import { AiGenerationModule } from '../ai-generation/ai-generation.module';
import { PromptsModule } from '../prompts/prompts.module';
import { AssetsModule } from '../assets/assets.module';
import { DailyReportsModule } from '../daily-reports/daily-reports.module';
import { BusinessToolHandlersService } from './business-tool-handlers.service';

@Module({
  imports: [CanvasModule, AiGenerationModule, PromptsModule, AssetsModule, DailyReportsModule],
  providers: [BusinessToolHandlersService],
  exports: [BusinessToolHandlersService],
})
export class BusinessToolHandlersModule {}
