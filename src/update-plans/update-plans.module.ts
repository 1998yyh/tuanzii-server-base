import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { encryptionKeyProvider } from '../common/providers/encryption-key.provider';
import { AdminUpdatePlan } from './entities/admin-update-plan.entity';
import { AdminUpdatePlanWorkspace } from './entities/admin-update-plan-workspace.entity';
import { AdminUpdatePlanTurn } from './entities/admin-update-plan-turn.entity';
import { AdminUpdatePlanMessage } from './entities/admin-update-plan-message.entity';
import { AdminUpdatePlanRepoDefault } from './entities/admin-update-plan-repo-default.entity';
import { AdminUpdatePlanIssue } from './entities/admin-update-plan-issue.entity';
import { AdminUpdatePlanPublication } from './entities/admin-update-plan-publication.entity';
import { AdminUpdatePlanGitHubConfig } from './entities/admin-update-plan-github-config.entity';
import { AdminUpdatePlanRepository } from './entities/admin-update-plan-repository.entity';
import { UpdatePlansController } from './update-plans.controller';
import { UpdatePlansService } from './update-plans.service';
import { UpdatePlansAdminGuard } from './guards/update-plans-admin.guard';
import { UpdatePlanStudioController } from './studio/update-plan-studio.controller';
import { UpdatePlanStudioService } from './studio/update-plan-studio.service';
import { GitHubRestClient } from './github/github-rest.client';
import { UpdatePlanGitHubService } from './github/update-plan-github.service';
import {
  UpdatePlanGitHubController,
  UpdatePlanIssueController,
} from './github/update-plan-github.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      AdminUpdatePlan,
      AdminUpdatePlanWorkspace,
      AdminUpdatePlanTurn,
      AdminUpdatePlanMessage,
      AdminUpdatePlanRepoDefault,
      AdminUpdatePlanIssue,
      AdminUpdatePlanPublication,
      AdminUpdatePlanGitHubConfig,
      AdminUpdatePlanRepository,
    ]),
  ],
  controllers: [
    UpdatePlansController,
    UpdatePlanStudioController,
    UpdatePlanGitHubController,
    UpdatePlanIssueController,
  ],
  providers: [
    encryptionKeyProvider,
    UpdatePlansService,
    UpdatePlanStudioService,
    UpdatePlansAdminGuard,
    { provide: GitHubRestClient, useFactory: () => new GitHubRestClient() },
    UpdatePlanGitHubService,
  ],
  exports: [UpdatePlansService, UpdatePlanStudioService, UpdatePlanGitHubService],
})
export class UpdatePlansModule {}
