import { Injectable, inject } from '@angular/core';
import { MessageService } from 'primeng/api';

/** Toasts. Actions that need the (not yet built) migration backend say so instead of pretending. */
@Injectable({ providedIn: 'root' })
export class Notify {
  private readonly messages = inject(MessageService);

  notConnected(action: string): void {
    this.messages.add({
      severity: 'info',
      summary: action,
      detail: 'This needs the migration backend, which isn’t connected in this build.',
      life: 4000,
    });
  }

  info(summary: string, detail?: string): void {
    this.messages.add({ severity: 'info', summary, detail, life: 4000 });
  }

  success(summary: string, detail?: string): void {
    this.messages.add({ severity: 'success', summary, detail, life: 3000 });
  }

  /** A request the backend refused or couldn't do. */
  error(summary: string, e: unknown): void {
    const detail = e instanceof Error ? e.message : String(e);
    this.messages.add({ severity: 'error', summary, detail, life: 6000 });
  }
}

/** Save text as a file in the browser. */
export function downloadText(filename: string, text: string, type = 'text/plain'): void {
  downloadBlob(filename, new Blob([text], { type }));
}

/** Save a blob (e.g. a .zip from the backend) as a file. */
export function downloadBlob(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
