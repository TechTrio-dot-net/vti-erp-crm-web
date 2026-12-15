import { describe, expect, it } from 'vitest';
import { NAV, defaultMenuPermissions, hasMenuSettings, visibleGroups } from '../src/lib/nav';
import { NAV_PAGES, navSlug } from '../src/lib/navPages';
import { PERMISSIONS } from '../src/server/lib/erpPermissions';

const hrefs = (groups: ReturnType<typeof visibleGroups>) => groups.flatMap((g) => g.items.map((i) => i.href));

describe('Sidebar menu permissions', () => {
  it('gives every sidebar page a checkbox in Roles & Permissions', () => {
    for (const item of NAV.flatMap((g) => g.items)) {
      // Shown to every staff member, so it has no checkbox
      if (item.always) continue;
      if (item.permission) {
        for (const slug of [item.permission].flat()) expect(PERMISSIONS, item.href).toHaveProperty([slug]);
      } else {
        expect(PERMISSIONS, item.href).toHaveProperty([navSlug(item.href)]);
      }
    }
    // …and lists no page the sidebar does not have
    const unlisted = new Set(NAV.flatMap((g) => g.items.filter((i) => !i.permission && !i.always).map((i) => i.href)));
    for (const [href] of NAV_PAGES) expect(unlisted.has(href), href).toBe(true);
    expect(new Set(NAV_PAGES.map(([href]) => navSlug(href))).size).toBe(NAV_PAGES.length);
  });

  it('follows the ticked menu once one has been saved for the role', () => {
    const held = ['quotations.view', navSlug('/crm/leads'), navSlug('/tasks')];
    const can = (p: string | string[]) => [p].flat().some((s) => held.includes(s));
    expect(hasMenuSettings('HR', held)).toBe(true);
    // …plus everyone's own leave page and task board
    expect(hrefs(visibleGroups('HR', can, true))).toEqual(['/leave', '/quotations', '/crm/leads', '/tasks', '/my-tasks']);
  });

  it('keeps the built-in menu until then, and pre-ticks it', () => {
    expect(hasMenuSettings('HR', ['dashboard.view'])).toBe(false);
    expect(hasMenuSettings('SUPER_ADMIN', [navSlug('/tasks')])).toBe(false);
    const defaults = defaultMenuPermissions('HR', []);
    expect(defaults).toContain(navSlug('/hr/salaries'));
    expect(defaults).toContain(navSlug('/dashboard'));
    expect(defaults).not.toContain(navSlug('/crm/leads'));
  });
});
