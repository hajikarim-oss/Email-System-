import React from "react";
import { Link, Navigate, Outlet, useLocation } from "react-router-dom";
import { motion } from "framer-motion";
import { UsersIcon, LayoutGridIcon, SendIcon, InboxIcon } from "lucide-react";
import useFeatureAccess from "@/hooks/useFeatureAccess";
import { useAppStore } from "@/stores";

const TABS = [
    { label: "Dashboard", path: "/dashboard", Icon: LayoutGridIcon },
    { label: "All Creators", path: "", Icon: UsersIcon },
    { label: "Campaigns", path: "/campaigns", Icon: SendIcon },
    { label: "Creator Replies", path: "/inbox", Icon: InboxIcon },
] as const;

export default function NoddMenLayout() {
    const access = useFeatureAccess();
    const user = useAppStore((s) => s.user);
    const { pathname } = useLocation();
    const current = pathname.replace(/\/$/, "");

    const email = String(user?.email || "").toLowerCase();
    const canAccessNoddMen = access.canViewCreators || email === "pratik@theboredmonkey.com";

    if (!canAccessNoddMen) {
        return <Navigate to="/app/dashboard" replace />;
    }

    return (
        <div className="flex flex-col min-h-full">
            {/* Exact Tab Strip from CreatorsLayout — scoped to Dashboard / All Creators / Campaigns / Creator Replies */}
            <div className="shrink-0 px-3 flex items-center justify-between gap-2 border-b border-slate-200 bg-white dark:bg-[#18181B] dark:border-zinc-800 overflow-x-auto no-scrollbar">
                <div className="flex items-center gap-1">
                    {TABS.map(({ label, path, Icon }) => {
                        const to = `/app/nodd-men${path}`;
                        const active = path === "" ? current === to : current.startsWith(to);

                        return (
                            <Link
                                key={path || "all"}
                                to={to}
                                className={`relative h-10 px-3 inline-flex items-center gap-1.5 text-[12.5px] transition-colors whitespace-nowrap ${
                                    active
                                        ? "text-slate-900 dark:text-white font-medium"
                                        : "text-slate-500 hover:text-slate-800 dark:hover:text-zinc-200"
                                }`}
                            >
                                <Icon className="w-3.5 h-3.5" />
                                <span>{label}</span>
                                {active && (
                                    <motion.span
                                        layoutId="nodd-men-tab-underline"
                                        className="absolute left-1.5 right-1.5 -bottom-px h-0.5 rounded-full bg-[#18181B] dark:bg-white"
                                        transition={{ type: "spring", duration: 0.3, bounce: 0.15 }}
                                    />
                                )}
                            </Link>
                        );
                    })}
                </div>

                <span className="hidden sm:inline-flex items-center gap-1.5 px-2.5 h-6 rounded-full bg-[#111113] text-[#FFE600] text-[10px] font-bold uppercase tracking-wider shrink-0">
                    <span className="w-1.5 h-1.5 rounded-full bg-[#FFE600]" />
                    NODD MEN · org_nodd_men
                </span>
            </div>

            <div className="flex-1 min-h-0 flex flex-col">
                <Outlet />
            </div>
        </div>
    );
}
