import { inject } from '@angular/core';
import { NavigationEnd, Router } from '@angular/router';
import { filter, take } from 'rxjs';

/**
 * For query params that trigger something once (?new=1 opens a dialog): drop them from the
 * address bar so a reload doesn't trigger it again.
 *
 * If a navigation is still in progress, navigating now would cancel it, so wait for it to end.
 * In this zoneless app ngOnInit usually runs after NavigationEnd, so normally it clears at once.
 * Call from an injection context (a constructor or field initialiser).
 */
export function oneShotQueryParams(): () => void {
  const router = inject(Router);
  const clear = () => {
    const tree = router.parseUrl(router.url);
    if (!Object.keys(tree.queryParams).length) return;
    tree.queryParams = {};
    router.navigateByUrl(tree, { replaceUrl: true });
  };
  return () => {
    if (!router.currentNavigation()) {
      clear();
      return;
    }
    router.events.pipe(filter((e) => e instanceof NavigationEnd), take(1)).subscribe(clear);
  };
}
