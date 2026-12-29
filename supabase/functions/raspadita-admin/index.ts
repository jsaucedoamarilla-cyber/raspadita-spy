import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const URL = Deno.env.get("SUPABASE_URL")!;
const KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const PIN_HASH = "ebf6ad02be72aeea2dc4b9efc9f6e07a1e8aeefc5c1a4630c73ac1a33996eb27";
const headers = { apikey: KEY, Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" };
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info, x-admin-session", "Access-Control-Allow-Methods": "POST, OPTIONS", "Content-Type": "application/json" };
const json = (data: unknown, status=200) => new Response(JSON.stringify(data), {status, headers:cors});
async function hash(s:string) { const b=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(s)); return [...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,"0")).join(""); }
async function db(path:string, init:RequestInit={}) {
 const method=String(init.method||"GET").toUpperCase();
 const query=path.split("?")[1]||"";
 const hasLimit=/(^|&)limit=/.test(query);
 if(method==="GET"&&!hasLimit&&!(init.headers as Record<string,string>|undefined)?.Range) {
  const all:any[]=[]; const pageSize=1000;
  for(let offset=0;offset<10000;offset+=pageSize) {
   const pageHeaders={...headers,...(init.headers||{}),Range:offset+"-"+(offset+pageSize-1)};
   const r=await fetch(URL+"/rest/v1/"+path,{...init,headers:pageHeaders});
   const t=await r.text(); if(!r.ok) throw new Error("DB "+r.status+": "+t);
   const page=t?JSON.parse(t):[]; if(!Array.isArray(page)) return page;
   all.push(...page); if(page.length<pageSize) return all;
  }
  throw new Error("La consulta superó el máximo seguro de 10000 registros.");
 }
 const r=await fetch(URL+"/rest/v1/"+path,{...init,headers:{...headers,...(init.headers||{})}});
 const t=await r.text(); if(!r.ok) throw new Error("DB "+r.status+": "+t); return t?JSON.parse(t):null;
}
async function rows(path:string, init:RequestInit={}) { return await db(path,{...init,headers:{Prefer:"return=representation",...((init.headers||{}) as Record<string,string>)}}); }
Deno.serve(async req => {
 if(req.method==="OPTIONS") return new Response("ok",{headers:cors});
 if(req.method!=="POST") return json({ok:false,error:"Método no permitido"},405);
 try {
  const body=await req.json(); const action=String(body.action||"");
  const ip=req.headers.get("x-forwarded-for")?.split(",")[0]?.trim()||"unknown";
  const ipHash=await hash(ip);
  if(action==="login") {
   const attempts=await db(`raspadita_admin_login_attempts?ip_hash=eq.${ipHash}&attempted_at=gte.${encodeURIComponent(new Date(Date.now()-15*60*1000).toISOString())}&succeeded=eq.false&select=id`);
   if(attempts.length>=8) return json({ok:false,error:"Demasiados intentos. Esperá 15 minutos."},429);
   const good=await hash(String(body.pin||""))===PIN_HASH;
   await db("raspadita_admin_login_attempts",{method:"POST",headers:{Prefer:"return=minimal"},body:JSON.stringify({ip_hash:ipHash,succeeded:good})});
   if(!good) return json({ok:false,error:"PIN incorrecto"},401);
   const token=crypto.randomUUID()+crypto.randomUUID();
   await db("raspadita_admin_sessions",{method:"POST",headers:{Prefer:"return=minimal"},body:JSON.stringify({token_hash:await hash(token),expires_at:new Date(Date.now()+8*60*60*1000).toISOString(),role:"admin"})});
   return json({ok:true,token,expires_in:28800});
  }
  if(action==="seller_login") {
   const sid=Number(body.seller_id), pin=String(body.pin||""), cleanPin=pin.trim();
   if(!Number.isInteger(sid)||sid<1||cleanPin.length<4||cleanPin.length>12) return json({ok:false,error:"Ingresá el número de vendedora y un PIN de 4 a 12 caracteres, sin espacios al principio o al final."},400);
   const attempts=await db(`raspadita_admin_login_attempts?ip_hash=eq.${ipHash}&attempted_at=gte.${encodeURIComponent(new Date(Date.now()-15*60*1000).toISOString())}&succeeded=eq.false&select=id`);
   if(attempts.length>=8) return json({ok:false,error:"Demasiados intentos. Esperá 15 minutos."},429);
   const seller=await db(`raspadita_sellers?id=eq.${sid}&active=eq.true&select=id,name,pin_hash`);
   const good=!!seller.length&&!!seller[0].pin_hash&&(await hash(pin)===seller[0].pin_hash||await hash(cleanPin)===seller[0].pin_hash);
   await db("raspadita_admin_login_attempts",{method:"POST",headers:{Prefer:"return=minimal"},body:JSON.stringify({ip_hash:ipHash,succeeded:good})});
   if(!good) return json({ok:false,error:"Número de vendedora o PIN incorrecto, o cuenta inactiva."},401);
   const token=crypto.randomUUID()+crypto.randomUUID();
   await db("raspadita_admin_sessions",{method:"POST",headers:{Prefer:"return=minimal"},body:JSON.stringify({token_hash:await hash(token),expires_at:new Date(Date.now()+8*60*60*1000).toISOString(),role:"seller",seller_id:sid})});
   return json({ok:true,token,expires_in:28800,seller:{id:sid,name:seller[0].name}});
  }
  const token=String(req.headers.get("x-admin-session")||body.session||"");
  if(!token) return json({ok:false,error:"Sesión requerida"},401);
  const sessions=await db(`raspadita_admin_sessions?token_hash=eq.${await hash(token)}&expires_at=gt.${encodeURIComponent(new Date().toISOString())}&select=id,role,seller_id`);
  if(!sessions.length) return json({ok:false,error:"Sesión vencida. Ingresá de nuevo."},401);
  const session=sessions[0], role=session.role||"admin", sellerId=Number(session.seller_id||0);
  if(action==="logout") { await db(`raspadita_admin_sessions?token_hash=eq.${await hash(token)}`,{method:"DELETE"}); return json({ok:true}); }
  if(action==="seller_summary") {
   if(role!=="seller"||!sellerId) return json({ok:false,error:"Esta opción es solo para una sesión de vendedora."},403);
   const [seller,assignments,remittances,links,tickets,wheels]=await Promise.all([
    db(`raspadita_sellers?id=eq.${sellerId}&select=id,name,active,current_cycle`),
    db(`raspadita_seller_assignments?seller_id=eq.${sellerId}&select=ticket_number,status,assigned_at,sold_at,sold_amount,note,cycle_number&order=ticket_number.asc`),
    db(`raspadita_seller_remittances?seller_id=eq.${sellerId}&select=amount,note,received_at,cycle_number&order=received_at.desc`),
    db("raspadita_ticket_links?select=ticket_number,issued_at&order=ticket_number.asc"),
    db("boletas?select=id,jugada,tipo_premio,premio,pagado,pagado_en,resultado,jugada_en&order=id.asc"),
    db("ruleta_resultados?select=id,resultado,premio,estado,boleta_id,pagado,pagado_en&boleta_id=not.is.null&order=id.asc")
   ]);
   if(!seller.length||!seller[0].active) return json({ok:false,error:"La cuenta de vendedora está inactiva."},403);
   const cycle=Number(seller[0]?.current_cycle||1);
   const currentAssignments=assignments.filter((a:any)=>Number(a.cycle_number||1)===cycle);
   const currentRemittances=remittances.filter((x:any)=>Number(x.cycle_number||1)===cycle);
   const assignedNums=new Set(currentAssignments.map((a:any)=>a.ticket_number));
   const ownLinks=links.filter((x:any)=>assignedNums.has(x.ticket_number));
   const wheelByTicket=new Map(wheels.map((w:any)=>[Number(w.boleta_id),{wheel_id:Number(w.id),wheel_result:String(w.resultado||""),wheel_amount:Number(w.premio||0),wheel_paid:w.pagado===true,wheel_paid_at:w.pagado_en||null}]));
   const byNum=new Map(tickets.map((t:any)=>[Number(t.id),{ticket_number:Number(t.id),scratched:t.jugada===true,claimed:t.pagado===true,prize_label:Number(t.premio||t.resultado?.prize_amount||0)>0?("Gs. "+Number(t.premio||t.resultado?.prize_amount||0).toLocaleString("es-PY")):(String(t.tipo_premio||"").toUpperCase().includes("GRATIS")?"BOLETA GRATIS":(String(t.tipo_premio||"").toUpperCase().includes("RULETA")?"RULETA":"SIN PREMIO")),prize_amount:Number(t.premio||t.resultado?.prize_amount||0),prize_kind:Number(t.premio||t.resultado?.prize_amount||0)>0?"cash":"none",paid_at:t.pagado_en||null,wheel:wheelByTicket.get(Number(t.id))||null}]));
   const sold=currentAssignments.filter((a:any)=>a.status==="sold");
   const revenue=sold.reduce((s:number,a:any)=>s+Number(a.sold_amount||5000),0);
   const remitted=currentRemittances.reduce((s:number,a:any)=>s+Number(a.amount),0);
   return json({ok:true,seller:seller[0],cycle_number:cycle,assignments:currentAssignments.map((a:any)=>{const t=byNum.get(a.ticket_number); return {...a,ticket:t?{ticket_number:t.ticket_number,scratched:t.scratched,claimed:t.claimed,prize_label:t.prize_label,prize_amount:t.prize_amount,prize_kind:t.prize_kind,wheel:t.wheel}:null};}),remittances:currentRemittances,revenue,remitted,balance:revenue-remitted,sold_count:sold.length,assigned_count:currentAssignments.length,ticket_links:ownLinks});
  }
  if(role!=="admin" && !["seller_mark_sold","seller_issue_link","seller_mark_prize_paid","seller_mark_wheel_paid"].includes(action)) return json({ok:false,error:"No tenés permiso para esa operación."},403);
  if(action==="seller_issue_link") {
   if(role!=="seller"||!sellerId) return json({ok:false,error:"Esta opción es solo para una vendedora."},403);
   const n=Number(body.ticket_number);
   if(!Number.isInteger(n)||n<1||n>5000) return json({ok:false,error:"Número de boleta inválido."},400);
   const assigned=await db(`raspadita_seller_assignments?ticket_number=eq.${n}&seller_id=eq.${sellerId}&select=ticket_number&limit=1`);
   if(!assigned.length) return json({ok:false,error:"Esa boleta no está asignada a tu cuenta."},403);
   const links=await db(`raspadita_ticket_links?ticket_number=eq.${n}&select=ticket_number,token,issued_at&limit=1`);
   if(!links.length||!links[0].token) return json({ok:false,error:"No se encontró el enlace de esta boleta."},404);
   if(!links[0].issued_at) {
    await rows(`raspadita_ticket_links?ticket_number=eq.${n}&issued_at=is.null`,{method:"PATCH",body:JSON.stringify({issued_at:new Date().toISOString()})});
   }
   return json({ok:true,ticket_number:n,token:links[0].token});
  }
  if(action==="seller_mark_sold") {
   if(role!=="seller"||!sellerId) return json({ok:false,error:"Esta opción es solo para una vendedora."},403);
   const n=Number(body.ticket_number);
   if(!Number.isInteger(n)||n<1||n>5000) return json({ok:false,error:"Número de boleta inválido."},400);
   const found=await db(`raspadita_seller_assignments?ticket_number=eq.${n}&seller_id=eq.${sellerId}&select=id,status,seller_id`);
   if(!found.length) return json({ok:false,error:"Esa boleta no está asignada a tu cuenta."},403);
   if(found[0].status==="sold") return json({ok:false,error:"Esa boleta ya figura como vendida."},409);
   await db(`raspadita_seller_assignments?ticket_number=eq.${n}&seller_id=eq.${sellerId}`,{method:"PATCH",headers:{Prefer:"return=minimal"},body:JSON.stringify({status:"sold",sold_at:new Date().toISOString(),sold_amount:5000,note:"Registrada por la vendedora"})});
   await db("raspadita_admin_events",{method:"POST",headers:{Prefer:"return=minimal"},body:JSON.stringify({event_type:"ticket_sold",ticket_number:n,event_detail:{seller_id:sellerId,amount:5000,source:"seller"}})});
   return json({ok:true});
  }
  if(action==="seller_mark_prize_paid") {
   if(role!=="seller"||!sellerId) return json({ok:false,error:"Esta opción es solo para una sesión de vendedora."},403);
   const n=Number(body.ticket_number);
   if(!Number.isInteger(n)||n<1||n>5000) return json({ok:false,error:"Número de boleta inválido."},400);
   const assigned=await db(`raspadita_seller_assignments?ticket_number=eq.${n}&seller_id=eq.${sellerId}&select=ticket_number&limit=1`);
   if(!assigned.length) return json({ok:false,error:"Esa boleta no está asignada a tu cuenta."},403);
   const found=await db(`boletas?id=eq.${n}&select=id,jugada,premio,tipo_premio,pagado,pagado_en,resultado&limit=1`);
   if(!found.length) return json({ok:false,error:"No se encontró el premio en el registro de boletas."},404);
   const b=found[0], amount=Number(b.premio||b.resultado?.prize_amount||0);
   if(b.jugada!==true) return json({ok:false,error:"La boleta todavía no fue raspada."},409);
   if(amount<=0) return json({ok:false,error:"Esta boleta no tiene un premio en efectivo para marcar como pagado."},409);
   if(b.pagado===true) return json({ok:true,already_paid:true,paid_at:b.pagado_en||null,amount});
   const paidAt=new Date().toISOString();
   const updated=await rows(`boletas?id=eq.${n}&pagado=eq.false`,{method:"PATCH",body:JSON.stringify({pagado:true,pagado_en:paidAt}),headers:{Prefer:"return=representation"}});
   if(!updated.length) {
    const check=await db(`boletas?id=eq.${n}&select=pagado,pagado_en&limit=1`);
    if(check.length&&check[0].pagado===true) return json({ok:true,already_paid:true,paid_at:check[0].pagado_en||null,amount});
    return json({ok:false,error:"No se pudo confirmar el registro del pago. Actualizá e intentá otra vez."},409);
   }
   await db("raspadita_admin_events",{method:"POST",headers:{Prefer:"return=minimal"},body:JSON.stringify({event_type:"prize_paid",ticket_number:n,event_detail:{seller_id:sellerId,amount,paid_at:paidAt,source:"seller"}})});
   return json({ok:true,already_paid:false,paid_at:paidAt,amount});
  }
  if(action==="seller_mark_wheel_paid") {
   if(role!=="seller"||!sellerId) return json({ok:false,error:"Esta opción es solo para una sesión de vendedora."},403);
   const n=Number(body.ticket_number);
   if(!Number.isInteger(n)||n<1||n>5000) return json({ok:false,error:"Número de boleta inválido."},400);
   const assigned=await db(`raspadita_seller_assignments?ticket_number=eq.${n}&seller_id=eq.${sellerId}&select=ticket_number&limit=1`);
   if(!assigned.length) return json({ok:false,error:"Esa boleta no está asignada a tu cuenta."},403);
   const found=await db(`ruleta_resultados?boleta_id=eq.${n}&select=id,premio,resultado,estado,pagado,pagado_en&order=id.desc&limit=1`);
   if(!found.length) return json({ok:false,error:"Esta boleta todavía no tiene un resultado registrado en la ruleta."},404);
   const w=found[0],amount=Number(w.premio||0);
   if(amount<=0) return json({ok:false,error:"El resultado de la ruleta no tiene premio en efectivo."},409);
   if(String(w.estado||"").toUpperCase()==="DISPONIBLE") return json({ok:false,error:"Este resultado todavía no fue utilizado."},409);
   if(w.pagado===true) return json({ok:true,already_paid:true,paid_at:w.pagado_en||null,amount});
   const paidAt=new Date().toISOString();
   const updated=await rows(`ruleta_resultados?id=eq.${Number(w.id)}&pagado=eq.false`,{method:"PATCH",body:JSON.stringify({pagado:true,pagado_en:paidAt}),headers:{Prefer:"return=representation"}});
   if(!updated.length) {
    const check=await db(`ruleta_resultados?id=eq.${Number(w.id)}&select=pagado,pagado_en&limit=1`);
    if(check.length&&check[0].pagado===true) return json({ok:true,already_paid:true,paid_at:check[0].pagado_en||null,amount});
    return json({ok:false,error:"No se pudo confirmar el pago de la ruleta. Actualizá e intentá otra vez."},409);
   }
   await db("raspadita_admin_events",{method:"POST",headers:{Prefer:"return=minimal"},body:JSON.stringify({event_type:"wheel_prize_paid",ticket_number:n,event_detail:{seller_id:sellerId,wheel_id:w.id,amount,paid_at:paidAt,source:"seller"}})});
   return json({ok:true,already_paid:false,paid_at:paidAt,amount});
  }
  if(action==="wheel_inventory") {
   if(role!=="admin") return json({ok:false,error:"Solo el administrador puede ver el inventario de la ruleta."},403);
   const items=await db("ruleta_resultados?select=id,resultado,premio,estado,boleta_id,jugado_en,creado_en,pagado,pagado_en&order=id.asc");
   const summary=new Map<string,any>();
   for(const row of items) {
    const label=Number(row.premio||0)>0 ? "Gs. "+Number(row.premio).toLocaleString("es-PY") : String(row.resultado||"SIN RESULTADO");
    const key=String(row.resultado||"SIN RESULTADO")+"|"+Number(row.premio||0);
    const entry=summary.get(key)||{label,resultado:String(row.resultado||"SIN RESULTADO"),premio:Number(row.premio||0),total:0,utilizados:0,disponibles:0};
    entry.total++;
    if(String(row.estado||"").toUpperCase()!=="DISPONIBLE") entry.utilizados++;
    else if(row.boleta_id!==null && row.boleta_id!==undefined) entry.reservados=(entry.reservados||0)+1;
    else entry.disponibles++;
    summary.set(key,entry);
   }
   const used=items.filter((r:any)=>String(r.estado||"").toUpperCase()!=="DISPONIBLE");
   const reserved=items.filter((r:any)=>String(r.estado||"").toUpperCase()==="DISPONIBLE"&&r.boleta_id!==null&&r.boleta_id!==undefined);
   const available=items.filter((r:any)=>String(r.estado||"").toUpperCase()==="DISPONIBLE"&&(r.boleta_id===null||r.boleta_id===undefined));
   const paid=items.filter((r:any)=>r.pagado===true);
   const [assignments,sellers]=await Promise.all([db("raspadita_seller_assignments?select=ticket_number,seller_id,cycle_number"),db("raspadita_sellers?select=id,name,current_cycle")]);
   const sellerNames=new Map(sellers.map((s:any)=>[Number(s.id),s]));
   const sellerByTicket=new Map(assignments.filter((a:any)=>{const seller=sellerNames.get(Number(a.seller_id));return seller&&Number(a.cycle_number||1)===Number(seller.current_cycle||1);}).map((a:any)=>[Number(a.ticket_number),sellerNames.get(Number(a.seller_id))?.name||"—"]));
   const details=items.map((r:any)=>({...r,seller_name:r.boleta_id!==null&&r.boleta_id!==undefined?(sellerByTicket.get(Number(r.boleta_id))||"—"):"—"}));
   return json({ok:true,total:items.length,utilizados:used.length,disponibles:available.length,reservados:reserved.length,paid_count:paid.length,paid_amount:paid.reduce((s:number,r:any)=>s+Number(r.premio||0),0),premio_maximo:Math.max(0,...items.map((r:any)=>Number(r.premio||0))),resumen:Array.from(summary.values()).sort((a:any,b:any)=>a.premio-b.premio||a.resultado.localeCompare(b.resultado)),items:details});
  }
  if(action==="summary") {
   const [boletas, sellers, assignments, remits, events, ticketLinks, retiredTickets] = await Promise.all([
    db("boletas?select=id,jugada,tipo_premio,premio,pagado,resultado,jugada_en&order=id.asc"),
    db("raspadita_sellers?select=id,name,phone,active,created_at,current_cycle&order=id.asc"),
    db("raspadita_seller_assignments?select=id,ticket_number,seller_id,status,assigned_at,sold_at,sold_amount,note,cycle_number&order=ticket_number.asc"),
    db("raspadita_seller_remittances?select=id,seller_id,amount,note,received_at,cycle_number&order=received_at.desc"),
    db("raspadita_admin_events?select=id,event_type,ticket_number,event_detail,created_at&order=created_at.desc&limit=100"),
    db("raspadita_ticket_links?select=ticket_number,token&order=ticket_number.asc"),
    db("raspadita_retired_tickets?select=ticket_number,retired_at&order=ticket_number.asc")
   ]);
   const cycleBySeller=new Map(sellers.map((x:any)=>[Number(x.id),Number(x.current_cycle||1)]));
   const currentAssignments=assignments.filter((a:any)=>Number(a.cycle_number||1)===(cycleBySeller.get(Number(a.seller_id))||1));
   const currentRemittances=remits.filter((x:any)=>Number(x.cycle_number||1)===(cycleBySeller.get(Number(x.seller_id))||1));
   const tickets = boletas.map((b:any) => {
    const amount = Number(b.premio || b.resultado?.prize_amount || 0);
    const rawKind = String(b.tipo_premio || b.resultado?.prize_kind || "").toLowerCase().replace(/[_-]+/g," ").trim();
    const isFree = /gratis|gratuita|jugada gratis|boleta gratis|free/.test(rawKind) || b.resultado?.free_play === true;
    const isWheel = rawKind.includes("ruleta") || b.resultado?.roulette_activated === true || b.resultado?.ruleta_activada === true;
    const isNone = amount === 0 && (!rawKind || rawKind.includes("sin premio") || rawKind === "none" || rawKind === "no premio");
    const label = amount > 0 ? "Gs. " + amount.toLocaleString("es-PY") : (isFree ? "BOLETA GRATIS" : (isWheel ? "PREMIO DE RULETA" : (isNone ? "SIN PREMIO" : String(b.tipo_premio || "SIN PREMIO").replace(/_/g," "))));
    return {ticket_number:Number(b.id), scratched:b.jugada===true, prize_label:label, prize_kind:isNone?"none":(isFree?"free":(isWheel?"wheel":(amount>0?"cash":"none"))), prize_amount:amount, claimed:b.pagado===true, result:b.resultado||null, scratched_at:b.jugada_en||null};
   });
   return json({ok:true,tickets,sellers,assignments,remittances:remits,events,ticket_links:ticketLinks,retired_tickets:retiredTickets,source:"boletas"});
  }
  if(action==="play_tracking") {
   if(role!=="admin") return json({ok:false,error:"Solo el administrador puede ver el seguimiento global."},403);
   const [boletas,rouletteRows,paidAssignments,paidSellers]=await Promise.all([
    db("boletas?select=id,jugada,tipo_premio,premio,pagado,pagado_en,resultado,jugada_en&order=id.asc"),
    db("ruleta_resultados?select=boleta_id,estado&boleta_id=not.is.null"),
    db("raspadita_seller_assignments?select=ticket_number,seller_id,cycle_number"),
    db("raspadita_sellers?select=id,name,current_cycle")
   ]);
   const sellerNames=new Map(paidSellers.map((s:any)=>[Number(s.id),s]));
   const sellerByTicket=new Map(paidAssignments.filter((a:any)=>{const seller=sellerNames.get(Number(a.seller_id));return seller&&Number(a.cycle_number||1)===Number(seller.current_cycle||1);}).map((a:any)=>[Number(a.ticket_number),sellerNames.get(Number(a.seller_id))?.name||"—"]));
   const tickets=boletas.map((b:any)=>{
    const label=String(b.tipo_premio||b.resultado?.prize_label||b.resultado?.prize_name||"");
    const normalized=label.toLowerCase().replace(/[_-]+/g," ").trim();
    const isWheel=normalized.includes("ruleta") || b.resultado?.roulette_activated===true || b.resultado?.ruleta_activada===true;
    const isNone=normalized==="sin premio" || normalized==="none" || normalized==="no premio" || normalized.includes("sin premio");
    const amount=Number(b.premio||b.resultado?.prize_amount||0);
    return {ticket_number:b.id,scratched:b.jugada===true,prize_label:label || (b.jugada===true && amount===0 ? "Sin premio" : ""),prize_kind:isWheel?"wheel":(isNone?"none":(amount>0?"cash":normalized)),prize_amount:amount,claimed:b.pagado===true,paid_at:b.pagado_en||null,seller_name:sellerByTicket.get(Number(b.id))||"—",result:b.resultado||null,scratched_at:b.jugada_en||null};
   });
   const wheelCount=new Set(rouletteRows.filter((r:any)=>String(r.estado||"").toUpperCase()!=="DISPONIBLE").map((r:any)=>r.boleta_id).filter((id:any)=>id!==null&&id!==undefined)).size;
   return json({ok:true,tickets,wheel_count:wheelCount,source:"boletas",played_count:tickets.filter((t:any)=>t.scratched).length});
  }
  if(action==="seller_prize_summary") {
   if(role!=="admin") return json({ok:false,error:"Solo el administrador puede consultar los premios por vendedora."},403);
   const [sellers,assignments,boletas,wheelRows]=await Promise.all([
    db("raspadita_sellers?select=id,name,active,current_cycle&order=name.asc"),
    db("raspadita_seller_assignments?select=ticket_number,seller_id,status,cycle_number,assigned_at,sold_at,sold_amount&order=ticket_number.asc"),
    db("boletas?select=id,jugada,tipo_premio,premio,pagado,pagado_en,resultado&order=id.asc"),
    db("ruleta_resultados?select=id,boleta_id,resultado,premio,estado,pagado,pagado_en&boleta_id=not.is.null&order=id.asc")
   ]);
   const ticketById=new Map(boletas.map((b:any)=>[Number(b.id),b]));
   const wheelsByTicket=new Map<number,any[]>();
   for(const w of wheelRows) {
    const n=Number(w.boleta_id);
    const list=wheelsByTicket.get(n)||[];
    list.push(w);
    wheelsByTicket.set(n,list);
   }
   const result=[];
   const details:any[]=[];
   for(const seller of sellers) {
    const sid=Number(seller.id), cycle=Number(seller.current_cycle||1);
    const own=assignments.filter((a:any)=>Number(a.seller_id)===sid&&Number(a.cycle_number||1)===cycle);
    const totals:any={seller_id:sid,seller_name:seller.name,active:seller.active===true,cycle_number:cycle,assigned:own.length,unscratched:0,unscratched_prizes:0,unscratched_cash:0,unscratched_cash_amount:0,unscratched_free:0,unscratched_wheel:0,scratched:0,scratched_cash:0,scratched_cash_amount:0,scratched_free:0,scratched_wheel:0,scratched_none:0,wheel_assigned:0,wheel_activated:0,wheel_spins:0,wheel_prize_count:0,wheel_prize_amount:0,wheel_paid_count:0,wheel_paid_amount:0,ticket_prizes_paid_count:0,ticket_prizes_paid_amount:0};
    for(const a of own) {
     const n=Number(a.ticket_number), b=ticketById.get(n), raw=String(b?.tipo_premio||b?.resultado?.prize_kind||b?.resultado?.prize_label||"").toLowerCase().replace(/[_-]+/g," ").trim();
     const amount=Number(b?.premio||b?.resultado?.prize_amount||0);
     const isFree=/gratis|gratuita|free/.test(raw)||(b?.resultado?.free_play===true);
     const isWheel=raw.includes("ruleta")||b?.resultado?.roulette_activated===true||b?.resultado?.ruleta_activada===true;
     const kind=amount>0?"cash":(isFree?"free":(isWheel?"wheel":"none"));
     const scratched=b?.jugada===true;
     const wheels=wheelsByTicket.get(n)||[];
     if(kind==="wheel"||wheels.length) totals.wheel_assigned++;
     const usedWheels=wheels.filter((w:any)=>String(w.estado||"").toUpperCase()!=="DISPONIBLE");
     const wheelWins=usedWheels.filter((w:any)=>Number(w.premio||0)>0);
     const wheelPaid=wheelWins.filter((w:any)=>w.pagado===true);
     if(scratched) {
      totals.scratched++;
      if(kind==="cash") { totals.scratched_cash++; totals.scratched_cash_amount+=amount; if(b?.pagado===true){totals.ticket_prizes_paid_count++;totals.ticket_prizes_paid_amount+=amount;} }
      else if(kind==="free") totals.scratched_free++;
      else if(kind==="wheel") totals.scratched_wheel++;
      else totals.scratched_none++;
     } else {
      totals.unscratched++;
      if(kind!=="none") totals.unscratched_prizes++;
      if(kind==="cash") { totals.unscratched_cash++; totals.unscratched_cash_amount+=amount; }
      else if(kind==="free") totals.unscratched_free++;
      else if(kind==="wheel") totals.unscratched_wheel++;
     }
     if(usedWheels.length) totals.wheel_activated++;
     totals.wheel_spins+=usedWheels.length;
     totals.wheel_prize_count+=wheelWins.length;
     totals.wheel_prize_amount+=wheelWins.reduce((sum:number,w:any)=>sum+Number(w.premio||0),0);
     totals.wheel_paid_count+=wheelPaid.length;
     totals.wheel_paid_amount+=wheelPaid.reduce((sum:number,w:any)=>sum+Number(w.premio||0),0);
     details.push({seller_id:sid,seller_name:seller.name,ticket_number:n,sale_status:a.status,scratched,prize_kind:kind,prize_label:amount>0?"Gs. "+amount.toLocaleString("es-PY"):(kind==="free"?"BOLETA GRATIS":(kind==="wheel"?"RULETA":"SIN PREMIO")),prize_amount:amount,ticket_prize_paid:b?.pagado===true,wheel_assigned:kind==="wheel"||wheels.length>0,wheel_spins:usedWheels.length,wheel_prize_amount:wheelWins.reduce((sum:number,w:any)=>sum+Number(w.premio||0),0),wheel_paid_amount:wheelPaid.reduce((sum:number,w:any)=>sum+Number(w.premio||0),0),wheel_paid_count:wheelPaid.length});
    }
    result.push(totals);
   }
   return json({ok:true,sellers:result,details,updated_at:new Date().toISOString()});
  }
  if(action==="seller_extra_summary") {
   if(role!=="admin") return json({ok:false,error:"Solo el administrador puede consultar el conteo extra."},403);
   const [sellers,periods,assignments,boletas,wheelRows]=await Promise.all([
    db("raspadita_sellers?select=id,name,active,created_at&order=name.asc"),
    db("raspadita_seller_extra_periods?select=id,seller_id,seller_name,period_number,started_at,closed_at,free_count,wheel_count&order=seller_id.asc,period_number.asc"),
    db("raspadita_seller_assignments?select=seller_id,ticket_number,status,sold_at&order=ticket_number.asc"),
    db("boletas?select=id,jugada,tipo_premio,jugada_en,resultado&order=id.asc"),
    db("ruleta_resultados?select=id,boleta_id,estado,jugado_en&boleta_id=not.is.null&order=id.asc")
   ]);
   const openBySeller=new Map(periods.filter((p:any)=>!p.closed_at).map((p:any)=>[Number(p.seller_id),p]));
   const soldSellerByTicket=new Map<number,number>();
   const soldCountBySeller=new Map<number,number>();
   for(const a of assignments) if(a.status==="sold") {
    const sid=Number(a.seller_id), n=Number(a.ticket_number);
    soldSellerByTicket.set(n,sid);
    soldCountBySeller.set(sid,(soldCountBySeller.get(sid)||0)+1);
   }
   const ticketById=new Map(boletas.map((b:any)=>[Number(b.id),b]));
   const freeBySeller=new Map<number,Set<number>>();
   const wheelBySeller=new Map<number,Set<number>>();
   for(const [n,sid] of soldSellerByTicket) {
    const b=ticketById.get(n), p=openBySeller.get(sid);
    if(!b||!p||b.jugada!==true) continue;
    const raw=String(b.tipo_premio||b.resultado?.prize_kind||b.resultado?.prize_label||"").toLowerCase();
    const playedAt=b.jugada_en?Date.parse(b.jugada_en):0;
    const started=Date.parse(p.started_at);
    if((/gratis|gratuita|free/.test(raw)||b.resultado?.free_play===true)&&playedAt>=started) {
     const set=freeBySeller.get(sid)||new Set<number>(); set.add(n); freeBySeller.set(sid,set);
    }
   }
   for(const w of wheelRows) {
    const n=Number(w.boleta_id),sid=soldSellerByTicket.get(n),p=sid?openBySeller.get(sid):null;
    if(!sid||!p||String(w.estado||"").toUpperCase()!=="JUGADO") continue;
    const playedAt=w.jugado_en?Date.parse(w.jugado_en):0;
    if(playedAt>=Date.parse(p.started_at)) {
     const set=wheelBySeller.get(sid)||new Set<number>(); set.add(n); wheelBySeller.set(sid,set);
    }
   }
   const rowsOut=sellers.filter((s:any)=>(soldCountBySeller.get(Number(s.id))||0)>0).map((s:any)=>{
    const sid=Number(s.id),p=openBySeller.get(sid);
    return {seller_id:sid,seller_name:s.name,active:s.active===true,sold_count:soldCountBySeller.get(sid)||0,period_number:Number(p?.period_number||1),free_count:freeBySeller.get(sid)?.size||0,wheel_count:wheelBySeller.get(sid)?.size||0};
   });
   const history=periods.filter((p:any)=>!!p.closed_at).map((p:any)=>({seller_id:Number(p.seller_id),seller_name:p.seller_name,period_number:Number(p.period_number),free_count:Number(p.free_count||0),wheel_count:Number(p.wheel_count||0),closed_at:p.closed_at})).sort((a:any,b:any)=>Date.parse(b.closed_at)-Date.parse(a.closed_at));
   return json({ok:true,sellers:rowsOut,history,updated_at:new Date().toISOString()});
  }
  if(action==="close_seller_extra_count") {
   if(role!=="admin") return json({ok:false,error:"Solo el administrador puede cerrar el conteo extra."},403);
   const sid=Number(body.seller_id);
   if(!Number.isInteger(sid)||sid<1) return json({ok:false,error:"Vendedora inválida."},400);
   const result=await db("rpc/admin_close_raspadita_seller_extra_period",{method:"POST",body:JSON.stringify({p_seller_id:sid})});
   if(!result?.ok) return json({ok:false,error:result?.error||"No se pudo cerrar el conteo extra."},409);
   return json(result);
  }
  if(action==="restore_tickets") {
   if(role!=="admin") return json({ok:false,error:"Solo el administrador puede restaurar boletas."},403);
   const raw=Array.isArray(body.ticket_numbers)?body.ticket_numbers:[body.ticket_number];
   const nums=[...new Set(raw.map((n:any)=>Number(n)))] as number[];
   if(!nums.length||nums.length>50||nums.some((n:number)=>!Number.isInteger(n)||n<1||n>5000)) return json({ok:false,error:"Escribí de 1 a 50 números de boleta válidos (entre 1 y 5000)."},400);
   const restored:number[]=[], skipped:any[]=[];
   for(const n of nums) {
    const found=await db(`boletas?id=eq.${n}&select=id,jugada,pagado,pagado_en,tipo_premio,premio,resultado,jugada_en&limit=1`);
    if(!found.length) { skipped.push({ticket_number:n,reason:"No existe."}); continue; }
    const b=found[0];
    if(b.jugada!==true && b.pagado!==true) { skipped.push({ticket_number:n,reason:"Ya estaba reiniciada."}); continue; }
    const wheel=await db(`ruleta_resultados?boleta_id=eq.${n}&select=id,resultado,premio,estado,pagado,pagado_en,jugado_en&limit=10`);
    const wheelBefore=wheel.map((w:any)=>({id:w.id,resultado:w.resultado,premio:w.premio,estado:w.estado,pagado:w.pagado,pagado_en:w.pagado_en,jugado_en:w.jugado_en}));
    const assignedResultId=Number(b.resultado?.wheel_assigned_result_id||0);
    if(wheel.some((w:any)=>w.pagado===true)) {
     skipped.push({ticket_number:n,reason:"El premio de la ruleta ya figura como pagado. No se puede restaurar."}); continue;
    }
    // Conserva reservado el resultado original; solo los giros extra vuelven al pozo general.
    if(wheel.length) {
     const bonusIds=wheel.filter((w:any)=>Number(w.id)!==assignedResultId).map((w:any)=>Number(w.id));
     if(bonusIds.length) await db(`ruleta_resultados?id=in.(${bonusIds.join(",")})`,{method:"PATCH",body:JSON.stringify({estado:"DISPONIBLE",boleta_id:null,jugado_en:null,pagado:false,pagado_en:null}),headers:{Prefer:"return=minimal"}});
     if(assignedResultId) await db(`ruleta_resultados?id=eq.${assignedResultId}&boleta_id=eq.${n}`,{method:"PATCH",body:JSON.stringify({estado:"DISPONIBLE",jugado_en:null,pagado:false,pagado_en:null}),headers:{Prefer:"return=minimal"}});
     const checkWheel=await db(`ruleta_resultados?id=in.(${wheel.map((w:any)=>Number(w.id)).join(",")})&select=id,estado,boleta_id,pagado`);
     if(checkWheel.length!==wheel.length || checkWheel.some((w:any)=>{const keep=assignedResultId>0&&Number(w.id)===assignedResultId;return String(w.estado||"").toUpperCase()!=="DISPONIBLE" || (keep?Number(w.boleta_id)!==n:w.boleta_id!==null) || w.pagado===true;})) {
      skipped.push({ticket_number:n,reason:"No se pudo restaurar correctamente el resultado reservado de la ruleta. No se reinició la boleta."}); continue;
     }
    }
    const restoredResult=assignedResultId>0?{wheel_assigned_result_id:assignedResultId}:null;
    const upd=await rows(`boletas?id=eq.${n}`,{method:"PATCH",body:JSON.stringify({jugada:false,disponible:true,resultado:restoredResult,jugada_en:null,pagado:false,pagado_en:null})});
    if(!upd.length) { skipped.push({ticket_number:n,reason:"No se pudo reiniciar la boleta. Actualizá e intentá otra vez."}); continue; }
    await db(`jugadas?boleta_id=eq.${n}`,{method:"DELETE",headers:{Prefer:"return=minimal"}});
    await db("raspadita_admin_events",{method:"POST",headers:{Prefer:"return=minimal"},body:JSON.stringify({event_type:"ticket_restored",ticket_number:n,event_detail:{source:"admin_test_reset",previous:{jugada:b.jugada===true,pagado:b.pagado===true,pagado_en:b.pagado_en||null,jugada_en:b.jugada_en||null,resultado:b.resultado||null,tipo_premio:b.tipo_premio||null,premio:b.premio||0,roulette:wheelBefore},note:"Se reinició el estado de juego y pago; se conservó el premio original y la venta."}})});
    restored.push(n);
   }
   return json({ok:true,restored,skipped});
  }
  if(action==="close_seller_liquidation") { if(role!=="admin") return json({ok:false,error:"Solo el administrador puede cerrar liquidaciones."},403); const sid=Number(body.seller_id); if(!Number.isInteger(sid)||sid<1) return json({ok:false,error:"Vendedora inválida."},400); const result=await db("rpc/admin_close_raspadita_seller_cycle",{method:"POST",body:JSON.stringify({p_seller_id:sid})}); if(!result?.ok) return json({ok:false,error:result?.error||"No se pudo cerrar la liquidación."},409); return json(result); } if(action==="seller_liquidation_history") { if(role!=="admin") return json({ok:false,error:"Solo el administrador puede consultar el historial."},403); const sid=Number(body.seller_id||0); const filter=sid>0?`seller_id=eq.${sid}&`:""; const items=await db(`raspadita_seller_liquidations?${filter}select=id,seller_id,cycle_number,seller_name,assigned_count,sold_count,released_count,revenue,remitted,balance,prize_paid_count,prize_paid_amount,closed_at,snapshot&order=closed_at.desc`); return json({ok:true,liquidations:items}); } if(action==="create_seller") {
   const name=String(body.name||"").trim(), pin=String(body.pin||"").trim();
   if(!name) return json({ok:false,error:"Escribí el nombre de la vendedora"},400);
   if(!/^.{4,12}$/.test(pin)) return json({ok:false,error:"Creá un PIN de vendedora de 4 a 12 caracteres."},400);
   const pinHash=await hash(pin);
   const duplicatePin=await db(`raspadita_sellers?pin_hash=eq.${pinHash}&select=id&limit=1`);
   if(duplicatePin.length) return json({ok:false,error:"Ese PIN ya está usado por otra vendedora. Elegí un PIN diferente para que los enlaces de WhatsApp identifiquen la cuenta correcta."},409);
   const seller=(await rows("raspadita_sellers",{method:"POST",body:JSON.stringify({name,phone:String(body.phone||"").trim()||null,pin_hash:pinHash}),headers:{Prefer:"return=representation"}}))[0];
   return json({ok:true,seller:{id:seller.id,name:seller.name,phone:seller.phone,active:seller.active}});
  }
  if(action==="delete_seller") {
   if(role!=="admin") return json({ok:false,error:"Solo el administrador puede eliminar vendedoras definitivamente."},403);
   const sid=Number(body.seller_id);
   if(!Number.isInteger(sid)||sid<1) return json({ok:false,error:"Vendedora inválida."},400);
   const result=await db("rpc/admin_delete_raspadita_seller",{method:"POST",body:JSON.stringify({p_seller_id:sid})});
   if(!result?.ok) return json({ok:false,error:result?.error||"No se pudo eliminar la vendedora."},404);
   return json(result);
  }
  if(action==="set_seller_active") {
   await db(`raspadita_sellers?id=eq.${Number(body.seller_id)}`,{method:"PATCH",body:JSON.stringify({active:!!body.active}),headers:{Prefer:"return=minimal"}});
   return json({ok:true});
  }
  if(action==="assign_specific_tickets") {
   const sid=Number(body.seller_id), raw=Array.isArray(body.ticket_numbers)?body.ticket_numbers:[], nums=raw.map((n:any)=>Number(n));
   if(!Number.isInteger(sid)||sid<1||!nums.length||nums.length>5000||nums.some((n:number)=>!Number.isInteger(n)||n<1||n>5000)||new Set(nums).size!==nums.length) return json({ok:false,error:"Elegí una vendedora y números de boleta válidos, sin repetir."},400);
   const seller=await db(`raspadita_sellers?id=eq.${sid}&active=eq.true&select=id`);
   if(!seller.length) return json({ok:false,error:"La vendedora no está activa."},400);
   const [tickets,used,retired]=await Promise.all([db("raspadita_tickets?select=ticket_number"),db("raspadita_seller_assignments?select=ticket_number"),db("raspadita_retired_tickets?select=ticket_number")]);
   const valid=new Set(tickets.map((x:any)=>Number(x.ticket_number))), usedSet=new Set([...used,...retired].map((x:any)=>Number(x.ticket_number)));
   const missing=nums.filter((n:number)=>!valid.has(n)), already=nums.filter((n:number)=>usedSet.has(n));
   if(missing.length) return json({ok:false,error:"No existen estas boletas: "+missing.join(", ")},400);
   if(already.length) return json({ok:false,error:"Estas boletas ya están asignadas o retiradas y no se duplicaron: "+already.join(", ")},409);
   await db("raspadita_seller_assignments",{method:"POST",headers:{Prefer:"return=minimal"},body:JSON.stringify(nums.map((n:number)=>({ticket_number:n,seller_id:sid})))});
   await db("raspadita_admin_events",{method:"POST",headers:{Prefer:"return=minimal"},body:JSON.stringify({event_type:"assign_specific_tickets",event_detail:{seller_id:sid,count:nums.length,ticket_numbers:nums}})});
   return json({ok:true,count:nums.length});
  }
  if(action==="assign_tickets") {
   const sid=Number(body.seller_id), count=Math.floor(Number(body.count));
   if(!sid||!Number.isInteger(count)||count<1||count>5000) return json({ok:false,error:"Elegí vendedora y cantidad de 1 a 5000"},400);
   const seller=await db(`raspadita_sellers?id=eq.${sid}&active=eq.true&select=id`); if(!seller.length) return json({ok:false,error:"La vendedora no está activa"},400);
   const [all,used,retired]=await Promise.all([db("raspadita_tickets?select=ticket_number&order=ticket_number.asc"),db("raspadita_seller_assignments?select=ticket_number"),db("raspadita_retired_tickets?select=ticket_number")]);
   const usedSet=new Set([...used,...retired].map((x:any)=>Number(x.ticket_number)));
   const nums=all.map((x:any)=>x.ticket_number).filter((n:number)=>!usedSet.has(n)).slice(0,count);
   if(nums.length<count) return json({ok:false,error:`Solo quedan ${nums.length} boletas sin asignar`},409);
   await db("raspadita_seller_assignments",{method:"POST",headers:{Prefer:"return=minimal"},body:JSON.stringify(nums.map((n:number)=>({ticket_number:n,seller_id:sid})))});
   await db("raspadita_admin_events",{method:"POST",headers:{Prefer:"return=minimal"},body:JSON.stringify({event_type:"assign_tickets",event_detail:{seller_id:sid,count:nums.length,first:nums[0],last:nums[nums.length-1]}})});
   return json({ok:true,count:nums.length,first:nums[0],last:nums[nums.length-1]});
  }
  if(action==="mark_sold") {
   const n=Number(body.ticket_number); const amount=Number(body.amount||5000);
   if(!Number.isInteger(n)||n<1||n>5000||!Number.isInteger(amount)||amount<1) return json({ok:false,error:"Número de boleta o importe inválido"},400);
   const found=await db(`raspadita_seller_assignments?ticket_number=eq.${n}&select=id,status,seller_id`);
   if(!found.length) return json({ok:false,error:"Esa boleta no está asignada a una vendedora"},404);
   if(found[0].status==="sold") return json({ok:false,error:"Esa boleta ya figura como vendida"},409);
   await db(`raspadita_seller_assignments?ticket_number=eq.${n}`,{method:"PATCH",headers:{Prefer:"return=minimal"},body:JSON.stringify({status:"sold",sold_at:new Date().toISOString(),sold_amount:amount,note:String(body.note||"").trim()||null})});
   await db("raspadita_admin_events",{method:"POST",headers:{Prefer:"return=minimal"},body:JSON.stringify({event_type:"ticket_sold",ticket_number:n,event_detail:{seller_id:found[0].seller_id,amount}})});
   return json({ok:true});
  }
  if(action==="remittance") {
   const sid=Number(body.seller_id), amount=Number(body.amount);
   if(!sid||!Number.isInteger(amount)||amount<1) return json({ok:false,error:"Elegí vendedora e importe válido"},400);
   const item=(await rows("raspadita_seller_remittances",{method:"POST",headers:{Prefer:"return=representation"},body:JSON.stringify({seller_id:sid,amount,note:String(body.note||"").trim()||null})}))[0];
   await db("raspadita_admin_events",{method:"POST",headers:{Prefer:"return=minimal"},body:JSON.stringify({event_type:"remittance",event_detail:{seller_id:sid,amount}})});
   return json({ok:true,remittance:item});
  }
  if(action==="report") {
   const sid=Number(body.seller_id); if(!sid) return json({ok:false,error:"Elegí una vendedora"},400);
   const [seller,assignments,remittances,tickets]=await Promise.all([
    db(`raspadita_sellers?id=eq.${sid}&select=id,name,phone,active,current_cycle`),
    db(`raspadita_seller_assignments?seller_id=eq.${sid}&select=ticket_number,status,assigned_at,sold_at,sold_amount,note,cycle_number&order=ticket_number.asc`),
    db(`raspadita_seller_remittances?seller_id=eq.${sid}&select=amount,note,received_at,cycle_number&order=received_at.desc`),
    db("raspadita_tickets?select=ticket_number,scratched,prize_label,prize_amount,prize_kind,claimed")
   ]);
   const cycle=Number(seller[0]?.current_cycle||1);
   const currentAssignments=assignments.filter((a:any)=>Number(a.cycle_number||1)===cycle);
   const currentRemittances=remittances.filter((x:any)=>Number(x.cycle_number||1)===cycle);
   const byNum=new Map(tickets.map((t:any)=>[t.ticket_number,t]));
   const sold=currentAssignments.filter((a:any)=>a.status==="sold");
   const revenue=sold.reduce((s:number,a:any)=>s+Number(a.sold_amount||5000),0);
   const remitted=currentRemittances.reduce((s:number,a:any)=>s+Number(a.amount),0);
   const detail=currentAssignments.map((a:any)=>{const t=byNum.get(a.ticket_number); return {...a,ticket:t?{ticket_number:t.ticket_number,scratched:t.scratched,claimed:t.claimed}:null};});
   return json({ok:true,seller:seller[0]||null,cycle_number:cycle,assignments:detail,remittances:currentRemittances,revenue,remitted,balance:revenue-remitted,sold_count:sold.length,assigned_count:currentAssignments.length});
  }
  return json({ok:false,error:"Acción no reconocida"},400);
 } catch(e) { console.error(e); return json({ok:false,error:"Error del servidor. Revisá conexión e intentá otra vez."},500); }
});