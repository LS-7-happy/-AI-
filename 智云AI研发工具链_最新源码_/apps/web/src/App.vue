<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRoute } from 'vue-router';
import { useSession } from './store';
import { api, setCsrf } from './api';
const store = useSession(),
  route = useRoute(),
  error = ref(''),
  busy = ref(false),
  drawer = ref(false);
const login = ref({ account: '', password: '' }),
  password = ref({ oldPassword: '', newPassword: '', confirmPassword: '' });
const nav = [
  ['overview', '项目概览', '◈'],
  ['ai-workbench', 'AI 工作台', '✧'],
  ['changes', '研发变更', '▤'],
  ['quality', '质量门禁', '✓'],
  ['runs', '运行证据', '⌘'],
  ['projects', '项目管理', '▦'],
  ['members', '团队成员', '◎'],
  ['audit', '审计记录', '≡'],
  ['runtime', '运行状态', '◉'],
  ['guide', '上手指南', '↗'],
];
const labels: Record<string, string> = {
  product_owner: '产品负责人',
  developer: '研发成员',
  reviewer: '独立审查者',
  release_manager: '发布负责人',
};
async function submit(change = false) {
  busy.value = true;
  error.value = '';
  try {
    const r = await api(change ? '/auth/change-password' : '/auth/login', {
      method: 'POST',
      body: change ? password.value : login.value,
    });
    setCsrf(r.data.csrfToken);
    login.value.password = '';
    password.value = { oldPassword: '', newPassword: '', confirmPassword: '' };
    await store.restore();
  } catch (e: any) {
    error.value = e.message;
  } finally {
    busy.value = false;
  }
}
onMounted(async () => {
  try {
    await store.restore();
  } catch (e: any) {
    error.value = e.message;
  }
  window.addEventListener('zy-session-expired', () => {
    store.clearDrafts();
    store.$reset();
    void store.restore();
  });
  new BroadcastChannel('zy-session').onmessage = (e) => {
    if (e.data.logout && e.data.userId === store.user?.id) {
      store.clearDrafts();
      store.$reset();
      void store.restore();
    }
  };
});
</script>
<template>
  <div v-if="!store.ready" class="boot">
    <div class="brand-icon">智</div>
    <h2>正在连接研发工作台</h2>
    <p>{{ error || '读取会话与授权范围…' }}</p>
    <el-button @click="store.restore()">重新连接</el-button>
  </div>
  <div v-else-if="!store.user || store.session.mustChangePassword" class="login-shell">
    <section class="login-intro">
      <div class="eyebrow">ZHIYUN / DEVELOPMENT WORKSPACE</div>
      <h1>让每一次研发<br />都有据可循。</h1>
      <p>从需求到实现，从真实验证到独立审查。<br />连接团队协作与本地工程的每一步。</p>
      <div class="login-note">智云 AI 研发工具链 <span>V2.1.0</span></div>
    </section>
    <main class="login-card">
      <div class="brand-icon">智</div>
      <h2>{{ store.user ? '设置独立密码' : '登录工作台' }}</h2>
      <p class="muted">
        {{ store.user ? '首次使用，请设置至少12位的新密码' : '使用管理员分配的独立账号继续' }}
      </p>
      <el-alert v-if="error" :title="error" type="error" :closable="false" />
      <el-form v-if="!store.user" label-position="top" @submit.prevent="submit()"
        ><el-form-item label="账号"
          ><el-input v-model="login.account" autocomplete="username" /></el-form-item
        ><el-form-item label="密码"
          ><el-input
            v-model="login.password"
            type="password"
            show-password
            autocomplete="current-password" /></el-form-item
        ><el-button native-type="submit" type="primary" :loading="busy" class="wide"
          >登录 →</el-button
        ></el-form
      >
      <el-form v-else label-position="top" @submit.prevent="submit(true)"
        ><el-form-item label="初始或旧密码"
          ><el-input v-model="password.oldPassword" type="password" /></el-form-item
        ><el-form-item label="新密码 至少12位"
          ><el-input v-model="password.newPassword" type="password" show-password /></el-form-item
        ><el-form-item label="再次输入新密码"
          ><el-input v-model="password.confirmPassword" type="password" /></el-form-item
        ><el-button native-type="submit" type="primary" :loading="busy" class="wide"
          >更新密码并继续</el-button
        ><el-button class="wide secondary" @click="store.logout()">退出</el-button></el-form
      >
    </main>
  </div>
  <div v-else class="app-shell">
    <div v-if="drawer" class="scrim" @click="drawer = false"></div>
    <aside :class="['sidebar', { open: drawer }]">
      <router-link class="brand" to="/overview"
        ><span class="brand-icon">智</span>
        <div>智云 <strong>AI</strong><small>研发协作工作台</small></div></router-link
      >
      <div class="nav-label">WORKSPACE</div>
      <nav>
        <router-link
          v-for="[path, label, icon] in nav"
          :key="path"
          :to="'/' + path"
          :class="{ active: route.path.startsWith('/' + path) }"
          @click="drawer = false"
          ><span>{{ icon }}</span
          >{{ label }}</router-link
        >
      </nav>
      <div class="sidebar-bottom">
        <span class="dot"></span> 受控研发 · 证据可追溯<small>TOOLCHAIN / V2.1.0</small>
      </div>
    </aside>
    <section class="workspace">
      <header class="topbar">
        <el-button class="mobile-nav" aria-label="打开导航" @click="drawer = true">☰</el-button>
        <div class="scope-select">
          <span>工作区</span
          ><el-select v-model="store.workspaceId" aria-label="选择工作区" @change="store.loadProjects()"
            ><el-option
              v-for="w in store.workspaces"
              :key="w.id"
              :label="w.name"
              :value="w.id" /></el-select
          ><span>/</span
          ><el-select
            v-model="store.projectId"
            aria-label="选择项目"
            placeholder="搜索或选择项目"
            filterable
            ><el-option v-for="p in store.projects" :key="p.id" :label="p.name" :value="p.id"
          /></el-select>
        </div>
        <div class="account">
          <div>
            <strong>{{ store.user.name }}</strong
            ><small>{{ labels[store.role] || '未分配职责' }}</small>
          </div>
          <el-button text @click="store.logout()">退出</el-button>
        </div>
      </header>
      <main class="content"><router-view :key="store.workspaceId + ':' + store.projectId" /></main>
      <footer>智云 AI 研发工具链 <span>独立账号 · 当前版本验证 · 明确批准</span></footer>
    </section>
  </div>
</template>
