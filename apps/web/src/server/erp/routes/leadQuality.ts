import { Router } from 'express';
import { desc, eq } from 'drizzle-orm';
import { db } from '../../db/index';
import { LEAD_QUALITIES, leadQualityHistory, leads, users, type LeadQuality } from '../../db/schema';
import { CRM_ADMIN_ROLES } from '../../lib/crm';
import { isUuid } from '../../lib/http';
import { logActivity } from '../activity';
import { erpUser, type ErpUser } from '../context';
import { ValidationError, authorize, notFound } from '../errors';

/**
 * Lead quality (Hot / Medium / Cold), at /api/v1/leads/:id/quality. Kept apart from the lead's lifecycle
 * stage. Anyone with leads.quality.update may change it on their own leads; admins (company-wide report
 * access, or a CRM admin role) on any lead. Every change, with its remarks, goes to lead_quality_history.
 */
const router = Router();

const isAdmin = (user: ErpUser) => user.can('business_report.view_all') || CRM_ADMIN_ROLES.includes(user.role.slug);

async function findLead(id: string) {
  const [lead] = isUuid(id)
    ? await db.select({ id: leads.id, assignedTo: leads.assignedTo, quality: leads.leadQuality, companyName: leads.companyName }).from(leads).where(eq(leads.id, id)).limit(1)
    : [];
  if (!lead) throw notFound('Lead');
  return lead;
}

/** Whoever may see a lead's quality: its BDM and admins (no new access for coordination or other roles) */
const canView = (user: ErpUser, lead: { assignedTo: string | null }) => isAdmin(user) || lead.assignedTo === user.id;

router.get('/:id/quality', async (req, res) => {
  const user = erpUser(req);
  const lead = await findLead(req.params.id as string);
  authorize(canView(user, lead));
  const history = await db
    .select({
      id: leadQualityHistory.id,
      old_quality: leadQualityHistory.oldQuality,
      new_quality: leadQualityHistory.newQuality,
      remarks: leadQualityHistory.remarks,
      created_at: leadQualityHistory.createdAt,
      changed_by: users.name,
    })
    .from(leadQualityHistory)
    .leftJoin(users, eq(users.id, leadQualityHistory.changedBy))
    .where(eq(leadQualityHistory.leadId, lead.id))
    .orderBy(desc(leadQualityHistory.createdAt));
  res.json({
    data: {
      lead_id: lead.id,
      quality: lead.quality,
      can_update: user.can('leads.quality.update') && (isAdmin(user) || lead.assignedTo === user.id),
      history,
    },
  });
});

router.put('/:id/quality', async (req, res) => {
  const user = erpUser(req);
  const lead = await findLead(req.params.id as string);
  authorize(user.can('leads.quality.update') && (isAdmin(user) || lead.assignedTo === user.id));

  const raw = req.body?.quality;
  const quality = raw === null || raw === '' || raw === 'unclassified' ? null : raw;
  if (quality !== null && !LEAD_QUALITIES.includes(quality)) throw ValidationError.of({ quality: 'Choose Hot, Medium, Cold or unclassified.' });
  const remarks = typeof req.body?.remarks === 'string' ? req.body.remarks.trim().slice(0, 1000) || null : null;
  if (quality === lead.quality) {
    res.json({ data: { lead_id: lead.id, quality, changed: false } });
    return;
  }

  await db.transaction(async (tx) => {
    await tx
      .update(leads)
      .set({ leadQuality: quality as LeadQuality | null, leadQualityUpdatedAt: new Date(), leadQualityUpdatedBy: user.id })
      .where(eq(leads.id, lead.id));
    await tx.insert(leadQualityHistory).values({ leadId: lead.id, oldQuality: lead.quality, newQuality: quality, changedBy: user.id, remarks });
  });
  await logActivity(req, 'quality_changed', `Lead ${lead.companyName} quality ${lead.quality ?? 'unclassified'} → ${quality ?? 'unclassified'}`, { id: lead.id, type: 'Lead' }, {
    from: lead.quality,
    to: quality,
  });
  res.json({ data: { lead_id: lead.id, quality, changed: true } });
});

export default router;
