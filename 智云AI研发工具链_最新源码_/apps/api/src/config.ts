import 'dotenv/config';
import path from 'node:path';
import { z } from 'zod';
export function config(env = process.env) {
  const parsed = z
    .object({
      NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
      PORT: z.coerce.number().int().min(0).max(65535).default(3000),
      PUBLIC_ORIGIN: z.url().default('http://localhost:5173'),
      DB_PATH: z.string().min(1).default('./data/zy.sqlite'),
      SESSION_TTL_SECONDS: z.coerce.number().int().min(60).default(28800),
      CHECK_TIMEOUT_MS: z.coerce.number().int().min(100).default(120000),
      CHECK_MAX_LOG_BYTES: z.coerce.number().int().min(1024).default(10485760),
      MODEL_TIMEOUT_MS: z.coerce.number().int().min(100).default(60000),
    })
    .parse(env);
  if (
    parsed.NODE_ENV === 'production' &&
    (!env.DB_PATH || !env.PUBLIC_ORIGIN || !parsed.PUBLIC_ORIGIN.startsWith('https://'))
  )
    throw new Error('生产必须显式配置DB_PATH与HTTPS PUBLIC_ORIGIN');
  return {
    ...parsed,
    DB_PATH: path.resolve(parsed.DB_PATH),
    allowedRoots: (env.ALLOWED_PROJECT_ROOTS || './data/projects')
      .split(path.delimiter)
      .map((p) => path.resolve(p)),
    model: {
      baseUrl: env.MODEL_BASE_URL || '',
      name: env.MODEL_NAME || '',
      apiKey: env.MODEL_API_KEY || '',
    },
  };
}
export type Config = ReturnType<typeof config>;
