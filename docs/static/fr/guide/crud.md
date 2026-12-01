# Serveur CRUD

Le serveur API REST CRUD est construit via `createServers(repos).crud(...)` — une factory unifiée qui expose automatiquement des endpoints RESTful et des requêtes avancées pour l'ensemble des repositories enregistrés.

**Fonctionnalités :**
- Endpoints REST auto-générés (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`)
- Endpoint de requête avancée (`POST /:repoName/query`) avec `where`, `orWhere`, `orWhereGroups` et `includes`
- Endpoint d'opérations atomic batch (`POST /:repoName/batch`)
- Décompte total côté serveur (`withTotal`) optimisé par l'agrégation Firestore `.count()`
- Spécification OpenAPI 3.1 automatique (`/openapi.json`) et interface de documentation Scalar (`/docs`)
- Validation des payloads d'entrée via les schemas Zod
- Support des middlewares Hono (Authentification, logs, CORS, rate-limiting)

---

## Configuration de base

```typescript
import { onRequest } from "firebase-functions/v2/https";
import { createServers } from "@lpdjs/firestore-repo-service";

const servers = createServers(repos, {
  onRequest,
  httpsOptions: { invoker: "public" },
});

export const api = servers.crud({
  basePath: "/api",
  middlewares: [
    async (c, next) => {
      // Logique d'authentification / middleware personnalisé
      await next();
    },
  ],
  repos: {
    users: {
      path: "users",
      filterableFields: ["email", "status", "role"],
      orderableFields: ["createdAt", "name"],
      allowDelete: true,
    },
    posts: {
      path: "posts",
      allowedIncludes: ["userId"],
      allowDelete: false,
    },
  },
  openapi: {
    title: "Mon API CRUD",
    version: "1.0.0",
    description: "API RESTful propulsée par Firestore Repo Service",
  },
});
```

---

## Aperçu des endpoints

| Méthode | Endpoint | Description |
|---|---|---|
| `GET` | `/:repoName` | Lister les documents (paginé, avec filtres et `withTotal`) |
| `GET` | `/:repoName/:id` | Récupérer un document unique par son ID |
| `POST` | `/:repoName` | Créer un nouveau document (validé par Zod) |
| `PUT` | `/:repoName/:id` | Remplacer un document |
| `PATCH` | `/:repoName/:id` | Mettre à jour partiellement un document |
| `DELETE` | `/:repoName/:id` | Supprimer un document |
| `POST` | `/:repoName/query` | Requête avancée (conditions ET/OU, relations, décompte total) |
| `POST` | `/:repoName/batch` | Exécuter des opérations batch atomiques |
| `GET` | `/openapi.json` | Spécification JSON OpenAPI 3.1 |
| `GET` | `/docs` | Documentation interactive Scalar |

---

## Lister les documents (`GET /:repoName`)

Paramètres de requête :
- `pageSize`: Nombre d'éléments par page (défaut : 25, max : 100)
- `cursor`: Jeton de curseur Base64 pour la pagination
- `direction`: Sens de la pagination (`next` | `prev`)
- `orderBy`: Champ de tri
- `orderDir`: Sens du tri (`asc` | `desc`)
- `select`: Liste de champs séparés par des virgules à projeter
- `includes`: Liste de relations séparées par des virgules à populer
- `withTotal`: Définir à `true` pour demander le décompte total des documents correspondants
- Paramètres de filtre : `?field=value`, `?field__gt=10`, `?field__in=a,b`, `?field__containsAny=x,y`

**Exemple :**
`GET /api/users?status=active&pageSize=10&withTotal=true`

**Réponse :**
```json
{
  "success": true,
  "data": {
    "items": [ ... ],
    "nextCursor": "eyJ...",
    "prevCursor": null,
    "hasNextPage": true,
    "hasPrevPage": false,
    "totalCount": 142,
    "totalCountIsExact": true
  },
  "meta": {
    "pageSize": 10,
    "hasMore": true,
    "totalCount": 142,
    "totalCountIsExact": true
  }
}
```

---

## Requêtes avancées (`POST /:repoName/query`)

Envoyez des conditions de filtrage complexes incluant `where` (ET), `orWhere` (OU simple) et `orWhereGroups` (OU composé).

**Corps de la requête :**
```json
{
  "where": [["status", "==", "active"]],
  "orWhereGroups": [
    [["role", "==", "admin"], ["age", ">=", 18]],
    [["role", "==", "moderator"]]
  ],
  "orderBy": [{ "field": "createdAt", "direction": "desc" }],
  "pageSize": 10,
  "withTotal": true
}
```

**Comportement du décompte total (`withTotal`) :**
- **Requêtes ET pures & requêtes `in` découpées** : Agrégation serveur native `.count()`. `totalCountIsExact` vaut `true` (pour un `array-contains-any` > 30 valeurs découpé, `totalCountIsExact` vaut `false`).
- **Requêtes OU (`orWhere`, `orWhereGroups`)** : Utilise l'agrégation serveur native Firestore `Filter.or().count()` lorsque la requête est éligible (≤ 30 disjonctions DNF, opérateurs compatibles, index composites présents) — déduplication côté serveur et `totalCountIsExact: true`. Bascule automatiquement sur des `.count()` parallèles par branche (`totalCountIsExact: false`) en cas de dépassement des limites Firestore ou d'index composite manquant.

---

## Options de configuration (`CrudServerOptions`)

| Option | Type | Description |
|---|---|---|
| `basePath` | `string` | Préfixe du chemin d'accès (ex. `"/api/v1"`) |
| `middlewares` | `MiddlewareHandler[]` | Tableau de middlewares Hono personnalisés |
| `repos` | `Record<string, CrudRepoConfig>` | Configuration par repository |
| `indexesError` | `(err: { repoName, error, indexUrl, c }) => void` | Callback déclenché lors d'une erreur d'index manquant Firestore |
| `onHookError` | `(ctx: CrudHookErrorContext) => void \| Promise<void>` | Callback déclenché lorsqu'un hook post-écriture (ou son patch `changesNeeded`) lève une erreur |
| `openapi` | `OpenAPISpecOptions` | Paramètres de documentation OpenAPI 3.1 |
| `verbose` | `boolean` | Afficher les détails des erreurs serveur lors d'un code HTTP 500 |

---

## Configuration par Repository (`CrudRepoConfig`)

| Option | Type | Description |
|---|---|---|
| `path` | `string` | Chemin de la collection Firestore |
| `filterableFields` | `string[]` | Liste des champs autorisés pour le filtrage |
| `orderableFields` | `string[]` | Liste des champs autorisés pour le tri |
| `allowedIncludes` | `string[]` | Liste des clés de relation autorisées dans `includes` |
| `allowDelete` | `boolean` | Activer ou non l'endpoint `DELETE /:id` |
| `rules` | `CrudRules<TRepo>` | Autorisation par opération, règles préalables et mutations `preWrite` |
| `hooks` | `CrudHooks<TRepo>` | Hooks post-écriture (`afterCreate`, `afterUpdate`, `afterDelete`, `afterBatch`) |
| `pageSize` | `number` | Taille de page par défaut |

---

## Règles préalables & Moteur de diff (`rules`)

Vous pouvez définir des règles de validation métier exécutées avant toute mutation de document (`PUT`, `PATCH`, et `POST /:repoName/batch`). Chaque règle reçoit l'état du document avant mutation (`before`), l'état simulé après mutation (`after`), le dictionnaire des champs modifiés (`changes`), le type d'opération (`op`), l'ID du document ainsi que le contexte Hono (`c`).

```typescript
repos: {
  events: {
    path: "events",
    rules: [
      {
        description: "Impossible d'annuler un événement déjà facturé",
        run: ({ before, changes }) => {
          if (changes.status === "cancelled" && before.isInvoiced) {
            return false; // Rejette avec HTTP 403 et la description de la règle
          }
          return true;
        },
      },
      {
        description: "Seuls les administrateurs peuvent réassigner un événement",
        run: ({ changes, c }) => {
          if (changes.organizerId) {
            const user = c.get("user");
            if (user?.role !== "admin") return "Forbidden: Rôle admin requis";
          }
          return true;
        },
      },
    ],
  },
}
```

Si une règle retourne `false` ou un message d'erreur textuel, la mutation est bloquée et l'API répond avec une erreur `HTTP 403 Forbidden` sans écrire dans Firestore.

---

## Hooks de cycle de vie, Mutations & Effets (`hooks`)

Alors que `rules` gère l'autorisation et les validations préalables, `hooks` prend en charge les **mutations pré-écriture** et les **effets de bord post-écriture** avec inférence complète du type de modèle de chaque repository :

- **`beforeCreate`** (`POST /:repoName` & batch `create`) : exécuté après validation et `rules.create`. Permet de muter `ctx.body` par référence (normalisation, champs dérivés serveur).
- **`beforeUpdate`** (`PUT/PATCH /:repoName/:id` & batch `update`) : exécuté après validation et `rules.update`. Permet de muter `ctx.body` par référence ; le `diff` est **recalculé ensuite** pour `afterUpdate` / `afterBatch`.
- **`afterCreate`** (`POST /:repoName`) : reçoit `{ user, doc, id, pathArgs, params, c }`. Peut retourner un `Partial<T>` non vide pour patcher automatiquement le document créé via `repo.update(...pathArgs, changes)` et renvoyer le document final dans la réponse HTTP 201.
- **`afterUpdate`** (`PUT/PATCH /:repoName/:id`) : reçoit `{ user, before, after, body, diff, id, pathArgs, params, c }`. Le `diff` est **recalculé après `rules.update` et `beforeUpdate`** afin d'inclure les champs ajoutés ou modifiés en pré-écriture. Peut retourner un `Partial<T>` non vide pour appliquer un patch complémentaire sur le document courant et renvoyer le document final dans la réponse HTTP 200.
- **`afterDelete`** (`DELETE /:repoName/:id`) : reçoit `{ user, doc, id, pathArgs, params, c }` où `doc` correspond au snapshot capturé avant la suppression.
- **`afterBatch`** (`POST /:repoName/batch`) : appelé **une seule fois après `batch.commit()`** avec `{ user, created, updated, deleted, params, c }` (chaque item `updated` inclut son `diff` recalculé après les mutations pré-écriture). Si `afterBatch` est absent, le serveur fallback automatiquement en appelant `afterCreate` / `afterUpdate` / `afterDelete` séquentiellement sur chaque item commité.
- **`onAfterError`** : callback d'erreur par repository `(err, phase) => void` déclenché si un hook `after*` échoue (en complément de `onHookError` au niveau serveur).

### Helpers intégrés (`mutations` & `effects`)

Alignés sur `createRules` / `applyRules` / `createBeforeRules`, des builders déclaratifs sont prêts à brancher sur `hooks` :

- **Mutations pré-écriture** : `createMutations`, `applyMutations`, `createBeforeCreateMutations`, `createBeforeUpdateMutations` (indexées par champ du modèle + clé wildcard `"*"`, avec filtre optionnel `operations: ["create"] | ["update"]`).
- **Effets post-écriture** : `createEffects`, `applyEffects`, `createAfterUpdateEffects` (indexés par champ du modèle + clé wildcard `"*"`, isolation des erreurs par règle via `onRuleError` et agrégation automatique de `changesNeeded`).

```typescript
import {
  createAfterUpdateEffects,
  createBeforeCreateMutations,
  createBeforeUpdateMutations,
  createEffects,
  createMutations,
  withActor,
} from "@lpdjs/firestore-repo-service";

const eventMutations = createMutations<PreventionEvent>({
  proId: [
    {
      description: "Passe le statut à accepted dès qu'un pro est assigné",
      operations: ["update"],
      mutation: ({ body, diff }) => {
        if (diff.changes.proId) {
          body.status = "accepted";
          body.publicationStatus = "toRepublish";
        }
      },
    },
  ],
  "*": [
    ({ body }) => {
      if (typeof body.title === "string") body.title = body.title.trim();
    },
  ],
});

const eventEffects = createEffects<PreventionEvent, { after: PreventionEvent }>({
  status: [
    {
      description: "Notification lors de l'acceptation",
      rule: ({ diff }) => diff.changes.status === "accepted",
      handler: async ({ after }) => {
        await notifyAssignment(after);
        return { notifiedAt: new Date() }; // patch complémentaire optionnel
      },
    },
  ],
});

export const api = servers.crud({
  basePath: "/api",
  onHookError: ({ hook, repoName, id, error }) => {
    logger.error(`[CRUD ${hook}] erreur sur ${repoName}/${id ?? "batch"}`, error);
  },
  repos: {
    preventionEvents: {
      path: "prevention/prev_rules/prev_workshops/{workshopId}/prev_events",
      hooks: {
        beforeCreate: createBeforeCreateMutations(eventMutations),
        beforeUpdate: createBeforeUpdateMutations(eventMutations),
        afterUpdate: createAfterUpdateEffects(
          eventEffects,
          (ctx) => ({ after: ctx.after }),
          {
            onRuleError: (r) =>
              logger.error(`[afterUpdate] Effet en échec : ${r.description}`, r.error),
          },
        ),
        afterBatch: async ({ updated }) => {
          // Exécuté UNE SEULE FOIS après batch.commit() — idéal pour dédupliquer
          const workshopIds = new Set(updated.map((u) => u.pathArgs[0]));
          await withActor({ userId: "system" }, async () => {
            for (const wid of workshopIds) {
              await recalculateWorkshop(wid);
            }
          });
        },
        onAfterError: (err, phase) => {
          logger.error(`[preventionEvents:${phase}]`, err);
        },
      },
    },
  },
});
```

**Garanties d'exécution :**
- Chaque hook est **`await` avant l'envoi de la réponse HTTP** (indispensable en Cloud Functions v2 où le CPU est throttlé dès la réponse envoyée).
- Les erreurs levées par les hooks `after*` (ou par le patch secondaire `changesNeeded`) sont **interceptées et transmises à `hooks.onAfterError` / `onHookError`** (fallback sur le `logger` Hono puis `console.error`) afin de ne jamais renvoyer un HTTP 500 trompeur alors que l'écriture Firestore a réussi.
- Le contexte `AsyncLocalStorage` d'`actorResolver` reste actif pendant toute la durée du hook : les écritures en cascade héritent automatiquement du `_historyMeta` de l'acteur HTTP, ou peuvent être surchargées avec `withActor({ userId: "system" }, ...)`.

---

## Diffusion automatique des headers d'historique dans OpenAPI (`historyHeaders`)

Lorsqu'un repository active l'historique shadow (`history: { enabled: true }` avec `autoInjectMeta !== false`), le générateur OpenAPI 3.1 CRUD ajoute automatiquement les en-têtes d'audit optionnels (`X-History-Reason`, `X-History-Comment`, ou les noms personnalisés configurés dans `actorResolver` / `createActorResolver`) en paramètres `in: "header"` sur les endpoints d'écriture (`POST /:repo`, `PUT /:repo/:id`, `PATCH /:repo/:id`, `POST /:repo/batch`).

- Les repositories sans historique shadow actif (ainsi que les endpoints de lecture et `DELETE`) restent inchangés.
- Les champs désactivés dans `history.shadow.fields` (ex. `comment: false`) ou dans `actorResolver` (`commentHeader: false`) sont automatiquement omis.
- Le header CORS `Access-Control-Allow-Headers` est synchronisé dynamiquement avec les headers personnalisés de `actorResolver` et `extraHeaders`.
- Personnalisation ou désactivation via `openapi.historyHeaders` :

```typescript
export const api = servers.crud({
  basePath: "/api",
  openapi: {
    title: "Mon API CRUD",
    historyHeaders: {
      // En-têtes supplémentaires optionnels (string ou descripteur complet)
      extraHeaders: [
        "X-App-Source",
        { name: "X-Correlation-Id", description: "Identifiant de trace client" },
      ],
    },
    // Ou `historyHeaders: false` pour désactiver l'émission dans OpenAPI
  },
  repos: { ... },
});
```

---

## Détection automatique d'index manquant (`indexesError` & HTTP 424)

Lorsqu'une requête filtrée ou complexe nécessite un index composite non créé dans Firestore, le serveur CRUD intercepte automatiquement l'erreur `FAILED_PRECONDITION` de Firestore :

1. **Appel du callback `indexesError`** : Transmet `{ repoName, error, indexUrl, c }` pour le logging, vos alertes ou Sentry.
2. **Réponse `HTTP 424 Failed Dependency`** : Inclut le lien direct vers la console Firebase pour créer l'index composite en un clic :

```json
{
  "success": false,
  "error": "The query requires a composite index.",
  "indexUrl": "https://console.firebase.google.com/v1/r/project/mon-projet/firestore/indexes?create_composite=..."
}
```

