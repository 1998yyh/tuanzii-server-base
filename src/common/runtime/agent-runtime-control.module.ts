import { Global, Module } from '@nestjs/common';
import { AgentRuntimeControlService } from './agent-runtime-control.service';

@Global()
@Module({
  providers: [AgentRuntimeControlService],
  exports: [AgentRuntimeControlService],
})
export class AgentRuntimeControlModule {}
