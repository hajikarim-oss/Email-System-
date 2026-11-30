// ============================================================================
// PIE Layer 6 — Grounded Pitch Generator (L6 Email Writer)
// Implements the anti-fabrication contract:
//   1. Grounded in validated Gap & CapabilityProof from PostgreSQL (Replica 3).
//   2. Strict Category Gating (SUPER_MAP): only cites proof when category matches.
//   3. Numeric Whitelist: never hallucinates numbers outside approved metricRaw.
//   4. Role-Adaptive Framing: Founder/CEO (executive) vs CMO/Growth (tactical).
//   5. Deterministic Validation: passes Brain validator.ts before emission.
// ============================================================================

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { db } from '../../../db';
import { validateEmailDraft } from '../validator';

// Load canonical Indian & Global Enterprise Registry (enterprise_domains.json)
let ENTERPRISE_DOMAINS_SET: Set<string> | null = null;
let ENTERPRISE_NAMES_SET: Set<string> | null = null;

function loadEnterpriseRegistry(): { domains: Set<string>; names: Set<string> } {
  if (ENTERPRISE_DOMAINS_SET && ENTERPRISE_NAMES_SET) {
    return { domains: ENTERPRISE_DOMAINS_SET, names: ENTERPRISE_NAMES_SET };
  }
  const domains = new Set<string>();
  const names = new Set<string>();
  try {
    const candidates = [
      path.resolve(process.cwd(), 'server/automation/brain/pie/enterprise_domains.json'),
      path.resolve(process.cwd(), '../server/automation/brain/pie/enterprise_domains.json'),
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
        for (const d of parsed.domains || []) domains.add(String(d).toLowerCase().trim());
        for (const n of parsed.brandNames || []) names.add(String(n).toLowerCase().trim());
        break;
      }
    }
  } catch {}
  ENTERPRISE_DOMAINS_SET = domains;
  ENTERPRISE_NAMES_SET = names;
  return { domains, names };
}

export function isEnterpriseBrand(brandRow?: any, emailDomain?: string, companyName?: string): boolean {
  const tier = String(brandRow?.tier || '').toUpperCase();
  if (tier === 'LARGE' || tier === 'ENTERPRISE') return true;
  const { domains, names } = loadEnterpriseRegistry();
  const dom = String(brandRow?.domain || emailDomain || '').toLowerCase().trim();
  if (dom && domains.has(dom)) return true;
  const rawName = String(brandRow?.name || companyName || '').toLowerCase().trim();
  const cleanName = rawName.replace(/\b(pvt|private|ltd|limited|india|inc|corp|llp|co)\b\.?/gi, '').replace(/\s+/g, ' ').trim();
  if ((rawName && names.has(rawName)) || (cleanName && names.has(cleanName))) return true;
  return false;
}

const SUPER_MAP: Record<string, string[]> = {
  luggage_travel: ['luggage_travel', 'travel'],
  food_beverages: ['food_beverages', 'fmcg'],
  fashion_apparel: ['fashion_apparel', 'apparel', 'fashion'],
  beauty_personal_care: ['beauty_personal_care', 'personal_care', 'cosmetics'],
  fitness_wellness: ['fitness_wellness', 'wellness', 'health'],
  healthcare_pharma: ['healthcare_pharma', 'health', 'pharma'],
  consumer_tech: ['consumer_tech', 'tech', 'electronics'],
  ecommerce_retail: ['ecommerce_retail', 'retail'],
  jewelry_accessories: ['jewelry_accessories', 'accessories'],
  general_b2c: ['general_b2c'],
};

function isCategoryCompatible(brandCat?: string | null, proofCat?: string | null): boolean {
  if (!brandCat || !proofCat) return false;
  const b = brandCat.trim().toLowerCase();
  const p = proofCat.trim().toLowerCase();
  if (b === p) return true;
  for (const cluster of Object.values(SUPER_MAP)) {
    if (cluster.includes(b) && cluster.includes(p)) return true;
  }
  return false;
}

// Human-readable category label for the "...brands like X" framing.
const CATEGORY_LABEL: Record<string, string> = {
  food_beverages: 'food and beverage',
  beauty_personal_care: 'personal care',
  consumer_tech: 'consumer tech',
  fashion_apparel: 'fashion',
  fitness_wellness: 'wellness',
  healthcare_pharma: 'healthcare',
  ecommerce_retail: 'retail',
  jewelry_accessories: 'jewellery',
  luggage_travel: 'travel',
  general_b2c: 'consumer',
};
const categoryLabelFor = (key?: string | null): string => (key && CATEGORY_LABEL[key]) || 'consumer';

// Category-specific pain framing (truthful, no fabricated specifics). The copy is
// dynamic per lead: category drives the opener + framing, designation drives the
// bullets + CTA below.
const CATEGORY_OPENER: Record<string, string> = {
  food_beverages: `Winning a new food and beverage buyer is hard when your content tastes like an ad, not a recommendation.`,
  beauty_personal_care: `In personal care, people buy what they trust, and that trust is built by voices that look and sound like them.`,
  consumer_tech: `In consumer tech, the brand with the strongest native creator voice usually wins the consideration battle.`,
  fashion_apparel: `Fashion moves on what feels authentic, which rarely comes from a polished studio ad.`,
  fitness_wellness: `In wellness, buyers want proof from real people before they believe a claim.`,
  healthcare_pharma: `In healthcare, credibility comes from relatable, trustworthy voices, not louder advertising.`,
  ecommerce_retail: `Online, the brands that convert are the ones whose content feels like a recommendation, not an ad.`,
  general_b2c: `Reaching the right buyers is hard when your content sounds like an ad instead of a recommendation.`,
};
const painOpenerFor = (key?: string | null): string =>
  (key && CATEGORY_OPENER[key]) || CATEGORY_OPENER.general_b2c;

// Designation-aware value bullets. bullets[1] (proof) is replaced with grounded
// proof copy by the caller; the rest frame to how that persona buys.
type Persona = 'FOUNDER' | 'MARKETING' | 'GENERAL';
function personaBullets(persona: Persona): { label: string; text: string }[] {
  if (persona === 'FOUNDER') {
    return [
      { label: 'Regional reach that compounds', text: 'native creators in local languages across Tier 2 and 3 markets, so growth reaches beyond metros.' },
      { label: 'Proof before the pitch', text: '' },
      { label: 'One shoot, two jobs', text: 'the best creator videos repurposed into paid, so organic and performance feed each other.' },
    ];
  }
  if (persona === 'MARKETING') {
    return [
      { label: 'Lower blended CPV', text: 'high-velocity native creator assets that cut ad fatigue instead of refreshing the same hooks.' },
      { label: 'Proof before the pitch', text: '' },
      { label: 'Winners into paid', text: 'your best-performing creator cuts pushed into paid, so one shoot feeds both organic and performance.' },
    ];
  }
  return [
    { label: 'Creators who speak like the audience', text: 'native, regional creator content that reads like a recommendation, not an ad.' },
    { label: 'Proof before the pitch', text: '' },
    { label: 'Content that keeps working', text: 'your best creator videos repurposed into paid, so one shoot feeds both organic and performance.' },
  ];
}

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const TBM_OFFICIAL_SIGNATURE_HTML = `<div style="margin-top: 20px; font-family: Arial, Helvetica, sans-serif; font-size: 13.5px; color: #555555; line-height: 1.5;">
  <p style="margin: 0 0 2px 0; color: #666666; font-size: 13.5px;">Kind Regards,</p>
  <p style="margin: 0 0 2px 0; color: #666666; font-size: 13.5px;">Influencer Relations Team</p>
  <p style="margin: 0 0 2px 0; color: #666666; font-size: 13.5px;">Contact: <a href="tel:+919136852949" style="color: #1155cc; text-decoration: underline;">+91 9136852949</a></p>
  <p style="margin: 0 0 2px 0; color: #666666; font-size: 13.5px;">TheBoredMonkey</p>
  <p style="margin: 0 0 12px 0; color: #666666; font-size: 13.5px;">Website: <a href="https://www.theboredmonkey.com/" target="_blank" style="color: #1155cc; text-decoration: underline;">https://www.theboredmonkey.com/</a></p>
  <div style="margin-top: 8px;">
    <a href="https://www.theboredmonkey.com/" target="_blank" style="display: block; text-decoration: none; margin-bottom: 8px;">
      <img referrerpolicy="no-referrer" src="https://ci3.googleusercontent.com/mail-sig/AIorK4yodueS0TJvwOgcLdSfhmbwGCiLGM59x4KSMKgSGehDUu_WTpJpBePnKhA1bVnk-WyVGDPD32XEmmRF" width="175" alt="TheBoredMonkey Creations & Connections" style="display: block; border: 0; height: auto;" />
    </a>
    <img referrerpolicy="no-referrer" src="https://ci3.googleusercontent.com/mail-sig/AIorK4yht7X8br1K9tiI9YpjWY1Sg1ZD2BCFODhgKUeB3_U66VPxN0_6OTgPAJJu7lecH356Qyh6L-rkKMOY" width="340" alt="TheBoredMonkey Portfolio Showcase" style="display: block; border: 0; height: auto;" />
  </div>
</div>`;

// Plain text -> official TBM spaced paragraph HTML + Logo & 4-Panel Showcase Banner signature
const paraHtml = (plain: string): string =>
  plain
    .split(/\n\n+/)
    .map((seg) => `<p style="margin: 0 0 14px 0; font-family: Arial, Helvetica, sans-serif; font-size: 14px; line-height: 1.6; color: #222222;">${esc(seg).replace(/\n/g, '<br/>')}</p>`)
    .join('\n') +
  '\n' +
  TBM_OFFICIAL_SIGNATURE_HTML;

export type TMinusWindowDays = 30 | 45 | 60 | 75 | 90 | 120;

export interface TMinusMilestonePlan {
  demandWindowName: string;
  demandWindowStartDate: string;
  leadTimeTMinusDays: TMinusWindowDays;
  formula: string;
  outreachStartDate: string;
  expectedDealClosureDate: string;
  productionPrepStartDate: string;
  campaignLaunchDate: string;
}

/**
 * Dynamic T-minus-N Demand-Window & 4-Milestone Planner (Master Knowledge Base Section 3):
 * Formula: Outreach Start = Demand Window Start - T, where T in {30, 45, 60, 75, 90, 120}.
 * Separates Outreach Start, Expected Deal Closure, Production Preparation, and Campaign Launch.
 */
export function computeTMinusSchedule(opts: {
  demandWindowStartDate?: string;
  demandWindowName?: string;
  leadTimeDays?: number;
  campaignComplexity?: 'FESTIVE_MULTISERVICE' | 'REGIONAL_SEASONAL' | 'STANDARD_PLAYBOOK' | 'SINGLE_SKU_LAUNCH' | 'TOPICAL_EVENT';
} = {}): TMinusMilestonePlan {
  const validT: TMinusWindowDays[] = [30, 45, 60, 75, 90, 120];
  let tDays: TMinusWindowDays = 60;
  if (opts.leadTimeDays && validT.includes(opts.leadTimeDays as TMinusWindowDays)) {
    tDays = opts.leadTimeDays as TMinusWindowDays;
  } else if (opts.campaignComplexity === 'FESTIVE_MULTISERVICE') {
    tDays = 120;
  } else if (opts.campaignComplexity === 'REGIONAL_SEASONAL') {
    tDays = 75;
  } else if (opts.campaignComplexity === 'SINGLE_SKU_LAUNCH') {
    tDays = 45;
  } else if (opts.campaignComplexity === 'TOPICAL_EVENT') {
    tDays = 30;
  }

  const baseTarget = opts.demandWindowStartDate && /^\d{4}-\d{2}-\d{2}$/.test(opts.demandWindowStartDate)
    ? new Date(`${opts.demandWindowStartDate}T00:00:00Z`)
    : new Date(Date.now() + tDays * 86_400_000);

  const shiftDays = (d: Date, delta: number): string => {
    const copy = new Date(d.getTime());
    copy.setUTCDate(copy.getUTCDate() + delta);
    return copy.toISOString().slice(0, 10);
  };

  const demandStartIso = shiftDays(baseTarget, 0);
  const outreachStartIso = shiftDays(baseTarget, -tDays);
  const closureOffset = Math.round(tDays * 0.65);
  const prepOffset = Math.round(tDays * 0.4);

  return {
    demandWindowName: opts.demandWindowName || 'Target Brand Launch / Seasonal Demand Window',
    demandWindowStartDate: demandStartIso,
    leadTimeTMinusDays: tDays,
    formula: `Outreach Start (${outreachStartIso}) = Demand Window Start (${demandStartIso}) - T-${tDays} days`,
    outreachStartDate: outreachStartIso,
    expectedDealClosureDate: shiftDays(baseTarget, -closureOffset),
    productionPrepStartDate: shiftDays(baseTarget, -prepOffset),
    campaignLaunchDate: demandStartIso,
  };
}

export interface PitchContactInput {
  id?: string;
  email: string;
  firstName?: string;
  lastName?: string;
  company?: string;
  role?: string;
  brandId?: string;
}

export interface GeneratedPitchStep {
  stepNumber: number; // 1, 2, 3
  delayDays: number; // 0, 2, 3
  subject: string;
  body: string;
  bodyHtml?: string;
  valid: boolean;
  validationIssues: string[];
}

export interface PieLeadMergeFields {
  pie_source: 'GAP_DERIVED' | 'FAST_FALLBACK_ASSEMBLY' | 'HELD';
  pie_subject: string;
  pie_opening_hook: string;
  pie_playbook_body: string;
  pie_case_study: string;
  pie_cta: string;
  pie_followup_1: string;
  pie_followup_2: string;
  pie_hold_reasons?: string[];
}

export interface GeneratedPitchResult {
  contactEmail: string;
  contactName: string;
  companyName: string;
  role: string;
  subject: string;
  body: string;
  bodyHtml?: string;
  steps: GeneratedPitchStep[];
  hasGroundedThesis: boolean;
  pieSource: 'GAP_DERIVED' | 'FAST_FALLBACK_ASSEMBLY' | 'HELD';
  pieMergeFields: PieLeadMergeFields;
  benchmarkDim?: string;
  impliedProblem?: string;
  businessImpact?: string;
  citedProof?: {
    clientName: string;
    metricRaw: string;
    categoryKey: string;
  } | null;
  held?: boolean;          // routed to a human instead of drafted (guard tripped)
  holdReason?: string[];   // enterprise_tier | category_uncertain | data_inconsistency
  valid: boolean;
  validationIssues: string[];
}

/**
 * Generate a grounded, verified email pitch for a specific contact and brand.
 */
export async function generateGroundedPitchForContact(
  contact: PitchContactInput
): Promise<GeneratedPitchResult> {
  const firstName = (contact.firstName || '').trim() || 'there';
  const lastName = (contact.lastName || '').trim();
  const rawRole = (contact.role || '').trim();
  const rawCompany = (contact.company || '').trim() || 'your team';

  // 1. Resolve Brand from DB (Replica 3)
  let brandRow: any = null;
  if (contact.brandId) {
    const res = await db.query(
      `SELECT id, name, domain, "categoryKey", tier FROM "Brand" WHERE id = $1 LIMIT 1`,
      [contact.brandId]
    );
    brandRow = res.rows[0] || null;
  }

  if (!brandRow && contact.email.includes('@')) {
    const domain = contact.email.split('@')[1].toLowerCase().trim();
    if (!['gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com'].includes(domain)) {
      const res = await db.query(
        `SELECT id, name, domain, "categoryKey", tier FROM "Brand" WHERE LOWER(domain) = $1 LIMIT 1`,
        [domain]
      );
      brandRow = res.rows[0] || null;
    }
  }

  if (!brandRow && rawCompany && rawCompany !== 'your team') {
    const res = await db.query(
      `SELECT id, name, domain, "categoryKey", tier FROM "Brand" WHERE LOWER(name) = $1 LIMIT 1`,
      [rawCompany.toLowerCase()]
    );
    brandRow = res.rows[0] || null;
  }

  const brandId = brandRow?.id || null;
  const brandName = brandRow?.name || rawCompany;
  const brandCategoryKey = brandRow?.categoryKey || 'general_b2c';

  // --- Pre-generation guards: route to a human HOLD instead of auto-drafting. ---
  // These catch problems the email validator cannot (it only checks the email, not
  // the inputs): large/enterprise brands (e.g. ITC, P&G, HUL), an unresolved category
  // (classifier didn't land a specific vertical), and lead data whose title names a different company.
  const holdReasons: string[] = [];
  const emailDom = contact.email.includes('@') ? contact.email.split('@')[1].toLowerCase().trim() : '';
  if (isEnterpriseBrand(brandRow, emailDom, brandName)) holdReasons.push('enterprise_tier');
  if (!brandRow?.categoryKey || brandCategoryKey === 'general_b2c') holdReasons.push('category_uncertain');
  const atMatch = rawRole.match(/\bat\s+(.{2,})$/i);
  if (atMatch) {
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]/g, '').trim();
    const titleCo = norm(atMatch[1]);
    const brandNorm = norm(brandName || '');
    const overlap = !!titleCo && !!brandNorm &&
      (titleCo.includes(brandNorm) || brandNorm.includes(titleCo) || titleCo.split(' ')[0] === brandNorm.split(' ')[0]);
    if (!overlap) holdReasons.push('data_inconsistency');
  }
  if (holdReasons.length > 0) {
    // Still synthesize a safe baseline draft so the operator reviewing this HELD lead
    // in the Per-Lead Email Preview Drawer has a complete starting point to inspect/edit/approve.
    const heldSubject = `${brandName} + creator growth`.split(/\s+/).filter(Boolean).slice(0, 6).join(' ');
    const heldOpener = `We have been tracking ${brandName}'s current brand presence and product growth across India.`;
    const heldPlaybook = `Here is how our team at TheBoredMonkey helps brands turn creator storytelling and video production into measurable consumer demand:\n• Creator Partnerships: Structured influencer activations designed around consumer trust, discovery, and regional relevance.\n• Performance Video Production: Studio & AI-assisted video ad variations built to solve creative fatigue and explain product value clearly.`;
    const heldCta = `Would you be open to a quick 15-minute walkthrough of what a tailored 30-day test for ${brandName} could look like?`;
    const heldFollowUp1 = `Hi ${firstName},\n\nFollowing up on my note regarding ${brandName}'s creator and video production strategy.\n\nHappy to share a short 2-slide breakdown tailored to your current priorities if helpful.\n\nWorth sending over?`;
    const heldBody = `Hi ${firstName},\n\nHope you're doing well!\n\n${heldOpener}\n\n${heldPlaybook}\n\n${heldCta}\n\nLooking forward to connecting!`;
    return {
      contactEmail: contact.email,
      contactName: `${firstName} ${lastName}`.trim(),
      companyName: brandName,
      role: rawRole || 'Decision Maker',
      subject: heldSubject,
      body: heldBody,
      bodyHtml: paraHtml(heldBody),
      steps: [
        {
          stepNumber: 1,
          delayDays: 0,
          subject: heldSubject,
          body: heldBody,
          bodyHtml: paraHtml(heldBody),
          valid: false,
          validationIssues: holdReasons.map((h) => `[HOLD:${h}]`),
        },
        {
          stepNumber: 2,
          delayDays: 2,
          subject: `Re: ${heldSubject}`,
          body: heldFollowUp1,
          bodyHtml: paraHtml(heldFollowUp1),
          valid: false,
          validationIssues: holdReasons.map((h) => `[HOLD:${h}]`),
        },
      ],
      hasGroundedThesis: false,
      pieSource: 'HELD',
      pieMergeFields: {
        pie_source: 'HELD',
        pie_subject: heldSubject,
        pie_opening_hook: heldOpener,
        pie_playbook_body: heldPlaybook,
        pie_case_study: `Held for human review (${holdReasons.join(', ')}) — add or verify category proof before approving`,
        pie_cta: heldCta,
        pie_followup_1: heldFollowUp1,
        pie_followup_2: '',
        pie_hold_reasons: holdReasons,
      },
      held: true,
      holdReason: holdReasons,
      valid: false,
      validationIssues: holdReasons.map((h) => `[HOLD:${h}]`),
    };
  }

  // 2. Fetch Grounded Gaps with Proof from PostgreSQL (top 3 for gap-derived copy)
  let gap: any = null;
  let gaps: any[] = [];
  if (brandId) {
    const gapRes = await db.query(
      `SELECT g.id, g.observation, g."benchmarkDim", g."benchmarkValue", g."impliedProblem",
              g."businessImpact", g.confidence, g.severity, g."rankInThesis",
              c.name as "capabilityName",
              p.id as "proofId", p."clientName", p."metricRaw", p."metricValue", p."categoryKey" as "proofCategory",
              p."approvedToMention"
       FROM "Gap" g
       LEFT JOIN "Capability" c ON c.id = g."capabilityId"
       LEFT JOIN "CapabilityProof" p ON p.id = g."proofId"
       WHERE g."brandId" = $1 AND g."isValid" = true
       ORDER BY g."rankInThesis" ASC NULLS LAST
       LIMIT 3`,
      [brandId]
    );
    gaps = gapRes.rows;
    gap = gaps[0] || null;
  }

  // Fetch dossier portfolio/launches + adLibrarySnapshot
  const brandObserved: Record<string, number> = {};
  let dossierHeroProducts: string[] = [];
  let dossierSubBrands: string[] = [];
  let dossierLaunches: string[] = [];
  if (brandId) {
    const dres = await db.query(
      `SELECT "adLibrarySnapshot" AS snap, "contentFormats" AS cf, "recentLaunches" AS rl FROM "BrandDossier" WHERE "brandId" = $1 LIMIT 1`,
      [brandId]
    );
    const snap = dres.rows[0]?.snap;
    if (snap && typeof snap === 'object') {
      for (const key of ['activeCount', 'staticCount', 'videoCount', 'longestRunningDays', 'monthlyOutput']) {
        if (typeof (snap as any)[key] === 'number') brandObserved[key] = (snap as any)[key];
      }
    }
    const cf = dres.rows[0]?.cf;
    if (cf?.productPortfolio) {
      if (Array.isArray(cf.productPortfolio.heroProducts)) dossierHeroProducts = cf.productPortfolio.heroProducts;
      if (Array.isArray(cf.productPortfolio.subBrands)) dossierSubBrands = cf.productPortfolio.subBrands;
    }
    const rl = dres.rows[0]?.rl;
    const rawL = Array.isArray(rl) ? rl : Array.isArray(rl?.items) ? rl.items : [];
    dossierLaunches = rawL.map((x: any) => (typeof x === 'string' ? x : x?.title || '')).filter(Boolean);
  }

  // 3. Grounding Verification: Can we cite the proof from the gap, or fallback to an approved category proof?
  let resolvedProofRow: any = gap?.clientName
    ? { clientName: gap.clientName, metricRaw: gap.metricRaw, proofCategory: gap.proofCategory, approvedToMention: gap.approvedToMention }
    : null;
  if (!resolvedProofRow) {
    const fallbackProofRes = await db.query(
      `SELECT "clientName", "metricRaw", "categoryKey" AS "proofCategory", "approvedToMention"
       FROM "CapabilityProof"
       WHERE "approvedToMention" = true AND "categoryKey" = $1
       ORDER BY "metricValue" DESC NULLS LAST LIMIT 1`,
      [brandCategoryKey]
    );
    if (fallbackProofRes.rows[0]) resolvedProofRow = fallbackProofRes.rows[0];
  }

  const isProofCategoryMatch = resolvedProofRow?.proofCategory
    ? isCategoryCompatible(brandCategoryKey, resolvedProofRow.proofCategory)
    : false;
  const canCiteProof = Boolean(
    resolvedProofRow?.clientName &&
    resolvedProofRow?.metricRaw &&
    resolvedProofRow?.approvedToMention &&
    isProofCategoryMatch
  );

  const citedProof = canCiteProof
    ? {
        clientName: resolvedProofRow.clientName,
        metricRaw: resolvedProofRow.metricRaw,
        categoryKey: resolvedProofRow.proofCategory,
      }
    : null;

  // 4. Role Persona Detection
  const lowerRole = rawRole.toLowerCase();
  const isFounder = lowerRole.includes('founder') || lowerRole.includes('ceo') || lowerRole.includes('owner') || lowerRole.includes('director') || lowerRole.includes('managing');
  const isMarketing = lowerRole.includes('marketing') || lowerRole.includes('growth') || lowerRole.includes('cmo') || lowerRole.includes('performance') || lowerRole.includes('media');

  // 5. Synthesize Subject Line (Strictly <= 6 words so Re: is <= 7 words, with corporate legal suffixes stripped)
  const shortBrandName = brandName
    .replace(/\b(?:private|pvt\.?|limited|ltd\.?|inc\.?|llc|llp|corp\.?|corporation|technologies|infotech|solutions|india|enterprises|group)\b/gi, '')
    .replace(/[.,()]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim() || brandName.split(/\s+/).slice(0, 2).join(' ');

  let subject = '';
  if (gap?.benchmarkDim) {
    const dimLabel = gap.benchmarkDim.replace(/_/g, ' ').trim().toLowerCase();
    subject = `${shortBrandName} + ${dimLabel}`;
  } else if (isMarketing) {
    subject = `${shortBrandName} + creator performance`;
  } else {
    subject = `${shortBrandName} + creator growth`;
  }
  const subjectWords = subject.split(/\s+/).filter(Boolean);
  if (subjectWords.length > 6) {
    subject = subjectWords.slice(0, 6).join(' ');
  }
  subject = subject.replace(/\s*\+\s*$/, '').trim();

  // 6. Synthesize Step 1 body with Portfolio / Launch hooks & official TBM HTML signature
  const categoryLabel = categoryLabelFor(brandCategoryKey);
  const proofMetric = citedProof ? citedProof.metricRaw.replace(/\s*\([^)]*\)\s*$/, '').trim() : '';
  const persona: Persona = isFounder ? 'FOUNDER' : isMarketing ? 'MARKETING' : 'GENERAL';
  const clean = (s?: string | null) => (s || '').replace(/\s*\.+\s*$/, '').trim();
  const lower1 = (s: string) => (s ? s.charAt(0).toLowerCase() + s.slice(1) : s);
  const dimLabel = (d?: string | null) => (d || '').replace(/_/g, ' ').trim();

  const PLAYBOOK_URL = 'https://theboredmonkey.in';
  const cta = isFounder
    ? `Worth a quick look at what this could mean for ${brandName}?`
    : `Open to seeing how this would work for ${brandName}?`;

  const pTag = (inner: string) =>
    `<p style="margin: 0 0 14px 0; font-family: Arial, Helvetica, sans-serif; font-size: 14px; line-height: 1.6; color: #222222;">${inner}</p>`;

  const assemble = (openerLine: string, leadIn: string, bl: { label: string; text: string }[]) => ({
    bl,
    body: [
      `Hi ${firstName},`, ``, openerLine, ``, leadIn, ``,
      ...bl.map((x) => `• ${x.label}: ${x.text}`), ``,
      `Our Growth Playbook has more: ${PLAYBOOK_URL}`, ``, cta,
    ].join('\n'),
    html:
      pTag(`Hi ${esc(firstName)},`) +
      pTag(esc(openerLine)) +
      pTag(esc(leadIn)) +
      `<ul style="margin: 0 0 14px 0; padding-left: 22px; font-family: Arial, Helvetica, sans-serif; font-size: 14px; line-height: 1.6; color: #222222;">` +
      bl.map((x) => `<li style="margin-bottom: 6px;"><strong>${esc(x.label)}</strong>: ${esc(x.text)}</li>`).join('') +
      `</ul>` +
      pTag(`Our <a href="${PLAYBOOK_URL}" style="color: #1155cc; text-decoration: underline;">Growth Playbook</a> has more.`) +
      pTag(esc(cta)) +
      TBM_OFFICIAL_SIGNATURE_HTML,
  });

  const portfolioOpener =
    dossierSubBrands.length > 1
      ? `Following ${brandName}'s portfolio across ${dossierSubBrands.slice(0, 3).join(', ')}, the strongest growth lever is turning existing brand trust into native regional creator conversations.`
      : dossierLaunches.length > 0 && !/\d/.test(dossierLaunches[0])
        ? `Noticed ${brandName}'s recent push around ${dossierLaunches[0]} — new launches move fastest when creator videos show real consumption moments rather than studio ads.`
        : dossierHeroProducts.length > 0 && !/\d/.test(dossierHeroProducts[0])
          ? `Following ${brandName}'s lineup around ${dossierHeroProducts.slice(0, 2).filter((p) => !/\d/.test(p)).join(' and ') || brandName}, buyers convert when content feels like a trusted creator recommendation.`
          : painOpenerFor(brandCategoryKey);

  // Template fallback (portfolio/category opener + persona bullets, proof withheld unless citeable).
  const tplBullets = personaBullets(persona);
  tplBullets[1] = citedProof
    ? { label: 'Proof before the pitch', text: `${citedProof.clientName} saw ${proofMetric}.` }
    : { label: 'Proof before the pitch', text: 'honest first-person creator reviews that answer the real buying question.' };
  const tpl = assemble(portfolioOpener, `Here is what we do for ${categoryLabel} brands like ${brandName}:`, tplBullets);

  // Designation-framed lead-in (what this role is measured on).
  const roleFrame = isFounder
    ? `The lever we would pull first for ${brandName}:`
    : isMarketing
    ? `Where we would move ${brandName}'s creative CPV and discovery:`
    : `What we would change first for ${brandName}:`;

  let chosen = tpl;
  let gapDerivedUsed = false;
  if (gap && citedProof && clean(gap.impliedProblem)) {
    const firstBulletText = clean(gap.businessImpact)
      ? `${lower1(clean(gap.businessImpact))} — we solved this with ${citedProof.clientName}: ${proofMetric}.`
      : `we solved this with ${citedProof.clientName}: ${proofMetric}.`;
    const gapBullets = [
      {
        label: dimLabel(gap.benchmarkDim) || 'The gap we would close first',
        text: firstBulletText,
      },
      gaps[1] && clean(gaps[1].impliedProblem)
        ? { label: dimLabel(gaps[1].benchmarkDim) || 'Next lever', text: lower1(clean(gaps[1].impliedProblem)) }
        : personaBullets(persona)[0],
      { label: 'Content that keeps working', text: 'your best creator videos cut into high-velocity performance variations, so one shoot feeds both organic and ad creative.' },
    ];
    const gd = assemble(clean(gap.impliedProblem), roleFrame, gapBullets);
    const check = validateEmailDraft({
      subject, body: gd.body, stepNumber: 1,
      allowedProofPointMetrics: { [citedProof.clientName]: citedProof.metricRaw, brandObserved },
      leadCategoryKey: brandCategoryKey, proofPointClientName: citedProof.clientName,
      proofPointCategories: [citedProof.categoryKey], isSendTime: true, strictOverride: true,
    });
    if (check.valid) { chosen = gd; gapDerivedUsed = true; }
  }

  const bullets = chosen.bl;
  const body = chosen.body;
  const bodyHtml = chosen.html;
  void bullets;
  void gapDerivedUsed;

  // 7. Synthesize Step 2 (Follow-up +48h, strictly <= 75 words, no media-buying claim)
  const step2Subject = `Re: ${subject}`.split(/\s+/).slice(0, 7).join(' ');
  let step2Body = '';
  if (gap && citedProof) {
    step2Body = `Hi ${firstName},

Following up briefly on my note regarding ${brandName}.

With ${citedProof.clientName}, testing localized creator angles cut creative fatigue and delivered fresh use-case video variations for both organic and performance teams.

Open to seeing a short note on how this structure maps to your category?`;
  } else if (gap && !citedProof) {
    step2Body = `Hi ${firstName},

Following up on my note regarding ${brandName}'s creator content.

We put together a short framework on how brands in ${brandCategoryKey.replace(/_/g, ' ')} eliminate creative fatigue through native creator assets.

Mind if I share our overview?`;
  } else if (isFounder) {
    step2Body = `Hi ${firstName},

Following up on my note below.

Most founders we partner with see the highest returns when regional creators speak natively in local languages rather than translated scripts.

Mind if I share a quick framework on this?`;
  } else {
    step2Body = `Hi ${firstName},

Following up on my previous note.

We compiled a short breakdown showing how performance teams turn creator partnerships into scalable paid assets.

Open to checking out the breakdown?`;
  }

  // 8. Synthesize Step 3 (Break-up Exit +72h, strictly <= 45 words)
  const step3Subject = `Re: ${subject}`.split(/\s+/).slice(0, 7).join(' ');
  const step3Body = `Hi ${firstName},

Assuming creator-led acquisition isn't a priority for ${brandName} this quarter.

No problem at all — I'll pause follow-ups here.

If priorities shift next quarter, feel free to reach out anytime.`;

  // 9. Deterministic Brain Validation Gates for All 3 Steps
  const allowedProofMetrics: Record<string, any> = { brandObserved };
  if (citedProof) {
    allowedProofMetrics[citedProof.clientName] = citedProof.metricRaw;
  }

  const val1 = validateEmailDraft({
    subject,
    body,
    stepNumber: 1,
    allowedProofPointMetrics: allowedProofMetrics,
    leadCategoryKey: brandCategoryKey,
    proofPointClientName: citedProof?.clientName || null,
    proofPointCategories: citedProof ? [citedProof.categoryKey] : [],
    isSendTime: true,
    strictOverride: true,
  });

  const val2 = validateEmailDraft({
    subject: step2Subject,
    body: step2Body,
    stepNumber: 2,
    allowedProofPointMetrics: allowedProofMetrics,
    leadCategoryKey: brandCategoryKey,
    proofPointClientName: citedProof?.clientName || null,
    proofPointCategories: citedProof ? [citedProof.categoryKey] : [],
    isSendTime: true,
    strictOverride: true,
  });

  const val3 = validateEmailDraft({
    subject: step3Subject,
    body: step3Body,
    stepNumber: 3,
    allowedProofPointMetrics: allowedProofMetrics,
    leadCategoryKey: brandCategoryKey,
    isSendTime: true,
    strictOverride: true,
  });

  const allIssues = [
    ...val1.issues.map((i) => `[Step 1: ${i.code}] ${i.message}`),
    ...val2.issues.map((i) => `[Step 2: ${i.code}] ${i.message}`),
    ...val3.issues.map((i) => `[Step 3: ${i.code}] ${i.message}`),
  ];

  const steps: GeneratedPitchStep[] = [
    {
      stepNumber: 1,
      delayDays: 0,
      subject,
      body,
      bodyHtml,
      valid: val1.valid,
      validationIssues: val1.issues.map((i) => `[${i.code}] ${i.message}`),
    },
    {
      stepNumber: 2,
      delayDays: 2,
      subject: step2Subject,
      body: step2Body,
      bodyHtml: paraHtml(step2Body),
      valid: val2.valid,
      validationIssues: val2.issues.map((i) => `[${i.code}] ${i.message}`),
    },
    {
      stepNumber: 3,
      delayDays: 3,
      subject: step3Subject,
      body: step3Body,
      bodyHtml: paraHtml(step3Body),
      valid: val3.valid,
      validationIssues: val3.issues.map((i) => `[${i.code}] ${i.message}`),
    },
  ];

  const isAllValid = val1.valid && val2.valid && val3.valid;
  const resolvedPieSource: 'GAP_DERIVED' | 'FAST_FALLBACK_ASSEMBLY' | 'HELD' = !isAllValid
    ? 'HELD'
    : gapDerivedUsed
      ? 'GAP_DERIVED'
      : 'FAST_FALLBACK_ASSEMBLY';

  const activeOpenerLine = gapDerivedUsed && gap?.impliedProblem ? clean(gap.impliedProblem) : portfolioOpener;
  const activeLeadIn = gapDerivedUsed ? roleFrame : `Here is what we do for ${categoryLabel} brands like ${brandName}:`;
  const activeBulletsText = bullets.map((b) => `• ${b.label}: ${b.text}`).join('\n');
  const activeCaseStudyLine = citedProof
    ? `${citedProof.clientName} (${citedProof.categoryKey}): ${citedProof.metricRaw}`
    : 'Proof withheld (no approved category proof)';

  const pieMergeFields: PieLeadMergeFields = {
    pie_source: resolvedPieSource,
    pie_subject: subject,
    pie_opening_hook: activeOpenerLine,
    pie_playbook_body: `${activeLeadIn}\n${activeBulletsText}`,
    pie_case_study: activeCaseStudyLine,
    pie_cta: cta,
    pie_followup_1: step2Body,
    pie_followup_2: step3Body,
    ...(!isAllValid ? { pie_hold_reasons: ['validator_failed', ...allIssues] } : {}),
  };

  return {
    contactEmail: contact.email,
    contactName: `${firstName} ${lastName}`.trim(),
    companyName: brandName,
    role: rawRole || 'Decision Maker',
    subject,
    body,
    bodyHtml,
    steps,
    hasGroundedThesis: Boolean(gapDerivedUsed),
    pieSource: resolvedPieSource,
    pieMergeFields,
    benchmarkDim: gap?.benchmarkDim,
    impliedProblem: gap?.impliedProblem,
    businessImpact: gap?.businessImpact,
    citedProof,
    held: !isAllValid,
    holdReason: !isAllValid ? ['validator_failed'] : undefined,
    valid: isAllValid,
    validationIssues: allIssues,
  };
}

/**
 * Generate pitches for a batch of contacts.
 */
export async function generatePitchesForBatch(
  contacts: PitchContactInput[]
): Promise<GeneratedPitchResult[]> {
  const results: GeneratedPitchResult[] = [];
  for (const c of contacts) {
    try {
      const p = await generateGroundedPitchForContact(c);
      results.push(p);
    } catch (err: any) {
      console.warn(`[PitchGenerator] Error generating pitch for ${c.email}:`, err);
      const fbFirstName = (c.firstName || '').trim() || 'there';
      const fbLastName = (c.lastName || '').trim();
      const fbCompany = (c.company || '').trim() || 'your brand';
      const fbSubject = `Creator growth: ${fbCompany}`.split(/\s+/).filter(Boolean).slice(0, 6).join(' ');
      const fbBody = `Hi ${fbFirstName},

Reaching out regarding ${fbCompany}'s growth and creator strategy.

We help brands turn creator partnerships into measurable performance assets across regional markets.

Open to seeing a quick example?`;
      const fbVal = validateEmailDraft({
        subject: fbSubject,
        body: fbBody,
        stepNumber: 1,
        isSendTime: true,
        strictOverride: true,
      });
      const fbIssues = fbVal.issues.map((i) => `[${i.code}] ${i.message}`);
      const fbSource: 'FAST_FALLBACK_ASSEMBLY' | 'HELD' = fbVal.valid ? 'FAST_FALLBACK_ASSEMBLY' : 'HELD';
      results.push({
        contactEmail: c.email,
        contactName: `${fbFirstName}${fbLastName ? ' ' + fbLastName : ''}`.trim(),
        companyName: fbCompany,
        role: (c.role || '').trim() || 'Decision Maker',
        subject: fbSubject,
        body: fbBody,
        steps: [
          { stepNumber: 1, delayDays: 0, subject: fbSubject, body: fbBody, valid: fbVal.valid, validationIssues: fbIssues },
        ],
        hasGroundedThesis: false,
        pieSource: fbSource,
        pieMergeFields: {
          pie_source: fbSource,
          pie_subject: fbSubject,
          pie_opening_hook: `Reaching out regarding ${fbCompany}'s growth and creator strategy.`,
          pie_playbook_body: `We help brands turn creator partnerships into measurable performance assets across regional markets.`,
          pie_case_study: 'Proof withheld (fallback path)',
          pie_cta: 'Open to seeing a quick example?',
          pie_followup_1: '',
          pie_followup_2: '',
          ...(!fbVal.valid ? { pie_hold_reasons: ['validator_failed', ...fbIssues] } : {}),
        },
        citedProof: null,
        held: !fbVal.valid,
        holdReason: !fbVal.valid ? ['validator_failed'] : undefined,
        valid: fbVal.valid,
        validationIssues: fbIssues,
      });
    }
  }
  return results;
}

export interface CampaignPieBatchSummary {
  campaignId: string;
  totalLeads: number;
  uniqueBrands: number;
  gapDerivedCount: number;
  fastFallbackCount: number;
  heldForHumanReviewCount: number;
  holdBreakdown: Record<string, number>;
  proofBreakdown: Record<string, number>;
  leads: {
    leadId: string;
    email: string;
    name: string;
    company: string;
    role: string;
    categoryKey: string;
    pieSource: 'GAP_DERIVED' | 'FAST_FALLBACK_ASSEMBLY' | 'HELD';
    citedProof: { clientName: string; metricRaw: string; categoryKey: string } | null;
    holdReason?: string[];
    valid: boolean;
    validationIssues: string[];
    pieMergeFields: PieLeadMergeFields;
    steps: GeneratedPitchStep[];
  }[];
}

/**
 * Hybrid PIE Campaign Personalization Engine:
 * - Primary Path (GAP_DERIVED): Used when a brand has a researched BrandDossier + validated Gap chain + approved CapabilityProof.
 * - Fallback Path (FAST_FALLBACK_ASSEMBLY): Used for unresearched brands; STILL enforces all 3 pre-generation guards
 *   (enterprise_tier, category_uncertain, data_inconsistency) and the 10-point deterministic validator, and cites ONLY
 *   approved CapabilityProofs (approvedToMention = true).
 * - Held Path (HELD): Any lead that trips a guard or validator check is held out for human review (never rubber-stamped).
 */
export async function personalizeCampaignLeadsBatch(
  campaignId: string,
  opts: { persistToLeadCustomData?: boolean; limit?: number; offset?: number; onlyUnprocessed?: boolean } = {}
): Promise<CampaignPieBatchSummary & { offset: number; nextOffset: number | null; remainingUnprocessedCount: number }> {
  const maxLimit = Math.min(3000, Math.max(1, Number(opts.limit) || 500));
  const offset = Math.max(0, Number(opts.offset) || 0);
  const onlyUnprocessed = Boolean(opts.onlyUnprocessed === true);

  const leadRowsRes = await db.query(
    `SELECT l.id,
            l.email,
            coalesce(l."firstName", l."customData"->>'firstName', l."customData"->>'first_name', '') AS "firstName",
            coalesce(l."lastName", l."customData"->>'lastName', l."customData"->>'last_name', '') AS "lastName",
            coalesce(b.name, l."customData"->>'company', l."customData"->>'company_name', l.domain, '') AS company,
            coalesce(l.designation, l."customData"->>'title', l."customData"->>'role', 'Decision Maker') AS role,
            l."brandId",
            coalesce(b."categoryKey", l."categoryKey", 'general_b2c') AS "categoryKey"
     FROM "Lead" l
     LEFT JOIN "Brand" b ON b.id = l."brandId"
     WHERE l."campaignId" = $1
       AND ($4::boolean = false OR (l."customData"->>'pie_source') IS NULL)
     ORDER BY l."createdAt" ASC, l.id ASC
     LIMIT $2 OFFSET $3`,
    [campaignId, maxLimit, offset, onlyUnprocessed]
  );

  const leadRows = leadRowsRes.rows as any[];
  const uniqueBrandsSet = new Set<string>();
  let gapDerivedCount = 0;
  let fastFallbackCount = 0;
  let heldCount = 0;
  const holdBreakdown: Record<string, number> = {};
  const proofBreakdown: Record<string, number> = {};
  const outLeads: CampaignPieBatchSummary['leads'] = [];
  const pendingUpdates: Array<{ id: string; patchJson: string }> = [];

  // Process leads in concurrent chunks of 20 so 500–1,500 leads complete in ~4-10 seconds (well under Claude's 140s MCP bridge timeout)
  const CONCURRENCY = 20;
  for (let i = 0; i < leadRows.length; i += CONCURRENCY) {
    const chunk = leadRows.slice(i, i + CONCURRENCY);
    const chunkResults = await Promise.all(
      chunk.map(async (row) => {
        const brandKey = String(row.brandId || row.company || row.email.split('@')[1] || '').toLowerCase();
        const pitch = await generateGroundedPitchForContact({
          id: row.id,
          email: row.email,
          firstName: row.firstName,
          lastName: row.lastName,
          company: row.company,
          role: row.role,
          brandId: row.brandId || undefined,
        });
        return { row, brandKey, pitch };
      })
    );

    for (const { row, brandKey, pitch } of chunkResults) {
      if (brandKey) uniqueBrandsSet.add(brandKey);

      if (pitch.pieSource === 'GAP_DERIVED') {
        gapDerivedCount++;
      } else if (pitch.pieSource === 'FAST_FALLBACK_ASSEMBLY') {
        fastFallbackCount++;
      } else {
        heldCount++;
        for (const reason of pitch.holdReason || ['held']) {
          holdBreakdown[reason] = (holdBreakdown[reason] || 0) + 1;
        }
      }

      if (pitch.citedProof?.clientName) {
        const pKey = `${pitch.citedProof.clientName} (${pitch.citedProof.categoryKey})`;
        proofBreakdown[pKey] = (proofBreakdown[pKey] || 0) + 1;
      }

      if (opts.persistToLeadCustomData !== false) {
        const patch = {
          ...pitch.pieMergeFields,
          pie_cited_proof: pitch.citedProof ? `${pitch.citedProof.clientName}: ${pitch.citedProof.metricRaw}` : null,
          pie_valid: pitch.valid,
          pie_updated_at: new Date().toISOString(),
          pie_steps_preview: pitch.steps.map((s) => ({
            stepNumber: s.stepNumber,
            delayDays: s.delayDays,
            subject: s.subject,
            body: s.body,
            bodyHtml: s.bodyHtml,
          })),
        };
        pendingUpdates.push({ id: row.id, patchJson: JSON.stringify(patch) });
      }

      outLeads.push({
        leadId: row.id,
        email: row.email,
        name: `${row.firstName || ''} ${row.lastName || ''}`.trim() || row.email,
        company: pitch.companyName,
        role: pitch.role,
        categoryKey: row.categoryKey,
        pieSource: pitch.pieSource,
        citedProof: pitch.citedProof || null,
        holdReason: pitch.holdReason,
        valid: pitch.valid,
        validationIssues: pitch.validationIssues,
        pieMergeFields: pitch.pieMergeFields,
        steps: pitch.steps,
      });
    }
  }

  // Persist updates in bulk UNNEST batches of 100 rows (15 queries for 1,500 leads instead of 1,500 individual UPDATEs)
  if (opts.persistToLeadCustomData !== false && pendingUpdates.length > 0) {
    const UPDATE_BATCH = 100;
    for (let i = 0; i < pendingUpdates.length; i += UPDATE_BATCH) {
      const slice = pendingUpdates.slice(i, i + UPDATE_BATCH);
      const ids = slice.map((u) => u.id);
      const patches = slice.map((u) => u.patchJson);
      await db.query(
        `UPDATE "Lead" AS l
         SET "customData" = coalesce(l."customData", '{}'::jsonb) || u.patch::jsonb,
             "updatedAt" = NOW()
         FROM unnest($1::text[], $2::text[]) AS u(id, patch)
         WHERE l.id = u.id`,
        [ids, patches]
      );
    }
  }

  const remainingRes = await db.query(
    `SELECT count(*)::int AS cnt
     FROM "Lead"
     WHERE "campaignId" = $1 AND ("customData"->>'pie_source') IS NULL`,
    [campaignId]
  );
  const remainingUnprocessedCount = Number(remainingRes.rows[0]?.cnt ?? 0);

  return {
    campaignId,
    offset,
    nextOffset: leadRows.length === maxLimit ? offset + leadRows.length : null,
    remainingUnprocessedCount,
    totalLeads: leadRows.length,
    uniqueBrands: uniqueBrandsSet.size,
    gapDerivedCount,
    fastFallbackCount,
    heldForHumanReviewCount: heldCount,
    holdBreakdown,
    proofBreakdown,
    leads: outLeads,
  };
}

// ============================================================================
// Persist an APPROVED pitch into DraftGeneration (Replica 3).
// DraftGeneration is the Brain's draft-of-record: the webhook already attaches
// inbound replies + ReplyClassification to it by (leadId/leadEmail, sequenceStep),
// so storing approved pitches here closes the generation -> send -> reply loop.
// Grounding (gapId / thesisId / proofId / category) is resolved server-side from
// the brand so the stored record is authoritative, not client-supplied.
// ============================================================================
export interface ApprovePitchInput {
  contact: PitchContactInput & { leadId?: string | null };
  subject: string;
  body: string;
  steps?: { stepNumber: number; delayDays: number; subject: string; body: string }[];
  valid?: boolean;
  validationIssues?: string[];
  humanEdited?: boolean;
  campaignId?: string | null;
}

export interface ApprovePitchResult {
  persisted: boolean;
  draftId?: string;
  grounded: boolean;
  reason?: string;
}

export async function persistApprovedPitch(input: ApprovePitchInput): Promise<ApprovePitchResult> {
  const c = input.contact;
  const email = (c.email || '').toLowerCase().trim();

  // 1. Resolve brandId (explicit, else by domain, else by company name).
  let brandId = c.brandId || null;
  if (!brandId && email.includes('@')) {
    const domain = email.split('@')[1];
    if (!['gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com'].includes(domain)) {
      const r = await db.query(`SELECT id FROM "Brand" WHERE LOWER(domain) = $1 LIMIT 1`, [domain]);
      brandId = r.rows[0]?.id || null;
    }
  }
  if (!brandId && c.company) {
    const r = await db.query(`SELECT id FROM "Brand" WHERE LOWER(name) = $1 LIMIT 1`, [c.company.toLowerCase().trim()]);
    brandId = r.rows[0]?.id || null;
  }

  // 2. Resolve leadId (DraftGeneration.leadId is NOT NULL). Best-effort: skip
  //    persistence rather than fabricate a Lead if none matches.
  let leadId = c.leadId || null;
  if (leadId) {
    const chk = await db.query(`SELECT id FROM "Lead" WHERE id = $1 LIMIT 1`, [leadId]);
    if (chk.rows.length === 0) leadId = null;
  }
  if (!leadId && email) {
    const r = await db.query(
      `SELECT id FROM "Lead" WHERE lower(email) = $1
       ORDER BY (CASE WHEN "brandId" IS NOT NULL THEN 0 ELSE 1 END), "createdAt" DESC LIMIT 1`,
      [email]
    );
    leadId = r.rows[0]?.id || null;
  }
  if (!leadId) {
    return { persisted: false, grounded: false, reason: 'no_lead_match' };
  }

  // 3. Resolve grounding from the brand's top valid gap + thesis.
  let gapId: string | null = null, proofId: string | null = null, thesisId: string | null = null;
  let benchmarkDim: string | null = null, categoryKey: string | null = null;
  if (brandId) {
    const g = await db.query(
      `SELECT g.id, g."proofId", g."benchmarkDim", b."categoryKey"
       FROM "Gap" g LEFT JOIN "Brand" b ON b.id = g."brandId"
       WHERE g."brandId" = $1 AND g."isValid" = true
       ORDER BY g."rankInThesis" ASC NULLS LAST LIMIT 1`,
      [brandId]
    );
    if (g.rows[0]) {
      gapId = g.rows[0].id;
      proofId = g.rows[0].proofId;
      benchmarkDim = g.rows[0].benchmarkDim;
      categoryKey = g.rows[0].categoryKey;
    }
    const t = await db.query(`SELECT id FROM "PartnershipThesis" WHERE "brandId" = $1 ORDER BY "createdAt" DESC LIMIT 1`, [brandId]);
    thesisId = t.rows[0]?.id || null;
  }
  const grounded = Boolean(gapId && proofId);
  const resolvedPieSource: 'GAP_DERIVED' | 'FAST_FALLBACK_ASSEMBLY' = grounded ? 'GAP_DERIVED' : 'FAST_FALLBACK_ASSEMBLY';
  const briefJson = JSON.stringify({ pie_source: resolvedPieSource, grounded });

  // 4. Shape the follow-up steps (step 2..n) as jsonb.
  const followups = (input.steps || []).slice(1).map((s) => ({
    stepNumber: s.stepNumber, delayDays: s.delayDays, subject: s.subject, body: s.body,
  }));
  const softViolations = input.validationIssues && input.validationIssues.length
    ? JSON.stringify(input.validationIssues) : null;
  const validatorPass = input.valid !== false;
  const humanEdited = Boolean(input.humanEdited);

  // 5. Idempotent upsert: one approved PIE pitch row per lead (sequenceStep 1), recording pie_source in experimentVariant + briefJson.
  const existing = await db.query(
    `SELECT id FROM "DraftGeneration" WHERE "leadId" = $1 AND routing = 'PIE_CAMPAIGN' AND "sequenceStep" = 1 LIMIT 1`,
    [leadId]
  );
  if (existing.rows[0]) {
    const id = existing.rows[0].id;
    await db.query(
      `UPDATE "DraftGeneration" SET
         subject=$2, body=$3, "finalSubject"=$2, "finalBody"=$3, followups=$4::jsonb,
         status='APPROVED', "validatorPass"=$5, "humanEdited"=$6, "softViolations"=$7::jsonb,
         "gapId"=$8, "thesisId"=$9, "primaryProofId"=$10, "categoryKey"=$11, "campaignId"=COALESCE($12,"campaignId"),
         "leadEmail"=COALESCE("leadEmail",$13), "writerModel"='pie-l6', "angleKey"=$14,
         "experimentVariant"=$15, "briefJson"=$16::jsonb
       WHERE id=$1`,
      [id, input.subject, input.body, JSON.stringify(followups), validatorPass, humanEdited, softViolations,
       gapId, thesisId, proofId, categoryKey, input.campaignId || null, email, benchmarkDim,
       resolvedPieSource, briefJson]
    );
    return { persisted: true, draftId: id, grounded };
  }

  const id = `dg_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
  await db.query(
    `INSERT INTO "DraftGeneration"
       (id,"leadId","leadEmail","campaignId","sequenceStep",subject,body,"finalSubject","finalBody",
        followups,status,routing,"validatorPass","humanEdited","softViolations",
        "gapId","thesisId","primaryProofId","categoryKey","angleKey","experimentVariant","briefJson","writerModel","createdAt")
     VALUES ($1,$2,$3,$4,1,$5,$6,$5,$6,$7::jsonb,'APPROVED','PIE_CAMPAIGN',$8,$9,$10::jsonb,
             $11,$12,$13,$14,$15,$16,$17::jsonb,'pie-l6',NOW())`,
    [id, leadId, email, input.campaignId || null, input.subject, input.body,
     JSON.stringify(followups), validatorPass, humanEdited, softViolations,
     gapId, thesisId, proofId, categoryKey, benchmarkDim, resolvedPieSource, briefJson]
  );
  return { persisted: true, draftId: id, grounded };
}
