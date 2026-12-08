/**
 * NODD MEN Gemini Multimodal Decision Maker (server/nodd_gemini_decision_maker.ts)
 * --------------------------------------------------------------------------------
 * Acts as a strict Creative Director for NODD MEN (modern urban Indian men's
 * grooming, skincare, menswear & self-care D2C brand).
 *
 * Inspects BOTH visuals (profile picture + up to 3 latest Reel cover thumbnails)
 * AND text (bio, captions, follower count, source brand) using Gemini 3 Flash
 * (`gemini-3-flash-preview` with automatic fallback) and returns a strict
 * structured ADMIT / REJECT decision.
 */

export interface GeminiDecisionInput {
    handle: string;
    fullName: string;
    biography: string;
    followersCount: number;
    businessCategoryName?: string;
    sourceBrand?: string;
    recentCaptions: string[];
    profilePictureUrl?: string;
    latestThumbnails?: string[];
}

export interface GeminiDecisionResult {
    decision: "ADMIT" | "REJECT";
    fitScore: number;
    aestheticGrade: "EDITORIAL_PREMIUM" | "CLEAN_URBAN" | "MASS_GENERIC" | "LOW_EFFORT";
    personaMatch: boolean;
    category: string;
    reasoning: string;
    visualsAnalyzed: number;
    modelUsed: string;
}

const GEMINI_MODELS = [
    "gemini-3-flash-preview",
    "gemini-3.1-flash-lite",
    "gemini-flash-latest",
];

async function fetchImageAsInlinePart(url: string): Promise<{ inlineData: { mimeType: string; data: string } } | null> {
    if (!url || !/^https?:\/\//i.test(url)) return null;
    try {
        const res = await fetch(url, {
            headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36" },
            signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) return null;
        const ct = (res.headers.get("content-type") || "image/jpeg").split(";")[0].trim();
        if (!ct.startsWith("image/")) return null;
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length < 1500 || buf.length > 3_000_000) return null;
        return {
            inlineData: {
                mimeType: ct,
                data: buf.toString("base64"),
            },
        };
    } catch {
        return null;
    }
}

export async function evaluateCreatorWithGemini(input: GeminiDecisionInput): Promise<GeminiDecisionResult> {
    const apiKey = String(process.env.GEMINI_API_KEY || "").trim();
    if (!apiKey) {
        throw new Error("GEMINI_API_KEY is not configured in .env");
    }

    // Download profile pic + up to 3 latest Reel cover thumbnails in parallel
    const imageUrls = [
        input.profilePictureUrl,
        ...(input.latestThumbnails || []).slice(0, 3),
    ].filter((u): u is string => Boolean(u));

    const imageParts = (await Promise.all(imageUrls.map(fetchImageAsInlinePart))).filter(
        (p): p is { inlineData: { mimeType: string; data: string } } => p !== null
    );

    const promptText = `You are the Creative Director & Creator Casting Lead for **NODD MEN** — a modern, sharp, urban Indian men's grooming, skincare, and lifestyle D2C brand (peer brands: Minimalist, Snitch, Rare Rabbit, DaMENSCH, Comet, Mokobara, The Man Company, Arata).

Your job is to be RUTHLESSLY SELECTIVE and reject generic, low-effort, or off-brand creators.

Evaluate this Instagram creator using BOTH the attached images (profile photo + latest Reel thumbnails) AND the profile metadata below:

HANDLE: @${input.handle}
FULL NAME: ${input.fullName}
FOLLOWERS: ${input.followersCount.toLocaleString()}
CATEGORY TAG: ${input.businessCategoryName || "Unknown"}
DISCOVERED VIA BRAND/AD: ${input.sourceBrand || "Direct"}
BIO:
${input.biography || "(empty)"}

RECENT REEL CAPTIONS:
${(input.recentCaptions || []).slice(0, 5).map((c, i) => `${i + 1}. ${c.slice(0, 220)}`).join("\n") || "(none)"}

STRICT CASTING RUBRIC:
1. MUST be a real **India-based** creator (reject foreign creators immediately).
2. MUST be a **modern Indian male creator** (or explicitly men's grooming/skincare/menswear/style/self-care/aesthetic fitness/fragrance/UGC creator) whose visual aesthetic fits a premium urban men's D2C brand.
3. REJECT IMMEDIATELY ("decision": "REJECT", fitScore < 65) if ANY of these apply:
   - Generic mass-market vlogger, prank/comedy/skit creator, meme page, fanpage, quotes page, news portal
   - Pure female beauty/bridal/saree/makeup/women's fashion creator (unless explicitly men's grooming/skincare educator/dermatologist)
   - Tech/gadget-only, gaming-only, food-only, finance/crypto/astrology, or real-estate account
   - Brand store, salon, clinic, pharmacy, or agency page (not an individual creator)
   - Low-effort blurry visuals, cluttered spammy grid, or zero aesthetic polish
4. ADMIT ("decision": "ADMIT") ONLY if fitScore >= 78 AND aestheticGrade is "EDITORIAL_PREMIUM" or "CLEAN_URBAN".

Return ONLY valid JSON matching this exact schema:
{
  "decision": "ADMIT" | "REJECT",
  "fitScore": <integer 0-100>,
  "aestheticGrade": "EDITORIAL_PREMIUM" | "CLEAN_URBAN" | "MASS_GENERIC" | "LOW_EFFORT",
  "personaMatch": <boolean>,
  "category": "Men's Grooming" | "Skincare" | "Menswear" | "GRWM" | "Fitness" | "Fragrance" | "UGC" | "Lifestyle" | "Off-Brand",
  "reasoning": "<1 crisp sentence explaining why they fit or fail NODD MEN's aesthetic and audience>"
}`;

    const parts: any[] = [{ text: promptText }, ...imageParts];
    const body = JSON.stringify({
        contents: [{ role: "user", parts }],
        generationConfig: {
            temperature: 0.15,
            responseMimeType: "application/json",
        },
    });

    let lastErr = "";
    let hitRateLimit = false;
    for (const model of GEMINI_MODELS) {
        if (hitRateLimit) break;
        try {
            const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
            const res = await fetch(url, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body,
                signal: AbortSignal.timeout(15000),
            });
            if (res.status === 429) {
                lastErr = `${model} HTTP 429`;
                hitRateLimit = true;
                break;
            }
            if (res.status === 503) {
                lastErr = `${model} HTTP 503`;
                continue;
            }
            if (!res.ok) {
                lastErr = `${model} HTTP ${res.status}: ${(await res.text()).slice(0, 140)}`;
                break;
            }
            const data: any = await res.json();
            const rawText = String(data?.candidates?.[0]?.content?.parts?.[0]?.text || "").trim();
            const cleaned = rawText.replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
            const parsed = JSON.parse(cleaned);
            const fitScore = Math.max(0, Math.min(100, Number(parsed.fitScore || 0)));
            const grade = (["EDITORIAL_PREMIUM", "CLEAN_URBAN", "MASS_GENERIC", "LOW_EFFORT"].includes(parsed.aestheticGrade)
                ? parsed.aestheticGrade
                : "MASS_GENERIC") as GeminiDecisionResult["aestheticGrade"];
            const admit =
                parsed.decision === "ADMIT" &&
                fitScore >= 78 &&
                (grade === "EDITORIAL_PREMIUM" || grade === "CLEAN_URBAN");

            return {
                decision: admit ? "ADMIT" : "REJECT",
                fitScore,
                aestheticGrade: grade,
                personaMatch: Boolean(parsed.personaMatch),
                category: String(parsed.category || "Men's Grooming"),
                reasoning: String(parsed.reasoning || "").slice(0, 260),
                visualsAnalyzed: imageParts.length,
                modelUsed: model,
            };
        } catch (e: any) {
            lastErr = `${model} ${e?.message || "error"}`;
        }
    }

    // Automatic fallback to OpenAI gpt-4o-mini Vision if Gemini free tier hits 429/503 RPM spikes
    const openaiKey = String(process.env.OPENAI_API_KEY || "").trim();
    if (openaiKey) {
        try {
            const oaiContent: any[] = [{ type: "text", text: promptText }];
            for (const p of imageParts.slice(0, 3)) {
                oaiContent.push({
                    type: "image_url",
                    image_url: { url: `data:${p.inlineData.mimeType};base64,${p.inlineData.data}`, detail: "low" },
                });
            }
            const res = await fetch("https://api.openai.com/v1/chat/completions", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${openaiKey}`,
                },
                body: JSON.stringify({
                    model: "gpt-4o-mini",
                    temperature: 0.15,
                    response_format: { type: "json_object" },
                    messages: [{ role: "user", content: oaiContent }],
                }),
                signal: AbortSignal.timeout(25000),
            });
            if (res.ok) {
                const data: any = await res.json();
                const rawText = String(data?.choices?.[0]?.message?.content || "").trim();
                const parsed = JSON.parse(rawText);
                const fitScore = Math.max(0, Math.min(100, Number(parsed.fitScore || 0)));
                const grade = (["EDITORIAL_PREMIUM", "CLEAN_URBAN", "MASS_GENERIC", "LOW_EFFORT"].includes(parsed.aestheticGrade)
                    ? parsed.aestheticGrade
                    : "MASS_GENERIC") as GeminiDecisionResult["aestheticGrade"];
                const admit =
                    parsed.decision === "ADMIT" &&
                    fitScore >= 78 &&
                    (grade === "EDITORIAL_PREMIUM" || grade === "CLEAN_URBAN");
                return {
                    decision: admit ? "ADMIT" : "REJECT",
                    fitScore,
                    aestheticGrade: grade,
                    personaMatch: Boolean(parsed.personaMatch),
                    category: String(parsed.category || "Men's Grooming"),
                    reasoning: String(parsed.reasoning || "").slice(0, 260),
                    visualsAnalyzed: imageParts.length,
                    modelUsed: "gpt-4o-mini-vision-fallback",
                };
            }
        } catch (e: any) {
            lastErr += ` | gpt-4o-mini ${e?.message}`;
        }
    }

    throw new Error(`Gemini Decision Maker failed across all models: ${lastErr}`);
}
