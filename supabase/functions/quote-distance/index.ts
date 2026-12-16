// ------------------------------------------------------------------
// Maison Moments — afstand tot het feestadres (vogelvlucht)
//
// POST { "address": "Kerkstraat 1, 9000 Gent" }
//  -> { "km": 12.4, "zone": "free" | "extra" | "out", "surcharge": 0 }
//
// Het vertrekpunt staat enkel als geheim in Supabase (ORIGIN_LAT/ORIGIN_LNG)
// en wordt nooit teruggestuurd. Adressen worden omgezet via de Vlaamse
// geolocatiedienst (Vlaanderen + Brussel), met Photon (OpenStreetMap) als
// terugval voor de rest; vraag niet per toetsaanslag op (de website vraagt pas
// na het invullen van het adres).
//
// Geheimen: ORIGIN_LAT, ORIGIN_LNG, ALLOWED_ORIGINS (komma-gescheiden),
//           SUPABASE_URL en SUPABASE_ANON_KEY (automatisch aanwezig).
// ------------------------------------------------------------------

const allowed = (Deno.env.get("ALLOWED_ORIGINS") ?? "").split(",").map(s => s.trim()).filter(Boolean);

function cors(origin: string | null) {
  const ok = origin && allowed.includes(origin);
  return {
    "Access-Control-Allow-Origin": ok ? origin : allowed[0] ?? "",
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

function json(body: unknown, status: number, origin: string | null) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors(origin), "Content-Type": "application/json" } });
}

// afstand in km tussen twee punten op aarde
function haversine(lat1: number, lon1: number, lat2: number, lon2: number) {
  const rad = (d: number) => (d * Math.PI) / 180;
  const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(a));
}

const USER_AGENT = "MaisonMoments-reservaties/1.0 (info@maisonmoments.be)";

type Point = { lat: number; lon: number };

// 1) Officiële geolocatiedienst van de Vlaamse overheid (adressenregister):
//    gratis, geen sleutel, dekt Vlaanderen en Brussel.
async function geocodeVlaanderen(address: string): Promise<Point | null> {
  const q = new URLSearchParams({ q: address, c: "1" });
  const res = await fetch(`https://geo.api.vlaanderen.be/geolocation/v4/Location?${q}`, { headers: { "User-Agent": USER_AGENT } });
  if (!res.ok) throw new Error(`Geolocation Vlaanderen ${res.status}`);
  const loc = (await res.json()).LocationResult?.[0]?.Location;
  if (!loc || !Number.isFinite(loc.Lat_WGS84) || !Number.isFinite(loc.Lon_WGS84)) return null;
  return { lat: Number(loc.Lat_WGS84), lon: Number(loc.Lon_WGS84) };
}

// 2) Terugval voor de rest van België: Photon (OpenStreetMap-gegevens).
//    Let op: Photon en Nominatim blokkeren de servers van Supabase vaak (403).
async function geocodePhoton(address: string): Promise<Point | null> {
  const q = new URLSearchParams({ q: address, limit: "1", bbox: "2.5,49.45,6.45,51.55" });
  const res = await fetch(`https://photon.komoot.io/api/?${q}`, { headers: { "User-Agent": USER_AGENT } });
  if (!res.ok) throw new Error(`Photon ${res.status}`);
  const feature = (await res.json()).features?.find((f: any) => f.properties?.countrycode === "BE");
  if (!feature) return null;
  const [lon, lat] = feature.geometry.coordinates;
  return { lat: Number(lat), lon: Number(lon) };
}

// Adres -> coördinaten. Geeft null als geen enkele dienst het adres vindt.
// Gooit enkel een fout als de Vlaamse dienst faalt én Photon ook.
async function geocode(address: string): Promise<Point | null> {
  let vlError: unknown = null;
  try {
    const point = await geocodeVlaanderen(address);
    if (point) return point;
  } catch (err) {
    vlError = err;
    console.error(err);
  }
  try {
    return await geocodePhoton(address);
  } catch (err) {
    console.error(err);
    if (vlError) throw err;  // beide diensten onbereikbaar
    return null;             // Vlaanderen vond niets, Photon geblokkeerd: behandel als niet gevonden
  }
}

async function settings() {
  const url = `${Deno.env.get("SUPABASE_URL")}/rest/v1/booking_settings?id=eq.1&select=free_km,max_km,distance_surcharge`;
  const key = Deno.env.get("SUPABASE_ANON_KEY")!;
  const res = await fetch(url, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
  const rows = res.ok ? await res.json() : [];
  return rows[0] ?? { free_km: 15, max_km: 30, distance_surcharge: 15 };
}

Deno.serve(async (req) => {
  const origin = req.headers.get("Origin");
  if (req.method === "OPTIONS") return new Response(null, { headers: cors(origin) });
  if (req.method !== "POST") return json({ error: "Methode niet toegestaan" }, 405, origin);
  if (allowed.length && (!origin || !allowed.includes(origin))) return json({ error: "Niet toegestaan" }, 403, origin);

  let address = "";
  try {
    address = String((await req.json()).address ?? "").trim();
  } catch {
    return json({ error: "Ongeldige aanvraag" }, 400, origin);
  }
  if (address.length < 5 || address.length > 300) return json({ error: "Ongeldig adres" }, 400, origin);

  const originLat = Number(Deno.env.get("ORIGIN_LAT"));
  const originLng = Number(Deno.env.get("ORIGIN_LNG"));
  if (!Number.isFinite(originLat) || !Number.isFinite(originLng)) {
    console.error("ORIGIN_LAT/ORIGIN_LNG ontbreken");
    return json({ error: "Afstand kan nu niet berekend worden" }, 500, origin);
  }

  try {
    const point = await geocode(address);
    if (!point) return json({ found: false }, 200, origin);

    const km = Math.round(haversine(originLat, originLng, point.lat, point.lon) * 10) / 10;
    const s = await settings();
    const zone = km <= s.free_km ? "free" : km <= s.max_km ? "extra" : "out";
    return json({ found: true, km, zone, surcharge: zone === "extra" ? Number(s.distance_surcharge) : 0 }, 200, origin);
  } catch (err) {
    console.error(err);
    return json({ error: "Afstand kan nu niet berekend worden" }, 502, origin);
  }
});
