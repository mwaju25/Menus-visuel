import express from 'express';
import multer from 'multer';
import OpenAI from 'openai';
import dotenv from 'dotenv';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

dotenv.config();
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT || 3000);
const TZ = process.env.TIMEZONE || 'Europe/Brussels';
const STORAGE = path.resolve(process.env.STORAGE_DIR || path.join(ROOT, 'storage'));
const DATA = path.join(STORAGE, 'data');
const IMAGES = path.join(STORAGE, 'generated');
const MENU_FILE = path.join(DATA, 'menus.json');
const openai = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null;

await fs.mkdir(DATA, { recursive: true });
await fs.mkdir(IMAGES, { recursive: true });

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];
    if (!allowed.includes(file.mimetype)) return cb(new Error('Format accepté : PDF, JPG, PNG ou WEBP.'));
    cb(null, true);
  }
});

app.disable('x-powered-by');
app.use(express.static(path.join(ROOT, 'public'), { etag: true, maxAge: '5m', index: false }));
app.get('/', (_req, res) => res.sendFile(path.join(ROOT, 'public', 'menu-visuel.html')));
app.get('/menu-visuel.html', (_req, res) => res.sendFile(path.join(ROOT, 'public', 'menu-visuel.html')));
app.use('/generated', express.static(IMAGES, { maxAge: '30d', immutable: true }));

function todayKey() {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}
function labelDate(key) {
  const [y, m, d] = key.split('-').map(Number);
  return new Intl.DateTimeFormat('fr-BE', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(Date.UTC(y, m - 1, d, 12)));
}
async function readDb() {
  try { return JSON.parse(await fs.readFile(MENU_FILE, 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') console.error(e); return { menus: {}, uploadedAt: null, sourceName: null, warnings: [] }; }
}
async function writeDb(db) {
  const tmp = `${MENU_FILE}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(db, null, 2), 'utf8');
  await fs.rename(tmp, MENU_FILE);
}
function extractJson(s) {
  const clean = s.replace(/```json|```/gi, '').trim();
  const a = clean.indexOf('{'), b = clean.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error('La lecture du menu n’a pas produit de données structurées.');
  return JSON.parse(clean.slice(a, b + 1));
}
function isUnknownDish(menu) {
  return menu?.isUnknownSpecial === true || (/^(plat du jour|menu du jour)$/i.test((menu?.special || '').trim()) && !(menu?.plat || []).length);
}
function descriptionOf(menu) { return Array.isArray(menu?.plat) ? menu.plat.filter(Boolean).join(', ') : ''; }
function adminOnly(req, res, next) {
  const expected = process.env.ADMIN_PASSWORD || '';
  const supplied = req.get('x-admin-password') || '';
  if (!expected) return res.status(503).json({ error: 'Le mot de passe administrateur n’est pas encore configuré sur le serveur.' });
  const a = Buffer.from(supplied), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'Mot de passe administrateur incorrect.' });
  next();
}

app.get('/api/status', async (_req, res) => {
  const db = await readDb();
  res.json({ configured: Boolean(openai && process.env.ADMIN_PASSWORD), hasMenus: Object.keys(db.menus || {}).length > 0, uploadedAt: db.uploadedAt, sourceName: db.sourceName });
});

app.post('/api/upload-menu', adminOnly, upload.single('menu'), async (req, res) => {
  try {
    if (!openai) return res.status(503).json({ error: 'La clé OPENAI_API_KEY manque dans les variables du serveur.' });
    if (!req.file) return res.status(400).json({ error: 'Sélectionne un PDF ou une image de menu.' });
    let content;
    if (req.file.mimetype === 'application/pdf') {
      const uploaded = await openai.files.create({ file: new File([req.file.buffer], req.file.originalname, { type: req.file.mimetype }), purpose: 'user_data' });
      content = [{ type: 'input_file', file_id: uploaded.id }];
    } else {
      content = [{ type: 'input_image', image_url: `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`, detail: 'high' }];
    }
    const instructions = `Tu lis un menu de cantine scolaire belge. Extrais les dates et les repas. Réponds uniquement en JSON valide :
{"menus":{"YYYY-MM-DD":{"plat":["description complète du plat et de ses accompagnements"],"special":"","isUnknownSpecial":false}},"warnings":[]}
Règles : une entrée par date présente; conserve exactement les dates, les plats et accompagnements; ne déduis jamais une date manquante. Pour « Plat du jour » sans précision, renvoie plat:[], special:"Plat du jour", isUnknownSpecial:true. Pour congé/fermeture, renvoie plat:[], special avec la mention exacte, isUnknownSpecial:false. N'invente jamais un plat. Si année/date/ligne illisible ou ambiguë, ajoute un avertissement plutôt que de deviner. Les entrées, desserts et produits laitiers ne sont pas nécessaires pour cette page : concentre-toi sur le plat principal et ses accompagnements.`;
    const response = await openai.responses.create({ model: process.env.TEXT_MODEL || 'gpt-6.3-astra', input: [{ role: 'user', content: [...content, { type: 'input_text', text: instructions }] }] });
    const parsed = extractJson(response.output_text || '');
    if (!parsed.menus || typeof parsed.menus !== 'object') throw new Error('Aucun menu daté n’a été détecté.');
    const validated = {};
    for (const [date, m] of Object.entries(parsed.menus)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !m || typeof m !== 'object') continue;
      validated[date] = { plat: Array.isArray(m.plat) ? m.plat.map(String).filter(Boolean) : [], special: String(m.special || ''), isUnknownSpecial: Boolean(m.isUnknownSpecial) };
    }
    if (!Object.keys(validated).length) throw new Error('Aucune date exploitable n’a été trouvée. Vérifie le document.');
    const db = await readDb();
    db.menus = { ...(db.menus || {}), ...validated };
    db.uploadedAt = new Date().toISOString();
    db.sourceName = path.basename(req.file.originalname);
    db.warnings = Array.isArray(parsed.warnings) ? parsed.warnings.map(String) : [];
    await writeDb(db);
    res.json({ ok: true, count: Object.keys(validated).length, dates: Object.keys(validated).sort(), warnings: db.warnings });
  } catch (e) {
    console.error('Import menu:', e);
    res.status(500).json({ error: e.message || 'Erreur pendant la lecture du menu.' });
  }
});

async function getOrCreateImage(date, menu) {
  const unknown = isUnknownDish(menu);
  const desc = descriptionOf(menu);
  const kind = unknown ? 'cloche' : 'plat';
  const hash = crypto.createHash('sha256').update(`${date}|${kind}|${desc}`).digest('hex').slice(0, 18);
  const filename = `${date}-${hash}.png`;
  const filepath = path.join(IMAGES, filename);
  try { await fs.access(filepath); return `/generated/${filename}`; } catch {}
  if (!openai) throw new Error('La clé API OpenAI n’est pas configurée.');
  const prompt = unknown
    ? `Photographie culinaire photoréaliste, format paysage 16:9. Sur une table rustique chaleureuse de restaurant scolaire, une grande assiette blanche parfaitement centrée et bien visible, entièrement recouverte par une cloche de service argentée brillante (cloche fermée, on ne voit absolument pas le plat). Cadrage rapproché, assiette et cloche occupant environ 80 à 85 % de l'image. Arrière-plan doux en bois et tableau noir, lumière naturelle chaude, élégante photographie de restaurant. Aucun aliment visible, aucun texte, aucune lettre, aucun logo, aucune personne, aucun autre plat.`
    : `Photographie culinaire photoréaliste, format paysage 16:9. Montrer un seul repas servi dans une grande assiette blanche, correspondant fidèlement à ce plat : ${desc}. La nourriture et l'assiette doivent occuper environ 85 à 90 % de l'image. Cadrage rapproché, vue légèrement plongeante à 35 degrés, aliments nets et appétissants, portions réalistes de cantine scolaire, ingrédients et accompagnements fidèles à la description. Fond discret et flou de table en bois et ambiance de restaurant chaleureux, lumière naturelle douce. Ne pas ajouter d'ingrédients spécifiques absents de la description. Aucun texte, aucune lettre, aucun logo, aucune personne, aucun emballage, aucun autre plat. Vraie photographie culinaire, pas illustration, pas dessin, pas rendu 3D.`;
  const generated = await openai.images.generate({ model: process.env.IMAGE_MODEL || 'gpt-image-2.5-flare', prompt, size: '1536x864', quality: 'medium', output_format: 'png' });
  const b64 = generated.data?.[0]?.b64_json;
  if (!b64) throw new Error('L’API image n’a pas renvoyé de fichier image.');
  await fs.writeFile(filepath, Buffer.from(b64, 'base64'));
  return `/generated/${filename}`;
}

app.get('/api/today', async (_req, res) => {
  try {
    const date = todayKey();
    const db = await readDb();
    const menu = db.menus?.[date] || null;
    if (!menu) return res.json({ date, dateLabel: labelDate(date), imageUrl: null, state: 'missing', message: 'Aucun menu enregistré pour aujourd’hui.' });
    if (menu.special && !isUnknownDish(menu)) return res.json({ date, dateLabel: labelDate(date), imageUrl: null, state: 'closed', message: menu.special });
    const imageUrl = await getOrCreateImage(date, menu);
    res.json({ date, dateLabel: labelDate(date), imageUrl, state: isUnknownDish(menu) ? 'cloche' : 'dish' });
  } catch (e) {
    console.error('Photo du jour:', e);
    res.status(500).json({ error: 'Impossible de préparer le visuel du jour : ' + e.message });
  }
});
app.get('/api/menu-dates', async (_req, res) => { const db = await readDb(); res.json({ dates: Object.keys(db.menus || {}).sort(), uploadedAt: db.uploadedAt, sourceName: db.sourceName }); });
app.use((err, _req, res, _next) => res.status(err instanceof multer.MulterError ? 400 : 400).json({ error: err.message || 'Requête incorrecte.' }));
app.listen(PORT, () => console.log(`Menus-visuel prêt sur le port ${PORT} (${TZ})`));
