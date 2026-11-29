import { NextRequest, NextResponse } from "next/server";
import { GoogleGenAI } from "@google/genai";
import { createClient } from "@/lib/supabase/server";

export const maxDuration = 60; // Allow sufficient time for multimodal AI staging
const MAX_DESIGNS_PER_ACCOUNT = 5;

export async function POST(req: NextRequest) {
  let creditReserved = false;
  let refundSupabase: Awaited<ReturnType<typeof createClient>> | null = null;
  let refundUserId: string | null = null;

  const refundReservedCredit = async () => {
    if (!creditReserved || !refundSupabase || !refundUserId) return;
    creditReserved = false;
    try {
      const { data: latestRow } = await refundSupabase
        .from("profiles")
        .select("credits_remaining")
        .eq("id", refundUserId)
        .maybeSingle();

      if (latestRow && typeof latestRow.credits_remaining === "number") {
        await refundSupabase
          .from("profiles")
          .update({
            credits_remaining: Math.min(
              MAX_DESIGNS_PER_ACCOUNT,
              latestRow.credits_remaining + 1
            ),
            updated_at: new Date().toISOString(),
          })
          .eq("id", refundUserId);
      }
    } catch (refundErr) {
      console.warn("Failed to refund reserved credit:", refundErr);
    }
  };

  try {
    const supabase = await createClient();
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json(
        { error: "Please sign in to stage your room.", requiresAuth: true },
        { status: 401 }
      );
    }

    const body = await req.json();
    const {
      imageBase64,
      style,
      roomType,
      refinementNotes,
      promptModifiers,
      elementsToRetain,
    } = body;

    if (!imageBase64) {
      return NextResponse.json(
        { error: "Image data is required. Please upload an image of your room." },
        { status: 400 }
      );
    }

    const apiKey =
      process.env.GEMINI_API_KEY ||
      body.apiKey ||
      req.headers.get("x-gemini-api-key");

    if (!apiKey) {
      return NextResponse.json(
        {
          error:
            "AI Studio API key is not configured on the server. Please add GEMINI_API_KEY in your Vercel Project Settings > Environment Variables, or enter your API key in the Staging Studio settings.",
          isApiKeyMissing: true,
        },
        { status: 401 }
      );
    }

    // Verify account slide/design limit and atomically reserve 1 credit
    const { data: initialProfile, error: profileError } = await supabase
      .from("profiles")
      .select("id, credits_remaining")
      .eq("id", user.id)
      .maybeSingle();

    if (profileError) {
      return NextResponse.json(
        { error: "Unable to verify your account limit. Please try again." },
        { status: 500 }
      );
    }

    let profile = initialProfile;
    if (!profile) {
      const { error: upsertError } = await supabase.from("profiles").upsert(
        {
          id: user.id,
          email: user.email || null,
          full_name:
            user.user_metadata?.full_name || user.user_metadata?.name || null,
          avatar_url: user.user_metadata?.avatar_url || null,
          credits_remaining: MAX_DESIGNS_PER_ACCOUNT,
        },
        { onConflict: "id", ignoreDuplicates: true }
      );

      if (upsertError) {
        return NextResponse.json(
          { error: "Unable to verify your account limit. Please try again." },
          { status: 500 }
        );
      }

      const { data: createdProfile, error: refetchError } = await supabase
        .from("profiles")
        .select("id, credits_remaining")
        .eq("id", user.id)
        .maybeSingle();

      if (refetchError || !createdProfile) {
        return NextResponse.json(
          { error: "Unable to verify your account limit. Please try again." },
          { status: 500 }
        );
      }
      profile = createdProfile;
    }

    const currentCredits =
      typeof profile.credits_remaining === "number"
        ? profile.credits_remaining
        : 0;

    if (currentCredits <= 0) {
      return NextResponse.json(
        {
          error: "You have reached the maximum limit of 5 slides per account.",
          isLimitReached: true,
          creditsRemaining: 0,
        },
        { status: 403 }
      );
    }

    const { data: reservedRow, error: reserveError } = await supabase
      .from("profiles")
      .update({
        credits_remaining: currentCredits - 1,
        updated_at: new Date().toISOString(),
      })
      .eq("id", user.id)
      .eq("credits_remaining", currentCredits)
      .gt("credits_remaining", 0)
      .select("credits_remaining")
      .maybeSingle();

    if (reserveError || !reservedRow) {
      const { data: latestProfile } = await supabase
        .from("profiles")
        .select("credits_remaining")
        .eq("id", user.id)
        .maybeSingle();

      const latestCredits =
        typeof latestProfile?.credits_remaining === "number"
          ? latestProfile.credits_remaining
          : 0;

      if (latestCredits <= 0) {
        return NextResponse.json(
          {
            error: "You have reached the maximum limit of 5 slides per account.",
            isLimitReached: true,
            creditsRemaining: 0,
          },
          { status: 403 }
        );
      }

      return NextResponse.json(
        {
          error:
            "Another generation is already in progress. Please wait a moment and try again.",
          creditsRemaining: latestCredits,
        },
        { status: 409 }
      );
    }

    creditReserved = true;
    refundSupabase = supabase;
    refundUserId = user.id;

    // Extract raw base64 and mime type from data URI
    let cleanBase64 = imageBase64;
    let mimeType = "image/jpeg";
    const dataUrlMatch = imageBase64.match(/^data:([^;]+);base64,(.+)$/);
    if (dataUrlMatch) {
      mimeType = dataUrlMatch[1];
      cleanBase64 = dataUrlMatch[2];
    }

    // Initialize Google GenAI client
    const ai = new GoogleGenAI({ apiKey });

    const selectedStyle = style || "Modern Minimalist";
    const selectedRoom = roomType || "Living Room";

    // Step 1: True Spatial & Geometric Analysis of the User's Actual Uploaded Photo
    const analysisPrompt = `You are an expert interior architect and virtual staging specialist.
Analyze this exact uploaded photo of an empty room.
Identify and describe:
1. The exact camera perspective, horizon line, and field of view.
2. The floor plane boundaries, wall positions, ceiling lines, and window/door openings.
3. The natural lighting direction and ambient shadows.
4. The exact placement coordinates where furniture should be added to stage this space as a ${selectedStyle} ${selectedRoom} without altering or warping any walls, floors, or windows.
Respond in 2-3 concise architectural sentences.`;

    let roomAnalysis = "Perspective and floor geometry detected from uploaded room photo.";

    try {
      const analysisResponse = await ai.models.generateContent({
        model: "gemini-3.8-flash",
        contents: [
          {
            inlineData: {
              data: cleanBase64,
              mimeType: mimeType,
            },
          },
          analysisPrompt,
        ],
      });

      if (analysisResponse.text) {
        roomAnalysis = analysisResponse.text.trim();
      }
    } catch (analysisErr: any) {
      console.warn("Gemini spatial analysis error:", analysisErr.message || analysisErr);
    }

    // Step 2: Direct Image-to-Image Staging with Google GenAI
    // We pass the user's actual image inlineData directly to Google's image model
    let stagingPrompt = `You are a professional architectural virtual staging engine.
Take this EXACT input photo of an empty room and stage it with ${selectedStyle} interior decor for a ${selectedRoom}.

STRICT ARCHITECTURAL CONSTRAINTS:
- Use this uploaded room image as the exact foundation.
- Keep the exact walls, flooring material and perspective, window frames, door locations, and ceiling height from this input image completely unchanged.
- Seamlessly place authentic ${selectedStyle} furniture into the empty floor space: sofa/seating, coffee table, area rug, lighting, indoor plants, and wall decor that match the perspective and natural light of the uploaded room.
- Photorealistic 8K, architectural digest standard, perfect perspective alignment.`;

    if (elementsToRetain) {
      stagingPrompt += `\n- PRESERVED ELEMENTS (DO NOT ALTER): ${elementsToRetain}`;
    }
    if (refinementNotes) {
      stagingPrompt += `\n- TARGETED USER REFINEMENTS: ${refinementNotes}`;
    }
    if (promptModifiers) {
      stagingPrompt += `\n- TARGET AESTHETIC MODIFIERS: ${promptModifiers}`;
    }

    let stagedImageBase64: string | null = null;
    let googleErrorMessage: string | null = null;

    // Supported Google image-to-image models in order of fidelity
    const imageModels = [
      "gemini-3.1-flash-image",
      "gemini-2.5-flash-image",
      "gemini-3-pro-image",
      "gemini-3.1-flash-lite-image"
    ];

    for (const modelName of imageModels) {
      try {
        const response = await ai.models.generateContent({
          model: modelName,
          contents: [
            {
              inlineData: {
                data: cleanBase64,
                mimeType: mimeType,
              },
            },
            stagingPrompt,
          ],
        });

        const parts = response.candidates?.[0]?.content?.parts || [];
        for (const p of parts) {
          if (p.inlineData?.data) {
            const outType = p.inlineData.mimeType || "image/jpeg";
            stagedImageBase64 = `data:${outType};base64,${p.inlineData.data}`;
            break;
          }
        }

        if (stagedImageBase64) {
          break; // Successfully generated with Google API!
        }
      } catch (err: any) {
        const msg = err?.message || String(err);
        console.warn(`Google image staging with ${modelName} failed:`, msg);
        if (msg.includes("limit: 0") || msg.includes("Quota exceeded") || msg.includes("RESOURCE_EXHAUSTED")) {
          googleErrorMessage = "Google Free Tier Quota Limit: Google AI Studio restricts image generation models to 0 requests on free-tier projects without linked billing.";
        } else {
          googleErrorMessage = msg;
        }
      }
    }

    // If Google API successfully returned the staged image, commit credit and return it
    if (stagedImageBase64) {
      creditReserved = false;
      return NextResponse.json({
        success: true,
        imageUrl: stagedImageBase64,
        analysis: roomAnalysis,
        engine: "Google GenAI Direct Image-to-Image",
        creditsRemaining: reservedRow.credits_remaining,
      });
    }

    // Refund credit when generation fails due to Google API quota/unavailability
    await refundReservedCredit();

    // If Google API was blocked by quota (limit: 0 on free tier)
    // We provide full transparent explanation so the user knows exactly what Google API requires
    return NextResponse.json(
      {
        error: googleErrorMessage || "Google GenAI image staging models are currently unavailable.",
        isQuotaError: true,
        analysis: roomAnalysis,
        helpMessage:
          "Google AI Studio allows spatial vision analysis, but assigns a 0-quota limit (limit: 0) to image-generation models unless Pay-As-You-Go billing is enabled on your project.",
        billingUrl: "https://ai.google.dev/gemini-api/docs/rate-limits",
      },
      { status: 429 }
    );
  } catch (error: any) {
    await refundReservedCredit();
    console.error("Interior decor generation error:", error);
    return NextResponse.json(
      {
        error:
          error?.message ||
          "An unexpected error occurred while processing your room photo.",
      },
      { status: 500 }
    );
  }
}

export async function GET() {
  const hasServerKey = Boolean(
    process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0
  );
  const keyPrefix = hasServerKey
    ? `${process.env.GEMINI_API_KEY!.slice(0, 5)}...${process.env.GEMINI_API_KEY!.slice(-4)}`
    : null;

  return NextResponse.json({
    status: "ok",
    hasServerKey,
    keyPrefix,
    environment: process.env.VERCEL_ENV || process.env.NODE_ENV || "development",
  });
}
