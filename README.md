# Menus-visuel

Page indépendante destinée à PiSignage : date du jour en français (Belgique) et grande photographie du plat du jour. Aucun intitulé, détail de menu, entrée ou dessert n'est affiché sur la page publique.

## Fonctionnement

- L'administrateur dépose une quinzaine au format PDF, JPG, PNG ou WEBP depuis le panneau discret en bas à droite.
- Le serveur lit les dates et les plats, puis enregistre les données dans `menus.json`.
- La photographie est générée à la première demande de la journée et mise en cache. Les appels suivants réutilisent le même fichier.
- Si le menu indique seulement « Plat du jour » ou une fermeture/congé, aucune photographie de nourriture n'est inventée.
- La date est calculée côté serveur avec le fuseau `Europe/Brussels`; la page se rafraîchit automatiquement toutes les minutes.

## Important : hébergement

GitHub Pages ne peut héberger que la partie statique. Ce projet a besoin de son serveur Node.js pour analyser les menus et appeler l'API OpenAI. Il faut donc connecter ce dépôt à un hébergeur Node, par exemple Render.

### Déploiement sur Render

1. Créer un nouveau **Web Service** et connecter le dépôt `mwaju25/Menus-visuel`.
2. Runtime : **Node**. Build command : `npm install`. Start command : `npm start`.
3. Ajouter les variables d'environnement :
   - `OPENAI_API_KEY` : clé API OpenAI personnelle.
   - `ADMIN_PASSWORD` : mot de passe long et unique pour l'administration.
   - `TIMEZONE` : `Europe/Brussels`.
   - `STORAGE_DIR` : `/var/data`.
   - `TEXT_MODEL` : `gpt-6.3-astra`.
   - `IMAGE_MODEL` : `gpt-image-2.5-flare`.
4. Ajouter un disque persistant Render monté sur `/var/data`. Sans disque persistant, les menus et images enregistrés peuvent être perdus lors d'un redéploiement ou redémarrage.
5. Déployer. L'adresse du service Render sera l'adresse à mettre dans PiSignage.

Les coûts d'utilisation de l'API OpenAI sont facturés séparément de l'hébergement. La génération d'une photo utilise l'API Images. La lecture des menus utilise l'API Responses et le traitement de fichiers/images. Selon le compte, une vérification de l'organisation peut être demandée pour les modèles d'image.

## Test local (facultatif)

Prérequis : Node.js 20 ou plus récent.

```bash
npm install
cp .env.example .env
# Compléter OPENAI_API_KEY et ADMIN_PASSWORD dans .env
npm start
```

Ouvrir ensuite `http://localhost:3000`.

## Sécurité et limites

- Ne jamais publier `.env`, une clé API ou le mot de passe administrateur dans GitHub.
- La zone d'administration est protégée par `ADMIN_PASSWORD`.
- Les fichiers de menus et les images générées sont stockés dans `STORAGE_DIR`, qui doit être persistant en production.
- Une nouvelle quinzaine remplace les données de menu précédemment chargées. Les images déjà générées restent en cache.
- Vérifier les avertissements après chaque import : une date illisible ou une année ambiguë doit être corrigée avant utilisation.

## Séparation des projets

Ce dépôt et ce serveur sont autonomes. Ils ne modifient ni ne remplacent le site `les-peupliers` ni ses fichiers. La synchronisation automatique entre les deux projets n'est pas configurée : le menu doit être importé ici également, sauf mise en place ultérieure d'un flux partagé.
