# S04 阶段报告：模型与本地候选

日期：2026-10-28。状态：**待外部条件**（源码已交付，不能据此认定所有 AC 已验收）。当前源码版本由 `source-manifest.json` 的文件 SHA-256 和总摘要定位；工作区初始没有应用代码，本轮未创建提交或推送。

## 目标与实际范围

OpenAI兼容模型协议、异步整理、候选/差异/人工复核、明确采用、dry-run、快照真实验证、handoff和摘要绑定。

前端交付：`apps/web/src/pages/Workbench.vue、pages/Management.vue`。

后端/CLI交付：`packages/core/src/model.ts、cli.ts、execution.ts`。

接口：`../openapi.yaml`，当前共 64 个 operation；共同字段以 `../../packages/contracts/src/index.ts` 为执行校验。接口变化与设计说明以实际 OpenAPI、共享 schema 和测试三者核对。

## 数据、配置和依赖

统一新增 `../../migrations/001_initial.sql`；迁移只在显式维护命令运行，API/worker 启动验证版本与摘要。任务、标准、依据和讨论存储在版本化 changes.document 聚合内；其余关键身份、权限、检查、审批、发布、幂等、审计独立建表。详细实体拆表为后续迁移优化，不改写现有迁移文件。

依赖精确版本锁在 `../../package-lock.json`；环境字段见 `../../.env.example`。前端不读取模型秘密，服务器授权根由环境配置。既有设计文档与监控问题记录保留。

## 验收结果与证据

AC-04-01 未执行：无实际模型凭证；其余仅以协议夹具与真实子进程证明实现，不能算实际模型验收。

统一可复现命令：`npm run typecheck`、`npm run lint`、`npm test`、`npm run test:e2e`、`npm run build`、`npm run docs:api`。环境、逐条结果及限制见 [验收矩阵](./acceptance.md)。测试源代码为 `../../tests`；截图与分页性能证据在 `./evidence`。

真实 API：已验证。真实检查：已运行 Node 子进程并核对退出码/超时/取消。真实模型：**未验证**，受控协议夹具不等同于实际模型服务。

## 运行、回退与后续输入

按 [运行部署手册](../本地运行与部署.md) 执行配置、迁移、独立管理员初始化和三进程启动。数据库恢复只写新路径，源码回退需摘要一致与明确 approve；当前不部署生产。

下一阶段或后续验收可直接使用当前源码、共享契约、临时测试工程和运行手册。Linux及实际模型待目标条件；其余未覆盖组合见验收矩阵，不能将未执行标记为通过。
