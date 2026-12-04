import React, { useMemo, useState } from "react";
import { motion } from "framer-motion";
import { ArrowUpRightIcon, ChevronLeftIcon, ChevronRightIcon, ReplyIcon, UserCheckIcon } from "lucide-react";
import { cn } from "@/lib/utils";

export interface TeamMemberOption {
    id: string;
    name: string;
    email?: string;
    role?: string;
}

export interface RepliesSpineDeckProps {
    replies: any[];
    totalCount?: number;
    teamMembers?: TeamMemberOption[];
    onOpenHub: () => void;
    onSelectReply?: (reply: any) => void;
}

// Curated editorial book-spine palette tuned to TBM's warm-paper & obsidian system
const SPINE_THEMES = [
    {
        bg: "bg-[#EAE4D3]",
        text: "text-[#18181B]",
        muted: "text-[#57534E]",
        border: "border-[#DDD5C0]",
        avatarBg: "bg-[#18181B] text-[#FFE600]",
        pillBg: "bg-black/8 text-[#18181B]",
        divider: "border-black/10",
        quoteColor: "text-[#18181B]/25",
    },
    {
        bg: "bg-[#18181B]",
        text: "text-white",
        muted: "text-zinc-400",
        border: "border-white/10",
        avatarBg: "bg-[#FFE600] text-[#18181B]",
        pillBg: "bg-white/10 text-zinc-200",
        divider: "border-white/15",
        quoteColor: "text-[#FFE600]/45",
    },
    {
        bg: "bg-[#244337]",
        text: "text-[#F7F5EE]",
        muted: "text-[#B6CFC3]",
        border: "border-[#2F5747]",
        avatarBg: "bg-[#F7F5EE] text-[#244337]",
        pillBg: "bg-white/10 text-[#E5F2EC]",
        divider: "border-white/15",
        quoteColor: "text-[#F7F5EE]/25",
    },
    {
        bg: "bg-[#D9CEEE]",
        text: "text-[#18181B]",
        muted: "text-[#4C4563]",
        border: "border-[#C8BAE6]",
        avatarBg: "bg-[#18181B] text-white",
        pillBg: "bg-black/8 text-[#18181B]",
        divider: "border-black/10",
        quoteColor: "text-[#18181B]/25",
    },
    {
        bg: "bg-[#F4D35E]",
        text: "text-[#18181B]",
        muted: "text-[#594B1A]",
        border: "border-[#E6C245]",
        avatarBg: "bg-[#18181B] text-[#F4D35E]",
        pillBg: "bg-black/10 text-[#18181B]",
        divider: "border-black/10",
        quoteColor: "text-[#18181B]/25",
    },
    {
        bg: "bg-[#D96B43]",
        text: "text-white",
        muted: "text-orange-100",
        border: "border-[#C55B34]",
        avatarBg: "bg-[#18181B] text-white",
        pillBg: "bg-black/15 text-white",
        divider: "border-white/15",
        quoteColor: "text-white/25",
    },
];

function getInitials(name: string): string {
    const parts = String(name || "?")
        .replace(/@.*/, "")
        .replace(/[^a-zA-Z0-9\s]/g, " ")
        .trim()
        .split(/\s+/)
        .filter(Boolean);
    if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
    return (parts[0] || "R").slice(0, 2).toUpperCase();
}

const WINDOW_SIZE = 6;

function isReplyForMember(r: any, m: TeamMemberOption): boolean {
    if (!m || m.id === "all") return true;
    if (r?.team_member_id && r.team_member_id === m.id) return true;

    const mName = m.name.toLowerCase();
    const rTeam = String(r?.team_member || "").toLowerCase();

    if (rTeam && (rTeam.includes(mName) || mName.includes(rTeam))) return true;

    const firstName = m.name.split(" ")[0].toLowerCase();
    if (firstName.length > 2) {
        if (rTeam && rTeam.includes(firstName)) return true;
        const rCamp = String(r?.campaign || r?.campaign_name || "").toLowerCase();
        if (rCamp.includes(firstName)) return true;
    }

    const isMasterUser =
        mName.includes("monu") ||
        (m.email && m.email.toLowerCase().includes("monu"));
    if (isMasterUser) {
        if (rTeam.includes("master") || rTeam.includes("monu") || !r?.team_member_id) {
            const belongsToOther = [
                "snehal",
                "vatsal",
                "preeti",
                "sanika",
                "riya",
                "simran",
                "pratik",
                "naveen",
                "meenakshi",
            ].some(
                (other) =>
                    rTeam.includes(other) ||
                    String(r?.campaign || r?.campaign_name || "").toLowerCase().includes(other)
            );
            if (!belongsToOther) return true;
        }
    }

    return false;
}

export function RepliesSpineDeck({
    replies,
    totalCount,
    teamMembers = [],
    onOpenHub,
    onSelectReply,
}: RepliesSpineDeckProps) {
    const rawItems = replies || [];
    const [selectedMemberId, setSelectedMemberId] = useState<string>("all");
    const [activeGlobalIdx, setActiveGlobalIdx] = useState(0);

    // Build team member filter pills with live reply counts
    const memberFilters = useMemo(() => {
        const list: Array<{ id: string; name: string; shortName: string; count: number; member?: TeamMemberOption }> = [];
        const seenIds = new Set<string>();

        if (teamMembers.length > 0) {
            teamMembers.forEach((m) => {
                if (!m?.id || m.id === "all" || seenIds.has(m.id)) return;
                seenIds.add(m.id);
                const count = rawItems.filter((r) => isReplyForMember(r, m)).length;
                if (count > 0) {
                    const cleanName = m.name.replace(/\s*\(.*?\)\s*/g, "").trim();
                    list.push({
                        id: m.id,
                        name: cleanName,
                        shortName: cleanName.split(" ")[0] || cleanName,
                        count,
                        member: m,
                    });
                }
            });
        } else {
            // Fallback: derive distinct team_member names directly from replies
            const byName = new Map<string, number>();
            rawItems.forEach((r) => {
                const label = String(r?.team_member || "").trim();
                if (!label) return;
                byName.set(label, (byName.get(label) || 0) + 1);
            });
            byName.forEach((count, label) => {
                list.push({
                    id: label,
                    name: label,
                    shortName: label.split(" ")[0] || label,
                    count,
                    member: { id: label, name: label },
                });
            });
        }

        // Sort highest reply count first so the most active owners appear first
        return list.sort((a, b) => b.count - a.count);
    }, [rawItems, teamMembers]);

    const filteredItems = useMemo(() => {
        if (selectedMemberId === "all") return rawItems;
        const found = memberFilters.find((f) => f.id === selectedMemberId);
        if (!found?.member) return rawItems;
        return rawItems.filter((r) => isReplyForMember(r, found.member!));
    }, [rawItems, selectedMemberId, memberFilters]);

    if (rawItems.length === 0) return null;

    const allItems = filteredItems;
    const safeGlobalIdx = allItems.length > 0 ? Math.min(activeGlobalIdx, allItems.length - 1) : 0;
    const total = selectedMemberId === "all" ? (totalCount ?? allItems.length) : allItems.length;

    // Sliding 6-spine window across ALL filtered replies
    const pageStart = Math.floor(safeGlobalIdx / WINDOW_SIZE) * WINDOW_SIZE;
    const windowItems = allItems.slice(pageStart, pageStart + WINDOW_SIZE);

    const handleStep = (dir: -1 | 1) => {
        if (allItems.length === 0) return;
        setActiveGlobalIdx((prev) => (prev + dir + allItems.length) % allItems.length);
    };

    const handleSelectMember = (id: string) => {
        setSelectedMemberId(id);
        setActiveGlobalIdx(0);
    };

    return (
        <div className="rounded-2xl border border-stone-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 sm:p-5 overflow-hidden">
            {/* Compact Header Row */}
            <div className="flex items-center justify-between gap-3 mb-2.5">
                <div className="flex items-center gap-2.5 min-w-0">
                    <span className="inline-flex items-center justify-center w-6 h-6 rounded-md bg-[#111113] text-[#FFE600] shrink-0">
                        <ReplyIcon className="w-3.5 h-3.5" />
                    </span>
                    <div className="flex items-baseline gap-2 min-w-0">
                        <h3 className="text-[13px] font-semibold text-slate-950 dark:text-white tracking-tight truncate">
                            Latest Inbound Replies
                        </h3>
                        <span className="text-[11px] text-slate-500 tabular-nums shrink-0">
                            {allItems.length > 0 ? `${safeGlobalIdx + 1} of ${total}` : `0 of 0`} · click any spine
                        </span>
                    </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                    <button
                        type="button"
                        onClick={() => handleStep(-1)}
                        disabled={allItems.length <= 1}
                        className="w-7 h-7 rounded-md border border-stone-200/90 bg-white hover:bg-stone-50 disabled:opacity-40 text-slate-700 hover:text-slate-950 flex items-center justify-center transition-colors cursor-pointer"
                        aria-label="Previous reply"
                        title="Previous reply"
                    >
                        <ChevronLeftIcon className="w-3.5 h-3.5" />
                    </button>
                    <button
                        type="button"
                        onClick={() => handleStep(1)}
                        disabled={allItems.length <= 1}
                        className="w-7 h-7 rounded-md border border-stone-200/90 bg-white hover:bg-stone-50 disabled:opacity-40 text-slate-700 hover:text-slate-950 flex items-center justify-center transition-colors cursor-pointer"
                        aria-label="Next reply"
                        title="Next reply"
                    >
                        <ChevronRightIcon className="w-3.5 h-3.5" />
                    </button>
                    <button
                        type="button"
                        onClick={onOpenHub}
                        className="ml-1 inline-flex items-center gap-1 px-2.5 h-7 rounded-md border border-stone-200/90 bg-[#FAF9F5] hover:bg-slate-950 hover:text-white hover:border-slate-950 text-[11.5px] font-semibold text-slate-800 transition-colors cursor-pointer"
                    >
                        <span>View all {total}</span>
                        <ArrowUpRightIcon className="w-3 h-3" />
                    </button>
                </div>
            </div>

            {/* Team Member Filter Pills — Who Got the Reply */}
            {memberFilters.length > 0 && (
                <div className="flex items-center gap-1.5 mb-3 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                    <span className="text-[10.5px] font-medium text-slate-400 uppercase tracking-wider mr-1 shrink-0">
                        Received by
                    </span>
                    <button
                        type="button"
                        onClick={() => handleSelectMember("all")}
                        className={cn(
                            "inline-flex items-center gap-1.5 px-2.5 h-6 rounded-full text-[11px] font-semibold transition-all shrink-0 cursor-pointer border",
                            selectedMemberId === "all"
                                ? "bg-[#111113] text-white border-[#111113] shadow-2xs"
                                : "bg-[#FAF9F5] text-slate-700 border-stone-200/90 hover:border-stone-300 hover:bg-stone-100"
                        )}
                    >
                        <span>All Team</span>
                        <span
                            className={cn(
                                "text-[10px] font-mono tabular-nums px-1.5 rounded-full",
                                selectedMemberId === "all"
                                    ? "bg-[#FFE600] text-[#111113]"
                                    : "bg-stone-200/70 text-slate-600"
                            )}
                        >
                            {totalCount ?? rawItems.length}
                        </span>
                    </button>
                    {memberFilters.map((m) => {
                        const active = selectedMemberId === m.id;
                        return (
                            <button
                                key={m.id}
                                type="button"
                                onClick={() => handleSelectMember(m.id)}
                                title={`${m.name} (${m.count} replies)`}
                                className={cn(
                                    "inline-flex items-center gap-1.5 px-2.5 h-6 rounded-full text-[11px] font-medium transition-all shrink-0 cursor-pointer border",
                                    active
                                        ? "bg-[#111113] text-white border-[#111113] font-semibold shadow-2xs"
                                        : "bg-white text-slate-700 border-stone-200/90 hover:border-stone-300 hover:bg-stone-50"
                                )}
                            >
                                <span>{m.shortName}</span>
                                <span
                                    className={cn(
                                        "text-[10px] font-mono tabular-nums px-1.5 rounded-full",
                                        active
                                            ? "bg-[#FFE600] text-[#111113] font-bold"
                                            : "bg-stone-100 text-slate-500"
                                    )}
                                >
                                    {m.count}
                                </span>
                            </button>
                        );
                    })}
                </div>
            )}

            {/* Horizontal Click-Only Accordion — Zero Horizontal Overflow, Crisp Wrapping */}
            <div className="flex items-stretch gap-2 h-[220px] w-full overflow-hidden">
                {windowItems.map((rep: any, localIdx: number) => {
                    const globalIdx = pageStart + localIdx;
                    const isOpen = globalIdx === safeGlobalIdx;
                    const theme = SPINE_THEMES[globalIdx % SPINE_THEMES.length];
                    const senderName =
                        rep?.contact_name ||
                        rep?.lead_name ||
                        rep?.first_name ||
                        rep?.contact_email ||
                        rep?.lead_email ||
                        rep?.from_email ||
                        "Inbound Lead";
                    const senderEmail = rep?.contact_email || rep?.lead_email || rep?.from_email || "";
                    const campaignLabel = rep?.campaign || rep?.campaign_name || "";
                    const subjectText = String(rep?.subject || "").trim();
                    const rawBody =
                        rep?.snippet ||
                        rep?.reply_snippet ||
                        rep?.reply_preview ||
                        rep?.reply_body ||
                        rep?.body ||
                        "";
                    const cleanBody = String(rawBody)
                        .replace(/<[^>]+>/g, " ")
                        .replace(/\s+/g, " ")
                        .trim();
                    const displayMessage = cleanBody || subjectText || "New inbound reply received.";
                    const cls = String(
                        rep?.classification && rep.classification !== "NONE"
                            ? rep.classification
                            : "INTERESTED"
                    )
                        .replace(/_/g, " ")
                        .toUpperCase();
                    const ownerLabel = String(rep?.team_member || "").trim();
                    const initials = getInitials(senderName);

                    return (
                        <motion.div
                            key={rep?.id || `${senderName}-${globalIdx}`}
                            layout="position"
                            transition={{ type: "spring", stiffness: 360, damping: 34 }}
                            onClick={() => {
                                if (!isOpen) setActiveGlobalIdx(globalIdx);
                            }}
                            className={cn(
                                "relative rounded-2xl border overflow-hidden select-none flex",
                                theme.bg,
                                theme.border,
                                isOpen
                                    ? "flex-1 min-w-0 p-4 sm:p-5 flex-col justify-between shadow-xs"
                                    : "w-[46px] sm:w-[50px] shrink-0 py-3 px-1 flex-col items-center justify-between cursor-pointer hover:-translate-y-0.5 hover:brightness-[0.97] transition-all"
                            )}
                        >
                            {isOpen ? (
                                <motion.div
                                    key={`open-${globalIdx}`}
                                    initial={{ opacity: 0, y: 6 }}
                                    animate={{ opacity: 1, y: 0 }}
                                    transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
                                    className="flex flex-col justify-between h-full min-w-0"
                                >
                                    {/* Top Row: Quote Glyph + Subject + Counter */}
                                    <div className="flex items-center justify-between gap-3 min-w-0">
                                        <div className="flex items-center gap-2 min-w-0">
                                            <span
                                                className={cn(
                                                    "font-editorial text-[30px] leading-none select-none shrink-0 translate-y-1",
                                                    theme.quoteColor
                                                )}
                                            >
                                                &ldquo;
                                            </span>
                                            {subjectText && cleanBody && (
                                                <span
                                                    className={cn(
                                                        "text-[11.5px] font-medium truncate",
                                                        theme.muted
                                                    )}
                                                >
                                                    {subjectText}
                                                </span>
                                            )}
                                        </div>
                                        <div className="flex items-center gap-2 shrink-0">
                                            {ownerLabel && (
                                                <span
                                                    className={cn(
                                                        "inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold",
                                                        theme.pillBg
                                                    )}
                                                    title={`Reply received by ${ownerLabel}`}
                                                >
                                                    <UserCheckIcon className="w-3 h-3 opacity-75" />
                                                    <span>{ownerLabel.split(" ")[0]}</span>
                                                </span>
                                            )}
                                            <span
                                                className={cn(
                                                    "px-2 py-0.5 rounded-full text-[9.5px] font-semibold tracking-wider",
                                                    theme.pillBg
                                                )}
                                            >
                                                {cls}
                                            </span>
                                            <span
                                                className={cn(
                                                    "text-[10.5px] font-mono tabular-nums",
                                                    theme.muted
                                                )}
                                            >
                                                {String(globalIdx + 1).padStart(2, "0")} / {String(total).padStart(2, "0")}
                                            </span>
                                        </div>
                                    </div>

                                    {/* Cleanly Wrapped Editorial Reply Body */}
                                    <p
                                        className={cn(
                                            "text-[14.5px] sm:text-[15.5px] font-medium leading-[1.48] whitespace-normal break-words line-clamp-3 max-w-3xl my-1",
                                            theme.text
                                        )}
                                    >
                                        {displayMessage}
                                    </p>

                                    {/* Bottom Sender Bar + Open Action */}
                                    <div
                                        className={cn(
                                            "pt-2.5 border-t flex items-center justify-between gap-3 min-w-0",
                                            theme.divider
                                        )}
                                    >
                                        <div className="flex items-center gap-2.5 min-w-0">
                                            <span
                                                className={cn(
                                                    "w-7 h-7 rounded-full flex items-center justify-center text-[10.5px] font-bold shrink-0",
                                                    theme.avatarBg
                                                )}
                                            >
                                                {initials}
                                            </span>
                                            <div className="min-w-0">
                                                <div
                                                    className={cn(
                                                        "text-[12.5px] font-semibold truncate leading-tight",
                                                        theme.text
                                                    )}
                                                >
                                                    {senderName}
                                                </div>
                                                <div
                                                    className={cn(
                                                        "text-[11px] truncate mt-0.5",
                                                        theme.muted
                                                    )}
                                                >
                                                    {[campaignLabel, senderEmail].filter(Boolean).join(" · ") || "Direct Reply"}
                                                </div>
                                            </div>
                                        </div>

                                        <button
                                            type="button"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                if (onSelectReply) onSelectReply(rep);
                                                else onOpenHub();
                                            }}
                                            className={cn(
                                                "inline-flex items-center gap-1 px-3 h-7 rounded-lg text-[11.5px] font-semibold shrink-0 transition-opacity hover:opacity-85 cursor-pointer",
                                                theme.pillBg
                                            )}
                                        >
                                            <span>Open Thread</span>
                                            <ArrowUpRightIcon className="w-3.5 h-3.5" />
                                        </button>
                                    </div>
                                </motion.div>
                            ) : (
                                <>
                                    {/* Collapsed Vertical Book Spine */}
                                    <div className="flex-1 flex items-center justify-center overflow-hidden py-1">
                                        <span
                                            className={cn(
                                                "text-[11px] font-semibold tracking-tight whitespace-nowrap truncate max-h-[135px]",
                                                theme.text
                                            )}
                                            style={{
                                                writingMode: "vertical-rl",
                                                transform: "rotate(180deg)",
                                            }}
                                        >
                                            {senderName}
                                        </span>
                                    </div>
                                    <span
                                        className={cn(
                                            "w-7 h-7 rounded-full flex items-center justify-center text-[10px] font-bold shrink-0 shadow-2xs",
                                            theme.avatarBg
                                        )}
                                    >
                                        {initials}
                                    </span>
                                </>
                            )}
                        </motion.div>
                    );
                })}
            </div>
        </div>
    );
}
