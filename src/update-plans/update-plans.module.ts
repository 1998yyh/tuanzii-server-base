import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AdminUpdatePlan } from './entities/admin-update-plan.entity';
import { AdminUpdatePlanWorkspace } from './entities/admin-update-plan-workspace.entity';
import { AdminUpdatePlanTurn } from './entities/admin-update-plan-turn.entity';
import { AdminUpdatePlanMessage } from './entities/admin-update-plan-message.entity';
import { UpdatePlansController } from './update-plans.controller';
import { UpdatePlansService } from './update-plans.service';
import { UpdatePlansAdminGuard } from './guards/update-plans-admin.guard';
import { UpdatePlanStudioController } from './studio/update-plan-studio.controller';
import { UpdatePlanStudioService } from './studio/update-plan-studio.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      AdminUpdatePlan,
      AdminUpdatePlanWorkspace,
      AdminUpdatePlanTurn,
      AdminUpdatePlanMessage,
    ]),
  ],
  controllers: [UpdatePlansController, UpdatePlanStudioController],
  providers: [UpdatePlansService, UpdatePlanStudioService, UpdatePlansAdminGuard],
  exports: [UpdatePlansService, UpdatePlanStudioService],
})
export class UpdatePlansModule {}
