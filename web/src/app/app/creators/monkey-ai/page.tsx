import React, { useEffect, useMemo, useRef, useState } from "react";
import {
    SparklesIcon,
    PlayIcon,
    DownloadIcon,
    RefreshCcwIcon,
    ThumbsUpIcon,
    ThumbsDownIcon,
    ArrowLeftRightIcon,
    ExternalLinkIcon,
    CheckCircle2Icon,
    AlertTriangleIcon,
    ClockIcon,
    CpuIcon,
    IndianRupeeIcon,
    MailIcon,
    PhoneIcon,
    Building2Icon,
    MapPinIcon,
    ShieldCheckIcon,
    ZapIcon,
    QuoteIcon,
    GlobeIcon,
    LayersIcon,
    TargetIcon,
    CheckIcon,
} from "lucide-react";
import toast from "react-hot-toast";

const MONKEY_API_BASE = (import.meta as any).env?.VITE_MONKEY_AI_URL || "http://127.0.0.1:8001";

const SAMPLE_SLEEP_COMPANY_BRIEF = `Brand - Sleep Company
Product - AeroPlus Adjustable Desk (https://thesleepcompany.in/products/adjustable-desk)
Deliverables - IG Normal Reel
Location & Language - PAN India
Niches:
1) Tech and Gaming (tech and coding, WFH and productivity, gaming setup) - 15 profiles
2) WFH lifestyle creators (Desk setup and home office, day-in-the-life, DIY) - 15 profiles
A mix of micro (10K to 100K) and macro (100K to 500K+)
Budget - 2 Lacs - need to close 6-7 creators`;

const PRESET_BRIEFS = [
    {
        id: "sleep_company",
        tag: "₹2L · 2 Buckets",
        title: "Sleep Company — AeroPlus Desk",
        subtitle: "Tech & Gaming + WFH Lifestyle · 10K–500K · 6–7 closures",
        url: "https://thesleepcompany.in/products/adjustable-desk",
        brief: SAMPLE_SLEEP_COMPANY_BRIEF,
    },
    {
        id: "skincare_launch",
        tag: "₹1.5L · Skincare",
        title: "D2C Vitamin C Serum Launch",
        subtitle: "Skincare & Beauty · Mumbai/Delhi/Bengaluru · Hindi + English",
        url: "https://minimalist.co/",
        brief: `Brand - Minimalist Skincare
Product - 16% Vitamin C Face Serum
Deliverables - 1 IG Reel + 2 Stories
Location & Language - Mumbai, Delhi, Bengaluru (English & Hinglish)
Niches:
1) Dermatologist & Ingredient-focused Skincare Creators - 12 profiles
2) Daily Routine & Aesthetic Beauty Creators - 12 profiles
Tier - Micro (15K to 100K) and Mid (100K to 250K)
Budget - 1.5 Lacs - need to close 5-6 creators`,
    },
    {
        id: "fintech_app",
        tag: "₹3L · Finance",
        title: "Personal Finance & Investing App",
        subtitle: "Finance & Career Coaching · PAN India · Hindi, English & Tamil",
        url: "",
        brief: `Brand - WealthPulse India
Product - Zero-Commission Mutual Fund & Tax Saving App
Deliverables - 1 IG Reel + YouTube Short
Location & Language - PAN India (Hindi, Hinglish, English, Tamil)
Niches:
1) Personal Finance & Investing Educators - 15 profiles
2) Young Professionals & Career/Salary Growth Creators - 10 profiles
Tier - Mix of Micro (20K-100K) and Macro (100K-500K)
Budget - 3 Lacs - need to close 6-8 creators`,
    },
];

function formatTraceSummary(node: string, payload: Record<string, any>): string {
    if (payload?.message) return String(payload.message);
    if (node === "product_analysis") {
        if (payload.title) return `Extracted "${payload.title}"${payload.price_inr ? ` · ₹${Number(payload.price_inr).toLocaleString("en-IN")}` : ""}`;
        if (payload.degraded_reason) return `URL fallback (${payload.degraded_reason}) — inferred from brief`;
        return "Product context ready";
    }
    if (node === "parse_brief") {
        const bCount = Array.isArray(payload.buckets) ? payload.buckets.length : 0;
        const bNames = Array.isArray(payload.buckets) ? payload.buckets.map((b: any) => b.name).join(" + ") : "";
        return `${payload.brand_name || "Brief"} · ${bCount} bucket(s): ${bNames}${payload.budget_inr ? ` · ₹${Number(payload.budget_inr).toLocaleString("en-IN")}` : ""}`;
    }
    if (node === "plan_queries") {
        const keys = Object.keys(payload.planned || {});
        return `Generated semantic + keyword retrieval plans for ${keys.length} bucket(s)`;
    }
    if (node === "memory_retrieve") {
        return `Checked HITL feedback memory · ${payload.excluded_from_past_rejections || 0} excluded · ${payload.boosted_from_past_closures || 0} boosted`;
    }
    if (node.startsWith("retrieve:")) {
        return `${payload.bucket}: retrieved ${payload.candidates_retrieved || 0} candidates via Hybrid Vector + BM25 RRF`;
    }
    if (node.startsWith("rerank:")) {
        return `${payload.bucket}: ranked ${payload.reranked_count || 0} creators (${payload.quote_verified_count || 0} verbatim quotes verified)`;
    }
    if (node.startsWith("bucket:")) {
        return `${payload.name}: finalized ${payload.count || 0} diverse creators`;
    }
    if (node === "optimize_budget_mix") {
        return `Built ${payload.portfolios_count || 0} deterministic ₹ budget portfolio option(s)`;
    }
    if (node === "persist_artifact") {
        return "Shortlist & telemetry saved to isolated MongoDB session";
    }
    return JSON.stringify(payload).slice(0, 140);
}

interface SSEEventItem {
    event_version: number;
    seq: number;
    session_id: string;
    type: string;
    node: string;
    payload: Record<string, any>;
    telemetry?: {
        latency_ms: number;
        tokens_in: number;
        tokens_out: number;
        cost_usd: number;
    };
    ts: string;
}

interface RankedCreatorItem {
    canonical_creator_id: string;
    primary_handle: string;
    full_name: string;
    profile_url: string;
    avatar_url?: string | null;
    category: string;
    sub_genres: string[];
    languages: string[];
    city?: string | null;
    india_score: number;
    platform_stats: {
        ig_followers: number;
        ig_followers_raw: string;
        ig_er_pct: number;
        ig_avg_engagement: number;
        ig_est_views: number;
        yt_channel_url?: string | null;
        yt_subscribers: number;
        yt_long_avg_views: number;
        yt_shorts_avg_views: number;
        avg_views_source: "verified_yt" | "estimated_ig_benchmark" | "none";
    };
    contact: {
        email?: string | null;
        whatsapp?: string | null;
        agency?: string | null;
    };
    display_rate_inr: number;
    display_rate_source: "verified" | "intake" | "estimated";
    quoted_reel_inr?: number | null;
    estimated_reel_inr: number;
    rrf_score: number;
    fit_score: number;
    fit_reason: string;
    evidence_quote?: string | null;
    quote_verified: boolean;
    memory_boost: boolean;
}

interface BucketData {
    bucket_id: string;
    name: string;
    target_count: number;
    creators: RankedCreatorItem[];
    confidence: number;
    degraded_reasons: string[];
}

interface PortfolioData {
    option_name: string;
    strategy_note: string;
    creator_ids: string[];
    creators: RankedCreatorItem[];
    total_cost_inr: number;
    budget_inr: number;
    utilization_pct: number;
    total_followers: number;
    est_total_reach_views: number;
    est_cpv_inr?: number | null;
}

interface BriefSessionArtifact {
    session_id: string;
    raw_brief: string;
    product_analysis?: {
        url?: string;
        title?: string;
        price_inr?: number;
        degraded_reason?: string;
    };
    parsed_constraints?: {
        brand_name: string;
        product_name: string;
        deliverables: string;
        geo: string;
        budget_inr?: number;
        max_rate_per_creator_inr?: number;
        target_closures_min: number;
        target_closures_max: number;
    };
    shortlist_buckets: Record<string, BucketData>;
    recommended_portfolios: PortfolioData[];
    degraded_reasons: string[];
    telemetry?: {
        latency_ms: number;
        tokens_in: number;
        tokens_out: number;
        cost_usd: number;
    };
}

function fmtCompact(n?: number): string {
    if (!n || n <= 0) return "—";
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
    return n.toLocaleString();
}

function fmtInr(n?: number | null): string {
    if (!n || n <= 0) return "—";
    return `₹${n.toLocaleString("en-IN")}`;
}

export default function MonkeyAIPage() {
    const [briefInput, setBriefInput] = useState("");
    const [mode, setMode] = useState<"fast" | "deep">("fast");

    // Engine readiness state
    const [engineStatus, setEngineStatus] = useState<{
        ready: boolean;
        indexed: number;
        embedded: number;
        mongoMode?: string;
    }>({ ready: false, indexed: 0, embedded: 0 });

    // Live SSE + Session Artifact State
    const [isRunning, setIsRunning] = useState(false);
    const [sessionId, setSessionId] = useState<string | null>(null);
    const [events, setEvents] = useState<SSEEventItem[]>([]);
    const [sessionDoc, setSessionDoc] = useState<BriefSessionArtifact | null>(null);
    const [activeTab, setActiveTab] = useState<string>("portfolios");
    const [swappingId, setSwappingId] = useState<string | null>(null);
    const [decisions, setDecisions] = useState<Record<string, "approved" | "rejected">>({});
    const lastSeqRef = useRef<number>(0);

    const checkEngineHealth = async () => {
        try {
            const res = await fetch(`${MONKEY_API_BASE}/ready`);
            if (res.ok) {
                const d = await res.json();
                setEngineStatus({
                    ready: Boolean(d.status === "ready"),
                    indexed: Number(d.indexed_creators || 0),
                    embedded: Number(d.embedded_creators || 0),
                    mongoMode: d.mongo_mode,
                });
                return;
            }
        } catch {}
        setEngineStatus({ ready: false, indexed: 0, embedded: 0 });
    };

    useEffect(() => {
        checkEngineHealth();
    }, []);

    // Group interleaved parallel Send() SSE events by node, ordered by first-event seq
    const groupedTrace = useMemo(() => {
        const groups = new Map<string, { node: string; firstSeq: number; items: SSEEventItem[] }>();
        for (const ev of [...events].sort((a, b) => a.seq - b.seq)) {
            const existing = groups.get(ev.node);
            if (!existing) {
                groups.set(ev.node, { node: ev.node, firstSeq: ev.seq, items: [ev] });
            } else {
                existing.items.push(ev);
            }
        }
        return Array.from(groups.values()).sort((a, b) => a.firstSeq - b.firstSeq);
    }, [events]);

    const fetchFullSession = async (sid: string) => {
        const res = await fetch(`${MONKEY_API_BASE}/api/monkey-ai/briefs/${encodeURIComponent(sid)}`);
        if (res.ok) {
            const doc: BriefSessionArtifact = await res.json();
            setSessionDoc(doc);
            const bucketIds = Object.keys(doc.shortlist_buckets || {});
            if (bucketIds.length > 0 && activeTab === "portfolios" && (!doc.recommended_portfolios || doc.recommended_portfolios.length === 0)) {
                setActiveTab(bucketIds[0]);
            } else if (bucketIds.length > 0 && !doc.shortlist_buckets[activeTab] && activeTab !== "portfolios") {
                setActiveTab(bucketIds[0]);
            }
            return doc;
        }
        return null;
    };

    const handleRunBrief = async () => {
        if (!briefInput.trim()) {
            toast.error("Paste a brand brief to start Monkey AI");
            return;
        }
        if (!engineStatus.ready) {
            toast.error("Monkey AI Python engine is offline on port 8001");
            return;
        }

        const newSid = `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        setSessionId(newSid);
        setEvents([]);
        setSessionDoc(null);
        setDecisions({});
        lastSeqRef.current = 0;
        setIsRunning(true);

        try {
            // Auto-extract URL only if present inside THIS brief (never reuse a stale URL from a previous brief!)
            const extractedUrl = briefInput.match(/https?:\/\/[^\s,)]+/i)?.[0] || undefined;
            const res = await fetch(`${MONKEY_API_BASE}/api/monkey-ai/briefs/stream`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    raw_brief: briefInput.trim(),
                    product_url: extractedUrl,
                    mode,
                    session_id: newSid,
                    tenant_id: "tbm",
                }),
            });

            if (!res.ok || !res.body) {
                throw new Error(`Monkey AI returned HTTP ${res.status}`);
            }

            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buffer = "";

            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                const frames = buffer.split("\n\n");
                buffer = frames.pop() || "";

                for (const frame of frames) {
                    const dataLine = frame
                        .split("\n")
                        .find((line) => line.startsWith("data:"));
                    if (!dataLine) continue;
                    try {
                        const ev: SSEEventItem = JSON.parse(dataLine.slice(5).trim());
                        if (ev.seq > lastSeqRef.current) {
                            lastSeqRef.current = ev.seq;
                            setEvents((prev) => [...prev, ev]);
                        }
                        if (ev.type === "bucket_complete" || ev.type === "artifact_update" || ev.type === "done") {
                            await fetchFullSession(newSid);
                        }
                    } catch {}
                }
            }

            const finalDoc = await fetchFullSession(newSid);
            const firstBucket = Object.keys(finalDoc?.shortlist_buckets || {})[0];
            if (firstBucket) setActiveTab(firstBucket);
            toast.success("Monkey AI shortlist & budget portfolios ready!");
        } catch (err: any) {
            // Attempt Last-Event-ID backfill if stream dropped mid-way
            if (newSid && lastSeqRef.current > 0) {
                try {
                    const replay = await fetch(
                        `${MONKEY_API_BASE}/api/monkey-ai/briefs/${encodeURIComponent(newSid)}/events?since_seq=${lastSeqRef.current}`
                    );
                    if (replay.ok) {
                        const rData = await replay.json();
                        if (Array.isArray(rData.events) && rData.events.length > 0) {
                            setEvents((prev) => [...prev, ...rData.events]);
                        }
                    }
                    await fetchFullSession(newSid);
                } catch {}
            }
            toast.error(err?.message || "Failed to run Monkey AI brief");
        } finally {
            setIsRunning(false);
        }
    };

    const handleFeedback = async (creator: RankedCreatorItem, decision: "approved" | "rejected") => {
        if (!sessionId) return;
        const reason = decision === "rejected" ? "Not a fit for this brand aesthetic" : "Strong brand fit";
        try {
            const res = await fetch(`${MONKEY_API_BASE}/api/monkey-ai/briefs/${encodeURIComponent(sessionId)}/feedback`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    canonical_creator_id: creator.canonical_creator_id,
                    decision,
                    reason,
                    poc: "Pratik",
                    tenant_id: "tbm",
                }),
            });
            if (res.ok) {
                setDecisions((prev) => ({ ...prev, [creator.canonical_creator_id]: decision }));
                toast.success(
                    decision === "approved"
                        ? `Approved ${creator.primary_handle} (saved to HITL memory)`
                        : `Rejected ${creator.primary_handle} (excluded from swaps)`
                );
            }
        } catch {
            toast.error("Could not save feedback");
        }
    };

    const handleSwap = async (bucketId: string, creator: RankedCreatorItem) => {
        if (!sessionId) return;
        setSwappingId(creator.canonical_creator_id);
        const toastId = toast.loading(`Swapping ${creator.primary_handle} in bucket...`);
        try {
            const res = await fetch(`${MONKEY_API_BASE}/api/monkey-ai/briefs/${encodeURIComponent(sessionId)}/swap`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    bucket_id: bucketId,
                    canonical_creator_id: creator.canonical_creator_id,
                    reason: "Requested alternative creator",
                    tenant_id: "tbm",
                }),
            });
            if (!res.ok) throw new Error("Swap failed");
            const updated: BriefSessionArtifact = await res.json();
            setSessionDoc(updated);
            toast.success(`Swapped ${creator.primary_handle} with fresh match`, { id: toastId });
        } catch {
            toast.error("Single-bucket swap failed", { id: toastId });
        } finally {
            setSwappingId(null);
        }
    };

    const bucketsList = Object.values(sessionDoc?.shortlist_buckets || {});
    const activeBucket = bucketsList.find((b) => b.bucket_id === activeTab) || null;
    const portfolios = sessionDoc?.recommended_portfolios || [];

    return (
        <div className="flex-1 flex flex-col min-h-0 bg-[#FAF9F5] dark:bg-[#121212]">
            {/* Top Header Strip */}
            <div className="px-5 py-3.5 border-b border-slate-200/80 dark:border-zinc-800 bg-white dark:bg-[#18181B] flex items-center justify-between flex-wrap gap-3">
                <div>
                    <h1 className="text-lg font-bold tracking-tight text-slate-900 dark:text-white flex items-center gap-2">
                        <span className="size-6 rounded-lg bg-[#18181B] text-[#FFE600] flex items-center justify-center">
                            <SparklesIcon className="w-3.5 h-3.5" />
                        </span>
                        <span>Monkey AI</span>
                        <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-[#FFE600] text-slate-950">
                            Python · LangGraph · Hybrid RAG
                        </span>
                    </h1>
                    <p className="text-xs text-slate-500 mt-0.5">
                        Paste any brand brief or product URL to decompose niches, run grounded Hybrid Vector+BM25 retrieval, and optimize ₹ budget mixes.
                    </p>
                </div>

                <div className="flex items-center gap-2 flex-wrap">
                    <button
                        type="button"
                        onClick={checkEngineHealth}
                        className={`h-8 px-2.5 rounded-md border text-[11px] font-semibold inline-flex items-center gap-1.5 cursor-pointer ${
                            engineStatus.ready
                                ? "bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-950/40 dark:border-emerald-800 dark:text-emerald-300"
                                : "bg-rose-50 border-rose-200 text-rose-700 dark:bg-rose-950/40 dark:border-rose-800 dark:text-rose-300"
                        }`}
                        title="Monkey AI FastAPI Engine (Isolated MongoDB)"
                    >
                        <span
                            className={`w-2 h-2 rounded-full ${
                                engineStatus.ready ? "bg-emerald-500 animate-pulse" : "bg-rose-500"
                            }`}
                        />
                        <span>
                            {engineStatus.ready
                                ? `Engine Ready · ${engineStatus.indexed.toLocaleString()} Indexed`
                                : "Engine Offline (:8001)"}
                        </span>
                    </button>

                    {sessionId && sessionDoc && (
                        <a
                            href={`${MONKEY_API_BASE}/api/monkey-ai/briefs/${encodeURIComponent(sessionId)}/export.csv`}
                            target="_blank"
                            rel="noreferrer"
                            className="h-8 px-3 rounded-md bg-[#FFE600] hover:bg-[#F2DC00] text-slate-950 border border-black/10 text-xs font-semibold inline-flex items-center gap-1.5 shadow-2xs"
                        >
                            <DownloadIcon className="w-3.5 h-3.5" />
                            <span>Export TBM CSV</span>
                        </a>
                    )}
                </div>
            </div>

            {/* Claude-Style Split Workspace (Left: Brief + Streaming Trace | Right: Shortlist Artifact) */}
            <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 overflow-hidden">
                {/* LEFT PANE: Brand Brief Composer & Live SSE Reasoning Trace */}
                <div className="lg:col-span-4 border-r border-slate-200/80 dark:border-zinc-800 bg-white dark:bg-[#141416] flex flex-col min-h-0 overflow-hidden">
                    <div className="p-4 border-b border-slate-100 dark:border-zinc-800 space-y-2.5 shrink-0">
                        <div className="flex items-center justify-between">
                            <label className="text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-zinc-400">
                                Brand Brief (Paste Text + Optional URL)
                            </label>
                            <div className="flex items-center gap-2">
                                {briefInput && (
                                    <button
                                        type="button"
                                        onClick={() => setBriefInput("")}
                                        className="text-[10.5px] font-medium text-slate-400 hover:text-slate-700 cursor-pointer"
                                    >
                                        Clear
                                    </button>
                                )}
                                <button
                                    type="button"
                                    onClick={() => setBriefInput(SAMPLE_SLEEP_COMPANY_BRIEF)}
                                    className="text-[10.5px] font-semibold text-[#5E43EC] hover:underline cursor-pointer"
                                >
                                    Load Sample
                                </button>
                            </div>
                        </div>

                        <textarea
                            rows={10}
                            value={briefInput}
                            onChange={(e) => setBriefInput(e.target.value)}
                            placeholder="Paste any WhatsApp brief here (Brand, Product URL, City, Languages, Budget per creator or total, Deliverables)..."
                            className="w-full p-3 rounded-xl border border-slate-200 dark:border-zinc-700 bg-[#FAF9F5] dark:bg-zinc-900 text-xs text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-[#18181B]/15 resize-y leading-relaxed"
                        />

                        <div className="flex items-center justify-between gap-2 pt-0.5">
                            <div className="inline-flex p-0.5 rounded-lg bg-slate-100 dark:bg-zinc-800 border border-slate-200/80 dark:border-zinc-700 text-[11px]">
                                <button
                                    type="button"
                                    onClick={() => setMode("fast")}
                                    className={`px-2 py-1 rounded-md font-semibold cursor-pointer ${
                                        mode === "fast"
                                            ? "bg-white dark:bg-zinc-900 text-slate-900 dark:text-white shadow-2xs"
                                            : "text-slate-500"
                                    }`}
                                >
                                    ⚡ Fast (DB)
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setMode("deep")}
                                    className={`px-2 py-1 rounded-md font-semibold cursor-pointer ${
                                        mode === "deep"
                                            ? "bg-white dark:bg-zinc-900 text-slate-900 dark:text-white shadow-2xs"
                                            : "text-slate-500"
                                    }`}
                                >
                                    🌐 Deep
                                </button>
                            </div>

                            <button
                                type="button"
                                disabled={isRunning}
                                onClick={handleRunBrief}
                                className="flex-1 h-9 px-4 rounded-lg bg-[#18181B] hover:bg-black text-white dark:bg-[#FFE600] dark:text-slate-950 text-xs font-bold inline-flex items-center justify-center gap-1.5 shadow-xs disabled:opacity-50 cursor-pointer"
                            >
                                {isRunning ? (
                                    <RefreshCcwIcon className="w-3.5 h-3.5 animate-spin text-[#FFE600] dark:text-slate-950" />
                                ) : (
                                    <PlayIcon className="w-3.5 h-3.5 fill-current text-[#FFE600] dark:text-slate-950" />
                                )}
                                <span>{isRunning ? "Monkey AI Thinking..." : "Run Monkey AI"}</span>
                            </button>
                        </div>
                    </div>

                    {/* Live SSE v1 Execution Trace (Grouped by Node) */}
                    <div className="flex-1 overflow-y-auto p-4 space-y-2.5">
                        <div className="flex items-center justify-between">
                            <span className="text-[10.5px] font-bold uppercase tracking-wider text-slate-500 flex items-center gap-1.5">
                                <CpuIcon className="w-3.5 h-3.5 text-[#5E43EC]" />
                                Live LangGraph Execution Trace
                            </span>
                            {sessionDoc?.telemetry && (
                                <span className="text-[10px] font-mono text-slate-500">
                                    {(sessionDoc.telemetry.latency_ms / 1000).toFixed(1)}s · $
                                    {sessionDoc.telemetry.cost_usd.toFixed(4)}
                                </span>
                            )}
                        </div>

                        {sessionDoc?.degraded_reasons && sessionDoc.degraded_reasons.length > 0 && (
                            <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-[11px] text-amber-900 dark:text-amber-200 space-y-1">
                                <div className="font-bold flex items-center gap-1">
                                    <AlertTriangleIcon className="w-3.5 h-3.5 text-amber-600" />
                                    <span>Graceful Degradation Active</span>
                                </div>
                                <div className="flex flex-wrap gap-1">
                                    {sessionDoc.degraded_reasons.map((r) => (
                                        <span key={r} className="px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/60 font-mono text-[10px]">
                                            {r}
                                        </span>
                                    ))}
                                </div>
                            </div>
                        )}

                        {groupedTrace.length === 0 ? (
                            <div className="py-10 text-center text-xs text-slate-400">
                                Click <strong>Run Monkey AI</strong> to watch real-time LangGraph tool calls, Hybrid RRF retrieval, quote grounding &amp; ₹ budget math stream here.
                            </div>
                        ) : (
                            <div className="space-y-2">
                                {groupedTrace.map((grp) => {
                                    const lastEv = grp.items[grp.items.length - 1];
                                    const totalCost = grp.items.reduce((s, e) => s + (e.telemetry?.cost_usd || 0), 0);
                                    const totalMs = grp.items.reduce((s, e) => s + (e.telemetry?.latency_ms || 0), 0);
                                    return (
                                        <div
                                            key={grp.node}
                                            className="p-2.5 rounded-xl border border-slate-200/80 dark:border-zinc-800 bg-[#FAF9F5] dark:bg-zinc-900/70 space-y-1"
                                        >
                                            <div className="flex items-center justify-between gap-2">
                                                <span className="text-[11px] font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                                                    <CheckCircle2Icon className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                                                    <span className="font-mono">{grp.node}</span>
                                                </span>
                                                <span className="text-[10px] font-mono text-slate-400">
                                                    {totalMs > 0 ? `${totalMs}ms` : ""}
                                                    {totalCost > 0 ? ` · $${totalCost.toFixed(4)}` : ""}
                                                </span>
                                            </div>
                                            <div className="text-[11px] text-slate-600 dark:text-zinc-300 pl-5 leading-relaxed">
                                                {formatTraceSummary(grp.node, lastEv.payload || {})}
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                    </div>
                </div>

                {/* RIGHT PANE: Interactive Shortlist & Budget Portfolio Artifact */}
                <div className="lg:col-span-8 flex flex-col min-h-0 overflow-hidden bg-[#FAF9F5] dark:bg-[#0f0f11]">
                    {!sessionDoc ? (
                        isRunning ? (
                            <div className="flex-1 flex flex-col items-center justify-center p-8 max-w-lg mx-auto text-center space-y-4">
                                <div className="size-12 rounded-2xl bg-[#18181B] text-[#FFE600] flex items-center justify-center shadow-md">
                                    <RefreshCcwIcon className="w-5 h-5 animate-spin" />
                                </div>
                                <div>
                                    <h2 className="text-sm font-bold text-slate-900 dark:text-white">
                                        Monkey AI is building your shortlist…
                                    </h2>
                                    <p className="text-xs text-slate-500 mt-1">
                                        Running parallel LangGraph buckets across {engineStatus.indexed.toLocaleString()} creators, verifying verbatim dossier quotes, and optimizing ₹ budget mixes.
                                    </p>
                                </div>
                                <div className="w-full space-y-2 pt-2">
                                    {[1, 2, 3].map((n) => (
                                        <div
                                            key={n}
                                            className="h-16 rounded-xl bg-white/80 dark:bg-zinc-900 border border-slate-200/70 dark:border-zinc-800 animate-pulse"
                                        />
                                    ))}
                                </div>
                            </div>
                        ) : (
                            <div className="flex-1 overflow-y-auto p-6 md:p-8 flex flex-col justify-center max-w-3xl mx-auto w-full space-y-6">
                                <div className="text-center space-y-2">
                                    <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white dark:bg-zinc-900 border border-slate-200/90 dark:border-zinc-800 text-[11px] font-semibold text-slate-700 dark:text-zinc-300 shadow-2xs">
                                        <SparklesIcon className="w-3.5 h-3.5 text-[#5E43EC]" />
                                        <span>Autonomous Brief-to-Shortlist Agent · Isolated MongoDB</span>
                                    </div>
                                    <h2 className="text-lg font-extrabold tracking-tight text-slate-900 dark:text-white">
                                        Turn Any Brand Brief Into a Grounded Shortlist in ~20s
                                    </h2>
                                    <p className="text-xs text-slate-500 max-w-xl mx-auto leading-relaxed">
                                        Pick a sample brief below or paste your own WhatsApp brief on the left, then click{" "}
                                        <strong className="text-slate-800 dark:text-zinc-200">Run Monkey AI</strong>.
                                    </p>
                                </div>

                                {/* 3 Quick-Load Preset Brief Cards */}
                                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                                    {PRESET_BRIEFS.map((p) => {
                                        const isActive = briefInput.trim() === p.brief.trim();
                                        return (
                                            <button
                                                key={p.id}
                                                type="button"
                                                onClick={() => {
                                                    setBriefInput(p.brief);
                                                    toast.success(`Loaded "${p.title}" brief`);
                                                }}
                                                className={`text-left p-3.5 rounded-xl border transition-all cursor-pointer flex flex-col gap-1.5 ${
                                                    isActive
                                                        ? "bg-white dark:bg-zinc-900 border-[#18181B] dark:border-[#FFE600] ring-1 ring-[#18181B]/10 shadow-xs"
                                                        : "bg-white/85 dark:bg-zinc-900/70 border-slate-200/80 dark:border-zinc-800 hover:border-slate-400"
                                                }`}
                                            >
                                                <div className="flex items-center justify-between gap-2">
                                                    <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-[#FFE600]/40 text-slate-900 dark:bg-[#FFE600] dark:text-slate-950">
                                                        {p.tag}
                                                    </span>
                                                    {isActive && <CheckIcon className="w-3.5 h-3.5 text-emerald-600" />}
                                                </div>
                                                <div className="text-xs font-bold text-slate-900 dark:text-white pt-0.5">
                                                    {p.title}
                                                </div>
                                                <div className="text-[11px] text-slate-500 leading-snug">
                                                    {p.subtitle}
                                                </div>
                                            </button>
                                        );
                                    })}
                                </div>

                                {/* 4-Stage Pipeline Preview Strip */}
                                <div className="grid grid-cols-2 md:grid-cols-4 gap-2.5 pt-1">
                                    {[
                                        { step: "01", title: "Product & Brief", desc: "Scrapes URL & splits buckets", Icon: TargetIcon },
                                        { step: "02", title: "Hybrid RRF Search", desc: "NumPy cosine + BM25 (<35ms)", Icon: LayersIcon },
                                        { step: "03", title: "Quote Grounding", desc: "100% verbatim dossier checks", Icon: ShieldCheckIcon },
                                        { step: "04", title: "₹ Budget Mixes", desc: "Deterministic Python knapsack", Icon: IndianRupeeIcon },
                                    ].map(({ step, title, desc, Icon }) => (
                                        <div
                                            key={step}
                                            className="p-3 rounded-xl bg-white/75 dark:bg-zinc-900/60 border border-slate-200/70 dark:border-zinc-800 space-y-1"
                                        >
                                            <div className="flex items-center justify-between">
                                                <span className="text-[10px] font-mono font-bold text-slate-400">{step}</span>
                                                <Icon className="w-3.5 h-3.5 text-[#5E43EC]" />
                                            </div>
                                            <div className="text-[11.5px] font-bold text-slate-900 dark:text-white">{title}</div>
                                            <div className="text-[10.5px] text-slate-500">{desc}</div>
                                        </div>
                                    ))}
                                </div>
                            </div>
                        )
                    ) : (
                        <>
                            {/* Parsed Constraints Summary Header + Tabs */}
                            <div className="px-5 pt-4 pb-3 border-b border-slate-200/80 dark:border-zinc-800 bg-white dark:bg-[#18181B] space-y-3 shrink-0">
                                {sessionDoc.parsed_constraints && (
                                    <div className="flex items-center justify-between flex-wrap gap-2">
                                        <div>
                                            <div className="flex items-center gap-2 flex-wrap">
                                                <span className="text-sm font-bold text-slate-900 dark:text-white">
                                                    {sessionDoc.parsed_constraints.brand_name} — {sessionDoc.parsed_constraints.product_name}
                                                </span>
                                                <span className="text-[10.5px] font-semibold px-2 py-0.5 rounded-full bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-300">
                                                    {sessionDoc.parsed_constraints.deliverables}
                                                </span>
                                                <span className="text-[10.5px] font-semibold px-2 py-0.5 rounded-full bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300">
                                                    {sessionDoc.parsed_constraints.geo}
                                                </span>
                                            </div>
                                        </div>
                                        <div className="flex items-center gap-2 flex-wrap">
                                            {sessionDoc.parsed_constraints.max_rate_per_creator_inr ? (
                                                <div className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-50 dark:bg-indigo-950/50 border border-indigo-200 text-xs font-bold text-indigo-800 dark:text-indigo-200">
                                                    <span>Cap: ≤{fmtInr(sessionDoc.parsed_constraints.max_rate_per_creator_inr)}/creator</span>
                                                </div>
                                            ) : null}
                                            {sessionDoc.parsed_constraints.budget_inr ? (
                                                <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#FFE600]/25 border border-[#18181B]/15 text-xs font-bold text-slate-900 dark:text-[#FFE600]">
                                                    <IndianRupeeIcon className="w-3.5 h-3.5" />
                                                    <span>
                                                        Total: {fmtInr(sessionDoc.parsed_constraints.budget_inr)} ({sessionDoc.parsed_constraints.target_closures_min}–{sessionDoc.parsed_constraints.target_closures_max} closures)
                                                    </span>
                                                </div>
                                            ) : null}
                                        </div>
                                    </div>
                                )}

                                {/* Artifact Tabs: Buckets + ₹ Budget Mixes */}
                                <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
                                    {bucketsList.map((b) => (
                                        <button
                                            key={b.bucket_id}
                                            type="button"
                                            onClick={() => setActiveTab(b.bucket_id)}
                                            className={`px-3 py-1.5 rounded-lg text-xs font-semibold shrink-0 transition-colors cursor-pointer ${
                                                activeTab === b.bucket_id
                                                    ? "bg-[#18181B] text-white dark:bg-white dark:text-slate-900"
                                                    : "bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 hover:bg-slate-200/70"
                                            }`}
                                        >
                                            {b.name} ({b.creators.length})
                                        </button>
                                    ))}
                                    {portfolios.length > 0 && (
                                        <button
                                            type="button"
                                            onClick={() => setActiveTab("portfolios")}
                                            className={`px-3 py-1.5 rounded-lg text-xs font-semibold shrink-0 transition-colors inline-flex items-center gap-1 cursor-pointer ${
                                                activeTab === "portfolios"
                                                    ? "bg-[#5E43EC] text-white"
                                                    : "bg-[#5E43EC]/10 text-[#5E43EC] dark:text-violet-300 hover:bg-[#5E43EC]/20"
                                            }`}
                                        >
                                            <IndianRupeeIcon className="w-3 h-3" />
                                            <span>Budget Mixes ({portfolios.length})</span>
                                        </button>
                                    )}
                                </div>
                            </div>

                            {/* Artifact Content Area */}
                            <div className="flex-1 overflow-y-auto p-4 md:p-5 space-y-3">
                                {activeTab === "portfolios" ? (
                                    <div className="space-y-4">
                                        {portfolios.map((opt, idx) => (
                                            <div
                                                key={opt.option_name}
                                                className="p-4 rounded-2xl border border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 shadow-2xs space-y-3"
                                            >
                                                <div className="flex items-start justify-between flex-wrap gap-2">
                                                    <div>
                                                        <div className="flex items-center gap-2">
                                                            <span className="px-2 py-0.5 rounded-md bg-[#FFE600] text-slate-950 text-[10px] font-extrabold">
                                                                OPTION {idx + 1}
                                                            </span>
                                                            <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                                                                {opt.option_name}
                                                            </h3>
                                                        </div>
                                                        <p className="text-xs text-slate-500 mt-0.5">{opt.strategy_note}</p>
                                                    </div>
                                                    <div className="text-right">
                                                        <div className="text-sm font-extrabold text-slate-900 dark:text-white tabular-nums">
                                                            {fmtInr(opt.total_cost_inr)}{" "}
                                                            <span className="text-xs font-medium text-slate-400">
                                                                / {fmtInr(opt.budget_inr)} ({opt.utilization_pct}%)
                                                            </span>
                                                        </div>
                                                        <div className="text-[11px] text-emerald-700 dark:text-emerald-400 font-semibold tabular-nums">
                                                            {opt.creators.length} creators · {fmtCompact(opt.total_followers)} followers · ~{fmtCompact(opt.est_total_reach_views)} reach
                                                            {opt.est_cpv_inr ? ` · ₹${opt.est_cpv_inr} CPV` : ""}
                                                        </div>
                                                    </div>
                                                </div>

                                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                                    {opt.creators.map((c) => (
                                                        <div
                                                            key={c.canonical_creator_id}
                                                            className="p-2.5 rounded-xl border border-slate-200/70 dark:border-zinc-800 bg-[#FAF9F5] dark:bg-zinc-950 flex items-center justify-between gap-2 text-xs"
                                                        >
                                                            <div className="min-w-0">
                                                                <a
                                                                    href={c.profile_url}
                                                                    target="_blank"
                                                                    rel="noreferrer"
                                                                    className="font-bold text-slate-900 dark:text-white hover:underline truncate block"
                                                                >
                                                                    {c.full_name}{" "}
                                                                    <span className="text-[#5E43EC] font-medium">
                                                                        {c.primary_handle}
                                                                    </span>
                                                                </a>
                                                                <div className="text-[10.5px] text-slate-500">
                                                                    {c.platform_stats.ig_followers_raw} · {c.category} · Fit {Math.round(c.fit_score * 100)}%
                                                                </div>
                                                            </div>
                                                            <div className="text-right shrink-0">
                                                                <div className="font-bold text-slate-900 dark:text-white tabular-nums">
                                                                    {fmtInr(c.display_rate_inr)}
                                                                </div>
                                                                <span className="text-[9.5px] uppercase font-semibold text-slate-400">
                                                                    {c.display_rate_source}
                                                                </span>
                                                            </div>
                                                        </div>
                                                    ))}
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                ) : activeBucket ? (
                                    <div className="space-y-2.5">
                                        {activeBucket.creators.map((c, idx) => {
                                            const dec = decisions[c.canonical_creator_id];
                                            return (
                                                <div
                                                    key={c.canonical_creator_id}
                                                    className={`p-3.5 rounded-xl border bg-white dark:bg-zinc-900 transition-all flex flex-col gap-2 shadow-2xs ${
                                                        dec === "approved"
                                                            ? "border-emerald-400 ring-1 ring-emerald-200"
                                                            : dec === "rejected"
                                                              ? "border-rose-300 opacity-60"
                                                              : "border-slate-200/90 dark:border-zinc-800 hover:border-slate-300"
                                                    }`}
                                                >
                                                    <div className="flex items-start justify-between gap-3 flex-wrap">
                                                        <div className="flex items-start gap-2.5 min-w-0">
                                                            <span className="text-[11px] font-bold text-slate-400 w-5 pt-1 shrink-0 tabular-nums">
                                                                #{idx + 1}
                                                            </span>
                                                            <div className="size-10 rounded-full bg-gradient-to-tr from-amber-500 via-rose-500 to-[#5E43EC] p-0.5 shrink-0">
                                                                <div className="size-full rounded-full bg-white dark:bg-zinc-900 flex items-center justify-center font-bold text-xs text-slate-900 dark:text-white overflow-hidden relative">
                                                                    <span>{c.full_name?.[0]?.toUpperCase() || "C"}</span>
                                                                    {c.avatar_url && (
                                                                        <img
                                                                            src={c.avatar_url}
                                                                            alt=""
                                                                            loading="lazy"
                                                                            referrerPolicy="no-referrer"
                                                                            className="size-full object-cover absolute inset-0"
                                                                            onError={(e) => {
                                                                                (e.currentTarget as HTMLImageElement).style.display = "none";
                                                                            }}
                                                                        />
                                                                    )}
                                                                </div>
                                                            </div>
                                                            <div className="min-w-0">
                                                                <div className="flex items-center gap-1.5 flex-wrap">
                                                                    <span className="font-bold text-xs text-slate-900 dark:text-white">
                                                                        {c.full_name}
                                                                    </span>
                                                                    <a
                                                                        href={c.profile_url}
                                                                        target="_blank"
                                                                        rel="noreferrer"
                                                                        className="text-[11px] text-[#5E43EC] hover:underline inline-flex items-center gap-0.5"
                                                                    >
                                                                        <span>{c.primary_handle}</span>
                                                                        <ExternalLinkIcon className="w-2.5 h-2.5" />
                                                                    </a>
                                                                    <span className="px-1.5 py-0.2 rounded bg-slate-100 dark:bg-zinc-800 text-[10px] font-bold text-slate-800 dark:text-zinc-200 tabular-nums">
                                                                        {c.platform_stats.ig_followers_raw}
                                                                    </span>
                                                                    {c.platform_stats.ig_er_pct > 0 && (
                                                                        <span className="px-1.5 py-0.2 rounded bg-purple-50 dark:bg-purple-950/50 text-[10px] font-semibold text-purple-700 dark:text-purple-300 tabular-nums">
                                                                            {c.platform_stats.ig_er_pct}% ER
                                                                        </span>
                                                                    )}
                                                                    {c.platform_stats.yt_long_avg_views > 0 && (
                                                                        <span className="px-1.5 py-0.2 rounded bg-red-50 dark:bg-red-950/50 text-[10px] font-semibold text-red-700 dark:text-red-300 tabular-nums">
                                                                            YT {fmtCompact(c.platform_stats.yt_long_avg_views)} avg ✓
                                                                        </span>
                                                                    )}
                                                                </div>

                                                                <div className="flex items-center flex-wrap gap-1 mt-1">
                                                                    <span className="px-2 py-0.2 rounded-full bg-slate-900 text-white dark:bg-zinc-800 text-[10px] font-semibold">
                                                                        {c.category}
                                                                    </span>
                                                                    {c.sub_genres.slice(0, 3).map((sg) => (
                                                                        <span
                                                                            key={sg}
                                                                            className="px-1.5 py-0.2 rounded bg-[#FAF9F5] dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 border border-slate-200/70 text-[10px]"
                                                                        >
                                                                            {sg}
                                                                        </span>
                                                                    ))}
                                                                    {c.city && (
                                                                        <span className="inline-flex items-center gap-0.5 text-[10px] text-slate-500">
                                                                            <MapPinIcon className="w-2.5 h-2.5" />
                                                                            {c.city}
                                                                        </span>
                                                                    )}
                                                                </div>
                                                            </div>
                                                        </div>

                                                        {/* Right: AI Fit Score + Display Rate Provenance */}
                                                        <div className="flex items-center gap-3 shrink-0">
                                                            <div className="text-right">
                                                                <div className="text-xs font-extrabold text-slate-900 dark:text-white tabular-nums">
                                                                    {fmtInr(c.display_rate_inr)}
                                                                </div>
                                                                <span
                                                                    className={`text-[9.5px] font-bold uppercase px-1.5 py-0.2 rounded ${
                                                                        c.display_rate_source === "verified"
                                                                            ? "bg-emerald-50 text-emerald-700"
                                                                            : c.display_rate_source === "intake"
                                                                              ? "bg-blue-50 text-blue-700"
                                                                              : "bg-slate-100 text-slate-500"
                                                                    }`}
                                                                >
                                                                    {c.display_rate_source}
                                                                </span>
                                                            </div>
                                                            <div className="px-2.5 py-1 rounded-xl bg-[#FFE600]/25 border border-[#18181B]/15 text-center">
                                                                <div className="text-xs font-extrabold text-slate-900 dark:text-[#FFE600] tabular-nums">
                                                                    {Math.round(c.fit_score * 100)}%
                                                                </div>
                                                                <div className="text-[9px] font-semibold text-slate-600 dark:text-zinc-400">
                                                                    AI Fit
                                                                </div>
                                                            </div>
                                                        </div>
                                                    </div>

                                                    {/* Grounded Reason + Verbatim Quote */}
                                                    <div className="pl-7 flex items-center justify-between flex-wrap gap-2 text-[11px] bg-[#FAF9F5] dark:bg-zinc-950/60 px-3 py-1.5 rounded-lg border border-slate-100 dark:border-zinc-800">
                                                        <div className="flex items-center flex-wrap gap-2 text-slate-700 dark:text-zinc-300">
                                                            <span>{c.fit_reason}</span>
                                                            {c.evidence_quote && (
                                                                <span
                                                                    className={`inline-flex items-center gap-1 px-1.5 py-0.2 rounded text-[10px] font-medium ${
                                                                        c.quote_verified
                                                                            ? "bg-emerald-50 text-emerald-800 border border-emerald-200/80"
                                                                            : "bg-amber-50 text-amber-800 border border-amber-200/80"
                                                                    }`}
                                                                >
                                                                    <QuoteIcon className="w-2.5 h-2.5" />
                                                                    <span>“{c.evidence_quote}”</span>
                                                                    {c.quote_verified && <ShieldCheckIcon className="w-2.5 h-2.5 text-emerald-600" />}
                                                                </span>
                                                            )}
                                                            {c.memory_boost && (
                                                                <span className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded bg-indigo-50 text-indigo-700 text-[10px] font-semibold">
                                                                    <ZapIcon className="w-2.5 h-2.5" /> Memory Boost
                                                                </span>
                                                            )}
                                                        </div>
                                                    </div>

                                                    {/* Contact & HITL Actions Footer */}
                                                    <div className="pl-7 flex items-center justify-between flex-wrap gap-2 pt-0.5">
                                                        <div className="flex items-center flex-wrap gap-3 text-[11px] text-slate-500">
                                                            {c.contact.email && (
                                                                <span className="inline-flex items-center gap-1 text-slate-700 dark:text-zinc-300 font-medium">
                                                                    <MailIcon className="w-3 h-3 text-emerald-600" />
                                                                    {c.contact.email}
                                                                </span>
                                                            )}
                                                            {c.contact.whatsapp && (
                                                                <span className="inline-flex items-center gap-1 text-emerald-700 font-medium">
                                                                    <PhoneIcon className="w-3 h-3" />
                                                                    {c.contact.whatsapp}
                                                                </span>
                                                            )}
                                                            {c.contact.agency && (
                                                                <span className="inline-flex items-center gap-1 text-purple-700 font-medium">
                                                                    <Building2Icon className="w-3 h-3" />
                                                                    {c.contact.agency}
                                                                </span>
                                                            )}
                                                        </div>

                                                        <div className="flex items-center gap-1.5">
                                                            <button
                                                                type="button"
                                                                onClick={() => handleFeedback(c, "approved")}
                                                                className={`h-7 px-2 rounded-md border text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer ${
                                                                    dec === "approved"
                                                                        ? "bg-emerald-600 text-white border-emerald-600"
                                                                        : "bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-700 text-slate-600 hover:bg-emerald-50 hover:text-emerald-700"
                                                                }`}
                                                            >
                                                                <ThumbsUpIcon className="w-3 h-3" />
                                                                <span>Approve</span>
                                                            </button>
                                                            <button
                                                                type="button"
                                                                onClick={() => handleFeedback(c, "rejected")}
                                                                className={`h-7 px-2 rounded-md border text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer ${
                                                                    dec === "rejected"
                                                                        ? "bg-rose-600 text-white border-rose-600"
                                                                        : "bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-700 text-slate-600 hover:bg-rose-50 hover:text-rose-700"
                                                                }`}
                                                            >
                                                                <ThumbsDownIcon className="w-3 h-3" />
                                                                <span>Reject</span>
                                                            </button>
                                                            <button
                                                                type="button"
                                                                disabled={swappingId === c.canonical_creator_id}
                                                                onClick={() => handleSwap(activeBucket.bucket_id, c)}
                                                                className="h-7 px-2.5 rounded-md border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-[#FFE600]/30 text-[11px] font-semibold text-slate-700 dark:text-zinc-200 inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                                                                title="Exclude this creator & re-run only this bucket"
                                                            >
                                                                <ArrowLeftRightIcon className={`w-3 h-3 ${swappingId === c.canonical_creator_id ? "animate-spin" : ""}`} />
                                                                <span>Swap</span>
                                                            </button>
                                                        </div>
                                                    </div>
                                                </div>
                                            );
                                        })}
                                    </div>
                                ) : null}
                            </div>
                        </>
                    )}
                </div>
            </div>
        </div>
    );
}
