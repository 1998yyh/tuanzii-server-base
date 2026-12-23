import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { AgentRuntimeControlModule } from './common/runtime/agent-runtime-control.module';
import { InternalAgentModule } from './internal-agent/internal-agent.module';
import { YixinMcpModule } from './mcp/yixin/yixin-mcp.module';
import { LogsModule } from './logs/logs.module';
import { StockMarketModule } from './stock-market/stock-market.module';
import { StockScreeningModule } from './stock-screening/stock-screening.module';
import { StockAlertsModule } from './stock-alerts/stock-alerts.module';
import { StockResearchModule } from './stock-research/stock-research.module';
import { StockStrategiesModule } from './stock-strategies/stock-strategies.module';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from './auth/auth.module';
import { UsersModule } from './users/users.module';
import { DailyReportsModule } from './daily-reports/daily-reports.module';
import { AgentsModule } from './agents/agents.module';
import { McpServersModule } from './mcp-servers/mcp-servers.module';
import { SkillsModule } from './skills/skills.module';
import { StockSignalsModule } from './stock-signals/stock-signals.module';
import { MediaModule } from './media/media.module';
import { AiGenerationModule } from './ai-generation/ai-generation.module';
import { CanvasModule } from './canvas/canvas.module';
import { PromptsModule } from './prompts/prompts.module';
import { AssetsModule } from './assets/assets.module';
import { XiaofeiyuDiaryModule } from './xiaofeiyu-diary/xiaofeiyu-diary.module';
import { UpdatePlansModule } from './update-plans/update-plans.module';

@Module({
  imports: [
    // 配置模块
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env.local', '.env'],
    }),

    // 数据库连接
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      useFactory: (configService: ConfigService) => ({
        type: 'mysql',
        host: configService.get('DB_HOST', 'localhost'),
        port: configService.get('DB_PORT', 3306),
        username: configService.get('DB_USERNAME', 'root'),
        password: configService.get('DB_PASSWORD', ''),
        database: configService.get('DB_DATABASE', 'tuanzi_server'),
        entities: [__dirname + '/**/*.entity{.ts,.js}'],
        synchronize: false,
        logging: configService.get('NODE_ENV') === 'development',
      }),
      inject: [ConfigService],
    }),

    // 定时任务基础设施留在 AppModule，保证 Base 非 Agent 的 @Cron 独立于 AgentsModule（ADR-009）
    ScheduleModule.forRoot(),
    AgentRuntimeControlModule,
    LogsModule,
    AuthModule,
    UsersModule,
    DailyReportsModule,
    AgentsModule,
    McpServersModule,
    SkillsModule,
    StockSignalsModule,
    StockStrategiesModule,
    StockResearchModule,
    StockMarketModule,
    StockScreeningModule,
    StockAlertsModule,
    MediaModule,
    AiGenerationModule,
    CanvasModule,
    PromptsModule,
    AssetsModule,
    XiaofeiyuDiaryModule,
    UpdatePlansModule,
    InternalAgentModule,
    YixinMcpModule,
  ],
})
export class AppModule {}
