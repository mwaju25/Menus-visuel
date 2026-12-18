# Menus-visuel

Application indépendante pour afficher chaque jour une seule photographie photoréaliste du plat du jour, au format 16:9. Le visuel public affiche uniquement la date, « Menu du jour » et la photographie. Si le menu mentionne seulement « Plat du jour », le système génère une assiette couverte d'une cloche de service argentée, sans inventer de nourriture.

## Déploiement

Cette application nécessite un serveur Node.js. GitHub conserve le code mais GitHub Pages ne peut pas exécuter le serveur, lire les menus et appeler les API. Déployer comme **Web Service** sur Render.

- Build command : `npm install`
- Start command : `npm start`
- Node : 20 ou plus récent
- Variables d'environnement : `OPENAI_API_KEY`, `ADMIN_PASSWORD`, `TIMEZONE=Europe/Brussels`, `STORAGE_DIR=/var/data`, `TEXT_MODEL=gpt-6.3-astra`, `IMAGE_MODEL=gpt-image-2.5-flare`
- Ajouter un disque persistant Render monté sur `/var/data`.

Les coûts de l'API OpenAI sont distincts de l'abonnement ChatGPT et de l'hébergement. La première visite d'une date peut déclencher une génération d'image; celle-ci est ensuite mise en cache sur le disque persistant.

## Test local

```bash
npm install
cp .env.example .env
# Ajouter les vraies valeurs dans .env, jamais dans GitHub
npm start
```

Ouvrir `http://localhost:3000` (la page est servie depuis `public/menu-visuel.html`, sans fichier `index.html`).

## Sécurité et indépendance

- Ne jamais téléverser `.env` ou une clé API dans GitHub.
- Utiliser un mot de passe administrateur unique.
- Les menus et images sont conservés dans le stockage persistant.
- Les imports fusionnent les dates extraites avec les dates déjà présentes.
- Les menus doivent être déposés séparément dans Menus-visuel et dans « Ajouter menus ». Aucun fichier ni code de l'ancien projet n'est modifié.
