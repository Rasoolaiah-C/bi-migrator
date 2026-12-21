import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { Router, RouterOutlet } from '@angular/router';
import { Toast } from 'primeng/toast';
import { Rail } from './ui/rail';

@Component({
  selector: 'app-root',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterOutlet, Rail, Toast],
  host: { '(document:keydown)': 'onKey($event)' },
  template: `
    <a class="skip" href="#main">Skip to content</a>
    <div class="shell">
      <app-rail class="shell__rail" />
      <main id="main" class="shell__main" tabindex="-1"><router-outlet /></main>
    </div>
    <p-toast position="bottom-right" />
  `,
  styles: `
    .shell { min-height: 100vh; display: flex; align-items: stretch; background: var(--bg-app); color: var(--fg-1); font-size: 14px; line-height: 20px; }
    .shell__rail { flex: 0 0 248px; }
    .shell__main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; outline: none; }
    .skip { position: absolute; left: -9999px; top: 8px; z-index: 10; background: #fff; padding: 8px 12px; border-radius: 8px; }
    .skip:focus { left: 8px; }
    @media (max-width: 900px) {
      .shell { flex-direction: column; }
      .shell__rail { flex: none; }
    }
  `,
})
export class App {
  private readonly router = inject(Router);

  /** Ctrl K / ⌘K jumps to the search box on the Overview. */
  protected async onKey(e: KeyboardEvent): Promise<void> {
    if (e.key.toLowerCase() !== 'k' || !(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    let box = document.getElementById('global-search');
    if (!box) {
      await this.router.navigateByUrl('/');
      box = await new Promise<HTMLElement | null>((r) => requestAnimationFrame(() => r(document.getElementById('global-search'))));
    }
    box?.focus();
  }
}
