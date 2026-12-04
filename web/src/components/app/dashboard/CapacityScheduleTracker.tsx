import React, { useState, useMemo } from "react";
import { motion } from "framer-motion";
import {
    AlertCircleIcon,
    CalendarClockIcon,
    CheckCircle2Icon,
    ChevronDownIcon,
    ChevronUpIcon,
    LayersIcon,
    SearchIcon,
    SparklesIcon,
    TrendingUpIcon,
    UserIcon,
    ZapIcon,
} from "lucide-react";
import type { CapacityTracker } from "@/lib/api/models/app/analytics/DashboardOverview";

interface CapacityScheduleTrackerProps {
    tracker?: CapacityTracker | null;
    todaySent?: number;
    dailyCapacity?: number;
    onSimulateCampaign?: (leadsCount: number) => void;
}

export function CapacityScheduleTracker({
    tracker,
    todaySent = 2532,
    dailyCapacity = 3400,
}: CapacityScheduleTrackerProps) {
    const [isRosterExpanded, setIsRosterExpanded] = useState(false);
    const [searchFilter, setSearchFilter] = useState("");
    const [ownerFilter, setOwnerFilter] = useState<string>("ALL");
    const [simLeads, setSimLeads] = useState<number>(200);
    const [isSimOpen, setIsSimOpen] = useState(false);
    const [selectedDayIdx, setSelectedDayIdx] = useState<number>(0);

    // Fallback data if tracker is still loading
    const limit = tracker?.daily_limit || Math.max(3400, dailyCapacity);
    // Today's numbers always come from the shared live todaySent value so the
    // tracker, the quota card and the sidebar never disagree.
    const todayRemaining = Math.max(0, limit - todaySent);
    const todayUtil = Math.min(100, Math.round((todaySent / limit) * 100));
    const todayStatus: "OPTIMAL" | "BUSY" | "CAPPED" =
        todayUtil >= 90 ? "CAPPED" : todayUtil >= 70 ? "BUSY" : "OPTIMAL";
    const today = {
        date: tracker?.today?.date || new Date().toISOString().split("T")[0],
        day_name: tracker?.today?.day_name || "Today",
        active_campaigns_count: tracker?.today?.active_campaigns_count ?? 16,
        sent_so_far: todaySent,
        remaining_capacity: todayRemaining,
        utilization_pct: todayUtil,
        status: todayStatus,
        status_label:
            todayStatus === "CAPPED"
                ? "Daily Limit Reached · Hold New Dispatches"
                : todayStatus === "BUSY"
                  ? `Window Busy (${todayRemaining.toLocaleString()} slots left)`
                  : `Optimal Window Open (${todayRemaining.toLocaleString()} slots free)`,
    };

    const tomorrow = tracker?.tomorrow || {
        date: new Date(Date.now() + 86400000).toISOString().split("T")[0],
        day_name: "Tomorrow",
        is_sending_day: true,
        projected_leads: 2303,
        projected_remaining: Math.max(0, limit - 2303),
        projected_utilization_pct: Math.round((2303 / limit) * 100),
        aligned_campaigns_count: 18,
        status: "BUSY",
        status_label: "High Volume Expected (1,097 free slots)",
    };

    const rawTimeline = tracker?.timeline || [
        { date: "2026-11-25", day_name: "Wed", projected_leads: today.sent_so_far, capacity: limit, utilization_pct: today.utilization_pct, is_sending_day: true, campaigns_count: today.active_campaigns_count, status: today.status },
        { date: "2026-11-26", day_name: "Thu", projected_leads: tomorrow.projected_leads, capacity: limit, utilization_pct: tomorrow.projected_utilization_pct, is_sending_day: true, campaigns_count: tomorrow.aligned_campaigns_count, status: "BUSY" },
        { date: "2026-11-27", day_name: "Fri", projected_leads: 1509, capacity: limit, utilization_pct: 44, is_sending_day: true, campaigns_count: 14, status: "OPTIMAL" },
        { date: "2026-11-28", day_name: "Sat", projected_leads: 0, capacity: limit, utilization_pct: 0, is_sending_day: false, campaigns_count: 0, status: "REST_DAY" },
        { date: "2026-11-29", day_name: "Sun", projected_leads: 0, capacity: limit, utilization_pct: 0, is_sending_day: false, campaigns_count: 0, status: "REST_DAY" },
        { date: "2026-11-30", day_name: "Mon", projected_leads: 1028, capacity: limit, utilization_pct: 30, is_sending_day: true, campaigns_count: 10, status: "OPTIMAL" },
        { date: "2026-12-01", day_name: "Tue", projected_leads: 890, capacity: limit, utilization_pct: 26, is_sending_day: true, campaigns_count: 7, status: "OPTIMAL" },
    ];
    const timeline = rawTimeline.map((day, i) =>
        i === 0
            ? { ...day, projected_leads: todaySent, utilization_pct: todayUtil, free_slots: todayRemaining }
            : day,
    );

    const alignedCampaigns = useMemo(
        () => (tracker?.aligned_campaigns || []).filter((c) => !c.is_dormant),
        [tracker],
    );

    // Distinct owners for filtering
    const owners = useMemo(() => {
        const set = new Set<string>();
        alignedCampaigns.forEach((c) => {
            if (c.owner_name) set.add(c.owner_name);
        });
        return Array.from(set);
    }, [alignedCampaigns]);

    const filteredCampaigns = useMemo(() => {
        return alignedCampaigns.filter((c) => {
            const matchesSearch =
                c.name.toLowerCase().includes(searchFilter.toLowerCase()) ||
                c.owner_name.toLowerCase().includes(searchFilter.toLowerCase());
            const matchesOwner = ownerFilter === "ALL" || c.owner_name === ownerFilter;
            return matchesSearch && matchesOwner;
        });
    }, [alignedCampaigns, searchFilter, ownerFilter]);

    // Simulator calculation
    const simTodayNewTotal = today.sent_so_far + simLeads;
    const simTodayUtil = Math.round((simTodayNewTotal / limit) * 100);
    const simTodayFits = simTodayNewTotal <= limit;

    const simTomorrowNewTotal = tomorrow.projected_leads + simLeads;
    const simTomorrowUtil = Math.round((simTomorrowNewTotal / limit) * 100);
    const simTomorrowFits = simTomorrowNewTotal <= limit;

    return (
        <div className="rounded-xl border border-stone-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900/90 p-5 transition-all">
            {/* 1. SECTION HEADER — Quiet, Single-Line Metadata */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-stone-100 dark:border-zinc-800 pb-3.5 mb-4">
                <div className="min-w-0">
                    <div className="flex items-center gap-2">
                        <CalendarClockIcon className="w-4 h-4 text-slate-700 dark:text-zinc-300 shrink-0" />
                        <h3 className="text-[13.5px] font-semibold text-slate-900 dark:text-zinc-100 tracking-tight">
                            Campaign Dispatch &amp; Daily Capacity
                        </h3>
                    </div>
                    <p className="text-[12px] text-slate-500 dark:text-zinc-400 mt-0.5 tabular-nums">
                        {limit.toLocaleString()}/day fleet cap · {alignedCampaigns.length || today.active_campaigns_count} aligned campaigns · 10:00 AM – 6:00 PM IST
                    </p>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                    <button
                        type="button"
                        onClick={() => setIsSimOpen(!isSimOpen)}
                        className={`inline-flex items-center gap-1.5 px-2.5 h-7 rounded-md text-[12px] font-medium border transition-colors cursor-pointer ${
                            isSimOpen
                                ? "bg-slate-900 border-slate-900 text-white"
                                : "bg-white hover:bg-stone-50 border-stone-200/90 text-slate-700 dark:bg-zinc-800 dark:border-zinc-700 dark:text-zinc-200"
                        }`}
                        title="Simulate adding a new campaign to see window availability"
                    >
                        <SparklesIcon className={`w-3.5 h-3.5 ${isSimOpen ? "text-[#FFE600]" : "text-slate-500"}`} />
                        <span>Window Simulator</span>
                    </button>
                    <button
                        type="button"
                        onClick={() => setIsRosterExpanded(!isRosterExpanded)}
                        className="inline-flex items-center gap-1.5 px-2.5 h-7 rounded-md text-[12px] font-medium border border-stone-200/90 bg-white hover:bg-stone-50 text-slate-700 dark:bg-zinc-800 dark:border-zinc-700 dark:text-zinc-200 transition-colors cursor-pointer"
                    >
                        <LayersIcon className="w-3.5 h-3.5 text-slate-500 dark:text-zinc-400" />
                        <span>{isRosterExpanded ? "Hide Roster" : "Aligned Campaigns"}</span>
                        {isRosterExpanded ? <ChevronUpIcon className="w-3 h-3" /> : <ChevronDownIcon className="w-3 h-3" />}
                    </button>
                </div>
            </div>

            {/* 2. THREE CORE CARDS (TODAY vs TOMORROW vs DECISION ASSISTANT) */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5 mb-4">
                {/* CARD 1: TODAY'S DISPATCH STATUS */}
                <div className="rounded-lg border border-stone-200/80 dark:border-zinc-800 bg-[#FAF9F5]/60 dark:bg-zinc-800/40 p-4 flex flex-col justify-between space-y-3">
                    <div className="flex items-start justify-between gap-2">
                        <div>
                            <div className="flex items-center gap-1.5">
                                <span className="inline-block w-1.5 h-1.5 rounded-full bg-emerald-500" />
                                <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-slate-500 dark:text-zinc-400">
                                    Today&apos;s Window{today.day_name && today.day_name.toLowerCase() !== "today" ? ` · ${today.day_name}` : ""}
                                </span>
                            </div>
                            <div className="mt-1.5 flex items-baseline gap-1.5">
                                <span className="text-[24px] font-semibold text-slate-900 dark:text-white tabular-nums tracking-tight leading-none">
                                    {today.sent_so_far.toLocaleString()}
                                </span>
                                <span className="text-[12px] font-normal text-slate-500 tabular-nums">
                                    / {limit.toLocaleString()} sent
                                </span>
                            </div>
                        </div>
                        <span
                            className={`text-[11px] font-semibold tabular-nums ${
                                today.utilization_pct >= 90
                                    ? "text-rose-600"
                                    : today.utilization_pct >= 70
                                    ? "text-amber-700"
                                    : "text-emerald-700"
                            }`}
                        >
                            {today.utilization_pct}% utilized
                        </span>
                    </div>

                    {/* Progress Bar */}
                    <div className="space-y-1.5">
                        <div className="w-full h-1.5 rounded-full bg-stone-200/90 dark:bg-zinc-700 overflow-hidden">
                            <div
                                className={`h-full rounded-full transition-all duration-500 ${
                                    today.utilization_pct >= 90
                                        ? "bg-rose-500"
                                        : today.utilization_pct >= 70
                                        ? "bg-amber-500"
                                        : "bg-emerald-500"
                                }`}
                                style={{ width: `${Math.min(100, Math.max(today.utilization_pct > 0 ? 4 : 0, today.utilization_pct))}%` }}
                            />
                        </div>
                        <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-zinc-400 tabular-nums">
                            <span className="font-medium text-slate-700 dark:text-zinc-200">
                                {today.remaining_capacity.toLocaleString()} slots open
                            </span>
                            <span>{today.active_campaigns_count} active</span>
                        </div>
                    </div>

                    <div className="pt-2.5 border-t border-stone-200/70 dark:border-zinc-700/60 flex items-center justify-between text-[11px]">
                        <span className="text-slate-500">Status</span>
                        <span className="font-medium text-slate-800 dark:text-zinc-200">{today.status_label}</span>
                    </div>
                </div>

                {/* CARD 2: TOMORROW'S FORECAST */}
                <div className="rounded-lg border border-stone-200/80 dark:border-zinc-800 bg-[#FAF9F5]/60 dark:bg-zinc-800/40 p-4 flex flex-col justify-between space-y-3">
                    <div className="flex items-start justify-between gap-2">
                        <div>
                            <div className="flex items-center gap-1.5">
                                <span className="inline-block w-1.5 h-1.5 rounded-full bg-slate-400" />
                                <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-slate-500 dark:text-zinc-400">
                                    Tomorrow&apos;s Forecast{tomorrow.day_name && tomorrow.day_name.toLowerCase() !== "tomorrow" ? ` · ${tomorrow.day_name}` : ""}
                                </span>
                            </div>
                            <div className="mt-1.5 flex items-baseline gap-1.5">
                                <span className="text-[24px] font-semibold text-slate-900 dark:text-white tabular-nums tracking-tight leading-none">
                                    {tomorrow.projected_leads.toLocaleString()}
                                </span>
                                <span className="text-[12px] font-normal text-slate-500 tabular-nums">
                                    / {limit.toLocaleString()} queued
                                </span>
                            </div>
                        </div>
                        <span
                            className={`text-[11px] font-semibold tabular-nums ${
                                tomorrow.projected_utilization_pct >= 95
                                    ? "text-rose-600"
                                    : tomorrow.projected_utilization_pct >= 70
                                    ? "text-amber-700"
                                    : "text-emerald-700"
                            }`}
                        >
                            {tomorrow.projected_utilization_pct}% allocated
                        </span>
                    </div>

                    {/* Progress Bar */}
                    <div className="space-y-1.5">
                        <div className="w-full h-1.5 rounded-full bg-stone-200/90 dark:bg-zinc-700 overflow-hidden">
                            <div
                                className={`h-full rounded-full transition-all duration-500 ${
                                    tomorrow.projected_utilization_pct >= 95
                                        ? "bg-rose-500"
                                        : tomorrow.projected_utilization_pct >= 70
                                        ? "bg-amber-500"
                                        : "bg-emerald-500"
                                }`}
                                style={{ width: `${Math.min(100, Math.max(tomorrow.projected_utilization_pct > 0 ? 4 : 0, tomorrow.projected_utilization_pct))}%` }}
                            />
                        </div>
                        <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-zinc-400 tabular-nums">
                            <span className="font-medium text-slate-700 dark:text-zinc-200">
                                {tomorrow.projected_remaining.toLocaleString()} slots open
                            </span>
                            <span>{tomorrow.aligned_campaigns_count} scheduled</span>
                        </div>
                    </div>

                    <div className="pt-2.5 border-t border-stone-200/70 dark:border-zinc-700/60 flex items-center justify-between text-[11px]">
                        <span className="text-slate-500">Dispatch Window</span>
                        <span className="font-medium text-slate-800 dark:text-zinc-200">10:00 AM – 6:00 PM IST</span>
                    </div>
                </div>

                {/* CARD 3: TEAM DECISION ASSISTANT — Restrained Warm Surface, Zero Emojis */}
                <div className="rounded-lg border border-stone-200/90 dark:border-zinc-800 bg-[#FAF9F5] dark:bg-zinc-800/60 p-4 flex flex-col justify-between space-y-2.5">
                    <div className="flex items-center justify-between">
                        <div className="flex items-center gap-1.5">
                            <span className={`inline-block w-1.5 h-1.5 rounded-full ${today.remaining_capacity >= 200 ? "bg-emerald-500" : "bg-amber-500"}`} />
                            <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-slate-700 dark:text-zinc-200">
                                Window Advisor
                            </span>
                        </div>
                        <span className="text-[10.5px] font-medium text-slate-500">
                            Live Fleet
                        </span>
                    </div>

                    <p className="text-[12.5px] leading-snug text-slate-700 dark:text-zinc-300">
                        {today.remaining_capacity >= 200 ? (
                            <>
                                <strong className="text-emerald-700 dark:text-emerald-400 font-semibold">Safe to launch today.</strong>{" "}
                                <span className="tabular-nums font-medium text-slate-900 dark:text-white">{today.remaining_capacity.toLocaleString()}</span> slots open before midnight.
                            </>
                        ) : (
                            <>
                                <strong className="text-amber-700 dark:text-amber-400 font-semibold">Today is near capacity.</strong>{" "}
                                Only <span className="tabular-nums">{today.remaining_capacity.toLocaleString()}</span> slots left — schedule for tomorrow.
                            </>
                        )}
                    </p>

                    <div className="pt-2 border-t border-stone-200/70 dark:border-zinc-700/60 space-y-1 text-[11px]">
                        <div className="flex items-center justify-between">
                            <span className="text-slate-500">Recommended Window</span>
                            <span className="font-medium text-slate-900 dark:text-white">
                                {today.remaining_capacity >= 300 ? "Today before 6:00 PM" : "Tomorrow 10:00 AM IST"}
                            </span>
                        </div>
                        <div className="flex items-center justify-between">
                            <span className="text-slate-500">Max New Batch</span>
                            <span className="font-semibold text-slate-900 dark:text-white tabular-nums">
                                {today.remaining_capacity >= 200 ? `${today.remaining_capacity.toLocaleString()} leads` : "200 leads/campaign"}
                            </span>
                        </div>
                    </div>
                </div>
            </div>

            {/* 3. INTERACTIVE SIMULATOR (EXPANDABLE) */}
            {isSimOpen && (
                <div className="mb-4 rounded-xl border border-amber-200 bg-[#FFFDF0] dark:bg-zinc-850 p-4 shadow-sm animate-in fade-in duration-200">
                    <div className="flex items-center justify-between mb-2">
                        <div className="flex items-center gap-2">
                            <ZapIcon className="w-4 h-4 text-amber-600" />
                            <h4 className="text-[12.5px] font-bold text-slate-900 dark:text-white">
                                Campaign Alignment Feasibility Simulator
                            </h4>
                        </div>
                        <span className="text-[11px] text-slate-500">Test before you launch</span>
                    </div>
                    <p className="text-[11.5px] text-slate-600 dark:text-zinc-300 mb-3">
                        Enter how many leads you plan to send to see how it impacts Today&apos;s and Tomorrow&apos;s {limit.toLocaleString()} daily limit:
                    </p>

                    <div className="flex flex-col sm:flex-row items-center gap-4">
                        <div className="flex items-center gap-2 w-full sm:w-auto">
                            <label className="text-[12px] font-semibold text-slate-700 shrink-0">Planned Leads:</label>
                            <input
                                type="number"
                                min="10"
                                max="3400"
                                step="50"
                                value={simLeads}
                                onChange={(e) => setSimLeads(Math.max(10, Number(e.target.value) || 0))}
                                className="w-32 px-2.5 py-1 text-[13px] font-bold rounded-md border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-900 dark:text-white focus:outline-none focus:ring-1 focus:ring-amber-500"
                            />
                            <div className="flex gap-1">
                                {[100, 250, 500, 1000].map((preset) => (
                                    <button
                                        key={preset}
                                        type="button"
                                        onClick={() => setSimLeads(preset)}
                                        className="px-2 py-0.5 rounded text-[10.5px] font-medium border border-slate-200 bg-white hover:bg-slate-100 text-slate-600 cursor-pointer"
                                    >
                                        +{preset}
                                    </button>
                                ))}
                            </div>
                        </div>

                        {/* Simulation Result Pills */}
                        <div className="flex flex-wrap items-center gap-3 w-full sm:w-auto">
                            <div
                                className={`px-3 py-1.5 rounded-lg border text-[11.5px] font-medium flex items-center gap-1.5 ${
                                    simTodayFits
                                        ? "bg-emerald-50 border-emerald-200 text-emerald-800"
                                        : "bg-rose-50 border-rose-200 text-rose-800"
                                }`}
                            >
                                {simTodayFits ? <CheckCircle2Icon className="w-3.5 h-3.5 text-emerald-600" /> : <AlertCircleIcon className="w-3.5 h-3.5 text-rose-600" />}
                                <span>
                                    <strong>Launch Today:</strong> {simTodayNewTotal.toLocaleString()} / {limit.toLocaleString()} ({simTodayUtil}%) —{" "}
                                    {simTodayFits ? "Allowed & Safe" : `Exceeds quota by ${(simTodayNewTotal - limit).toLocaleString()}`}
                                </span>
                            </div>

                            <div
                                className={`px-3 py-1.5 rounded-lg border text-[11.5px] font-medium flex items-center gap-1.5 ${
                                    simTomorrowFits
                                        ? "bg-emerald-50 border-emerald-200 text-emerald-800"
                                        : "bg-amber-50 border-amber-200 text-amber-900"
                                }`}
                            >
                                {simTomorrowFits ? <CheckCircle2Icon className="w-3.5 h-3.5 text-emerald-600" /> : <AlertCircleIcon className="w-3.5 h-3.5 text-amber-600" />}
                                <span>
                                    <strong>Schedule Tomorrow:</strong> {simTomorrowNewTotal.toLocaleString()} / {limit.toLocaleString()} ({simTomorrowUtil}%) —{" "}
                                    {simTomorrowFits ? "Safe" : "Overallocated (Stagger to Friday)"}
                                </span>
                            </div>
                        </div>
                    </div>
                </div>
            )}

            {/* 4. CRYSTAL-CLEAR 7-DAY DISPATCH CAPACITY RUNWAY */}
            {(() => {
                // Find the sending day with the most free slots so team members immediately see the best launch day
                let bestLaunchIdx = -1;
                let maxFreeSlots = -1;
                timeline.forEach((d, i) => {
                    if (!d.is_sending_day) return;
                    const free = Math.max(0, limit - d.projected_leads);
                    if (free > maxFreeSlots) {
                        maxFreeSlots = free;
                        bestLaunchIdx = i;
                    }
                });

                const selectedDay = timeline[selectedDayIdx] || timeline[0];
                const selectedFree = selectedDay && selectedDay.is_sending_day
                    ? Math.max(0, limit - selectedDay.projected_leads)
                    : 0;

                const formatShortDate = (iso: string) => {
                    try {
                        const d = new Date(`${iso}T00:00:00`);
                        return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
                    } catch {
                        return iso.slice(5);
                    }
                };

                const getVerdict = (day: typeof selectedDay, free: number) => {
                    if (!day) return "";
                    if (!day.is_sending_day) {
                        return "Weekend warmup only — cold sequences automatically pause to protect sender reputation.";
                    }
                    if (day.utilization_pct >= 95) {
                        return `At capacity (${free.toLocaleString()} slots left) — stagger new campaigns to another weekday.`;
                    }
                    if (day.utilization_pct >= 75) {
                        return `Heavy queue — safe for smaller batches up to ${free.toLocaleString()} leads.`;
                    }
                    return `Wide open — ${free.toLocaleString()} free slots available for new campaigns.`;
                };

                return (
                    <div className="space-y-3 mb-2">
                        {/* Header + Plain-English Color Legend */}
                        <div className="flex flex-wrap items-center justify-between gap-2.5 text-[11.5px]">
                            <div className="flex items-center gap-2">
                                <span className="font-semibold text-slate-900 dark:text-zinc-100 flex items-center gap-1.5">
                                    <TrendingUpIcon className="w-3.5 h-3.5 text-slate-500" />
                                    7-Day Dispatch Capacity Runway
                                </span>
                                <span className="text-[11px] text-slate-400 hidden sm:inline">
                                    · Click any day to inspect available send slots
                                </span>
                            </div>

                            {/* Compact Visual Legend */}
                            <div className="flex flex-wrap items-center gap-3 text-[10.5px] text-slate-500">
                                <span className="inline-flex items-center gap-1.5">
                                    <span className="w-2.5 h-2.5 rounded-[3px] bg-[#FFE600] border border-black/15" />
                                    Today
                                </span>
                                <span className="inline-flex items-center gap-1.5">
                                    <span className="w-2.5 h-2.5 rounded-[3px] bg-[#111113]" />
                                    Queued
                                </span>
                                <span className="inline-flex items-center gap-1.5">
                                    <span className="w-2.5 h-2.5 rounded-[3px] bg-stone-200/80 border border-stone-300/60" />
                                    Free Slots
                                </span>
                                <span className="inline-flex items-center gap-1.5">
                                    <span className="w-2.5 h-2.5 rounded-[3px] bg-[repeating-linear-gradient(-45deg,rgba(148,163,184,0.3),rgba(148,163,184,0.3)_2px,transparent_2px,transparent_4px)] border border-stone-300" />
                                    Warmup Rest
                                </span>
                                <span className="pl-2 border-l border-stone-200 font-medium text-slate-600 tabular-nums">
                                    Daily Cap: {limit.toLocaleString()}
                                </span>
                            </div>
                        </div>

                        {/* 7-Day Interactive Runway Grid */}
                        <div className="rounded-xl border border-stone-200/90 dark:border-zinc-800 bg-[#FAF9F5]/70 dark:bg-zinc-900/50 p-3 sm:p-4 space-y-3">
                            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2 sm:gap-2.5">
                                {timeline.map((day, idx) => {
                                    const isToday = idx === 0;
                                    const isTomorrow = idx === 1;
                                    const isWeekend = !day.is_sending_day;
                                    const isSelected = selectedDayIdx === idx;
                                    const isBestLaunch = idx === bestLaunchIdx && !isWeekend;
                                    const freeSlots = isWeekend ? 0 : Math.max(0, limit - day.projected_leads);
                                    const heightPct = isWeekend
                                        ? 0
                                        : Math.min(100, Math.max(day.projected_leads > 0 ? 10 : 0, day.utilization_pct));

                                    let barFill = "bg-[#111113] dark:bg-zinc-200";
                                    if (isToday) barFill = "bg-[#FFE600] border border-black/15";
                                    else if (day.utilization_pct >= 95) barFill = "bg-rose-500";
                                    else if (day.utilization_pct >= 75) barFill = "bg-amber-500";

                                    return (
                                        <button
                                            key={day.date}
                                            type="button"
                                            onClick={() => setSelectedDayIdx(idx)}
                                            className={`group relative text-left rounded-xl p-2.5 transition-all cursor-pointer border flex flex-col justify-between ${
                                                isSelected
                                                    ? "bg-white dark:bg-zinc-800 border-[#111113] dark:border-white/50 shadow-sm ring-1 ring-[#111113]/10"
                                                    : "bg-white/60 dark:bg-zinc-900/40 border-stone-200/80 dark:border-zinc-800 hover:bg-white hover:border-stone-300"
                                            }`}
                                        >
                                            {/* Top Row: Day + Date + Status Pill */}
                                            <div className="flex items-start justify-between gap-1 mb-2">
                                                <div className="min-w-0">
                                                    <div className="text-[12px] font-semibold text-slate-950 dark:text-white leading-tight flex items-center gap-1">
                                                        <span>{day.day_name}</span>
                                                        {isTomorrow && (
                                                            <span className="text-[9.5px] font-normal text-slate-400">
                                                                Tmrw
                                                            </span>
                                                        )}
                                                    </div>
                                                    <div className="text-[10px] text-slate-400 tabular-nums">
                                                        {formatShortDate(day.date)}
                                                    </div>
                                                </div>

                                                {isToday ? (
                                                    <span className="px-1.5 py-0.5 rounded-full bg-[#111113] text-[#FFE600] text-[9px] font-bold uppercase tracking-wider shrink-0">
                                                        Today
                                                    </span>
                                                ) : isWeekend ? (
                                                    <span className="px-1.5 py-0.5 rounded-full bg-stone-100 text-slate-500 text-[9px] font-medium shrink-0">
                                                        Rest
                                                    </span>
                                                ) : isBestLaunch ? (
                                                    <span className="px-1.5 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200/80 text-[9px] font-semibold shrink-0">
                                                        Most Open
                                                    </span>
                                                ) : day.utilization_pct >= 80 ? (
                                                    <span className="px-1.5 py-0.5 rounded-full bg-amber-50 text-amber-700 border border-amber-200/80 text-[9px] font-semibold shrink-0">
                                                        Heavy
                                                    </span>
                                                ) : (
                                                    <span className="text-[10px] font-semibold text-slate-500 tabular-nums shrink-0">
                                                        {day.utilization_pct}%
                                                    </span>
                                                )}
                                            </div>

                                            {/* Vertical Capacity Gauge with 50% Guide & Clear Readout */}
                                            <div
                                                className={`relative w-full h-24 rounded-lg overflow-hidden flex items-end p-1 ${
                                                    isWeekend
                                                        ? "bg-[repeating-linear-gradient(-45deg,rgba(148,163,184,0.14),rgba(148,163,184,0.14)_4px,transparent_4px,transparent_8px)] border border-dashed border-stone-200/90 items-center justify-center"
                                                        : "bg-stone-100 dark:bg-zinc-800/90 border border-stone-200/60"
                                                }`}
                                            >
                                                {isWeekend ? (
                                                    <span className="text-[10px] font-medium text-slate-400 bg-white/85 px-2 py-0.5 rounded-full border border-stone-200/80">
                                                        Warmup Only
                                                    </span>
                                                ) : (
                                                    <>
                                                        {/* Subtle 50% midpoint guide */}
                                                        <div className="pointer-events-none absolute inset-x-1.5 top-1/2 border-t border-dashed border-stone-300/70" />

                                                        {/* Utilization % pill at top of empty space */}
                                                        <span className="pointer-events-none absolute top-1.5 right-1.5 text-[9.5px] font-mono font-semibold text-slate-500 tabular-nums">
                                                            {day.utilization_pct}%
                                                        </span>

                                                        {/* Animated Fill Bar */}
                                                        <motion.div
                                                            initial={{ height: 0 }}
                                                            animate={{ height: `${heightPct}%` }}
                                                            transition={{
                                                                duration: 0.5,
                                                                delay: idx * 0.04,
                                                                ease: [0.16, 1, 0.3, 1],
                                                            }}
                                                            className={`relative z-10 w-full rounded-[5px] ${barFill}`}
                                                        />
                                                    </>
                                                )}
                                            </div>

                                            {/* Bottom Plain-English Metrics: Queued / Free / Campaigns */}
                                            <div className="mt-2.5 pt-2 border-t border-stone-100 dark:border-zinc-700/60 space-y-1">
                                                {isWeekend ? (
                                                    <div className="text-[10.5px] text-slate-400 leading-snug">
                                                        No cold sends
                                                        <div className="text-[10px] text-slate-400/80">
                                                            Reputation rest
                                                        </div>
                                                    </div>
                                                ) : (
                                                    <>
                                                        <div className="flex items-baseline justify-between gap-1 text-[11px] tabular-nums">
                                                            <span className="text-slate-500 text-[10px]">Queued</span>
                                                            <span className="font-semibold text-slate-900 dark:text-white">
                                                                {day.projected_leads.toLocaleString()}
                                                            </span>
                                                        </div>
                                                        <div className="flex items-baseline justify-between gap-1 text-[11px] tabular-nums">
                                                            <span className="text-slate-500 text-[10px]">Free</span>
                                                            <span
                                                                className={`font-semibold ${
                                                                    freeSlots >= 1500
                                                                        ? "text-emerald-700 dark:text-emerald-400"
                                                                        : freeSlots >= 400
                                                                        ? "text-amber-700 dark:text-amber-400"
                                                                        : "text-rose-600"
                                                                }`}
                                                            >
                                                                +{freeSlots.toLocaleString()}
                                                            </span>
                                                        </div>
                                                        <div className="text-[10px] text-slate-400 tabular-nums pt-0.5">
                                                            {day.campaigns_count}{" "}
                                                            {day.campaigns_count === 1 ? "campaign" : "campaigns"}
                                                        </div>
                                                    </>
                                                )}
                                            </div>
                                        </button>
                                    );
                                })}
                            </div>

                            {/* Selected Day Plain-English Breakdown Strip */}
                            {selectedDay && (
                                <div className="rounded-lg bg-white dark:bg-zinc-900 border border-stone-200/80 dark:border-zinc-800 px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[11.5px]">
                                    <div className="flex items-center gap-2 min-w-0">
                                        <span
                                            className={`w-2 h-2 rounded-full shrink-0 ${
                                                !selectedDay.is_sending_day
                                                    ? "bg-slate-400"
                                                    : selectedDayIdx === 0
                                                    ? "bg-[#FFE600] ring-1 ring-black/20"
                                                    : selectedDay.utilization_pct >= 80
                                                    ? "bg-amber-500"
                                                    : "bg-emerald-500"
                                            }`}
                                        />
                                        <span className="font-semibold text-slate-900 dark:text-white shrink-0">
                                            {selectedDay.day_name}, {formatShortDate(selectedDay.date)}:
                                        </span>
                                        <span className="text-slate-600 dark:text-zinc-300 truncate">
                                            {getVerdict(selectedDay, selectedFree)}
                                        </span>
                                    </div>
                                    {selectedDay.is_sending_day && (
                                        <div className="flex items-center gap-3 text-[11px] tabular-nums shrink-0 text-slate-500">
                                            <span>
                                                <strong className="text-slate-900 dark:text-white">
                                                    {selectedDay.projected_leads.toLocaleString()}
                                                </strong>{" "}
                                                / {limit.toLocaleString()} used
                                            </span>
                                            <span className="text-emerald-700 dark:text-emerald-400 font-semibold">
                                                {selectedFree.toLocaleString()} slots free
                                            </span>
                                            <span>
                                                {selectedDay.campaigns_count}{" "}
                                                {selectedDay.campaigns_count === 1 ? "campaign" : "campaigns"}
                                            </span>
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>
                    </div>
                );
            })()}

            {/* 5. ALIGNED CAMPAIGNS ROSTER (COLLAPSIBLE) */}
            {isRosterExpanded && (
                <div className="mt-4 pt-4 border-t border-slate-200/80 dark:border-zinc-800 animate-in fade-in duration-200 space-y-3">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                        <div className="flex items-center gap-2">
                            <h4 className="text-[12.5px] font-bold text-slate-900 dark:text-white">
                                Active Aligned Campaigns Taking Quota ({alignedCampaigns.length})
                            </h4>
                            <span className="text-[11px] text-slate-500">Sorted by lead volume</span>
                        </div>

                        {/* Search & Filter */}
                        <div className="flex items-center gap-2">
                            <div className="relative">
                                <SearchIcon className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
                                <input
                                    type="text"
                                    placeholder="Filter campaign or owner..."
                                    value={searchFilter}
                                    onChange={(e) => setSearchFilter(e.target.value)}
                                    className="pl-8 pr-2.5 py-1 text-[11.5px] rounded-md border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-slate-900 dark:text-white w-48 focus:outline-none focus:ring-1 focus:ring-amber-500"
                                />
                            </div>

                            <select
                                value={ownerFilter}
                                onChange={(e) => setOwnerFilter(e.target.value)}
                                className="px-2 py-1 text-[11.5px] rounded-md border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-slate-800 dark:text-zinc-200"
                            >
                                <option value="ALL">All Owners ({owners.length})</option>
                                {owners.map((owner) => (
                                    <option key={owner} value={owner}>
                                        {owner}
                                    </option>
                                ))}
                            </select>
                        </div>
                    </div>

                    {/* Campaigns Table */}
                    <div className="overflow-x-auto rounded-lg border border-slate-200 dark:border-zinc-800">
                        <table className="w-full text-left text-[11.5px]">
                            <thead className="bg-slate-50 dark:bg-zinc-800/80 text-slate-600 dark:text-zinc-400 font-semibold border-b border-slate-200 dark:border-zinc-700">
                                <tr>
                                    <th className="py-2 px-3">Campaign Name</th>
                                    <th className="py-2 px-3">Owner</th>
                                    <th className="py-2 px-3 text-right">Uncontacted</th>
                                    <th className="py-2 px-3 text-right">In Sequence</th>
                                    <th className="py-2 px-3 text-right">Est. Daily Dispatch</th>
                                    <th className="py-2 px-3 text-right">Quota Share</th>
                                    <th className="py-2 px-3 text-center">Schedule</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100 dark:divide-zinc-800 bg-white dark:bg-zinc-900">
                                {filteredCampaigns.length === 0 ? (
                                    <tr>
                                        <td colSpan={7} className="py-4 text-center text-slate-400">
                                            No aligned campaigns match filter.
                                        </td>
                                    </tr>
                                ) : (
                                    filteredCampaigns.map((camp) => (
                                        <tr key={camp.id} className="hover:bg-slate-50/60 dark:hover:bg-zinc-800/40 transition-colors">
                                            <td className="py-2 px-3 font-medium text-slate-900 dark:text-zinc-100 max-w-[220px] truncate" title={camp.name}>
                                                {camp.name}
                                            </td>
                                            <td className="py-2 px-3 text-slate-600 dark:text-zinc-400 flex items-center gap-1.5">
                                                <UserIcon className="w-3 h-3 text-slate-400 shrink-0" />
                                                <span className="truncate">{camp.owner_name}</span>
                                            </td>
                                            <td className="py-2 px-3 text-right font-mono font-medium text-slate-800 dark:text-zinc-200">
                                                {camp.uncontacted_leads.toLocaleString()}
                                            </td>
                                            <td className="py-2 px-3 text-right font-mono text-slate-500">
                                                {camp.in_sequence_leads.toLocaleString()}
                                            </td>
                                            <td className="py-2 px-3 text-right font-mono font-bold text-amber-700 dark:text-amber-400">
                                                ~{camp.estimated_daily} / day
                                            </td>
                                            <td className="py-2 px-3 text-right">
                                                <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-300">
                                                    {camp.quota_share_pct}%
                                                </span>
                                            </td>
                                            <td className="py-2 px-3 text-center text-[10.5px] text-slate-500">
                                                {camp.preferred_hour}:00 IST · Mon–Fri
                                            </td>
                                        </tr>
                                    ))
                                )}
                            </tbody>
                        </table>
                    </div>
                </div>
            )}
        </div>
    );
}
export default CapacityScheduleTracker;
