import { Module } from '@nestjs/common';
import { YixinClient } from './yixin.client';
import { YixinService } from './yixin.service';

@Module({
  providers: [YixinClient, YixinService],
  exports: [YixinClient, YixinService],
})
export class YixinModule {}
