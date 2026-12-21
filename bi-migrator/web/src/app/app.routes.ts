import { Routes } from '@angular/router';
import { SAMPLE_MIGRATION } from './core/sample-data';

export const routes: Routes = [
  { path: '', title: 'Overview · BI Migrator', loadComponent: () => import('./pages/overview/overview').then((m) => m.Overview) },
  { path: 'migrations/new', title: 'New migration · BI Migrator', loadComponent: () => import('./pages/new-migration/new-migration').then((m) => m.NewMigration) },
  {
    path: 'migrations/:id',
    loadComponent: () => import('./pages/migration/migration-shell').then((m) => m.MigrationShell),
    children: [
      { path: '', pathMatch: 'full', redirectTo: 'pipeline' },
      { path: 'connect', title: 'Connect · Sales Analysis', loadComponent: () => import('./pages/migration/connect').then((m) => m.Connect) },
      { path: 'analysis', title: 'Analysis · Sales Analysis', loadComponent: () => import('./pages/migration/analysis').then((m) => m.Analysis) },
      { path: 'scope', title: 'Scope · Sales Analysis', loadComponent: () => import('./pages/migration/scope').then((m) => m.Scope) },
      { path: 'pipeline', title: 'Pipeline · Sales Analysis', loadComponent: () => import('./pages/migration/pipeline').then((m) => m.Pipeline) },
      { path: 'report', title: 'Report · Sales Analysis', loadComponent: () => import('./pages/migration/report').then((m) => m.Report) },
      { path: 'changes', title: 'Changes required · Sales Analysis', loadComponent: () => import('./pages/migration/changes').then((m) => m.Changes) },
      { path: 'tests', title: 'Tests · Sales Analysis', loadComponent: () => import('./pages/migration/tests').then((m) => m.Tests) },
      { path: 'activity', title: 'Activity · Sales Analysis', loadComponent: () => import('./pages/activity/activity').then((m) => m.MigrationActivity) },
    ],
  },
  { path: 'migrations', pathMatch: 'full', redirectTo: `migrations/${SAMPLE_MIGRATION.id}` },
  { path: 'assistant', title: 'Assistant · BI Migrator', loadComponent: () => import('./pages/assistant/assistant').then((m) => m.Assistant) },
  { path: 'assistant/:id', title: 'Assistant · BI Migrator', loadComponent: () => import('./pages/assistant/assistant').then((m) => m.Assistant) },
  { path: 'projects', title: 'Projects · BI Migrator', loadComponent: () => import('./pages/projects/projects').then((m) => m.Projects) },
  { path: 'projects/:id', title: 'Project · BI Migrator', loadComponent: () => import('./pages/projects/project-detail').then((m) => m.ProjectDetail) },
  { path: 'connections', title: 'Connections · BI Migrator', loadComponent: () => import('./pages/connections/connections').then((m) => m.Connections) },
  { path: 'tests', title: 'Test library · BI Migrator', loadComponent: () => import('./pages/test-library/test-library').then((m) => m.TestLibrary) },
  { path: 'customize', title: 'Customize · BI Migrator', loadComponent: () => import('./pages/customize/customize').then((m) => m.Customize) },
  { path: 'activity', title: 'Activity log · BI Migrator', loadComponent: () => import('./pages/activity/activity').then((m) => m.ActivityLog) },
  { path: 'settings', title: 'Settings · BI Migrator', loadComponent: () => import('./pages/settings/settings').then((m) => m.SettingsPage) },
  { path: '**', redirectTo: '' },
];
