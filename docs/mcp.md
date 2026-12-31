# Serveur MCP (agents IA)

Permet à un agent (Claude, ChatGPT…) de **lire** la collection d'un utilisateur connecté et, si l'utilisateur l'autorise pour cet agent, d'**ajouter et modifier**. Jamais de suppression. Les données du mode sans compte, qui ne quittent pas le navigateur, ne sont pas visibles.

- Adresse : `{VITE_SUPABASE_URL}/functions/v1/mcp`, affichée dans Réglages > Agents IA.
- Code : `supabase/functions/mcp/` — `index.ts` (outils, authentification), `collection.ts` (lecture) et `changes.ts` (écriture), purs et testés par `e2e/mcp-collection.spec.ts` et `e2e/mcp-changes.spec.ts`.

## Outils de lecture

| Outil | Rôle |
| --- | --- |
| `get_overview` | Nombre de films par état, films en cours, à développer, au labo, à scanner, péremptions. |
| `list_films` | Recherche et filtres (état, texte, format, type, tag, appareil, péremption), avec pagination. |
| `get_film` | Détail d'un film, historique et notes de prise de vue. |
| `list_equipment` | Appareils (avec le film chargé), objectifs, dos. |
| `get_stats` | Usage et coûts sur 30 jours, 12 mois, l'année ou tout. |

Tous lisent `get_user_data_v4` avec le jeton de l'utilisateur. Les photos ne sont pas transmises, seulement leur présence. `collection.ts` recopie les règles de l'app (péremption à moins de 3 mois, périodes de `StatsScreen`) car une Edge Function ne peut pas importer `@/` : modifier les deux ensemble.

## Outils d'écriture

| Outil | Rôle |
| --- | --- |
| `add_films` | Ajoute une ou plusieurs pellicules identiques au stock. |
| `load_film`, `remove_film` | Charge (ou recharge) un film, le retire avant la fin. |
| `mark_films_finished`, `mark_films_sent_to_lab`, `mark_films_developed`, `mark_films_scanned` | Étapes suivantes, pour un ou plusieurs films. |
| `edit_films` | Corrige des champs sur un ou plusieurs films, sans changer leur état. |
| `save_shot_note` | Ajoute ou modifie une note de prise de vue. |
| `save_camera`, `save_lens`, `save_back` | Ajoute ou modifie du matériel (vente comprise). |

`changes.ts` reproduit ce que fait l'app pour la même action : champs, `history`, matériel compatible, champs modifiables selon l'état. **Modifier une transition dans `src/screens/film-detail/` ou `film-factory.ts` implique de la modifier ici.** Un refus (`ChangeError`) concerne toujours l'appel entier.

**Changement de schéma** : `DATA_VERSION` doit suivre `CURRENT_VERSION`, un test le vérifie. Tant que l'app n'a pas migré les données d'un utilisateur, ses agents peuvent lire mais pas écrire.

## Connexion

1. L'agent découvre le serveur OAuth de Supabase, s'y enregistre et ouvre la page d'autorisation.
2. Supabase redirige vers l'app avec `?authorization_id=…` ; `OAuthConsentScreen` demande l'accord, en lecture seule par défaut.
3. L'agent reçoit un jeton qu'il renouvelle seul. L'utilisateur peut retirer l'accès dans les réglages ; un jeton déjà émis reste valable jusqu'à son expiration (1 h par défaut).

L'enregistrement étant ouvert à tous, le nom d'un agent n'est pas fiable : l'écran d'accord affiche aussi l'adresse de redirection.

## Verrou en base

Un jeton OAuth Supabase porte **tous les droits de l'utilisateur**, et rien n'oblige un agent à passer par le serveur MCP. Les limites sont donc en base, sur le claim `client_id` que seuls ces jetons possèdent :

- `restrict_oauth_clients()`, exécutée par PostgREST avant chaque requête, n'autorise que `/rpc/get_user_data_v4` et `/rpc/save_agent_changes` ;
- une policy restrictive bloque `storage.objects` ;
- `save_agent_changes` refuse l'écriture (`read_only`) si l'agent n'est pas dans `agent_write_access`. Seule l'app peut modifier cette table, par `set_agent_write_access`. L'effet est immédiat, sans reconnecter l'agent ;
- `save_agent_changes` ajoute ou remplace des éléments, sans jamais en retirer. Elle refuse aussi d'effacer l'historique passé, une note de prise de vue ou une photo.

Ne jamais ouvrir `upsert_user_data_*` aux agents : ces RPCs remplacent tout, donc peuvent tout effacer. Pour ouvrir une autre RPC, l'ajouter à la liste de `restrict_oauth_clients()` dans une nouvelle migration. Ne jamais supprimer ce verrou tant que le serveur OAuth est actif.

L'écriture utilise la révision du profil comme l'app (voir `docs/cloud-sync.md`) : en cas de conflit, le serveur MCP relit et recalcule. L'app récupère les changements à son retour au premier plan.

## Configuration

Dans Supabase, **après** le déploiement des migrations :

1. Project Settings > JWT Keys > JWT Signing Keys : clé asymétrique « Current » (ES256 ou RS256). L'ancien secret HS256 est refusé.
2. Authentication > URL Configuration : Site URL = `https://benjamin.leveque.me/film-vault`.
3. Authentication > OAuth Server : activer, Authorization Path = `/`, autoriser l'enregistrement dynamique. Le chemin est ajouté à la fin de la Site URL, sans doubler le `/`, et ne peut pas être vide.

Dans GitHub : secret `SUPABASE_ACCESS_TOKEN` (jeton d'accès Supabase). Sans lui, le job `functions` affiche un avertissement et ne déploie pas le serveur MCP ; le reste du déploiement continue.

## Lancer en local

```bash
cd supabase/functions/mcp
SUPABASE_URL=… SUPABASE_PUBLISHABLE_KEY=… SUPABASE_FUNCTION_SLUG=mcp deno serve -A --no-lock index.ts
```
