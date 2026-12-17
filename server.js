import express from "express";
import multer from "multer";
import OpenAI from "openai";
import dotenv from "dotenv";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

dotenv.config();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT || 3000);
const TZ = process.env.TIMEZONE || "Europe/Brussels";
const STORAGE_DIR = path.resolve(process.env.STORAGE_DIR || path.join(__dirname, "storage"));
const DATA_DIR = path.join(STORAGE_DIR, "data");
const GENERATED_DIR = path.join(STORAGE_DIR, "generated");
const MENU_FILE = path.join(DATA_DIR, "menus.json");
const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

await fs.mkdir(DATA_DIR, { recursive: true });
await fs.mkdir(GENERATED_DIR, { recursive: true });

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = ["application/pdf", "image/jpeg", "image/png", "image/webp"];
    if (!allowed.includes(file.mimetype)) return cb(new Error("Format accepté : PDF, JPG, PNG ou WEBP."));
    cb(null, true);
  }
});

app.disable("x-powered-by");
app.use(express.static(path.join(__dirname, "public"), { etag: true, maxAge: "5m" }));
app.use("/generated", express.static(GENERATED_DIR, { maxAge: "7d", immutable: true }));

function getTodayKey() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date());
  const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

function dateLabel(key) {
  const [y, m, d] = key.split("-").map(Number);
  return new Intl.DateTimeFormat("fr-BE", {
    timeZone: TZ, weekday: "long", day: "numeric", month: "long", year: "numeric"
  }).format(new Date(Date.UTC(y, m - 1, d, 12)));
}

async function readMenus() {
  try { return JSON.parse(await fs.readFile(MENU_FILE, "utf8")); }
  catch (error) {
    if (error.code !== "ENOENT") console.error("Lecture menus.json :", error);
    return { menus: {}, uploadedAt: null, sourceName: null, warnings: [] };
  }
}

async function writeMenus(data) {
  const temp = `${MENU_FILE}.tmp`;
  await fs.writeFile(temp, JSON.stringify(data, null, 2), "utf8");
  await fs.rename(temp, MENU_FILE);
}

function safeJson(text) {
  const cleaned = text.replace(/```json|```/gi, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end < 0) throw new Error("Le modèle n'a pas renvoyé de données structurées.");
  return JSON.parse(cleaned.slice(start, end + 1));
}

function requireAdmin(req, res, next) {
  const expected = process.env.ADMIN_PASSWORD;
  if (!expected) return res.status(503).json({ error: "ADMIN_PASSWORD n'est pas configuré sur le serveur." });
  const provided = req.get("x-admin-password") || "";
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: "Mot de passe incorrect." });
  }
  next();
}

function menuHasOnlyUnknownSpecial(menu) {
  return menu?.isUnknownSpecial === true || (
    /^(plat du jour|menu du jour)$/i.test((menu?.special || "").trim()) && !(menu?.plat || []).length
  );
}

function menuDescription(menu) {
  return Array.isArray(menu?.plat) ? menu.plat.filter(Boolean).join(", ") : "";
}

app.get("/api/status", async (_req, res) => {
  const db = await readMenus();
  res.json({
    configured: Boolean(process.env.OPENAI_API_KEY && process.env.ADMIN_PASSWORD),
    hasMenus: Object.keys(db.menus || {}).length > 0,
    uploadedAt: db.uploadedAt,
    sourceName: db.sourceName
  });
});

app.post("/api/upload-menu", requireAdmin, upload.single("menu"), async (req, res) => {
  try {
    if (!process.env.OPENAI_API_KEY) return res.status(503).json({ error: "La clé OPENAI_API_KEY n'est pas configurée." });
    if (!req.file) return res.status(400).json({ error: "Choisis d'abord un fichier PDF ou une image." });

    let documentContent;
    if (req.file.mimetype === "application/pdf") {
      const uploaded = await client.files.create({
        file: new File([req.file.buffer], req.file.originalname, { type: req.file.mimetype }),
        purpose: "user_data"
      });
      documentContent = [{ type: "input_file", file_id: uploaded.id }];
    } else {
      const dataUrl = `data:${req.file.mimetype};base64,${req.file.buffer.toString("base64")}`;
      documentContent = [{ type: "input_image", image_url: dataUrl, detail: "high" }];
    }

    const prompt = `Tu lis un menu de cantine scolaire belge couvrant une ou plusieurs semaines.
Extrais TOUS les menus avec leurs dates exactes. Réponds uniquement en JSON valide sous la forme :
{"menus":{"YYYY-MM-DD":{"entree":"texte ou chaîne vide","plat":["élément 1","élément 2"],"dessert":"texte ou chaîne vide","laitier":"texte ou chaîne vide","special":"texte ou chaîne vide","isUnknownSpecial":false}},"warnings":[]}
Règles impératives :
- Une clé par date réellement présente dans le document. Ne crée aucune date ni aucun repas.
- Recopie fidèlement les intitulés, accents, accompagnements et mentions végétariennes.
- Si la ligne indique seulement « Plat du jour », « menu du jour » ou équivalent sans description, mets special:"Plat du jour", isUnknownSpecial:true et plat: []. Aucune photo ne devra être inventée pour ce cas.
- Si c'est un congé, fermeture ou absence de menu, utilise special avec la mention exacte et isUnknownSpecial:false.
- Les éléments du plat doivent être dans l'ordre et inclure les accompagnements.
- N'invente jamais les entrées, plats, desserts ou dates.
- Si l'année est absente, déduis-la seulement si elle est explicitement déterminable du document; sinon ajoute un avertissement précis dans warnings.
- Si une date ou une ligne est illisible ou ambiguë, ajoute un avertissement au lieu de deviner.`;

    const response = await client.responses.create({
      model: process.env.TEXT_MODEL || "gpt-6.3-astra",
      input: [{ role: "user", content: [...documentContent, { type: "input_text", text: prompt }] }]
    });
    const parsed = safeJson(response.output_text || "");
    if (!parsed.menus || typeof parsed.menus !== "object") throw new Error("Aucun menu daté n'a été détecté.");

    const validated = {};
    for (const [date, menu] of Object.entries(parsed.menus)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !menu || typeof menu !== "object") continue;
      validated[date] = {
        entree: String(menu.entree || ""),
        plat: Array.isArray(menu.plat) ? menu.plat.map(String).filter(Boolean) : [],
        dessert: String(menu.dessert || ""),
        laitier: String(menu.laitier || ""),
        special: String(menu.special || ""),
        isUnknownSpecial: Boolean(menu.isUnknownSpecial)
      };
    }
    if (!Object.keys(validated).length) throw new Error("Aucune date exploitable n'a été trouvée dans le document.");

    const db = {
      menus: validated,
      uploadedAt: new Date().toISOString(),
      sourceName: path.basename(req.file.originalname),
      warnings: Array.isArray(parsed.warnings) ? parsed.warnings.map(String) : []
    };
    await writeMenus(db);
    res.json({ ok: true, count: Object.keys(validated).length, warnings: db.warnings, dates: Object.keys(validated).sort() });
  } catch (error) {
    console.error("Analyse du menu :", error);
    res.status(500).json({ error: error.message || "Erreur pendant la lecture du menu." });
  }
});

app.get("/api/today", async (_req, res) => {
  try {
    const key = getTodayKey();
    const db = await readMenus();
    const menu = db.menus?.[key] || null;
    if (!menu) return res.json({ date: key, dateLabel: dateLabel(key), menu: null, imageUrl: null, message: "Aucun menu n'est enregistré pour aujourd'hui." });

    const unknownSpecial = menuHasOnlyUnknownSpecial(menu);
    const description = menuDescription(menu);
    const hasSpecificDish = !unknownSpecial && !menu.special && description.length > 0;
    let imageUrl = null;

    if (hasSpecificDish) {
      const hash = crypto.createHash("sha256").update(JSON.stringify(menu)).digest("hex").slice(0, 16);
      const filename = `${key}-${hash}.png`;
      const filepath = path.join(GENERATED_DIR, filename);
      try {
        await fs.access(filepath);
        imageUrl = `/generated/${filename}`;
      } catch {
        if (!process.env.OPENAI_API_KEY) throw new Error("La clé API OpenAI n'est pas configurée sur le serveur.");
        const prompt = `Photographie culinaire photoréaliste, format paysage 3:2, cadrage éditorial haut de gamme. Montrer un seul repas servi dans une assiette, correspondant précisément à cette description : ${description}. Présentation soignée mais crédible pour une cantine scolaire primaire, portions réalistes, ingrédients et accompagnements fidèles. Vue légèrement plongeante à 35 degrés, assiette principale bien visible et centrée, vaisselle sobre, table discrète, lumière naturelle douce. Ne pas ajouter d'ingrédients spécifiques absents de la description. Aucun texte, aucune lettre, aucun logo, aucune personne, aucun emballage, aucun autre plat. L'image doit être une vraie photographie culinaire, pas une illustration.`;
        const generated = await client.images.generate({
          model: process.env.IMAGE_MODEL || "gpt-image-2.5-flare",
          prompt,
          size: "1536x1024",
          quality: "medium",
          output_format: "png"
        });
        const b64 = generated.data?.[0]?.b64_json;
        if (!b64) throw new Error("L'API n'a pas renvoyé de photographie.");
        await fs.writeFile(filepath, Buffer.from(b64, "base64"));
        imageUrl = `/generated/${filename}`;
      }
    }

    // La réponse publique ne révèle que la date et l'URL de l'image, jamais le texte du menu.
    res.json({ date: key, dateLabel: dateLabel(key), imageUrl, hasMenu: true, isUnknownSpecial: unknownSpecial });
  } catch (error) {
    console.error("Affichage du jour :", error);
    res.status(500).json({ error: "Impossible de préparer la photographie du jour : " + error.message });
  }
});

app.get("/api/menu-dates", async (_req, res) => {
  const db = await readMenus();
  res.json({ dates: Object.keys(db.menus || {}).sort(), uploadedAt: db.uploadedAt, sourceName: db.sourceName });
});

app.use((error, _req, res, _next) => {
  const status = error instanceof multer.MulterError ? 400 : 400;
  res.status(status).json({ error: error.message || "Requête incorrecte." });
});

app.listen(PORT, () => console.log(`Menus-visuel disponible sur le port ${PORT} — fuseau ${TZ}`));
