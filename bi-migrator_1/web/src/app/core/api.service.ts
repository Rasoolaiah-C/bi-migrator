import { HttpClient, HttpErrorResponse, HttpInterceptorFn } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { firstValueFrom, timeout } from 'rxjs';

/**
 * The BI Migrator backend (FastAPI, `server/`). In development `npm start` proxies /api to it
 * (proxy.conf.json); in the desktop build FastAPI serves this app, so /api is the same origin.
 *
 * When the backend isn't running, `online()` is false and the stores keep their sample data and
 * work in memory, as before there was a backend.
 */

export interface Health { status: string; version: string; agent: 'claude' | 'dry-run'; skills: boolean }

/** Header the backend requires on every change, so other web pages can't post to it. */
export const bimClientHeader: HttpInterceptorFn = (req, next) =>
  req.url.startsWith('/api/') ? next(req.clone({ setHeaders: { 'X-BIM-Client': 'web' } })) : next(req);

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function messageOf(e: unknown): ApiError {
  if (!(e instanceof HttpErrorResponse)) return new ApiError(0, e instanceof Error ? e.message : 'Something went wrong.');
  if (e.status === 0) return new ApiError(0, 'The BI Migrator backend isn’t answering.');
  const d = e.error?.detail;
  // FastAPI: a string, or a list of validation errors ("Value error, …").
  const text = typeof d === 'string' ? d
    : Array.isArray(d) ? d.map((x: { msg?: string }) => (x.msg ?? '').replace(/^Value error, /, '')).filter(Boolean).join(' ')
    : e.message;
  return new ApiError(e.status, text || `Request failed (${e.status}).`);
}

@Injectable({ providedIn: 'root' })
export class Api {
  private readonly http = inject(HttpClient);

  /** null while the first check is running. */
  readonly online = signal<boolean | null>(null);
  readonly health = signal<Health | null>(null);
  private readonly ready: Promise<boolean> = this.ping();

  /** Resolves once we know whether the backend is there. */
  whenReady(): Promise<boolean> {
    return this.ready;
  }

  async ping(): Promise<boolean> {
    try {
      const h = await firstValueFrom(this.http.get<Health>('/api/system/health').pipe(timeout(4000)));
      this.health.set(h);
      this.online.set(h?.status === 'ok');
    } catch {
      this.online.set(false);
    }
    return !!this.online();
  }

  private async call<T>(req: () => import('rxjs').Observable<T>): Promise<T> {
    try {
      return await firstValueFrom(req());
    } catch (e) {
      throw messageOf(e);
    }
  }

  get<T>(path: string, params?: Record<string, string | number | boolean>): Promise<T> {
    return this.call(() => this.http.get<T>(`/api${path}`, { params }));
  }
  post<T>(path: string, body: unknown = {}): Promise<T> {
    return this.call(() => this.http.post<T>(`/api${path}`, body));
  }
  put<T>(path: string, body: unknown): Promise<T> {
    return this.call(() => this.http.put<T>(`/api${path}`, body));
  }
  patch<T>(path: string, body: unknown): Promise<T> {
    return this.call(() => this.http.patch<T>(`/api${path}`, body));
  }
  /** A file as the raw request body (the backend reads .zip uploads this way). */
  upload<T>(path: string, file: Blob, name: string): Promise<T> {
    return this.call(() => this.http.put<T>(`/api${path}`, file, {
      headers: { 'Content-Type': 'application/zip', 'X-Filename': encodeURIComponent(name) },
    }));
  }
  delete(path: string): Promise<void> {
    return this.call(() => this.http.delete<void>(`/api${path}`));
  }
}

/** "just now", "5m ago", "3h ago", "yesterday", "Nov 21": the style the sample data uses. */
export function relativeWhen(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '—';
  const t = new Date(iso).getTime();
  const min = Math.round((now - t) / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  if (min < 60 * 24) return `${Math.round(min / 60)}h ago`;
  if (min < 60 * 48) return 'yesterday';
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
