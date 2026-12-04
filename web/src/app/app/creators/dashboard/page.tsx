import React, { useCallback, useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { motion } from "framer-motion";
import {
    ActivityIcon,
    ArrowUpRightIcon,
    CalendarIcon,
    CheckCircle2Icon,
    ClockIcon,
    ExternalLinkIcon,
    FilterIcon,
    GitForkIcon,
    LayersIcon,
    MailIcon,
    MapPinIcon,
    PhoneIcon,
    PlusIcon,
    RefreshCwIcon,
    ReplyIcon,
    SendIcon,
    ShieldCheckIcon,
    SparklesIcon,
    TrendingUpIcon,
    UsersIcon,
    VideoIcon,
    ZapIcon,
} from "lucide-react";
import { authHeaders } from "@/lib/api/standaloneMock";
import { Page, PageBody, PageTopbar, TopbarAction } from "@/components/layout/Page";

interface MetaTokenTelemetry {
    label: string;
    igBusinessId: string;
    igUsername: string | null;
    isValid: boolean;
    status: "active" | "cooldown" | "expired";
    callsLastHour: number;
    hourlyLimit: number;
    callsLast24h: number;
    dailyLimit: number;
    cooldownRemainingSec: number;
    daysRemaining: number | null;
    neverExpires: boolean;
}

interface DailyProgressPayload {
    dailyQuota: number;
    hydrated24h: number;
    new24h: number;
    newRange?: number;
    indiaNewToday?: number;
    indiaNewRange?: number;
    hydrated1h: number;
    emails24h: number;
    yt24h: number;
    india24h: number;
    queue: {
        pending: number;
        processing: number;
        completed: number;
        skipped: number;
        failed: number;
        lookalikeProvider: string;
    };
    metaTokens: MetaTokenTelemetry[];
    hourlySeries: { hour_label: string; count: number }[];
    categories: { category: string; count: number; email_ready: number; yt_linked: number }[];
    recentCreators: {
        id: string;
        handle: string;
        fullName: string;
        avatarUrl: string | null;
        profileUrl: string;
        followersCount: number;
        followersRaw: string | null;
        category: string;
        city: string | null;
        primaryEmail: string | null;
        whatsappNumber: string | null;
        indiaSignal: boolean;
        youtubeUrl: string | null;
        youtubeSubs: string | null;
        erPct: string | null;
        updatedAt: string;
    }[];
    activeSeeds: {
        seedHandle: string;
        total: number;
        completed: number;
        pending: number;
        skipped: number;
        last_active: string;
    }[];
    tiers?: { tier: string; count: number; email_ready: number }[];
    cities?: { city: string; count: number; email_ready: number }[];
    languages?: { language: string; count: number }[];
    agencies?: { agency: string; count: number }[];
    outreachAndForm?: {
        sentToday: number;
        sentRange: number;
        sentLifetime: number;
        openedToday: number;
        openedRange: number;
        openRatePct: number;
        bouncedToday: number;
        bouncedRange: number;
        bounceRatePct: number;
        repliedToday: number;
        repliedRange: number;
        replyRatePct: number;
        invitesSent: number;
        formOpenedTotal: number;
        formPartialTotal: number;
        formFilledTotal: number;
        formOpenedToday: number;
        formOpenedRange?: number;
        formPartialToday: number;
        formPartialRange?: number;
        formFilledToday: number;
        formFilledRange?: number;
        formConversionPct: number;
    };
    dbTotals: {
        totalAll: number;
        verifiedIndian: number;
        emailReady: number;
        whatsappReady: number;
        ytApiV3: number;
        withCity?: number;
        withAiSummary?: number;
        enriched100: number;
        outreachSent?: number;
        outreachOpened?: number;
        outreachReplied?: number;
    };
    generatedAt: string;
}

const TEN_SAMPLE_SEEDS = [
    { handle: "rahulkumarkhurana01", niche: "Tech", tier: "Micro 31K" },
    { handle: "thestylepoint.in", niche: "Fashion", tier: "Micro 28K" },
    { handle: "studybuddyts", niche: "Education", tier: "Micro 40K" },
    { handle: "meenakshiuphar", niche: "Traveller", tier: "Micro 69K" },
    { handle: "theskintellectualgirl", niche: "Skincare", tier: "Macro 206K" },
    { handle: "javi_show_", niche: "Fitness", tier: "Macro 225K" },
    { handle: "kannav_bhardwaj", niche: "Gaming", tier: "Macro 370K" },
    { handle: "the.finance.engineer", niche: "Finance", tier: "Macro 375K" },
    { handle: "riseandshinefamily", niche: "Home Decor", tier: "Macro 379K" },
    { handle: "cookingwithreshu_", niche: "Food Blogger", tier: "Macro 453K" },
];

const RANGE_OPTIONS = [
    { id: "1", label: "Today" },
    { id: "7", label: "7 Days" },
    { id: "30", label: "30 Days" },
    { id: "90", label: "90 Days" },
] as const;

function fmtCompact(n?: number | null): string {
    if (!n || n <= 0) return "0";
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
    return n.toLocaleString("en-IN");
}

function timeAgo(iso?: string): string {
    if (!iso) return "";
    const sec = Math.max(1, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
    if (sec < 60) return `${sec}s ago`;
    if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
    if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
    return `${Math.floor(sec / 86400)}d ago`;
}

export default function CreatorDashboardPage() {
    const navigate = useNavigate();
    const [rangeDays, setRangeDays] = useState<"1" | "7" | "30" | "90">("7");
    const [selectedCategory, setSelectedCategory] = useState<string>("");
    const [data, setData] = useState<DailyProgressPayload | null>(null);
    const [loading, setLoading] = useState(true);
    const [refreshing, setRefreshing] = useState(false);

    const fetchProgress = useCallback(async (silent = false) => {
        if (!silent) setRefreshing(true);
        try {
            const params = new URLSearchParams({ days: rangeDays });
            if (selectedCategory) params.set("category", selectedCategory);
            const res = await fetch(`/api/creators/harvest/daily-progress?${params.toString()}`, { headers: authHeaders() });
            if (res.ok) {
                const json = await res.json();
                setData(json);
            }
        } catch {
            // keep last snapshot
        } finally {
            setLoading(false);
            setRefreshing(false);
        }
    }, [rangeDays, selectedCategory]);

    useEffect(() => {
        fetchProgress();
        const timer = setInterval(() => fetchProgress(true), 15_000);
        return () => clearInterval(timer);
    }, [fetchProgress]);

    const quota = data?.dailyQuota || 8640;
    const hydrated24h = data?.hydrated24h || 0;
    const hydrated1h = data?.hydrated1h || 0;
    const quotaPct = Math.min(100, Math.round((hydrated24h / Math.max(1, quota)) * 100));
    const isActivelyHarvesting = Boolean(
        hydrated1h > 0 || (data?.queue?.processing || 0) > 0 || (data?.queue?.pending || 0) > 0
    );

    // Outreach & Form Funnel metrics strictly scoped to Troops Outreach (tbmtroop.com)
    const of = data?.outreachAndForm;
    const rangeLabel = rangeDays === "1" ? "Today" : `${rangeDays}d`;
    const sentCount = Number((rangeDays === "1" ? of?.sentToday : of?.sentRange) ?? 0);
    const openedCount = Number((rangeDays === "1" ? of?.openedToday : of?.openedRange) ?? 0);
    const bouncedCount = Number((rangeDays === "1" ? of?.bouncedToday : of?.bouncedRange) ?? 0);
    const repliesCount = Number((rangeDays === "1" ? of?.repliedToday : of?.repliedRange) ?? 0);
    const openRate = sentCount > 0 ? Math.min(100, Number(((openedCount / sentCount) * 100).toFixed(1))) : Number(of?.openRatePct || 0);
    const replyRate = sentCount > 0 ? Math.min(100, Number(((repliesCount / sentCount) * 100).toFixed(1))) : Number(of?.replyRatePct || 0);
    const bounceRate = sentCount > 0 ? Math.min(100, Number(((bouncedCount / sentCount) * 100).toFixed(1))) : Number(of?.bounceRatePct || 0);

    const handleExportCsv = () => {
        if (!data) return;
        const rows = [
            ["Metric", "Today (24h)", `Range (${rangeLabel})`, "Total / Lifetime"],
            ["Verified Indian Creators", String(data.india24h || 0), "-", String(data.dbTotals.verifiedIndian || 0)],
            ["Daily Harvest Quota", String(hydrated24h), `${quotaPct}%`, String(quota)],
            ["Emails Sent", String(of?.sentToday || 0), String(of?.sentRange || 0), String(of?.sentLifetime || 0)],
            ["Emails Opened", String(of?.openedToday || 0), String(of?.openedRange || 0), `${openRate}%`],
            ["Emails Bounced", String(of?.bouncedToday || 0), String(of?.bouncedRange || 0), `${bounceRate}%`],
            ["Emails Replied", String(of?.repliedToday || 0), String(of?.repliedRange || 0), `${replyRate}%`],
            ["Intake Form Opened", String(of?.formOpenedToday || 0), "-", String(of?.formOpenedTotal || 0)],
            ["Intake Form Partial", String(of?.formPartialToday || 0), "-", String(of?.formPartialTotal || 0)],
            ["Intake Form Filled (100%)", String(of?.formFilledToday || 0), "-", String(of?.formFilledTotal || 0)],
        ];
        const csv = rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(",")).join("\n");
        const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `tbm-creator-dashboard-${rangeLabel}-${new Date().toISOString().slice(0, 10)}.csv`;
        a.click();
        URL.revokeObjectURL(url);
    };

    // Hourly series with capped outlier scale so normal 40–100/hr bars remain clearly visible alongside a 2K batch spike
    const hourlySeries = data?.hourlySeries || [];
    const sortedCounts = [...hourlySeries].map((h) => h.count).sort((a, b) => a - b);
    const p85Max = sortedCounts.length > 0 ? sortedCounts[Math.min(sortedCounts.length - 1, Math.floor(sortedCounts.length * 0.85))] : 100;
    const visualCap = Math.max(50, p85Max * 1.4);
    const peakHour = Math.max(0, ...hourlySeries.map((h) => h.count));

    const seedByHandle = new Map(
        (data?.activeSeeds || []).map((s) => [s.seedHandle.toLowerCase().replace(/^@+/, ""), s])
    );

    const formTotalEngaged = Math.max(
        1,
        (of?.invitesSent || 0) + (of?.formOpenedTotal || 0) + (of?.formPartialTotal || 0) + (of?.formFilledTotal || 0)
    );

    const formFilledInRange = rangeDays === "1" ? (of?.formFilledToday || 0) : (of?.formFilledRange ?? of?.formFilledTotal ?? 0);

    return (
        <Page>
            <PageTopbar
                eyebrow="Creator Dashboard"
                badges={
                    <div className="flex items-center gap-1.5">
                        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium border border-stone-200/90 bg-[#FAF9F5] text-slate-700">
                            <span
                                className={`size-1.5 rounded-full ${
                                    isActivelyHarvesting ? "bg-emerald-500 animate-pulse" : "bg-stone-400"
                                }`}
                            />
                            {isActivelyHarvesting ? "8K/Day Live" : "Standby"}
                        </span>
                        {selectedCategory && (
                            <button
                                type="button"
                                onClick={() => setSelectedCategory("")}
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-[#18181B] text-white cursor-pointer hover:bg-slate-800 transition-colors"
                            >
                                <span>{selectedCategory}</span>
                                <span className="text-white/60">×</span>
                            </button>
                        )}
                    </div>
                }
            >
                {/* Niche / Category Filter */}
                <div className="relative inline-flex items-center shrink-0">
                    <FilterIcon className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 pointer-events-none" />
                    <select
                        value={selectedCategory}
                        onChange={(e) => setSelectedCategory(e.target.value)}
                        aria-label="Filter by Creator Niche"
                        className={`h-7 pl-7 pr-6 rounded-md border text-[12px] font-medium cursor-pointer transition-colors appearance-none ${
                            selectedCategory
                                ? "border-stone-900 bg-[#FAF9F5] text-slate-950 font-semibold"
                                : "border-stone-200/90 bg-white hover:border-stone-300 text-slate-700"
                        }`}
                    >
                        <option value="">All Niches ({(data?.categories || []).length || 16})</option>
                        {(data?.categories || []).map((c) => (
                            <option key={c.category} value={c.category}>
                                {c.category} ({c.count})
                            </option>
                        ))}
                    </select>
                </div>

                {/* Date Range Segmented Filter with Framer Motion layoutId */}
                <div className="inline-flex items-center gap-0.5 rounded-lg border border-stone-200/90 bg-[#FAF9F5] p-0.5 shrink-0">
                    {RANGE_OPTIONS.map((opt) => {
                        const active = rangeDays === opt.id;
                        return (
                            <button
                                key={opt.id}
                                type="button"
                                onClick={() => setRangeDays(opt.id)}
                                className={`relative h-6 px-2.5 rounded-md text-[12px] font-medium transition-colors cursor-pointer shrink-0 ${
                                    active ? "text-slate-950" : "text-slate-500 hover:text-slate-800"
                                }`}
                            >
                                {active && (
                                    <motion.span
                                        layoutId="creatorDashboardRangePill"
                                        transition={{ type: "spring", stiffness: 420, damping: 32 }}
                                        className="absolute inset-0 rounded-md bg-white border border-stone-200/80 shadow-2xs"
                                    />
                                )}
                                <span className="relative z-10">{opt.label}</span>
                            </button>
                        );
                    })}
                </div>

                <button
                    type="button"
                    onClick={() => fetchProgress(false)}
                    disabled={refreshing}
                    className="inline-flex items-center gap-1.5 px-2.5 h-7 rounded-md border border-stone-200/90 bg-white hover:border-stone-300 text-[12px] font-medium text-slate-700 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
                    title="Sync Telemetry"
                >
                    <RefreshCwIcon className={`w-3.5 h-3.5 text-slate-500 shrink-0 ${refreshing ? "animate-spin text-slate-900" : ""}`} />
                    <span>Sync</span>
                </button>

                <button
                    type="button"
                    onClick={handleExportCsv}
                    className="inline-flex items-center gap-1.5 px-2.5 h-7 rounded-md border border-stone-200/90 bg-white hover:border-stone-300 text-[12px] font-medium text-slate-700 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                    title="Export Report (CSV)"
                >
                    <CalendarIcon className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                    <span>Export CSV</span>
                </button>

                <TopbarAction
                    href="/app/creators/campaigns"
                    icon={<PlusIcon className="w-3.5 h-3.5 shrink-0" />}
                    className="whitespace-nowrap shrink-0"
                >
                    New Campaign
                </TopbarAction>
            </PageTopbar>

            <PageBody className="px-6 py-5 space-y-5 bg-[#FAF9F5]">
                {/* Row 1: Asymmetric Obsidian Command Hero — 8K/Day Harvester Progress + 2 Meta Token Status */}
                <motion.section
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.28, ease: "easeOut" }}
                    className="relative overflow-hidden rounded-2xl bg-[#111113] border border-white/10 text-white"
                >
                    <div
                        className="pointer-events-none absolute -top-24 -left-16 h-72 w-72 rounded-full blur-3xl"
                        style={{ background: "radial-gradient(circle, rgba(255,230,0,0.12) 0%, rgba(17,17,19,0) 72%)" }}
                    />

                    <div className="relative grid grid-cols-1 xl:grid-cols-12 divide-y xl:divide-y-0 xl:divide-x divide-white/10">
                        {/* Left 7 cols: 8K/Day Capacity & Velocity */}
                        <div className="xl:col-span-7 p-5 md:p-6 flex flex-col justify-between gap-4">
                            <div className="flex items-start justify-between gap-3 flex-wrap">
                                <div>
                                    <div className="flex items-center gap-2 text-[11px] uppercase tracking-[0.12em] text-zinc-400 font-medium">
                                        <span className={`size-1.5 rounded-full ${isActivelyHarvesting ? "bg-[#FFE600] animate-pulse" : "bg-zinc-500"}`} />
                                        <span>Autonomous Scouting Engine</span>
                                    </div>
                                    <h1 className="font-editorial text-[24px] md:text-[28px] font-normal tracking-tight text-white mt-1 leading-tight">
                                        8K/Day Harvester Capacity
                                    </h1>
                                    <p className="text-[12px] text-zinc-400 mt-0.5">
                                        Round-robin across Meta Graph tokens ($0) · YouTube API v3 · 10 Micro-to-Macro Indian seeds
                                    </p>
                                </div>

                                <Link
                                    to="/app/creators/harvest"
                                    className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md border border-white/15 bg-white/[0.04] hover:bg-white/[0.09] text-[12px] font-medium text-zinc-100 transition-colors shrink-0"
                                >
                                    <span>Tree Harvester</span>
                                    <ArrowUpRightIcon className="w-3.5 h-3.5 text-[#FFE600]" />
                                </Link>
                            </div>

                            {/* Capacity Rail */}
                            <div className="space-y-2">
                                <div className="flex items-baseline justify-between gap-3 flex-wrap">
                                    <div className="flex items-baseline gap-2 tabular-nums">
                                        <span className="text-3xl md:text-[34px] font-semibold tracking-tight text-white leading-none">
                                            {loading ? "…" : hydrated24h.toLocaleString("en-IN")}
                                        </span>
                                        <span className="text-[13px] text-zinc-400 font-medium">
                                            / {quota.toLocaleString("en-IN")} daily quota
                                        </span>
                                    </div>
                                    <div className="flex items-center gap-3 text-[12px] tabular-nums">
                                        <span className="text-[#FFE600] font-semibold">{quotaPct}% utilized</span>
                                        <span className="text-zinc-500">·</span>
                                        <span className="text-zinc-300">+{hydrated1h}/hr</span>
                                    </div>
                                </div>

                                {/* Animated #FFE600 Capacity Rail */}
                                <div className="relative h-2 w-full rounded-full bg-white/10 overflow-hidden">
                                    <motion.div
                                        initial={{ width: 0 }}
                                        animate={{ width: `${Math.max(2, quotaPct)}%` }}
                                        transition={{ duration: 0.7, ease: [0.22, 1, 0.36, 1] }}
                                        className="h-full rounded-full bg-[#FFE600]"
                                    />
                                </div>

                                <div className="flex items-center justify-between gap-3 flex-wrap text-[11px] text-zinc-400 tabular-nums pt-0.5">
                                    <div className="flex items-center gap-4 flex-wrap">
                                        <span>
                                            New 24h <strong className="text-white font-semibold">+{(data?.new24h || 0).toLocaleString()}</strong>
                                        </span>
                                        <span>
                                            Emails <strong className="text-emerald-400 font-semibold">{(data?.emails24h || 0).toLocaleString()}</strong>
                                        </span>
                                        <span>
                                            YouTube <strong className="text-zinc-200 font-semibold">{(data?.yt24h || 0).toLocaleString()}</strong>
                                        </span>
                                        <span>
                                            Queue <strong className="text-zinc-200 font-semibold">{(data?.queue.pending || 0).toLocaleString()}</strong>
                                        </span>
                                    </div>
                                    <span className="text-zinc-400">
                                        {Math.max(0, quota - hydrated24h).toLocaleString()} free calls remaining
                                    </span>
                                </div>
                            </div>
                        </div>

                        {/* Right 5 cols: 2 Meta Token Status Indicators */}
                        <div className="xl:col-span-5 p-5 md:p-6 flex flex-col justify-between gap-3.5 bg-white/[0.02]">
                            <div className="flex items-center justify-between gap-2">
                                <span className="text-[11px] uppercase tracking-[0.12em] text-zinc-400 font-medium">
                                    Meta Graph Token Pool
                                </span>
                                <span className="text-[11px] text-zinc-400 tabular-nums">
                                    {(data?.metaTokens || []).length || 2} active channels · $0/call
                                </span>
                            </div>

                            {data?.metaTokens && data.metaTokens.length > 0 ? (
                                <div className="space-y-2.5">
                                    {data.metaTokens.map((tok, idx) => {
                                        const poolCount = data.metaTokens.length || 1;
                                        const estHr = Math.min(tok.hourlyLimit, Math.max(tok.callsLastHour, Math.round(hydrated1h / poolCount)));
                                        const est24h = Math.max(tok.callsLast24h, Math.round(hydrated24h / poolCount));
                                        const dailyPct = Math.min(100, Math.round((est24h / Math.max(1, tok.dailyLimit)) * 100));
                                        const dotClass =
                                            tok.status === "expired"
                                                ? "bg-rose-400"
                                                : tok.status === "cooldown"
                                                  ? "bg-amber-400 animate-pulse"
                                                  : "bg-emerald-400";
                                        const statusLabel =
                                            tok.status === "expired"
                                                ? "Expired"
                                                : tok.status === "cooldown"
                                                  ? `Cooldown ${Math.ceil(tok.cooldownRemainingSec / 60)}m`
                                                  : tok.daysRemaining !== null
                                                    ? `${tok.daysRemaining}d left`
                                                    : "Active";

                                        return (
                                            <div
                                                key={tok.label}
                                                className="p-3 rounded-xl border border-white/10 bg-white/[0.03] space-y-2"
                                            >
                                                <div className="flex items-center justify-between gap-2">
                                                    <div className="flex items-center gap-2 min-w-0">
                                                        <span className={`size-2 rounded-full shrink-0 ${dotClass}`} />
                                                        <span className="text-[12.5px] font-medium text-white truncate">
                                                            Token {idx + 1} · {tok.igUsername ? `@${tok.igUsername}` : tok.label}
                                                        </span>
                                                    </div>
                                                    <span
                                                        className={`text-[11px] font-medium shrink-0 tabular-nums ${
                                                            tok.status === "expired"
                                                                ? "text-rose-400"
                                                                : tok.status === "cooldown"
                                                                  ? "text-amber-300"
                                                                  : "text-emerald-400"
                                                        }`}
                                                    >
                                                        {statusLabel}
                                                    </span>
                                                </div>

                                                <div className="h-1.5 w-full rounded-full bg-white/10 overflow-hidden">
                                                    <motion.div
                                                        initial={{ width: 0 }}
                                                        animate={{ width: `${Math.max(4, dailyPct)}%` }}
                                                        transition={{ duration: 0.6, delay: idx * 0.08 }}
                                                        className={`h-full rounded-full ${
                                                            dailyPct >= 90 ? "bg-amber-400" : "bg-[#FFE600]"
                                                        }`}
                                                    />
                                                </div>

                                                <div className="flex items-center justify-between text-[11px] text-zinc-400 tabular-nums">
                                                    <span>
                                                        {est24h.toLocaleString()}/{tok.dailyLimit.toLocaleString()} (24h · {dailyPct}%)
                                                    </span>
                                                    <span>{estHr}/{tok.hourlyLimit}/hr</span>
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                            ) : (
                                <div className="p-4 rounded-xl border border-white/10 bg-white/[0.03] text-[12px] text-zinc-400">
                                    Connecting to Meta Graph token telemetry…
                                </div>
                            )}

                            <div className="flex items-center justify-between text-[11px] text-zinc-400 pt-0.5 tabular-nums">
                                <span>Verified Indian (24h): <strong className="text-white">{(data?.india24h || 0).toLocaleString()}</strong></span>
                                <span>Provider: {(data?.queue.lookalikeProvider || "socialcrawl").toUpperCase()}</span>
                            </div>
                        </div>
                    </div>
                </motion.section>

                {/* Row 2: Unified Hairline 6-KPI Strip */}
                <motion.section
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.28, delay: 0.05, ease: "easeOut" }}
                    className="rounded-2xl border border-stone-200/90 bg-white overflow-hidden grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 divide-y md:divide-y-0 md:divide-x divide-stone-200/70"
                >
                    <button
                        type="button"
                        onClick={() => navigate("/app/creators")}
                        className="group text-left p-4 hover:bg-[#FAF9F5] transition-colors cursor-pointer flex flex-col justify-between gap-2"
                    >
                        <div className="flex items-center justify-between text-slate-500">
                            <span className="text-[11.5px] font-medium">New Indian ({rangeLabel})</span>
                            <UsersIcon className="w-3.5 h-3.5 text-slate-400 group-hover:text-slate-700 transition-colors" />
                        </div>
                        <div className="text-[22px] font-semibold tracking-tight text-slate-950 tabular-nums leading-none">
                            {loading ? "…" : `+${(rangeDays === "1" ? (data?.indiaNewToday || 0) : (data?.indiaNewRange || 0)).toLocaleString()}`}
                        </div>
                        <div className="text-[11px] text-slate-500 flex items-center justify-between tabular-nums">
                            <span className="truncate">{(data?.dbTotals.verifiedIndian || 0).toLocaleString()} total in DB</span>
                            <ArrowUpRightIcon className="w-3 h-3 shrink-0 text-slate-400 group-hover:text-slate-900" />
                        </div>
                    </button>

                    <button
                        type="button"
                        onClick={() => navigate("/app/creators/harvest")}
                        className="group text-left p-4 hover:bg-[#FAF9F5] transition-colors cursor-pointer flex flex-col justify-between gap-2"
                    >
                        <div className="flex items-center justify-between text-slate-500">
                            <span className="text-[11.5px] font-medium">Scouted Today</span>
                            <ZapIcon className="w-3.5 h-3.5 text-slate-400 group-hover:text-slate-700 transition-colors" />
                        </div>
                        <div className="text-[22px] font-semibold tracking-tight text-slate-950 tabular-nums leading-none">
                            {hydrated24h.toLocaleString()}{" "}
                            <span className="text-[12px] font-medium text-slate-400">/ {fmtCompact(quota)}</span>
                        </div>
                        <div className="text-[11px] text-emerald-700 font-medium flex items-center justify-between tabular-nums">
                            <span className="truncate">+{data?.new24h || 0} new · {quotaPct}%</span>
                            <ArrowUpRightIcon className="w-3 h-3 shrink-0 text-slate-400 group-hover:text-slate-900" />
                        </div>
                    </button>

                    <button
                        type="button"
                        onClick={() => navigate("/app/creators/campaigns")}
                        className="group text-left p-4 hover:bg-[#FAF9F5] transition-colors cursor-pointer flex flex-col justify-between gap-2"
                    >
                        <div className="flex items-center justify-between text-slate-500">
                            <span className="text-[11.5px] font-medium">Emails Sent ({rangeLabel})</span>
                            <SendIcon className="w-3.5 h-3.5 text-slate-400 group-hover:text-slate-700 transition-colors" />
                        </div>
                        <div className="text-[22px] font-semibold tracking-tight text-slate-950 tabular-nums leading-none">
                            {sentCount.toLocaleString()}
                        </div>
                        <div className="text-[11px] text-slate-500 flex items-center justify-between tabular-nums">
                            <span className="truncate">{(of?.sentToday || 0).toLocaleString()} today · {fmtCompact(of?.sentLifetime)} all</span>
                            <ArrowUpRightIcon className="w-3 h-3 shrink-0 text-slate-400 group-hover:text-slate-900" />
                        </div>
                    </button>

                    <button
                        type="button"
                        onClick={() => navigate("/app/creators/campaigns")}
                        className="group text-left p-4 hover:bg-[#FAF9F5] transition-colors cursor-pointer flex flex-col justify-between gap-2"
                    >
                        <div className="flex items-center justify-between text-slate-500">
                            <span className="text-[11.5px] font-medium">Open Rate ({rangeLabel})</span>
                            <MailIcon className="w-3.5 h-3.5 text-slate-400 group-hover:text-slate-700 transition-colors" />
                        </div>
                        <div className="text-[22px] font-semibold tracking-tight text-slate-950 tabular-nums leading-none">
                            {openRate.toFixed(1)}%
                        </div>
                        <div className="text-[11px] text-slate-500 flex items-center justify-between tabular-nums">
                            <span className="truncate">
                                {rangeDays === "1"
                                    ? `${openedCount.toLocaleString()} opens today`
                                    : `${(of?.openedToday || 0).toLocaleString()} today · ${openedCount.toLocaleString()} in ${rangeLabel}`}
                            </span>
                            <ArrowUpRightIcon className="w-3 h-3 shrink-0 text-slate-400 group-hover:text-slate-900" />
                        </div>
                    </button>

                    <button
                        type="button"
                        onClick={() => navigate("/app/creators/inbox")}
                        className="group text-left p-4 hover:bg-[#FAF9F5] transition-colors cursor-pointer flex flex-col justify-between gap-2"
                    >
                        <div className="flex items-center justify-between text-slate-500">
                            <span className="text-[11.5px] font-medium">Replies ({rangeLabel})</span>
                            <ReplyIcon className="w-3.5 h-3.5 text-slate-400 group-hover:text-slate-700 transition-colors" />
                        </div>
                        <div className="text-[22px] font-semibold tracking-tight text-slate-950 tabular-nums leading-none">
                            {repliesCount.toLocaleString()}{" "}
                            <span className="text-[12px] font-semibold text-emerald-600">{replyRate.toFixed(1)}%</span>
                        </div>
                        <div className={`text-[11px] font-medium flex items-center justify-between tabular-nums ${bounceRate > 5 ? "text-rose-600" : "text-slate-500"}`}>
                            <span className="truncate">Bounce {bounceRate.toFixed(1)}% ({bouncedCount})</span>
                            <ArrowUpRightIcon className="w-3 h-3 shrink-0 text-slate-400 group-hover:text-slate-900" />
                        </div>
                    </button>

                    <button
                        type="button"
                        onClick={() => navigate("/app/creators")}
                        className="group text-left p-4 hover:bg-[#FAF9F5] transition-colors cursor-pointer flex flex-col justify-between gap-2"
                    >
                        <div className="flex items-center justify-between text-slate-500">
                            <span className="text-[11.5px] font-medium">Intake Forms ({rangeLabel})</span>
                            <CheckCircle2Icon className="w-3.5 h-3.5 text-slate-400 group-hover:text-slate-700 transition-colors" />
                        </div>
                        <div className="text-[22px] font-semibold tracking-tight text-slate-950 tabular-nums leading-none">
                            {formFilledInRange.toLocaleString()}{" "}
                            <span className="text-[12px] font-medium text-slate-500">filled</span>
                        </div>
                        <div className="text-[11px] text-slate-500 flex items-center justify-between tabular-nums">
                            <span className="truncate">{(of?.formFilledTotal || 0).toLocaleString()} all-time · {of?.formConversionPct || 0}% conv</span>
                            <ArrowUpRightIcon className="w-3 h-3 shrink-0 text-slate-400 group-hover:text-slate-900" />
                        </div>
                    </button>
                </motion.section>

                {/* Row 3: Troops Email Outreach + Creator Intake Form Funnel */}
                <motion.section
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.28, delay: 0.09, ease: "easeOut" }}
                    className="grid grid-cols-1 xl:grid-cols-12 gap-4"
                >
                    {/* Left (7 cols): Troops Email Outreach */}
                    <div className="xl:col-span-7 p-5 rounded-2xl bg-white border border-stone-200/90 flex flex-col justify-between gap-4">
                        <div className="flex items-start justify-between flex-wrap gap-2">
                            <div>
                                <div className="flex items-center gap-2 flex-wrap">
                                    <h2 className="text-[14px] font-semibold text-slate-950 tracking-tight">
                                        Troops Email Outreach
                                    </h2>
                                    <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-[#FAF9F5] border border-stone-200/90 text-slate-600">
                                        tbmtroop.com
                                    </span>
                                    <span className="text-[11px] text-slate-400">
                                        {rangeDays === "1" ? "Last 24h" : `Last ${rangeDays} days`}
                                    </span>
                                </div>
                                <p className="text-[12px] text-slate-500 mt-0.5">
                                    Volume and deliverability for {rangeDays === "1" ? "the last 24 hours" : `the last ${rangeDays} days`} with today&apos;s delta
                                </p>
                            </div>
                            <span className="text-[12px] text-slate-500 tabular-nums">
                                All-time sent <strong className="text-slate-950 font-semibold">{(of?.sentLifetime || 0).toLocaleString()}</strong>
                            </span>
                        </div>

                        <div className="rounded-xl border border-stone-200/80 bg-[#FAF9F5]/60 overflow-hidden grid grid-cols-2 sm:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-stone-200/70">
                            {[
                                {
                                    label: "Sent",
                                    value: sentCount,
                                    sub: rangeDays === "1" ? `${(of?.sentLifetime || 0).toLocaleString()} all-time` : `+${(of?.sentToday || 0).toLocaleString()} today`,
                                    tone: "text-slate-950",
                                    meta: rangeLabel,
                                    dot: "bg-slate-900",
                                },
                                {
                                    label: "Opened",
                                    value: openedCount,
                                    sub: rangeDays === "1" ? "incl. prior sends" : `+${(of?.openedToday || 0).toLocaleString()} today`,
                                    tone: "text-slate-950",
                                    meta: `${openRate.toFixed(1)}%`,
                                    dot: "bg-slate-500",
                                },
                                {
                                    label: "Replied",
                                    value: repliesCount,
                                    sub: rangeDays === "1" ? "inbound today" : `+${(of?.repliedToday || 0).toLocaleString()} today`,
                                    tone: "text-emerald-700",
                                    meta: `${replyRate.toFixed(1)}%`,
                                    dot: "bg-emerald-500",
                                },
                                {
                                    label: "Bounced",
                                    value: bouncedCount,
                                    sub: rangeDays === "1" ? "0–3% optimal" : `+${(of?.bouncedToday || 0).toLocaleString()} today`,
                                    tone: bounceRate > 5 ? "text-rose-600" : "text-slate-700",
                                    meta: bounceRate <= 3 ? "Optimal" : `${bounceRate.toFixed(1)}%`,
                                    dot: bounceRate > 5 ? "bg-rose-500" : "bg-stone-400",
                                },
                            ].map((m) => (
                                <div key={m.label} className="p-3.5 space-y-1.5">
                                    <div className="flex items-center justify-between gap-1">
                                        <span className="inline-flex items-center gap-1.5 text-[11.5px] font-medium text-slate-500">
                                            <span className={`size-1.5 rounded-full ${m.dot}`} />
                                            {m.label}
                                        </span>
                                        <span className="text-[11px] font-medium text-slate-600 tabular-nums">
                                            {m.meta}
                                        </span>
                                    </div>
                                    <div className={`text-[22px] font-semibold tracking-tight tabular-nums leading-none ${m.tone}`}>
                                        {m.value.toLocaleString("en-IN")}
                                    </div>
                                    <div className="text-[11px] text-slate-500 truncate tabular-nums">{m.sub}</div>
                                </div>
                            ))}
                        </div>
                    </div>

                    {/* Right (5 cols): Creator Intake Form Funnel */}
                    <div className="xl:col-span-5 p-5 rounded-2xl bg-white border border-stone-200/90 flex flex-col justify-between gap-4">
                        <div className="flex items-start justify-between flex-wrap gap-2">
                            <div>
                                <div className="flex items-center gap-2">
                                    <h2 className="text-[14px] font-semibold text-slate-950 tracking-tight">
                                        Intake Form Funnel
                                    </h2>
                                    <span className="text-[11px] text-slate-400">
                                        {rangeDays === "1" ? "Last 24h" : `Last ${rangeDays} days`}
                                    </span>
                                </div>
                                <p className="text-[12px] text-slate-500 mt-0.5">
                                    Creators opening &amp; completing their rate-card intake form
                                </p>
                            </div>
                            <span className="text-[12px] text-slate-500 tabular-nums">
                                Conv <strong className="text-emerald-700 font-semibold">{of?.formConversionPct || 0}%</strong>
                            </span>
                        </div>

                        <div className="rounded-xl border border-stone-200/80 bg-[#FAF9F5]/60 overflow-hidden grid grid-cols-3 divide-x divide-stone-200/70">
                            {[
                                {
                                    label: "Opened",
                                    value: rangeDays === "1" ? (of?.formOpenedToday || 0) : (of?.formOpenedRange ?? of?.formOpenedTotal ?? 0),
                                    sub: `${(of?.formOpenedTotal || 0).toLocaleString()} all`,
                                    delta: `+${of?.formOpenedToday || 0}`,
                                    tone: "text-slate-950",
                                    dot: "bg-amber-500",
                                },
                                {
                                    label: "Partial",
                                    value: rangeDays === "1" ? (of?.formPartialToday || 0) : (of?.formPartialRange ?? of?.formPartialTotal ?? 0),
                                    sub: `${(of?.formPartialTotal || 0).toLocaleString()} all`,
                                    delta: `+${of?.formPartialToday || 0}`,
                                    tone: "text-slate-950",
                                    dot: "bg-slate-400",
                                },
                                {
                                    label: "100% Filled",
                                    value: formFilledInRange,
                                    sub: `${(of?.formFilledTotal || 0).toLocaleString()} all`,
                                    delta: `+${of?.formFilledToday || 0}`,
                                    tone: "text-emerald-700",
                                    dot: "bg-emerald-500",
                                },
                            ].map((m) => (
                                <div key={m.label} className="p-3.5 space-y-1.5">
                                    <div className="flex items-center justify-between gap-1">
                                        <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-500 truncate">
                                            <span className={`size-1.5 rounded-full shrink-0 ${m.dot}`} />
                                            {m.label}
                                        </span>
                                        <span className="text-[10.5px] font-medium text-slate-400 tabular-nums shrink-0">
                                            {m.delta}
                                        </span>
                                    </div>
                                    <div className={`text-[22px] font-semibold tracking-tight tabular-nums leading-none ${m.tone}`}>
                                        {m.value.toLocaleString("en-IN")}
                                    </div>
                                    <div className="text-[11px] text-slate-500 truncate tabular-nums">{m.sub}</div>
                                </div>
                            ))}
                        </div>

                        {/* All-time Funnel Conversion Bar */}
                        <div className="space-y-1.5">
                            <div className="flex items-center justify-between text-[11px] text-slate-500 tabular-nums">
                                <span>
                                    All-time: <strong className="text-slate-900">{(of?.formOpenedTotal || 0).toLocaleString()}</strong> opened →{" "}
                                    <strong className="text-slate-900">{(of?.formPartialTotal || 0).toLocaleString()}</strong> partial →{" "}
                                    <strong className="text-emerald-700">{(of?.formFilledTotal || 0).toLocaleString()}</strong> filled
                                </span>
                            </div>
                            <div className="w-full h-1.5 rounded-full bg-stone-100 overflow-hidden flex">
                                <div className="h-full bg-amber-500/80" style={{ width: `${Math.round(((of?.formOpenedTotal || 0) / formTotalEngaged) * 100)}%` }} />
                                <div className="h-full bg-slate-400" style={{ width: `${Math.max(4, Math.round(((of?.formPartialTotal || 0) / formTotalEngaged) * 100))}%` }} />
                                <div className="h-full bg-emerald-600" style={{ width: `${Math.max(6, Math.round(((of?.formFilledTotal || 0) / formTotalEngaged) * 100))}%` }} />
                            </div>
                        </div>
                    </div>
                </motion.section>

                {/* Row 4: 10 Diverse Micro-to-Macro Indian Niche Seeds */}
                <motion.section
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.28, delay: 0.12, ease: "easeOut" }}
                    className="rounded-2xl bg-white border border-stone-200/90 overflow-hidden"
                >
                    <div className="px-5 py-3.5 border-b border-stone-200/70 flex items-center justify-between gap-2 flex-wrap">
                        <div className="flex items-center gap-2 text-[13px] font-semibold text-slate-950">
                            <GitForkIcon className="w-3.5 h-3.5 text-slate-500" />
                            <span>10 Niche Rotation Seeds</span>
                            <span className="text-[11.5px] font-normal text-slate-500">Micro 28K → Macro 453K</span>
                        </div>
                        <Link
                            to="/app/creators/harvest"
                            className="text-[12px] font-medium text-slate-600 hover:text-slate-950 inline-flex items-center gap-0.5 transition-colors"
                        >
                            <span>Open Harvester</span>
                            <ArrowUpRightIcon className="w-3.5 h-3.5" />
                        </Link>
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 divide-x divide-y divide-stone-100">
                        {TEN_SAMPLE_SEEDS.map((seed) => {
                            const live = seedByHandle.get(seed.handle.toLowerCase());
                            const pct = live ? Math.min(100, Math.round((live.completed / Math.max(1, live.total)) * 100)) : 0;
                            return (
                                <Link
                                    key={seed.handle}
                                    to="/app/creators/harvest"
                                    className="p-3.5 hover:bg-[#FAF9F5] transition-colors space-y-1.5"
                                >
                                    <div className="flex items-center justify-between gap-1 text-[10.5px]">
                                        <span className="font-semibold text-slate-700 truncate">{seed.niche}</span>
                                        <span className="text-slate-400 shrink-0 tabular-nums">{seed.tier}</span>
                                    </div>
                                    <div className="text-[12px] font-medium text-slate-950 truncate">@{seed.handle}</div>
                                    <div className="w-full h-1 rounded-full bg-stone-100 overflow-hidden">
                                        <div
                                            className={`h-full rounded-full ${live ? "bg-[#18181B]" : "bg-stone-200"}`}
                                            style={{ width: `${live ? Math.max(8, pct) : 0}%` }}
                                        />
                                    </div>
                                    <div className="text-[10.5px] text-slate-400 tabular-nums">
                                        {live ? `${live.completed}/${live.total} hydrated` : "Queued in rotation"}
                                    </div>
                                </Link>
                            );
                        })}
                    </div>
                </motion.section>

                {/* Row 5: Hourly Velocity + All-Time Roster Health | Live Harvest Feed */}
                <motion.section
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.28, delay: 0.15, ease: "easeOut" }}
                    className="grid grid-cols-1 lg:grid-cols-12 gap-4"
                >
                    <div className="lg:col-span-7 space-y-4">
                        {/* Hourly Hydration Velocity Chart */}
                        <div className="p-5 rounded-2xl bg-white border border-stone-200/90 space-y-3">
                            <div className="flex items-center justify-between gap-2">
                                <div>
                                    <h2 className="text-[14px] font-semibold text-slate-950 tracking-tight flex items-center gap-1.5">
                                        <TrendingUpIcon className="w-3.5 h-3.5 text-slate-500" />
                                        <span>Hourly Hydration Velocity</span>
                                    </h2>
                                    <p className="text-[11.5px] text-slate-500">
                                        Creators hydrated &amp; enriched in PostgreSQL over the last 18 hours
                                    </p>
                                </div>
                                <span className="text-[11.5px] font-medium px-2.5 py-0.5 rounded-full bg-[#FAF9F5] border border-stone-200/90 text-slate-700 tabular-nums">
                                    Peak {peakHour.toLocaleString()}/hr
                                </span>
                            </div>

                            {hourlySeries.length > 0 ? (
                                <div className="flex items-end gap-2 pt-3" style={{ height: "168px" }}>
                                    {hourlySeries.map((pt, i) => {
                                        const barPx = Math.max(10, Math.min(124, Math.round((pt.count / visualCap) * 124)));
                                        return (
                                            <div
                                                key={pt.hour_label}
                                                className="flex-1 flex flex-col items-center justify-end gap-1 min-w-0 group"
                                                title={`${pt.hour_label}: ${pt.count.toLocaleString()} creators`}
                                            >
                                                <span className="text-[10px] font-medium text-slate-500 tabular-nums">
                                                    {pt.count >= 1000 ? `${(pt.count / 1000).toFixed(1)}K` : pt.count}
                                                </span>
                                                <motion.div
                                                    initial={{ height: 4 }}
                                                    animate={{ height: barPx }}
                                                    transition={{ duration: 0.45, delay: Math.min(0.3, i * 0.02) }}
                                                    className="w-full max-w-[32px] rounded-t-sm bg-[#18181B] group-hover:bg-[#FFE600] transition-colors"
                                                />
                                                <span className="text-[10px] font-mono text-slate-400">
                                                    {pt.hour_label.slice(0, 2)}h
                                                </span>
                                            </div>
                                        );
                                    })}
                                </div>
                            ) : (
                                <div className="h-36 flex items-center justify-center text-[12px] text-slate-400">
                                    Collecting hourly velocity data…
                                </div>
                            )}
                        </div>

                        {/* All-Time Creator Roster Health — Unified Hairline Grid */}
                        <div className="rounded-2xl bg-white border border-stone-200/90 overflow-hidden">
                            <div className="px-5 py-3.5 border-b border-stone-200/70 flex items-center justify-between">
                                <h2 className="text-[14px] font-semibold text-slate-950 tracking-tight flex items-center gap-1.5">
                                    <ShieldCheckIcon className="w-3.5 h-3.5 text-slate-500" />
                                    <span>All-Time Creator Roster Health</span>
                                </h2>
                                <Link
                                    to="/app/creators"
                                    className="text-[12px] font-medium text-slate-600 hover:text-slate-950 inline-flex items-center gap-0.5 transition-colors"
                                >
                                    <span>All Creators</span>
                                    <ArrowUpRightIcon className="w-3.5 h-3.5" />
                                </Link>
                            </div>
                            <div className="grid grid-cols-2 sm:grid-cols-3 divide-x divide-y divide-stone-100">
                                {[
                                    { label: "Total Scouted DB", value: data?.dbTotals.totalAll || 0, icon: UsersIcon },
                                    { label: "Verified Indian", value: data?.dbTotals.verifiedIndian || 0, icon: CheckCircle2Icon },
                                    { label: "Email-Ready", value: data?.dbTotals.emailReady || 0, icon: MailIcon },
                                    { label: "WhatsApp-Ready", value: data?.dbTotals.whatsappReady || 0, icon: PhoneIcon },
                                    { label: "YouTube API v3", value: data?.dbTotals.ytApiV3 || 0, icon: VideoIcon },
                                    { label: "100% Enriched", value: data?.dbTotals.enriched100 || 0, icon: SparklesIcon },
                                ].map((item) => (
                                    <div key={item.label} className="p-4 hover:bg-[#FAF9F5] transition-colors">
                                        <div className="flex items-center justify-between text-[11px] text-slate-500">
                                            <span>{item.label}</span>
                                            <item.icon className="w-3.5 h-3.5 text-slate-400" />
                                        </div>
                                        <div className="text-[20px] font-semibold tracking-tight text-slate-950 tabular-nums mt-1.5 leading-none">
                                            {item.value.toLocaleString("en-IN")}
                                        </div>
                                    </div>
                                ))}
                            </div>
                        </div>
                    </div>

                    {/* Right 5 cols: Live Harvest Feed Ledger */}
                    <div className="lg:col-span-5 rounded-2xl bg-white border border-stone-200/90 flex flex-col max-h-[540px] overflow-hidden">
                        <div className="px-5 py-3.5 border-b border-stone-200/70 flex items-center justify-between gap-2 shrink-0">
                            <div>
                                <h2 className="text-[14px] font-semibold text-slate-950 tracking-tight flex items-center gap-1.5">
                                    <ActivityIcon className="w-3.5 h-3.5 text-emerald-600" />
                                    <span>Live Harvest Feed</span>
                                </h2>
                                <p className="text-[11.5px] text-slate-500">
                                    Newest creators synced to PostgreSQL · refreshes every 15s
                                </p>
                            </div>
                            <span className="text-[11px] font-mono text-slate-400 flex items-center gap-1 tabular-nums">
                                <ClockIcon className="w-3 h-3" />
                                {data?.generatedAt ? timeAgo(data.generatedAt) : "live"}
                            </span>
                        </div>

                        <div className="flex-1 overflow-y-auto divide-y divide-stone-100">
                            {(data?.recentCreators || []).map((c) => (
                                <div
                                    key={c.id}
                                    className="px-5 py-2.5 flex items-center justify-between gap-2.5 hover:bg-[#FAF9F5] transition-colors"
                                >
                                    <div className="flex items-center gap-2.5 min-w-0">
                                        <div className="size-8 rounded-full border border-stone-200/90 bg-stone-100 flex items-center justify-center font-semibold text-[11px] text-slate-700 overflow-hidden relative shrink-0">
                                            <span>{(c.fullName || c.handle).replace(/^@/, "")[0]?.toUpperCase() || "C"}</span>
                                            {c.avatarUrl && (
                                                <img
                                                    src={c.avatarUrl}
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
                                        <div className="min-w-0">
                                            <div className="flex items-center gap-1.5">
                                                <span className="text-[12.5px] font-medium text-slate-950 truncate">
                                                    {c.fullName || c.handle}
                                                </span>
                                                <a
                                                    href={c.profileUrl}
                                                    target="_blank"
                                                    rel="noreferrer"
                                                    className="text-[11px] text-slate-500 hover:text-slate-950 hover:underline inline-flex items-center gap-0.5 truncate"
                                                >
                                                    <span>{c.handle}</span>
                                                    <ExternalLinkIcon className="w-2.5 h-2.5 shrink-0" />
                                                </a>
                                            </div>
                                            <div className="flex items-center flex-wrap gap-2 mt-0.5 text-[10.5px] text-slate-500">
                                                <span className="font-medium text-slate-700">{c.category}</span>
                                                {c.city && (
                                                    <span className="inline-flex items-center gap-0.5">
                                                        <MapPinIcon className="w-2.5 h-2.5 text-slate-400" />
                                                        {c.city}
                                                    </span>
                                                )}
                                                {c.primaryEmail && (
                                                    <span className="inline-flex items-center gap-1 text-emerald-700 font-medium">
                                                        <span className="size-1.5 rounded-full bg-emerald-500" />
                                                        Email
                                                    </span>
                                                )}
                                                {c.youtubeUrl && (
                                                    <span className="font-medium text-slate-600">YT</span>
                                                )}
                                            </div>
                                        </div>
                                    </div>

                                    <div className="text-right shrink-0 tabular-nums">
                                        <div className="text-[12.5px] font-semibold text-slate-950">
                                            {c.followersRaw || fmtCompact(c.followersCount)}
                                        </div>
                                        <div className="text-[10.5px] text-slate-400">
                                            {timeAgo(c.updatedAt)}
                                        </div>
                                    </div>
                                </div>
                            ))}
                        </div>
                    </div>
                </motion.section>

                {/* Row 6: 3-Column Audience & Roster Intelligence */}
                <motion.section
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.28, delay: 0.18, ease: "easeOut" }}
                    className="grid grid-cols-1 lg:grid-cols-3 gap-4"
                >
                    {/* 1. Follower Tier Distribution */}
                    <div className="p-5 rounded-2xl bg-white border border-stone-200/90 space-y-3.5">
                        <div className="flex items-center justify-between">
                            <div>
                                <h2 className="text-[14px] font-semibold text-slate-950 tracking-tight">Follower Tier Mix</h2>
                                <p className="text-[11.5px] text-slate-500">Verified Indian roster by creator size</p>
                            </div>
                            <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-[#FAF9F5] border border-stone-200/90 text-slate-600 tabular-nums">
                                {(data?.dbTotals.verifiedIndian || 0).toLocaleString()}
                            </span>
                        </div>
                        <div className="space-y-3 pt-0.5">
                            {(data?.tiers || []).map((t) => {
                                const share = data?.dbTotals.verifiedIndian
                                    ? Math.round((t.count / data.dbTotals.verifiedIndian) * 100)
                                    : 0;
                                const emailShare = t.count > 0 ? Math.round((t.email_ready / t.count) * 100) : 0;
                                return (
                                    <div key={t.tier} className="space-y-1.5">
                                        <div className="flex items-center justify-between text-[12px]">
                                            <span className="font-medium text-slate-800">{t.tier}</span>
                                            <span className="text-[11.5px] text-slate-500 tabular-nums">
                                                <strong className="text-slate-950 font-semibold">{t.count.toLocaleString()}</strong> ({share}%) · {emailShare}% email
                                            </span>
                                        </div>
                                        <div className="w-full h-1.5 rounded-full bg-stone-100 overflow-hidden">
                                            <div
                                                className="h-full rounded-full bg-[#18181B]"
                                                style={{ width: `${Math.max(3, share)}%` }}
                                            />
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    </div>

                    {/* 2. Top Indian Cities Ledger */}
                    <div className="rounded-2xl bg-white border border-stone-200/90 overflow-hidden flex flex-col">
                        <div className="px-5 py-4 border-b border-stone-200/70 flex items-center justify-between">
                            <div>
                                <h2 className="text-[14px] font-semibold text-slate-950 tracking-tight">Top Indian Cities</h2>
                                <p className="text-[11.5px] text-slate-500">Geo-verified creator density across metros</p>
                            </div>
                            <span className="text-[11px] font-medium text-emerald-700 tabular-nums">
                                {(data?.dbTotals.withCity || 0).toLocaleString()} tagged
                            </span>
                        </div>
                        <div className="divide-y divide-stone-100 flex-1">
                            {(data?.cities || []).slice(0, 7).map((ct) => (
                                <button
                                    key={ct.city}
                                    type="button"
                                    onClick={() => navigate("/app/creators")}
                                    className="w-full px-5 py-2.5 text-left hover:bg-[#FAF9F5] transition-colors cursor-pointer flex items-center justify-between gap-2"
                                >
                                    <span className="text-[12.5px] font-medium text-slate-900 truncate flex items-center gap-1.5">
                                        <MapPinIcon className="w-3 h-3 text-slate-400 shrink-0" />
                                        <span className="truncate">{ct.city}</span>
                                    </span>
                                    <div className="flex items-center gap-3 shrink-0 tabular-nums">
                                        <span className="text-[11px] text-slate-400">{ct.email_ready} email</span>
                                        <span className="text-[12.5px] font-semibold text-slate-950 w-10 text-right">{ct.count}</span>
                                    </div>
                                </button>
                            ))}
                        </div>
                    </div>

                    {/* 3. Languages, Agencies & Data Quality */}
                    <div className="p-5 rounded-2xl bg-white border border-stone-200/90 space-y-4">
                        <div>
                            <h2 className="text-[14px] font-semibold text-slate-950 tracking-tight">Languages &amp; Data Quality</h2>
                            <p className="text-[11.5px] text-slate-500">Regional coverage &amp; enrichment completeness</p>
                        </div>

                        <div className="flex flex-wrap gap-1.5">
                            {(data?.languages || []).slice(0, 10).map((l) => (
                                <span
                                    key={l.language}
                                    className="px-2 py-0.5 rounded-md bg-[#FAF9F5] border border-stone-200/90 text-[11px] font-medium text-slate-700 tabular-nums"
                                >
                                    {l.language} <span className="text-slate-400">{l.count}</span>
                                </span>
                            ))}
                        </div>

                        <div className="pt-3 border-t border-stone-100 space-y-2.5">
                            <span className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-slate-400 block">
                                Enrichment Coverage
                            </span>
                            {[
                                {
                                    label: "AI Niche & Style Summary",
                                    pct: data?.dbTotals.verifiedIndian
                                        ? Math.min(100, Math.round(((data.dbTotals.withAiSummary || 0) / data.dbTotals.verifiedIndian) * 100))
                                        : 0,
                                },
                                {
                                    label: "YouTube API v3 Linked",
                                    pct: data?.dbTotals.verifiedIndian
                                        ? Math.min(100, Math.round(((data.dbTotals.ytApiV3 || 0) / data.dbTotals.verifiedIndian) * 100))
                                        : 0,
                                },
                                {
                                    label: "Direct Email Extracted",
                                    pct: data?.dbTotals.verifiedIndian
                                        ? Math.min(100, Math.round(((data.dbTotals.emailReady || 0) / data.dbTotals.verifiedIndian) * 100))
                                        : 0,
                                },
                            ].map((m) => (
                                <div key={m.label} className="space-y-1">
                                    <div className="flex items-center justify-between text-[11.5px]">
                                        <span className="text-slate-600">{m.label}</span>
                                        <span className="font-semibold text-slate-950 tabular-nums">{m.pct}%</span>
                                    </div>
                                    <div className="w-full h-1.5 rounded-full bg-stone-100 overflow-hidden">
                                        <div className="h-full rounded-full bg-emerald-600" style={{ width: `${m.pct}%` }} />
                                    </div>
                                </div>
                            ))}
                        </div>

                        {data?.agencies && data.agencies.length > 0 && (
                            <div className="pt-3 border-t border-stone-100">
                                <span className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-slate-400 block mb-1.5">
                                    Top Talent Agencies
                                </span>
                                <div className="flex flex-wrap gap-1.5">
                                    {data.agencies.slice(0, 6).map((a) => (
                                        <span
                                            key={a.agency}
                                            className="px-2 py-0.5 rounded-md bg-[#FAF9F5] border border-stone-200/90 text-[11px] font-medium text-slate-700 tabular-nums"
                                        >
                                            {a.agency} <span className="text-slate-400">{a.count}</span>
                                        </span>
                                    ))}
                                </div>
                            </div>
                        )}
                    </div>
                </motion.section>

                {/* Row 7: Outreach & Roster by Creator Category — Hairline Grid */}
                <motion.section
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.28, delay: 0.21, ease: "easeOut" }}
                    className="rounded-2xl bg-white border border-stone-200/90 overflow-hidden"
                >
                    <div className="px-5 py-4 border-b border-stone-200/70 flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                            <LayersIcon className="w-3.5 h-3.5 text-slate-500" />
                            <div>
                                <h2 className="text-[14px] font-semibold text-slate-950 tracking-tight flex items-center gap-2">
                                    <span>Roster by Creator Category</span>
                                    <span className="text-[11px] font-medium text-slate-400 tabular-nums">
                                        {(data?.categories || []).length} verticals
                                    </span>
                                </h2>
                                <p className="text-[11.5px] text-slate-500">
                                    Verified Indian creators per vertical, email-ready coverage &amp; YouTube API v3 linkage
                                </p>
                            </div>
                        </div>
                        <Link
                            to="/app/creators"
                            className="text-[12px] font-medium text-slate-600 hover:text-slate-950 inline-flex items-center gap-0.5 transition-colors"
                        >
                            <span>All Creators</span>
                            <ArrowUpRightIcon className="w-3.5 h-3.5" />
                        </Link>
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-6 divide-x divide-y divide-stone-100">
                        {(data?.categories || []).map((cat) => {
                            const emailPct = cat.count > 0 ? Math.round((cat.email_ready / cat.count) * 100) : 0;
                            return (
                                <button
                                    key={cat.category}
                                    type="button"
                                    onClick={() => navigate("/app/creators")}
                                    className="text-left p-4 hover:bg-[#FAF9F5] transition-colors cursor-pointer space-y-2"
                                >
                                    <div className="flex items-center justify-between gap-1">
                                        <span className="text-[12px] font-semibold text-slate-900 truncate">
                                            {cat.category}
                                        </span>
                                        <span className="text-[10.5px] font-medium text-slate-500 shrink-0 tabular-nums">
                                            {emailPct}%
                                        </span>
                                    </div>
                                    <div className="text-[18px] font-semibold tracking-tight text-slate-950 tabular-nums leading-none">
                                        {cat.count.toLocaleString()}{" "}
                                        <span className="text-[10.5px] font-normal text-slate-400">creators</span>
                                    </div>
                                    <div className="w-full h-1 rounded-full bg-stone-100 overflow-hidden">
                                        <div
                                            className="h-full rounded-full bg-[#18181B]"
                                            style={{ width: `${emailPct}%` }}
                                        />
                                    </div>
                                    <div className="flex items-center justify-between text-[10.5px] text-slate-400 tabular-nums">
                                        <span>{cat.email_ready} email</span>
                                        <span>{cat.yt_linked} YT</span>
                                    </div>
                                </button>
                            );
                        })}
                    </div>
                </motion.section>
            </PageBody>
        </Page>
    );
}
