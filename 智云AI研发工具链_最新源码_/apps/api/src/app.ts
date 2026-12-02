import express from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import cookieParser from 'cookie-parser';
import pinoHttp from 'pino-http';
import { z, ZodError } from 'zod';
import {
  AppError,
  roles,
  rawTextSchema,
  passwordSchema,
  titleSchema,
  criterionSchema,
  proposalResultSchema,
  taskSchema,
  checkDefinitionSchema,
  text,
} from '@zy/contracts';
import { uid, hash, now, authorizedRoot, fingerprint, loadProject, safeFile } from '@zy/core';
import { lockProject } from '../../../packages/core/src/execution.js';
import { modelJson } from '../../../packages/core/src/model.js';
import { readFileSync, readdirSync, existsSync, mkdirSync, writeFileSync, lstatSync } from 'node:fs';
import path from 'node:path';
import { audit, type Db } from './db.js';
import type { Config } from './config.js';
import { passwordHash, passwordMatches, token } from './security.js';

const J = (s: string | null | undefined, fallback: any = {}) => (s ? JSON.parse(s) : fallback);
const bad = (status: number, code: string, message: string, details?: unknown): never => {
  throw new AppError(status, code, message, details);
};
const match = (req: any, etag: string) => {
  if (!req.headers['if-match']) bad(428, 'PRECONDITION_REQUIRED', '请携带当前资源If-Match');
  if (req.headers['if-match'] !== etag)
    bad(412, 'VERSION_CONFLICT', '记录已更新，请保留编辑并读取最新版本');
};
const changeTag = (row: any) => `"change-${row.id}-r${row.row_version}"`;
const projectTag = (row: any) => `"project-${row.id}-r${row.version}"`;
const allowedMember = (db: Db, pid: string, userId: string) => {
  const p = db.prepare('SELECT * FROM projects WHERE id=?').get(pid) as any;
  const m =
    p &&
    db
      .prepare(
        'SELECT m.* FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.workspace_id=? AND m.user_id=? AND m.enabled=1 AND u.enabled=1',
      )
      .get(p.workspace_id, userId);
  return Boolean(m && (!p.restricted || J(p.members, []).includes(userId)));
};
export function createApp(db: Db, cfg: Config) {
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);
  const controllers = new Map<string, AbortController>();
  const modelConnections = new Map<
    string,
    { provider: string; baseUrl: string; name: string; apiKey: string; expires: number }
  >();
  const providers = {
    deepseek: { baseUrl: 'https://api.deepseek.com', defaultModel: 'deepseek-chat' },
    openai: { baseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4.1-mini' },
  };
  function sessionModel(req: any) {
    for (const [key, value] of modelConnections)
      if (value.expires <= Date.now()) modelConnections.delete(key);
    return modelConnections.get(req.session?.token_hash);
  }
  app.use(helmet());
  app.use((req: any, res, next) => {
    req.requestId = uid('req');
    res.setHeader('X-Request-Id', req.requestId);
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use(
    pinoHttp({
      enabled: cfg.NODE_ENV !== 'test',
      quietReqLogger: true,
      serializers: {
        req: (req: any) => ({ method: req.method, url: req.url }),
        res: (res: any) => ({ statusCode: res.statusCode }),
      },
      redact: ['req.headers.cookie', 'req.headers.authorization', 'req.headers.x-csrf-token'],
    }),
  );
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());
  app.use(
    '/api/v1/auth/login',
    rateLimit({
      windowMs: 60000,
      limit: 10,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      handler: (req: any, _res, next) =>
        next(new AppError(429, 'RATE_LIMITED', '登录尝试过于频繁，请稍后重试')),
    }),
  );
  app.use((req: any, _res, next) => {
    const session = req.cookies.zy_session
      ? (db
          .prepare('SELECT * FROM sessions WHERE token_hash=? AND expires>?')
          .get(hash(req.cookies.zy_session), Date.now()) as any)
      : null;
    req.session = session;
    req.user = session?.user_id
      ? db.prepare('SELECT * FROM users WHERE id=? AND enabled=1').get(session.user_id)
      : null;
    next();
  });
  app.use('/api/v1', (req: any, _res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    if (req.headers.origin && req.headers.origin !== cfg.PUBLIC_ORIGIN)
      return next(new AppError(403, 'CSRF_FAILED', '请求来源不匹配'));
    if (!req.session || req.headers['x-csrf-token'] !== req.session.csrf)
      return next(new AppError(403, 'CSRF_FAILED', '会话或CSRF令牌无效，请刷新会话'));
    next();
  });
  function send(req: any, res: any, data: any, status = 200, etag?: string) {
    if (etag) res.setHeader('ETag', etag);
    res.status(status).json({ data, requestId: req.requestId });
  }
  function route(method: string, url: string, fn: (req: any) => any, status = 200) {
    (app as any)[method]('/api/v1' + url, (req: any, res: any, next: any) => {
      try {
        let data: any;
        let resultStatus = status;
        let tag: string | undefined;
        const write = !['get', 'head'].includes(method);
        const key = req.headers['idempotency-key'] as string | undefined;
        const scope = `${req.user?.id || req.session?.token_hash}:${url}:${req.path}`;
        const requestHash = hash({ body: req.body || {}, method });
        const execute = () => {
          const old = key
            ? (db
                .prepare('SELECT * FROM idempotency WHERE scope=? AND key=? AND expires>?')
                .get(scope, key, Date.now()) as any)
            : null;
          if (old) {
            if (old.request_hash !== requestHash)
              bad(409, 'IDEMPOTENCY_CONFLICT', '同一幂等键不能提交不同内容');
            data = J(old.response);
            resultStatus = old.status;
            tag = old.etag;
            return;
          }
          if (
            write &&
            method === 'post' &&
            req.user &&
            !url.startsWith('/auth/') &&
            !url.endsWith('/cancel') &&
            !url.endsWith('/verify') &&
            !url.endsWith('/task-exports') &&
            !key
          )
            bad(428, 'IDEMPOTENCY_KEY_REQUIRED', '请携带Idempotency-Key');
          data = fn(req);
          tag = req.responseTag;
          if (key && write)
            db.prepare('INSERT OR REPLACE INTO idempotency VALUES(?,?,?,?,?,?,?)').run(
              scope,
              key,
              requestHash,
              JSON.stringify(data),
              status,
              tag || null,
              Date.now() + 86400000,
            );
        };
        if (write) db.transaction(execute)();
        else execute();
        if (req.download) {
          res.setHeader('Content-Disposition', `attachment; filename="${req.download.filename}"`);
          res.type(req.download.type);
          res.send(req.download.body);
        } else send(req, res, data, resultStatus, tag);
      } catch (e) {
        next(e);
      }
    });
  }
  function sessionDto(req: any) {
    return {
      authenticated: !!req.user,
      user: req.user
        ? {
            id: req.user.id,
            account: req.user.account,
            name: req.user.name,
            isInstanceAdmin: !!req.user.admin,
          }
        : null,
      mustChangePassword: !!req.session?.restricted,
      memberships: req.user
        ? db
            .prepare('SELECT workspace_id AS workspaceId,role,enabled FROM memberships WHERE user_id=?')
            .all(req.user.id)
        : [],
      capabilities: { manageInstance: !!req.user?.admin },
      csrfToken: req.session.csrf,
    };
  }
  function issueSession(req: any, res: any, user: any | null) {
    const raw = token();
    const s = {
      token_hash: hash(raw),
      user_id: user?.id || null,
      csrf: token(),
      expires: Date.now() + cfg.SESSION_TTL_SECONDS * 1000,
      restricted: user?.must_change || 0,
    };
    if (req.session) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(req.session.token_hash);
    db.prepare('INSERT INTO sessions VALUES(?,?,?,?,?)').run(
      s.token_hash,
      s.user_id,
      s.csrf,
      s.expires,
      s.restricted,
    );
    res.cookie('zy_session', raw, {
      httpOnly: true,
      secure: cfg.NODE_ENV === 'production',
      sameSite: 'strict',
      path: '/',
      maxAge: cfg.SESSION_TTL_SECONDS * 1000,
    });
    req.session = s;
    req.user = user;
  }
  app.get('/api/v1/health', (req: any, res) => send(req, res, { status: 'ok' }));
  app.get('/api/v1/auth/session', (req: any, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!req.session || (req.session.user_id && !req.user)) issueSession(req, res, null);
    send(req, res, sessionDto(req));
  });
  app.post('/api/v1/auth/login', (req: any, res, next) => {
    try {
      const body = z.object({ account: text(1, 100), password: z.string().max(256) }).parse(req.body);
      const user = db
        .prepare('SELECT * FROM users WHERE account=? AND enabled=1')
        .get(body.account) as any;
      const fallback = '0'.repeat(32) + ':' + '0'.repeat(128);
      if (!passwordMatches(body.password, user?.password || fallback) || !user)
        bad(401, 'LOGIN_FAILED', '账号或密码不正确，或账号已停用');
      for (const m of db
        .prepare('SELECT workspace_id FROM memberships WHERE user_id=? AND enabled=1')
        .all(user.id) as any[])
        audit(db, m.workspace_id, user.id, 'auth.login', {});
      issueSession(req, res, user);
      send(req, res, sessionDto(req));
    } catch (e) {
      next(e);
    }
  });
  app.post('/api/v1/auth/logout', (req: any, res) => {
    modelConnections.delete(req.session?.token_hash);
    if (req.session) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(req.session.token_hash);
    res.clearCookie('zy_session', { path: '/' });
    send(req, res, { loggedOut: true });
  });
  app.use('/api/v1', (req: any, _res, next) => {
    if (!req.user) return next(new AppError(401, 'UNAUTHENTICATED', '请登录'));
    if (req.session.restricted && req.path !== '/auth/change-password')
      return next(new AppError(403, 'PASSWORD_CHANGE_REQUIRED', '请先设置独立密码'));
    next();
  });
  app.post('/api/v1/auth/change-password', (req: any, res, next) => {
    try {
      const b = z
        .object({
          oldPassword: z.string().max(256),
          newPassword: passwordSchema,
          confirmPassword: z.string(),
        })
        .refine((v) => v.newPassword === v.confirmPassword, '两次密码不一致')
        .parse(req.body);
      if (!passwordMatches(b.oldPassword, req.user.password))
        bad(422, 'VALIDATION_FAILED', '原密码不正确');
      db.transaction(() => {
        db.prepare('UPDATE users SET password=?,must_change=0,version=version+1 WHERE id=?').run(
          passwordHash(b.newPassword),
          req.user.id,
        );
        db.prepare('DELETE FROM sessions WHERE user_id=?').run(req.user.id);
        for (const m of db
          .prepare('SELECT workspace_id FROM memberships WHERE user_id=? AND enabled=1')
          .all(req.user.id) as any[])
          audit(db, m.workspace_id, req.user.id, 'auth.password_changed', {});
      })();
      issueSession(req, res, db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id));
      send(req, res, sessionDto(req));
    } catch (e) {
      next(e);
    }
  });
  const admin = (r: any) => {
    if (!r.user.admin) bad(403, 'FORBIDDEN', '仅实例管理员可操作');
  };
  // Session secrets deliberately bypass the persistent idempotency store.
  app.get('/api/v1/model-connection', (req: any, res) => {
    const connection = sessionModel(req);
    send(req, res, {
      configured: !!connection,
      provider: connection?.provider || '',
      model: connection?.name || '',
    });
  });
  app.put('/api/v1/model-connection', (req: any, res, next) => {
    try {
      const body = z
        .object({
          provider: z.enum(['deepseek', 'openai']),
          model: z.string().trim().min(1).max(100),
          apiKey: z
            .string()
            .trim()
            .min(1)
            .max(1024)
            .regex(/^[\x21-\x7e]+$/),
        })
        .strict()
        .parse(req.body);
      modelConnections.set(req.session.token_hash, {
        provider: body.provider,
        baseUrl: providers[body.provider].baseUrl,
        name: body.model,
        apiKey: body.apiKey,
        expires: req.session.expires,
      });
      send(req, res, { configured: true, provider: body.provider, model: body.model });
    } catch {
      next(new AppError(422, 'VALIDATION_FAILED', '请填写有效的供应商、模型名称和 API Key'));
    }
  });
  app.post(
    '/api/v1/model-connection/test',
    rateLimit({ windowMs: 60000, limit: 5 }),
    async (req: any, res, next) => {
      try {
        const connection = sessionModel(req);
        if (!connection) bad(422, 'MODEL_UNAVAILABLE', '请先保存当前会话的临时连接');
        const started = Date.now();
        const result = await modelJson(
          { ...connection!, timeoutMs: 15000 },
          'Connection probe. Return exactly {"ok":true}. Do not request project data.',
        );
        if (result?.ok !== true)
          bad(502, 'MODEL_OUTPUT_INVALID', '模型响应可达，但未通过 JSON 契约验证');
        send(req, res, {
          status: 'passed',
          testedAt: now(),
          durationMs: Date.now() - started,
          provider: connection!.provider,
          model: connection!.name,
        });
      } catch (e) {
        next(
          e instanceof AppError
            ? e
            : new AppError(502, 'MODEL_UNAVAILABLE', '连接失败或超时，请检查网络、额度和模型名称'),
        );
      }
    },
  );
  app.delete('/api/v1/model-connection', (req: any, res) => {
    modelConnections.delete(req.session.token_hash);
    send(req, res, { configured: false });
  });
  const member = (r: any, workspaceId: string) => {
    const m = db
      .prepare('SELECT * FROM memberships WHERE workspace_id=? AND user_id=? AND enabled=1')
      .get(workspaceId, r.user.id) as any;
    if (!m) bad(403, 'FORBIDDEN', '不是当前工作区的启用成员');
    return m;
  };
  route('get', '/workspaces', (r) =>
    db
      .prepare(
        'SELECT w.* FROM workspaces w JOIN memberships m ON w.id=m.workspace_id WHERE m.user_id=? AND m.enabled=1',
      )
      .all(r.user.id),
  );
  route('get', '/admin/users', (r) => {
    admin(r);
    return db
      .prepare(
        'SELECT id,account,name,enabled AS accountEnabled,version AS rowVersion FROM users WHERE account LIKE ? OR name LIKE ? LIMIT 100',
      )
      .all(`%${r.query.query || ''}%`, `%${r.query.query || ''}%`);
  });
  route('patch', '/admin/users/:userId', (r) => {
    admin(r);
    const u = db.prepare('SELECT * FROM users WHERE id=?').get(r.params.userId) as any;
    if (!u) bad(404, 'NOT_FOUND', '账号不存在');
    match(r, `"user-${u.id}-r${u.version}"`);
    const b = z.object({ accountEnabled: z.boolean() }).strict().parse(r.body);
    if (u.id === r.user.id && !b.accountEnabled) bad(422, 'VALIDATION_FAILED', '不能停用当前管理员本人');
    db.prepare('UPDATE users SET enabled=?,version=version+1 WHERE id=?').run(+b.accountEnabled, u.id);
    if (!b.accountEnabled) db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id);
    return { id: u.id, accountEnabled: b.accountEnabled, rowVersion: u.version + 1 };
  });
  route('get', '/workspaces/:workspaceId/members', (r) => {
    member(r, r.params.workspaceId);
    return db
      .prepare(
        'SELECT u.id,u.account,u.name,u.enabled AS accountEnabled,m.enabled AS membershipEnabled,m.role,m.version AS rowVersion FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.workspace_id=?',
      )
      .all(r.params.workspaceId);
  });
  route(
    'post',
    '/workspaces/:workspaceId/members',
    (r) => {
      admin(r);
      member(r, r.params.workspaceId);
      const b = z
        .object({
          account: text(1, 100),
          name: titleSchema,
          initialPassword: passwordSchema,
          role: z.enum(roles),
        })
        .parse(r.body);
      const id = uid('usr');
      db.prepare('INSERT INTO users(id,account,name,password) VALUES(?,?,?,?)').run(
        id,
        b.account,
        b.name,
        passwordHash(b.initialPassword),
      );
      db.prepare('INSERT INTO memberships(workspace_id,user_id,role) VALUES(?,?,?)').run(
        r.params.workspaceId,
        id,
        b.role,
      );
      audit(db, r.params.workspaceId, r.user.id, 'member.created', { userId: id });
      return { id, account: b.account, name: b.name, role: b.role, rowVersion: 1 };
    },
    201,
  );
  route(
    'post',
    '/workspaces/:workspaceId/members/attach',
    (r) => {
      admin(r);
      member(r, r.params.workspaceId);
      const b = z.object({ userId: z.string(), role: z.enum(roles) }).parse(r.body);
      db.prepare('INSERT INTO memberships(workspace_id,user_id,role) VALUES(?,?,?)').run(
        r.params.workspaceId,
        b.userId,
        b.role,
      );
      audit(db, r.params.workspaceId, r.user.id, 'member.attached', b);
      return b;
    },
    201,
  );
  route('patch', '/workspaces/:workspaceId/members/:userId', (r) => {
    admin(r);
    member(r, r.params.workspaceId);
    const m = db
      .prepare('SELECT * FROM memberships WHERE workspace_id=? AND user_id=?')
      .get(r.params.workspaceId, r.params.userId) as any;
    if (!m) bad(404, 'NOT_FOUND', '成员不存在');
    match(r, `"member-${r.params.userId}-r${m.version}"`);
    const b = z
      .object({ name: titleSchema, role: z.enum(roles), membershipEnabled: z.boolean() })
      .parse(r.body);
    db.prepare('UPDATE users SET name=? WHERE id=?').run(b.name, r.params.userId);
    db.prepare(
      'UPDATE memberships SET role=?,enabled=?,version=version+1 WHERE workspace_id=? AND user_id=?',
    ).run(b.role, +b.membershipEnabled, r.params.workspaceId, r.params.userId);
    audit(db, r.params.workspaceId, r.user.id, 'member.updated', { userId: r.params.userId, ...b });
    return { ...b, rowVersion: m.version + 1 };
  });
  route('post', '/workspaces/:workspaceId/members/:userId/reset-password', (r) => {
    admin(r);
    member(r, r.params.workspaceId);
    const m = db
      .prepare('SELECT 1 FROM memberships WHERE workspace_id=? AND user_id=?')
      .get(r.params.workspaceId, r.params.userId);
    if (!m) bad(404, 'NOT_FOUND', '成员不存在');
    const b = z.object({ newPassword: passwordSchema }).parse(r.body);
    db.prepare('UPDATE users SET password=?,must_change=1,version=version+1 WHERE id=?').run(
      passwordHash(b.newPassword),
      r.params.userId,
    );
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(r.params.userId);
    audit(db, r.params.workspaceId, r.user.id, 'password.reset', { userId: r.params.userId });
    return { reset: true };
  });
  const P = '/workspaces/:workspaceId/projects/:projectId',
    C = P + '/changes/:changeId';
  function project(r: any) {
    const m = member(r, r.params.workspaceId);
    const p = db
      .prepare('SELECT * FROM projects WHERE id=? AND workspace_id=?')
      .get(r.params.projectId, r.params.workspaceId) as any;
    if (!p || !allowedMember(db, p.id, r.user.id)) bad(404, 'NOT_FOUND', '项目不可访问');
    r.project = p;
    r.role = m.role;
    return p;
  }
  app.use('/api/v1' + P, (r: any, _s, next) => {
    try {
      project(r);
      next();
    } catch (e) {
      next(e);
    }
  });
  function role(r: any, ...list: string[]) {
    if (!list.includes(r.role || member(r, r.params.workspaceId).role))
      bad(403, 'FORBIDDEN', '当前工作区职责无此操作权限');
  }
  const projectDto = (p: any) => ({
    id: p.id,
    workspaceId: p.workspace_id,
    name: p.name,
    description: p.description,
    restrictedAccess: !!p.restricted,
    members: J(p.members, []),
    rowVersion: p.version,
    sourceConnected: !!p.source,
  });
  route('get', '/workspaces/:workspaceId/projects', (r) => {
    member(r, r.params.workspaceId);
    return (db.prepare('SELECT * FROM projects WHERE workspace_id=?').all(r.params.workspaceId) as any[])
      .filter((p) => allowedMember(db, p.id, r.user.id))
      .map(projectDto);
  });
  const projectInput = z.object({
    name: titleSchema,
    description: text(0, 20000).default(''),
    restrictedAccess: z.boolean().default(false),
    members: z.array(z.string()).max(500).default([]),
  });
  const projectCreateInput = projectInput.extend({
    sourcePath: z.string().trim().max(1000).optional(),
    createSource: z.boolean().default(false),
  });
  route(
    'post',
    '/workspaces/:workspaceId/projects',
    (r) => {
      role(r, 'product_owner');
      const b = projectCreateInput.parse(r.body);
      const id = uid('prj');
      const ids = [...new Set([...b.members, r.user.id])];
      ids.forEach((id) => {
        if (
          !db
            .prepare('SELECT 1 FROM memberships WHERE workspace_id=? AND user_id=? AND enabled=1')
            .get(r.params.workspaceId, id)
        )
          bad(422, 'VALIDATION_FAILED', '名单存在非工作区成员');
      });
      let source: string | null = null;
      if (b.createSource || b.sourcePath) {
        const sourcePath = b.sourcePath;
        if (!sourcePath) bad(422, 'VALIDATION_FAILED', '请输入本地源码目录');
        const requested = path.resolve(sourcePath as string);
        let parent = requested;
        while (!existsSync(parent) && path.dirname(parent) !== parent) parent = path.dirname(parent);
        const authorizedParent = authorizedRoot(parent, cfg.allowedRoots);
        if (path.relative(authorizedParent, requested).startsWith('..'))
          bad(403, 'PATH_OUTSIDE_ROOT', '本地源码目录不在管理员授权根范围');
        mkdirSync(requested, { recursive: true });
        source = authorizedRoot(requested, cfg.allowedRoots);
        const zy = path.join(source, '.zy');
        if (existsSync(zy) && lstatSync(zy).isSymbolicLink())
          bad(422, 'PATH_OUTSIDE_ROOT', '.zy不能是链接');
        mkdirSync(zy, { recursive: true });
        const configFile = path.join(zy, 'project.json');
        if (!existsSync(configFile))
          writeFileSync(
            configFile,
            JSON.stringify({ schemaVersion: 1, projectId: id, checks: {} }, null, 2) + '\n',
            { flag: 'wx' },
          );
      }
      db.prepare(
        'INSERT INTO projects(id,workspace_id,name,description,restricted,members,source) VALUES(?,?,?,?,?,?,?)',
      ).run(
        id,
        r.params.workspaceId,
        b.name,
        b.description,
        +b.restrictedAccess,
        JSON.stringify(ids),
        source,
      );
      audit(db, r.params.workspaceId, r.user.id, 'project.created', { id });
      return projectDto(db.prepare('SELECT * FROM projects WHERE id=?').get(id));
    },
    201,
  );
  route('get', P, (r) => {
    r.responseTag = projectTag(r.project);
    return projectDto(r.project);
  });
  route('patch', P, (r) => {
    role(r, 'product_owner');
    match(r, projectTag(r.project));
    const b = projectInput.parse(r.body);
    b.members.forEach((id) => {
      if (
        !db
          .prepare('SELECT 1 FROM memberships WHERE workspace_id=? AND user_id=? AND enabled=1')
          .get(r.params.workspaceId, id)
      )
        bad(422, 'VALIDATION_FAILED', '访问名单无效');
    });
    if (b.restrictedAccess && !b.members.includes(r.user.id))
      bad(422, 'VALIDATION_FAILED', '不能将自己移出项目管理范围');
    db.prepare(
      'UPDATE projects SET name=?,description=?,restricted=?,members=?,version=version+1 WHERE id=?',
    ).run(b.name, b.description, +b.restrictedAccess, JSON.stringify(b.members), r.project.id);
    audit(db, r.params.workspaceId, r.user.id, 'project.updated', { id: r.project.id }, r.project.id);
    r.responseTag = projectTag({ ...r.project, version: r.project.version + 1 });
    return { ...b, rowVersion: r.project.version + 1 };
  });
  route('get', P + '/health', (r) => {
    let sourceReady = false,
      configReady = false,
      sourceError = '';
    try {
      if (r.project.source) {
        authorizedRoot(r.project.source, cfg.allowedRoots);
        sourceReady = true;
        loadProject(r.project.source);
        configReady = true;
      }
    } catch {
      sourceError = '源码目录或 .zy/project.json 无效，请检查工程设置';
    }
    const checkNames = Object.keys(J(r.project.checks));
    const requirements = (
      db.prepare('SELECT count(*) AS n FROM changes WHERE project_id=?').get(r.project.id) as any
    ).n;
    return {
      database: 'connected',
      sourceReady,
      configReady,
      sourceError,
      checkNames,
      requirements,
      ready: sourceReady && configReady && checkNames.length > 0,
      ...(r.user.admin ? { rootPath: r.project.source, allowedRoots: cfg.allowedRoots } : {}),
    };
  });
  route('get', P + '/source-config', (r) => {
    r.responseTag = projectTag(r.project);
    return r.user.admin
      ? { rootPath: r.project.source, connected: !!r.project.source, rowVersion: r.project.version }
      : { connected: !!r.project.source };
  });
  route('patch', P + '/source-config', (r) => {
    admin(r);
    match(r, projectTag(r.project));
    const b = z.object({ rootPath: z.string().min(1) }).parse(r.body);
    const root = authorizedRoot(b.rootPath, cfg.allowedRoots);
    loadProject(root);
    db.prepare('UPDATE projects SET source=?,version=version+1 WHERE id=?').run(root, r.project.id);
    audit(db, r.params.workspaceId, r.user.id, 'source.configured', {}, r.project.id);
    r.responseTag = projectTag({ ...r.project, version: r.project.version + 1 });
    return { connected: true, rootPath: root, rowVersion: r.project.version + 1 };
  });
  route('get', P + '/check-definitions', (r) => {
    r.responseTag = projectTag(r.project);
    return r.user.admin
      ? { checks: J(r.project.checks), rowVersion: r.project.version }
      : { checkNames: Object.keys(J(r.project.checks)) };
  });
  route('patch', P + '/check-definitions', (r) => {
    admin(r);
    match(r, projectTag(r.project));
    const b = z
      .object({ checks: z.record(z.string().regex(/^[\w-]{1,80}$/), checkDefinitionSchema) })
      .parse(r.body);
    if (!Object.keys(b.checks).length) bad(422, 'VALIDATION_FAILED', '至少配置一个必需检查');
    db.prepare('UPDATE projects SET checks=?,version=version+1 WHERE id=?').run(
      JSON.stringify(b.checks),
      r.project.id,
    );
    audit(
      db,
      r.params.workspaceId,
      r.user.id,
      'checks.configured',
      { names: Object.keys(b.checks) },
      r.project.id,
    );
    r.responseTag = projectTag({ ...r.project, version: r.project.version + 1 });
    return { ...b, rowVersion: r.project.version + 1 };
  });
  function available() {
    return !!(cfg.model.apiKey && cfg.model.baseUrl && cfg.model.name);
  }
  route('get', P + '/proposal-capabilities', (r) => ({
    rule: { available: true },
    model: {
      available: !!sessionModel(r) || available(),
      reason: sessionModel(r) || available() ? null : '请先配置模型连接',
    },
    limits: { maxSuggestedTasks: 8, minRawTextCharacters: 10 },
  }));
  route(
    'post',
    P + '/proposals',
    (r) => {
      const b = z.object({ rawText: rawTextSchema, mode: z.enum(['rule', 'model']) }).parse(r.body);
      const model = sessionModel(r) || cfg.model;
      if (b.mode === 'model' && !(model.apiKey && model.baseUrl && model.name))
        bad(503, 'MODEL_UNAVAILABLE', '请先配置模型连接');
      const id = uid('prop'),
        inputHash = hash(b.rawText);
      db.prepare(
        'INSERT INTO proposals(id,project_id,user_id,mode,input_hash,raw_text,status,created_at) VALUES(?,?,?,?,?,?,?,?)',
      ).run(id, r.project.id, r.user.id, b.mode, inputHash, b.rawText, 'queued', now());
      setTimeout(() => {
        void runProposal(id, model);
      }, 0);
      return {
        id,
        status: 'queued',
        inputHash,
        pollUrl: `/api/v1${r.path.replace('/api/v1', '')}/${id}`,
      };
    },
    202,
  );
  async function runProposal(id: string, model = cfg.model) {
    const row = db.prepare("SELECT * FROM proposals WHERE id=? AND status='queued'").get(id) as any;
    if (!row) return;
    db.prepare("UPDATE proposals SET status='running' WHERE id=? AND status='queued'").run(id);
    const controller = new AbortController();
    controllers.set(id, controller);
    try {
      const result =
        row.mode === 'rule'
          ? {
              title: [...row.raw_text].slice(0, 40).join(''),
              description: row.raw_text,
              acceptanceCriteria: [
                { id: 'AC-1', text: `人工核对并验证：${[...row.raw_text].slice(0, 300).join('')}` },
              ],
              suggestedTasks: [
                {
                  id: 'ST-1',
                  title: '实现确认后的需求',
                  criterionIds: ['AC-1'],
                  verificationMethod: '结合项目检查与人工验收确认实际结果',
                },
              ],
              openQuestions: ['请确认输入输出、边界条件和可验证的通过标准。'],
            }
          : await modelJson(
              { ...model, timeoutMs: cfg.MODEL_TIMEOUT_MS },
              `将需求整理成JSON {title,description,acceptanceCriteria:[{id,text}],suggestedTasks:[{id,title,criterionIds,verificationMethod}],openQuestions:[]}，最多8项建议，标准ID引用有效。需求数据：${row.raw_text}`,
              controller.signal,
            );
      const parsed = proposalResultSchema.parse(result);
      db.prepare("UPDATE proposals SET status='succeeded',result=? WHERE id=? AND status='running'").run(
        JSON.stringify(parsed),
        id,
      );
    } catch (e: any) {
      const status = controller.signal.aborted
        ? 'cancelled'
        : e.name === 'TimeoutError'
          ? 'timed_out'
          : 'failed';
      db.prepare(
        "UPDATE proposals SET status=?,error=? WHERE id=? AND status IN ('running','cancelling')",
      ).run(status, e instanceof AppError ? e.message : '整理失败，请检查服务配置或输出格式', id);
    } finally {
      controllers.delete(id);
    }
  }
  const proposal = (r: any) => {
    const p = db
      .prepare('SELECT * FROM proposals WHERE id=? AND project_id=? AND user_id=?')
      .get(r.params.proposalId, r.project.id, r.user.id) as any;
    if (!p) bad(404, 'NOT_FOUND', '整理作业不存在');
    return p;
  };
  route('get', P + '/proposals/:proposalId', (r) => {
    const p = proposal(r);
    return {
      id: p.id,
      mode: p.mode,
      status: p.status,
      inputHash: p.input_hash,
      result: J(p.result, null),
      error: p.error,
      createdAt: p.created_at,
    };
  });
  route('post', P + '/proposals/:proposalId/cancel', (r) => {
    const p = proposal(r);
    if (['queued', 'running', 'cancelling'].includes(p.status)) {
      db.prepare("UPDATE proposals SET status='cancelled' WHERE id=?").run(p.id);
      controllers.get(p.id)?.abort();
      return { id: p.id, status: 'cancelled' };
    }
    return { id: p.id, status: p.status };
  });
  route('post', P + '/task-exports', (r) => {
    const task = taskSchema.parse(r.body);
    if (
      task.source &&
      (task.source.projectId !== r.project.id || task.source.workspaceId !== r.params.workspaceId)
    )
      bad(422, 'VALIDATION_FAILED', '任务来源与当前项目不符');
    r.download = {
      filename: 'task.json',
      type: 'application/json',
      body: JSON.stringify(task, null, 2),
    };
    return { exported: true };
  });
  // Change aggregate, versioned checks and release routes are registered below.
  registerChanges();
  function registerChanges() {
    const body = z.object({
      title: titleSchema,
      description: text(1, 20000),
      businessOwner: text(0, 200).default(''),
      ownerId: z.string(),
      risk: z.enum(['low', 'medium', 'high']),
      plannedDate: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .nullable()
        .default(null),
      acceptanceCriteria: z.array(criterionSchema).min(1).max(50),
    });
    const change = (r: any) => {
      const c = db
        .prepare('SELECT * FROM changes WHERE id=? AND project_id=?')
        .get(r.params.changeId, r.project.id) as any;
      if (!c) bad(404, 'NOT_FOUND', '变更不存在');
      return c;
    };
    const parsed = (c: any) => ({
      ...J(c.document),
      id: c.id,
      number: c.id,
      status: c.status,
      rowVersion: c.row_version,
      sourceVersion: c.source_version,
      createdAt: c.created_at,
    });
    const save = (r: any, c: any, d: any, status = c.status, source = true) => {
      match(r, changeTag(c));
      db.prepare(
        'UPDATE changes SET document=?,status=?,row_version=row_version+1,source_version=source_version+? WHERE id=? AND row_version=?',
      ).run(JSON.stringify(d), status, +source, c.id, c.row_version);
      audit(
        db,
        r.params.workspaceId,
        r.user.id,
        'change.updated',
        { status, sourceVersion: c.source_version + +source },
        r.project.id,
        c.id,
      );
      const updated = {
        ...c,
        status,
        row_version: c.row_version + 1,
        source_version: c.source_version + +source,
        document: JSON.stringify(d),
      };
      r.responseTag = changeTag(updated);
      return parsed(updated);
    };
    const editable = (r: any, c: any, kind: 'requirement' | 'implementation') => {
      if (c.status === 'released') bad(409, 'READ_ONLY', '已发布变更保持只读');
      if (kind === 'requirement') {
        role(r, 'product_owner');
        if (!['draft', 'implementing'].includes(c.status))
          bad(409, 'GATE_BLOCKED', '当前阶段资料已锁定');
      } else {
        role(r, 'developer');
        if (c.status !== 'implementing') bad(409, 'GATE_BLOCKED', '仅开发中可维护实现资料');
      }
    };
    const scopeMember = (r: any, id: string) => {
      if (!allowedMember(db, r.project.id, id)) bad(422, 'VALIDATION_FAILED', '负责人不是项目启用成员');
    };
    const validateRefs = (d: any) => {
      const ids = new Set(d.acceptanceCriteria.map((a: any) => a.id));
      if (ids.size !== d.acceptanceCriteria.length) bad(422, 'VALIDATION_FAILED', '标准ID重复');
      for (const t of d.tasks)
        if (t.criterionIds.some((id: string) => !ids.has(id)))
          bad(422, 'VALIDATION_FAILED', '任务标准引用失效');
      for (const e of d.evidence)
        if (!ids.has(e.criterionId)) bad(422, 'VALIDATION_FAILED', '验收依据标准引用失效');
    };
    function current(r: any) {
      if (!r.project.source) bad(409, 'GATE_BLOCKED', '项目尚未接入可信源码');
      authorizedRoot(r.project.source, cfg.allowedRoots);
      return { fingerprint: fingerprint(r.project.source), configHash: hash(J(r.project.checks)) };
    }
    function gates(r: any, c: any) {
      const d = J(c.document);
      const reasons: any[] = [];
      let fp: string | null = null,
        configHash: string | null = null;
      if (!d.tasks.length || d.tasks.some((t: any) => !t.completed || !t.implementationNotes.trim()))
        reasons.push({ code: 'TASKS_INCOMPLETE', message: '实现任务尚未完成或缺少验证说明' });
      if (d.acceptanceCriteria.some((a: any) => !d.evidence.some((e: any) => e.criterionId === a.id)))
        reasons.push({ code: 'EVIDENCE_MISSING', message: '尚有标准缺少验收依据' });
      if (!Object.keys(J(r.project.checks)).length)
        reasons.push({ code: 'CHECK_CONFIG_MISSING', message: '管理员尚未配置必需检查' });
      try {
        const value = current(r);
        fp = value.fingerprint;
        configHash = value.configHash;
      } catch {
        reasons.push({ code: 'SOURCE_UNAVAILABLE', message: '可信源码未接入、不可读取或超出授权范围' });
      }
      const validCheck = db
        .prepare(
          "SELECT * FROM checks WHERE change_id=? AND source_version=? AND fingerprint=? AND config_hash=? AND status='passed' AND stale=0 ORDER BY created_at DESC LIMIT 1",
        )
        .get(c.id, c.source_version, fp, configHash) as any;
      if (!validCheck) reasons.push({ code: 'CHECK_STALE', message: '缺少当前版本的真实通过检查' });
      if (
        db
          .prepare(
            "SELECT 1 FROM checks WHERE project_id=? AND status IN ('queued','running','cancelling')",
          )
          .get(r.project.id)
      )
        reasons.push({ code: 'CHECK_RUNNING', message: '项目检查仍在运行' });
      const approval = db
        .prepare(
          "SELECT * FROM reviews WHERE change_id=? AND decision='approve' AND revoked=0 AND source_version=? AND fingerprint=? AND config_hash=? ORDER BY created_at DESC LIMIT 1",
        )
        .get(c.id, c.source_version, fp, configHash) as any;
      const independent = !d.participants.includes(r.user.id);
      return {
        sourceVersion: c.source_version,
        sourceFingerprint: fp,
        checkConfigHash: configHash,
        gateReasons: reasons,
        validCheckIds: validCheck ? [validCheck.id] : [],
        approvalId: approval?.id || null,
        allowedActions: {
          confirm: c.status === 'draft' && r.role === 'product_owner',
          start: c.status === 'ready' && r.role === 'developer',
          editRequirement: ['draft', 'implementing'].includes(c.status) && r.role === 'product_owner',
          editImplementation: c.status === 'implementing' && r.role === 'developer',
          runCheck:
            ['implementing', 'reviewing'].includes(c.status) &&
            ['developer', 'reviewer'].includes(r.role),
          submitReview: c.status === 'implementing' && r.role === 'developer' && !reasons.length,
          approve: c.status === 'reviewing' && r.role === 'reviewer' && independent && !reasons.length,
          requestChanges: c.status === 'reviewing' && r.role === 'reviewer' && independent,
          reopen: c.status === 'ready_to_release' && r.role === 'product_owner',
          publish:
            c.status === 'ready_to_release' &&
            r.role === 'release_manager' &&
            !!approval &&
            !reasons.length,
        },
        independent,
      };
    }
    function needGates(r: any, c: any) {
      const g = gates(r, c);
      if (g.gateReasons.length)
        bad(409, 'GATE_BLOCKED', '当前版本未满足门禁', { reasons: g.gateReasons });
      return g;
    }
    const rows = (r: any) =>
      db
        .prepare('SELECT * FROM changes WHERE project_id=? ORDER BY created_at DESC')
        .all(r.project.id) as any[];
    route('get', P + '/overview', (r) => ({
      items: rows(r)
        .map(parsed)
        .filter((c) => c.status !== 'released'),
      total: rows(r).length,
    }));
    route('get', P + '/quality', (r) =>
      rows(r).map((c) => ({ id: c.id, title: J(c.document).title, status: c.status, ...gates(r, c) })),
    );
    route('get', P + '/changes', (r) => {
      const page = z.coerce.number().int().min(1).default(1).parse(r.query.page),
        pageSize = z.coerce.number().int().min(1).max(100).default(20).parse(r.query.pageSize);
      const predicates = ['project_id=?'];
      const values: any[] = [r.project.id];
      for (const [query, field] of [
        ['status', 'status'],
        ['risk', "json_extract(document,'$.risk')"],
        ['ownerId', "json_extract(document,'$.ownerId')"],
      ]) {
        if (r.query[query]) {
          predicates.push(`${field}=?`);
          values.push(z.string().max(200).parse(r.query[query]));
        }
      }
      if (r.query.search) {
        predicates.push("instr(json_extract(document,'$.title'),?)>0");
        values.push(z.string().max(200).parse(r.query.search));
      }
      const where = predicates.join(' AND ');
      const total = (
        db.prepare(`SELECT count(*) AS n FROM changes WHERE ${where}`).get(...values) as any
      ).n;
      const list = db
        .prepare(
          `SELECT * FROM changes WHERE ${where} ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?`,
        )
        .all(...values, pageSize, (page - 1) * pageSize);
      return { items: list.map(parsed), page, pageSize, total };
    });
    route(
      'post',
      P + '/changes',
      (r) => {
        role(r, 'product_owner');
        const b = body.parse(r.body);
        scopeMember(r, b.ownerId);
        const d = { ...b, tasks: [], evidence: [], participants: [], discussions: [] };
        validateRefs(d);
        const id = uid('chg');
        db.prepare('INSERT INTO changes(id,project_id,document,created_at) VALUES(?,?,?,?)').run(
          id,
          r.project.id,
          JSON.stringify(d),
          now(),
        );
        audit(
          db,
          r.params.workspaceId,
          r.user.id,
          'change.created',
          { id, title: b.title },
          r.project.id,
          id,
        );
        return parsed(db.prepare('SELECT * FROM changes WHERE id=?').get(id));
      },
      201,
    );
    route('get', C, (r) => {
      const c = change(r);
      r.responseTag = changeTag(c);
      return { ...parsed(c), ...gates(r, c) };
    });
    route('patch', C, (r) => {
      const c = change(r);
      editable(r, c, 'requirement');
      const b = body.parse(r.body);
      scopeMember(r, b.ownerId);
      const d = { ...J(c.document), ...b };
      validateRefs(d);
      return save(r, c, d);
    });
    route('post', C + '/actions/confirm', (r) => {
      role(r, 'product_owner');
      const c = change(r);
      if (c.status !== 'draft') bad(409, 'GATE_BLOCKED', '仅草稿可确认');
      return save(r, c, J(c.document), 'ready', false);
    });
    route('post', C + '/actions/start', (r) => {
      role(r, 'developer');
      const c = change(r);
      if (c.status !== 'ready') bad(409, 'GATE_BLOCKED', '仅待开发可开始');
      return save(r, c, J(c.document), 'implementing', false);
    });
    route('get', C + '/tasks', (r) => J(change(r).document).tasks);
    const taskInput = z.object({
      title: titleSchema,
      assigneeId: z.string(),
      plannedDate: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .nullable()
        .default(null),
      criterionIds: z.array(z.string()).min(1).max(50),
      implementationNotes: text(0, 10000).default(''),
      completed: z.boolean().default(false),
    });
    for (const method of ['post', 'patch', 'delete'])
      route(
        method,
        C + '/tasks' + (method === 'post' ? '' : '/:taskId'),
        (r) => {
          const c = change(r);
          editable(r, c, 'implementation');
          const d = J(c.document);
          const id = method === 'post' ? uid('task') : r.params.taskId;
          const idx = d.tasks.findIndex((t: any) => t.id === id);
          if (method !== 'post' && idx < 0) bad(404, 'NOT_FOUND', '任务不存在');
          if (method === 'delete') d.tasks.splice(idx, 1);
          else {
            const b = taskInput.parse(r.body);
            scopeMember(r, b.assigneeId);
            if (b.completed && !b.implementationNotes)
              bad(422, 'VALIDATION_FAILED', '完成任务前填写实际验证说明');
            d.participants = [...new Set([...d.participants, r.user.id, b.assigneeId])];
            if (method === 'post') d.tasks.push({ ...b, id });
            else d.tasks[idx] = { ...b, id };
          }
          validateRefs(d);
          return save(r, c, d);
        },
        method === 'post' ? 201 : 200,
      );
    const evidenceInput = z.object({
      criterionId: z.string(),
      name: titleSchema,
      url: z.url().refine((s) => ['http:', 'https:'].includes(new URL(s).protocol), '仅支持HTTP/HTTPS'),
      notes: text(0, 10000).default(''),
    });
    for (const method of ['post', 'patch', 'delete'])
      route(
        method,
        C + '/acceptance-evidence' + (method === 'post' ? '' : '/:evidenceId'),
        (r) => {
          const c = change(r);
          editable(r, c, 'implementation');
          const d = J(c.document),
            id = method === 'post' ? uid('evi') : r.params.evidenceId;
          const idx = d.evidence.findIndex((e: any) => e.id === id);
          if (method !== 'post' && idx < 0) bad(404, 'NOT_FOUND', '依据不存在');
          if (method === 'delete') d.evidence.splice(idx, 1);
          else {
            const b = evidenceInput.parse(r.body),
              entry = { ...b, id, createdBy: r.user.id };
            if (method === 'post') d.evidence.push(entry);
            else d.evidence[idx] = entry;
          }
          validateRefs(d);
          return save(r, c, d);
        },
        method === 'post' ? 201 : 200,
      );
    route('get', C + '/discussions', (r) => J(change(r).document).discussions);
    route(
      'post',
      C + '/discussions',
      (r) => {
        const c = change(r);
        if (c.status === 'released') bad(409, 'READ_ONLY', '已发布讨论只读');
        const b = z.object({ body: text(1, 10000) }).parse(r.body),
          d = J(c.document);
        d.discussions.push({ id: uid('msg'), authorId: r.user.id, body: b.body, createdAt: now() });
        return save(r, c, d, c.status, false);
      },
      201,
    );
    route('get', C + '/activities', (r) => {
      change(r);
      return db
        .prepare(
          'SELECT id,actor_id AS actorId,action,payload,created_at AS createdAt FROM audit WHERE change_id=? ORDER BY sequence',
        )
        .all(r.params.changeId);
    });
    route('get', C + '/gates', (r) => gates(r, change(r)));
    const checkDto = (v: any, r: any) => {
      let stale = !!v.stale;
      try {
        const cur = current(r),
          c = change(r);
        stale ||=
          cur.fingerprint !== v.fingerprint ||
          cur.configHash !== v.config_hash ||
          c.source_version !== v.source_version;
      } catch {
        stale = true;
      }
      return {
        id: v.id,
        status: v.status,
        sourceVersion: v.source_version,
        sourceFingerprint: v.fingerprint,
        checkConfigHash: v.config_hash,
        stale,
        validity: stale ? 'stale' : 'current',
        results: J(v.results, []),
        truncated: !!v.truncated,
        createdAt: v.created_at,
        startedAt: v.started_at,
        finishedAt: v.finished_at,
      };
    };
    const getCheck = (r: any) => {
      change(r);
      const v = db
        .prepare('SELECT * FROM checks WHERE id=? AND change_id=? AND project_id=?')
        .get(r.params.checkId, r.params.changeId, r.project.id) as any;
      if (!v) bad(404, 'NOT_FOUND', '检查不存在');
      return v;
    };
    route('get', C + '/checks', (r) => {
      change(r);
      return (
        db
          .prepare('SELECT * FROM checks WHERE change_id=? ORDER BY created_at DESC')
          .all(r.params.changeId) as any[]
      ).map((v) => checkDto(v, r));
    });
    route(
      'post',
      C + '/checks',
      (r) => {
        role(r, 'developer', 'reviewer');
        const c = change(r);
        match(r, changeTag(c));
        if (!['implementing', 'reviewing'].includes(c.status))
          bad(409, 'GATE_BLOCKED', '此阶段不可执行检查');
        const b = z.object({ checkNames: z.array(z.string()).min(1) }).parse(r.body);
        const defs = J(r.project.checks),
          required = Object.keys(defs);
        if (
          !required.length ||
          required.some((k) => !b.checkNames.includes(k)) ||
          b.checkNames.some((k) => !defs[k])
        )
          bad(422, 'VALIDATION_FAILED', '必须完整执行管理员配置的检查');
        if (
          db
            .prepare(
              "SELECT 1 FROM checks WHERE project_id=? AND status IN ('queued','running','cancelling')",
            )
            .get(r.project.id)
        )
          bad(409, 'CHECK_ALREADY_RUNNING', '项目已有活动检查');
        const cur = current(r),
          id = uid('check');
        db.prepare(
          'INSERT INTO checks(id,change_id,project_id,source_version,fingerprint,config_hash,definitions,status,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
        ).run(
          id,
          c.id,
          r.project.id,
          c.source_version,
          cur.fingerprint,
          cur.configHash,
          JSON.stringify(defs),
          'queued',
          now(),
        );
        audit(db, r.params.workspaceId, r.user.id, 'check.queued', { id }, r.project.id, c.id);
        return {
          id,
          status: 'queued',
          sourceVersion: c.source_version,
          sourceFingerprint: cur.fingerprint,
          checkConfigHash: cur.configHash,
          pollUrl: r.path + '/' + id,
        };
      },
      202,
    );
    route('get', C + '/checks/:checkId', (r) => checkDto(getCheck(r), r));
    route('get', C + '/checks/:checkId/logs', (r) => {
      const v = getCheck(r);
      const logs = J(v.logs, []),
        cursor =
          r.query.cursor === undefined
            ? 0
            : (() => {
                try {
                  const value = JSON.parse(
                    Buffer.from(z.string().parse(r.query.cursor), 'base64url').toString(),
                  );
                  if (value.check !== v.id || !Number.isSafeInteger(value.offset) || value.offset < 0)
                    throw new Error();
                  return value.offset;
                } catch {
                  return bad(422, 'VALIDATION_FAILED', 'Invalid log cursor');
                }
              })();
      const items = logs.slice(cursor, cursor + 200);
      return {
        items,
        nextCursor: Buffer.from(JSON.stringify({ check: v.id, offset: cursor + items.length })).toString(
          'base64url',
        ),
        hasMore: cursor + items.length < logs.length,
        finished: !['queued', 'running', 'cancelling'].includes(v.status),
        truncated: !!v.truncated,
      };
    });
    route(
      'post',
      C + '/checks/:checkId/cancel',
      (r) => {
        role(r, 'developer', 'reviewer');
        const v = getCheck(r);
        if (v.status === 'queued')
          db.prepare(
            "UPDATE checks SET status='cancelled',finished_at=? WHERE id=? AND status='queued'",
          ).run(now(), v.id);
        else if (v.status === 'running')
          db.prepare("UPDATE checks SET status='cancelling' WHERE id=? AND status='running'").run(v.id);
        return checkDto(db.prepare('SELECT * FROM checks WHERE id=?').get(v.id), r);
      },
      202,
    );
    route('post', C + '/actions/submit-review', (r) => {
      role(r, 'developer');
      const c = change(r);
      if (c.status !== 'implementing') bad(409, 'GATE_BLOCKED', '仅开发中可提交');
      needGates(r, c);
      return save(r, c, J(c.document), 'reviewing', false);
    });
    route(
      'post',
      C + '/reviews',
      (r) => {
        role(r, 'reviewer');
        const c = change(r);
        match(r, changeTag(c));
        if (c.status !== 'reviewing') bad(409, 'GATE_BLOCKED', '不在待审查阶段');
        const d = J(c.document);
        if (d.participants.includes(r.user.id))
          bad(403, 'INDEPENDENCE_REQUIRED', '你参与了实现，不能独立审查');
        const b = z
          .object({ decision: z.enum(['approve', 'request_changes']), opinion: text(1, 10000) })
          .parse(r.body);
        const g = b.decision === 'approve' ? needGates(r, c) : gates(r, c);
        const id = uid('rev');
        db.prepare(
          'INSERT INTO reviews(id,change_id,reviewer_id,decision,opinion,source_version,fingerprint,config_hash,check_ids,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
        ).run(
          id,
          c.id,
          r.user.id,
          b.decision,
          b.opinion,
          c.source_version,
          g.sourceFingerprint || '',
          g.checkConfigHash || '',
          JSON.stringify(g.validCheckIds),
          now(),
        );
        return {
          ...save(r, c, d, b.decision === 'approve' ? 'ready_to_release' : 'implementing', false),
          reviewId: id,
        };
      },
      201,
    );
    route('post', C + '/actions/reopen', (r) => {
      role(r, 'product_owner');
      const c = change(r);
      if (c.status !== 'ready_to_release') bad(409, 'GATE_BLOCKED', '仅待发布可重新打开');
      const b = z.object({ reason: text(1, 2000) }).parse(r.body);
      db.prepare('UPDATE reviews SET revoked=1 WHERE change_id=?').run(c.id);
      audit(db, r.params.workspaceId, r.user.id, 'change.reopened', b, r.project.id, c.id);
      return save(r, c, J(c.document), 'implementing', false);
    });
    route(
      'post',
      C + '/releases',
      (r) => {
        role(r, 'release_manager');
        const c = change(r);
        match(r, changeTag(c));
        if (c.status !== 'ready_to_release') bad(409, 'GATE_BLOCKED', '仅待发布可发布');
        const unlock = lockProject(authorizedRoot(r.project.source, cfg.allowedRoots));
        try {
          const g = needGates(r, c);
          if (!g.approvalId) bad(409, 'GATE_BLOCKED', '当前版本无有效独立批准');
          const review = db.prepare('SELECT * FROM reviews WHERE id=?').get(g.approvalId) as any;
          const id = uid('rel');
          const snapshot = {
            id,
            changeId: c.id,
            ...parsed(c),
            status: 'released',
            sourceFingerprint: g.sourceFingerprint,
            checkConfigHash: g.checkConfigHash,
            checkIds: g.validCheckIds,
            checks: g.validCheckIds.map((id: string) =>
              checkDto(db.prepare('SELECT * FROM checks WHERE id=?').get(id), r),
            ),
            review,
            reviewId: g.approvalId,
            releasedBy: r.user.id,
            releasedAt: now(),
          };
          snapshot.id = id;
          db.prepare('INSERT INTO releases VALUES(?,?,?,?)').run(
            id,
            c.id,
            JSON.stringify(snapshot),
            now(),
          );
          save(r, c, J(c.document), 'released', false);
          audit(db, r.params.workspaceId, r.user.id, 'release.created', { id }, r.project.id, c.id);
          return snapshot;
        } finally {
          unlock();
        }
      },
      201,
    );
    route('get', C + '/releases', (r) => {
      change(r);
      return (
        db.prepare('SELECT snapshot FROM releases WHERE change_id=?').all(r.params.changeId) as any[]
      ).map((v) => J(v.snapshot));
    });
    const release = (r: any) => {
      change(r);
      const rel = db
        .prepare('SELECT snapshot FROM releases WHERE id=? AND change_id=?')
        .get(r.params.releaseId, r.params.changeId) as any;
      if (!rel) bad(404, 'NOT_FOUND', '发布单不存在');
      return J(rel.snapshot);
    };
    route('get', C + '/releases/:releaseId', release);
    route('get', C + '/releases/:releaseId/export', (r) => {
      const rel = release(r);
      r.download = {
        filename: 'release.md',
        type: 'text/markdown; charset=utf-8',
        body: `# 发布交接单\n\n需求：${rel.title}\n\n材料版本：${rel.sourceVersion}\n\n源码指纹：${rel.sourceFingerprint}\n\n发布时间：${rel.releasedAt}\n\n## 完整发布快照\n\n\`\`\`json\n${JSON.stringify(rel, null, 2).replace(/`/g, '\\u0060')}\n\`\`\`\n`,
      };
      return rel;
    });
  }
  route('get', P + '/runs', (r) => {
    if (!r.project.source) return [];
    authorizedRoot(r.project.source, cfg.allowedRoots);
    const dir = path.join(r.project.source, '.zy/runs');
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((id) => /^run_[\w-]+$/.test(id))
      .flatMap((id) => {
        try {
          const m = JSON.parse(
            readFileSync(safeFile(r.project.source, `.zy/runs/${id}/manifest.json`), 'utf8'),
          );
          return !r.query.query || JSON.stringify([m.runId, m.taskId]).includes(r.query.query)
            ? [m]
            : [];
        } catch {
          return [];
        }
      });
  });
  const getRun = (r: any) => {
    if (!r.project.source || !/^run_[\w-]+$/.test(r.params.runId)) bad(404, 'NOT_FOUND', '运行不存在');
    authorizedRoot(r.project.source, cfg.allowedRoots);
    const manifest = J(
      readFileSync(safeFile(r.project.source, `.zy/runs/${r.params.runId}/manifest.json`), 'utf8'),
    );
    if (manifest.schemaVersion !== 1 || manifest.runId !== r.params.runId)
      bad(422, 'VALIDATION_FAILED', '运行格式不支持');
    const allowedArtifacts = new Set([
      'task.json',
      'candidate.json',
      'review.json',
      'model-review.json',
      'apply.json',
      'verification.json',
      'rollback.json',
      'handoff.json',
    ]);
    if (
      !manifest.artifacts ||
      typeof manifest.artifacts !== 'object' ||
      Array.isArray(manifest.artifacts)
    )
      bad(422, 'VALIDATION_FAILED', 'Missing artifact digests');
    for (const [name, digest] of Object.entries(manifest.artifacts)) {
      if (!allowedArtifacts.has(name) || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest))
        bad(422, 'VALIDATION_FAILED', 'Invalid artifact digest');
      if (
        hash(readFileSync(safeFile(r.project.source, `.zy/runs/${r.params.runId}/${name}`))) !== digest
      )
        bad(409, 'EVIDENCE_CHANGED', '运行证据摘要不匹配');
    }
    return manifest;
  };
  route('get', P + '/runs/:runId', getRun);
  route('get', P + '/runs/:runId/artifacts/:artifactKey', (r) => {
    getRun(r);
    const files: Record<string, string> = {
      manifest: 'manifest.json',
      task: 'task.json',
      candidate: 'candidate.json',
      review: 'review.json',
      verification: 'verification.json',
      apply: 'apply.json',
      rollback: 'rollback.json',
    };
    const name = files[r.params.artifactKey];
    if (!name) bad(404, 'NOT_FOUND', '证据类型不在白名单');
    return J(readFileSync(safeFile(r.project.source, `.zy/runs/${r.params.runId}/${name}`), 'utf8'));
  });
  function auditRows(r: any, full = false) {
    member(r, r.params.workspaceId);
    return (
      db
        .prepare('SELECT * FROM audit WHERE workspace_id=? ORDER BY sequence')
        .all(r.params.workspaceId) as any[]
    ).filter(
      (v) =>
        (full || !v.project_id || allowedMember(db, v.project_id, r.user.id)) &&
        (!r.query.actorId || v.actor_id === r.query.actorId) &&
        (!r.query.from || v.created_at >= r.query.from) &&
        (!r.query.to || v.created_at <= r.query.to) &&
        (!r.query.action || v.action === r.query.action) &&
        (!r.query.changeId || v.change_id === r.query.changeId),
    );
  }
  route('get', '/workspaces/:workspaceId/audit', (r) => {
    const values = auditRows(r),
      page = z.coerce.number().int().min(1).default(1).parse(r.query.page),
      pageSize = z.coerce.number().int().min(1).max(100).default(20).parse(r.query.pageSize);
    return {
      items: values.slice((page - 1) * pageSize, page * pageSize),
      page,
      pageSize,
      total: values.length,
    };
  });
  route('post', '/workspaces/:workspaceId/audit/verify', (r) => {
    member(r, r.params.workspaceId);
    const rows = db
      .prepare('SELECT * FROM audit WHERE workspace_id=? ORDER BY sequence')
      .all(r.params.workspaceId) as any[];
    let previous = '0'.repeat(64),
      sequence = 0,
      valid = true;
    for (const v of rows) {
      const event = {
        id: v.id,
        workspaceId: v.workspace_id,
        sequence: v.sequence,
        actorId: v.actor_id,
        projectId: v.project_id,
        changeId: v.change_id,
        action: v.action,
        payload: J(v.payload),
        createdAt: v.created_at,
        previousHash: v.previous_hash,
      };
      if (v.previous_hash !== previous || v.sequence !== ++sequence || hash(event) !== v.event_hash)
        valid = false;
      previous = v.event_hash;
    }
    return {
      valid,
      count: rows.length,
      scope: '完整工作区链（仅返回汇总）',
      lastHash: previous,
      limitation: '内部一致性校验不能证明事件真实性或抵御整库重写',
    };
  });
  route('get', '/workspaces/:workspaceId/audit/export', (r) => {
    const rows = auditRows(r);
    const esc = (v: any) => {
      let s = String(v ?? '');
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
      return '"' + s.replace(/"/g, '""') + '"';
    };
    r.download = {
      filename: 'audit.csv',
      type: 'text/csv; charset=utf-8',
      body:
        '\ufeff' +
        [
          'id,actorId,action,createdAt,payload',
          ...rows.map((v) => [v.id, v.actor_id, v.action, v.created_at, v.payload].map(esc).join(',')),
        ].join('\r\n'),
    };
    return { exported: true };
  });
  route('get', '/runtime/status', (r) => ({
    database: db.prepare('SELECT 1 AS ok').get() ? 'connected' : 'unavailable',
    storage: 'SQLite / WAL',
    projects: (
      db
        .prepare(
          'SELECT count(*) AS n FROM projects p JOIN memberships m ON p.workspace_id=m.workspace_id WHERE m.user_id=? AND m.enabled=1 AND (p.restricted=0 OR EXISTS (SELECT 1 FROM json_each(p.members) WHERE value=?))',
        )
        .get(r.user.id, r.user.id) as any
    ).n,
    modelConfigured: available(),
    node: process.versions.node,
    ...(r.user.admin ? { dbPath: cfg.DB_PATH, allowedRoots: cfg.allowedRoots } : {}),
    notes: ['CLI本地模型配置独立维护', '运行证据必须位于服务器可访问的同一工程'],
  }));
  app.use((req: any, _res, next) => next(new AppError(404, 'NOT_FOUND', '接口不存在')));
  app.use((err: any, req: any, res: any, _next: any) => {
    const status =
      err instanceof AppError
        ? err.status
        : err instanceof ZodError
          ? 422
          : err.type === 'entity.too.large'
            ? 413
            : err.type === 'entity.parse.failed'
              ? 400
              : err.code?.startsWith('SQLITE_CONSTRAINT')
                ? 409
                : 500;
    if (res.headersSent) return;
    if (status >= 500 && !(err instanceof AppError))
      req.log?.error({ requestId: req.requestId, errorType: err.name }, '内部错误');
    const code =
      err instanceof AppError
        ? err.code
        : err instanceof ZodError
          ? 'VALIDATION_FAILED'
          : status === 409
            ? 'CONFLICT'
            : status === 413
              ? 'PAYLOAD_TOO_LARGE'
              : status === 400
                ? 'INVALID_JSON'
                : 'INTERNAL_ERROR';
    res.status(status).json({
      error: {
        code,
        message:
          err instanceof AppError
            ? err.message
            : err instanceof ZodError
              ? err.issues
                  .map((issue: any) => {
                    const labels: Record<string, string> = {
                      title: '需求标题',
                      description: '需求说明',
                      ownerId: '负责人',
                      acceptanceCriteria: '验收标准',
                      plannedDate: '计划日期',
                      name: '名称',
                    };
                    return `${labels[String(issue.path[0])] || String(issue.path[0] || '输入')}: ${issue.message}`;
                  })
                  .join('；')
              : status === 409
                ? '数据冲突或重复'
                : status === 413
                  ? '请求体过大'
                  : '请求未完成',
        details: err instanceof ZodError ? err.issues : err.details,
      },
      requestId: req.requestId,
    });
  });
  app.locals.dispose = () => {
    modelConnections.clear();
    controllers.forEach((c) => c.abort());
  };
  return app;
}
