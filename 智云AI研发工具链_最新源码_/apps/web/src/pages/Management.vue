<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import { useSession } from '../store';
import { api } from '../api';
const s = useSession(),
  route = useRoute(),
  router = useRouter(),
  page = computed(() => route.path.slice(1));
const titles: Record<string, string> = {
  overview: '项目概览',
  quality: '质量门禁',
  projects: '项目管理',
  members: '团队成员',
  runs: '运行证据',
  audit: '审计记录',
  runtime: '运行状态',
  guide: '上手指南',
};
const captions: Record<string, string> = {
  overview: '聚焦下一步工作，掌握当前项目的研发状态。',
  quality: '以当前版本的真实检查与独立审批作为发布依据。',
  projects: '维护项目范围、访问成员和可信工程接入。',
  members: '为每位成员建立独立账号与清晰职责。',
  runs: '阅读本地工具链留下的候选、验证与交接记录。',
  audit: '追溯操作事件，检查记录链条的一致性。',
  runtime: '确认实例与外部服务的运行条件。',
  guide: '复制命令到授权工程的本地终端执行。',
};
const data = ref<any>(null),
  error = ref(''),
  busy = ref(false),
  selected = ref<any>(null),
  artifact = ref<any>(null),
  query = ref(''),
  tag = ref(''),
  dialog = ref(false),
  editing = ref(''),
  projectForm = ref<any>({
    name: '',
    description: '',
    restrictedAccess: false,
    members: [],
    sourcePath: '',
    createSource: true,
  }),
  memberForm = ref<any>({
    account: '',
    name: '',
    initialPassword: '',
    role: 'developer',
    membershipEnabled: true,
  }),
  members = ref<any[]>([]),
  source = ref(''),
  definitions = ref('{}'),
  verification = ref<any>(null),
  existingUsers = ref<any[]>([]),
  attachId = ref('');
const projectSearch = ref(''),
  publishedMessages = ref<any[]>([]),
  notificationFilter = ref<'all' | 'published'>('published');
const visibleProjects = computed(() => {
  const keyword = projectSearch.value.trim().toLowerCase();
  if (!keyword) return s.projects;
  return s.projects.filter((p: any) =>
    [p.name, p.description].filter(Boolean).some((v: string) => v.toLowerCase().includes(keyword)),
  );
});
const health = ref<any>(null);
const auditFilters = ref({ actorId: '', from: '', to: '', action: '', changeId: '' });
const URLSearchParams = window.URLSearchParams;
const guide = ref({ entry: '', root: '', task: 'task.json', run: 'RUN_ID', shell: 'powershell' });
let alive = true;
function fail(e: any) {
  error.value = e.message + (e.requestId ? ' · ' + e.requestId : '');
}
async function load() {
  error.value = '';
  data.value = null;
  health.value = null;
  try {
    let r: any;
    if (page.value === 'runtime') r = await api('/runtime/status');
    else if (page.value === 'guide') return;
    else if (page.value === 'projects') r = await api(`/workspaces/${s.workspaceId}/projects`);
    else if (page.value === 'members') r = await api(`/workspaces/${s.workspaceId}/members`);
    else if (page.value === 'audit') {
      const q = new URLSearchParams(Object.entries(auditFilters.value).filter(([, v]) => v));
      r = await api(`/workspaces/${s.workspaceId}/audit?` + q);
    } else if (!s.projectId) return;
    else if (page.value === 'runs')
      r = await api(s.base + '/runs?query=' + encodeURIComponent(query.value));
    else r = await api(s.base + '/' + page.value);
    if (alive) data.value = r.data;
    if (page.value === 'overview' && s.projectId) {
      const h = await api(s.base + '/health');
      if (alive) health.value = h.data;
    }
  } catch (e) {
    fail(e);
  }
}
function chooseProject(id: string) {
  s.projectId = id;
  projectSearch.value = '';
}
onMounted(() => {
  void load();
});
watch(page, () => {
  selected.value = null;
  void load();
});
onBeforeUnmount(() => {
  alive = false;
});
async function run(fn: () => Promise<any>) {
  busy.value = true;
  error.value = '';
  try {
    await fn();
    ElMessage.success('操作完成');
    return true;
  } catch (e) {
    fail(e);
    return false;
  } finally {
    busy.value = false;
  }
}
async function editProject(p?: any) {
  editing.value = p?.id || '';
  projectForm.value = p
    ? {
        name: p.name,
        description: p.description,
        restrictedAccess: p.restrictedAccess,
        members: p.members,
        sourcePath: p.source || '',
        createSource: false,
      }
    : {
        name: '',
        description: '',
        restrictedAccess: false,
        members: [],
        sourcePath: '',
        createSource: true,
      };
  members.value = (await api(`/workspaces/${s.workspaceId}/members`)).data;
  if (p) {
    const r = await api(`/workspaces/${s.workspaceId}/projects/${p.id}`);
    tag.value = r.etag || '';
  }
  dialog.value = true;
}
async function saveProject() {
  await run(async () => {
    const body = editing.value
      ? projectForm.value
      : {
          name: projectForm.value.name,
          description: projectForm.value.description,
          restrictedAccess: projectForm.value.restrictedAccess,
          members: projectForm.value.members,
          sourcePath: projectForm.value.sourcePath || undefined,
          createSource: projectForm.value.createSource,
        };
    const saved = await api(
      `/workspaces/${s.workspaceId}/projects` + (editing.value ? '/' + editing.value : ''),
      {
        method: editing.value ? 'PATCH' : 'POST',
        body,
        etag: editing.value ? tag.value : undefined,
      },
    );
    dialog.value = false;
    await s.loadProjects();
    if (!editing.value) s.projectId = saved.data.id;
    await load();
    if (!editing.value && s.user.isInstanceAdmin) await configure(saved.data);
  });
}
async function configure(p: any) {
  selected.value = p;
  const base = `/workspaces/${s.workspaceId}/projects/${p.id}`;
  const r = await api(base + '/source-config');
  tag.value = r.etag || '';
  source.value = r.data.rootPath || '';
  definitions.value = JSON.stringify(
    (await api(base + '/check-definitions')).data.checks || {},
    null,
    2,
  );
}
async function saveConfig(kind: string) {
  await run(async () => {
    const base = `/workspaces/${s.workspaceId}/projects/${selected.value.id}`;
    const r = await api(base + '/' + kind, {
      method: 'PATCH',
      etag: tag.value,
      body:
        kind === 'source-config'
          ? { rootPath: source.value }
          : { checks: JSON.parse(definitions.value) },
    });
    tag.value = r.etag || '';
    await load();
  });
}
function editMember(m?: any) {
  editing.value = m?.id || '';
  memberForm.value = m
    ? { name: m.name, role: m.role, membershipEnabled: !!m.membershipEnabled }
    : { account: '', name: '', initialPassword: '', role: 'developer', membershipEnabled: true };
  tag.value = m ? `"member-${m.id}-r${m.rowVersion}"` : '';
  dialog.value = true;
}
async function saveMember() {
  await run(async () => {
    const b = editing.value
      ? memberForm.value
      : {
          account: memberForm.value.account,
          name: memberForm.value.name,
          initialPassword: memberForm.value.initialPassword,
          role: memberForm.value.role,
        };
    await api(`/workspaces/${s.workspaceId}/members` + (editing.value ? '/' + editing.value : ''), {
      method: editing.value ? 'PATCH' : 'POST',
      body: b,
      etag: editing.value ? tag.value : undefined,
    });
    memberForm.value.initialPassword = '';
    dialog.value = false;
    await load();
  });
}
async function resetPassword(m: any) {
  try {
    const result = await ElMessageBox.prompt('输入至少12位的新初始密码，旧会话将撤销', '重设密码', {
      inputType: 'password',
    });
    await run(() =>
      api(`/workspaces/${s.workspaceId}/members/${m.id}/reset-password`, {
        method: 'POST',
        body: { newPassword: result.value },
      }),
    );
  } catch {
    /* cancelled */
  }
}
async function searchAccounts() {
  await run(async () => {
    existingUsers.value = (await api('/admin/users?query=' + encodeURIComponent(query.value))).data;
  });
}
async function toggleAccount() {
  const user = existingUsers.value.find((u: any) => u.id === attachId.value);
  if (!user) return;
  try {
    await ElMessageBox.confirm(
      '此操作影响该账号的所有工作区，停用会撤销全部会话。',
      user.accountEnabled ? '全局停用账号' : '全局启用账号',
    );
  } catch {
    return;
  }
  await run(async () => {
    await api('/admin/users/' + user.id, {
      method: 'PATCH',
      body: { accountEnabled: !user.accountEnabled },
      etag: `"user-${user.id}-r${user.rowVersion}"`,
    });
    await searchAccounts();
    await load();
  });
}
async function attach() {
  await run(async () => {
    await api(`/workspaces/${s.workspaceId}/members/attach`, {
      method: 'POST',
      body: { userId: attachId.value, role: memberForm.value.role },
    });
    await load();
  });
}
async function selectRun(r: any) {
  await run(async () => {
    selected.value = (await api(s.base + '/runs/' + r.runId)).data;
    artifact.value = null;
  });
}
async function inspect(key: string) {
  await run(async () => {
    artifact.value = (await api(s.base + `/runs/${selected.value.runId}/artifacts/${key}`)).data;
  });
}
async function verifyAudit() {
  await run(async () => {
    verification.value = (
      await api(`/workspaces/${s.workspaceId}/audit/verify`, { method: 'POST' })
    ).data;
  });
}
function quote(value: string) {
  return guide.value.shell === 'powershell'
    ? "'" + value.replace(/'/g, "''") + "'"
    : "'" + value.replace(/'/g, "'\"'\"'") + "'";
}
const commands = computed(() => {
  const entry = quote(guide.value.entry || '/absolute/path/toolchain/zy.mjs'),
    root = ' --project-root ' + quote(guide.value.root || '/absolute/path/project'),
    task = quote(guide.value.task),
    id = quote(guide.value.run);
  return ['init', 'doctor']
    .map((n) => 'node ' + entry + ' ' + n + root)
    .concat(
      ['context', 'plan', 'draft'].map((n) => 'node ' + entry + ' ' + n + ' ' + task + root),
      ['diff', 'review'].map((n) => 'node ' + entry + ' ' + n + ' ' + id + root),
      [
        'node ' +
          entry +
          ' record-review ' +
          id +
          ' --review ' +
          quote('review.json') +
          ' --reviewer ' +
          quote(s.user.id) +
          root,
        'node ' + entry + ' apply ' + id + ' --approve --dry-run' + root,
        'node ' + entry + ' apply ' + id + ' --approve' + root,
      ],
      ['verify', 'handoff', 'status', 'repair'].map((n) => 'node ' + entry + ' ' + n + ' ' + id + root),
      ['node ' + entry + ' rollback ' + id + ' --approve' + root],
    );
});
const states: Record<string, string> = {
  draft: '需求草稿',
  ready: '待开发',
  implementing: '开发中',
  reviewing: '待审查',
  ready_to_release: '待发布',
  released: '已发布',
};
async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    ElMessage.success('已复制，请在授权工程终端核对执行');
  } catch {
    error.value = '剪贴板不可用，请手动复制。';
  }
}
</script>
<template>
  <div class="page-heading">
    <div>
      <div class="eyebrow">WORKSPACE / {{ page.toUpperCase() }}</div>
      <h1>{{ titles[page] }}</h1>
      <p>{{ captions[page] }}</p>
    </div>
    <el-button v-if="page !== 'guide'" :loading="busy" @click="load">刷新</el-button>
  </div>
  <el-alert v-if="error" :title="error" type="error" :closable="false" />
  <template v-if="page === 'overview'"
    ><section class="panel project-navigation-panel">
      <div class="section-title">
        <div>
          <h2>项目导航</h2>
          <p class="muted">搜索并快速切换当前工作区的项目。</p>
        </div>
        <el-button v-if="s.role === 'product_owner'" @click="router.push('/projects')"
          >管理项目</el-button
        >
      </div>
      <el-input
        v-model="projectSearch"
        clearable
        placeholder="搜索项目名称或说明"
        aria-label="搜索项目"
      />
      <div v-if="visibleProjects.length" class="project-nav-list">
        <button
          v-for="project in visibleProjects"
          :key="project.id"
          class="project-nav-item"
          :class="{ active: project.id === s.projectId }"
          @click="chooseProject(project.id)"
        >
          <strong>{{ project.name }}</strong
          ><span>{{ project.description || '暂无项目说明' }}</span>
        </button>
      </div>
      <el-empty v-else :description="projectSearch ? '没有匹配的项目' : '当前工作区暂无项目'" />
    </section>
    >
    <section v-if="health" class="panel">
      <div class="section-title">
        <h2>项目就绪检查</h2>
        <el-tag :type="health.ready ? 'success' : 'warning'">{{
          health.ready ? '可执行检查' : '配置待完善'
        }}</el-tag>
      </div>
      <p>数据库：已连接 SQLite · 已保存 {{ health.requirements }} 条需求</p>
      <p>
        源码目录：{{ health.sourceReady ? '已接入' : '未接入' }} · 工程配置：{{
          health.configReady ? '有效' : '待配置'
        }}
        · 检查：{{ health.checkNames.join('、') || '尚未配置' }}
      </p>
      <p v-if="health.rootPath" class="muted">源码目录：{{ health.rootPath }}</p>
      <p v-if="health.sourceError">{{ health.sourceError }}</p>
      <el-button @click="router.push('/projects')">配置源码与检查</el-button>
      <el-button v-if="s.role === 'product_owner'" type="primary" @click="router.push('/changes?new=1')"
        >新建需求 / 使用示例</el-button
      >
      <el-button @click="router.push('/runtime')">查看数据库状态</el-button>
    </section>
    <div class="stats-grid">
      <div
        v-for="st in ['ready', 'implementing', 'reviewing', 'ready_to_release']"
        :key="st"
        class="stat-card"
      >
        <span>{{ states[st] }}</span
        ><strong>{{ data?.items?.filter((c: any) => c.status === st).length || 0 }}</strong
        ><small>当前项目待处理</small>
      </div>
    </div>
    <section class="panel">
      <div class="section-title">
        <h2>下一步工作</h2>
        <router-link to="/changes">全部变更 ↗</router-link>
      </div>
      <el-table :data="data?.items || []" @row-click="(r: any) => router.push('/changes/' + r.id)"
        ><el-table-column prop="title" label="研发需求" min-width="240" /><el-table-column
          label="当前阶段"
          ><template #default="{ row }"
            ><el-tag>{{ states[row.status] }}</el-tag></template
          ></el-table-column
        ><el-table-column prop="sourceVersion" label="材料版本" /></el-table
      ><el-empty v-if="!s.projectId" description="当前工作区还没有项目。请先创建项目并接入可信工程。"
        ><el-button v-if="s.role === 'product_owner'" type="primary" @click="router.push('/projects')"
          >创建第一个项目</el-button
        ><el-button v-else @click="router.push('/projects')">查看项目</el-button></el-empty
      >
    </section>
    <section class="panel notification-panel">
      <div class="section-title">
        <div>
          <h2>发布通知</h2>
          <p class="muted">当前项目最近发布的需求消息。</p>
        </div>
        <div class="notification-actions">
          <el-button
            :type="notificationFilter === 'all' ? 'primary' : 'default'"
            @click="notificationFilter = 'all'"
            >全部消息</el-button
          >
          <el-button
            :type="notificationFilter === 'published' ? 'primary' : 'default'"
            @click="notificationFilter = 'published'"
            >已发布</el-button
          >
        </div>
      </div>
      <div
        v-if="(notificationFilter === 'published' ? publishedMessages : data?.items || []).length"
        class="notification-list"
      >
        <div
          v-for="message in notificationFilter === 'published' ? publishedMessages : data?.items || []"
          :key="message.id"
          class="notification-item"
        >
          <div>
            <strong>{{ message.title }}</strong>
            <p>{{ message.description }}</p>
            <small>材料版本 v{{ message.sourceVersion }}</small>
          </div>
          <el-button type="success" plain @click.stop="router.push('/changes/' + message.id)"
            >已发布</el-button
          >
        </div>
      </div>
      <el-empty v-else description="暂无发布消息" />
    </section>
    <div class="note-panel">
      <span class="step">↗</span>
      <div>
        <h3>从清晰需求开始</h3>
        <p>在 AI 工作台整理验收标准，再交由有权成员确认范围。</p>
      </div>
      <el-button @click="router.push('/ai-workbench')">打开 AI 工作台</el-button>
    </div></template
  >
  <section v-else-if="page === 'quality'" class="panel">
    <el-table :data="data || []" @row-click="(r: any) => router.push('/changes/' + r.id)"
      ><el-table-column prop="title" label="需求" min-width="220" /><el-table-column label="状态"
        ><template #default="{ row }">{{ states[row.status] }}</template></el-table-column
      ><el-table-column label="当前门禁" min-width="260"
        ><template #default="{ row }"
          ><span v-if="!row.gateReasons.length" class="success">当前检查与资料有效</span>
          <div v-for="g in row.gateReasons" :key="g.code" class="muted">{{ g.message }}</div></template
        ></el-table-column
      ></el-table
    >
  </section>
  <template v-else-if="page === 'projects'"
    ><section class="panel">
      <div class="section-title">
        <h2>工作区项目</h2>
        <el-button v-if="s.role === 'product_owner'" type="primary" @click="editProject()"
          >＋ 创建项目</el-button
        >
      </div>
      <el-table :data="data || []"
        ><el-table-column prop="name" label="项目" min-width="180" /><el-table-column
          prop="description"
          label="说明"
          min-width="220"
        /><el-table-column label="访问范围"
          ><template #default="{ row }">{{
            row.restrictedAccess ? '指定成员' : '工作区成员'
          }}</template></el-table-column
        ><el-table-column label="源码"
          ><template #default="{ row }"
            ><el-tag :type="row.sourceConnected ? 'success' : 'info'">{{
              row.sourceConnected ? '已接入' : '未接入'
            }}</el-tag></template
          ></el-table-column
        ><el-table-column label="操作" width="190"
          ><template #default="{ row }"
            ><el-button v-if="s.role === 'product_owner'" text @click="editProject(row)">编辑</el-button
            ><el-button v-if="s.user.isInstanceAdmin" text @click="configure(row)"
              >源码与检查</el-button
            ></template
          ></el-table-column
        ></el-table
      >
    </section>
    <section v-if="selected" class="panel">
      <h2>{{ selected.name }} / 可信工程设置</h2>
      <el-form label-position="top"
        ><el-form-item label="服务器项目绝对目录"
          ><el-input
            v-model="source"
            placeholder="仅支持管理员授权根内的实际工程，需已有.zy/project.json" /></el-form-item
        ><el-button :loading="busy" @click="saveConfig('source-config')">保存源码接入</el-button
        ><el-form-item label="管理员检查定义 JSON" class="spaced"
          ><el-input
            v-model="definitions"
            type="textarea"
            :rows="10"
            placeholder='{"test":{"command":"node","args":["--test"],"timeoutMs":120000}}' /></el-form-item
        ><el-button :loading="busy" type="primary" @click="saveConfig('check-definitions')"
          >保存必需检查</el-button
        ></el-form
      >
    </section></template
  >
  <template v-else-if="page === 'members'"
    ><section class="panel">
      <div class="section-title">
        <h2>独立账号与职责</h2>
        <el-button v-if="s.user.isInstanceAdmin" type="primary" @click="editMember()"
          >＋ 新增成员</el-button
        >
      </div>
      <el-table :data="data || []"
        ><el-table-column prop="name" label="姓名" /><el-table-column
          prop="account"
          label="账号"
        /><el-table-column prop="role" label="工作区职责" min-width="180" /><el-table-column label="状态"
          ><template #default="{ row }">{{
            row.accountEnabled && row.membershipEnabled ? '启用' : '停用'
          }}</template></el-table-column
        ><el-table-column v-if="s.user.isInstanceAdmin" label="操作" width="190"
          ><template #default="{ row }"
            ><el-button text @click="editMember(row)">编辑</el-button
            ><el-button text @click="resetPassword(row)">重设密码</el-button></template
          ></el-table-column
        ></el-table
      >
    </section>
    <section v-if="s.user.isInstanceAdmin" class="panel">
      <h2>添加已有账号到工作区</h2>
      <div class="action-row">
        <el-input v-model="query" placeholder="按账号或姓名搜索" /><el-button @click="searchAccounts"
          >搜索账号</el-button
        >
      </div>
      <div class="action-row">
        <el-select v-model="attachId" placeholder="选择已有账号"
          ><el-option
            v-for="u in existingUsers"
            :key="u.id"
            :value="u.id"
            :label="u.account + ' / ' + u.name" /></el-select
        ><el-select v-model="memberForm.role"
          ><el-option
            v-for="r in ['product_owner', 'developer', 'reviewer', 'release_manager']"
            :key="r"
            :value="r"
            :label="r" /></el-select
        ><el-button :loading="busy" @click="attach">加入工作区</el-button
        ><el-button :disabled="!attachId" :loading="busy" @click="toggleAccount"
          >切换全局账号启停</el-button
        >
      </div>
    </section></template
  >
  <template v-else-if="page === 'runs'"
    ><section class="panel">
      <div class="action-row">
        <el-input v-model="query" placeholder="搜索任务或运行编号" clearable /><el-button @click="load"
          >搜索</el-button
        >
      </div>
      <el-table :data="data || []" @row-click="selectRun"
        ><el-table-column prop="runId" label="运行编号" min-width="240" /><el-table-column
          prop="taskId"
          label="任务" /><el-table-column prop="status" label="状态" /><el-table-column
          prop="repairDepth"
          label="修复次数" /></el-table
      ><el-empty v-if="!data?.length" description="暂无运行证据，请核对服务器源目录与CLI工程是否相同" />
    </section>
    <section v-if="selected" class="panel">
      <h2>运行详情</h2>
      <p class="muted">只读取历史记录，不重新调用模型或执行验证。</p>
      <pre>{{ JSON.stringify(selected, null, 2) }}</pre>
      <div class="action-row">
        <el-button
          v-for="key in ['manifest', 'task', 'candidate', 'review', 'apply', 'verification', 'rollback']"
          :key="key"
          @click="inspect(key)"
          >{{ key }}</el-button
        >
      </div>
      <pre v-if="artifact">{{ JSON.stringify(artifact, null, 2) }}</pre>
    </section></template
  >
  <template v-else-if="page === 'audit'"
    ><section class="panel">
      <div class="filters">
        <el-input v-model="auditFilters.actorId" placeholder="操作者ID" /><el-input
          v-model="auditFilters.action"
          placeholder="事件类型"
        /><el-input v-model="auditFilters.changeId" placeholder="需求ID" /><el-input
          v-model="auditFilters.from"
          placeholder="开始时间 ISO8601"
        /><el-input v-model="auditFilters.to" placeholder="结束时间 ISO8601" />
      </div>
      <div class="action-row">
        <el-button @click="load">查询</el-button
        ><el-button :loading="busy" @click="verifyAudit">重新校验</el-button
        ><el-button
          @click="
            run(() =>
              api(
                '/workspaces/' + s.workspaceId + '/audit/export?' + new URLSearchParams(auditFilters),
                { download: 'audit.csv' },
              ),
            )
          "
          >导出 CSV</el-button
        >
      </div>
      <el-alert
        v-if="verification"
        :title="verification.valid ? '哈希链内部一致性校验通过' : '哈希链校验发现异常'"
        :type="verification.valid ? 'success' : 'error'"
        :closable="false"
      />
      <p v-if="verification" class="muted">
        {{ verification.scope }} · {{ verification.count }} 条 · {{ verification.limitation }}
      </p>
      <el-table :data="data?.items || []"
        ><el-table-column prop="created_at" label="时间" min-width="180" /><el-table-column
          prop="action"
          label="事件"
          min-width="180" /><el-table-column
          prop="actor_id"
          label="操作者"
          min-width="220" /><el-table-column prop="payload" label="摘要" min-width="240"
      /></el-table></section
  ></template>
  <section v-else-if="page === 'runtime'" class="panel">
    <h2>实例运行条件</h2>
    <el-descriptions v-if="data" :column="1" border
      ><el-descriptions-item label="数据库">{{
        data.database === 'connected' ? '已连接' : data.database
      }}</el-descriptions-item
      ><el-descriptions-item label="存储方式">{{ data.storage }}</el-descriptions-item
      ><el-descriptions-item label="可访问项目数">{{ data.projects }}</el-descriptions-item
      ><el-descriptions-item label="模型服务">{{
        data.modelConfigured ? '已配置，需实际调用验证' : '尚未配置，规则整理可独立使用'
      }}</el-descriptions-item
      ><el-descriptions-item label="Node.js">{{ data.node }}</el-descriptions-item
      ><el-descriptions-item v-if="data.dbPath" label="数据库路径">{{
        data.dbPath
      }}</el-descriptions-item
      ><el-descriptions-item v-if="data.allowedRoots" label="授权源码根">{{
        data.allowedRoots.join('\n')
      }}</el-descriptions-item></el-descriptions
    >
    <p v-for="n in data?.notes || []" :key="n" class="muted">{{ n }}</p>
  </section>
  <section v-else-if="page === 'guide'" class="panel">
    <h2>本地工具链接入</h2>
    <p class="muted">
      先构建工具链。命令由操作者在本地执行，复制不代表执行成功。repair最多两次，apply与rollback会修改授权源码。
    </p>
    <el-form label-position="top"
      ><div class="grid-two">
        <el-form-item label="工具链入口绝对路径"><el-input v-model="guide.entry" /></el-form-item
        ><el-form-item label="项目绝对路径"><el-input v-model="guide.root" /></el-form-item
        ><el-form-item label="任务文件"><el-input v-model="guide.task" /></el-form-item
        ><el-form-item label="运行编号"><el-input v-model="guide.run" /></el-form-item>
      </div>
      <el-select v-model="guide.shell"
        ><el-option value="powershell" label="PowerShell" /><el-option
          value="posix"
          label="POSIX shell" /></el-select
    ></el-form>
    <div v-for="command in commands" :key="command" class="command-row">
      <code>{{ command }}</code
      ><el-button text @click="copy(command)">复制</el-button>
    </div>
  </section>
  <el-dialog
    v-model="dialog"
    :title="page === 'projects' ? '项目设置' : '成员设置'"
    width="min(640px,94vw)"
    ><el-form v-if="page === 'projects'" label-position="top"
      ><el-form-item label="项目名称"><el-input v-model="projectForm.name" /></el-form-item
      ><el-form-item label="说明"
        ><el-input v-model="projectForm.description" type="textarea" /></el-form-item
      ><el-form-item v-if="!editing" label="本地源码目录"
        ><el-input v-model="projectForm.sourcePath" placeholder="例如 C:\\work\\chuangxingbei" />
        <span class="form-help"
          >平台会在管理员授权根目录下创建此文件夹，并生成 .zy/project.json，后续可放入源码。</span
        ></el-form-item
      ><el-checkbox v-if="!editing" v-model="projectForm.createSource"
        >创建项目时同时创建本地源码目录</el-checkbox
      ><el-checkbox v-model="projectForm.restrictedAccess">仅指定成员访问</el-checkbox
      ><el-form-item label="有权成员"
        ><el-select v-model="projectForm.members" multiple
          ><el-option
            v-for="m in members"
            :key="m.id"
            :value="m.id"
            :label="m.name" /></el-select></el-form-item></el-form
    ><el-form v-else label-position="top"
      ><el-form-item v-if="!editing" label="账号"><el-input v-model="memberForm.account" /></el-form-item
      ><el-form-item label="姓名"><el-input v-model="memberForm.name" /></el-form-item
      ><el-form-item v-if="!editing" label="初始密码 至少12位，私密交付本人"
        ><el-input v-model="memberForm.initialPassword" type="password" show-password /></el-form-item
      ><el-form-item label="当前工作区职责"
        ><el-select v-model="memberForm.role"
          ><el-option
            v-for="r in ['product_owner', 'developer', 'reviewer', 'release_manager']"
            :key="r"
            :value="r"
            :label="r" /></el-select></el-form-item
      ><el-checkbox v-if="editing" v-model="memberForm.membershipEnabled"
        >在当前工作区启用（不修改全局账号状态）</el-checkbox
      ></el-form
    ><template #footer
      ><el-button @click="dialog = false">取消</el-button
      ><el-button
        type="primary"
        :loading="busy"
        @click="page === 'projects' ? saveProject() : saveMember()"
        >保存</el-button
      ></template
    ></el-dialog
  >
</template>
