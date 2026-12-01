import { db } from "../server/db";
import { resolveCreatorYouTubeChannelFree } from "../server/creator_scout";

const CONCURRENCY = Number(process.env.YT_CONCURRENCY || 12);
const LIMIT = Number(process.env.YT_LIMIT || 2500);

async function main() {
    if (!process.env.YOUTUBE_API_KEY) {
        console.error("Missing YOUTUBE_API_KEY in environment.");
        process.exit(1);
    }

    const { rows } = await db.query(
        `SELECT "id", "handle", "fullName", "primaryEmail", "instagramInsights"
         FROM "Creator"
         WHERE COALESCE("instagramInsights"->>'youtubeChannelUrl', '') <> ''
           AND COALESCE("instagramInsights"->>'youtubeSource', '') <> 'youtube_api_v3'
         ORDER BY "followersCount" DESC NULLS LAST
         LIMIT $1`,
        [LIMIT]
    );

    console.log(`Found ${rows.length} YouTube-linked creators to hydrate via YouTube Data API v3 (concurrency=${CONCURRENCY})...`);

    let processed = 0;
    let upgraded = 0;
    let emailsRecovered = 0;
    let skipped = 0;
    let errors = 0;
    let quotaHit = false;

    const startMs = Date.now();
    let idx = 0;

    async function worker() {
        while (idx < rows.length && !quotaHit) {
            const myIdx = idx++;
            const row = rows[myIdx] as any;
            const prevIg = (row.instagramInsights && typeof row.instagramInsights === "object") ? row.instagramInsights : {};
            const ytUrl = prevIg.youtubeChannelUrl || "";

            try {
                const yt = await resolveCreatorYouTubeChannelFree({
                    handle: row.handle || "",
                    fullName: row.fullName || undefined,
                    bio: prevIg.biography || undefined,
                    externalUrl: ytUrl || prevIg.website || undefined,
                });

                processed++;

                if (yt && yt.source === "youtube_api_v3") {
                    const merged = {
                        ...prevIg,
                        youtubeChannelId: yt.channelId || prevIg.youtubeChannelId,
                        youtubeChannelUrl: yt.channelUrl,
                        youtubeChannelTitle: yt.channelTitle,
                        youtubeSubscribersRaw: yt.subscribersRaw || prevIg.youtubeSubscribersRaw,
                        youtubeSubscribersCount: yt.subscribersCount ?? prevIg.youtubeSubscribersCount,
                        youtubeTotalViews: yt.totalViewsCount ?? prevIg.youtubeTotalViews,
                        youtubeVideoCount: yt.videoCount ?? prevIg.youtubeVideoCount,
                        youtubeAvgViews: yt.avgVideoViews ?? prevIg.youtubeAvgViews,
                        youtubeAvgLikes: yt.avgVideoLikes ?? prevIg.youtubeAvgLikes,
                        youtubeAvgComments: yt.avgVideoComments ?? prevIg.youtubeAvgComments,
                        youtubeEngagementRatePct: yt.engagementRatePct ?? prevIg.youtubeEngagementRatePct,
                        youtubeCountry: yt.country || prevIg.youtubeCountry,
                        youtubeDescription: yt.description || prevIg.youtubeDescription,
                        youtubeRecentVideos: yt.recentVideoTitles?.length ? yt.recentVideoTitles : prevIg.youtubeRecentVideos,
                        youtubeRecentVideoItems: yt.recentVideos?.length ? yt.recentVideos : prevIg.youtubeRecentVideoItems,
                        youtubeSource: "youtube_api_v3",
                        youtubeSyncedAt: yt.syncedAt || new Date().toISOString(),
                    };

                    const discoveredEmail = !row.primaryEmail && yt.discoveredEmails?.[0] ? yt.discoveredEmails[0] : null;
                    if (discoveredEmail) emailsRecovered++;

                    await db.query(
                        `UPDATE "Creator"
                         SET "instagramInsights" = $1::jsonb,
                             "primaryEmail" = COALESCE("primaryEmail", $2),
                             "updatedAt" = NOW()
                         WHERE "id" = $3`,
                        [JSON.stringify(merged), discoveredEmail, row.id]
                    );
                    upgraded++;
                } else {
                    skipped++;
                }
            } catch (err: any) {
                errors++;
                if (String(err?.message || "").includes("quota")) {
                    quotaHit = true;
                }
            }

            if (processed % 100 === 0 || processed === rows.length) {
                const sec = ((Date.now() - startMs) / 1000).toFixed(1);
                console.log(
                    `[${processed}/${rows.length}] upgraded=${upgraded} | emailsRecovered=${emailsRecovered} | skipped=${skipped} | errors=${errors} | ${sec}s`
                );
            }
        }
    }

    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

    const totalSec = ((Date.now() - startMs) / 1000).toFixed(1);
    console.log(
        `DONE in ${totalSec}s -> processed=${processed}, upgraded_v3=${upgraded}, new_emails_from_yt=${emailsRecovered}, skipped=${skipped}, errors=${errors}`
    );
    process.exit(0);
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
