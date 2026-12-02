<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import { useSession } from '../store';
import { api } from '../api';
const s = useSession(),
  route = useRoute(),
  router = useRouter();
const list = ref<any>({ items: [], total: 0 }),
  detail = ref<any>(null),
  members = ref<any[]>([]),
  error = ref(''),
  busy = ref(false),
  etag = ref(''),
  tab = ref('requirement'),
  view = ref('list');
const filters = ref({
  search: String(route.query.search || ''),
  status: String(route.query.status || ''),
  risk: String(route.query.risk || ''),
  ownerId: String(route.query.ownerId || ''),
  page: 1,
});
const names: Record<string, string> = {
  draft: '需求草稿',
  ready: '待开发',
  implementing: '开发中',
  reviewing: '待审查',
  ready_to_release: '待发布',
  released: '已发布',
};
const newForm = () => ({
  title: '',
  description: '',
  businessOwner: '',
  ownerId: '',
  risk: 'medium',
  plannedDate: null as string | null,
  acceptanceCriteria: [] as any[],
});
const form = ref(newForm()),
  criteria = ref(''),
  taskDialog = ref(false),
  editingTask = ref('');
const task = ref<any>({
  title: '',
  assigneeId: '',
  plannedDate: null,
  criterionIds: [],
  implementationNotes: '',
  completed: false,
});
const evidence = ref({ criterionId: '', name: '', url: '', notes: '' }),
  opinion = ref(''),
  discussion = ref(''),
  checks = ref<any[]>([]),
  logs = ref<any[]>([]),
  logCursor = ref(''),
  logTruncated = ref(false),
  activities = ref<any[]>([]),
  selectedCheck = ref(''),
  releases = ref<any[]>([]);
let alive = true,
  timer: ReturnType<typeof setTimeout> | undefined;
const isNew = computed(() => !route.params.id && route.query.new === '1');
const editable = computed(() => isNew.value || detail.value?.allowedActions?.editRequirement);
function fail(e: any) {
  error.value = e.message + (e.requestId ? ' · ' + e.requestId : '');
  if (e.code === 'VALIDATION_FAILED' && Array.isArray(e.details)) {
    for (const issue of e.details) {
      if (issue.path?.[0]) fieldErrors.value[String(issue.path[0])] = issue.message;
    }
  }
}
async function load() {
  error.value = '';
  try {
    members.value = (await api(`/workspaces/${s.workspaceId}/members`)).data.filter(
      (m: any) => m.accountEnabled && m.membershipEnabled,
    );
    if (!alive) return;
    if (route.params.id) {
      const r = await api(s.base + '/changes/' + route.params.id);
      if (!alive) return;
      detail.value = r.data;
      etag.value = r.etag || '';
      form.value = { ...newForm(), ...r.data };
      criteria.value = r.data.acceptanceCriteria.map((a: any) => a.text).join('\n');
      await loadChecks();
      activities.value = (await api(s.base + '/changes/' + route.params.id + '/activities')).data;
      releases.value = (await api(s.base + '/changes/' + route.params.id + '/releases')).data;
    } else {
      detail.value = null;
      if (isNew.value) {
        let draft: any = {};
        try {
          draft = JSON.parse(
            sessionStorage.getItem(`zy:draft:v1:${s.user.id}:${s.workspaceId}:${s.projectId}:change`) ||
              '{}',
          );
        } catch {
          /* unavailable */
        }
        form.value = { ...newForm(), ...draft };
        criteria.value = (draft.acceptanceCriteria || []).map((a: any) => a.text).join('\n');
      } else {
        const q = new URLSearchParams(
          Object.entries(filters.value)
            .filter(([, v]) => v !== '')
            .map(([k, v]) => [k, String(v)]),
        );
        list.value = (await api(s.base + '/changes?' + q)).data;
      }
    }
  } catch (e) {
    fail(e);
  }
}
async function loadChecks() {
  if (!route.params.id) return;
  checks.value = (await api(s.base + '/changes/' + route.params.id + '/checks')).data;
}
async function poll() {
  if (!alive || !detail.value) return;
  try {
    await loadChecks();
    if (!alive) return;
    const active = checks.value.some((c) => ['queued', 'running', 'cancelling'].includes(c.status));
    if (selectedCheck.value) {
      const r = (
        await api(
          s.base +
            `/changes/${route.params.id}/checks/${selectedCheck.value}/logs${logCursor.value ? '?cursor=' + encodeURIComponent(logCursor.value) : ''}`,
        )
      ).data;
      if (alive) {
        logs.value = [...logs.value, ...r.items].slice(-1000);
        logCursor.value = r.nextCursor;
        logTruncated.value = r.truncated || logs.value.length >= 1000;
      }
      if (alive && r.hasMore) {
        timer = setTimeout(poll, 100);
        return;
      }
    }
    if (active) timer = setTimeout(poll, 1500);
  } catch (e) {
    fail(e);
  }
}
onMounted(() => {
  if (s.projectId) void load();
});
watch(
  () => route.fullPath,
  () => {
    clearTimeout(timer);
    void load();
  },
);
onBeforeUnmount(() => {
  alive = false;
  clearTimeout(timer);
});
watch(
  [form, criteria],
  () => {
    if (isNew.value)
      try {
        sessionStorage.setItem(
          `zy:draft:v1:${s.user.id}:${s.workspaceId}:${s.projectId}:change`,
          JSON.stringify({
            ...form.value,
            acceptanceCriteria: criteria.value
              .split('\n')
              .filter(Boolean)
              .map((text, i) => ({ id: form.value.acceptanceCriteria[i]?.id || String(i + 1), text })),
          }),
        );
      } catch {
        /* proposal editor reports storage issues */
      }
  },
  { deep: true },
);
function body() {
  const old = form.value.acceptanceCriteria;
  return {
    title: form.value.title,
    description: form.value.description,
    businessOwner: form.value.businessOwner,
    ownerId: form.value.ownerId,
    risk: form.value.risk,
    plannedDate: form.value.plannedDate,
    acceptanceCriteria: criteria.value
      .split('\n')
      .filter((t) => t.trim())
      .map(
        (text) =>
          old.find((a) => a.text === text.trim()) || { id: crypto.randomUUID(), text: text.trim() },
      ),
  };
}
const fieldErrors = ref<Record<string, string>>({});
function useTemplate() {
  form.value.ownerId ||= s.user.id;
  form.value.title = '创星杯任务清单：新增、搜索与完成状态管理';
  form.value.description =
    '为学生团队开发任务清单网页，支持新增任务、负责人和截止日期、完成状态切换、标题搜索与状态筛选、统计和 localStorage 刷新恢复；适配手机。本次不做登录和多人同步。';
  criteria.value =
    '新增任务后显示标题、负责人和日期\n空白标题不能创建\n切换完成状态时统计同步更新\n搜索与状态筛选同时生效\n刷新后任务与状态保留\n390px 宽度可操作且无横向溢出';
  fieldErrors.value = {};
}
async function save() {
  fieldErrors.value = {};
  if (!form.value.title.trim()) fieldErrors.value.title = '请填写需求标题';
  if (!form.value.description.trim()) fieldErrors.value.description = '请填写需求说明';
  if (!form.value.ownerId) fieldErrors.value.ownerId = '请选择负责人';
  if (!criteria.value.trim()) fieldErrors.value.acceptanceCriteria = '至少填写一条验收标准，每行一条';
  if (Object.keys(fieldErrors.value).length) {
    error.value = Object.values(fieldErrors.value).join('；');
    return;
  }
  busy.value = true;
  error.value = '';
  try {
    const r = await api(s.base + '/changes' + (isNew.value ? '' : '/' + detail.value.id), {
      method: isNew.value ? 'POST' : 'PATCH',
      body: body(),
      etag: isNew.value ? undefined : etag.value,
    });
    if (isNew.value) {
      sessionStorage.removeItem(`zy:draft:v1:${s.user.id}:${s.workspaceId}:${s.projectId}:change`);
      await router.push('/changes/' + r.data.id);
    } else await load();
    ElMessage.success('需求已保存');
  } catch (e) {
    fail(e);
  } finally {
    busy.value = false;
  }
}
async function perform(suffix: string, body: any = {}, method = 'POST') {
  busy.value = true;
  error.value = '';
  try {
    await api(s.base + '/changes/' + detail.value.id + suffix, { method, body, etag: etag.value });
    await load();
    ElMessage.success('操作已保存');
    return true;
  } catch (e) {
    fail(e);
    return false;
  } finally {
    busy.value = false;
  }
}
async function action(name: string) {
  if (name === 'reopen') {
    try {
      const r = await ElMessageBox.prompt('填写重新打开原因，旧批准将失效', '重新打开');
      await perform('/actions/reopen', { reason: r.value });
    } catch {
      /* cancel */
    }
  } else await perform('/actions/' + name);
}
function editTask(t?: any) {
  editingTask.value = t?.id || '';
  task.value = t
    ? structuredClone(t)
    : {
        title: '',
        assigneeId: '',
        plannedDate: null,
        criterionIds: [],
        implementationNotes: '',
        completed: false,
      };
  taskDialog.value = true;
}
async function saveTask() {
  const { title, assigneeId, plannedDate, criterionIds, implementationNotes, completed } = task.value;
  if (
    await perform(
      '/tasks' + (editingTask.value ? '/' + editingTask.value : ''),
      { title, assigneeId, plannedDate, criterionIds, implementationNotes, completed },
      editingTask.value ? 'PATCH' : 'POST',
    )
  )
    taskDialog.value = false;
}
async function runCheck() {
  const defs = (await api(s.base + '/check-definitions')).data;
  await perform('/checks', { checkNames: defs.checkNames || Object.keys(defs.checks || {}) });
  selectedCheck.value = checks.value[0]?.id || '';
  void poll();
}
async function download(id: string) {
  try {
    await api(s.base + `/changes/${detail.value.id}/releases/${id}/export`, { download: 'release.md' });
  } catch (e) {
    fail(e);
  }
}
async function filter() {
  await router.replace({
    path: '/changes',
    query: Object.fromEntries(Object.entries(filters.value).filter(([, v]) => v !== '')),
  });
  await load();
}
</script>
<template>
  <div class="page-heading">
    <div>
      <div class="eyebrow">DEVELOPMENT / CHANGES</div>
      <h1>{{ isNew ? '新建研发需求' : detail?.title || '研发变更' }}</h1>
      <p>
        {{
          detail ? '从当前版本的实现与证据，推进下一步。' : '跟踪需求范围、实现任务和每一次状态流转。'
        }}
      </p>
    </div>
    <el-button
      v-if="!detail && !isNew && s.role === 'product_owner'"
      type="primary"
      @click="router.push('/changes?new=1')"
      >＋ 新建需求</el-button
    ><el-button v-if="detail || isNew" @click="router.push('/changes')">返回列表</el-button>
  </div>
  <el-alert v-if="error" :title="error" type="error" :closable="false" /><el-empty
    v-if="!s.projectId"
    description="请先选择项目"
  />
  <template v-else-if="!detail && !isNew"
    ><section class="panel">
      <div class="filters">
        <el-input
          v-model="filters.search"
          placeholder="搜索标题"
          clearable
          @keyup.enter="filter"
        /><el-select v-model="filters.status" clearable placeholder="全部状态"
          ><el-option v-for="(name, key) in names" :key="key" :value="key" :label="name" /></el-select
        ><el-select v-model="filters.risk" clearable placeholder="风险"
          ><el-option v-for="r in ['low', 'medium', 'high']" :key="r" :value="r" :label="r" /></el-select
        ><el-select v-model="filters.ownerId" clearable placeholder="负责人"
          ><el-option v-for="m in members" :key="m.id" :value="m.id" :label="m.name" /></el-select
        ><el-button @click="filter">查询</el-button
        ><el-radio-group v-model="view"
          ><el-radio-button value="list">列表</el-radio-button
          ><el-radio-button value="board">看板</el-radio-button></el-radio-group
        >
      </div>
      <el-table
        v-if="view === 'list'"
        :data="list.items"
        @row-click="(r: any) => router.push('/changes/' + r.id)"
        ><el-table-column prop="title" label="需求" min-width="240" /><el-table-column
          label="状态"
          min-width="130"
          ><template #default="{ row }"
            ><el-tag effect="plain">{{ names[row.status] }}</el-tag></template
          ></el-table-column
        ><el-table-column prop="risk" label="风险" /><el-table-column label="负责人"
          ><template #default="{ row }">{{
            members.find((m) => m.id === row.ownerId)?.name || '—'
          }}</template></el-table-column
        ><el-table-column prop="sourceVersion" label="版本"
      /></el-table>
      <div v-else class="board">
        <div v-for="(name, status) in names" :key="status" class="board-col">
          <h3>{{ name }}</h3>
          <div
            v-for="c in list.items.filter((c: any) => c.status === status)"
            :key="c.id"
            class="board-card"
            @click="router.push('/changes/' + c.id)"
          >
            <strong>{{ c.title }}</strong>
            <p class="muted">{{ c.risk }} · v{{ c.sourceVersion }}</p>
          </div>
        </div>
      </div>
      <el-pagination
        v-model:current-page="filters.page"
        :total="list.total"
        :page-size="20"
        layout="prev,pager,next,total"
        @current-change="load"
      /></section
  ></template>
  <template v-else
    ><section v-if="detail" class="panel">
      <div class="action-row">
        <el-tag size="large">{{ names[detail.status] }}</el-tag
        ><span class="muted">材料版本 v{{ detail.sourceVersion }} · {{ detail.id }}</span
        ><span class="grow"></span
        ><el-button
          v-if="detail.allowedActions.confirm"
          type="primary"
          :loading="busy"
          @click="action('confirm')"
          >需求确认</el-button
        ><el-button
          v-if="detail.allowedActions.start"
          type="primary"
          :loading="busy"
          @click="action('start')"
          >开始实现</el-button
        ><el-button
          v-if="detail.status === 'implementing' && s.role === 'developer'"
          :disabled="!detail.allowedActions.submitReview"
          type="primary"
          :loading="busy"
          @click="action('submit-review')"
          >提交审查</el-button
        ><el-button v-if="detail.allowedActions.reopen" @click="action('reopen')">重新打开</el-button
        ><el-button
          v-if="detail.status === 'ready_to_release' && s.role === 'release_manager'"
          :disabled="!detail.allowedActions.publish"
          type="primary"
          :loading="busy"
          @click="perform('/releases')"
          >发布当前版本</el-button
        >
      </div>
      <div class="status-track">
        <span v-for="(name, key) in names" :key="key" :class="{ current: detail.status === key }">{{
          name
        }}</span>
      </div>
      <el-alert
        v-for="g in detail.gateReasons"
        :key="g.code"
        :title="g.message"
        type="info"
        :closable="false"
      />
      <p v-if="detail.status === 'released'" class="muted">
        已发布内容与讨论只读。客户环境实际部署按项目部署流程执行。
      </p>
    </section>
    <el-tabs v-model="tab" class="detail-tabs"
      ><el-tab-pane label="需求与验收" name="requirement"
        ><section class="panel">
          <el-button v-if="isNew" style="margin-bottom: 16px" @click="useTemplate"
            >填入任务清单示例（会替换当前内容）</el-button
          >
          <p class="muted">必填：需求标题、需求说明、负责人和验收标准；客户 / 业务归属为选填。</p>
          <el-form label-position="top" :disabled="!editable"
            ><el-form-item label="需求标题" :error="fieldErrors.title"
              ><el-input v-model="form.title" /></el-form-item
            ><el-form-item label="需求说明" :error="fieldErrors.description"
              ><el-input v-model="form.description" type="textarea" :rows="5"
            /></el-form-item>
            <div class="grid-two">
              <el-form-item label="客户 / 业务归属"
                ><el-input v-model="form.businessOwner" /></el-form-item
              ><el-form-item label="负责人" :error="fieldErrors.ownerId"
                ><el-select v-model="form.ownerId"
                  ><el-option
                    v-for="m in members"
                    :key="m.id"
                    :value="m.id"
                    :label="m.name" /></el-select></el-form-item
              ><el-form-item label="风险"
                ><el-select v-model="form.risk"
                  ><el-option
                    v-for="r in ['low', 'medium', 'high']"
                    :key="r"
                    :value="r"
                    :label="r" /></el-select></el-form-item
              ><el-form-item label="计划日期"
                ><el-date-picker v-model="form.plannedDate" value-format="YYYY-MM-DD"
              /></el-form-item>
            </div>
            <el-form-item label="验收标准 每行一项" :error="fieldErrors.acceptanceCriteria"
              ><el-input v-model="criteria" type="textarea" :rows="4" /></el-form-item
            ><el-button v-if="editable" type="primary" :loading="busy" @click="save">{{
              isNew ? '创建需求' : '保存需求'
            }}</el-button></el-form
          >
        </section>
        <section v-if="detail" class="panel">
          <h2>验收依据</h2>
          <div v-for="a in detail.acceptanceCriteria" :key="a.id" class="criterion">
            <strong>{{ a.text }}</strong>
            <p v-for="e in detail.evidence.filter((e: any) => e.criterionId === a.id)" :key="e.id">
              <a :href="e.url" target="_blank" rel="noopener noreferrer">{{ e.name }} ↗</a
              ><span class="muted"> {{ e.notes }}</span
              ><el-button
                v-if="detail.allowedActions.editImplementation"
                text
                type="danger"
                @click="perform('/acceptance-evidence/' + e.id, {}, 'DELETE')"
                >删除</el-button
              >
            </p>
          </div>
          <el-form v-if="detail.allowedActions.editImplementation" label-position="top"
            ><el-form-item label="对应标准"
              ><el-select v-model="evidence.criterionId"
                ><el-option
                  v-for="a in detail.acceptanceCriteria"
                  :key="a.id"
                  :value="a.id"
                  :label="a.text" /></el-select
            ></el-form-item>
            <div class="grid-two">
              <el-input v-model="evidence.name" placeholder="依据名称" /><el-input
                v-model="evidence.url"
                placeholder="HTTP / HTTPS 文档或测试记录链接"
              />
            </div>
            <el-input v-model="evidence.notes" placeholder="备注" class="spaced" /><el-button
              type="primary"
              :loading="busy"
              @click="perform('/acceptance-evidence', evidence)"
              >关联依据</el-button
            ></el-form
          >
        </section></el-tab-pane
      >
      <el-tab-pane v-if="detail" label="实现任务" name="tasks"
        ><section class="panel">
          <div class="section-title">
            <h2>正式实现任务</h2>
            <el-button v-if="detail.allowedActions.editImplementation" type="primary" @click="editTask()"
              >＋ 添加任务</el-button
            >
          </div>
          <el-empty v-if="!detail.tasks.length" description="按确认后的研发范围建立正式任务" />
          <div v-for="t in detail.tasks" :key="t.id" class="task-card">
            <div class="action-row">
              <el-tag :type="t.completed ? 'success' : 'info'">{{
                t.completed ? '已完成' : '待完成'
              }}</el-tag
              ><strong class="grow">{{ t.title }}</strong
              ><el-button v-if="detail.allowedActions.editImplementation" @click="editTask(t)"
                >编辑</el-button
              ><el-button
                v-if="detail.allowedActions.editImplementation"
                text
                type="danger"
                @click="perform('/tasks/' + t.id, {}, 'DELETE')"
                >删除</el-button
              >
            </div>
            <p class="muted">
              {{ members.find((m) => m.id === t.assigneeId)?.name }} ·
              {{ t.plannedDate || '未设置日期' }}
            </p>
            <p class="prewrap">{{ t.implementationNotes || '尚未填写实现与验证说明' }}</p>
          </div>
        </section></el-tab-pane
      >
      <el-tab-pane v-if="detail" label="检查与审查" name="checks"
        ><section class="panel">
          <div class="section-title">
            <h2>实际检查</h2>
            <el-button v-if="detail.allowedActions.runCheck" :loading="busy" @click="runCheck"
              >执行检查</el-button
            >
          </div>
          <div v-for="c in checks" :key="c.id" class="task-card">
            <div class="action-row">
              <strong>{{ c.status }}</strong
              ><el-tag :type="c.stale ? 'warning' : 'success'">{{
                c.stale ? '已过期' : '当前版本'
              }}</el-tag
              ><span class="muted grow">v{{ c.sourceVersion }} · {{ c.id }}</span
              ><el-button
                @click="
                  selectedCheck = c.id;
                  logs = [];
                  logCursor = '';
                  logTruncated = false;
                  poll();
                "
                >日志</el-button
              ><el-button
                v-if="['queued', 'running', 'cancelling'].includes(c.status)"
                @click="
                  perform('/checks/' + c.id + '/cancel');
                  poll();
                "
                >取消检查</el-button
              >
            </div>
            <p class="muted">{{ c.startedAt }} → {{ c.finishedAt || '未结束' }}</p>
            <pre v-if="c.results.length">{{ JSON.stringify(c.results, null, 2) }}</pre>
          </div>
          <p v-if="logTruncated" class="muted">日志已截断或仅展示最近 1000 条。</p>
          <pre v-if="selectedCheck" class="log">{{ logs.map((l) => l.text).join('') }}</pre>
          <el-button
            @click="
              loadChecks();
              load();
            "
            >刷新依据</el-button
          >
        </section>
        <section v-if="detail.status === 'reviewing' && s.role === 'reviewer'" class="panel">
          <h2>独立审查</h2>
          <el-alert
            v-if="!detail.independent"
            title="你参与了实现，不能独立审查"
            type="warning"
            :closable="false"
          /><el-input v-model="opinion" type="textarea" :rows="4" placeholder="填写核对依据与审查结论" />
          <div class="action-row">
            <el-button
              type="primary"
              :disabled="!detail.allowedActions.approve"
              :loading="busy"
              @click="perform('/reviews', { decision: 'approve', opinion })"
              >批准当前版本</el-button
            ><el-button
              :disabled="!detail.allowedActions.requestChanges"
              :loading="busy"
              @click="perform('/reviews', { decision: 'request_changes', opinion })"
              >退回修改</el-button
            >
          </div>
        </section>
        <section v-if="releases.length" class="panel">
          <h2>发布与交接</h2>
          <div v-for="rel in releases" :key="rel.id" class="action-row">
            <span class="grow">{{ rel.releasedAt }} · v{{ rel.sourceVersion }}</span
            ><el-button @click="download(rel.id)">导出发布单 Markdown</el-button>
          </div>
        </section></el-tab-pane
      >
      <el-tab-pane v-if="detail" label="活动与讨论" name="activity"
        ><section class="panel">
          <div v-for="a in activities" :key="a.id" class="task-card">
            <small class="muted">{{ a.createdAt }} · {{ a.actorId }}</small>
            <p>{{ a.action }}</p>
          </div>
          <div v-for="d in detail.discussions" :key="d.id" class="task-card">
            <small class="muted"
              >{{ members.find((m) => m.id === d.authorId)?.name }} · {{ d.createdAt }}</small
            >
            <p class="prewrap">{{ d.body }}</p>
          </div>
          <template v-if="detail.status !== 'released'"
            ><el-input
              v-model="discussion"
              type="textarea"
              :rows="3"
              placeholder="补充讨论内容"
            /><el-button
              class="spaced"
              :loading="busy"
              @click="perform('/discussions', { body: discussion })"
              >添加讨论</el-button
            ></template
          >
        </section></el-tab-pane
      ></el-tabs
    ></template
  >
  <el-dialog v-model="taskDialog" title="实现任务" width="min(680px,94vw)"
    ><el-form label-position="top"
      ><el-form-item label="任务标题"><el-input v-model="task.title" /></el-form-item
      ><el-form-item label="执行成员"
        ><el-select v-model="task.assigneeId"
          ><el-option
            v-for="m in members"
            :key="m.id"
            :value="m.id"
            :label="m.name" /></el-select></el-form-item
      ><el-form-item label="计划日期"
        ><el-date-picker v-model="task.plannedDate" value-format="YYYY-MM-DD" /></el-form-item
      ><el-form-item label="关联标准"
        ><el-select v-model="task.criterionIds" multiple
          ><el-option
            v-for="a in detail?.acceptanceCriteria || []"
            :key="a.id"
            :value="a.id"
            :label="a.text" /></el-select></el-form-item
      ><el-form-item label="实现与验证说明"
        ><el-input v-model="task.implementationNotes" type="textarea" :rows="4" /></el-form-item
      ><el-checkbox v-model="task.completed">经核对已完成</el-checkbox></el-form
    ><template #footer
      ><el-button @click="taskDialog = false">取消</el-button
      ><el-button type="primary" :loading="busy" @click="saveTask">保存任务</el-button></template
    ></el-dialog
  >
</template>
