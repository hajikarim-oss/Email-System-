// Forms: hosted lead-capture forms (issue #267). Editorial header, unified
// hairline stats strip, and warm-paper hairline ledger with live counters,
// submissions sparkline, sorting, multi-select with bulk actions; clicking a
// row opens the builder.

import React from "react";
import { useNavigate } from "react-router-dom";
import { AnimatePresence, motion } from "framer-motion";
import {
    CheckIcon,
    ChevronDownIcon,
    ChevronUpIcon,
    ClipboardListIcon,
    LinkIcon,
    Loader2Icon,
    MoreHorizontalIcon,
    PlusIcon,
    XIcon,
} from "lucide-react";
import toast from "react-hot-toast";

import { EmptyBlock } from "@/components/layout/Page";
import { NoAccess } from "@/components/layout/NoAccess";
import { SearchInput } from "@/components/ui/field";
import { SelectMenu } from "@/components/ui/select-menu";
import { Sparkline } from "@/components/ui/charts";
import { useUserProfile } from "@/hooks/context/user";
import {
    PopoverMenu,
    PopoverMenuContent,
    PopoverMenuItem,
    PopoverMenuSeparator,
    PopoverMenuTrigger,
} from "@/components/ui/popover-menu";
import { useConfirm } from "@/hooks/context/confirm";
import { usePermission, useWriteGuard } from "@/hooks/usePermission";
import { useCreateForm, useDeleteForm, useForms, useUpdateForm } from "@/lib/api/hooks/app/forms";
import type Form from "@/lib/api/models/app/forms/Form";
import type { AppError } from "@/lib/api/client/normalizeError";
import buildError from "@/lib/helper/buildError";
import timeAgo from "@/lib/helper/timeAgo";

const STATUS_DOT: Record<Form["status"], string> = {
    draft: "bg-stone-400",
    published: "bg-emerald-500",
    archived: "bg-amber-500",
};

const STATUS_LABEL: Record<Form["status"], string> = {
    draft: "Draft",
    published: "Published",
    archived: "Archived",
};

function conversionValue(f: Form): number {
    if (f.views_count <= 0) return -1;
    return Math.min(100, (f.submissions_count / f.views_count) * 100);
}

function conversion(f: Form): string {
    const v = conversionValue(f);
    return v < 0 ? "–" : `${v.toFixed(1)}%`;
}

type SortKey = "name" | "views" | "starts" | "submissions" | "conversion" | "identified" | "created";
type StatusFilter = "all" | Form["status"];

const STATUS_TABS: { value: StatusFilter; label: string }[] = [
    { value: "all", label: "All" },
    { value: "published", label: "Published" },
    { value: "draft", label: "Drafts" },
    { value: "archived", label: "Archived" },
];

const SORT_VALUE: Record<SortKey, (f: Form) => number | string> = {
    name: (f) => f.name.toLowerCase(),
    views: (f) => f.views_count,
    starts: (f) => f.starts_count ?? 0,
    submissions: (f) => f.submissions_count,
    conversion: conversionValue,
    identified: (f) => f.identified_count ?? 0,
    created: (f) => new Date(f.created_at).getTime(),
};

export default function FormsPage() {
    const canView = usePermission("VIEW_CONTACTS");
    if (!canView) return <NoAccess feature="forms" permissionLabel="View contacts" />;
    return <FormsList />;
}

function FormsList() {
    const navigate = useNavigate();
    const confirm = useConfirm();
    const write = useWriteGuard("MANAGE_CONTACTS");
    const guarded = (fn: () => void) => () => write.guard(fn)({});
    const forms = useForms();
    const create = useCreateForm();
    const update = useUpdateForm();
    const remove = useDeleteForm();

    const { user } = useUserProfile();
    const categories = React.useMemo(() => user?.categories ?? [], [user?.categories]);
    const categoryById = React.useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories]);

    const [query, setQuery] = React.useState("");
    const [status, setStatusFilter] = React.useState<StatusFilter>("all");
    const [category, setCategory] = React.useState("");
    const [sort, setSort] = React.useState<{ key: SortKey; dir: 1 | -1 }>({ key: "created", dir: -1 });
    const [selected, setSelected] = React.useState<string[]>([]);
    const [bulkBusy, setBulkBusy] = React.useState(false);

    const statusCounts = React.useMemo(() => {
        const all = forms.data ?? [];
        const counts: Record<StatusFilter, number> = { all: all.length, draft: 0, published: 0, archived: 0 };
        for (const f of all) counts[f.status] += 1;
        return counts;
    }, [forms.data]);

    const list = React.useMemo(() => {
        const all = forms.data ?? [];
        const q = query.trim().toLowerCase();
        const filtered = all.filter(
            (f) =>
                (status === "all" || f.status === status) &&
                (category === "" || (f.category_ids ?? []).includes(category)) &&
                (!q || f.name.toLowerCase().includes(q)),
        );
        const value = SORT_VALUE[sort.key];
        filtered.sort((a, b) => {
            const va = value(a);
            const vb = value(b);
            if (va === vb) return 0;
            return (va < vb ? -1 : 1) * sort.dir;
        });
        return filtered;
    }, [forms.data, query, status, category, sort]);

    const totals = React.useMemo(() => {
        const all = forms.data ?? [];
        const views = all.reduce((n, f) => n + f.views_count, 0);
        const starts = all.reduce((n, f) => n + (f.starts_count ?? 0), 0);
        const subs = all.reduce((n, f) => n + f.submissions_count, 0);
        return {
            forms: all.length,
            live: all.filter((f) => f.status === "published").length,
            views,
            starts,
            subs,
            conversion: views > 0 ? `${Math.min(100, (subs / views) * 100).toFixed(1)}%` : "–",
        };
    }, [forms.data]);

    const selectedSet = React.useMemo(() => new Set(selected), [selected]);
    const allSelected = list.length > 0 && list.every((f) => selectedSet.has(f.id));

    function toggleAll() {
        setSelected(allSelected ? [] : list.map((f) => f.id));
    }

    function toggleOne(id: string, on: boolean) {
        setSelected((prev) => (on ? [...prev, id] : prev.filter((x) => x !== id)));
    }

    function sortBy(key: SortKey) {
        setSort((prev) => (prev.key === key ? { key, dir: prev.dir === 1 ? -1 : 1 } : { key, dir: key === "name" ? 1 : -1 }));
    }

    async function createNew() {
        try {
            const f = await create.mutateAsync("Untitled form");
            navigate(`/app/forms/${f.id}`);
        } catch (err) {
            toast.error(buildError(err as AppError));
        }
    }

    async function duplicate(f: Form) {
        try {
            const copy = await create.mutateAsync(`${f.name} (copy)`.slice(0, 120));
            await update.mutateAsync({
                id: copy.id,
                w: {
                    fields: f.fields,
                    design: f.design,
                    success_message: f.success_message,
                    redirect_url: f.redirect_url,
                    campaign_id: f.campaign_id ?? null,
                    category_ids: f.category_ids,
                    allowed_domains: f.allowed_domains,
                    captcha_enabled: f.captcha_enabled,
                },
            });
            toast.success(`Duplicated as ${copy.name}`);
            navigate(`/app/forms/${copy.id}`);
        } catch (err) {
            toast.error(buildError(err as AppError));
        }
    }

    async function setStatus(f: Form, nextStatus: Form["status"]) {
        try {
            await update.mutateAsync({ id: f.id, w: { status: nextStatus } });
            toast.success(nextStatus === "published" ? "Form published" : nextStatus === "draft" ? "Form unpublished" : "Form archived");
        } catch (err) {
            toast.error(buildError(err as AppError));
        }
    }

    function askDelete(f: Form) {
        confirm.show(`Delete the form "${f.name}" and its ${f.submissions_count.toLocaleString()} submissions? Contacts it created are kept.`, async () => {
            try {
                await remove.mutateAsync(f.id);
                toast.success("Form deleted");
            } catch (err) {
                toast.error(buildError(err as AppError));
            }
        });
    }

    async function copyLink(f: Form) {
        if (!f.share_url) {
            toast.error("No public URL is configured for this instance");
            return;
        }
        await navigator.clipboard.writeText(f.share_url);
        toast.success("Link copied");
    }

    // Bulk actions run per-id over the existing mutations; a partial failure
    // reports how many made it.
    async function bulkStatus(nextStatus: Form["status"], label: string) {
        setBulkBusy(true);
        const results = await Promise.allSettled(selected.map((id) => update.mutateAsync({ id, w: { status: nextStatus } })));
        setBulkBusy(false);
        const ok = results.filter((r) => r.status === "fulfilled").length;
        if (ok === results.length) toast.success(`${ok} ${label}`);
        else toast.error(`${ok} of ${results.length} ${label}; the rest failed`);
        setSelected([]);
    }

    function bulkDelete() {
        const ids = [...selected];
        const total = (forms.data ?? []).filter((f) => ids.includes(f.id)).reduce((n, f) => n + f.submissions_count, 0);
        confirm.show(
            `Delete ${ids.length} forms and their ${total.toLocaleString()} submissions? Contacts they created are kept.`,
            async () => {
                setBulkBusy(true);
                const results = await Promise.allSettled(ids.map((id) => remove.mutateAsync(id)));
                setBulkBusy(false);
                const ok = results.filter((r) => r.status === "fulfilled").length;
                if (ok === results.length) toast.success(`${ok} forms deleted`);
                else toast.error(`${ok} of ${results.length} deleted; the rest failed`);
                setSelected([]);
            },
        );
    }

    return (
        <div className="min-h-full bg-[#FAF9F5] px-5 sm:px-7 py-6">
            <div className="max-w-[1440px] mx-auto space-y-5">
                {/* Editorial Header */}
                <motion.header
                    initial={{ opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
                    className="flex flex-wrap items-end justify-between gap-4 pb-1"
                >
                    <div className="min-w-0">
                        <h1 className="font-editorial text-[26px] sm:text-[30px] font-normal tracking-tight text-[#111113] leading-none">
                            Forms
                        </h1>
                        <p className="text-[13px] text-slate-600 mt-1.5">
                            Hosted lead-capture forms you can embed anywhere
                        </p>
                    </div>
                    <button
                        type="button"
                        onClick={guarded(createNew)}
                        disabled={create.isPending}
                        className="h-9 px-4 rounded-xl bg-[#FFE600] hover:bg-[#F2DC00] text-[#111113] border border-black/10 font-semibold text-[12.5px] inline-flex items-center gap-1.5 shadow-xs transition-colors cursor-pointer disabled:opacity-60 shrink-0"
                    >
                        {create.isPending ? <Loader2Icon className="w-3.5 h-3.5 animate-spin" /> : <PlusIcon className="w-3.5 h-3.5" />}
                        New form
                    </button>
                </motion.header>

                {/* Unified Hairline KPI Strip */}
                <motion.section
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.28, delay: 0.04, ease: [0.16, 1, 0.3, 1] }}
                    className="rounded-2xl border border-stone-200/90 bg-white overflow-hidden grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 divide-y sm:divide-y-0 divide-x divide-stone-200/70"
                >
                    <KpiCell label="Forms" value={totals.forms.toLocaleString()} sub={`${totals.live} live`} />
                    <KpiCell label="Views" value={totals.views.toLocaleString()} sub="all time" />
                    <KpiCell label="Starts" value={totals.starts.toLocaleString()} sub="began filling" />
                    <KpiCell
                        label="Submissions"
                        value={totals.subs.toLocaleString()}
                        sub="all time"
                        accent={totals.subs > 0}
                    />
                    <KpiCell label="Conversion" value={totals.conversion} sub="submissions / views" />
                </motion.section>

                {/* Warm-Paper Hairline Form Ledger */}
                <motion.section
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.3, delay: 0.08, ease: [0.16, 1, 0.3, 1] }}
                    className="rounded-2xl border border-stone-200/90 bg-white overflow-hidden"
                >
                    {/* Filter & Search Toolbar */}
                    <div className="px-5 py-3 border-b border-stone-200/80 flex flex-wrap items-center justify-between gap-3">
                        <div className="flex items-center gap-2.5 flex-wrap">
                            <span className="text-[11px] uppercase tracking-[0.12em] text-slate-500 font-semibold">
                                All forms
                            </span>
                            <span className="text-[11.5px] font-mono text-slate-400 tabular-nums">
                                {list.length}
                            </span>
                            <div className="h-3.5 w-px bg-stone-200 mx-0.5 hidden sm:block" />
                            <div className="inline-flex items-center gap-0.5 rounded-lg bg-[#FAF9F5] border border-stone-200/80 p-0.5">
                                {STATUS_TABS.map((t) => {
                                    const active = status === t.value;
                                    return (
                                        <button
                                            key={t.value}
                                            type="button"
                                            onClick={() => setStatusFilter(t.value)}
                                            className={`relative h-7 px-2.5 rounded-md text-[12px] font-medium transition-colors cursor-pointer ${
                                                active ? "text-[#111113]" : "text-slate-500 hover:text-slate-900"
                                            }`}
                                        >
                                            {active && (
                                                <motion.span
                                                    layoutId="forms-status-pill"
                                                    transition={{ type: "spring", stiffness: 520, damping: 38 }}
                                                    className="absolute inset-0 rounded-md bg-white border border-stone-200/80 shadow-2xs"
                                                />
                                            )}
                                            <span className="relative z-10 inline-flex items-center gap-1.5">
                                                {t.label}
                                                <span className="tabular-nums text-[11px] text-slate-400">
                                                    {statusCounts[t.value]}
                                                </span>
                                            </span>
                                        </button>
                                    );
                                })}
                            </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
                            {categories.length > 0 && (
                                <SelectMenu
                                    value={category}
                                    onChange={setCategory}
                                    options={[
                                        { value: "", label: "All categories" },
                                        ...categories.map((c) => ({ value: c.id, label: c.title })),
                                    ]}
                                    aria-label="Filter by category"
                                />
                            )}
                            <SearchInput value={query} onChange={setQuery} placeholder="Search forms…" className="w-full sm:w-56" />
                        </div>
                    </div>

                    {/* Ledger Content */}
                    <div className="overflow-x-auto">
                        {forms.isPending ? (
                            <div className="divide-y divide-stone-100">
                                {[...Array(4)].map((_, i) => (
                                    <div key={i} className="h-13 px-5 flex items-center gap-3">
                                        <div className="size-3.5 rounded bg-stone-100 animate-pulse" />
                                        <div className="h-3.5 w-48 rounded bg-stone-100 animate-pulse" />
                                        <div className="ml-auto h-3.5 w-32 rounded bg-stone-100 animate-pulse" />
                                    </div>
                                ))}
                            </div>
                        ) : forms.isError ? (
                            <EmptyBlock title="Couldn't load forms" body="Try again in a moment." />
                        ) : list.length === 0 ? (
                            (() => {
                                const filtered = Boolean(query) || status !== "all" || category !== "";
                                return (
                                    <EmptyBlock
                                        title={filtered ? "No forms match" : "No forms yet"}
                                        body={
                                            filtered
                                                ? "Try a different search or filter."
                                                : "Build a form, style it to match your site, and every submission becomes a contact — filed under your categories and optionally dropped straight into a campaign."
                                        }
                                        cta={
                                            filtered ? undefined : (
                                                <button
                                                    type="button"
                                                    onClick={guarded(createNew)}
                                                    className="h-8 px-3.5 rounded-lg bg-[#111113] hover:bg-zinc-800 text-white text-[12px] font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                                                >
                                                    <PlusIcon className="w-3.5 h-3.5" />
                                                    Create your first form
                                                </button>
                                            )
                                        }
                                    />
                                );
                            })()
                        ) : (
                            <table className="w-full text-left">
                                <thead className="bg-[#FAF9F5]/80 border-b border-stone-200/80">
                                    <tr>
                                        <th className="pl-5 pr-2 py-2.5 w-9">
                                            <input
                                                type="checkbox"
                                                className="w-3.5 h-3.5 rounded accent-[#111113] cursor-pointer"
                                                checked={allSelected}
                                                onChange={toggleAll}
                                            />
                                        </th>
                                        <SortTh label="Name" k="name" sort={sort} onSort={sortBy} className="max-w-0 w-full md:max-w-none md:w-auto" />
                                        <Th className="w-40 hidden lg:table-cell">Categories</Th>
                                        <Th className="w-24 hidden lg:table-cell">Trend</Th>
                                        <SortTh label="Views" k="views" sort={sort} onSort={sortBy} className="w-16 text-right" right />
                                        <SortTh label="Starts" k="starts" sort={sort} onSort={sortBy} className="w-16 text-right hidden md:table-cell" right />
                                        <SortTh label="Subs" k="submissions" sort={sort} onSort={sortBy} className="w-16 text-right" right />
                                        <SortTh label="Conv" k="conversion" sort={sort} onSort={sortBy} className="w-16 text-right hidden sm:table-cell" right />
                                        <SortTh label="Identified" k="identified" sort={sort} onSort={sortBy} className="w-20 text-right hidden md:table-cell" right />
                                        <SortTh label="Created" k="created" sort={sort} onSort={sortBy} className="w-24 hidden xl:table-cell" />
                                        <th className="w-12" />
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-stone-100">
                                    {list.map((f) => {
                                        const isSel = selectedSet.has(f.id);
                                        return (
                                            <tr
                                                key={f.id}
                                                onClick={() => navigate(`/app/forms/${f.id}`)}
                                                className={`group h-13 cursor-pointer transition-colors ${
                                                    isSel ? "bg-[#FFE600]/12 hover:bg-[#FFE600]/18" : "hover:bg-[#FAF9F5]"
                                                }`}
                                            >
                                                <td className="pl-5 pr-2" onClick={(e) => e.stopPropagation()}>
                                                    <input
                                                        type="checkbox"
                                                        className="w-3.5 h-3.5 rounded accent-[#111113] cursor-pointer"
                                                        checked={isSel}
                                                        onChange={(e) => toggleOne(f.id, e.target.checked)}
                                                    />
                                                </td>
                                                <td className="px-3 max-w-0 w-full md:max-w-none md:w-auto">
                                                    <div className="flex items-center gap-2.5 min-w-0">
                                                        <ClipboardListIcon className="w-3.5 h-3.5 text-stone-400 group-hover:text-[#111113] transition-colors shrink-0" />
                                                        <div className="min-w-0">
                                                            <div className="text-[13px] font-medium text-[#111113] truncate leading-tight flex items-center gap-2">
                                                                <span className="truncate">{f.name}</span>
                                                                <span className="inline-flex items-center gap-1.5 text-[10.5px] font-medium text-slate-600 shrink-0">
                                                                    <span className={`size-1.5 rounded-full ${STATUS_DOT[f.status]}`} />
                                                                    {STATUS_LABEL[f.status]}
                                                                </span>
                                                            </div>
                                                            <div className="text-[11px] text-slate-500 truncate mt-0.5">
                                                                Last submission {timeAgo(f.last_submission_at)}
                                                            </div>
                                                        </div>
                                                    </div>
                                                </td>
                                                <td className="px-3 hidden lg:table-cell">
                                                    <CategoryChips ids={f.category_ids ?? []} byId={categoryById} />
                                                </td>
                                                <td className="px-3 hidden lg:table-cell">
                                                    {(f.trend ?? []).some((v) => v > 0) ? (
                                                        <Sparkline values={f.trend ?? []} width={84} height={22} />
                                                    ) : (
                                                        <span className="text-[11px] text-stone-300">–</span>
                                                    )}
                                                </td>
                                                <NumTd muted>{f.views_count.toLocaleString()}</NumTd>
                                                <NumTd muted className="hidden md:table-cell">
                                                    {(f.starts_count ?? 0).toLocaleString()}
                                                </NumTd>
                                                <NumTd>{f.submissions_count.toLocaleString()}</NumTd>
                                                <NumTd muted className="hidden sm:table-cell">
                                                    {conversion(f)}
                                                </NumTd>
                                                <NumTd muted className="hidden md:table-cell">
                                                    {(f.identified_count ?? 0).toLocaleString()}
                                                </NumTd>
                                                <td className="px-3 text-[12px] text-slate-500 whitespace-nowrap hidden xl:table-cell">
                                                    {timeAgo(f.created_at)}
                                                </td>
                                                <td className="pr-3" onClick={(e) => e.stopPropagation()}>
                                                    <PopoverMenu align="end">
                                                        <PopoverMenuTrigger asChild>
                                                            <button
                                                                type="button"
                                                                aria-label="More"
                                                                className="size-7 rounded-lg text-slate-400 hover:text-[#111113] hover:bg-stone-100 inline-flex items-center justify-center transition-colors cursor-pointer"
                                                            >
                                                                <MoreHorizontalIcon className="w-3.5 h-3.5" />
                                                            </button>
                                                        </PopoverMenuTrigger>
                                                        <PopoverMenuContent minWidth={190}>
                                                            <PopoverMenuItem onSelect={() => navigate(`/app/forms/${f.id}`)}>Open builder</PopoverMenuItem>
                                                            <PopoverMenuItem onSelect={() => navigate(`/app/forms/${f.id}?tab=analytics`)}>
                                                                View analytics
                                                            </PopoverMenuItem>
                                                            <PopoverMenuItem onSelect={() => navigate(`/app/forms/${f.id}?tab=submissions`)}>
                                                                View submissions
                                                            </PopoverMenuItem>
                                                            {f.status === "published" && (
                                                                <PopoverMenuItem onSelect={() => void copyLink(f)}>
                                                                    <span className="inline-flex items-center gap-1.5">
                                                                        <LinkIcon className="w-3 h-3" /> Copy link
                                                                    </span>
                                                                </PopoverMenuItem>
                                                            )}
                                                            <PopoverMenuSeparator />
                                                            {f.status !== "published" && (
                                                                <PopoverMenuItem onSelect={guarded(() => void setStatus(f, "published"))}>Publish</PopoverMenuItem>
                                                            )}
                                                            {f.status === "published" && (
                                                                <PopoverMenuItem onSelect={guarded(() => void setStatus(f, "draft"))}>Unpublish</PopoverMenuItem>
                                                            )}
                                                            {f.status !== "archived" && (
                                                                <PopoverMenuItem onSelect={guarded(() => void setStatus(f, "archived"))}>Archive</PopoverMenuItem>
                                                            )}
                                                            <PopoverMenuItem onSelect={guarded(() => void duplicate(f))}>Duplicate</PopoverMenuItem>
                                                            <PopoverMenuSeparator />
                                                            <PopoverMenuItem onSelect={guarded(() => askDelete(f))}>Delete</PopoverMenuItem>
                                                        </PopoverMenuContent>
                                                    </PopoverMenu>
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        )}
                    </div>
                </motion.section>
            </div>

            {/* Obsidian Bulk Action Dock */}
            <AnimatePresence>
                {selected.length > 0 && (
                    <motion.div
                        initial={{ opacity: 0, y: 16 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: 12 }}
                        transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
                        className="fixed bottom-5 left-1/2 -translate-x-1/2 z-30 flex items-center max-w-[calc(100vw-24px)] flex-wrap justify-center md:max-w-none md:flex-nowrap gap-1.5 rounded-xl border border-white/10 bg-[#111113] text-white shadow-[0_14px_32px_-8px_rgba(17,17,19,0.45)] px-2.5 py-2"
                    >
                        <div className="inline-flex items-center gap-1.5 px-2.5 h-7 rounded-lg bg-[#FFE600] text-[#111113] text-[12px] font-semibold tabular-nums">
                            <CheckIcon className="w-3 h-3" strokeWidth={2.5} />
                            <span>{selected.length} selected</span>
                        </div>
                        <BarButton disabled={bulkBusy} onClick={guarded(() => void bulkStatus("published", "published"))}>
                            Publish
                        </BarButton>
                        <BarButton disabled={bulkBusy} onClick={guarded(() => void bulkStatus("draft", "unpublished"))}>
                            Unpublish
                        </BarButton>
                        <BarButton disabled={bulkBusy} onClick={guarded(() => void bulkStatus("archived", "archived"))}>
                            Archive
                        </BarButton>
                        <BarButton danger disabled={bulkBusy} onClick={guarded(bulkDelete)}>
                            {bulkBusy ? <Loader2Icon className="w-3 h-3 animate-spin" /> : "Delete"}
                        </BarButton>
                        <button
                            type="button"
                            aria-label="Clear selection"
                            onClick={() => setSelected([])}
                            className="size-7 rounded-lg text-white/60 hover:text-white hover:bg-white/10 inline-flex items-center justify-center transition-colors cursor-pointer"
                        >
                            <XIcon className="w-3.5 h-3.5" />
                        </button>
                    </motion.div>
                )}
            </AnimatePresence>
        </div>
    );
}

function KpiCell({
    label,
    value,
    sub,
    accent = false,
}: {
    label: string;
    value: string;
    sub: string;
    accent?: boolean;
}) {
    return (
        <div className="px-5 py-4">
            <div className="flex items-center gap-2">
                <span className="text-[10.5px] uppercase tracking-[0.12em] text-slate-500 font-semibold">
                    {label}
                </span>
                {accent && <span className="size-1.5 rounded-full bg-[#FFE600] ring-2 ring-[#FFE600]/30" />}
            </div>
            <div className="text-[22px] font-semibold tracking-tight text-[#111113] tabular-nums leading-none mt-2">
                {value}
            </div>
            <div className="text-[11px] text-slate-500 mt-1.5 truncate">{sub}</div>
        </div>
    );
}

// CategoryChips shows where a form files its contacts: up to two colored
// category chips plus an overflow count.
function CategoryChips({ ids, byId }: { ids: string[]; byId: Map<string, { id: string; title: string; color: string }> }) {
    const cats = ids.map((id) => byId.get(id)).filter((c): c is NonNullable<typeof c> => Boolean(c));
    if (cats.length === 0) return <span className="text-[11px] text-stone-300">–</span>;
    const shown = cats.slice(0, 2);
    return (
        <div className="flex items-center gap-1 min-w-0">
            {shown.map((c) => (
                <span
                    key={c.id}
                    className="inline-flex items-center gap-1 h-5 px-1.5 rounded-md bg-[#FAF9F5] border border-stone-200/90 text-[10.5px] text-slate-700 min-w-0"
                >
                    <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ backgroundColor: c.color || "#94a3b8" }} />
                    <span className="truncate max-w-20">{c.title}</span>
                </span>
            ))}
            {cats.length > 2 && <span className="text-[10.5px] text-slate-400 shrink-0 tabular-nums">+{cats.length - 2}</span>}
        </div>
    );
}

function Th({ children, className }: { children?: React.ReactNode; className?: string }) {
    return (
        <th className={`px-3 py-2.5 text-[10px] font-semibold text-slate-500 uppercase tracking-[0.12em] ${className ?? ""}`}>
            {children}
        </th>
    );
}

function SortTh({
    label,
    k,
    sort,
    onSort,
    className,
    right = false,
}: {
    label: string;
    k: SortKey;
    sort: { key: SortKey; dir: 1 | -1 };
    onSort: (k: SortKey) => void;
    className?: string;
    right?: boolean;
}) {
    const active = sort.key === k;
    const Arrow = sort.dir === 1 ? ChevronUpIcon : ChevronDownIcon;
    return (
        <Th className={className}>
            <button
                type="button"
                onClick={() => onSort(k)}
                className={`inline-flex items-center gap-0.5 uppercase tracking-[0.12em] transition-colors cursor-pointer ${
                    right ? "justify-end" : ""
                } ${active ? "text-[#111113]" : "hover:text-slate-800"}`}
            >
                {label}
                {active && <Arrow className="w-2.5 h-2.5" />}
            </button>
        </Th>
    );
}

function NumTd({ children, muted = false, className }: { children: React.ReactNode; muted?: boolean; className?: string }) {
    return (
        <td
            className={`px-3 text-right text-[12.5px] tabular-nums tracking-tight whitespace-nowrap ${
                muted ? "text-slate-600" : "font-semibold text-[#111113]"
            } ${className ?? ""}`}
        >
            {children}
        </td>
    );
}

function BarButton({
    children,
    onClick,
    disabled = false,
    danger = false,
}: {
    children: React.ReactNode;
    onClick: () => void;
    disabled?: boolean;
    danger?: boolean;
}) {
    return (
        <button
            type="button"
            disabled={disabled}
            onClick={onClick}
            className={`h-7 px-2.5 rounded-lg text-[12px] font-medium inline-flex items-center gap-1.5 transition-colors disabled:opacity-60 cursor-pointer ${
                danger ? "text-rose-400 hover:bg-rose-500/15 hover:text-rose-300" : "text-white/80 hover:text-white hover:bg-white/10"
            }`}
        >
            {children}
        </button>
    );
}
