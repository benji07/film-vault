# Cloud sync (Supabase)

Synchronisation optionnelle via Supabase, activée quand les variables d'environnement sont présentes. L'application fonctionne parfaitement sans cloud.

## Configuration

Variables d'environnement requises (build Vite) :

- `VITE_SUPABASE_URL`
- `VITE_SUPABASE_ANON_KEY`

Injectées en CI par `.github/workflows/deploy.yml` (étape `build`). Le flag `isSupabaseConfigured` (`src/utils/supabase.ts`) est `true` si les deux sont définies. Le client `supabase` est `null` sinon, et toutes les fonctions cloud retournent prématurément.

## Auth anonyme

`ensureAnonSession()` (`src/utils/supabase.ts:15`) appelé au démarrage par `FilmVaultInner` :

- Si une session existe déjà (persistée par `supabase-js` en localStorage), no-op.
- Sinon, `supabase.auth.signInAnonymously()`.

C'est `auth.uid()` qui identifie l'utilisateur côté Postgres (d'où le suffixe `_v3` des RPCs). Le recovery code est un mécanisme de liaison entre plusieurs sessions anonymes (même utilisateur, plusieurs appareils).

## Recovery codes

Format : `FILM-XXXX-XXXX`. Généré par `generateRecoveryCode()` (`src/utils/sync.ts:12`) à partir d'un alphabet sans ambiguïté (pas de `I`/`O`/`0`/`1`).

API (`src/utils/sync.ts`) :

| Fonction | Rôle |
| --- | --- |
| `generateRecoveryCode()` | Génère un nouveau code. |
| `getRecoveryCode()` | Lit `localStorage["filmvault-recovery-code"]`. |
| `setRecoveryCode(code)` | Persiste localement. |
| `clearRecoveryCode()` | Supprime code + `filmvault-last-sync` + cache URL signées. |
| `activateCloud(code): Promise<string \| null>` | RPC `activate_cloud` : crée un profil lié à la session anon courante. |
| `linkRecoveryCode(code): Promise<string \| null>` | RPC `link_recovery_code` : rattache un code existant (restauration sur un nouvel appareil). |

Flow UI côté `SettingsScreen` :

1. « Activer la sync » → `generateRecoveryCode()` → `activateCloud(code)` → `setRecoveryCode(code)` → `pushToCloud(code, data)`.
2. « Restaurer avec un code » → `setRecoveryCode(code)` → `linkRecoveryCode(code)` → `syncData(code, data)`.

## RPCs Supabase utilisés

| Fonction PG | Appelant | Rôle |
| --- | --- | --- |
| `activate_cloud(p_recovery_code)` | `activateCloud` | Crée `user_profiles` + lie à `auth.uid()`. |
| `link_recovery_code(p_recovery_code)` | `linkRecoveryCode` | Lie un code existant à la session anon courante. |
| `upsert_user_data_v4(p_data, p_version, p_profile_id, p_base_revision)` | `syncStore` | Écrit `AppData` seulement si le cloud est encore à `p_base_revision`. Retourne `{ status: "ok" \| "conflict" \| "outdated", revision }`. |
| `get_user_data_v4()` | `pullFromCloud`, `syncStore` | Retourne `{ data, version, updated_at, revision, profile_id }`. |
| `upsert_user_data_v3`, `get_user_data_v3` | PWA pas encore mises à jour, et v4 en interne | Écriture sans contrôle de conflit. Ne plus appeler depuis le client. |
| `get_profile_id()` | `getProfileId` | Retourne l'UUID du profil (racine des chemins Storage). |
| `get_film_catalog()` | `refreshCatalogs` | Catalogue films serveur. |
| `get_camera_catalog()` | `refreshCatalogs` | Catalogue caméras serveur. |

Les migrations SQL vivent côté Supabase (dossier `supabase/` versionné) et sont poussées par le job `migrate` de `.github/workflows/deploy.yml` via `SUPABASE_DB_URL` en secret.

## Pipeline `updateData` → cloud

Lors de chaque mutation :

1. `store.set` : `setData` + `saveData` (localStorage)
2. `syncStore(store, "push")` en arrière-plan, sans attendre le résultat

Une synchro complète (`"full"`, qui lit d'abord le cloud) est lancée à la connexion, au retour en ligne, au retour sur l'app (au plus toutes les 30 s) et via le bouton « Synchroniser ».

## Stratégie de merge : `syncStore`

`syncStore(store, mode)` (`src/utils/sync.ts`) exécute une synchro à la fois ; les demandes reçues pendant ce temps sont regroupées.

Deux notions :

- **Révision** (`user_profiles.revision`) : compteur incrémenté par trigger à chaque écriture. Une écriture basée sur une révision dépassée est refusée (`conflict`).
- **Base** (`localStorage["filmvault-sync-base"]`) : dernier état commun à l'appareil et au cloud, sous forme canonique, lié à un profil. Elle permet de distinguer un ajout d'une suppression.

Déroulé :

1. Mode `push` : envoi direct avec la révision de la base. Si `ok`, terminé.
2. Sinon, lecture du cloud, fusion à trois voies (`mergeAppData`, `src/utils/sync-merge.ts`), application locale, puis envoi si le résultat diffère du cloud. En cas de nouveau conflit, on recommence (4 essais).
3. Toute erreur laisse les données locales et la base intactes : la synchro suivante reprend. On n'écrit jamais dans le cloud sans avoir pu le lire.

Règles de fusion :

| Cas | Résultat |
| --- | --- |
| Élément ajouté d'un côté | Conservé |
| Supprimé d'un côté, inchangé de l'autre | Supprimé |
| Supprimé d'un côté, modifié de l'autre | Conservé |
| Champs différents modifiés | Les deux modifications |
| Même champ modifié des deux côtés | Local gagne |
| `state` modifié différemment des deux côtés | Local gagne pour tous les champs du cycle de vie |
| `history`, `tags`, `shotNotes` | Fusion des ajouts des deux côtés |

**Sans base** (premier sync, ou connexion à un autre compte) : union, rien n'est supprimé (`unionAppData`). Exception : un appareil déjà synchronisé par une ancienne version, quand le cloud n'a pas changé depuis, conserve ses suppressions.

La comparaison passe par `canonicalize` (null = absent, dates normalisées, photos base64 = chemin Storage). **Tout nouveau champ de `AppData` doit être ajouté aux tables et aux RPCs v3** : sinon il est perdu à la première fusion.

### Écrire depuis le serveur (MCP, widget…)

Dans la même transaction, mettre à jour `user_profiles.updated_at` **avant** de toucher aux tables : cela verrouille le profil et incrémente la révision. Les agents passent par `save_agent_changes` (voir `docs/mcp.md`).

## Photos

Deux représentations coexistent pour `Camera.photo`, `Lens.photo`, `Back.photo`, `ShotNote.photo`, `HistoryEntry.photos[]` :

- **Data URL** (`data:image/jpeg;base64,…`) — stockage local, généré via `src/utils/image.ts` (`compressImage`).
- **Chemin Storage** (`{profileId}/…`) — après upload, référence le bucket Supabase.

### `src/utils/photo-sync.ts`

| Fonction | Rôle |
| --- | --- |
| `getProfileId(): Promise<string \| null>` | RPC `get_profile_id`, cache en mémoire. Utilisé comme racine des chemins Storage. |
| `resolvePhotoSrc(ref): string \| null` | Retourne les data URLs telles quelles ; pour les chemins Storage, renvoie une URL signée depuis le cache (TTL 50 min). |
| `isBase64Photo(ref)`, `isStoragePath(ref)` | Discriminateurs. |
| `extractAndUploadPhotos(data): Promise<AppData>` | Itère toutes les photos base64, les upload dans `storage.from("user-photos")`, remplace les références par des chemins. Appelé par `syncStore`. |
| `hasBase64Photos(data): boolean` | Permet à `syncStore` de forcer une migration photo → Storage. |
| `clearUrlCache()` | Invalide les URLs signées (changement de profil). |

**Chemins** : dérivés du contenu (`photoStoragePath`, ex. `cameras/{id}/{hash}.jpg`), pour que remplacer une photo soit détecté et que deux appareils ne s'écrasent pas. L'ancien fichier reste dans le bucket.

**Signed URLs** : un hook consommateur (ex. composant `PhotoImg`) appelle une fonction d'hydratation pour pré-charger les URLs signées manquantes. Les URLs sont valides 60 min côté Supabase ; le cache expire à 50 min pour une marge de sécurité.

## Catalogues (Supabase)

`src/utils/catalog.ts` fournit des catalogues films/caméras **en lecture** partagés entre utilisateurs :

- `refreshCatalogs()` : RPCs `get_film_catalog` + `get_camera_catalog`, merge incrémental avec horodatages serveur, cache en mémoire + localStorage.
- `getFilmCatalog()` / `getCameraCatalog()` : lecture synchrone avec fallback sur `FILM_CATALOG` hardcodé (`src/constants/film-catalog.ts`) si le cache est vide.

Utilisés par `useFilmSuggestions` (autocomplete `AddFilmDialog`) et les onglets d'équipement.

## Schéma table `user_data` (résumé)

Colonnes utiles (gérées côté Postgres, pas directement accédées depuis le client) :

| Colonne | Type | Usage |
| --- | --- | --- |
| `auth_uid` | UUID | `auth.uid()` de la session. Clé de lookup pour les RPCs v3. |
| `recovery_code` | TEXT | Clé de liaison multi-device. |
| `data` | JSONB | `AppData` sérialisé. |
| `version` | INTEGER | Version schéma au moment du push. |
| `updated_at` | TIMESTAMPTZ | Comparé à `getLastModified()`. |

Le client ne fait jamais de SELECT direct : tout passe par les RPCs déclarées ci-dessus.

## Points d'attention

- **Ne jamais awaiter `syncStore` dans un chemin UI critique** : fire-and-forget obligatoire pour ne pas bloquer le flux `updateData`.
- **Respecter l'ordre migration** : un `pullFromCloud` sur un `AppData` d'une version inférieure ré-applique les migrations — les migrations doivent donc rester pures et tolérantes aux données partiellement manquantes.
- **Ne pas stocker de PII** : le schéma est pensé pour des données de collection (films, appareils), pas pour de l'identifiant personnel.
- **Hors ligne** : les envois échouent sans perte et le listener `online` relance une synchro complète.
