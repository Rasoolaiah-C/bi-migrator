import { ChangeDetectionStrategy, ChangeDetectorRef, Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { InputText } from 'primeng/inputtext';
import { Select } from 'primeng/select';
import { ToggleSwitch } from 'primeng/toggleswitch';
import { PtIcon } from '../../ui/icon';
import { Notify } from '../../core/notify.service';
import { Api } from '../../core/api.service';
import { STAGE_DEFS } from '../../core/sample-data';
import { DEFAULT_SETTINGS, Settings, SettingsStore } from '../../core/settings.store';
import { MACHINE_CHECKS } from '../../core/source-data';

interface Probe { name: string; state: 'pass' | 'warn' | 'fail'; detail: string }

const LABELS: Record<keyof Settings, string> = {
  runMode: 'Default run mode', gates: 'Stages that stop for review', onUnconvertible: 'When something can’t be converted',
  numberTolerance: 'Number check tolerance', parityNotRun: 'Number checks that can’t run', gapsReview: 'Gaps', lookAlike: 'Look-alike threshold', refineRounds: 'Refine rounds',
  migrationModel: 'Migration agent model', testModel: 'Test agent and chat model', maxTurns: 'Agent steps per stage',
  agentSees: 'What the agents can see', keepDays: 'Keep run files', outputFolder: 'Project folder',
  dateFormat: 'Date format', notifyGate: 'Notify: waiting at a gate', notifyTestFail: 'Notify: test failed', notifyPublish: 'Notify: published',
};

@Component({
  selector: 'app-settings',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, RouterLink, InputText, Select, ToggleSwitch, PtIcon],
  templateUrl: './settings.html',
  styleUrl: './settings.css',
})
export class SettingsPage {
  protected readonly store = inject(SettingsStore);
  protected readonly notify = inject(Notify);

  protected readonly sections = [
    { id: 'defaults', label: 'Migration defaults' },
    { id: 'agents', label: 'Agents' },
    { id: 'files', label: 'Files and data' },
    { id: 'notifications', label: 'Notifications' },
    { id: 'appearance', label: 'Appearance' },
    { id: 'computer', label: 'This computer' },
  ];
  protected readonly stages = STAGE_DEFS.map((s) => s.name);
  protected readonly models = ['Claude Opus 5.5', 'Claude Sonnet 5.5', 'Claude Haiku 5.5'];
  protected readonly keepOptions = [{ label: '7 days', value: 7 }, { label: '30 days', value: 30 }, { label: '90 days', value: 90 }, { label: 'Until I delete them', value: 0 }];
  protected readonly localeDate = new Date().toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  private readonly api = inject(Api);
  /** True once the results come from the backend's environment doctor rather than the sample. */
  protected readonly probesLive = signal(false);
  protected readonly checking = signal(false);

  private readonly cdr = inject(ChangeDetectorRef);

  constructor() {
    this.api.whenReady().then((on) => { if (on) void this.checkComputer(); });
    // Start the form from the backend's saved settings once they arrive (unless already edited).
    const opened = structuredClone(this.store.settings());
    this.store.ready.then(() => {
      if (JSON.stringify(this.draft) !== JSON.stringify(opened)) return;
      this.draft = structuredClone(this.store.settings());
      this.cdr.markForCheck();
    });
  }

  protected readonly cleaning = signal(false);

  /** Removes every finished migration's run files now (transcripts, scratch, rendered data); keeps the hand-off files and builds. */
  async deleteRunFiles(): Promise<void> {
    if (!this.api.online()) {
      this.notify.notConnected('Delete run files now');
      return;
    }
    if (!window.confirm('Delete the run files of every migration that isn’t running? Transcripts, agent scratch files and rendered data go; summaries, builds and reports stay. This can’t be undone.')) return;
    this.cleaning.set(true);
    try {
      const r = await this.api.post<{ folders: number; migrations: number; bytes: number }>('/system/cleanup', {});
      this.notify.success('Run files deleted', `${r.folders} folder(s) from ${r.migrations} migration(s), ${(r.bytes / 1024 / 1024).toFixed(1)} MB freed.`);
    } catch (e) {
      this.notify.error('Couldn’t delete run files', e);
    } finally {
      this.cleaning.set(false);
    }
  }

  /** Runs the backend's environment doctor (versions only; installs nothing). */
  async checkComputer(): Promise<void> {
    if (!this.api.online()) {
      this.notify.notConnected('Check this computer again');
      return;
    }
    this.checking.set(true);
    try {
      this.probes.set(await this.api.get<Probe[]>('/system/doctor'));
      this.probesLive.set(true);
    } catch (e) {
      this.notify.error('Couldn’t check this computer', e);
    } finally {
      this.checking.set(false);
    }
  }

  /** What the skills' scripts need, checked by the environment doctor. Sample until the backend answers. */
  protected readonly probes = signal<Probe[]>([
    { name: 'Ruby and Bundler', state: 'pass', detail: 'Ruby 3.3 · used by some read skills’ scripts.' },
    { name: 'Python 3.11 and uv', state: 'pass', detail: 'Assessments, discovery and parity scripts.' },
    { name: 'Node.js 22', state: 'pass', detail: 'The writers’ builders (PbiKit, QsKit, appgen) and the readers’ parsers.' },
    { name: 'Power BI Desktop', state: 'warn', detail: '2.138 found; 2.139 is current. Needed by the Power BI Modeling MCP.' },
    { name: 'AWS CLI v2', state: 'fail', detail: 'Not installed. Needed only for QuickSight routes.' },
    { name: 'qlik-cli and corectl', state: 'pass', detail: 'Qlik Cloud and engine access for read-qlik.' },
    { name: 'Fabric CLI (fab)', state: 'pass', detail: 'Publishing to Microsoft Fabric.' },
    { name: 'Snowflake CLI', state: 'warn', detail: 'Installed, not signed in. Needed for warehouse landing and parity.' },
    { name: 'Playwright and Chromium', state: 'pass', detail: 'Test agent browser.' },
    ...MACHINE_CHECKS.filter((c) => ['Migration agent', 'Storage space'].includes(c.name)),
  ]);

  protected draft: Settings = structuredClone(this.store.settings());
  protected readonly errors = signal<Record<string, string>>({});

  /** Template helper; cheap enough to run on each check. */
  protected changedKeys(): (keyof Settings)[] {
    const saved = this.store.settings();
    return (Object.keys(LABELS) as (keyof Settings)[]).filter((k) => JSON.stringify(this.draft[k]) !== JSON.stringify(saved[k]));
  }

  protected isDefault(): boolean {
    return JSON.stringify(this.draft) === JSON.stringify(DEFAULT_SETTINGS);
  }

  private validate(): Record<string, string> {
    const d = this.draft;
    const er: Record<string, string> = {};
    const between = (v: number, lo: number, hi: number) => Number.isFinite(v) && v >= lo && v <= hi;
    if (!d.numberTolerance.trim()) er['numberTolerance'] = 'Enter a tolerance, for example ± 0.5% or exact.';
    if (!between(+d.lookAlike, 50, 100)) er['lookAlike'] = 'Use a number from 50 to 100.';
    if (!between(+d.refineRounds, 0, 5) || !Number.isInteger(+d.refineRounds)) er['refineRounds'] = 'Use a whole number from 0 to 5.';
    if (!between(+d.maxTurns, 5, 200) || !Number.isInteger(+d.maxTurns)) er['maxTurns'] = 'Use a whole number from 5 to 200.';
    if (!d.outputFolder.trim()) er['outputFolder'] = 'Enter a folder.';
    if (d.runMode === 'Review each stage' && !Object.values(d.gates).some(Boolean)) er['gates'] = 'Pick at least one stage, or choose Automatic.';
    return er;
  }

  async save(): Promise<void> {
    const er = this.validate();
    this.errors.set(er);
    if (Object.keys(er).length) {
      queueMicrotask(() => document.getElementById(`s-${Object.keys(er)[0]}`)?.focus());
      return;
    }
    this.draft = { ...this.draft, lookAlike: +this.draft.lookAlike, refineRounds: +this.draft.refineRounds, maxTurns: +this.draft.maxTurns };
    const changed = this.changedKeys().map((k) => LABELS[k]);
    try {
      await this.store.save(this.draft, changed);
    } catch (e) {
      this.notify.error('Couldn’t save the settings', e);
      return;
    }
    this.draft = structuredClone(this.store.settings());
    this.notify.success('Settings saved', this.store.persisted() ? 'New migrations use them from now on.' : 'This browser won’t store them, so they last until you reload.');
  }

  discard(): void {
    this.draft = structuredClone(this.store.settings());
    this.errors.set({});
  }

  resetToDefaults(): void {
    this.draft = structuredClone(DEFAULT_SETTINGS);
    this.errors.set({});
  }
}
