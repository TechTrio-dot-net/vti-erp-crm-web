import { describe, expect, it } from 'vitest';
import { NAV, defaultMenuPermissions, hasMenuSettings, visibleGroups } from '../src/lib/nav';
import { NAV_PAGES, navSlug } from '../src/lib/navPages';
import { isPathEnabled } from '../src/lib/modules';
import { PERMISSIONS } from '../src/server/lib/erpPermissions';

const hrefs = (groups: ReturnType<typeof visibleGroups>) => groups.flatMap((g) => g.items.map((i) => i.href));

describe('Sidebar menu permissions', () => {
  it('gives every sidebar page a checkbox in Roles & Permissions', () => {
    for (const item of NAV.flatMap((g) => g.items)) {
      // Shown to every staff member, so it has no checkbox (unless that decides what the page holds)
      if (item.always && !item.contentGrant) continue;
      if (item.permission) {
        for (const slug of [item.permission].flat()) expect(PERMISSIONS, item.href).toHaveProperty([slug]);
      } else {
        expect(PERMISSIONS, item.href).toHaveProperty([navSlug(item.href)]);
      }
    }
    // …and lists no page the sidebar does not have
    const unlisted = new Set(NAV.flatMap((g) => g.items.filter((i) => !i.permission && (!i.always || i.contentGrant)).map((i) => i.href)));
    for (const [href] of NAV_PAGES) expect(unlisted.has(href), href).toBe(true);
    expect(new Set(NAV_PAGES.map(([href]) => navSlug(href))).size).toBe(NAV_PAGES.length);
  });

  it('follows the ticked menu once one has been saved for the role', () => {
    const held = ['quotations.view', navSlug('/crm/leads'), navSlug('/tasks')];
    const can = (p: string | string[]) => [p].flat().some((s) => held.includes(s));
    expect(hasMenuSettings('HR', held)).toBe(true);
    // …plus everyone's own attendance, leave page and task board
    expect(hrefs(visibleGroups('HR', can, true))).toEqual(['/attendance', '/leave', '/quotations', '/crm/leads', '/tasks']);
  });

  it('keeps the built-in menu until then, and pre-ticks it', () => {
    expect(hasMenuSettings('HR', ['dashboard.view'])).toBe(false);
    expect(hasMenuSettings('SUPER_ADMIN', [navSlug('/tasks')])).toBe(false);
    const defaults = defaultMenuPermissions('HR', []);
    expect(defaults).toContain(navSlug('/hr/salaries'));
    expect(defaults).toContain(navSlug('/dashboard'));
    expect(defaults).not.toContain(navSlug('/crm/leads'));
  });

  it('hides switched-off modules for every role, keeps Attendance on its own, and keeps their menu ticks', () => {
    const all = () => true;
    const groups = visibleGroups('SUPER_ADMIN', all, false);
    const shown = hrefs(groups);
    for (const off of ['/team', '/production/manage', '/production/admin', '/content-calendar', '/ads', '/marketing']) {
      expect(shown, off).not.toContain(off);
      expect(isPathEnabled(off)).toBe(false);
      expect(isPathEnabled(`${off}/x`)).toBe(false);
    }
    expect(groups.map((g) => g.section)).not.toContain('Production');
    expect(groups.map((g) => g.section)).not.toContain('Marketing');
    expect(groups.find((g) => g.section === 'Overview')!.items.map((i) => i.label)).toEqual(['AI Assistant', 'Reports', 'Search', 'Notifications']);
    const attendance = groups.find((g) => g.section === 'Attendance')!;
    expect(attendance.standalone).toBe(true);
    expect(attendance.items.map((i) => i.href)).toEqual(['/attendance']);
    // Everything else stays reachable
    for (const on of ['/production', '/attendance', '/production/tasks/1', '/tasks', '/reports', '/admin', '/advertising']) expect(isPathEnabled(on), on).toBe(true);
    // Production staff keep their task dashboard
    expect(hrefs(visibleGroups('VIDEO_EDITOR', all, false))).toContain('/production');
    // Pre-ticks still include the switched-off pages, so turning one back on restores it as it was
    expect(defaultMenuPermissions('MARKETING', [])).toContain(navSlug('/marketing'));
    expect(defaultMenuPermissions('SUPER_ADMIN', [])).toContain(navSlug('/team'));
  });
});
