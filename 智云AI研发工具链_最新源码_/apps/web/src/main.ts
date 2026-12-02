import { createApp } from 'vue';
import { createPinia } from 'pinia';
import { createRouter, createWebHistory } from 'vue-router';
import ElementPlus from 'element-plus';
import 'element-plus/dist/index.css';
import App from './App.vue';
import Workbench from './pages/Workbench.vue';
import Changes from './pages/Changes.vue';
import Management from './pages/Management.vue';
import './style.css';
const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', redirect: '/overview' },
    { path: '/ai-workbench', component: Workbench },
    { path: '/changes/:id?', component: Changes },
    ...['overview', 'quality', 'projects', 'members', 'runs', 'audit', 'runtime', 'guide'].map(
      (name) => ({ path: '/' + name, component: Management }),
    ),
  ],
});
createApp(App).use(createPinia()).use(router).use(ElementPlus).mount('#app');
