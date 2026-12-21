import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { PtIcon } from '../../ui/icon';
import { MigrationStore } from '../../core/migration.store';
import { Notify } from '../../core/notify.service';
import { SOURCE_UPLOADS } from '../../core/source-uploads';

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
            <p class="fs-12 muted" style="margin: 0">Or upload the app’s .qvf or export below instead.</p>
            <label class="drop" [class.drop--busy]="busy()">
              <pt-icon icon="upload" [size]="20" />
              <span>{{ busy() ? 'Reading ' + fileName() + '…' : chooseLabel() }}</span>
              <input type="file" [attr.accept]="accept()" class="sr-only" [disabled]="busy()" (change)="onFile($event)" />
            </label>
          </section>
        }
        @case ('unsupported') {
          <section class="card card--pad stack" style="gap: 6px; max-width: 720px">
            <h2 class="card__title">{{ store.analysis()?.source }} can’t be uploaded yet</h2>
            <p class="fs-14" style="margin: 0">Pick its report from a connection instead. The agent reads the source during Pre-check and reports what it finds in the Pipeline chat.</p>
          </section>
        }
        @case ('uploaded') {
          <section class="card card--pad stack" style="gap: 10px; max-width: 720px">
            <h2 class="card__title">Uploaded “{{ store.analysis()?.upload }}”</h2>
            <p class="fs-14" style="margin: 0">{{ store.analysis()?.fileCount }} file(s) from {{ store.analysis()?.source }}. The agent reads them in Pre-check and reports what’s in the report, how hard it is and what can’t be carried over in the Pipeline chat. Analysis and Scope fill in from a bim-read reader, which only Qlik Sense has so far.</p>
            @for (n of store.analysis()?.notes ?? []; track n) {
              <p class="fs-14" style="margin: 0"><pt-icon icon="info" [size]="14" /> {{ n }}</p>
            }
            <details>
              <summary class="fs-12">Files</summary>
              <ul class="fs-12 mono" style="margin: 6px 0 0; padding-left: 18px">
                @for (f of store.analysis()?.files ?? []; track f) { <li>{{ f }}</li> }
              </ul>
            </details>
            <label class="drop" [class.drop--busy]="busy()">
              <pt-icon icon="upload" [size]="20" />
              <span>{{ busy() ? 'Checking ' + fileName() + '…' : 'Replace it: ' + chooseLabel().toLowerCase() }}</span>
              <input type="file" [attr.accept]="accept()" class="sr-only" [disabled]="busy()" (change)="onFile($event)" />
            </label>
          </section>
        }
        @default {
          <section class="card card--pad stack" style="gap: 10px; max-width: 720px">
            <h2 class="card__title">Add the {{ store.analysis()?.source ?? 'source' }} {{ isQlik() ? 'app export' : 'files' }}</h2>
            @if (isQlik()) {
              <p class="fs-14" style="margin: 0">Upload {{ input() }}. BI Migrator reads it on this computer to show what’s in the app, how hard it is, and what you can leave out. The app itself isn’t touched.</p>
            } @else {
              <p class="fs-14" style="margin: 0">Upload {{ input() }}. It stays on this computer; packed files are unpacked here and the agent reads them in Pre-check. The source itself isn’t touched.</p>
            }
            <label class="drop" [class.drop--busy]="busy()">
              <pt-icon icon="upload" [size]="20" />
              <span>{{ busy() ? 'Reading ' + fileName() + '…' : chooseLabel() }}</span>
              <input type="file" [attr.accept]="accept()" class="sr-only" [disabled]="busy()" (change)="onFile($event)" />
            </label>
            @if (isQlik()) {
              <p class="fs-12 muted" style="margin: 0">A .qvf is read as it is. Or make an export with <span class="mono">qlik app unbuild --app &lt;id&gt; --dir export</span> (Qlik Cloud) or <span class="mono">corectl unbuild</span> (Qlik Sense Enterprise), then zip the folder.</p>
            } @else if (store.analysis()?.help) {
              <p class="fs-12 muted" style="margin: 0">{{ store.analysis()?.help }}</p>
            }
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
    return this.store.analysis()?.input?.replace(/`/g, '') ?? 'the app’s .qvf, or a .zip of its export folder';
  }

  protected isQlik(): boolean {
    return (this.store.job()?.sourceTool ?? 'ql') === 'ql';
  }

  /** The files this source takes (ATA's list): from the backend, else the web's copy of it. */
  protected accept(): string {
    return this.store.analysis()?.accept ?? SOURCE_UPLOADS[this.store.job()?.sourceTool ?? 'ql']?.accept ?? '.zip';
  }

  protected chooseLabel(): string {
    return `Choose a ${this.accept().split(',').join(', ')} file`;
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
    const exts = this.accept().split(',');
    if (!exts.some((x) => file.name.toLowerCase().endsWith(x))) {
      this.notify.info(this.chooseLabel(), `Upload ${this.input()}.`);
      return;
    }
    this.fileName.set(file.name);
    this.busy.set(true);
    try {
      await this.store.uploadSource(file);
      const a = this.store.analysis();
      if (a?.available) this.notify.success(`Read “${a.app}”`, 'Analysis and Scope now show what’s in it.');
      else this.notify.success(`Added “${a?.upload ?? file.name}”`, 'The agent reads it in Pre-check.');
    } catch (err) {
      this.notify.error('Couldn’t read that file', err);
    } finally {
      this.busy.set(false);
    }
  }
}
