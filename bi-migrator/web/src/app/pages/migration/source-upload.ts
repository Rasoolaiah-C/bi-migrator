import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { PtIcon } from '../../ui/icon';
import { MigrationStore } from '../../core/migration.store';
import { Notify } from '../../core/notify.service';

/**
 * Shown on Analysis and Scope until bim-read has something to read: upload the source app's
 * export (a .zip), or say that this source can't be read yet.
 */
@Component({
  selector: 'app-source-upload',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [PtIcon],
  template: `
    <div class="page page--wide">
      @switch (store.analysisState()) {
        @case ('loading') { <p class="muted" role="status">Reading what was uploaded…</p> }
        @case ('reading') {
          <section class="card card--pad stack" style="gap: 6px; max-width: 720px" role="status">
            <h2 class="card__title">Reading “{{ store.analysis()?.object?.name }}” from {{ store.analysis()?.source }}…</h2>
            <p class="fs-14" style="margin: 0">BI Migrator is opening the app (without its data) and reading its load script, master items, variables and sheets. This usually takes a few seconds; Analysis and Scope fill in when it’s done. Nothing in the app is changed.</p>
          </section>
        }
        @case ('read-failed') {
          <section class="card card--pad stack" style="gap: 10px; max-width: 720px">
            <h2 class="card__title">Couldn’t read “{{ store.analysis()?.object?.name }}”</h2>
            <p class="fs-14" style="margin: 0">{{ store.analysis()?.error }}</p>
            <div style="display: flex; gap: 8px; flex-wrap: wrap">
              <button type="button" class="btn btn--md btn--primary" (click)="tryAgain()"><pt-icon icon="refresh" />Try again</button>
            </div>
            <p class="fs-12 muted" style="margin: 0">Or upload the app’s export below instead.</p>
            <label class="drop" [class.drop--busy]="busy()">
              <pt-icon icon="upload" [size]="20" />
              <span>{{ busy() ? 'Reading ' + fileName() + '…' : 'Choose a .zip file' }}</span>
              <input type="file" accept=".zip,application/zip" class="sr-only" [disabled]="busy()" (change)="onFile($event)" />
            </label>
          </section>
        }
        @case ('unsupported') {
          <section class="card card--pad stack" style="gap: 6px; max-width: 720px">
            <h2 class="card__title">bim-read can’t read {{ store.analysis()?.source }} yet</h2>
            <p class="fs-14" style="margin: 0">Only Qlik Sense exports are read so far. The agent still reads the source during Pre-check and reports what it finds in the Pipeline chat.</p>
          </section>
        }
        @default {
          <section class="card card--pad stack" style="gap: 10px; max-width: 720px">
            <h2 class="card__title">Add the {{ store.analysis()?.source ?? 'source' }} app export</h2>
            <p class="fs-14" style="margin: 0">Upload {{ input() }}. BI Migrator reads it on this computer to show what’s in the app, how hard it is, and what you can leave out. The app itself isn’t touched.</p>
            <label class="drop" [class.drop--busy]="busy()">
              <pt-icon icon="upload" [size]="20" />
              <span>{{ busy() ? 'Reading ' + fileName() + '…' : 'Choose a .zip file' }}</span>
              <input type="file" accept=".zip,application/zip" class="sr-only" [disabled]="busy()" (change)="onFile($event)" />
            </label>
            <p class="fs-12 muted" style="margin: 0">Make one with <span class="mono">qlik app unbuild --app &lt;id&gt; --dir export</span> (Qlik Cloud) or <span class="mono">corectl unbuild</span> (Qlik Sense Enterprise), then zip the folder.</p>
          </section>
        }
      }
    </div>
  `,
  styles: `
    .drop { display: flex; align-items: center; gap: 10px; padding: 16px; border: 2px dashed var(--grey-300); border-radius: 12px; cursor: pointer; font-weight: 600; }
    .drop:hover, .drop:focus-within { border-color: var(--brand); background: var(--blue-50); }
    .drop--busy { cursor: progress; opacity: 0.8; }
  `,
})
export class SourceUpload {
  protected readonly store = inject(MigrationStore);
  private readonly notify = inject(Notify);
  protected readonly busy = signal(false);
  protected readonly fileName = signal('');

  protected input(): string {
    return this.store.analysis()?.input?.replace(/`/g, '') ?? 'a .zip of the app’s export folder';
  }

  async tryAgain(): Promise<void> {
    try {
      await this.store.rereadSource();
    } catch (err) {
      this.notify.error('Couldn’t read it again', err);
    }
  }

  async onFile(e: Event): Promise<void> {
    const el = e.target as HTMLInputElement;
    const file = el.files?.[0];
    el.value = '';
    if (!file) return;
    if (!/\.zip$/i.test(file.name)) {
      this.notify.info('Choose a .zip file', 'Zip the export folder first, then upload the .zip.');
      return;
    }
    this.fileName.set(file.name);
    this.busy.set(true);
    try {
      await this.store.uploadSource(file);
      this.notify.success(`Read “${this.store.analysis()?.app}”`, 'Analysis and Scope now show what’s in it.');
    } catch (err) {
      this.notify.error('Couldn’t read that file', err);
    } finally {
      this.busy.set(false);
    }
  }
}
