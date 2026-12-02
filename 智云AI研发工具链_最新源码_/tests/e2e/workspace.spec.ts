import { test, expect, type Page } from '@playwright/test';
import { readFileSync, mkdirSync } from 'node:fs';
const info = () => JSON.parse(readFileSync('.tmp/e2e-info.json', 'utf8'));
async function verifyReadinessAndPersistence(page: Page) {
  await page.goto('/overview');
  await expect(page.getByRole('heading', { name: '项目就绪检查' })).toBeVisible();
  await expect(page.getByText('可执行检查', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '新建需求 / 使用示例' }).click();
  await page.getByRole('button', { name: '创建需求', exact: true }).click();
  await expect(page.locator('.el-form-item__error').filter({ hasText: '请填写需求说明' })).toBeVisible();
  await page.getByRole('button', { name: '填入任务清单示例', exact: false }).click();
  await page.getByRole('button', { name: '创建需求', exact: true }).click();
  await expect(page.getByRole('button', { name: '需求确认', exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByLabel('需求标题', { exact: true })).toHaveValue(
    '创星杯任务清单：新增、搜索与完成状态管理',
  );
  await page.screenshot({ path: 'test-results/screenshots/optimized-requirement.png', fullPage: true });
  await page.goto('/runtime');
  await expect(page.getByText('SQLite / WAL', { exact: true })).toBeVisible();
}
async function login(page: Page, account: string) {
  await page.goto('/');
  await page.getByLabel('账号', { exact: true }).fill(account);
  await page.getByLabel('密码', { exact: true }).fill(info().password);
  await page.getByRole('button', { name: '登录 →' }).click();
  await expect(page.getByRole('heading', { name: '项目概览', exact: true })).toBeVisible();
}
for (const width of [1280, 390])
  test('real browser four-role review and publication ' + width, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await login(page, 'product');
    await page.goto('/changes?new=1');
    await page.getByLabel('需求标题', { exact: true }).fill('浏览器实际研发验收');
    await page.getByLabel('需求说明', { exact: true }).fill('验证四类成员协作与当前版本检查发布。');
    await page.getByLabel('负责人', { exact: true }).press('Enter');
    await page.getByRole('option', { name: 'dev', exact: true }).click();
    await page.getByLabel('验收标准 每行一项').fill('临时工程检查真实通过');
    await page.getByRole('button', { name: '创建需求', exact: true }).click();
    await expect(page.getByRole('button', { name: '需求确认', exact: true })).toBeVisible();
    const url = page.url();
    await page.getByRole('button', { name: '需求确认', exact: true }).click();
    await page.getByRole('button', { name: '退出', exact: true }).click();
    await login(page, 'dev');
    await page.goto(url);
    await page.getByRole('button', { name: '开始实现', exact: true }).click();
    await page.getByRole('tab', { name: '实现任务', exact: true }).click();
    await page.getByRole('button', { name: '＋ 添加任务' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('任务标题', { exact: true }).fill('完成真实检查');
    await dialog.getByLabel('执行成员', { exact: true }).press('Enter');
    await page.getByRole('option', { name: 'dev', exact: true }).click();
    await dialog.getByLabel('关联标准', { exact: true }).press('Enter');
    await page.getByRole('option', { name: '临时工程检查真实通过', exact: true }).click();
    await dialog.getByLabel('任务标题', { exact: true }).click();
    await dialog
      .getByLabel('实现与验证说明', { exact: true })
      .fill('检查value.txt与实际Node脚本退出码。');
    await dialog.getByText('经核对已完成', { exact: true }).click();
    await dialog.getByRole('button', { name: '保存任务', exact: true }).click();
    await expect(dialog).not.toBeVisible();
    await page.getByRole('tab', { name: '需求与验收', exact: true }).click();
    await page.getByLabel('对应标准', { exact: true }).press('Enter');
    await page.getByRole('option', { name: '临时工程检查真实通过', exact: true }).click();
    await page.getByPlaceholder('依据名称', { exact: true }).fill('真实检查记录');
    await page
      .getByPlaceholder('HTTP / HTTPS 文档或测试记录链接')
      .fill('https://example.test/actual-result');
    await page.getByRole('button', { name: '关联依据', exact: true }).click();
    await page.getByRole('tab', { name: '检查与审查', exact: true }).click();
    await page.getByRole('button', { name: '执行检查', exact: true }).click();
    await expect(page.getByText('passed', { exact: true }).first()).toBeVisible({ timeout: 20000 });
    await page.getByRole('button', { name: '刷新依据', exact: true }).click();
    await expect(page.getByRole('button', { name: '提交审查', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: '提交审查', exact: true }).click();
    await page.getByRole('button', { name: '退出', exact: true }).click();
    await login(page, 'reviewer');
    await page.goto(url);
    await page.getByRole('tab', { name: '检查与审查', exact: true }).click();
    await page.getByPlaceholder('填写核对依据与审查结论').fill('独立核对真实检查与当前验收依据，批准。');
    await page.getByRole('button', { name: '批准当前版本', exact: true }).click();
    await page.getByRole('button', { name: '退出', exact: true }).click();
    await login(page, 'release');
    await page.goto(url);
    await page.getByRole('button', { name: '发布当前版本', exact: true }).click();
    await expect(
      page.getByText('已发布内容与讨论只读。客户环境实际部署按项目部署流程执行。'),
    ).toBeVisible();
    await page.getByRole('tab', { name: '检查与审查', exact: true }).click();
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: '导出发布单 Markdown' }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('release.md');
    mkdirSync('test-results/screenshots', { recursive: true });
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({
      path: `test-results/screenshots/publication-${width}.png`,
      fullPage: true,
      animations: 'disabled',
    });
  });
test('rule draft survives reload and narrow navigation works', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, 'product');
  await verifyReadinessAndPersistence(page);
  await page.goto('/ai-workbench');
  const key = 'ephemeral-ui-fixture-' + Date.now();
  await page.getByLabel('API Key', { exact: true }).fill(key);
  await page.getByRole('button', { name: '保存临时连接', exact: true }).click();
  await expect(page.getByText('当前会话已配置', { exact: true })).toBeVisible();
  await expect(page.getByLabel('API Key', { exact: true })).toHaveValue('');
  expect(
    await page.evaluate(() =>
      JSON.stringify([Object.entries(sessionStorage), Object.entries(localStorage)]),
    ),
  ).not.toContain(key);
  await page.reload();
  await expect(page.getByText('当前会话已配置', { exact: true })).toBeVisible();
  await expect(page.getByLabel('API Key', { exact: true })).toHaveValue('');
  await page.getByRole('button', { name: '清除连接', exact: true }).click();
  await expect(page.getByText('未配置', { exact: true })).toBeVisible();
  const input = page.getByPlaceholder(/描述问题、期望行为/);
  await input.fill('为工单增加标题搜索，刷新后保留条件并支持清除筛选。');
  await page.getByRole('button', { name: '整理需求初稿 ↗' }).click();
  await expect(page.getByText('核对与编辑', { exact: false })).toBeVisible();
  await page.reload();
  await expect(input).toHaveValue('为工单增加标题搜索，刷新后保留条件并支持清除筛选。');
  await expect(page.getByText('核对与编辑', { exact: false })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.getByRole('button', { name: '打开导航', exact: true }).click();
  await page.getByRole('link', { name: '团队成员', exact: false }).click();
  await expect(page.getByRole('heading', { name: '团队成员', exact: true })).toBeVisible();
  await page.screenshot({
    path: 'test-results/screenshots/members-mobile.png',
    animations: 'disabled',
    fullPage: true,
  });
});
