// Sincroniza el catálogo de Mercadona con Supabase. Sin dependencias (Node 20+).
//
// Variables de entorno:
//   SUPABASE_URL          https://xxxx.supabase.co
//   SUPABASE_SERVICE_KEY  clave service_role / secret (NUNCA en el HTML)
//   MERCADONA_WH          almacén de vuestra zona (por defecto mad1). Otros: bcn1, vlc1, vlc2, svq1, alc1
//   DRY=1                 no escribe en Supabase: solo descarga y muestra un resumen
//   MAX_CATS=3            (opcional) limita nº de subcategorías, para probar rápido
//
// Uso personal y con pocas peticiones: API interna sin documentar de tienda.mercadona.es.

const BASE = process.env.MERCADONA_BASE || 'https://tienda.mercadona.es/api';
const WH = process.env.MERCADONA_WH || 'mad1';
const DRY = process.env.DRY === '1';
const MAX_CATS = Number(process.env.MAX_CATS || 0);
const SB_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SB_KEY = process.env.SUPABASE_SERVICE_KEY || '';
const sleep = ms => new Promise(r => setTimeout(r, ms));

if (!DRY && (!SB_URL || !SB_KEY)) {
  console.error('Faltan SUPABASE_URL y/o SUPABASE_SERVICE_KEY (o usa DRY=1).');
  process.exit(1);
}

async function getJson(path, tries = 4) {
  const url = `${BASE}${path}${path.includes('?') ? '&' : '?'}lang=es&wh=${WH}`;
  for (let i = 1; i <= tries; i++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'casa2-personal-sync/1.0', Accept: 'application/json' } });
      if (res.ok) return await res.json();
      if (res.status === 404) return null;                       // categoría que ya no existe
      if (res.status === 403 || res.status === 429) console.warn(`  HTTP ${res.status} en ${path}, reintento ${i}/${tries}`);
      else console.warn(`  HTTP ${res.status} en ${path}`);
    } catch (e) { console.warn(`  Error de red en ${path}: ${e.message}`); }
    await sleep(2000 * i);
  }
  throw new Error(`No se pudo leer ${path}. ¿Bloqueo de IP? Prueba a ejecutarlo desde tu ordenador.`);
}

const num = v => { const n = parseFloat(String(v ?? '').replace(',', '.')); return Number.isFinite(n) ? n : null; };

async function main() {
  console.log(`Almacén ${WH}${DRY ? ' (DRY: no se escribe nada)' : ''}`);
  const root = await getJson('/categories/');
  const top = root?.results ?? [];
  if (!top.length) throw new Error('Respuesta de /categories/ vacía o con otro formato.');

  // Lista plana de subcategorías (nivel 2), que son las que devuelven productos
  let subs = top.flatMap(t => (t.categories ?? []).map(c => ({ id: c.id, name: c.name, parent: t.name })));
  if (MAX_CATS) subs = subs.slice(0, MAX_CATS);
  console.log(`${top.length} secciones, ${subs.length} subcategorías a leer`);

  const products = new Map();
  let n = 0;
  for (const s of subs) {
    const data = await getJson(`/categories/${s.id}/`);
    n++;
    for (const group of data?.categories ?? []) {
      for (const p of group.products ?? []) {
        const pi = p.price_instructions ?? {};
        const price = num(pi.unit_price);
        if (price === null || p.published === false) continue;
        products.set(String(p.id), {
          id: String(p.id),
          name: p.display_name || p.name || String(p.id),
          packaging: p.packaging ?? null,
          price,
          unit_price: num(pi.reference_price),
          unit_format: pi.reference_format ?? null,
          category: s.parent,
          subcategory: group.name ?? s.name,
          thumbnail: p.thumbnail ?? null,
          updated_at: new Date().toISOString(),
        });
      }
    }
    if (n % 10 === 0) console.log(`  ${n}/${subs.length} subcategorías, ${products.size} productos`);
    await sleep(400);                                            // sin prisa: es una web ajena
  }

  const rows = [...products.values()];
  console.log(`Total: ${rows.length} productos distintos`);
  if (!rows.length) throw new Error('0 productos: el formato de la API puede haber cambiado.');
  console.log('Ejemplo:', JSON.stringify(rows[0]));
  if (DRY) return;

  const today = new Date().toISOString().slice(0, 10);
  await upsert('catalog_products', rows, 'id');
  await upsert('price_history', rows.map(r => ({ product_id: r.id, price: r.price, seen_on: today })), 'product_id,seen_on');
  console.log('Hecho.');
}

async function upsert(table, rows, conflict) {
  const headers = {
    apikey: SB_KEY, 'Content-Type': 'application/json',
    Prefer: 'resolution=merge-duplicates,return=minimal',
  };
  if (SB_KEY.startsWith('eyJ')) headers.Authorization = `Bearer ${SB_KEY}`;   // claves antiguas (JWT)
  for (let i = 0; i < rows.length; i += 500) {
    const res = await fetch(`${SB_URL}/rest/v1/${table}?on_conflict=${conflict}`, {
      method: 'POST', headers, body: JSON.stringify(rows.slice(i, i + 500)),
    });
    if (!res.ok) throw new Error(`Supabase ${table}: HTTP ${res.status} ${await res.text()}`);
  }
  console.log(`  ${table}: ${rows.length} filas`);
}

main().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
