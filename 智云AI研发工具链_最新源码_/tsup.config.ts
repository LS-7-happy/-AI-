import { defineConfig } from 'tsup';
export default defineConfig({
  entry: {
    api: 'apps/api/src/index.ts',
    worker: 'apps/worker/src/index.ts',
    cli: 'packages/core/src/cli.ts',
    migrate: 'scripts/migrate.ts',
    admin: 'scripts/admin.ts',
    backup: 'scripts/backup.ts',
    restore: 'scripts/restore.ts',
    'seed-demo': 'scripts/seed-demo.ts',
  },
  format: ['esm'],
  target: 'node24',
  outDir: 'dist',
  clean: true,
  splitting: true,
  noExternal: ['@zy/contracts', '@zy/core'],
  sourcemap: true,
});
