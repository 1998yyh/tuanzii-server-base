import { Module } from '@nestjs/common';
import { YixinModule } from '../../integrations/yixin/yixin.module';
import { InternalAgentModule } from '../../internal-agent/internal-agent.module';
import { UsersModule } from '../../users/users.module';
import { YixinMcpController } from './yixin-mcp.controller';
import { YixinMcpTools } from './yixin-mcp.tools';

@Module({
  imports: [YixinModule, InternalAgentModule, UsersModule],
  controllers: [YixinMcpController],
  providers: [YixinMcpTools],
})
export class YixinMcpModule {}
