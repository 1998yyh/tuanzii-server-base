export const UPDATE_PLAN_STAGES = [
  'inbox',
  'planned',
  'in_progress',
  'released',
  'paused',
] as const;

export type UpdatePlanStage = (typeof UPDATE_PLAN_STAGES)[number];

export const DEFAULT_BOARD_STAGES: readonly UpdatePlanStage[] = [
  'inbox',
  'planned',
  'in_progress',
  'released',
] as const;

export const UPDATE_PLAN_LEVELS = ['high', 'medium', 'low', 'unset'] as const;

export type UpdatePlanLevel = (typeof UPDATE_PLAN_LEVELS)[number];

export const DEFAULT_PROJECT = '未分类';

export const PRESET_PROJECTS = ['团子 Admin', 'Agent', '小肥鱼', '寻势'] as const;
