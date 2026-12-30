# Serveur MCP (agents IA)

Permet à un agent (Claude, ChatGPT…) de **lire** la collection d'un utilisateur connecté. Aucune écriture. Les données du mode sans compte, qui ne quittent pas le navigateur, ne sont pas visibles.

- Adresse : `{VITE_SUPABASE_URL}/functions/v1/mcp`, affichée dans Réglages > Agents IA.
- Code : `supabase/functions/mcp/` — `index.ts` (outils, authentification), `collection.ts` (calculs purs, testés par `e2e/mcp-collection.spec.ts`).

## Outils

| Outil | Rôle |
| --- | --- |
| `get_overview` | Nombre de films par état, films en cours, à développer, au labo, à scanner, péremptions. |
| `list_films` | Recherche et filtres (état, texte, format, type, tag, appareil, péremption), avec pagination. |
| `get_film` | Détail d'un film, historique et notes de prise de vue. |
| `list_equipment` | Appareils (avec le film chargé), objectifs, dos. |
| `get_stats` | Usage et coûts sur 30 jours, 12 mois, l'année ou tout. |

Tous lisent `get_user_data_v4` avec le jeton de l'utilisateur. Les photos ne sont pas transmises, seulement leur présence. `collection.ts` recopie les règles de l'app (péremption à moins de 3 mois, périodes de `StatsScreen`) car une Edge Function ne peut pas importer `@/` : modifier les deux ensemble.

## Connexion

1. L'agent découvre le serveur OAuth de Supabase, s'y enregistre et ouvre la page d'autorisation.
2. Supabase redirige vers l'app avec `?authorization_id=…` ; `OAuthConsentScreen` demande l'accord.
3. L'agent reçoit un jeton qu'il renouvelle seul. L'utilisateur peut retirer l'accès dans les réglages ; un jeton déjà émis reste valable jusqu'à son expiration (1 h par défaut).

L'enregistrement étant ouvert à tous, le nom d'un agent n'est pas fiable : l'écran d'accord affiche aussi l'adresse de redirection.

## Verrou lecture seule

Un jeton OAuth Supabase porte **tous les droits de l'utilisateur**, et rien n'oblige un agent à passer par le serveur MCP. La restriction est donc en base (`20261231000000_oauth_clients_read_only.sql`), sur le claim `client_id` que seuls ces jetons possèdent :

- `restrict_oauth_clients()`, exécutée par PostgREST avant chaque requête, n'autorise que `/rpc/get_user_data_v4` ;
- une policy restrictive bloque `storage.objects`.

Pour ouvrir une RPC aux agents, l'ajouter à la liste de `restrict_oauth_clients()` dans une nouvelle migration. Ne jamais supprimer ce verrou tant que le serveur OAuth est actif.

## Configuration

Dans Supabase, **après** le déploiement de la migration :

1. Authentication > JWT Signing Keys : clé asymétrique active (ES256 ou RS256). L'ancien secret HS256 est refusé.
2. Authentication > URL Configuration : Site URL = `https://benji07.github.io/film-vault/`, avec le `/` final.
3. Authentication > OAuth Server : activer, Authorization Path = `/`, autoriser l'enregistrement dynamique. Le chemin est ajouté à la fin de la Site URL.

Dans GitHub : secret `SUPABASE_ACCESS_TOKEN` (jeton d'accès Supabase). Sans lui, le job `functions` affiche un avertissement et ne déploie pas le serveur MCP ; le reste du déploiement continue.

## Lancer en local

```bash
cd supabase/functions/mcp
SUPABASE_URL=… SUPABASE_PUBLISHABLE_KEY=… SUPABASE_FUNCTION_SLUG=mcp deno serve -A --no-lock index.ts
```
