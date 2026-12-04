// Unibox — three-column overview layout.
//
//   ┌── Top metric strip ─────────────────────────────────────────┐
//   │ Inbox · [scope chip] · unread · awaiting · today · week · …│
//   ├──────────┬────────────────────────┬─────────────────────────┤
//   │  Scope   │ Conversation list      │ Thread (live fetch)     │
//   │  rail    │ (search + dense rows)  │ (deep-linkable URL)     │
//   │ (220px)  │       (360px)          │  flex-1                 │
//   └──────────┴────────────────────────┴─────────────────────────┘
//
// All counts in the rail and strip come from /unibox/overview in one
// round trip — server truth, no client guesswork. Snoozed and
// Awaiting reply are real backend scopes, not "soon" placeholders.

import React from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { motion } from "framer-motion";
import { ChevronLeftIcon, InboxIcon } from "lucide-react";

import { ConversationList } from "@/components/app/unibox/ConversationList";
import { ScheduledList } from "@/components/app/unibox/ScheduledList";
import { ThreadView } from "@/components/app/unibox/ThreadView";
import { ScopeRail, scopeKey, type UniboxScope } from "@/components/app/unibox/ScopeRail";
import { ScopeSheet } from "@/components/app/unibox/ScopeSheet";
import { UniboxHeader, UNIBOX_TEAM_MEMBERS, type UniboxDatePreset, type UniboxDateFilterState } from "@/components/app/unibox/UniboxHeader";
import useTeamMembers from "@/lib/api/hooks/app/unibox/useTeamMembers";
import useFeatureAccess from "@/hooks/useFeatureAccess";
import { LockedSurface } from "@/components/layout/LockedSurface";
import { NoAccess } from "@/components/layout/NoAccess";
import { usePermission } from "@/hooks/usePermission";
import { useUserProfile } from "@/hooks/context/user";
import { useAppStore } from "@/stores";
import useUniboxOverview from "@/lib/api/hooks/app/unibox/useUniboxOverview";
import { cn } from "@/lib/utils";
import type { UniboxSearchParams } from "@/lib/api/models/app/unibox/UniboxSearch";

function startOfToday(): Date {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

function startOfWeek(): Date {
  const d = startOfToday();
  d.setDate(d.getDate() - 6);
  return d;
}

export default function UniboxPage() {
  const access = useFeatureAccess();
  const canAccess = usePermission("ACCESS_UNIBOX");
  const overview = useUniboxOverview();
  const routeParams = useParams<{ scope?: string; threadId?: string }>();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const [scopeSheetOpen, setScopeSheetOpen] = React.useState(false);

  const { user } = useUserProfile();
  const userRole = String((user as any)?.role || "").toUpperCase();
  const userRoles = Array.isArray(user?.roles) ? user.roles.map((r: string) => String(r).toUpperCase()) : [];
  const isMaster = Boolean(user) && (
    user?.is_admin === true ||
    userRole === "OWNER" ||
    userRole === "MASTER" ||
    userRole === "ADMIN" ||
    userRoles.includes("OWNER") ||
    userRoles.includes("MASTER") ||
    userRoles.includes("ADMIN") ||
    user?.email?.toLowerCase() === "monu@theboredmonkey.com"
  );
  const teamQuery = useTeamMembers();
  const teamMembers = React.useMemo(() => {
    if (Array.isArray(teamQuery.data) && teamQuery.data.length > 0) return teamQuery.data;
    if (Array.isArray((teamQuery.data as any)?.data) && (teamQuery.data as any).data.length > 0) return (teamQuery.data as any).data;
    return UNIBOX_TEAM_MEMBERS;
  }, [teamQuery.data]);
  const userTeamMember = React.useMemo(() => {
    return teamMembers.find((m: any) => m.email?.toLowerCase() === user?.email?.toLowerCase());
  }, [user, teamMembers]);

  // Both Master and Team Members default to viewing all workspace replies, with full dropdown filtering by campaign owner
  const [selectedMemberId, setSelectedMemberId] = React.useState<string>("all");

  const [selectedCampaignId, setSelectedCampaignId] = React.useState<string>("all");
  const [dateFilter, setDateFilter] = React.useState<UniboxDateFilterState>({ preset: "all" });

  const handleSelectDatePreset = React.useCallback((preset: UniboxDatePreset) => {
    if (preset === "all") {
      setDateFilter({ preset: "all", label: undefined, since: undefined, until: undefined });
      return;
    }
    const now = new Date();
    if (preset === "today") {
      const since = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
      const until = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
      setDateFilter({ preset: "today", since, until, label: "Today" });
      return;
    }
    if (preset === "yesterday") {
      const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 0, 0, 0, 0);
      const until = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 23, 59, 59, 999);
      setDateFilter({ preset: "yesterday", since: yesterday, until, label: "Yesterday" });
      return;
    }
    if (preset === "7d") {
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6, 0, 0, 0, 0);
      const until = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
      setDateFilter({ preset: "7d", since: start, until, label: "Last 7 days" });
      return;
    }
    if (preset === "30d") {
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29, 0, 0, 0, 0);
      const until = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
      setDateFilter({ preset: "30d", since: start, until, label: "Last 30 days" });
      return;
    }
  }, []);

  const handleApplyCustomDateRange = React.useCallback((startStr: string, endStr: string) => {
    let since: Date | undefined;
    let until: Date | undefined;
    let label = "Custom";
    if (startStr) {
      const parts = startStr.split("-").map(Number);
      since = new Date(parts[0], parts[1] - 1, parts[2], 0, 0, 0, 0);
    }
    if (endStr) {
      const parts = endStr.split("-").map(Number);
      until = new Date(parts[0], parts[1] - 1, parts[2], 23, 59, 59, 999);
    }
    if (startStr && endStr) {
      label = `${startStr.slice(5)} to ${endStr.slice(5)}`;
    } else if (startStr) {
      label = `From ${startStr.slice(5)}`;
    } else if (endStr) {
      label = `Until ${endStr.slice(5)}`;
    }
    setDateFilter({
      preset: "custom",
      since,
      until,
      customStart: startStr,
      customEnd: endStr,
      label,
    });
  }, []);

  // ── URL state ──────────────────────────────────────────────────
  // Readable, path-based URLs: /app/unibox/<scope>[/<threadId>]. The scope is a
  // path segment (all, unread, today, week, awaiting, snoozed, scheduled, or a
  // mailbox/tag/category view); an open thread is the next segment; ref (the
  // opaque mailbox/tag/label id for those scopes) is the only query param left.
  // Accounts are no longer in the URL: the thread fetch scans every mailbox the
  // user owns, which is the right default for a unified inbox.
  const urlScope = routeParams.scope ?? "all";
  const urlThread = routeParams.threadId ?? null;
  const urlScopeRef = searchParams.get("ref");

  // goTo writes the URL by merging the requested changes over the current path
  // (an omitted field keeps its current value; pass null to clear).
  const goTo = React.useCallback(
    (next: { scope?: string; threadId?: string | null; ref?: string | null }) => {
      const scope = next.scope ?? urlScope;
      const threadId =
        next.threadId === undefined ? urlThread : next.threadId;
      const ref = next.ref === undefined ? urlScopeRef : next.ref;
      let path = `/app/unibox/${scope || "all"}`;
      if (threadId) path += `/${encodeURIComponent(threadId)}`;
      if (ref) path += `?ref=${encodeURIComponent(ref)}`;
      navigate(path, { replace: true });
    },
    [navigate, urlScope, urlThread, urlScopeRef],
  );

  // Keep the open thread in sync between the URL (deep-linkable) and the store
  // (set by row clicks + keyboard nav) through a single reconciler. Tracking
  // which side actually moved lets the two writers converge; two mutually
  // writing effects would instead swap the values every commit, remounting the
  // thread pane in a tight loop whenever the store and URL start out disagreeing
  // (a stale singleton thread id carried into a fresh /app/unibox/all session).
  const setSelectedThreadId = useAppStore((s) => s.setSelectedThreadId);
  const storeThread = useAppStore((s) => s.selectedThreadId);
  const lastUrlThread = React.useRef(urlThread);
  const lastStoreThread = React.useRef(storeThread);
  React.useEffect(() => {
    const urlMoved = urlThread !== lastUrlThread.current;
    const storeMoved = storeThread !== lastStoreThread.current;
    lastUrlThread.current = urlThread;
    lastStoreThread.current = storeThread;
    if (urlThread === storeThread) return;
    // The store wins only when it alone moved (a click / keypress); otherwise
    // the URL is the source of truth (deep link, back/forward, mount mismatch).
    if (storeMoved && !urlMoved) goTo({ threadId: storeThread });
    else setSelectedThreadId(urlThread);
  }, [urlThread, storeThread, setSelectedThreadId, goTo]);

  // ── Scope (derived from URL + ref) ─────────────────────────────
  const scope: UniboxScope = React.useMemo(() => {
    switch (urlScope) {
      case "unread":
        return { kind: "unread" };
      case "today":
        return { kind: "today" };
      case "week":
        return { kind: "week" };
      case "awaiting":
        return { kind: "awaiting" };
      case "agent_drafts":
        return { kind: "agent_drafts" };
      case "snoozed":
        return { kind: "snoozed" };
      case "scheduled":
        return { kind: "scheduled" };
      case "inbox":
      case "sent":
      case "drafts":
      case "archive":
      case "spam":
      case "trash":
        // Folder scopes are direct URL segments: /app/unibox/spam.
        return { kind: "folder", folder: urlScope };
      case "mailbox":
        return urlScopeRef
          ? { kind: "mailbox", mailboxId: urlScopeRef }
          : { kind: "all" };
      case "tag":
        return urlScopeRef
          ? { kind: "tag", tagId: urlScopeRef }
          : { kind: "all" };
      case "category":
        return urlScopeRef
          ? { kind: "category", categoryId: urlScopeRef }
          : { kind: "all" };
      default:
        return { kind: "all" };
    }
  }, [urlScope, urlScopeRef]);

  const setScope = React.useCallback(
    (s: UniboxScope) => {
      switch (s.kind) {
        case "folder":
          goTo({ scope: s.folder, ref: null });
          return;
        case "mailbox":
          goTo({ scope: "mailbox", ref: s.mailboxId });
          return;
        case "tag":
          goTo({ scope: "tag", ref: s.tagId });
          return;
        case "category":
          goTo({ scope: "category", ref: s.categoryId });
          return;
        case "all":
          goTo({ scope: "all", ref: null });
          return;
        default:
          goTo({ scope: s.kind, ref: null });
      }
    },
    [goTo],
  );

  // ── Scope → server search params ───────────────────────────────
  // Derived synchronously (initial state + render-phase reset), NOT in
  // an effect: an effect runs after paint, so on a reload of a scoped
  // URL the list would fire and render the default "all" query first,
  // then flash to the scoped one.
  const storeEmails = useAppStore((s) => s.emails);
  const tagAccountIds = React.useMemo(
    () =>
      scope.kind === "tag"
        ? storeEmails
            .filter((m) => (m.tags ?? []).includes(scope.tagId))
            .map((m) => m.id)
        : null,
    [scope, storeEmails],
  );
  const paramsForScope = React.useCallback(
    (sortBy: UniboxSearchParams["sortBy"]): UniboxSearchParams => {
      const next: UniboxSearchParams = { sortBy: sortBy ?? "newest" };
      switch (scope.kind) {
        case "all":
          next.folder = "inbox";
          break;
        case "unread":
          next.unseen = true;
          next.folder = "inbox";
          break;
        case "today":
          next.since = startOfToday();
          next.folder = "inbox";
          break;
        case "week":
          next.since = startOfWeek();
          next.folder = "inbox";
          break;
        case "awaiting":
          next.awaitingReply = true;
          break;
        case "agent_drafts":
          next.agentDrafts = true;
          break;
        case "snoozed":
          next.snoozed = true;
          break;
        case "folder":
          next.folder = scope.folder;
          break;
        case "mailbox":
          next.accountIds = [scope.mailboxId];
          next.folder = "inbox";
          break;
        case "tag":
          // Tag→mailbox membership resolves through the store's
          // mailbox directory (populated by DataSyncProvider); the
          // server only knows accountIds.
          next.accountIds = tagAccountIds ?? [];
          next.tagId = scope.tagId;
          break;
        case "category":
          // Conversation-label scope resolves to a server-side
          // category filter (category_ids); no client resolution
          // needed since labels live on the thread, not the
          // mailbox.
          next.categoryIds = [scope.categoryId];
          break;
      }

      if (selectedMemberId !== "all" && scope.kind !== "mailbox") {
        next.memberId = selectedMemberId;
      }

      if (selectedCampaignId !== "all") {
        next.campaignId = selectedCampaignId;
      }

      if (dateFilter.since) {
        next.since = dateFilter.since;
      }
      if (dateFilter.until) {
        next.until = dateFilter.until;
      }

      return next;
    },
    [scope, tagAccountIds, selectedMemberId, selectedCampaignId, dateFilter],
  );
  const [params, setParams] = React.useState<UniboxSearchParams>(() =>
    paramsForScope("newest"),
  );
  // Reset filters when the scope changes or member/campaign/date filter changes,
  // keeping only the sort. Setting state during render re-renders before commit.
  const tagIdsKey = tagAccountIds?.join(",") ?? "";
  const dateFilterKey = `${dateFilter.preset}_${dateFilter.since?.getTime() || ""}_${dateFilter.until?.getTime() || ""}`;
  const [prevReset, setPrevReset] = React.useState({ scope, tagIdsKey, selectedMemberId, selectedCampaignId, dateFilterKey });
  if (
    prevReset.scope !== scope ||
    prevReset.tagIdsKey !== tagIdsKey ||
    prevReset.selectedMemberId !== selectedMemberId ||
    prevReset.selectedCampaignId !== selectedCampaignId ||
    prevReset.dateFilterKey !== dateFilterKey
  ) {
    setPrevReset({ scope, tagIdsKey, selectedMemberId, selectedCampaignId, dateFilterKey });
    setParams((prev) => paramsForScope(prev.sortBy));
  }

  // ── Scope label for header chip ────────────────────────────────
  const overviewData = overview.data;
  const scopeLabel = React.useMemo(() => {
    switch (scope.kind) {
      case "unread":
        return "Unread";
      case "today":
        return "Today";
      case "week":
        return "This week";
      case "awaiting":
        return "Awaiting reply";
      case "agent_drafts":
        return "Agent drafts";
      case "snoozed":
        return "Snoozed";
      case "scheduled":
        return "Scheduled";
      case "folder":
        return scope.folder.charAt(0).toUpperCase() + scope.folder.slice(1);
      case "mailbox": {
        const m = overviewData?.mailboxes?.find((x) => x.id === scope.mailboxId);
        return m ? m.email : "Mailbox";
      }
      case "tag": {
        const t = overviewData?.tags?.find((x) => x.id === scope.tagId);
        return t ? `Tag · ${t.title}` : "Tag";
      }
      case "category": {
        const c = overviewData?.categories?.find(
          (x) => x.id === scope.categoryId,
        );
        return c ? `Label · ${c.title}` : "Label";
      }
      default:
        return "All";
    }
  }, [scope, overviewData]);

  const quickScopes = React.useMemo(
    () => [
      { id: "all", label: "All", scope: { kind: "all" } as UniboxScope, count: overviewData?.total, dot: null as string | null },
      {
        id: "unread",
        label: "Unread",
        scope: { kind: "unread" } as UniboxScope,
        count: overviewData?.unread,
        dot: (overviewData?.unread ?? 0) > 0 ? "bg-[#FFE600]" : "bg-stone-300",
      },
      {
        id: "awaiting",
        label: "Awaiting reply",
        scope: { kind: "awaiting" } as UniboxScope,
        count: overviewData?.awaiting_reply,
        dot: (overviewData?.awaiting_reply ?? 0) > 0 ? "bg-amber-500" : null,
      },
      { id: "today", label: "Today", scope: { kind: "today" } as UniboxScope, count: overviewData?.today, dot: null as string | null },
      { id: "snoozed", label: "Snoozed", scope: { kind: "snoozed" } as UniboxScope, count: overviewData?.snoozed, dot: null as string | null },
      { id: "scheduled", label: "Scheduled", scope: { kind: "scheduled" } as UniboxScope, count: overviewData?.scheduled_pending, dot: null as string | null },
    ],
    [overviewData],
  );

  const activeQuickScopeId = scope.kind;

  if (!canAccess) {
    return <NoAccess feature="the unified inbox" permissionLabel="Use unified inbox" />;
  }

  return (
    <LockedSurface
      locked={!access.loading && !access.hasInbox}
      feature="Unified inbox"
      blurb="Read and reply to every inbound message across every connected mailbox from one place — searchable, filterable, with realtime updates."
      minPlan="starter"
      bullets={[
        "Live overview: unread, awaiting reply, snoozed, today, week",
        "Scope rail with per-mailbox + per-tag unread counts",
        "Deep-linkable threads as a clean URL path",
        "Snooze any thread to clear it from the inbox until later",
      ]}
    >
      <div className="flex flex-col h-full bg-[#FAF9F5]">
        <UniboxHeader
          scopeLabel={scopeLabel}
          onClearScope={() => setScope({ kind: "all" })}
          onOpenScopeSheet={() => setScopeSheetOpen(true)}
          selectedMemberId={selectedMemberId}
          onSelectMember={(id) => setSelectedMemberId(id)}
          selectedCampaignId={selectedCampaignId}
          onSelectCampaign={(id) => setSelectedCampaignId(id)}
          dateFilter={dateFilter}
          onSelectDatePreset={handleSelectDatePreset}
          onApplyCustomDateRange={handleApplyCustomDateRange}
          isMaster={isMaster}
          currentUser={user}
        />

        {/* Quick Scope Command Strip with Framer Motion sliding Obsidian pill */}
        <div className="h-10 px-4 border-b border-stone-200/90 bg-white/95 flex items-center justify-between gap-3 shrink-0 overflow-x-auto no-scrollbar">
          <div className="flex items-center gap-1">
            {quickScopes.map((item) => {
              const isActive = activeQuickScopeId === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setScope(item.scope)}
                  className={cn(
                    "relative h-7 px-2.5 rounded-lg inline-flex items-center gap-1.5 text-[12px] transition-colors whitespace-nowrap cursor-pointer",
                    isActive
                      ? "text-white font-medium"
                      : "text-stone-600 hover:text-stone-950 hover:bg-[#FAF9F5]",
                  )}
                >
                  {isActive && (
                    <motion.span
                      layoutId="unibox-quick-scope-pill"
                      className="absolute inset-0 rounded-lg bg-[#111113]"
                      transition={{ type: "spring", stiffness: 460, damping: 34 }}
                    />
                  )}
                  <span className="relative z-10 inline-flex items-center gap-1.5">
                    {item.dot && (
                      <span
                        className={cn(
                          "w-1.5 h-1.5 rounded-full shrink-0",
                          isActive && item.id === "unread" ? "bg-[#FFE600]" : item.dot,
                        )}
                      />
                    )}
                    <span>{item.label}</span>
                    {typeof item.count === "number" && (
                      <span
                        className={cn(
                          "text-[11px] tabular-nums font-semibold tracking-tight",
                          isActive ? "text-[#FFE600]" : "text-stone-400",
                        )}
                      >
                        {item.count.toLocaleString()}
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="hidden xl:flex items-center gap-3 text-[11px] text-stone-400 shrink-0">
            <span className="inline-flex items-center gap-1">
              <kbd className="px-1.5 py-0.5 rounded bg-[#FAF9F5] border border-stone-200/90 font-mono text-[10px] text-stone-600">
                J/K
              </kbd>
              <span>Navigate</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="px-1.5 py-0.5 rounded bg-[#FAF9F5] border border-stone-200/90 font-mono text-[10px] text-stone-600">
                R
              </kbd>
              <span>Reply</span>
            </span>
          </div>
        </div>

        <ScopeSheet
          open={scopeSheetOpen}
          setOpen={setScopeSheetOpen}
          scope={scope}
          onChange={setScope}
        />

        <div className="flex-1 min-h-0 flex">
          <aside className="hidden lg:flex w-[224px] shrink-0 h-full border-r border-stone-200/90 bg-[#FAF9F5]/80">
            <ScopeRail scope={scope} onChange={setScope} />
          </aside>

          {scope.kind === "scheduled" ? (
            // Scheduled scope takes the full right side — a
            // queued send has no thread context to load.
            <motion.div
              key="scheduled-pane"
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
              className="flex-1 min-w-0 flex flex-col overflow-hidden bg-white"
            >
              <ScheduledList />
            </motion.div>
          ) : (
            <>
              <div
                className={cn(
                  "w-full md:w-[368px] shrink-0 border-r border-stone-200/90 bg-white overflow-hidden flex-col",
                  urlThread ? "hidden md:flex" : "flex",
                )}
              >
                <ConversationList
                  scopeKey={scopeKey(scope)}
                  scopeLabel={scopeLabel}
                  params={params}
                  setParams={setParams}
                  activeDateLabel={dateFilter.preset !== "all" ? dateFilter.label : undefined}
                  onClearDateFilter={() => handleSelectDatePreset("all")}
                />
              </div>

              <div
                className={cn(
                  "flex-1 min-w-0 overflow-hidden flex-col bg-[#FAF9F5]/60",
                  urlThread ? "flex" : "hidden md:flex",
                )}
              >
                {urlThread ? (
                  <>
                    <button
                      type="button"
                      onClick={() => goTo({ threadId: null })}
                      className="md:hidden flex items-center gap-1 px-3 h-10 shrink-0 border-b border-stone-200/90 bg-white text-[13px] font-medium text-stone-700 hover:text-stone-950 active:bg-[#FAF9F5]"
                    >
                      <ChevronLeftIcon className="w-4 h-4" />
                      Inbox
                    </button>
                    <motion.div
                      key={urlThread}
                      initial={{ opacity: 0, y: 8 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                      className="flex-1 min-h-0 flex flex-col overflow-hidden bg-white"
                    >
                      {/* Keyed: the list is what has to survive a thread
                          change, the reader is what has to start clean, so a
                          half-typed reply never follows you to the next
                          conversation. */}
                      <ThreadView key={urlThread} threadId={urlThread} />
                    </motion.div>
                  </>
                ) : (
                  <div className="flex-1 flex items-center justify-center p-6">
                    <motion.div
                      initial={{ opacity: 0, y: 10 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
                      className="relative overflow-hidden w-full max-w-md rounded-2xl bg-[#111113] border border-white/10 p-6 text-white shadow-sm"
                    >
                      <div
                        aria-hidden="true"
                        className="pointer-events-none absolute -top-20 -right-20 w-56 h-56 rounded-full bg-[#FFE600]/[0.12] blur-3xl"
                      />
                      <div className="relative z-10">
                        <div className="flex items-center gap-2 text-[11px] uppercase tracking-[0.14em] text-stone-400 font-medium">
                          <span className="w-1.5 h-1.5 rounded-full bg-[#FFE600]" />
                          <InboxIcon className="w-3.5 h-3.5 text-stone-400" />
                          <span>Unified Inbox · {scopeLabel}</span>
                        </div>
                        <h2 className="mt-2.5 font-editorial text-[24px] font-normal tracking-tight text-white leading-tight">
                          Select a conversation
                        </h2>
                        <p className="mt-1.5 text-[12.5px] text-stone-400 leading-relaxed">
                          Pick a thread from the list to read history, reply, or snooze. Each thread opens at a clean shareable URL.
                        </p>

                        <div className="mt-5 rounded-xl border border-white/10 bg-white/[0.03] grid grid-cols-3 divide-x divide-white/10 overflow-hidden">
                          <button
                            type="button"
                            onClick={() => setScope({ kind: "unread" })}
                            className="p-3 text-left hover:bg-white/[0.05] transition-colors cursor-pointer"
                          >
                            <div className="text-[10.5px] uppercase tracking-wider text-stone-400">Unread</div>
                            <div className="mt-1 text-[18px] font-semibold tracking-tight tabular-nums text-[#FFE600]">
                              {(overviewData?.unread ?? 0).toLocaleString()}
                            </div>
                          </button>
                          <button
                            type="button"
                            onClick={() => setScope({ kind: "awaiting" })}
                            className="p-3 text-left hover:bg-white/[0.05] transition-colors cursor-pointer"
                          >
                            <div className="text-[10.5px] uppercase tracking-wider text-stone-400">Awaiting</div>
                            <div className="mt-1 text-[18px] font-semibold tracking-tight tabular-nums text-white">
                              {(overviewData?.awaiting_reply ?? 0).toLocaleString()}
                            </div>
                          </button>
                          <button
                            type="button"
                            onClick={() => setScope({ kind: "today" })}
                            className="p-3 text-left hover:bg-white/[0.05] transition-colors cursor-pointer"
                          >
                            <div className="text-[10.5px] uppercase tracking-wider text-stone-400">Today</div>
                            <div className="mt-1 text-[18px] font-semibold tracking-tight tabular-nums text-white">
                              {(overviewData?.today ?? 0).toLocaleString()}
                            </div>
                          </button>
                        </div>

                        <div className="mt-4 pt-3 border-t border-white/10 flex items-center justify-between text-[11px] text-stone-500 font-mono">
                          <span>J / K navigate</span>
                          <span>R reply</span>
                          <span>E archive</span>
                        </div>
                      </div>
                    </motion.div>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </LockedSurface>
  );
}
