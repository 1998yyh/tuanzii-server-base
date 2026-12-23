import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AdminUpdatePlan } from './entities/admin-update-plan.entity';
import { UpdatePlansController } from './update-plans.controller';
import { UpdatePlansService } from './update-plans.service';
import { UpdatePlansAdminGuard } from './guards/update-plans-admin.guard';

@Module({
  imports: [TypeOrmModule.forFeature([AdminUpdatePlan])],
  controllers: [UpdatePlansController],
  providers: [UpdatePlansService, UpdatePlansAdminGuard],
  exports: [UpdatePlansService],
})
export class UpdatePlansModule {}
