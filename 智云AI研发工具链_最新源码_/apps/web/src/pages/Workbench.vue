<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount, watch } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessageBox, ElMessage } from 'element-plus';
import { rawTextSchema, taskSchema } from '@zy/contracts';
import { useSession } from '../store';
import { api } from '../api';
const s = useSession(),
  router = useRouter(),
  raw = ref(''),
  mode = ref('rule'),
  result = ref<any>(null),
  cap = ref<any>({ model: { available: false } }),
  error = ref(''),
  storageError = ref(false),
  busy = ref(false),
  stale = ref(false),
  job = ref(''),
  taskId = ref(''),
  allowed = ref(''),
  context = ref(''),
  checks = ref('test'),
  criteriaText = ref('');
const connection = ref({ configured: false, provider: '', model: '' }),
  modelForm = ref({ provider: 'deepseek', model: 'deepseek-chat', apiKey: '' }),
  connectionBusy = ref(false);
async function refreshCapabilities() {
  cap.value = (await api(s.base + '/proposal-capabilities')).data;
  connection.value = (await api('/model-connection')).data;
}
const probe = ref<any>(null);
async function testConnection() {
  try {
    await ElMessageBox.confirm(
      '将发送固定测试文本到供应商，可能产生少量调用费用，不发送项目需求。是否继续？',
      '测试模型连接',
    );
  } catch {
    return;
  }
  connectionBusy.value = true;
  error.value = '';
  probe.value = null;
  try {
    probe.value = (await api('/model-connection/test', { method: 'POST' })).data;
    ElMessage.success('连接和 JSON 响应测试通过');
  } catch (e) {
    fail(e);
  } finally {
    connectionBusy.value = false;
  }
}
async function saveConnection(remove = false) {
  connectionBusy.value = true;
  error.value = '';
  try {
    await api('/model-connection', {
      method: remove ? 'DELETE' : 'PUT',
      ...(remove ? {} : { body: { ...modelForm.value } }),
    });
    modelForm.value.apiKey = '';
    probe.value = null;
    await refreshCapabilities();
    mode.value = remove ? 'rule' : 'model';
    ElMessage.success(
      remove ? '已清除当前会话的模型连接' : '已保存临时连接，尚未验证，请测试连接或执行模型整理',
    );
  } catch (e) {
    fail(e);
  } finally {
    connectionBusy.value = false;
  }
}
let alive = true,
  poll: ReturnType<typeof setTimeout> | undefined,
  revision = 0;
const key = `zy:draft:v1:${s.user.id}:${s.workspaceId}:${s.projectId}:proposal`;
function restore() {
  try {
    const v = JSON.parse(sessionStorage.getItem(key) || 'null');
    if (v?.version === 1) {
      raw.value = v.raw || '';
      result.value = v.result;
      mode.value = v.mode || 'rule';
      allowed.value = v.allowed || '';
      context.value = v.context || '';
      checks.value = v.checks || 'test';
      taskId.value = v.taskId || '';
      criteriaText.value = v.criteriaText || '';
    }
  } catch {
    storageError.value = true;
  }
}
restore();
watch(
  [raw, mode, result, allowed, context, checks, taskId, criteriaText],
  () => {
    revision++;
    try {
      sessionStorage.setItem(
        key,
        JSON.stringify({
          version: 1,
          raw: raw.value,
          mode: mode.value,
          result: result.value,
          allowed: allowed.value,
          context: context.value,
          checks: checks.value,
          taskId: taskId.value,
          criteriaText: criteriaText.value,
        }),
      );
    } catch {
      storageError.value = true;
    }
  },
  { deep: true },
);
watch(raw, () => {
  if (result.value) stale.value = true;
});
onMounted(async () => {
  if (s.projectId)
    try {
      await refreshCapabilities();
    } catch (e: any) {
      error.value = e.message;
    }
});
onBeforeUnmount(() => {
  alive = false;
  clearTimeout(poll);
  modelForm.value.apiKey = '';
});
function fail(e: any) {
  error.value = e.message + (e.requestId ? ` · ${e.requestId}` : '');
}
async function generate() {
  error.value = '';
  try {
    rawTextSchema.parse(raw.value);
    busy.value = true;
    const r = await api(s.base + '/proposals', {
      method: 'POST',
      body: { rawText: raw.value, mode: mode.value },
    });
    job.value = r.data.id;
    const version = revision;
    const tick = async () => {
      if (!alive) return;
      try {
        const p = (await api(s.base + '/proposals/' + job.value)).data;
        if (!alive) return;
        if (p.status === 'succeeded') {
          if (revision !== version) {
            error.value = '整理期间内容有修改，结果未覆盖当前编辑，请重新整理。';
          } else {
            result.value = p.result;
            criteriaText.value = p.result.acceptanceCriteria.map((c: any) => c.text).join('\n');
            stale.value = false;
          }
          busy.value = false;
        } else if (['failed', 'cancelled', 'timed_out', 'interrupted'].includes(p.status)) {
          error.value = p.error || '整理已取消或中断';
          busy.value = false;
        } else poll = setTimeout(tick, 500);
      } catch (e) {
        fail(e);
        busy.value = false;
      }
    };
    await tick();
  } catch (e) {
    fail(e);
    busy.value = false;
  }
}
async function cancel() {
  try {
    await api(s.base + '/proposals/' + job.value + '/cancel', { method: 'POST' });
  } catch (e) {
    fail(e);
  }
}
function syncCriteria() {
  if (!result.value) return;
  const old = result.value.acceptanceCriteria;
  result.value.acceptanceCriteria = criteriaText.value
    .split('\n')
    .filter((t) => t.trim())
    .map(
      (t) => old.find((c: any) => c.text === t.trim()) || { id: crypto.randomUUID(), text: t.trim() },
    );
}
async function clear() {
  try {
    await ElMessageBox.confirm('清除此项目当前账号的会话草稿？', '确认清除', {
      confirmButtonText: '确认清除',
      cancelButtonText: '保留草稿',
    });
    raw.value = '';
    result.value = null;
    criteriaText.value = '';
    allowed.value = '';
    context.value = '';
    taskId.value = '';
    sessionStorage.removeItem(key);
  } catch {
    /* cancelled */
  }
}
async function exportTask() {
  error.value = '';
  try {
    syncCriteria();
    const task = taskSchema.parse({
      schemaVersion: 1,
      taskId: taskId.value,
      ...result.value,
      allowedFiles: allowed.value
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean),
      contextFiles: context.value
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean),
      checks: checks.value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    });
    await api(s.base + '/task-exports', { method: 'POST', body: task, download: 'task.json' });
    ElMessage.success('任务JSON已导出，请在CLI核对真实文件');
  } catch (e) {
    fail(e);
  }
}
async function fillChange() {
  syncCriteria();
  const draftKey = `zy:draft:v1:${s.user.id}:${s.workspaceId}:${s.projectId}:change`;
  try {
    if (sessionStorage.getItem(draftKey))
      await ElMessageBox.confirm('已有需求草稿，是否用当前提案替换？取消将保留已有草稿。', '选择草稿', {
        confirmButtonText: '使用新提案',
        cancelButtonText: '继续已有草稿',
      });
    sessionStorage.setItem(
      draftKey,
      JSON.stringify({
        title: result.value.title,
        description:
          result.value.description +
          '\n\nAI任务建议与待确认问题\n' +
          JSON.stringify(
            { suggestedTasks: result.value.suggestedTasks, openQuestions: result.value.openQuestions },
            null,
            2,
          ),
        acceptanceCriteria: result.value.acceptanceCriteria,
      }),
    );
  } catch {
    /* retain prior draft */
  }
  await router.push('/changes?new=1');
}
const crypto = window.crypto;
</script>
<template>
  <div class="page-heading">
    <div>
      <div class="eyebrow">REQUIREMENTS / AI ASSISTANT</div>
      <h1>AI 工作台</h1>
      <p>把想法整理为清晰需求，让实现从可验证的标准开始。</p>
    </div>
    <el-tag effect="plain">人工核对 · 明确采用</el-tag>
  </div>
  <el-alert v-if="!s.projectId" title="请先选择或创建项目，再整理需求。" type="info" :closable="false" />
  <template v-else
    ><el-alert v-if="error" :title="error" type="error" :closable="false" /><el-alert
      v-if="storageError"
      title="会话存储不可用，请及时保存需求或导出任务。"
      type="warning"
      :closable="false"
    />
    <section class="panel">
      <div class="section-title">
        <h2>外部模型连接</h2>
        <el-tag :type="connection.configured ? 'success' : 'info'">{{
          connection.configured ? '当前会话已配置' : '未配置'
        }}</el-tag>
      </div>
      <p class="muted">
        自行填写供应商和 API
        Key。密钥仅保存在服务端当前登录会话的内存中，不写入源码、数据库或浏览器草稿；退出、会话到期或服务重启后需重新输入。需求将发送给所选供应商。
      </p>
      <p v-if="connection.configured" class="muted">
        正在使用：{{ connection.provider }} /
        {{ connection.model }}。保存连接不代表已验证可用，实际整理结果会显示调用错误。
      </p>
      <el-form label-position="top" @submit.prevent="saveConnection()">
        <div class="grid-two">
          <el-form-item label="模型供应商"
            ><el-select
              v-model="modelForm.provider"
              @change="
                modelForm.model = modelForm.provider === 'deepseek' ? 'deepseek-chat' : 'gpt-4.1-mini'
              "
              ><el-option label="DeepSeek" value="deepseek" /><el-option
                label="OpenAI"
                value="openai" /></el-select
          ></el-form-item>
          <el-form-item label="模型名称"
            ><el-input v-model="modelForm.model" placeholder="例如 deepseek-chat" maxlength="100"
          /></el-form-item>
        </div>
        <el-form-item label="API Key"
          ><el-input
            v-model="modelForm.apiKey"
            type="password"
            autocomplete="off"
            placeholder="输入供应商 API Key，保存后清空输入框"
            maxlength="1024"
        /></el-form-item>
        <el-button
          type="primary"
          native-type="submit"
          :loading="connectionBusy"
          :disabled="busy || !modelForm.apiKey.trim()"
          >保存临时连接</el-button
        >
        <el-button
          v-if="connection.configured"
          :loading="connectionBusy"
          :disabled="busy"
          @click="saveConnection(true)"
          >清除连接</el-button
        >
        <el-button
          v-if="connection.configured"
          :loading="connectionBusy"
          :disabled="busy"
          @click="testConnection"
          >测试连接</el-button
        >
        <el-alert
          v-if="probe"
          type="success"
          :closable="false"
          :title="`连接测试通过 · ${probe.model} · ${probe.durationMs}ms · ${probe.testedAt}`"
        />
      </el-form>
    </section>
    <section class="panel">
      <div class="section-title">
        <h2><span class="step">01</span> 描述需求</h2>
        <span class="muted">至少 10 个字</span>
      </div>
      <el-input
        v-model="raw"
        type="textarea"
        :rows="6"
        maxlength="20000"
        show-word-limit
        placeholder="描述问题、期望行为、约束和可观察的结果。例如：为工单增加标题搜索，刷新后保留筛选条件…"
      />
      <div class="action-row">
        <el-radio-group v-model="mode"
          ><el-radio-button value="rule">规则整理</el-radio-button
          ><el-radio-button value="model" :disabled="!cap.model.available"
            >模型整理</el-radio-button
          ></el-radio-group
        ><span class="muted grow">{{ cap.model.reason || '结果仅为初稿，请人工核对' }}</span
        ><el-button v-if="busy" @click="cancel">取消整理</el-button
        ><el-button type="primary" :loading="busy" @click="generate">整理需求初稿 ↗</el-button>
      </div>
    </section>
    <section v-if="result" class="panel">
      <div class="section-title">
        <h2><span class="step">02</span> 核对与编辑</h2>
        <el-tag>{{ mode === 'rule' ? '规则初稿' : '模型初稿' }}</el-tag>
      </div>
      <el-alert
        v-if="stale"
        title="原文已修改，请重新整理并核对；当前保留上次初稿。"
        type="warning"
        :closable="false"
      /><el-form label-position="top"
        ><el-form-item label="需求标题"><el-input v-model="result.title" /></el-form-item
        ><el-form-item label="需求说明"
          ><el-input v-model="result.description" type="textarea" :rows="4" /></el-form-item
        ><el-form-item label="验收标准 每行一项，修改后重新核对任务关联"
          ><el-input
            v-model="criteriaText"
            type="textarea"
            :rows="4"
            @blur="syncCriteria" /></el-form-item
      ></el-form>
      <div class="section-title">
        <h3>任务建议</h3>
        <el-button
          :disabled="result.suggestedTasks.length >= 8"
          @click="
            result.suggestedTasks.push({
              id: crypto.randomUUID(),
              title: '',
              criterionIds: [],
              verificationMethod: '',
            })
          "
          >增加任务</el-button
        >
      </div>
      <div v-for="(task, i) in result.suggestedTasks" :key="task.id" class="task-editor">
        <div class="action-row">
          <strong class="muted">0{{ Number(i) + 1 }}</strong
          ><el-input v-model="task.title" placeholder="任务标题" /><el-button
            text
            type="danger"
            @click="result.suggestedTasks.splice(i, 1)"
            >删除任务</el-button
          >
        </div>
        <el-select v-model="task.criterionIds" multiple placeholder="关联验收标准"
          ><el-option
            v-for="c in result.acceptanceCriteria"
            :key="c.id"
            :value="c.id"
            :label="c.text" /></el-select
        ><el-alert
          v-if="
            task.criterionIds.some(
              (id: string) => !result.acceptanceCriteria.some((c: any) => c.id === id),
            )
          "
          title="关联标准已失效，请重新选择"
          type="warning"
          :closable="false"
        /><el-input v-model="task.verificationMethod" placeholder="验证方式" />
      </div>
      <el-form label-position="top"
        ><el-form-item label="待确认问题 每行一项"
          ><el-input
            :model-value="result.openQuestions.join('\n')"
            type="textarea"
            @update:model-value="
              result.openQuestions = String($event).split('\n').filter(Boolean)
            " /></el-form-item
      ></el-form>
      <div class="action-row">
        <el-button type="primary" @click="fillChange">填入新建需求</el-button
        ><span class="muted">AI建议不会自动建立正式实现任务。</span>
      </div>
    </section>
    <section v-if="result" class="panel">
      <h2><span class="step">03</span> 导出本地 CLI 任务</h2>
      <el-form label-position="top"
        ><el-form-item label="任务编号"
          ><el-input v-model="taskId" placeholder="TASK-001"
        /></el-form-item>
        <div class="grid-two">
          <el-form-item label="允许修改的文件 每行一个相对路径"
            ><el-input
              v-model="allowed"
              type="textarea"
              :rows="4"
              placeholder="src/example.ts" /></el-form-item
          ><el-form-item label="只读上下文文件"
            ><el-input v-model="context" type="textarea" :rows="4"
          /></el-form-item>
        </div>
        <el-form-item label="检查名称 逗号分隔"><el-input v-model="checks" /></el-form-item
      ></el-form>
      <p class="muted">此处仅校验路径格式；CLI 仍将核对实际文件、链接与授权边界。</p>
      <el-button type="primary" @click="exportTask">导出任务 JSON</el-button>
    </section>
    <div class="action-row">
      <span class="muted">草稿仅保存在当前浏览器会话</span
      ><el-button text @click="clear">清除草稿</el-button>
    </div></template
  >
</template>
