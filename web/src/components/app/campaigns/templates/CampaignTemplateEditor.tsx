import React, { useState, useEffect, useMemo, useCallback } from "react";
import {
    MailIcon,
    PlusIcon,
    Trash2Icon,
    SaveIcon,
    CheckCircle2Icon,
    AlertCircleIcon,
    ClockIcon,
    SparklesIcon,
    SendIcon,
    LayersIcon,
    ExternalLinkIcon,
    RotateCcwIcon,
} from "lucide-react";
import toast from "react-hot-toast";
import { motion, AnimatePresence } from "framer-motion";
import { RichEmailEditor } from "@/components/app/campaigns/RichEmailEditor";
import { NumberInput } from "@/components/ui/field";
import PermissionButton from "@/components/ui/PermissionButton";
import useSequences from "@/lib/api/hooks/app/campaigns/sequences/useSequences";
import useSaveCampaignSteps from "@/lib/api/hooks/app/campaigns/sequences/useSaveCampaignSteps";
import type Campaign from "@/lib/api/models/app/campaigns/Campaign";
import { cn } from "@/lib/utils";
import { FileTextIcon, ChevronDownIcon } from "lucide-react";
import useTemplates from "@/lib/api/hooks/app/templates/useTemplates";
import { TEMPLATE_PRESETS } from "@/app/app/templates/presets";
import {
    SelectButton,
    PopoverMenu,
    PopoverMenuContent,
    PopoverMenuItem,
    PopoverMenuLabel,
    PopoverMenuTrigger,
} from "@/components/ui/popover-menu";

interface CampaignTemplateEditorProps {
    campaign?: Campaign | null;
    onSwitchToFlow?: () => void;
    showFlowToggle?: boolean;
}

interface StepItem {
    id: string;
    stepNumber: number;
    name: string;
    subject: string;
    body_plain: string;
    body_html: string;
    wait_after: number;
}

export default function CampaignTemplateEditor({
    campaign,
    onSwitchToFlow,
    showFlowToggle = false,
}: CampaignTemplateEditorProps) {
    const campaignId = campaign?.id || "";
    const { data: remoteSequences, isLoading } = useSequences(campaignId);
    const saveStepsMutation = useSaveCampaignSteps(campaignId);

    const { data: rawStoredTemplates = [] } = useTemplates();
    const storedTemplates = useMemo(() => {
        const custom = Array.isArray(rawStoredTemplates) ? rawStoredTemplates : ((rawStoredTemplates as any)?.data || []);
        if (custom.length > 0) return custom;
        return TEMPLATE_PRESETS.map(p => ({
            id: p.id,
            name: p.name,
            subject: p.subject,
            body_plain: p.body_plain,
            body_html: `<div>${p.body_plain.replace(/\n/g, "<br/>")}</div>`,
        }));
    }, [rawStoredTemplates]);

    const applyTemplateToStep = useCallback((index: number, tmpl: any) => {
        setHasUserEdited(true);
        setSteps((prev) => {
            const next = [...prev];
            if (!next[index]) return prev;
            const rawHtml = tmpl.body_html || "";
            const rawPlain = tmpl.body_plain || (rawHtml ? rawHtml.replace(/<[^>]+>/g, "") : "");
            const html = rawHtml || (rawPlain ? `<div>${rawPlain.replace(/\n/g, "<br/>")}</div>` : "");
            next[index] = {
                ...next[index],
                subject: tmpl.subject || next[index].subject,
                body_plain: rawPlain,
                body_html: html,
            };
            return next;
        });
        toast.success(`Loaded "${tmpl.name}" into Step ${index + 1}! Click "Save Changes" to sync.`);
    }, []);


    // Initial steps state seeded from remote sequences or campaign.steps / sequences
    const initialSteps = useMemo<StepItem[]>(() => {
        const source = (remoteSequences && remoteSequences.length > 0)
            ? remoteSequences
            : ((campaign as any)?.steps && (campaign as any)?.steps.length > 0)
                ? (campaign as any).steps
                : ((campaign as any)?.sequences && (campaign as any)?.sequences.length > 0)
                    ? (campaign as any).sequences
                    : [];

        if (source.length === 0) {
            // Default 1 step draft if campaign has no steps
            return [
                {
                    id: `stp_${Date.now()}_1`,
                    stepNumber: 1,
                    name: "First email",
                    subject: "Quick question regarding {{company}}",
                    body_plain: "Hi {{firstName}},\n\nNoticed {{company}} is expanding outreach.\n\nWould you be open to a quick 5-min intro?\n\nBest,\nHaji",
                    body_html: "<p>Hi {{firstName}},</p><p>Noticed {{company}} is expanding outreach.</p><p>Would you be open to a quick 5-min intro?</p><p>Best,<br/>Haji</p>",
                    wait_after: 0,
                },
            ];
        }

        return source.map((s: any, idx: number) => {
            const rawHtml = s.body_html || s.email_body || s.bodyTemplate || s.body || "";
            const rawPlain = s.body_plain || (rawHtml ? rawHtml.replace(/<[^>]+>/g, "") : "");
            const html = rawHtml || (rawPlain ? `<div>${rawPlain.replace(/\n/g, "<br/>")}</div>` : "");
            return {
                id: s.id || `stp_${Date.now()}_${idx + 1}`,
                stepNumber: s.stepNumber || idx + 1,
                name: s.name || (idx === 0 ? "First email" : `Follow-up ${idx}`),
                subject: s.subject || "",
                body_plain: rawPlain,
                body_html: html,
                wait_after: s.wait_after !== undefined ? s.wait_after : (idx === 0 ? 0 : 3),
            };
        });
    }, [remoteSequences, (campaign as any)?.steps, (campaign as any)?.sequences]);

    const [steps, setSteps] = useState<StepItem[]>(initialSteps);
    const [initialSnapshot, setInitialSnapshot] = useState<string>(JSON.stringify(initialSteps));
    const [hasUserEdited, setHasUserEdited] = useState(false);
    const [saving, setSaving] = useState(false);
    const [pieRunning, setPieRunning] = useState(false);
    const [pieSummary, setPieSummary] = useState<any | null>(null);
    const [previewLeadIdx, setPreviewLeadIdx] = useState(0);

    // Load existing enrolled leads for this campaign so Live Lead Switcher works immediately
    useEffect(() => {
        if (!campaignId) return;
        let cancelled = false;
        fetch(`/api/intelligence/contacts?campaign_ids=${encodeURIComponent(campaignId)}&limit=100`)
            .then((r) => (r.ok ? r.json() : null))
            .then((json) => {
                if (cancelled || !json || !Array.isArray(json.data) || json.data.length === 0) return;
                setPieSummary((prev: any) => {
                    if (prev) return prev;
                    const mapped = json.data.map((c: any) => {
                        const cf = c.custom_fields || {};
                        return {
                            leadId: c.id,
                            email: c.email,
                            name: `${c.first_name || ""} ${c.last_name || ""}`.trim() || c.email,
                            company: c.company || c.domain || "Brand",
                            role: c.title || cf.role || "Decision Maker",
                            categoryKey: cf.category || "general_b2c",
                            pieSource: cf.pie_source || undefined,
                            holdReason: cf.pie_hold_reasons || undefined,
                            custom_fields: cf,
                            pieMergeFields: cf.pie_subject ? cf : undefined,
                        };
                    });
                    const gd = mapped.filter((m: any) => m.pieSource === "GAP_DERIVED").length;
                    const fb = mapped.filter((m: any) => m.pieSource === "FAST_FALLBACK_ASSEMBLY").length;
                    const hd = mapped.filter((m: any) => m.pieSource === "HELD").length;
                    return {
                        campaignId,
                        totalLeads: mapped.length,
                        uniqueBrands: new Set(mapped.map((m: any) => m.company)).size,
                        gapDerivedCount: gd,
                        fastFallbackCount: fb,
                        heldForHumanReviewCount: hd,
                        holdBreakdown: {},
                        proofBreakdown: {},
                        leads: mapped,
                    };
                });
            })
            .catch(() => {});
        return () => {
            cancelled = true;
        };
    }, [campaignId]);

    const handleRunPiePersonalization = async () => {
        if (!campaignId) return;
        setPieRunning(true);
        try {
            const res = await fetch("/api/brain/pie/personalize-campaign", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ campaignId, persist: true, limit: 500 }),
            });
            const data = await res.json();
            if (!res.ok || data.error) {
                toast.error(data.error || "PIE personalization failed");
                return;
            }
            setPieSummary(data);
            setPreviewLeadIdx(0);
            toast.success(
                `PIE Run Complete: ${data.gapDerivedCount} Gap-Derived · ${data.fastFallbackCount} Fast Fallback · ${data.heldForHumanReviewCount} Held for Review`
            );
        } catch (err: any) {
            toast.error(err?.message || "Failed to run PIE personalization");
        } finally {
            setPieRunning(false);
        }
    };

    const handleApplyPieMergeSkeleton = () => {
        setHasUserEdited(true);
        const sig = `<div style="margin-top: 20px; font-family: Arial, Helvetica, sans-serif; font-size: 13.5px; color: #555555; line-height: 1.5;">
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
        const step1Html = `<p style="margin: 0 0 14px 0; font-family: Arial, Helvetica, sans-serif; font-size: 14px; line-height: 1.6; color: #222222;">Hi {{firstName}},</p>
<p style="margin: 0 0 14px 0; font-family: Arial, Helvetica, sans-serif; font-size: 14px; line-height: 1.6; color: #222222;">Hope you're doing well!</p>
<p style="margin: 0 0 14px 0; font-family: Arial, Helvetica, sans-serif; font-size: 14px; line-height: 1.6; color: #222222;">{{pie_opening_hook}}</p>
<p style="margin: 0 0 14px 0; font-family: Arial, Helvetica, sans-serif; font-size: 14px; line-height: 1.6; color: #222222;">{{pie_playbook_body}}</p>
<p style="margin: 0 0 14px 0; font-family: Arial, Helvetica, sans-serif; font-size: 14px; line-height: 1.6; color: #222222;">{{pie_cta}}</p>
<p style="margin: 0 0 14px 0; font-family: Arial, Helvetica, sans-serif; font-size: 14px; line-height: 1.6; color: #222222;">Looking forward to connecting!</p>
${sig}`;
        const step2Html = `<p style="margin: 0 0 14px 0; font-family: Arial, Helvetica, sans-serif; font-size: 14px; line-height: 1.6; color: #222222;">{{pie_followup_1}}</p>
${sig}`;
        setSteps((prev) => [
            {
                id: prev[0]?.id || `stp_${Date.now()}_1`,
                stepNumber: 1,
                name: "First email",
                subject: "{{pie_subject}}",
                body_plain: "Hi {{firstName}},\n\nHope you're doing well!\n\n{{pie_opening_hook}}\n\n{{pie_playbook_body}}\n\n{{pie_cta}}\n\nLooking forward to connecting!",
                body_html: step1Html,
                wait_after: 0,
            },
            {
                id: prev[1]?.id || `stp_${Date.now()}_2`,
                stepNumber: 2,
                name: "Follow-up 1",
                subject: "Re: {{pie_subject}}",
                body_plain: "{{pie_followup_1}}",
                body_html: step2Html,
                wait_after: prev[1]?.wait_after || 2,
            },
        ]);
        toast.success("Loaded PIE Paragraph Merge-Tag Skeleton ({{pie_subject}}, {{pie_opening_hook}}, {{pie_playbook_body}}). Switch to Preview Email to flip through each lead!");
    };

    // Sync remote data into local state as long as user hasn't made unsaved manual edits
    useEffect(() => {
        if (!hasUserEdited && initialSteps.length > 0) {
            setSteps(initialSteps);
            setInitialSnapshot(JSON.stringify(initialSteps));
        }
    }, [initialSteps, hasUserEdited]);

    const isDirty = useMemo(() => {
        return JSON.stringify(steps) !== initialSnapshot;
    }, [steps, initialSnapshot]);

    const updateStep = (index: number, patch: Partial<StepItem>) => {
        setHasUserEdited(true);
        setSteps((prev) =>
            prev.map((step, idx) => (idx === index ? { ...step, ...patch } : step))
        );
    };

    const addFollowUpStep = () => {
        setHasUserEdited(true);
        const nextNum = steps.length + 1;
        const newStep: StepItem = {
            id: `stp_${Date.now()}_${nextNum}`,
            stepNumber: nextNum,
            name: `Follow-up ${nextNum - 1}`,
            subject: "", // follow-ups thread on same subject
            body_plain: "Hi {{firstName}},\n\nJust bumping this up in case it slipped past.\n\nBest,\nHaji",
            body_html: "<p>Hi {{firstName}},</p><p>Just bumping this up in case it slipped past.</p><p>Best,<br/>Haji</p>",
            wait_after: 3,
        };
        setSteps((prev) => [...prev, newStep]);
        toast.success(`Follow-up ${nextNum - 1} added!`);
    };

    const removeStep = (index: number) => {
        if (steps.length <= 1) {
            toast.error("Campaign must have at least one email template step.");
            return;
        }
        setHasUserEdited(true);
        setSteps((prev) => {
            const filtered = prev.filter((_, idx) => idx !== index);
            return filtered.map((s, idx) => ({
                ...s,
                stepNumber: idx + 1,
                name: idx === 0 ? "First email" : `Follow-up ${idx}`,
                wait_after: idx === 0 ? 0 : (s.wait_after || 3),
            }));
        });
        toast("Step removed.");
    };

    const handleSave = async () => {
        if (saving) return;

        // Validation: First email needs a subject
        if (steps.length > 0 && !steps[0].subject.trim()) {
            toast.error("Please provide a subject line for the first email.");
            return;
        }

        setSaving(true);
        try {
            await saveStepsMutation.mutateAsync(steps);
            setHasUserEdited(false);
            setInitialSnapshot(JSON.stringify(steps));
            toast.success("Email templates updated & synced with Smartlead successfully!");
        } catch (err: any) {
            console.error("Failed to save steps:", err);
            toast.error(err?.message || "Failed to save email templates.");
        } finally {
            setSaving(false);
        }
    };

    const handleDiscard = () => {
        setHasUserEdited(false);
        setSteps(JSON.parse(initialSnapshot));
        toast("Changes discarded.");
    };

    // Keyboard shortcut for Cmd/Ctrl+S
    useEffect(() => {
        const onKeyDown = (e: KeyboardEvent) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "s") {
                e.preventDefault();
                handleSave();
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [handleSave]);

    if (isLoading && steps.length === 0) {
        return (
            <div className="space-y-4 max-w-4xl mx-auto py-8">
                <div className="h-8 w-64 bg-slate-100 rounded-md animate-pulse" />
                <div className="h-64 bg-slate-100 rounded-lg animate-pulse" />
            </div>
        );
    }

    return (
        <div className="max-w-4xl mx-auto space-y-6 pb-20">
            {/* Top Header Card */}
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 bg-white p-4 sm:p-5 rounded-xl border border-slate-200/80 shadow-xs">
                <div>
                    <div className="flex items-center gap-2">
                        <div className="size-8 rounded-lg bg-[#FFF9DB] text-slate-900 flex items-center justify-center font-medium">
                            <MailIcon className="w-4 h-4" />
                        </div>
                        <h2 className="text-[15px] font-semibold text-slate-900 tracking-tight">
                            Email Sequence Templates
                        </h2>
                        {isDirty ? (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-amber-50 text-amber-700 border border-amber-200">
                                <AlertCircleIcon className="w-3 h-3" /> Unsaved changes
                            </span>
                        ) : (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200">
                                <CheckCircle2Icon className="w-3 h-3" /> All changes synced
                            </span>
                        )}
                    </div>
                    <p className="mt-1 text-[12px] text-slate-500 leading-relaxed max-w-2xl">
                        Edit the email templates and follow-ups for <strong>{campaign?.name || "this campaign"}</strong>. Variables like{" "}
                        <code className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-900 font-mono text-[11px] font-medium">{"{{firstName}}"}</code>{" "}
                        and{" "}
                        <code className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-900 font-mono text-[11px] font-medium">{"{{company}}"}</code>{" "}
                        will be automatically filled from enrolled leads.
                    </p>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                    {showFlowToggle && onSwitchToFlow && (
                        <button
                            type="button"
                            onClick={onSwitchToFlow}
                            className="h-8 px-3 rounded-lg border border-slate-200 hover:border-slate-300 text-slate-600 hover:text-slate-900 text-[12px] font-medium inline-flex items-center gap-1.5 transition-colors bg-white hover:bg-slate-50 shadow-2xs"
                        >
                            <LayersIcon className="w-3.5 h-3.5 text-slate-500" />
                            Flow Canvas
                        </button>
                    )}

                    
                    <PopoverMenu>
                        <PopoverMenuTrigger asChild>
                            <SelectButton
                                icon={<FileTextIcon className="w-3.5 h-3.5 text-slate-900" />}
                                label="Load Template"
                                title="Load copy from stored template catalog"
                            />
                        </PopoverMenuTrigger>
                        <PopoverMenuContent align="end" className="w-72">
                            <PopoverMenuLabel>Stored Templates ({storedTemplates.length})</PopoverMenuLabel>
                            {storedTemplates.length === 0 ? (
                                <div className="px-3 py-2 text-[12px] text-slate-400">No stored templates found</div>
                            ) : (
                                storedTemplates.map((t: any) => (
                                    <PopoverMenuItem
                                        key={t.id}
                                        onSelect={() => applyTemplateToStep(0, t)}
                                        icon={<FileTextIcon className="w-3.5 h-3.5 text-slate-400" />}
                                    >
                                        <div className="flex flex-col text-left truncate">
                                            <span className="font-medium text-slate-800 text-[12px] truncate">{t.name}</span>
                                            <span className="text-[10.5px] text-slate-400 truncate">{t.subject}</span>
                                        </div>
                                    </PopoverMenuItem>
                                ))
                            )}
                        </PopoverMenuContent>
                    </PopoverMenu>

                    <PermissionButton
                        permission="MANAGE_CAMPAIGNS"
                        type="button"
                        onClick={addFollowUpStep}
                        className="h-8 px-3 rounded-lg border border-slate-200 hover:border-slate-300 text-slate-700 hover:text-slate-900 text-[12px] font-medium inline-flex items-center gap-1.5 transition-colors bg-white hover:bg-slate-50 shadow-2xs"
                    >
                        <PlusIcon className="w-3.5 h-3.5 text-slate-900" />
                        Add Follow-up
                    </PermissionButton>

                    <PermissionButton
                        permission="MANAGE_CAMPAIGNS"
                        type="button"
                        onClick={handleSave}
                        disabled={saving || !isDirty}
                        className={cn(
                            "h-8 px-3.5 rounded-lg text-[12px] font-medium inline-flex items-center gap-1.5 transition-all shadow-xs",
                            isDirty
                                ? "bg-[#FFE600] hover:bg-[#F2DC00] text-slate-950 border border-black/10 font-semibold shadow-xs cursor-pointer ring-2 ring-[#FFE600]/40/50"
                                : "bg-slate-100 text-slate-400 cursor-default"
                        )}
                    >
                        {saving ? (
                            <motion.span
                                animate={{ rotate: 360 }}
                                transition={{ repeat: Infinity, duration: 1, ease: "linear" }}
                                className="inline-block"
                            >
                                <SaveIcon className="w-3.5 h-3.5" />
                            </motion.span>
                        ) : (
                            <SaveIcon className="w-3.5 h-3.5" />
                        )}
                        {saving ? "Saving…" : "Save Changes"}
                    </PermissionButton>
                </div>
            </div>

            {/* PIE Hybrid Personalization Bar & Honest 3-Bucket Breakdown Strip */}
            <div className="bg-white p-4 sm:p-5 rounded-xl border border-slate-200/80 shadow-xs space-y-3.5">
                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                    <div>
                        <div className="flex items-center gap-2">
                            <SparklesIcon className="w-4 h-4 text-amber-600" />
                            <h3 className="text-[13.5px] font-semibold text-slate-900">
                                PIE Lead-Level Personalization (Gap-Derived Primary + Validated Fast Fallback)
                            </h3>
                        </div>
                        <p className="text-[11.5px] text-slate-500 mt-0.5">
                            Uses <strong>Gap-Derived diagnosis</strong> where a researched BrandDossier + validated Gap exist, and <strong>Fast Fallback Assembly</strong> (with 3 pre-generation guards, 10-point validator & approved proofs only) where they do not. Any guard/validator trip is held in <strong>HELD</strong> for human review.
                        </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                        <button
                            type="button"
                            onClick={handleApplyPieMergeSkeleton}
                            className="h-8 px-3 rounded-lg border border-slate-200 hover:border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-[11.5px] font-medium inline-flex items-center gap-1.5 transition-colors"
                            title="Load {{pie_subject}}, {{pie_opening_hook}}, {{pie_playbook_body}} skeleton into sequence"
                        >
                            Use PIE Merge Skeleton
                        </button>
                        <button
                            type="button"
                            onClick={handleRunPiePersonalization}
                            disabled={pieRunning}
                            className="h-8 px-3.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-[11.5px] font-medium inline-flex items-center gap-1.5 transition-colors disabled:opacity-50 cursor-pointer"
                        >
                            <SparklesIcon className={cn("w-3.5 h-3.5 text-amber-300", pieRunning && "animate-spin")} />
                            {pieRunning ? "Running PIE Diagnosis & Validator…" : "⚡ Run PIE Personalization on Campaign Leads"}
                        </button>
                    </div>
                </div>

                {pieSummary && pieSummary.totalLeads > 0 && (
                    <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5 pt-2 border-t border-slate-100">
                        <div className="px-3 py-2 rounded-lg bg-slate-50 border border-slate-200/80">
                            <div className="text-[10.5px] font-semibold uppercase tracking-wider text-slate-400">Enrolled Scope</div>
                            <div className="text-[14px] font-bold text-slate-900 mt-0.5">
                                {pieSummary.totalLeads} Leads · {pieSummary.uniqueBrands} Brands
                            </div>
                            <div className="text-[10.5px] text-slate-500">Brand-deduped evaluation</div>
                        </div>
                        <div className="px-3 py-2 rounded-lg bg-emerald-50/70 border border-emerald-200/80">
                            <div className="text-[10.5px] font-semibold uppercase tracking-wider text-emerald-700">🟢 Gap-Derived (Primary)</div>
                            <div className="text-[14px] font-bold text-emerald-900 mt-0.5">{pieSummary.gapDerivedCount} Leads</div>
                            <div className="text-[10.5px] text-emerald-700">Researched dossier + cited gap</div>
                        </div>
                        <div className="px-3 py-2 rounded-lg bg-blue-50/70 border border-blue-200/80">
                            <div className="text-[10.5px] font-semibold uppercase tracking-wider text-blue-700">🔵 Fast Fallback (Template)</div>
                            <div className="text-[14px] font-bold text-blue-900 mt-0.5">{pieSummary.fastFallbackCount} Leads</div>
                            <div className="text-[10.5px] text-blue-700">Unresearched · Passed guards & validator</div>
                        </div>
                        <div className="px-3 py-2 rounded-lg bg-amber-50/80 border border-amber-200/90">
                            <div className="text-[10.5px] font-semibold uppercase tracking-wider text-amber-800">🟡 Held for Human Review</div>
                            <div className="text-[14px] font-bold text-amber-900 mt-0.5">{pieSummary.heldForHumanReviewCount} Leads</div>
                            <div className="text-[10.5px] text-amber-800 truncate" title={ JSON.stringify(pieSummary.holdBreakdown || {}) }>
                                {Object.keys(pieSummary.holdBreakdown || {}).length > 0
                                    ? Object.entries(pieSummary.holdBreakdown).map(([k, v]) => `${k}: ${v}`).join(" · ")
                                    : "Enterprise / Category Uncertain / Validator"}
                            </div>
                        </div>
                    </div>
                )}
            </div>

            {/* Email Steps List */}
            <div className="space-y-6">
                <AnimatePresence initial={false}>
                    {steps.map((seq, i) => (
                        <motion.div
                            key={seq.id}
                            layout
                            initial={{ opacity: 0, y: 10 }}
                            animate={{ opacity: 1, y: 0 }}
                            exit={{ opacity: 0, scale: 0.98 }}
                            transition={{ duration: 0.18 }}
                            className="bg-white border border-slate-200/90 rounded-xl overflow-hidden shadow-xs hover:border-slate-300 transition-colors"
                        >
                            {/* Card Header Bar */}
                            <div className="px-4 py-3 bg-slate-50/80 border-b border-slate-200/80 flex flex-wrap items-center justify-between gap-3">
                                <div className="flex items-center gap-2.5">
                                    <span className="size-6 rounded-full bg-white ring-1 ring-inset ring-slate-300/80 text-[11px] font-bold text-slate-700 inline-flex items-center justify-center tabular-nums shadow-2xs">
                                        {i + 1}
                                    </span>
                                    <div>
                                        <span className="text-[13px] text-slate-900 font-semibold">
                                            {i === 0 ? "First Email (Initial Send)" : `Follow-up ${i}`}
                                        </span>
                                        <span className="text-[11.5px] text-slate-500 ml-2 hidden sm:inline">
                                            {i === 0 ? "• Dispatched immediately when queue is active" : "• Sent as a reply in the same email thread"}
                                        </span>
                                    </div>
                                </div>

                                <div className="flex items-center gap-2.5 ml-auto">

                                    <PopoverMenu>
                                        <PopoverMenuTrigger asChild>
                                            <SelectButton
                                                icon={<FileTextIcon className="w-3.5 h-3.5 text-slate-900" />}
                                                label="Insert Template"
                                                title="Load stored template into this step"
                                            />
                                        </PopoverMenuTrigger>
                                        <PopoverMenuContent align="end" className="w-72">
                                            <PopoverMenuLabel>Stored Templates ({storedTemplates.length})</PopoverMenuLabel>
                                            {storedTemplates.length === 0 ? (
                                                <div className="px-3 py-2 text-[12px] text-slate-400">No stored templates found</div>
                                            ) : (
                                                storedTemplates.map((t: any) => (
                                                    <PopoverMenuItem
                                                        key={t.id}
                                                        onSelect={() => applyTemplateToStep(i, t)}
                                                        icon={<FileTextIcon className="w-3.5 h-3.5 text-slate-400" />}
                                                    >
                                                        <div className="flex flex-col text-left truncate">
                                                            <span className="font-medium text-slate-800 text-[12px] truncate">{t.name}</span>
                                                            <span className="text-[10.5px] text-slate-400 truncate">{t.subject}</span>
                                                        </div>
                                                    </PopoverMenuItem>
                                                ))
                                            )}
                                        </PopoverMenuContent>
                                    </PopoverMenu>

                                    {i > 0 && (
                                        <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-white border border-slate-200 text-[12px] shadow-2xs">
                                            <ClockIcon className="w-3.5 h-3.5 text-slate-400" />
                                            <span className="text-slate-500">Wait</span>
                                            <NumberInput
                                                value={seq.wait_after}
                                                min={1}
                                                max={60}
                                                onChange={(v) => updateStep(i, { wait_after: v })}
                                                className="w-14 h-6 text-center text-[12px]"
                                            />
                                            <span className="text-slate-600 font-medium">
                                                day{seq.wait_after === 1 ? "" : "s"} if no reply
                                            </span>
                                        </div>
                                    )}

                                    {i > 0 && (
                                        <button
                                            type="button"
                                            onClick={() => removeStep(i)}
                                            aria-label="Remove follow-up"
                                            title="Delete this follow-up step"
                                            className="size-7 rounded-md text-slate-400 hover:text-rose-600 hover:bg-rose-50 inline-flex items-center justify-center transition-colors"
                                        >
                                            <Trash2Icon className="w-3.5 h-3.5" />
                                        </button>
                                    )}
                                </div>
                            </div>

                            {/* Card Body - Rich Email Editor */}
                            <div className="p-4 sm:p-5">
                                <RichEmailEditor
                                    subject={seq.subject}
                                    onSubjectChange={(v) => updateStep(i, { subject: v })}
                                    bodyHtml={seq.body_html || ""}
                                    bodyPlain={seq.body_plain || ""}
                                    onBodyChange={(html, plain) =>
                                        updateStep(i, { body_html: html, body_plain: plain })
                                    }
                                    isFollowUp={i > 0}
                                    stepIndex={i}
                                    placeholder={
                                        i === 0
                                            ? "Hi {{firstName}},\n\nNoticed {{company}} is ..."
                                            : "Just following up on my previous email..."
                                    }
                                    previewLead={pieSummary?.leads?.[previewLeadIdx] || null}
                                    previewLeadsList={pieSummary?.leads || []}
                                    previewLeadIndex={previewLeadIdx}
                                    onSelectPreviewLeadIndex={setPreviewLeadIdx}
                                />
                            </div>
                        </motion.div>
                    ))}
                </AnimatePresence>

                {/* Add Step Dashed Button */}
                <button
                    type="button"
                    onClick={addFollowUpStep}
                    className="w-full py-4 rounded-xl border-2 border-dashed border-slate-200 hover:border-amber-200 hover:bg-[#FFF9DB] text-slate-500 hover:text-black text-[13px] font-medium inline-flex items-center justify-center gap-2 transition-all group"
                >
                    <div className="size-6 rounded-full bg-slate-100 group-hover:bg-[#FFF3B0] text-slate-500 group-hover:text-slate-900 inline-flex items-center justify-center transition-colors">
                        <PlusIcon className="w-3.5 h-3.5" />
                    </div>
                    Add another follow-up email step to sequence
                </button>
            </div>

            {/* Sticky Floating Save Bar when dirty */}
            <AnimatePresence>
                {isDirty && (
                    <motion.div
                        initial={{ opacity: 0, y: 20 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: 20 }}
                        className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 flex items-center gap-3 px-4 py-2.5 rounded-full bg-slate-900 text-white shadow-xl border border-slate-800"
                    >
                        <span className="size-2 rounded-full bg-amber-400 animate-pulse" />
                        <span className="text-[12.5px] font-medium text-slate-200">
                            You have unsaved email template changes
                        </span>
                        <div className="flex items-center gap-2 ml-2">
                            <button
                                type="button"
                                onClick={handleDiscard}
                                disabled={saving}
                                className="h-7 px-2.5 rounded-full text-slate-400 hover:text-white text-[11.5px] font-medium transition-colors"
                            >
                                Discard
                            </button>
                            <button
                                type="button"
                                onClick={handleSave}
                                disabled={saving}
                                className="h-7 px-3.5 rounded-full bg-amber-400 hover:bg-amber-400 text-white text-[12px] font-semibold inline-flex items-center gap-1.5 transition-colors shadow-xs"
                            >
                                <SaveIcon className="w-3 h-3" />
                                {saving ? "Saving…" : "Save Changes"}
                            </button>
                        </div>
                    </motion.div>
                )}
            </AnimatePresence>
        </div>
    );
}
