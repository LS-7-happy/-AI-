# S00 实施计划

仓库初始只有需求 Markdown 和交付 ZIP，没有应用、数据库或依赖锁。保留全部需求文件与原监控记录。

实际环境 Windows，Node.js 24.15.0，npm 11.12.1，npm 注册表可访问。采用 Vue3/TS/Vite、Express5、SQLite 和独立 worker；首次安装后记录精确包版本。

先建立共享契约和运行骨架，再顺序完成后续阶段。应用实现保存在 apps、packages、scripts、migrations、tests，现有设计作为实施依据。

外部条件：尚无实际模型端点和密钥；Linux 环境尚未验证。不得将模型适配器测试当成真实模型验收。当前阶段不部署生产环境。
