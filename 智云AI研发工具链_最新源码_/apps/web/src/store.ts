import { defineStore } from 'pinia';
import { api, setCsrf } from './api';
export const useSession = defineStore('session', {
  state: () => ({
    session: null as any,
    workspaces: [] as any[],
    projects: [] as any[],
    workspaceId: '',
    projectId: '',
    ready: false,
  }),
  getters: {
    user: (s) => s.session?.user,
    role: (s) => s.session?.memberships?.find((m: any) => m.workspaceId === s.workspaceId)?.role || '',
    base: (s) => `/workspaces/${s.workspaceId}/projects/${s.projectId}`,
  },
  actions: {
    async restore() {
      const r = await api('/auth/session');
      this.session = r.data;
      setCsrf(r.data.csrfToken);
      if (this.user && !r.data.mustChangePassword) {
        this.workspaces = (await api('/workspaces')).data;
        this.workspaceId = this.workspaces[0]?.id || '';
        await this.loadProjects();
      }
      this.ready = true;
    },
    async loadProjects() {
      const previous = this.projectId;
      this.projects = [];
      this.projectId = '';
      if (this.workspaceId) {
        this.projects = (await api(`/workspaces/${this.workspaceId}/projects`)).data;
        this.projectId = this.projects.some((p: any) => p.id === previous)
          ? previous
          : this.projects[0]?.id || '';
      }
    },
    clearDrafts() {
      if (!this.user) return;
      const prefix = `zy:draft:v1:${this.user.id}:`;
      try {
        for (const key of Object.keys(sessionStorage))
          if (key.startsWith(prefix)) sessionStorage.removeItem(key);
      } catch {
        /* Storage availability is reported by editor. */
      }
    },
    async logout() {
      await api('/auth/logout', { method: 'POST' });
      this.clearDrafts();
      new BroadcastChannel('zy-session').postMessage({ logout: true, userId: this.user?.id });
      this.$reset();
      await this.restore();
    },
  },
});
