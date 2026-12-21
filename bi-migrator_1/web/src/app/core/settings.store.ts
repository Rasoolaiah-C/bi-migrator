import { Injectable, inject, signal } from '@angular/core';
import { ActivityStore } from './activity.store';
import { Api } from './api.service';
import { STAGE_DEFS } from './sample-data';

/**
 * Workspace settings. Saved by the backend when it is running, else in this browser's localStorage;
 * storage can be unavailable (private windows, blocked site data), so every read and
 * write is guarded and the defaults always work.
 */

export type RunModeSetting = 'Review each stage' | 'Automatic';
export type AgentModel = 'Claude Opus 5.5' | 'Claude Sonnet 5.5' | 'Claude Haiku 5.5';
export type AgentSees = 'structure' | 'samples' | 'results';

export interface Settings {
  runMode: RunModeSetting;
  /** In "Review each stage", which stages stop for a person. */
  gates: Record<string, boolean>;
  onUnconvertible: 'placeholder' | 'stop';
  numberTolerance: string;
  /** A number check that couldn't run: skip it (listed, like ATA) or hold the migration for a sign-off. */
  parityNotRun: 'skip' | 'sign-off';
  /** Gaps: list them and carry on (like ATA's Changes required), or wait for a decision on each. */
  gapsReview: 'list' | 'decide';
  lookAlike: number;
  refineRounds: number;
  migrationModel: AgentModel;
  testModel: AgentModel;
  maxTurns: number;
  agentSees: AgentSees;
  keepDays: number;
  outputFolder: string;
  dateFormat: 'locale' | 'iso';
  notifyGate: boolean;
  notifyTestFail: boolean;
  notifyPublish: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  runMode: 'Automatic',
  gates: Object.fromEntries(STAGE_DEFS.map((s) => [s.name, s.name !== 'BI summary'])),
  onUnconvertible: 'placeholder',
  numberTolerance: '± 0.5%',
  parityNotRun: 'skip',
  gapsReview: 'list',
  lookAlike: 95,
  refineRounds: 2,
  migrationModel: 'Claude Opus 5.5',
  testModel: 'Claude Sonnet 5.5',
  maxTurns: 40,
  agentSees: 'samples',
  keepDays: 30,
  outputFolder: '~/BI Migrator/projects',
  dateFormat: 'locale',
  notifyGate: true,
  notifyTestFail: true,
  notifyPublish: false,
};

const KEY = 'bi-migrator.settings.v1';

function load(): Settings {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return structuredClone(DEFAULT_SETTINGS);
    const saved = JSON.parse(raw) as Partial<Settings>;
    // Merge so settings added later get their defaults.
    return { ...structuredClone(DEFAULT_SETTINGS), ...saved, gates: { ...DEFAULT_SETTINGS.gates, ...(saved.gates ?? {}) } };
  } catch {
    return structuredClone(DEFAULT_SETTINGS);
  }
}

@Injectable({ providedIn: 'root' })
export class SettingsStore {
  private readonly activity = inject(ActivityStore);
  private readonly api = inject(Api);
  readonly settings = signal<Settings>(load());
  /** False when the settings couldn't be stored (no backend and no browser storage); the page says so. */
  readonly persisted = signal(true);

  /** Settles once the backend's copy (if any) has been loaded. */
  readonly ready: Promise<void> = this.api.whenReady().then(async (on) => {
    if (!on) return;
    try {
      this.settings.set({ ...structuredClone(DEFAULT_SETTINGS), ...(await this.api.get<Settings>('/settings')) });
    } catch {
      /* keep the local copy */
    }
  });

  /** Saved by the backend when it is running, otherwise in this browser. */
  async save(next: Settings, changed: string[]): Promise<void> {
    if (this.api.online()) {
      const saved = await this.api.put<Settings>('/settings', { settings: next, changed });
      this.settings.set(saved);
      this.persisted.set(true);
      this.activity.reload();
      return;
    }
    this.settings.set(structuredClone(next));
    try {
      localStorage.setItem(KEY, JSON.stringify(next));
      this.persisted.set(true);
    } catch {
      this.persisted.set(false);
    }
    if (changed.length) this.activity.log({ type: 'setup', text: 'changed settings', detail: changed.join('\n') });
  }
}