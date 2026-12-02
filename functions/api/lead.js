// /functions/api/lead.js
// CF Pages Function: POST /api/lead
// - Validates lead payload
// - Sends notification to business email via Resend
// - Sends branded reply-to-able confirmation to the visitor
//
// Required env vars (set in CF Pages → Settings → Functions):
//   LEAD_FROM    e.g. "My Custom ADU <hello@my-custom-adu.com>"
//   LEAD_TO      e.g. "leads@my-custom-adu.com" (where Anndy gets notified)
//   RESEND_API_KEY "re_..."
//
// Free Resend tier: 100 emails/day, 3,000/month — plenty for lead volume.

const FROM_DEFAULT = "My Custom ADU <hello@my-custom-adu.com>";
const TO_DEFAULT   = "leads@my-custom-adu.com"; // fallback if LEAD_TO not set

// Marketing language -> trade vocabulary, matching the sub pool that can
// actually build it. Kept in sync with
// workspace/gartex/homeowner-demand/engine/demand_leads.py SERVICE_TO_TRADE
// and gartex-construction/functions/api/lead.js.
const SERVICE_TO_TRADE = {
  'deck': 'Carpentry',
  'electrician': 'Electrical',
  'licensed electrician': 'Electrical',
  'concrete patio': 'Landscaping',
  'slab': 'Landscaping',
  'walkway': 'Landscaping',
  'driveway': 'Landscaping',
  'outdoor kitchen': 'Carpentry',
  'sunroom': 'Framing',
  'screened porch': 'Framing',
  'basement': 'Framing',
  'second story': 'Framing',
  'custom home framing': 'Framing',
  'home framing': 'Framing',
  'framing': 'Framing',
  'custom cornice': 'Cornice & Trim',
  'cornice': 'Cornice & Trim',
  'architectural trim': 'Cornice & Trim',
  'crown molding': 'Cornice & Trim',
  'remodeling': 'Carpentry',
  'remodel': 'Carpentry',
  'renovation': 'Carpentry',
  'custom adu': 'Framing',
  'adu': 'Framing',
  'granny flat': 'Framing',
  'casita': 'Framing',
  'tiny home': 'Framing',
  'she shed': 'Carpentry',
  'man cave': 'Carpentry',
  'sauna': 'Carpentry',
  'custom patio': 'Landscaping',
  'patio': 'Landscaping',
  'landscaping': 'Landscaping',
  'custom landscaping': 'Landscaping',
  'add-on': 'Framing',
  'addition': 'Framing',
  'room addition': 'Framing',
  'paint': 'Drywall & Paint',
  'sheetrock': 'Drywall & Paint',
  'drywall': 'Drywall & Paint',
  'electrical': 'Electrical',
  'decks': 'Carpentry',
  'porches': 'Carpentry',
  'pergola': 'Carpentry',
  'garage conversion': 'Framing',
  'pool house': 'Framing',
  'home office': 'Carpentry',
  'guest house': 'Framing',
  'solar': 'Solar',
  'demolition': 'Demolition',
  'demo': 'Demolition',
  'fencing': 'Fencing',
  'fence': 'Fencing',
  'concrete': 'Concrete',
  'flatwork': 'Concrete',
  'plumbing': 'Plumbing',
  'roofing': 'Roofing',
  'siding': 'Siding',
  'windows & doors': 'Windows & Doors',
  'windows and doors': 'Windows & Doors',
  'insulation': 'Insulation',
  'masonry': 'Masonry',
  'flooring': 'Flooring & Tile',
  'flooring & tile': 'Flooring & Tile',
  'tile': 'Flooring & Tile',
  'cabinets': 'Cabinets & Countertops',
  'cabinets & countertops': 'Cabinets & Countertops',
  'countertops': 'Cabinets & Countertops',
  'garage doors': 'Garage Doors',
  'gutters': 'Gutters',
  'hauling': 'Hauling',
  'final clean': 'Final Clean',
  'low voltage': 'Low Voltage',
  'hvac': 'HVAC',
  'air conditioning': 'HVAC',
  'ac': 'HVAC',
  'concrete slab & patio pour': 'Landscaping',
  'backyard structure & room addition': 'Framing',
  'backyard structure': 'Framing',
  'concrete slab': 'Landscaping',
  'backyard studio': 'Framing',
  'backyard office': 'Framing',
  'backyard shed': 'Framing',
};

/** Best-effort trade for a service label, falling back to the message text. */
function inferTrade(service, message) {
  const s = String(service || "").trim().toLowerCase();
  if (!s) return "";
  if (SERVICE_TO_TRADE[s]) return SERVICE_TO_TRADE[s];
  // Match on WORD BOUNDARIES. Plain substring matching lets a short key
  // like "ac" match inside "backyard" (b-ac-kyard) and silently mis-route
  // the trade. Longer keys are tried first so "custom home framing" wins
  // over "framing".
  const byLength = Object.entries(SERVICE_TO_TRADE).sort((a, b) => b[0].length - a[0].length);
  for (const [key, trade] of byLength) {
    if (!key) continue;
    const re = new RegExp(`\\b${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
    if (re.test(s)) return trade;
  }
  const blob = `${s} ${String(message || '')}`.toLowerCase();
  for (const [key, trade] of byLength) {
    if (!key) continue;
    const re = new RegExp(`\\b${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
    if (re.test(blob)) return trade;
  }
  return "";
}

/** Extract a numeric budget from free text like '$80-120k'. */
function parseBudget(text) {
  const s = String(text || '').trim().toLowerCase().replace(/,/g, '');
  if (!s) return null;

  const scale = (n, unit) => {
    let v = parseFloat(n);
    if (!Number.isFinite(v)) return null;
    const u = (unit || '').toLowerCase();
    if (u === 'k') v *= 1000;
    else if (u === 'm') v *= 1000000;
    return v;
  };

  // Range:  <num>[k/m]? ( - | to | ~ ) <num>[k/m]?
  const range = s.match(/([0-9][0-9.]*)\s*([km])?\s*(?:-|–|—|to)\s*\$?\s*([0-9][0-9.]*)\s*([km])?/);
  if (range) {
    let unit = range[2] || range[4] || '';
    const lo = scale(range[1], unit);
    const hi = scale(range[3], unit);
    if (lo !== null && hi !== null) {
      const a = Math.min(lo, hi), b = Math.max(lo, hi);
      return (a + b) / 2;
    }
  }

  // Single amount with an optional currency symbol
  let m = s.match(/\$\s*([0-9][0-9.]*)\s*([km])?/);
  if (m) return scale(m[1], m[2]);
  m = s.match(/\b([0-9][0-9.]*)\s*([km])\b/);
  if (m) return scale(m[1], m[2]);
  m = s.match(/\b([0-9]{4,})\b/);
  if (m) return scale(m[1], '');
  return null;
}

/**
 * Persist the inquiry to the local lead database (demand_leads table) via
 * the Cloudflare Tunnel, so an ADU inquiry becomes a real pipeline record
 * with service/trade/listing attribution — not just an email.
 *
 * Never throws: a storage outage must not lose the lead, because the email
 * notification still goes out. Returns {id} or {error}.
 */
async function persistDemandLead(env, fields) {
  const base = String((env && env.LEADS_API_URL) || "").replace(/\/+$/, "");
  const secret = env && env.LEADS_API_SECRET;
  if (!base || !secret) {
    return { error: "LEADS_API_URL / LEADS_API_SECRET not configured" };
  }
  try {
    const res = await fetch(`${base}/api/network/records`, {
      method: "POST",
      headers: {
        "X-Leads-Secret": secret,
        "content-type": "application/json",
      },
      body: JSON.stringify({ table: "DemandLeads", fields }),
    });
    if (!res.ok) {
      const body = await res.text();
      const safe = secret ? body.split(secret).join("[redacted]") : body;
      return { error: `store responded ${res.status}: ${String(safe).slice(0, 200)}` };
    }
    const rec = await res.json();
    return { id: rec && rec.id };
  } catch (e) {
    return { error: `store network error: ${e.message}` };
  }
}

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });

const escapeHtml = (s = "") =>
  String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

export async function onRequestPost({ request, env }) {
  // CORS preflight
  if (request.method !== "POST") return json({ error: "Method Not Allowed" }, 405);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }

  // Required fields
  const { name, phone, email, zip, project_type, timeline, message } = body || {};
  if (!name || !phone || !email || !zip || !project_type || !timeline) {
    return json({ error: "Missing required fields" }, 400);
  }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return json({ error: "Invalid email" }, 400);
  }

  // Attribution — which listing produced this inquiry, plus what they want.
  const service     = String(body.service || "Custom ADU").trim();
  const budget      = String(body.budget || "").trim();
  const listingId   = String(body.listing_id || body.listingId || "").trim();
  const listingUrl  = String(body.listing_url || body.listingUrl || "").trim();
  const listingTitle= String(body.listing_title || body.listingTitle || "").trim();
  const listingSource = String(body.listing_source || body.listingSource || "").trim();

  // Defensive: env vars from CF UI sometimes include stray whitespace / newlines
  const FROM = (env && env.LEAD_FROM ? String(env.LEAD_FROM) : FROM_DEFAULT).replace(/\s+/g, " ").trim();
  const TO   = (env && env.LEAD_TO   ? String(env.LEAD_TO)   : TO_DEFAULT  ).replace(/\s+/g, " ").trim();
  const RESEND = env && env.RESEND_API_KEY;

  if (!RESEND) {
    return json({ error: "Email service not configured" }, 503);
  }

  const safeName    = escapeHtml(name);
  const safePhone   = escapeHtml(phone);
  const safeEmail   = escapeHtml(email);
  const safeZip     = escapeHtml(zip);
  const safeType    = escapeHtml(project_type);
  const safeTime    = escapeHtml(timeline);
  const safeMessage = escapeHtml(message || "(none)");

  const submittedAt = new Date().toISOString();

  // ─── 0. Persist to the lead database (source of truth) ──────────────
  // Done BEFORE the email so a mail outage can't lose the record. A
  // persistence failure is logged and the email still goes out.
  const trade = inferTrade(service, project_type);
  const demandResult = await persistDemandLead(env, {
    Name: name,
    Phone: phone,
    Email: email,
    Service: service,
    Trade: trade,
    Project: `${project_type}${message ? ` — ${message}` : ""}`,
    Budget: budget,
    "Budget Number": parseBudget(budget),
    Location: "",
    ZIP: zip,
    Timeline: timeline,
    Language: "en",
    Source: listingSource || (listingId ? "Marketplace" : "Site"),
    "Source Listing ID": listingId,
    "Source Listing URL": listingUrl,
    "Source Listing Title": listingTitle,
    Status: "New",
    "Next Action": "Reply within 24h",
  });
  if (demandResult.error) {
    console.warn(`Demand lead persistence failed (email will still be sent): ${demandResult.error}`);
  }

  // ----- Email to business owner -----
  const ownerSubject = `New ADU lead · ${safeName} · ${safeZip}`;
  const ownerHtml = `
<!doctype html>
<html><body style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#101827;line-height:1.55;">
  <div style="max-width:560px;margin:0 auto;padding:24px;background:#faf7f3;">
    <div style="background:#fff;border:1px solid #e3dccd;border-radius:10px;padding:24px;">
      <div style="font-size:13px;letter-spacing:.1em;text-transform:uppercase;color:#c97b3f;font-weight:700;margin-bottom:8px;">New Lead</div>
      <h2 style="margin:0 0 16px;color:#0f2540;font-size:22px;">${safeName}</h2>
      <table style="width:100%;border-collapse:collapse;font-size:15px;">
        <tr><td style="padding:8px 0;color:#5b6573;width:140px;">Phone</td><td style="padding:8px 0;"><a href="tel:${safePhone.replace(/[^\d+]/g,'')}" style="color:#a55d28;font-weight:600;">${safePhone}</a></td></tr>
        <tr><td style="padding:8px 0;color:#5b6573;">Email</td><td style="padding:8px 0;"><a href="mailto:${safeEmail}" style="color:#a55d28;font-weight:600;">${safeEmail}</a></td></tr>
        <tr><td style="padding:8px 0;color:#5b6573;">ZIP code</td><td style="padding:8px 0;">${safeZip}</td></tr>
        <tr><td style="padding:8px 0;color:#5b6573;">Project type</td><td style="padding:8px 0;">${safeType}</td></tr>
        <tr><td style="padding:8px 0;color:#5b6573;">Timeline</td><td style="padding:8px 0;">${safeTime}</td></tr>
        <tr><td style="padding:8px 0;color:#5b6573;">Service</td><td style="padding:8px 0;">${escapeHtml(service)}${trade ? ` <span style="color:#5b6573;">(trade: ${escapeHtml(trade)})</span>` : ""}</td></tr>
        <tr><td style="padding:8px 0;color:#5b6573;">Budget</td><td style="padding:8px 0;">${escapeHtml(budget) || "-"}</td></tr>
        <tr><td style="padding:8px 0;color:#5b6573;">Source</td><td style="padding:8px 0;">${escapeHtml(listingSource || (listingId ? "Marketplace" : "Site"))}${listingTitle ? ` — ${escapeHtml(listingTitle)}` : ""}</td></tr>
        <tr><td style="padding:8px 0;color:#5b6573;vertical-align:top;">Notes</td><td style="padding:8px 0;">${safeMessage}</td></tr>
        <tr><td style="padding:8px 0;color:#5b6573;">Submitted</td><td style="padding:8px 0;">${submittedAt}</td></tr>
      </table>
      <div style="margin-top:24px;padding-top:16px;border-top:1px solid #e3dccd;font-size:13px;color:#5b6573;">
        Reply directly to this email to contact the lead.
      </div>
    </div>
  </div>
</body></html>`.trim();

  const ownerText = `New ADU lead

Name:     ${name}
Phone:    ${phone}
Email:    ${email}
ZIP:      ${zip}
Project:  ${project_type}
Timeline: ${timeline}
Service:  ${service}${trade ? ` (trade: ${trade})` : ""}
Budget:   ${budget || "-"}
Source:   ${listingSource || (listingId ? "Marketplace" : "Site")}${listingTitle ? ` — ${listingTitle}` : ""}
Notes:    ${message || "(none)"}

Submitted ${submittedAt}`;

  // ----- Confirmation to visitor -----
  const visitorSubject = `We got your ADU estimate request — My Custom ADU`;
  const visitorHtml = `
<!doctype html>
<html><body style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#101827;line-height:1.55;">
  <div style="max-width:560px;margin:0 auto;padding:24px;background:#faf7f3;">
    <div style="background:#fff;border:1px solid #e3dccd;border-radius:10px;padding:32px 28px;">
      <div style="font-size:13px;letter-spacing:.1em;text-transform:uppercase;color:#c97b3f;font-weight:700;margin-bottom:8px;">Estimate Request Received</div>
      <h2 style="margin:0 0 16px;color:#0f2540;font-size:24px;">Thanks, ${safeName}!</h2>
      <p>We got your request for a ${safeType.toLowerCase()} in the ${safeZip} area. We'll be in touch within 24 hours to schedule your free site visit.</p>
      <p style="margin-top:20px;">In the meantime, here's what to expect:</p>
      <ol style="padding-left:20px;color:#1a2533;">
        <li style="margin-bottom:8px;">A short call to confirm your goals and timeline</li>
        <li style="margin-bottom:8px;">A free in-person site visit at your lot</li>
        <li style="margin-bottom:8px;">A transparent written estimate — no pressure</li>
      </ol>
      <div style="margin-top:24px;padding:20px;background:#0f2540;color:#fff;border-radius:8px;">
        <strong style="display:block;margin-bottom:4px;color:#f0c39a;font-size:13px;letter-spacing:.1em;text-transform:uppercase;">Questions before we reach you?</strong>
        Call or text: <a href="tel:+17137036355" style="color:#fff;font-weight:700;">(713) 703-6355</a><br/>
        Email: <a href="mailto:hello@my-custom-adu.com" style="color:#fff;font-weight:700;">hello@my-custom-adu.com</a>
      </div>
      <p style="margin-top:24px;font-size:13px;color:#5b6573;">— The My Custom ADU team · Houston, TX</p>
    </div>
  </div>
</body></html>`.trim();

  const visitorText = `Thanks, ${name}!

We got your ADU estimate request and we'll reach out within 24 hours to schedule your free site visit.

Project: ${project_type}
ZIP: ${zip}

Questions before then? Call or text (713) 703-6355 or email hello@my-custom-adu.com.

— The My Custom ADU team
Houston, TX`;

  // ----- Send both emails via Resend -----
  try {
    const send = (payload) =>
      fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${RESEND}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      }).then(async (r) => {
        if (!r.ok) {
          const text = await r.text();
          throw new Error(`Resend ${r.status}: ${text}`);
        }
        return r.json();
      });

    // The OWNER notification is the one that matters - it is what gets
    // the lead in front of the business. The visitor's courtesy copy is
    // a nice-to-have.
    //
    // They must not be one Promise.all. The visitor copy goes to
    // whatever address the visitor typed, and Resend rejects some
    // perfectly legitimate addresses (on the free tier, example.com
    // and other reserved domains are refused with a 422). When that
    // happened the whole request failed with a 502 - the visitor saw
    // an error, and the owner's notification went down with it, even
    // though the lead was already persisted.
    //
    // So: the owner email decides success or failure; the visitor copy
    // is sent independently and a failure there is logged, not fatal.
    let ownerErr = null;
    try {
      await send({
        from: FROM,
        to: [TO],
        reply_to: email,
        subject: ownerSubject,
        html: ownerHtml,
        text: ownerText,
      });
    } catch (e) {
      ownerErr = e;
    }

    let visitorErr = null;
    try {
      await send({
        from: FROM,
        to: [email],
        subject: visitorSubject,
        html: visitorHtml,
        text: visitorText,
      });
    } catch (e) {
      // Not fatal: the lead is persisted and the owner has been
      // notified. Record why, so it is diagnosable later.
      visitorErr = e;
      console.warn(`Visitor confirmation email failed (lead still saved and owner notified): ${String(e && e.message || e)}`);
    }

    if (ownerErr) {
      return json({ error: "Failed to send email", detail: String(ownerErr.message || ownerErr) }, 502);
    }

    return json({
      ok: true,
      persisted: !demandResult.error,
      demand_id: demandResult.id || null,
      ...(visitorErr ? { visitor_copy_failed: true } : {}),
    });
  } catch (err) {
    return json({ error: "Failed to send email", detail: String(err.message || err) }, 502);
  }
}

export async function onRequestGet() {
  return json({ ok: true, hint: "POST JSON to submit a lead." });
}