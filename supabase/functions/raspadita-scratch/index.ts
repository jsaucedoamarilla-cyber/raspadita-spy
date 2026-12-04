import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json; charset=utf-8",
};

const reply = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: cors });

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value.toUpperCase()));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ error: "method_not_allowed" }, 405);

  let payload: { action?: string; token?: string };
  try { payload = await req.json(); } catch { return reply({ error: "invalid_json" }, 400); }

  const token = typeof payload.token === "string" ? payload.token.trim().toUpperCase() : "";
  if (!["scratch", "status", "spin"].includes(payload.action || "") ||
      token.length < 24 || token.length > 160 || !/^[A-F0-9]+$/.test(token)) {
    return reply({ error: "invalid_request" }, 400);
  }

  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) return reply({ error: "server_not_configured" }, 503);

  const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const tokenHash = await sha256(token);

  const makeWheelResult = (row: {id:number;resultado:string|null;premio:number|null}) => {
    const amount = Number(row.premio || 0);
    const result = String(row.resultado || (amount > 0 ? "" : "NADA")).trim().toUpperCase();
    return {
      id: row.id,
      resultado: result,
      amount,
      label: amount > 0 ? "Gs. " + amount.toLocaleString("es-PY") : result,
      type: amount > 0 ? "prize" : result.includes("OTRA") ? "again" : "none"
    };
  };

  if (payload.action === "spin") {
    const { data: ticket, error: ticketError } = await db.from("raspadita_tickets")
      .select("ticket_number, scratched, prize_id")
      .eq("token_hash", tokenHash).maybeSingle();
    if (ticketError) {
      console.error("wheel ticket lookup failed", ticketError.message);
      return reply({ error: "temporarily_unavailable" }, 503);
    }
    if (!ticket) return reply({ error: "ticket_not_found" }, 404);
    if (!ticket.scratched) return reply({ error: "Primero tenés que raspar la boleta." }, 409);
    if (Number(ticket.prize_id) !== 12) return reply({ error: "Esta boleta no tiene una jugada de ruleta." }, 403);

    const { data: previous, error: previousError } = await db.from("ruleta_resultados")
      .select("id, resultado, premio")
      .eq("boleta_id", ticket.ticket_number)
      .order("id", { ascending: false }).limit(1).maybeSingle();
    if (previousError) {
      console.error("wheel previous result lookup failed", previousError.message);
      return reply({ error: "temporarily_unavailable" }, 503);
    }
    if (previous) {
      const saved = makeWheelResult(previous);
      if (saved.type !== "again") return reply({ ok: true, wheel_result: saved, already_played: true });
    }

    // Cada fila disponible representa una posibilidad real. Así se respeta exactamente
    // la distribución cargada por el administrador y no se inventan premios.
    for (let attempt = 0; attempt < 8; attempt++) {
      const { data: available, error: inventoryError } = await db.from("ruleta_resultados")
        .select("id, resultado, premio")
        .eq("estado", "DISPONIBLE").is("boleta_id", null);
      if (inventoryError) {
        console.error("wheel inventory lookup failed", inventoryError.message);
        return reply({ error: "temporarily_unavailable" }, 503);
      }
      if (!available || available.length === 0) return reply({ error: "No quedan resultados disponibles en la ruleta." }, 409);
      const random = new Uint32Array(1);
      crypto.getRandomValues(random);
      const chosen = available[random[0] % available.length];
      const playedAt = new Date().toISOString();
      const { data: used, error: updateError } = await db.from("ruleta_resultados")
        .update({ estado: "JUGADO", boleta_id: ticket.ticket_number, jugado_en: playedAt })
        .eq("id", chosen.id).eq("estado", "DISPONIBLE").is("boleta_id", null)
        .select("id, resultado, premio").maybeSingle();
      if (updateError) {
        console.error("wheel inventory update failed", updateError.message);
        return reply({ error: "temporarily_unavailable" }, 503);
      }
      if (used) return reply({ ok: true, wheel_result: makeWheelResult(used), already_played: false });
    }
    return reply({ error: "No se pudo reservar un premio. Volvé a intentar." }, 409);
  }

  if (payload.action === "status") {
    const { data, error } = await db.from("raspadita_tickets")
      .select("ticket_number, scratched, prize_id, prize_label, prize_kind, prize_amount, prize_claim_code")
      .eq("token_hash", tokenHash).maybeSingle();
    if (error) {
      console.error("ticket status failed", error.message);
      return reply({ error: "temporarily_unavailable" }, 503);
    }
    if (!data) return reply({ error: "ticket_not_found" }, 404);
    if (!data.scratched) return reply({ ok: true, scratched: false, ticket_number: data.ticket_number });
    let wheel_result = null;
    if (Number(data.prize_id) === 12) {
      const { data: wheel, error: wheelError } = await db.from("ruleta_resultados")
        .select("id, resultado, premio")
        .eq("boleta_id", data.ticket_number)
        .order("id", { ascending: false }).limit(1).maybeSingle();
      if (wheelError) {
        console.error("wheel status lookup failed", wheelError.message);
        return reply({ error: "temporarily_unavailable" }, 503);
      }
      if (wheel) wheel_result = makeWheelResult(wheel);
    }
    return reply({
      ok: true, scratched: true, ticket_number: data.ticket_number,
      prize_id: data.prize_id, prize_label: data.prize_label, prize_kind: data.prize_kind,
      prize_amount: data.prize_amount, prize_claim_code: data.prize_claim_code, wheel_result
    });
  }

  // Atomic reveal: only the first request can scratch an unscratch ticket.
  const { data, error } = await db.from("raspadita_tickets")
    .update({ scratched: true, scratched_at: new Date().toISOString() })
    .eq("token_hash", tokenHash).eq("scratched", false)
    .select("ticket_number, prize_id, prize_label, prize_kind, prize_amount, prize_claim_code")
    .maybeSingle();

  if (error) {
    console.error("ticket scratch failed", error.message);
    return reply({ error: "temporarily_unavailable" }, 503);
  }
  if (!data) {
    const { data: existing, error: lookupError } = await db.from("raspadita_tickets")
      .select("ticket_number, scratched, prize_id, prize_label, prize_kind, prize_amount, prize_claim_code")
      .eq("token_hash", tokenHash).maybeSingle();
    if (lookupError) return reply({ error: "temporarily_unavailable" }, 503);
    if (!existing) return reply({ error: "ticket_not_found" }, 404);
    if (!existing.scratched) return reply({ error: "temporarily_unavailable" }, 503);
    return reply({
      ok: true, scratched: true, ticket_number: existing.ticket_number,
      prize_id: existing.prize_id, prize_label: existing.prize_label, prize_kind: existing.prize_kind,
      prize_amount: existing.prize_amount, prize_claim_code: existing.prize_claim_code
    });
  }

  return reply({
    ok: true, scratched: true, ticket_number: data.ticket_number,
    prize_id: data.prize_id, prize_label: data.prize_label, prize_kind: data.prize_kind,
    prize_amount: data.prize_amount, prize_claim_code: data.prize_claim_code
  });
});