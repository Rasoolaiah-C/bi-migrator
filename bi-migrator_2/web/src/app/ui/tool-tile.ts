import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { PtIcon } from './icon';
import { TOOLS, ToolId } from '../core/tools';

/** Two-letter tile standing in for a BI tool's logo. */
@Component({
  selector: 'pt-tool-tile',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { style: 'display:inline-flex;flex:none' },
  template: `<span class="tile" [attr.title]="tool().name" [attr.aria-label]="label() ? tool().name : null" [attr.role]="label() ? 'img' : null"
    [style.width.px]="size()" [style.height.px]="size()" [style.border-radius.px]="size() >= 40 ? 10 : 8"
    [style.font-size.px]="size() >= 40 ? 13 : size() >= 36 ? 12 : 11"
    [style.background]="tool().bg" [style.color]="tool().fg">{{ tool().code }}</span>`,
  styles: `.tile { display: inline-flex; align-items: center; justify-content: center; font-weight: 800; }`,
})
export class PtToolTile {
  readonly tool$ = input.required<ToolId>({ alias: 'tool' });
  readonly size = input(30);
  /** Announce the tool name to screen readers (off when the name is printed next to it). */
  readonly label = input(false);
  protected readonly tool = computed(() => TOOLS[this.tool$()]);
}

/** Source tile → target tile. */
@Component({
  selector: 'pt-route-pair',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [PtToolTile, PtIcon],
  host: { style: 'display:inline-flex;align-items:center;gap:6px;flex:none' },
  template: `<pt-tool-tile [tool]="from()" [size]="size()" [label]="label()" />
    <pt-icon icon="arrow-right" [size]="size() >= 40 ? 18 : 14" [style.color]="size() >= 40 ? 'var(--brand)' : 'var(--grey-700)'" />
    <pt-tool-tile [tool]="to()" [size]="size()" [label]="label()" />`,
})
export class PtRoutePair {
  readonly from = input.required<ToolId>();
  readonly to = input.required<ToolId>();
  readonly size = input(30);
  readonly label = input(true);
}
