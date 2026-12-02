import { z } from 'zod';
export const roles = ['product_owner', 'developer', 'reviewer', 'release_manager'] as const;
export const changeStates = [
  'draft',
  'ready',
  'implementing',
  'reviewing',
  'ready_to_release',
  'released',
] as const;
export const checkStates = [
  'queued',
  'running',
  'cancelling',
  'passed',
  'failed',
  'cancelled',
  'timed_out',
  'interrupted',
] as const;
export const proposalStates = [
  'queued',
  'running',
  'cancelling',
  'succeeded',
  'failed',
  'cancelled',
  'timed_out',
  'interrupted',
] as const;
export const text = (min: number, max: number) =>
  z
    .string()
    .trim()
    .refine((s) => [...s].length >= min && [...s].length <= max, `长度须为 ${min}—${max} 个字符`);
export const titleSchema = text(1, 200);
export const rawTextSchema = text(1, 20000).refine(
  (s) => [...s.replace(/\s/gu, '')].length >= 10,
  '原文至少 10 个非空白字符',
);
export const passwordSchema = z
  .string()
  .refine((s) => [...s].length >= 12 && [...s].length <= 256, '密码须为12—256位');
export const relativeFileSchema = z
  .string()
  .min(1)
  .max(500)
  .refine(
    (s) =>
      !s.includes('\\') &&
      !s.startsWith('/') &&
      !s.includes(':') &&
      ![...s].some((c) => c.charCodeAt(0) < 32) &&
      s.split('/').every((p) => p !== '..' && p !== '.' && p !== '') &&
      !s
        .split('/')
        .some((p) => /[. ]$/.test(p) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(p)),
    '须为安全的项目内相对路径，使用 / 分隔',
  );
export const criterionSchema = z.object({ id: text(1, 100), text: text(1, 2000) }).strict();
export const suggestionSchema = z
  .object({
    id: text(1, 100),
    title: titleSchema,
    criterionIds: z.array(z.string()).min(1),
    verificationMethod: text(1, 10000),
  })
  .strict();
export const proposalResultSchema = z
  .object({
    title: titleSchema,
    description: text(1, 20000),
    acceptanceCriteria: z.array(criterionSchema).min(1).max(50),
    suggestedTasks: z.array(suggestionSchema).max(8),
    openQuestions: z.array(text(1, 2000)).max(20),
  })
  .strict()
  .superRefine((v, ctx) => {
    const ids = new Set(v.acceptanceCriteria.map((c) => c.id));
    if (ids.size !== v.acceptanceCriteria.length)
      ctx.addIssue({ code: 'custom', message: '标准ID重复', path: ['acceptanceCriteria'] });
    if (new Set(v.suggestedTasks.map((t) => t.id)).size !== v.suggestedTasks.length)
      ctx.addIssue({ code: 'custom', message: '建议任务ID重复', path: ['suggestedTasks'] });
    v.suggestedTasks.forEach((t, i) => {
      if (t.criterionIds.some((id) => !ids.has(id)))
        ctx.addIssue({
          code: 'custom',
          message: '标准关联失效',
          path: ['suggestedTasks', i, 'criterionIds'],
        });
    });
  });
export const taskSchema = z
  .object({
    schemaVersion: z.literal(1),
    taskId: text(1, 100),
    ...proposalResultSchema.shape,
    source: z
      .object({
        workspaceId: z.string(),
        projectId: z.string(),
        changeId: z.string(),
        sourceVersion: z.number().int().positive(),
      })
      .strict()
      .optional(),
    allowedFiles: z.array(relativeFileSchema).min(1).max(50),
    contextFiles: z.array(relativeFileSchema).max(50),
    checks: z.array(text(1, 80)).min(1).max(20),
  })
  .strict()
  .superRefine((v, ctx) => {
    // Validate only the proposal fields: task-specific fields are intentionally excluded.
    const { title, description, acceptanceCriteria, suggestedTasks, openQuestions } = v;
    const parsed = proposalResultSchema.safeParse({
      title,
      description,
      acceptanceCriteria,
      suggestedTasks,
      openQuestions,
    });
    if (!parsed.success)
      parsed.error.issues.forEach((issue) =>
        ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message }),
      );
    if (
      new Set([...v.allowedFiles, ...v.contextFiles]).size !==
      v.allowedFiles.length + v.contextFiles.length
    )
      ctx.addIssue({ code: 'custom', message: '文件路径重复或读写范围重叠' });
    if (new Set(v.checks).size !== v.checks.length)
      ctx.addIssue({ code: 'custom', message: '检查名重复' });
  });
export const checkDefinitionSchema = z
  .object({
    command: text(1, 500),
    args: z.array(z.string().max(1000)).max(50),
    timeoutMs: z.number().int().min(100).max(3600000).default(120000),
  })
  .strict();
export const projectConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    projectId: z.string().default('local'),
    evidenceDirectory: z.literal('.zy/runs').default('.zy/runs'),
    checks: z.record(z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/), checkDefinitionSchema),
    repairMaxDepth: z.literal(2).default(2),
    contextLimits: z
      .object({
        maxFiles: z.number().int().min(1).max(100).default(50),
        maxFileBytes: z.number().int().min(1).max(1048576).default(262144),
        maxTotalBytes: z.number().int().min(1).max(4194304).default(2097152),
      })
      .default({ maxFiles: 50, maxFileBytes: 262144, maxTotalBytes: 2097152 }),
  })
  .strict();
export type TaskContract = z.infer<typeof taskSchema>;
export type ProjectConfig = z.infer<typeof projectConfigSchema>;
export const healthSchema = z.object({
  data: z.object({ status: z.literal('ok') }),
  requestId: z.string(),
});
export class AppError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}
