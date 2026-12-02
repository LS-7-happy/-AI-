import { writeFileSync } from 'node:fs';
import { stringify } from 'yaml';
import { z } from 'zod';
import { taskSchema, proposalResultSchema, checkDefinitionSchema } from '@zy/contracts';
const W = '/workspaces/{workspaceId}',
  P = W + '/projects/{projectId}',
  C = P + '/changes/{changeId}';
type Spec = Record<string, any>;
const schemas: Spec = {
  Error: {
    type: 'object',
    required: ['error', 'requestId'],
    properties: {
      error: {
        type: 'object',
        required: ['code', 'message'],
        properties: { code: { type: 'string' }, message: { type: 'string' }, details: {} },
      },
      requestId: { type: 'string' },
    },
  },
  Task: z.toJSONSchema(taskSchema, { unrepresentable: 'any' }),
  ProposalResult: z.toJSONSchema(proposalResultSchema, { unrepresentable: 'any' }),
  CheckDefinition: z.toJSONSchema(checkDefinitionSchema),
  Login: {
    type: 'object',
    required: ['account', 'password'],
    properties: { account: { type: 'string' }, password: { type: 'string', writeOnly: true } },
  },
  Session: {
    type: 'object',
    required: [
      'authenticated',
      'user',
      'mustChangePassword',
      'memberships',
      'capabilities',
      'csrfToken',
    ],
    properties: {
      authenticated: { type: 'boolean' },
      user: {
        type: ['object', 'null'],
        properties: {
          id: { type: 'string' },
          account: { type: 'string' },
          name: { type: 'string' },
          isInstanceAdmin: { type: 'boolean' },
        },
      },
      mustChangePassword: { type: 'boolean' },
      memberships: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            workspaceId: { type: 'string' },
            role: { type: 'string' },
            enabled: { type: 'integer' },
          },
        },
      },
      capabilities: { type: 'object' },
      csrfToken: { type: 'string' },
    },
  },
  Project: {
    type: 'object',
    required: ['name'],
    properties: {
      id: { type: 'string', readOnly: true },
      workspaceId: { type: 'string', readOnly: true },
      name: { type: 'string', maxLength: 200 },
      description: { type: 'string' },
      restrictedAccess: { type: 'boolean' },
      members: { type: 'array', items: { type: 'string' } },
      rowVersion: { type: 'integer', readOnly: true },
      sourceConnected: { type: 'boolean', readOnly: true },
    },
  },
  Change: {
    type: 'object',
    required: ['title', 'description', 'ownerId', 'risk', 'acceptanceCriteria'],
    properties: {
      id: { type: 'string', readOnly: true },
      title: { type: 'string', maxLength: 200 },
      description: { type: 'string', maxLength: 20000 },
      businessOwner: { type: 'string' },
      ownerId: { type: 'string' },
      risk: { enum: ['low', 'medium', 'high'] },
      plannedDate: { type: ['string', 'null'], format: 'date' },
      acceptanceCriteria: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          required: ['id', 'text'],
          properties: { id: { type: 'string' }, text: { type: 'string' } },
        },
      },
      status: {
        enum: ['draft', 'ready', 'implementing', 'reviewing', 'ready_to_release', 'released'],
        readOnly: true,
      },
      rowVersion: { type: 'integer', readOnly: true },
      sourceVersion: { type: 'integer', readOnly: true },
      tasks: {
        type: 'array',
        items: { $ref: '#/components/schemas/ImplementationTask' },
        readOnly: true,
      },
      evidence: { type: 'array', items: { $ref: '#/components/schemas/Evidence' }, readOnly: true },
      allowedActions: { type: 'object', additionalProperties: { type: 'boolean' }, readOnly: true },
      gateReasons: {
        type: 'array',
        items: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' } } },
        readOnly: true,
      },
    },
  },
  ImplementationTask: {
    type: 'object',
    required: ['title', 'assigneeId', 'criterionIds'],
    properties: {
      id: { type: 'string', readOnly: true },
      title: { type: 'string' },
      assigneeId: { type: 'string' },
      plannedDate: { type: ['string', 'null'] },
      criterionIds: { type: 'array', minItems: 1, items: { type: 'string' } },
      implementationNotes: { type: 'string' },
      completed: { type: 'boolean' },
    },
  },
  Evidence: {
    type: 'object',
    required: ['criterionId', 'name', 'url'],
    properties: {
      id: { type: 'string', readOnly: true },
      criterionId: { type: 'string' },
      name: { type: 'string' },
      url: { type: 'string', format: 'uri', pattern: '^https?://' },
      notes: { type: 'string' },
    },
  },
  Check: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      status: {
        enum: [
          'queued',
          'running',
          'cancelling',
          'passed',
          'failed',
          'cancelled',
          'timed_out',
          'interrupted',
        ],
      },
      sourceVersion: { type: 'integer' },
      sourceFingerprint: { type: 'string' },
      checkConfigHash: { type: 'string' },
      stale: { type: 'boolean' },
      results: { type: 'array', items: { type: 'object' } },
      truncated: { type: 'boolean' },
    },
  },
};
const paths: Spec = {};
let count = 0;
function object(properties: Spec, required = Object.keys(properties)) {
  return { type: 'object', properties, required };
}
const string = { type: 'string' },
  boolean = { type: 'boolean' },
  strings = { type: 'array', items: string };
function add(
  method: string,
  path: string,
  summary: string,
  input?: Spec,
  output: Spec = {},
  options: {
    status?: number;
    etag?: boolean;
    idem?: boolean;
    public?: boolean;
    download?: string;
    permission?: string;
  } = {},
) {
  const parameters: Spec[] = [...path.matchAll(/\{(\w+)\}/g)].map((v) => ({
    in: 'path',
    name: v[1],
    required: true,
    schema: string,
  }));
  if (!['get', 'head'].includes(method))
    parameters.push({ in: 'header', name: 'X-CSRF-Token', required: true, schema: string });
  if (options.etag) parameters.push({ in: 'header', name: 'If-Match', required: true, schema: string });
  if (options.idem)
    parameters.push({ in: 'header', name: 'Idempotency-Key', required: true, schema: string });
  const code = String(options.status || 200),
    responses: Spec = {
      [code]: {
        description: '成功',
        headers: { ETag: { description: '可变资源的当前版本；聚合修改返回新变更ETag', schema: string } },
        content: {
          [options.download || 'application/json']: {
            schema: options.download ? string : object({ data: output, requestId: string }),
          },
        },
      },
    };
  for (const code of ['400', '401', '403', '404', '409', '412', '413', '422', '428', '500', '503'])
    responses[code] = {
      description:
        (
          {
            '409': '状态或幂等冲突',
            '412': '版本冲突',
            '422': '字段校验失败',
            '428': '缺少版本条件或幂等键',
          } as Spec
        )[code] || '请求失败',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
    };
  paths[path] ||= {};
  paths[path][method] = {
    operationId: `operation${++count}`,
    summary,
    description: options.permission || '有效账号、启用工作区成员、项目访问与资源归属逐次校验。',
    security: options.public ? [] : [{ sessionCookie: [] }],
    parameters,
    ...(input
      ? { requestBody: { required: true, content: { 'application/json': { schema: input } } } }
      : {}),
    responses,
  };
}
const ref = (name: string) => ({ $ref: '#/components/schemas/' + name }),
  arr = (name: string) => ({ type: 'array', items: ref(name) });
add('get', '/health', '最小健康信息', undefined, object({ status: { const: 'ok' } }), { public: true });
add('get', '/auth/session', '会话与预会话CSRF', undefined, ref('Session'), { public: true });
const connectionStatus = object({ configured: boolean, provider: string, model: string });
add(
  'get',
  '/model-connection',
  '读取当前登录会话模型连接状态（不返回密钥）',
  undefined,
  connectionStatus,
  { permission: '有效登录会话；仅当前会话可见。' },
);
add(
  'put',
  '/model-connection',
  '保存临时模型连接（仅服务端内存）',
  object({
    provider: { type: 'string', enum: ['deepseek', 'openai'] },
    model: string,
    apiKey: { type: 'string', writeOnly: true, maxLength: 1024 },
  }),
  connectionStatus,
  { permission: '有效登录会话和CSRF；不写入数据库、日志或持久化幂等缓存；保存不进行外部请求。' },
);
add('delete', '/model-connection', '清除当前会话模型连接', undefined, object({ configured: boolean }), {
  permission: '有效登录会话和CSRF；不影响其他用户。',
});
add(
  'post',
  '/model-connection/test',
  '发送固定探针验证当前会话模型连接和 JSON 响应；可能产生调用费用',
  undefined,
  object({
    status: string,
    testedAt: string,
    durationMs: { type: 'number' },
    provider: string,
    model: string,
  }),
  { permission: '有效会话和CSRF；每IP每分钟最多5次；不持久化密钥或测试内容。' },
);
add('get', P + '/health', '项目数据库、源码配置和检查就绪状态；路径仅管理员可见');
add('post', '/auth/login', '账号登录', ref('Login'), ref('Session'), { public: true });
add('post', '/auth/logout', '撤销会话', object({}), object({ loggedOut: boolean }), { public: true });
add(
  'post',
  '/auth/change-password',
  '首次或普通改密',
  object({
    oldPassword: string,
    newPassword: { type: 'string', minLength: 12 },
    confirmPassword: string,
  }),
  ref('Session'),
);
add('get', '/workspaces', '可访问工作区', undefined, {
  type: 'array',
  items: object({ id: string, name: string }),
});
add(
  'get',
  '/admin/users',
  '选择已有账号，query筛选',
  undefined,
  { type: 'array', items: { type: 'object' } },
  { permission: '仅实例管理员' },
);
add(
  'patch',
  '/admin/users/{userId}',
  '全局账号启停',
  object({ accountEnabled: boolean }),
  {},
  { etag: true, permission: '仅实例管理员' },
);
add('get', W + '/members', '工作区成员与状态', undefined, { type: 'array', items: { type: 'object' } });
add(
  'post',
  W + '/members',
  '新增独立账号并加入',
  object({
    account: string,
    name: string,
    initialPassword: { type: 'string', minLength: 12 },
    role: { enum: ['product_owner', 'developer', 'reviewer', 'release_manager'] },
  }),
  {},
  { status: 201, idem: true, permission: '实例管理员且属于工作区' },
);
add(
  'post',
  W + '/members/attach',
  '加入已有账号',
  object({ userId: string, role: string }),
  {},
  { status: 201, idem: true, permission: '实例管理员且属于工作区' },
);
add(
  'patch',
  W + '/members/{userId}',
  '维护工作区职责与状态',
  object({ name: string, role: string, membershipEnabled: boolean }),
  {},
  { etag: true, permission: '实例管理员' },
);
add(
  'post',
  W + '/members/{userId}/reset-password',
  '重设并撤销旧会话',
  object({ newPassword: { type: 'string', minLength: 12 } }),
  {},
  { idem: true, permission: '实例管理员' },
);
add('get', W + '/projects', '授权项目列表', undefined, arr('Project'));
add('post', W + '/projects', '创建项目', ref('Project'), ref('Project'), {
  status: 201,
  idem: true,
  permission: '产品负责人',
});
add('get', P, '项目与ETag', undefined, ref('Project'));
add('patch', P, '项目业务设置', ref('Project'), ref('Project'), {
  etag: true,
  permission: '产品负责人',
});
add('get', P + '/source-config', '源码接入摘要或管理员设置');
add(
  'patch',
  P + '/source-config',
  '设置可信服务器工程',
  object({ rootPath: string }),
  {},
  { etag: true, permission: '实例管理员' },
);
add('get', P + '/check-definitions', '读取检查名或管理员定义');
add(
  'patch',
  P + '/check-definitions',
  '定义必需检查',
  object({ checks: { type: 'object', additionalProperties: ref('CheckDefinition') } }),
  {},
  { etag: true, permission: '实例管理员' },
);
add('get', P + '/proposal-capabilities', '规则和模型可用性');
add(
  'post',
  P + '/proposals',
  '创建可取消整理作业',
  object({
    rawText: { type: 'string', minLength: 10, maxLength: 20000 },
    mode: { enum: ['rule', 'model'] },
  }),
  object({ id: string, status: string, inputHash: string, pollUrl: string }),
  { status: 202, idem: true },
);
add(
  'get',
  P + '/proposals/{proposalId}',
  '整理状态与结果',
  undefined,
  object({
    id: string,
    status: {
      enum: [
        'queued',
        'running',
        'cancelling',
        'succeeded',
        'failed',
        'cancelled',
        'timed_out',
        'interrupted',
      ],
    },
    result: { anyOf: [ref('ProposalResult'), { type: 'null' }] },
  }),
);
add('post', P + '/proposals/{proposalId}/cancel', '取消整理', object({}));
add('post', P + '/task-exports', '导出已校验任务', ref('Task'), ref('Task'), {
  download: 'application/json',
});
add('get', P + '/overview', '项目待处理队列');
add('get', P + '/quality', '项目质量门禁');
add(
  'get',
  P + '/changes',
  '分页筛选变更，page/pageSize/search/status/risk/ownerId',
  undefined,
  object({
    items: arr('Change'),
    page: { type: 'integer' },
    pageSize: { type: 'integer' },
    total: { type: 'integer' },
  }),
);
add('post', P + '/changes', '创建需求草稿', ref('Change'), ref('Change'), {
  status: 201,
  idem: true,
  permission: '产品负责人',
});
add('get', C, '当前变更聚合、门禁与ETag', undefined, ref('Change'));
add('patch', C, '编辑允许阶段的需求', ref('Change'), ref('Change'), {
  etag: true,
  permission: '产品负责人；draft或implementing',
});
for (const action of ['confirm', 'start', 'submit-review', 'reopen'])
  add(
    'post',
    C + '/actions/' + action,
    '阶段动作 ' + action,
    action === 'reopen' ? object({ reason: string }) : object({}),
    ref('Change'),
    { etag: true, idem: true, permission: '校验阶段、职责、当前版本与门禁' },
  );
add('get', C + '/tasks', '实现任务', undefined, arr('ImplementationTask'));
for (const method of ['post', 'patch', 'delete'])
  add(
    method,
    C + '/tasks' + (method === 'post' ? '' : '/{taskId}'),
    method + ' 实现任务',
    method === 'delete' ? undefined : ref('ImplementationTask'),
    ref('Change'),
    {
      status: method === 'post' ? 201 : 200,
      etag: true,
      idem: method === 'post',
      permission: '研发成员，开发中，使用变更聚合ETag',
    },
  );
for (const method of ['post', 'patch', 'delete'])
  add(
    method,
    C + '/acceptance-evidence' + (method === 'post' ? '' : '/{evidenceId}'),
    method + ' 验收依据',
    method === 'delete' ? undefined : ref('Evidence'),
    ref('Change'),
    {
      status: method === 'post' ? 201 : 200,
      etag: true,
      idem: method === 'post',
      permission: '研发成员，开发中，使用变更聚合ETag',
    },
  );
add('get', C + '/discussions', '讨论');
add('post', C + '/discussions', '增加未发布讨论', object({ body: string }), ref('Change'), {
  status: 201,
  etag: true,
  idem: true,
});
add('get', C + '/activities', '需求活动');
add('get', C + '/gates', '当前版本统一门禁');
add('get', C + '/checks', '检查历史', undefined, arr('Check'));
add('post', C + '/checks', '创建真实检查', object({ checkNames: strings }), ref('Check'), {
  status: 202,
  etag: true,
  idem: true,
  permission: '研发或审查职责，开发中或待审查',
});
add('get', C + '/checks/{checkId}', '检查与过期状态', undefined, ref('Check'));
add('get', C + '/checks/{checkId}/logs', '游标增量日志，cursor参数');
add('post', C + '/checks/{checkId}/cancel', '请求取消检查', object({}), ref('Check'), { status: 202 });
add(
  'post',
  C + '/reviews',
  '独立审查',
  object({ decision: { enum: ['approve', 'request_changes'] }, opinion: string }),
  ref('Change'),
  { status: 201, etag: true, idem: true, permission: '独立审查者，非实现参与者；批准须当前检查通过' },
);
add(
  'post',
  C + '/releases',
  '发布不可变快照',
  object({}),
  { type: 'object' },
  { status: 201, etag: true, idem: true, permission: '发布负责人，当前检查和独立批准有效' },
);
add('get', C + '/releases', '发布列表');
add('get', C + '/releases/{releaseId}', '发布快照');
add(
  'get',
  C + '/releases/{releaseId}/export',
  '从快照导出发布单',
  undefined,
  {},
  { download: 'text/markdown' },
);
add('get', P + '/runs', '运行证据索引，query筛选');
add('get', P + '/runs/{runId}', '只读运行清单');
add('get', P + '/runs/{runId}/artifacts/{artifactKey}', '白名单证据JSON');
add('get', W + '/audit', '分页审计，actorId/from/to/action/changeId筛选');
add('post', W + '/audit/verify', '完整工作区链校验汇总', object({}));
add('get', W + '/audit/export', '授权范围CSV', undefined, {}, { download: 'text/csv' });
add('get', '/runtime/status', '按权限返回运行条件');
const spec = {
  openapi: '3.1.0',
  info: {
    title: '智云AI研发工具链 API',
    version: '2.1.0',
    description:
      '与实际路由对应。会话Cookie + CSRF。任务/依据写入使用变更聚合If-Match；422字段错误、412版本冲突、409门禁/幂等冲突。具体业务边界见分阶段说明。',
  },
  servers: [{ url: '/api/v1' }],
  components: {
    securitySchemes: { sessionCookie: { type: 'apiKey', in: 'cookie', name: 'zy_session' } },
    schemas,
  },
  paths,
};
writeFileSync('docs/openapi.yaml', stringify(spec, { lineWidth: 110 }));
console.info(`OpenAPI: ${count} operations`);
