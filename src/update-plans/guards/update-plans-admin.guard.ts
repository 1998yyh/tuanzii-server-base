import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { UserRole } from '../../users/users.entity';

@Injectable()
export class UpdatePlansAdminGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<{ user?: { role?: string } }>();
    if (request.user?.role !== UserRole.ADMIN) {
      throw new ForbiddenException('仅管理员可访问更新计划');
    }
    return true;
  }
}
