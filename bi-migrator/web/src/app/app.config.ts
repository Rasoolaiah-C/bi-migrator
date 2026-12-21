import { provideHttpClient, withFetch, withInterceptors } from '@angular/common/http';
import { ApplicationConfig, provideBrowserGlobalErrorListeners } from '@angular/core';
import { provideRouter, withComponentInputBinding, withInMemoryScrolling } from '@angular/router';
import { providePrimeNG } from 'primeng/config';
import { MessageService } from 'primeng/api';
import { definePreset } from '@primeuix/themes';
import Aura from '@primeuix/themes/aura';

import { routes } from './app.routes';
import { bimClientHeader } from './core/api.service';

/** PrimeNG's Aura theme with PalTech's indigo ramp as the primary colour (500 = brand #5353EF). */
const PalTechPreset = definePreset(Aura, {
  semantic: {
    primary: {
      50: '#f7f7ff', 100: '#ececfe', 200: '#d9d9fd', 300: '#c3c3fb', 400: '#9b9bf7',
      500: '#5353ef', 600: '#3a3ac8', 700: '#2b2b9a', 800: '#1c1c6b', 900: '#12124a', 950: '#0c0c33',
    },
  },
});

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideHttpClient(withFetch(), withInterceptors([bimClientHeader])),
    provideRouter(routes, withComponentInputBinding(), withInMemoryScrolling({ scrollPositionRestoration: 'top', anchorScrolling: 'enabled' })),
    providePrimeNG({
      theme: {
        preset: PalTechPreset,
        // Light only for now (dark theme is an open item). Layered so the app's CSS always wins.
        options: { darkModeSelector: '.app-dark', cssLayer: { name: 'primeng' } },
      },
    }),
    MessageService,
  ],
};
