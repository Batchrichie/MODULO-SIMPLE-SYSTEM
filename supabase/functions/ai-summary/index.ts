// supabase/functions/ai-summary/index.ts
//
// MODULO AI Accountant — Increment 1: secure AI narration endpoint.
//
// Contract (mirror of docs/AI_ACCOUNTANT_PLAN.md):
//   1. Verify the caller's Supabase JWT.
//   2. Re-check the caller's permission tokens via my_permissions() —
//      the exact same tokens the ai_* RPCs enforce.
//   3. Call the read-only ai_* RPCs with the CALLER's JWT so Postgres
//      enforces authorization again. The model never receives raw table
//      data — only the pre-aggregated engine JSON.
//   4. Ask the model to narrate the JSON under a strict "no arithmetic,
//      no invented figures" system prompt, and return { summary }.
//
// The function is OPTIONAL: without a deployed function or a configured
// provider key, the AI Insights panel still works — it always renders the
// engine figures directly from the RPCs.
//
// Deploy (after security review; NOT part of this PR's deployment):
//   supabase functions deploy ai-summary
//   supabase secrets set OPENAI_API_KEY=...   # required; AI_MODEL optional
//
// Request body:
//   { "kind": "financial" | "payroll" | "anomalies",
//     "p_start_date": "YYYY-MM-DD", "p_end_date": "YYYY-MM-DD",
//     "p_year": 2026 }
// Response:
//   { "summary": string }  |  { "error": string }

import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

interface RequestBody {
  kind?: string;
  p_start_date?: string;
  p_end_date?: string;
  p_year?: number;
}

const SYSTEM_PROMPT = [
  "You are MODULO's financial analyst writing for the business owner.",
  "You receive ONE jsonb object or array produced by MODULO's Postgres insight RPCs.",
  "Rules, in priority order:",
  "1. Use ONLY figures that appear in the JSON. Never compute, derive or estimate numbers yourself.",
  "2. If a figure is absent or null, say it is not available — do not fill gaps.",
  "3. Do not invent projects, accounts, employees, periods or totals.",
  "4. Write a concise management summary of at most 250 words.",
  "5. Flag the RPC's own anomaly counts as 'signals for review', never as conclusions.",
  "6. Plain language, no markdown tables.",
].join(" ");

function json(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

function userClient(req: Request): SupabaseClient | null {
  const auth = req.headers.get("Authorization") ?? "";
  const jwt = auth.replace(/^Bearer\s+/i, "");
  if (!jwt) return null;
  return createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_ANON_KEY") ?? "",
    { global: { headers: { Authorization: `Bearer ${jwt}` } } }
  );
}

function hasToken(perms: unknown, ...tokens: string[]): boolean {
  return Array.isArray(perms) && tokens.some((t) => (perms as string[]).includes(t));
}

async function callEngine(
  client: SupabaseClient,
  body: RequestBody
): Promise<Record<string, unknown>> {
  const kind = body.kind === "payroll" ? "payroll"
    : body.kind === "anomalies" ? "anomalies" : "financial";

  if (kind === "payroll") {
    const year = Number(body.p_year) || new Date().getFullYear();
    const { data, error } = await client.rpc("ai_payroll_summary", { p_year: year });
    if (error) throw new Error(error.message);
    return { kind, engine: data };
  }

  const start = body.p_start_date;
  const end = body.p_end_date;
  if (!start || !end) throw new Error("p_start_date and p_end_date are required.");
  const rpcName = kind === "anomalies" ? "ai_anomalies" : "ai_financial_summary";
  const { data, error } = await client.rpc(rpcName, {
    p_start_date: start,
    p_end_date: end,
  });
  if (error) throw new Error(error.message);
  return { kind, period: { start, end }, engine: data };
}

async function narrate(engineJson: string): Promise<string> {
  const apiKey = Deno.env.get("OPENAI_API_KEY");
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY is not configured for this project.");
  }
  const model = Deno.env.get("AI_MODEL") ?? "gpt-4o-mini";
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: engineJson },
      ],
    }),
  });
  if (!res.ok) {
    throw new Error(`AI provider error ${res.status}.`);
  }
  const payload = await res.json();
  const text = payload?.choices?.[0]?.message?.content;
  if (typeof text !== "string" || text.length === 0) {
    throw new Error("AI provider returned no content.");
  }
  return text;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only." }, 405);

  try {
    const client = userClient(req);
    if (!client) return json({ error: "Missing bearer token." }, 401);

    const { data: userData, error: userError } = await client.auth.getUser();
    if (userError || !userData?.user) {
      return json({ error: "Invalid or expired session." }, 401);
    }

    // Same token model as the RPCs themselves.
    const { data: perms, error: permError } = await client.rpc("my_permissions");
    if (permError) return json({ error: permError.message }, 500);
    const financialAccess = hasToken(perms, "all", "ceo:access");
    const payrollAccess = financialAccess || hasToken(perms, "ceo:payroll:write");

    const body = await req.json().catch(() => ({}) as RequestBody);
    if (body.kind === "payroll" && !payrollAccess) {
      return json({ error: "AI payroll summary requires the admin, CEO or payroll token." }, 403);
    }
    if (body.kind !== "payroll" && !financialAccess) {
      return json({ error: "AI insights are restricted to the accountant and CEO." }, 403);
    }

    const engine = await callEngine(client, body);
    let summary: string;
    try {
      summary = await narrate(JSON.stringify(engine));
    } catch (aiErr) {
      const message = aiErr instanceof Error ? aiErr.message : "AI narration failed.";
      const status = message.includes("OPENAI_API_KEY") ? 501 : 502;
      return json({ error: message, engine }, status);
    }
    return json({ summary, kind: engine.kind, engine });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unexpected error.";
    return json({ error: message }, 500);
  }
});
