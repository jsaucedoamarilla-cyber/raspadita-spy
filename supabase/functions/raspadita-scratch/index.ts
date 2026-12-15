import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json; charset=utf-8",
};
const reply = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: cors });

type TicketRow = {
  id: number; codigo?: string; tipo_premio: string | null; premio: number | null;
  jugada: boolean; disponible: boolean; resultado: Record<string, any> | null;
  pagado?: boolean; pagado_en?: string | null; jugada_en?: string | null;
};

const prizeIdFor = (b: TicketRow): number => {
  const saved = Number(b.resultado?.prize_id || 0);
  if (saved >= 1 && saved <= 12) return saved;
  const kind = String(b.tipo_premio || "").toUpperCase();
  if (kind.includes("RULETA")) return 12;
  if (kind.includes("GRATIS")) return 1;
  if (kind.includes("SIN_PREMIO") || kind.includes("SIN PREMIO")) return 11;
  const amount = Number(b.premio || b.resultado?.prize_amount || 0);
  const ids: Record<number, number> = {
    10000: 2, 20000: 3, 50000: 4, 100000: 5, 200000: 6,
    300000: 7, 500000: 8, 1000000: 9, 2000000: 10,
  };
  return ids[amount] || 11;
};

const normalizeWheel = (w: any) => {
  if (!w) return null;
  const amount = Number(w.amount ?? w.value ?? w.premio ?? 0);
  const result = String(w.resultado || w.result || w.label || (amount > 0 ? "" : "NADA")).trim().toUpperCase();
  const label = amount > 0 ? "Gs. " + amount.toLocaleString("es-PY") : result;
  return {
    id: Number(w.id || 0) || null,
    resultado: result,
    amount,
    label,
    type: result.includes("OTRA") || String(w.type || "").toLowerCase() === "again"
      ? "again" : amount > 0 ? "prize" : "none",
  };
};

const ticketPayload = (b: TicketRow, wheel: any = null) => {
  const amount = Number(b.premio || b.resultado?.prize_amount || 0);
  const savedWheel = b.resultado?.wheel_result ||
    (Array.isArray(b.resultado?.wheel_results) ? b.resultado.wheel_results.at(-1) : null);
  return {
    ok: true,
    scratched: b.jugada === true,
    ticket_number: Number(b.id),
    prize_id: prizeIdFor(b),
    prize_label: String(b.resultado?.prize_label || b.tipo_premio || ""),
    prize_kind: String(b.resultado?.prize_kind || b.tipo_premio || ""),
    prize_amount: amount,
    prize_claim_code: String(b.resultado?.prize_claim_code || ""),
    wheel_result: normalizeWheel(savedWheel || wheel),
  };
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ ok: false, error: "method_not_allowed" }, 405);

  let payload: { action?: string; token?: string };
  try { payload = await req.json(); } catch { return reply({ ok: false, error: "invalid_json" }, 400); }

  const token = typeof payload.token === "string" ? payload.token.trim().toUpperCase() : "";
  if (!["scratch", "status", "spin"].includes(payload.action || "") ||
      token.length < 12 || token.length > 160 || !/^[A-F0-9]+$/.test(token)) {
    return reply({ ok: false, error: "invalid_request" }, 400);
  }

  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) return reply({ ok: false, error: "server_not_configured" }, 503);
  const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });

  async function findTicket(): Promise<TicketRow | null> {
    const { data: link, error: linkError } = await db.from("raspadita_ticket_links")
      .select("ticket_number").eq("token", token).maybeSingle();
    if (linkError) throw linkError;
    let ticketNumber = link?.ticket_number;
    if (!ticketNumber) {
      const { data: legacy, error: legacyError } = await db.from("boletas")
        .select("id").eq("codigo", token).maybeSingle();
      if (legacyError) throw legacyError;
      ticketNumber = legacy?.id;
    }
    if (!ticketNumber) return null;
    const { data: ticket, error } = await db.from("boletas")
      .select("id,codigo,tipo_premio,premio,jugada,disponible,resultado,pagado,pagado_en,jugada_en")
      .eq("id", ticketNumber).maybeSingle();
    if (error) throw error;
    return ticket as TicketRow | null;
  }

  async function latestWheel(ticketNumber: number) {
    const { data, error } = await db.from("ruleta_resultados")
      .select("id,resultado,premio")
      .eq("boleta_id", ticketNumber).eq("estado", "JUGADO")
      .order("jugado_en", { ascending: false }).order("id", { ascending: false }).limit(1).maybeSingle();
    if (error) throw error;
    return data ? normalizeWheel(data) : null;
  }

  try {
    if (payload.action === "status") {
      const ticket = await findTicket();
      if (!ticket) return reply({ ok: false, error: "ticket_not_found" }, 404);
      const wheel = prizeIdFor(ticket) === 12 ? await latestWheel(ticket.id) : null;
      return reply(ticketPayload(ticket, wheel));
    }

    if (payload.action === "scratch") {
      let ticket = await findTicket();
      if (!ticket) return reply({ ok: false, error: "ticket_not_found" }, 404);
      if (!ticket.jugada) {
        const { data: updated, error } = await db.from("boletas")
          .update({ jugada: true, disponible: false, jugada_en: new Date().toISOString() })
          .eq("id", ticket.id).eq("jugada", false)
          .select("id,codigo,tipo_premio,premio,jugada,disponible,resultado,pagado,pagado_en,jugada_en")
          .maybeSingle();
        if (error) throw error;
        if (updated) ticket = updated as TicketRow;
        else {
          ticket = await findTicket();
          if (!ticket || !ticket.jugada) return reply({ ok: false, error: "temporarily_unavailable" }, 409);
        }
      }
      const wheel = prizeIdFor(ticket) === 12 ? await latestWheel(ticket.id) : null;
      return reply(ticketPayload(ticket, wheel));
    }

    const ticket = await findTicket();
    if (!ticket) return reply({ ok: false, error: "ticket_not_found" }, 404);
    if (!ticket.jugada) return reply({ ok: false, error: "Primero tenés que raspar la boleta." }, 409);
    if (prizeIdFor(ticket) !== 12) return reply({ ok: false, error: "Esta boleta no tiene una jugada de ruleta." }, 403);

    const stored = ticket.resultado?.wheel_result ||
      (Array.isArray(ticket.resultado?.wheel_results) ? ticket.resultado.wheel_results.at(-1) : null);
    const storedWheel = normalizeWheel(stored);
    if (storedWheel && storedWheel.type !== "again") {
      return reply({ ok: true, wheel_result: storedWheel, already_played: true });
    }

    const previous = await latestWheel(ticket.id);
    if (storedWheel && storedWheel.type !== "again") {
      return reply({ ok: true, wheel_result: storedWheel, already_played: true });
    }
    if (previous && previous.type !== "again") {
      return reply({ ok: true, wheel_result: previous, already_played: true });
    }

    // La primera jugada usa exclusivamente el resultado reservado para esta boleta.
    // Solo una "OTRA JUGADA" habilita consumir un resultado extra del pozo general.
    let chosen: any = null;
    let reserved = false;
    if (!previous) {
      let assignedQuery = db.from("ruleta_resultados")
        .select("id,resultado,premio")
        .eq("boleta_id", ticket.id)
        .eq("estado", "DISPONIBLE");
      const assignedId = Number(ticket.resultado?.wheel_assigned_result_id || 0);
      if (assignedId > 0) assignedQuery = assignedQuery.eq("id", assignedId);
      const { data: assigned, error: assignedError } = await assignedQuery
        .order("id", { ascending: true }).limit(1).maybeSingle();
      if (assignedError) throw assignedError;
      if (!assigned) {
        return reply({ ok: false, error: "Esta boleta no tiene un premio de ruleta reservado. Contactá al administrador." }, 409);
      }
      chosen = assigned;
      reserved = true;
    } else {
      const { data: available, error: inventoryError } = await db.from("ruleta_resultados")
        .select("id,resultado,premio")
        .eq("estado", "DISPONIBLE").is("boleta_id", null);
      if (inventoryError) throw inventoryError;
      if (!available?.length) return reply({ ok: false, error: "No quedan resultados extra disponibles en la ruleta." }, 409);
      const random = new Uint32Array(1);
      crypto.getRandomValues(random);
      chosen = available[random[0] % available.length];
    }

    const playedAt = new Date().toISOString();
    let claimQuery = db.from("ruleta_resultados")
      .update({ estado: "JUGADO", jugado_en: playedAt })
      .eq("id", chosen.id).eq("estado", "DISPONIBLE");
    claimQuery = reserved ? claimQuery.eq("boleta_id", ticket.id) : claimQuery.is("boleta_id", null);
    const { data: used, error: updateError } = await claimQuery
      .select("id,resultado,premio").maybeSingle();
    if (updateError) throw updateError;
    if (!used) return reply({ ok: false, error: "No se pudo reservar el resultado. Volvé a intentar." }, 409);

    const wheelResult = normalizeWheel(used);
    const oldResult = ticket.resultado && typeof ticket.resultado === "object" ? ticket.resultado : {};
    const wheelResults = Array.isArray(oldResult.wheel_results) ? oldResult.wheel_results : [];
    const { error: saveError } = await db.from("boletas").update({
      resultado: { ...oldResult, prize_id: 12, prize_amount: 0, wheel_result: wheelResult, wheel_results: [...wheelResults, wheelResult] }
    }).eq("id", ticket.id).eq("jugada", true);
    if (saveError) throw saveError;
    return reply({ ok: true, wheel_result: wheelResult, already_played: false });
  } catch (error) {
    console.error("raspadita-scratch error", error);
    return reply({ ok: false, error: "temporarily_unavailable" }, 503);
  }
});