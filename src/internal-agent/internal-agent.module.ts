import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module';
import { UsersModule } from '../users/users.module';
import { User } from '../users/users.entity';
import { AiGenerationModule } from '../ai-generation/ai-generation.module';
import { AiChannel } from '../ai-generation/entities/ai-channel.entity';
import { StockResearchModule } from '../stock-research/stock-research.module';
import { UpdatePlansModule } from '../update-plans/update-plans.module';
import { BusinessToolHandlersModule } from './business-tool-handlers.module';
import { AgentChannelReference } from './entities/agent-channel-reference.entity';
import { AgentToolInvocation } from './entities/agent-tool-invocation.entity';
import { InternalAgentAuthGuard } from './guards/internal-agent-auth.guard';
import { InternalIdentityService } from './internal-identity.service';
import { InternalChannelsService } from './internal-channels.service';
import { InternalToolsService } from './internal-tools.service';
import { InternalAgentController } from './internal-agent.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([AgentChannelReference, AgentToolInvocation, AiChannel, User]),
    AuthModule,
    UsersModule,
    AiGenerationModule,
    StockResearchModule,
    UpdatePlansModule,
    BusinessToolHandlersModule,
  ],
  controllers: [InternalAgentController],
  providers: [
    InternalAgentAuthGuard,
    InternalIdentityService,
    InternalChannelsService,
    InternalToolsService,
  ],
  exports: [InternalAgentAuthGuard],
})
export class InternalAgentModule {}
