import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db/index';
import { leadImports, leadSources, leads, type LeadSourceConfig } from '../db/schema';
import { background } from '../lib/background';
import { STAGES } from '../../lib/crm';
import { columnLetter, hasServiceAccount, listSheetTabs, parseSheetUrl, quoteTab, readTabValues, writeCells } from './googleSheets';
import { mapLeadFields } from './leadSources';

/**
 * Writes a lead's status back to the Google Sheet row it came from, in the row's `lead_status` column
 * (Meta lead sheets have one; a sheet without it gets the column added after its last header).
 *
 * Needs the Google service account (GOOGLE_SERVICE_ACCOUNT_EMAIL / GOOGLE_PRIVATE_KEY) with the sheet
 * shared to it as Editor; a sheet read through its public link can't be written to. Only rows with an
 * id column (id / lead_id / leadgen_id) are written: a row without one is recognised by a fingerprint
 * of its whole contents, so changing a cell would make the next sync take it for a new lead.
 */

const STATUS_HEADER = 'lead_status';

/**
 * The status the CRM shows: the BDM's status label, or else the stage it has reached. A lost lead
 * also carries its reason ("Lost - Chose competitor"); only the latest one, as the lead keeps only that.
 */
export function leadStatusText(lead: { stage: string; statusLabel: string | null; lostReason?: string | null }): string {
  const status = lead.statusLabel?.trim() || (STAGES.find((s) => s.key === lead.stage)?.label ?? lead.stage);
  const reason = lead.stage === 'LOST' ? lead.lostReason?.trim() : '';
  return reason && reason.toLowerCase() !== status.toLowerCase() ? `${status} - ${reason}` : status;
}

const normalize = (key: string) => key.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

/** Rows written per tab, for the caller (and tests) */
export interface SheetStatusResult {
  written: number;
  skipped?: string;
}

/** Writes the lead's current status to every sheet row it was imported from */
export async function pushLeadStatusToSheet(leadId: string): Promise<SheetStatusResult> {
  if (!hasServiceAccount()) return { written: 0, skipped: 'No Google service account is configured' };
  const [lead] = await db.select({ stage: leads.stage, statusLabel: leads.statusLabel, lostReason: leads.lostReason }).from(leads).where(eq(leads.id, leadId)).limit(1);
  if (!lead) return { written: 0, skipped: 'Lead not found' };

  const rows = await db
    .select({ externalId: leadImports.externalId, sourceId: leadSources.id, config: leadSources.config })
    .from(leadImports)
    .innerJoin(leadSources, eq(leadSources.id, leadImports.sourceId))
    .where(and(eq(leadImports.leadId, leadId), eq(leadSources.type, 'google_sheet'), inArray(leadImports.status, ['imported', 'duplicate'])));
  // Fingerprinted rows (no id column) are left alone, see above
  const bySource = new Map<string, { config: LeadSourceConfig; ids: Set<string> }>();
  for (const r of rows) {
    if (r.externalId.startsWith('row:')) continue;
    const entry = bySource.get(r.sourceId) ?? { config: r.config, ids: new Set<string>() };
    entry.ids.add(r.externalId);
    bySource.set(r.sourceId, entry);
  }
  if (!bySource.size) return { written: 0, skipped: 'Not from a Google Sheet row with an id' };

  const status = leadStatusText(lead);
  let written = 0;
  for (const { config, ids } of bySource.values()) {
    if (!config.sheetUrl) continue;
    written += await writeStatus(config, ids, status);
  }
  return { written };
}

/** Finds the rows of these ids in the source's tabs and writes the status into their lead_status cell */
async function writeStatus(config: LeadSourceConfig, ids: Set<string>, status: string): Promise<number> {
  const { spreadsheetId, gid } = parseSheetUrl(config.sheetUrl!);
  const allTabs = await listSheetTabs(config.sheetUrl!);
  // The tabs the source reads: the ticked ones, or the one its link / name points at, or the first
  const tabs = config.sheetTabs?.length
    ? config.sheetTabs.map((t) => allTabs.find((a) => a.gid === t.gid)).filter((t): t is (typeof allTabs)[number] => !!t)
    : [allTabs.find((t) => (config.sheetName ? t.title === config.sheetName : t.gid === gid)) ?? allTabs[0]].filter(Boolean);

  let written = 0;
  const remaining = new Set(ids);
  for (const tab of tabs) {
    if (!remaining.size) break;
    const { values, firstRow } = await readTabValues(spreadsheetId, tab.title);
    if (values.length < 2) continue;
    const headers = values[0].map((h) => (h ?? '').trim());
    let statusCol = headers.findIndex((h) => normalize(h) === STATUS_HEADER);
    const cells: Record<string, string> = {};
    for (let i = 1; i < values.length; i++) {
      // The same id the import gave the row
      const raw = Object.fromEntries(headers.map((h, c) => [h || `column_${c + 1}`, (values[i][c] ?? '').trim()]));
      const id = mapLeadFields(raw).externalId;
      if (!id || !remaining.has(id)) continue;
      if (statusCol < 0) {
        statusCol = headers.length;
        cells[`${quoteTab(tab.title)}!${columnLetter(statusCol)}${firstRow}`] = STATUS_HEADER;
      }
      cells[`${quoteTab(tab.title)}!${columnLetter(statusCol)}${firstRow + i}`] = status;
      remaining.delete(id);
      written++;
    }
    await writeCells(spreadsheetId, cells);
  }
  return written;
}

/** After a status change: write it to the sheet once the response is sent; a failure is logged, never shown */
export function syncLeadStatusLater(leadId: string): void {
  if (!hasServiceAccount()) return;
  void background(pushLeadStatusToSheet(leadId), 'Google Sheet: lead status');
}
