# DESIGN.md — The Bored Monkey / Troops Visual System

## Aesthetic Direction
**Editorial Precision × Operational Calm** — inspired by Linear, Stripe, and Attio, anchored by TBM's signature warm paper canvas (`#FAF9F5`), obsidian ink (`#18181B`), and restrained electric yellow (`#FFE600`).

## Color Tokens (`web/src/global.css`)
- **Canvas:** `#FAF9F5` (warm paper) · Surface cards: `#FFFFFF`
- **Ink:** Primary `#0F172A` / `#18181B` · Secondary `#475569` · Muted `#64748B` (never lighter than 4.5:1 contrast on white)
- **Borders:** Hairline `border-stone-200/80` (default) · `border-stone-300` (hover)
- **Brand Accent (`#FFE600`):** Reserved strictly for **at most 1 primary CTA per viewport** (e.g., `+ New Campaign`) and tiny status indicators. Never flood multiple cards/badges with bright yellow.
- **Semantic Status (Used Sparingly):**
  - Positive / Safe: `emerald-600` text / `emerald-500` dot
  - Warning / Moderate: `amber-700` text / `amber-500` dot
  - Danger / Over-quota: `rose-600` text / `rose-500` dot

## Typography
- **Editorial Headlines:** `font-editorial` (`Newsreader`), `font-normal`, `tracking-tight`, `24px–30px` (compact, never bloated marketing hero size inside an app).
- **UI Copy:** `Plus Jakarta Sans` / `Inter`, `12px–13.5px`.
- **Numbers & Telemetry:** Always `tabular-nums` (`font-semibold` or `font-bold`, `tracking-tight`).

## Anti-Slop Rules (Enforced by Impeccable)
1. **No Duplicate CTAs:** Never place two primary buttons or three `Replies` triggers in the same header area.
2. **No Box-in-Box Icon Tiles:** Avoid repeating rounded-square gray icon boxes on every KPI card; use quiet inline 14px icons.
3. **No Redundant Copy:** Never repeat labels (`Today's Window (Today)` → `Today's Window`).
4. **No Emoji Statuses:** Use crisp 6px–8px semantic dots or Lucide icons instead of `🟢` / `⚠️` emojis.
5. **Cohesive Hairline Grids:** Prefer unified hairline-divided KPI strips (`divide-x`) over 6 separate floating shadowed boxes.
