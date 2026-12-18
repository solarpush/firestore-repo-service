/**
 * Sync Admin — optional HTTP endpoint for inspecting and managing the
 * Firestore → SQL sync pipeline.
 *
 * Features (gated by `featuresFlag`):
 *  - **healthCheck** — compare expected Zod-derived columns vs actual SQL columns
 *  - **manualSync** — force re-sync all documents in a Firestore collection
 *
 * @example
 * ```typescript
 * const sync = createFirestoreSync(repos, {
 *   // …deps, adapter, etc.
 *   admin: {
 *     auth: { type: "basic", username: "admin", password: "secret" },
 *     featuresFlag: { healthCheck: true, manualSync: true },
 *   },
 * });
 *
 * export const adminsync = onRequest(sync.adminHandler!);
 * ```
 */

import { FieldPath } from "firebase-admin/firestore";
import { z } from "zod";
import type { AnyReq, AnyRes, RouteParams } from "../servers/admin/router";
import { MiniRouter } from "../servers/admin/router";
import { isAuthExtension } from "../servers/auth";
import { makeLazyRepo } from "../repositories/factory";
import { getLinkBase, resolveRegion } from "../servers/utils/link-base";
import { getHistoryShadowKey } from "../history/inject";
import { createLazyAdaptersResolver, lazyProxy } from "./lazy";
import type { SyncQueue } from "./queue";
import { serializeDocument } from "./serializer";
import type {
  adminsyncConfig,
  OrFactory,
  PubSubClientDep,
  RepoSyncConfig,
  SyncAdapter,
  SyncEvent,
  SyncHealthResult,
} from "./types";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type Req = AnyReq & { params: RouteParams };

interface RepoInfo {
  name: string;
  schema: z.ZodObject<any> | null;
  documentKey: string;
  tableName: string;
  isGroup: boolean;
  repoCfg: RepoSyncConfig<string> | undefined;
  repo: any;
  adapters: SyncAdapter[];
  historyShadowKey: string | null;
}

// ---------------------------------------------------------------------------
// HTML & request helpers
// ---------------------------------------------------------------------------

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function page(title: string, linkBase: string, body: string): string {
  const safeTitle = escapeHtml(title);
  const safeLinkBase = escapeHtml(linkBase);
  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${safeTitle} — Sync Admin</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:system-ui,-apple-system,sans-serif;background:#f5f5f5;color:#1a1a1a;padding:2rem}
  a{color:#0969da;text-decoration:none}a:hover{text-decoration:underline}
  h1{margin-bottom:1rem}h2{margin:1.5rem 0 .75rem}
  table{border-collapse:collapse;width:100%;margin-bottom:1rem}
  th,td{text-align:left;padding:.5rem .75rem;border:1px solid #d0d7de}
  th{background:#f6f8fa;font-weight:600}
  tr:nth-child(even){background:#fafbfc}
  .badge{display:inline-block;padding:.15rem .5rem;border-radius:1rem;font-size:.8rem;font-weight:600}
  .badge-ok{background:#dafbe1;color:#1a7f37}
  .badge-warn{background:#fff8c5;color:#9a6700}
  .badge-err{background:#ffebe9;color:#cf222e}
  .btn{display:inline-block;padding:.4rem 1rem;border:1px solid #d0d7de;border-radius:.375rem;
       background:#fff;cursor:pointer;font-size:.85rem;text-decoration:none;color:#1a1a1a}
  .btn:hover{background:#f3f4f6}.btn-primary{background:#0969da;color:#fff;border-color:#0969da}
  .btn-primary:hover{background:#0860ca}
  nav{margin-bottom:1.5rem}nav a{margin-right:1rem}
  .card{background:#fff;border:1px solid #d0d7de;border-radius:.5rem;padding:1.25rem;margin-bottom:1rem}
  pre{background:#f6f8fa;padding:1rem;border-radius:.375rem;overflow-x:auto;font-size:.85rem}
  .muted{color:#656d76;font-size:.85rem}
</style>
</head><body>
<nav><a href="${safeLinkBase}/">← Dashboard</a></nav>
<h1>${safeTitle}</h1>
${body}
</body></html>`;
}

function sendHtml(res: AnyRes, html: string, status = 200): void {
  res.status(status).set("Content-Type", "text/html; charset=utf-8").send(html);
}

function sendJson(res: AnyRes, data: unknown, status = 200): void {
  res
    .status(status)
    .set("Content-Type", "application/json")
    .send(JSON.stringify(data, null, 2));
}

function isJsonRequest(req: AnyReq): boolean {
  const accept = (req.headers?.["accept"] ?? "") as string;
  return accept.includes("application/json");
}

function isTruthyFlag(value: unknown): boolean {
  if (value === true || value === 1) return true;
  if (Array.isArray(value)) return value.some(isTruthyFlag);
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    return (
      normalized === "true" ||
      normalized === "1" ||
      normalized === "yes" ||
      normalized === "on"
    );
  }
  return false;
}

function parseDryRun(req: AnyReq): boolean {
  if (req.query && isTruthyFlag(req.query["dryRun"])) {
    return true;
  }

  const rawUrl = req.url ?? req.originalUrl ?? "";
  const qIdx = rawUrl.indexOf("?");
  if (qIdx !== -1) {
    const params = new URLSearchParams(rawUrl.slice(qIdx + 1));
    if (isTruthyFlag(params.get("dryRun"))) {
      return true;
    }
  }

  const body = req.body;
  if (body && typeof body === "object") {
    if (isTruthyFlag((body as Record<string, unknown>)["dryRun"])) {
      return true;
    }
  } else if (typeof body === "string" && body.trim().length > 0) {
    const trimmed = body.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (
          parsed &&
          typeof parsed === "object" &&
          isTruthyFlag((parsed as Record<string, unknown>)["dryRun"])
        ) {
          return true;
        }
      } catch {
        // Ignore malformed JSON bodies
      }
    } else {
      const params = new URLSearchParams(trimmed);
      if (isTruthyFlag(params.get("dryRun"))) {
        return true;
      }
    }
  }

  return false;
}

// ---------------------------------------------------------------------------
// Firestore read retry & queue helpers
// ---------------------------------------------------------------------------

/** gRPC status codes eligible for retry on Firestore page reads. */
const TRANSIENT_FIRESTORE_CODES = new Set<number | string>([
  4, // DEADLINE_EXCEEDED
  8, // RESOURCE_EXHAUSTED
  10, // ABORTED
  13, // INTERNAL
  14, // UNAVAILABLE
  "4",
  "8",
  "10",
  "13",
  "14",
  "DEADLINE_EXCEEDED",
  "RESOURCE_EXHAUSTED",
  "ABORTED",
  "INTERNAL",
  "UNAVAILABLE",
]);

function isTransientFirestoreError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  return (
    (typeof code === "number" || typeof code === "string") &&
    TRANSIENT_FIRESTORE_CODES.has(code)
  );
}

async function getPageWithRetry<T>(
  getFn: () => Promise<T>,
  maxAttempts = 3,
  baseDelayMs = 100,
): Promise<T> {
  let attempt = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    attempt++;
    try {
      return await getFn();
    } catch (err) {
      if (attempt >= maxAttempts || !isTransientFirestoreError(err)) {
        throw err;
      }
      const delayMs = baseDelayMs * 2 ** (attempt - 1);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

function getActiveQueuesForRepo(
  info: RepoInfo,
  queues: Map<string, SyncQueue>,
): Array<{ adapterName: string; queue: SyncQueue }> {
  const seen = new Set<SyncQueue>();
  const result: Array<{ adapterName: string; queue: SyncQueue }> = [];

  for (const adapter of info.adapters) {
    const exactKey = `${info.name}:${adapter.name}`;
    const q = queues.get(exactKey);
    if (q && !seen.has(q)) {
      seen.add(q);
      result.push({ adapterName: adapter.name ?? "default", queue: q });
    }
  }

  if (result.length === 0) {
    const fallback = queues.get(info.name);
    if (fallback && !seen.has(fallback)) {
      seen.add(fallback);
      result.push({
        adapterName: info.adapters[0]?.name ?? "default",
        queue: fallback,
      });
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Create the sync admin HTTP handler.
 */
export function createadminsyncServer(
  repoMapping: Record<string, any>,
  adapterOrAdapters:
    | OrFactory<SyncAdapter | SyncAdapter[]>
    | OrFactory<SyncAdapter>[],
  queues: Map<string, SyncQueue>,
  handleMessage: (event: SyncEvent) => Promise<void>,
  config: adminsyncConfig,
  repoConfigs: Record<string, RepoSyncConfig<string> | undefined>,
  pubsub?: OrFactory<PubSubClientDep>,
  topicPrefix?: string,
): (req: any, res: any) => Promise<void> {
  const basePath = (config.basePath ?? "/").replace(/\/$/, "") || "";
  const features = config.featuresFlag ?? {};
  const region = resolveRegion(config.httpsOptions?.region);
  const resolvedPubsub = pubsub ? lazyProxy(pubsub) : undefined;

  const resolveAdapters = Array.isArray(adapterOrAdapters)
    ? createLazyAdaptersResolver(undefined, adapterOrAdapters)
    : createLazyAdaptersResolver(adapterOrAdapters);

  const rawMapping: Record<string, any> | undefined = (repoMapping as any)
    ?.rawMapping;
  const repoInfos: RepoInfo[] = [];

  const configuredKeys = Object.keys(repoConfigs ?? {});
  const hasExplicitRepos = configuredKeys.length > 0;
  const allKeys = rawMapping ? Object.keys(rawMapping) : Object.keys(repoMapping);
  const repoNames = hasExplicitRepos
    ? configuredKeys.filter((name) => allKeys.includes(name) || name in repoMapping)
    : allKeys;

  for (const name of repoNames) {
    const repoCfg = repoConfigs[name];
    const repo = rawMapping
      ? makeLazyRepo(rawMapping[name], () => (repoMapping as Record<string, any>)[name])
      : (repoMapping as Record<string, any>)[name];

    const isGroup = !!(repo as any)._isGroup;
    const collectionPath = (repo as any)._collectionPath as string | undefined;
    const hasTemplateTriggerPath =
      typeof collectionPath === "string" && collectionPath.includes("/");
    if (
      !hasExplicitRepos &&
      isGroup &&
      !repoCfg?.triggerPath &&
      !hasTemplateTriggerPath
    ) {
      continue;
    }

    let resolvedActiveAdapters: SyncAdapter[] | undefined;

    const historyShadowKey =
      typeof (repo as any)._historyShadowKey === "string"
        ? ((repo as any)._historyShadowKey as string)
        : getHistoryShadowKey((repo as any)._historyConfig);

    repoInfos.push({
      name,
      schema: (repo as any).schema ?? null,
      documentKey:
        (repo as any)._systemKeys?.[0] ?? (repo as any).documentKey ?? "docId",
      tableName: repoCfg?.tableName ?? name,
      isGroup,
      repoCfg,
      repo,
      get adapters(): SyncAdapter[] {
        if (!resolvedActiveAdapters) {
          const all = resolveAdapters();
          resolvedActiveAdapters =
            repoCfg?.adapters && repoCfg.adapters.length > 0
              ? all.filter((a) => repoCfg.adapters!.includes(a.name))
              : all;
        }
        return resolvedActiveAdapters;
      },
      historyShadowKey,
    });
  }

  const router = new MiniRouter();
  const activeForceSyncs = new Set<string>();

  // -- Auth middleware -----------------------------------------------------
  if (config.auth) {
    if (isAuthExtension(config.auth)) {
      const ext = config.auth;
      for (const route of ext.routes) {
        const mountPath = `${basePath}${route.path}`;
        if (route.method === "GET") router.get(mountPath, route.handler);
        else router.post(mountPath, route.handler);
      }
      router.use(ext.middleware);
    } else if (typeof config.auth === "function") {
      router.use(config.auth as any);
    } else {
      const realm = config.auth.realm ?? "Sync Admin";
      const expected =
        "Basic " +
        Buffer.from(`${config.auth.username}:${config.auth.password}`).toString(
          "base64",
        );
      router.use((req, res, next) => {
        const authorization = (req as any).headers?.["authorization"] ?? "";
        if (authorization !== expected) {
          res
            .status(401)
            .set("WWW-Authenticate", `Basic realm="${realm}"`)
            .set("Content-Type", "text/plain")
            .send("Unauthorized");
          return;
        }
        next();
      });
    }
  }

  // -- Dashboard ----------------------------------------------------------
  router.get(`${basePath}/`, (req, res) => {
    const lb = getLinkBase(req, basePath, region);
    const safeLb = escapeHtml(lb);
    const rows = repoInfos
      .map((r) => {
        const safeName = escapeHtml(r.name);
        const encodedName = encodeURIComponent(r.name);
        const links: string[] = [];
        if (features.healthCheck)
          links.push(`<a class="btn" href="${safeLb}/${encodedName}/health">Health</a>`);
        if (features.manualSync)
          links.push(
            `<a class="btn btn-primary" href="${safeLb}/${encodedName}/force-sync">Force Sync</a>`,
          );
        const adapterBadges = r.adapters
          .map((a) => `<span class="badge badge-ok">${escapeHtml(a.name)}</span>`)
          .join(" ");

        return `<tr>
          <td><strong>${safeName}</strong></td>
          <td>${escapeHtml(r.tableName)}</td>
          <td>${adapterBadges || '<span class="badge badge-warn">none</span>'}</td>
          <td>${r.isGroup ? '<span class="badge badge-warn">group</span>' : '<span class="badge badge-ok">collection</span>'}</td>
          <td>${r.schema ? "✓" : "✗"}</td>
          <td>${links.join(" ")}</td>
        </tr>`;
      })
      .join("\n");

    const configCheckLink = features.configCheck
      ? `<p style="margin-top:.5rem"><a class="btn" href="${safeLb}/config-check">⚙ Config Check</a></p>`
      : "";

    const html = page(
      "Sync Dashboard",
      lb,
      `<div class="card">
        <table>
          <thead><tr><th>Repository</th><th>Target Name</th><th>Adapters</th><th>Type</th><th>Schema</th><th>Actions</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
        ${configCheckLink}
      </div>`,
    );
    sendHtml(res, html);
  });
  router.get(`${basePath}`, (req, res) => {
    const lb = getLinkBase(req, basePath, region);
    res.status(302).set("Location", `${lb}/`).send("");
  });

  // -- Health Check -------------------------------------------------------
  if (features.healthCheck) {
    router.get(`${basePath}/:repoName/health`, async (req: Req, res) => {
      const lb = getLinkBase(req, basePath, region);
      const info = repoInfos.find((r) => r.name === req.params.repoName);
      if (!info) {
        sendHtml(
          res,
          page("Not Found", lb, `<p>Unknown repo: ${escapeHtml(req.params.repoName)}</p>`),
          404,
        );
        return;
      }

      const results: Array<{
        adapterName: string;
        health: SyncHealthResult;
      }> = [];

      for (const adapter of info.adapters) {
        if (typeof adapter.healthCheck === "function") {
          const effectiveRepoCfg = info.historyShadowKey
            ? {
                ...info.repoCfg,
                exclude: Array.from(
                  new Set([
                    ...(info.repoCfg?.exclude ?? []),
                    info.historyShadowKey,
                  ]),
                ),
              }
            : info.repoCfg;
          const h = await adapter.healthCheck({
            targetName: info.tableName,
            primaryKey: info.documentKey,
            schema: info.schema ?? undefined,
            repoConfig: effectiveRepoCfg,
          });
          results.push({ adapterName: adapter.name, health: h });
        } else {
          try {
            const exists = await adapter.targetExists(info.tableName);
            results.push({
              adapterName: adapter.name,
              health: {
                healthy: exists,
                targetName: info.tableName,
                targetExists: exists,
                error: exists ? null : `Target "${info.tableName}" does not exist`,
              },
            });
          } catch (e: any) {
            results.push({
              adapterName: adapter.name,
              health: {
                healthy: false,
                targetName: info.tableName,
                targetExists: false,
                error: e?.message ?? String(e),
              },
            });
          }
        }
      }

      const allHealthy =
        results.length > 0 && results.every((r) => r.health.healthy);

      if (isJsonRequest(req)) {
        sendJson(res, {
          repo: info.name,
          targetName: info.tableName,
          healthy: allHealthy,
          adapters: results.map((r) => ({
            name: r.adapterName,
            ...r.health,
          })),
        });
        return;
      }

      const renderAdapterCard = (r: {
        adapterName: string;
        health: SyncHealthResult;
      }) => {
        const { adapterName, health } = r;
        const statusBadge = health.healthy
          ? '<span class="badge badge-ok">Healthy</span>'
          : '<span class="badge badge-err">Unhealthy</span>';

        let extraContent = "";
        const details = health.details as any;
        if (details?.expected && Array.isArray(details.expected)) {
          const expectedCols = details.expected;
          const actualSet = new Set(details.actual ?? []);
          const extraCols = (details.extra ?? []) as string[];
          const colRows = expectedCols
            .map((c: any) => {
              const status = actualSet.has(c.name)
                ? '<span class="badge badge-ok">OK</span>'
                : '<span class="badge badge-err">MISSING</span>';
              return `<tr><td>${escapeHtml(c.name)}</td><td>${escapeHtml(c.type)}</td><td>${c.nullable ? "Yes" : "No"}</td><td>${c.isPrimaryKey ? "✓" : ""}</td><td>${status}</td></tr>`;
            })
            .join("\n");
          const extraRows = extraCols
            .map(
              (c: string) =>
                `<tr><td>${escapeHtml(c)}</td><td colspan="3" class="muted">not in schema</td><td><span class="badge badge-warn">EXTRA</span></td></tr>`,
            )
            .join("\n");

          extraContent = `<h2>Columns</h2>
            <table>
              <thead><tr><th>Column</th><th>SQL Type</th><th>Nullable</th><th>PK</th><th>Status</th></tr></thead>
              <tbody>${colRows}${extraRows}</tbody>
            </table>`;
        } else if (details?.numberOfDocuments !== undefined) {
          extraContent = `<h2>Index Stats</h2>
            <table>
              <tr><th>Documents Count</th><td>${escapeHtml(details.numberOfDocuments)}</td></tr>
              <tr><th>Indexing in Progress</th><td>${details.isIndexing ? '<span class="badge badge-warn">Yes</span>' : '<span class="badge badge-ok">No</span>'}</td></tr>
              <tr><th>Primary Key</th><td><code>${escapeHtml(details.primaryKey ?? "default")}</code></td></tr>
            </table>`;
        }

        return `<div class="card" style="margin-top:1rem">
          <h2>Adapter: <code>${escapeHtml(adapterName)}</code> ${statusBadge}</h2>
          <p>Target: <code>${escapeHtml(health.targetName)}</code> ${!health.targetExists ? '<span class="badge badge-err">NOT FOUND</span>' : ""}</p>
          ${health.error ? `<p class="badge badge-err" style="margin-top:.5rem">Error: ${escapeHtml(health.error)}</p>` : ""}
          ${extraContent}
        </div>`;
      };

      const html = page(
        `Health: ${info.name}`,
        lb,
        `<div class="card">
          <p>Overall status for <strong>${escapeHtml(info.name)}</strong>: ${allHealthy ? '<span class="badge badge-ok">Healthy</span>' : '<span class="badge badge-err">Issues detected</span>'}</p>
        </div>
        ${results.map(renderAdapterCard).join("\n")}`,
      );
      sendHtml(res, html);
    });
  }

  // -- Force Sync ---------------------------------------------------------
  if (features.manualSync) {
    router.get(`${basePath}/:repoName/force-sync`, (req: Req, res) => {
      const lb = getLinkBase(req, basePath, region);
      const info = repoInfos.find((r) => r.name === req.params.repoName);
      if (!info) {
        sendHtml(
          res,
          page("Not Found", lb, `<p>Unknown repo: ${escapeHtml(req.params.repoName)}</p>`),
          404,
        );
        return;
      }

      const safeName = escapeHtml(info.name);
      const safeAdapters = info.adapters.map((a) => escapeHtml(a.name)).join(", ");
      const html = page(
        `Force Sync: ${info.name}`,
        lb,
        `<div class="card">
          <p>This will read <strong>all</strong> documents from the <code>${safeName}</code> Firestore collection
          and upsert them into all active target storage adapters (${safeAdapters}).</p>
          <p class="muted" style="margin:.75rem 0">This may take a while for large collections.</p>
          <form method="POST" action="${escapeHtml(lb)}/${encodeURIComponent(info.name)}/force-sync">
            <label style="display:block;margin-bottom:.75rem">
              <input type="checkbox" name="dryRun" value="true"> Dry run (scan &amp; validate serialization only, no writes)
            </label>
            <button type="submit" class="btn btn-primary">Start Force Sync</button>
          </form>
        </div>`,
      );
      sendHtml(res, html);
    });

    router.post(`${basePath}/:repoName/force-sync`, async (req: Req, res) => {
      const lb = getLinkBase(req, basePath, region);
      const info = repoInfos.find((r) => r.name === req.params.repoName);
      if (!info) {
        sendJson(res, { error: `Unknown repo: ${req.params.repoName}` }, 404);
        return;
      }

      const collRef = info.repo.ref;
      if (!collRef) {
        sendJson(
          res,
          { error: `No collection reference for "${info.name}"` },
          400,
        );
        return;
      }

      if (activeForceSyncs.has(info.name)) {
        if (isJsonRequest(req)) {
          sendJson(
            res,
            {
              error: `Force sync is already running for "${info.name}"`,
              repo: info.name,
            },
            409,
          );
          return;
        }
        sendHtml(
          res,
          page(
            `Force Sync: ${info.name}`,
            lb,
            `<div class="card">
              <p class="badge badge-warn">Already Running</p>
              <p>A force sync is already in progress for <strong>${escapeHtml(info.name)}</strong>. Please wait for it to finish before starting another.</p>
            </div>`,
          ),
          409,
        );
        return;
      }

      activeForceSyncs.add(info.name);
      try {
        const dryRun = parseDryRun(req);
        let scanned = 0;
        let enqueued = 0;
        let handlerErrors = 0;
        const errorSamples: string[] = [];
        const batchSize = 500;
        const orderedRef =
          typeof collRef.orderBy === "function"
            ? collRef.orderBy(FieldPath.documentId())
            : collRef;
        const query = orderedRef.limit(batchSize);
        let lastDoc: any = null;

        const queueBaselines = new Map<
          SyncQueue,
          {
            adapterName: string;
            flushedEvents: number;
            failedEvents: number;
            lastErrorSeq: number;
          }
        >();

        const collectQueueErrors = (): void => {
          for (const [queue, base] of queueBaselines.entries()) {
            if (typeof (queue as any).getStats !== "function") continue;
            const stats = queue.getStats();
            for (const entry of stats.recentErrors) {
              if (entry.seq > base.lastErrorSeq) {
                if (errorSamples.length < 5) {
                  errorSamples.push(
                    `[${base.adapterName}] flush failed (${entry.count} event(s)): ${entry.message}`,
                  );
                }
              }
            }
            base.lastErrorSeq = stats.errorSeq;
          }
        };

        const computeTotals = (): { synced: number; errors: number } => {
          if (dryRun) {
            return { synced: 0, errors: handlerErrors };
          }
          const statsEntries = Array.from(queueBaselines.entries()).filter(
            ([q]) => typeof (q as any).getStats === "function",
          );
          if (statsEntries.length === 0) {
            return { synced: enqueued, errors: handlerErrors };
          }
          let minFlushed = enqueued;
          let totalFailed = 0;
          for (const [queue, base] of statsEntries) {
            const stats = queue.getStats();
            const deltaFlushed = Math.max(
              0,
              stats.flushedEvents - base.flushedEvents,
            );
            const deltaFailed = Math.max(
              0,
              stats.failedEvents - base.failedEvents,
            );
            if (deltaFlushed < minFlushed) minFlushed = deltaFlushed;
            totalFailed += deltaFailed;
          }
          return {
            synced: minFlushed,
            errors: handlerErrors + totalFailed,
          };
        };

        const effectiveExclude = info.historyShadowKey
          ? Array.from(
              new Set([
                ...(info.repoCfg?.exclude ?? []),
                info.historyShadowKey,
              ]),
            )
          : info.repoCfg?.exclude;

        try {
          if (!dryRun) {
            // Drain any pre-existing buffered events before snapshotting baselines
            // so prior traffic is not attributed to this force-sync run.
            const preExisting = getActiveQueuesForRepo(info, queues);
            for (const { adapterName, queue } of preExisting) {
              await queue.flush();
              if (typeof (queue as any).getStats === "function") {
                const s = queue.getStats();
                queueBaselines.set(queue, {
                  adapterName,
                  flushedEvents: s.flushedEvents,
                  failedEvents: s.failedEvents,
                  lastErrorSeq: s.errorSeq,
                });
              } else {
                queueBaselines.set(queue, {
                  adapterName,
                  flushedEvents: 0,
                  failedEvents: 0,
                  lastErrorSeq: 0,
                });
              }
            }
          }

          // eslint-disable-next-line no-constant-condition
          while (true) {
            const paginatedQuery = lastDoc ? query.startAfter(lastDoc) : query;
            let pageReadStartedAt = Date.now();
            const snapshot = await getPageWithRetry<{
              empty: boolean;
              docs: any[];
            }>(() => {
              pageReadStartedAt = Date.now();
              return paginatedQuery.get();
            });
            if (snapshot.empty || snapshot.docs.length === 0) break;

            for (const doc of snapshot.docs) {
              scanned++;
              let docId = String(doc.id ?? "unknown");
              try {
                const data = doc.data() as Record<string, unknown>;
                docId = String(data?.[info.documentKey] ?? doc.id);
                const sourceData =
                  data?.[info.documentKey] == null
                    ? { [info.documentKey]: docId, ...data }
                    : data;
                const serialized = serializeDocument(sourceData, {
                  schema: info.schema ?? undefined,
                  exclude: effectiveExclude,
                  columnMap: info.repoCfg?.columnMap,
                  flat: info.repoCfg?.flat,
                  transformDoc: info.repoCfg?.transformDoc,
                });

                if (!dryRun) {
                  await handleMessage({
                    operation: "UPSERT",
                    repoName: info.name,
                    docId,
                    data: serialized,
                    timestamp: new Date(pageReadStartedAt).toISOString(),
                    version: pageReadStartedAt,
                  });
                  enqueued++;
                }
              } catch (e: any) {
                handlerErrors++;
                const msg = e?.message ?? String(e);
                console.error(
                  `[ForceSync:${info.name}] doc=${docId} failed:`,
                  e,
                );
                if (errorSamples.length < 5) {
                  errorSamples.push(`${docId}: ${msg}`);
                }
              }
            }

            // Apply backpressure: flush all active adapter queues at the end of
            // each page before reading the next page from Firestore.
            if (!dryRun) {
              const activeQueues = getActiveQueuesForRepo(info, queues);
              for (const { adapterName, queue } of activeQueues) {
                if (!queueBaselines.has(queue)) {
                  queueBaselines.set(queue, {
                    adapterName,
                    flushedEvents: 0,
                    failedEvents: 0,
                    lastErrorSeq: 0,
                  });
                }
                await queue.flush();
              }
              collectQueueErrors();
            }

            lastDoc = snapshot.docs[snapshot.docs.length - 1];
            if (snapshot.docs.length < batchSize) break;
          }
        } catch (e: any) {
          if (!dryRun) {
            for (const { adapterName, queue } of getActiveQueuesForRepo(
              info,
              queues,
            )) {
              if (!queueBaselines.has(queue)) {
                queueBaselines.set(queue, {
                  adapterName,
                  flushedEvents: 0,
                  failedEvents: 0,
                  lastErrorSeq: 0,
                });
              }
            }
            collectQueueErrors();
          }
          const { synced, errors } = computeTotals();
          const errMsg = e?.message ?? String(e);
          if (isJsonRequest(req)) {
            sendJson(
              res,
              {
                error: errMsg,
                ...(dryRun && { dryRun: true }),
                scanned,
                synced,
                errors,
                ...(errorSamples.length > 0 && { errorSamples }),
              },
              500,
            );
            return;
          }
          sendHtml(
            res,
            page(
              `Force Sync: ${info.name}`,
              lb,
              `<div class="card">
                <p class="badge badge-err">Error: ${escapeHtml(errMsg)}</p>
                <p>Scanned ${scanned} docs, synced ${synced} docs before failure (${errors} errors).</p>
              </div>`,
            ),
            500,
          );
          return;
        }

        const { synced, errors } = computeTotals();

        if (isJsonRequest(req)) {
          sendJson(res, {
            ...(dryRun && { dryRun: true }),
            repo: info.name,
            table: info.tableName,
            scanned,
            synced,
            errors,
            ...(errorSamples.length > 0 && { errorSamples }),
          });
          return;
        }

        const errorBlock =
          errorSamples.length > 0
            ? `<details style="margin-top:1rem"><summary>First ${errorSamples.length} error(s)</summary>
                <pre style="white-space:pre-wrap">${errorSamples
                  .map((s) => escapeHtml(s))
                  .join("\n\n")}</pre></details>`
            : "";

        const safeAdapters = info.adapters
          .map((a) => escapeHtml(a.name))
          .join(", ");

        const statusBadge = dryRun
          ? `<p class="badge ${errors > 0 ? "badge-warn" : "badge-ok"}">${errors > 0 ? "Dry run completed with errors" : "Dry run complete"}</p>`
          : `<p class="badge ${errors > 0 ? "badge-warn" : "badge-ok"}">${errors > 0 ? "Completed with errors" : "Complete"}</p>`;

        const summaryLine = dryRun
          ? `<p>Dry run scanned <strong>${scanned}</strong> documents (0 synced, no writes performed).</p>`
          : `<p>Scanned <strong>${scanned}</strong> documents, synced <strong>${synced}</strong> documents to targets (${safeAdapters}).</p>`;

        const html = page(
          `Force Sync: ${info.name}`,
          lb,
          `<div class="card">
            ${statusBadge}
            ${summaryLine}
            ${errors > 0 ? `<p class="badge badge-warn">${errors} error(s)</p>` : ""}
            ${errorBlock}
          </div>`,
        );
        sendHtml(res, html);
      } finally {
        activeForceSyncs.delete(info.name);
      }
    });
  }

  // -- Config Check -------------------------------------------------------
  if (features.configCheck) {
    router.get(`${basePath}/config-check`, async (req, res) => {
      const lb = getLinkBase(req, basePath, region);
      const project =
        process.env["GCLOUD_PROJECT"] ??
        process.env["GOOGLE_CLOUD_PROJECT"] ??
        process.env["GCP_PROJECT"] ??
        "unknown";
      const consoleBase = `https://console.cloud.google.com`;
      const tPrefix = topicPrefix ?? "firestore-sync";

      interface CheckResult {
        name: string;
        category: "bigquery" | "meilisearch" | "pubsub" | "firestore" | "storage";
        status: "ok" | "error" | "warn";
        message: string;
        fix?: { gcloud?: string; console?: string; hint?: string };
      }

      const checks: CheckResult[] = [];

      // Check each configured adapter
      for (const adapter of resolveAdapters()) {
        if (adapter.name === "bigquery") {
          try {
            await adapter.targetExists("__nonexistent_health_check__");
            checks.push({
              name: "BigQuery API",
              category: "bigquery",
              status: "ok",
              message: "BigQuery API is reachable",
            });
          } catch (e: any) {
            const msg = e?.message ?? String(e);
            const msgLower = msg.toLowerCase();
            const isApiDisabled =
              msgLower.includes("disabled") ||
              msgLower.includes("has not been used") ||
              msgLower.includes("accessnotconfigured");
            const isPermission =
              msgLower.includes("permission") ||
              msg.includes("403") ||
              msgLower.includes("access denied");
            const isProjectNotFound =
              msgLower.includes("project") && msgLower.includes("not found");
            const isNotFound =
              msgLower.includes("not found") || msg.includes("404");

            if (isApiDisabled) {
              checks.push({
                name: "BigQuery API",
                category: "bigquery",
                status: "error",
                message: "BigQuery API is not enabled",
                fix: {
                  gcloud: `gcloud services enable bigquery.googleapis.com --project=${project}`,
                  console: `${consoleBase}/apis/library/bigquery.googleapis.com?project=${project}`,
                },
              });
            } else if (isProjectNotFound) {
              checks.push({
                name: "BigQuery Project",
                category: "bigquery",
                status: "error",
                message: msg,
                fix: {
                  hint:
                    "The GCP project does not exist or the credentials don't have access to it.",
                  console: `${consoleBase}/home/dashboard`,
                },
              });
            } else if (isPermission) {
              checks.push({
                name: "BigQuery API",
                category: "bigquery",
                status: "error",
                message: `Permission denied: ${msg}`,
                fix: {
                  hint: "Grant the service account BigQuery Data Editor + BigQuery Job User roles",
                  console: `${consoleBase}/iam-admin/iam?project=${project}`,
                },
              });
            } else if (isNotFound) {
              checks.push({
                name: "BigQuery Dataset",
                category: "bigquery",
                status: "error",
                message: `Dataset not found: ${msg}`,
                fix: {
                  hint: "Create the dataset first",
                  gcloud: `bq mk --dataset ${project}:YOUR_DATASET_ID`,
                  console: `${consoleBase}/bigquery?project=${project}`,
                },
              });
            } else {
              checks.push({
                name: "BigQuery API",
                category: "bigquery",
                status: "ok",
                message:
                  "BigQuery API is reachable (table lookup returned expected error)",
              });
            }
          }
        } else if (adapter.name === "meilisearch" || typeof (adapter as any).checkConnection === "function") {
          try {
            const conn = typeof (adapter as any).checkConnection === "function"
              ? await (adapter as any).checkConnection()
              : { healthy: await adapter.targetExists("__nonexistent__") };
            checks.push({
              name: "Meilisearch API",
              category: "meilisearch",
              status: conn.healthy ? "ok" : "error",
              message: conn.healthy
                ? `Meilisearch is reachable${conn.version ? ` (v${conn.version})` : ""}`
                : `Meilisearch connection error: ${conn.error ?? "unknown"}`,
              ...(conn.error && {
                fix: {
                  hint: "Ensure Meilisearch is running and host/apiKey options are valid.",
                },
              }),
            });
          } catch (e: any) {
            checks.push({
              name: "Meilisearch API",
              category: "meilisearch",
              status: "error",
              message: `Meilisearch error: ${e?.message ?? String(e)}`,
            });
          }
        }
      }

      // Per-repo target existence
      for (const info of repoInfos) {
        for (const adapter of info.adapters) {
          const category = adapter.name === "bigquery" ? "bigquery" : adapter.name === "meilisearch" ? "meilisearch" : "storage";
          try {
            const exists = await adapter.targetExists(info.tableName);
            checks.push({
              name: `[${adapter.name}] Target: ${info.tableName}`,
              category,
              status: exists ? "ok" : "warn",
              message: exists
                ? `Target \`${info.tableName}\` exists`
                : `Target \`${info.tableName}\` does not exist yet`,
              ...(!exists && {
                fix: {
                  hint: `Target will be auto-created on first sync if autoMigrate is enabled.`,
                },
              }),
            });
          } catch (e: any) {
            checks.push({
              name: `[${adapter.name}] Target: ${info.tableName}`,
              category,
              status: "error",
              message: e?.message ?? String(e),
            });
          }
        }
      }

      // --- Pub/Sub checks ---
      if (resolvedPubsub) {
        for (const info of repoInfos) {
          const topicName = `${tPrefix}-${info.name}`;
          try {
            const topic = (resolvedPubsub as any).topic(topicName);
            if (typeof topic.exists === "function") {
              const [exists] = await topic.exists();
              checks.push({
                name: `Topic: ${topicName}`,
                category: "pubsub",
                status: exists ? "ok" : "error",
                message: exists
                  ? `Topic \`${topicName}\` exists`
                  : `Topic \`${topicName}\` does not exist`,
                ...(!exists && {
                  fix: {
                    gcloud: `gcloud pubsub topics create ${topicName} --project=${project}`,
                    console: `${consoleBase}/cloudpubsub/topic/list?project=${project}`,
                  },
                }),
              });
            } else {
              checks.push({
                name: `Topic: ${topicName}`,
                category: "pubsub",
                status: "warn",
                message:
                  "Cannot verify topic existence (PubSub client doesn't expose .exists())",
                fix: {
                  gcloud: `gcloud pubsub topics create ${topicName} --project=${project}`,
                  console: `${consoleBase}/cloudpubsub/topic/list?project=${project}`,
                },
              });
            }
          } catch (e: any) {
            const msg = e?.message ?? String(e);
            const isApiDisabled =
              msg.includes("disabled") || msg.includes("has not been used");
            checks.push({
              name: isApiDisabled ? "Pub/Sub API" : `Topic: ${topicName}`,
              category: "pubsub",
              status: "error",
              message: isApiDisabled ? "Pub/Sub API is not enabled" : msg,
              fix: isApiDisabled
                ? {
                    gcloud: `gcloud services enable pubsub.googleapis.com --project=${project}`,
                    console: `${consoleBase}/apis/library/pubsub.googleapis.com?project=${project}`,
                  }
                : {
                    gcloud: `gcloud pubsub topics create ${topicName} --project=${project}`,
                    console: `${consoleBase}/cloudpubsub/topic/list?project=${project}`,
                  },
            });
            if (isApiDisabled) break;
          }
        }
      } else {
        checks.push({
          name: "Pub/Sub Client",
          category: "pubsub",
          status: "warn",
          message: "PubSub client not available for config check",
        });
      }

      // --- JSON response ---
      if (isJsonRequest(req)) {
        const allOk = checks.every((c) => c.status === "ok");
        sendJson(res, { project, healthy: allOk, checks });
        return;
      }

      // --- HTML response ---
      const statusIcon = (s: string) =>
        s === "ok"
          ? '<span class="badge badge-ok">OK</span>'
          : s === "warn"
            ? '<span class="badge badge-warn">WARN</span>'
            : '<span class="badge badge-err">ERROR</span>';

      const grouped = {
        bigquery: checks.filter((c) => c.category === "bigquery"),
        meilisearch: checks.filter((c) => c.category === "meilisearch"),
        pubsub: checks.filter((c) => c.category === "pubsub"),
        firestore: checks.filter((c) => c.category === "firestore"),
        storage: checks.filter((c) => c.category === "storage"),
      };

      const renderSection = (title: string, items: CheckResult[]) => {
        if (items.length === 0) return "";
        const rows = items
          .map((c) => {
            let fixHtml = "";
            if (c.fix) {
              const parts: string[] = [];
              if (c.fix.hint) parts.push(`<p class="muted">${escapeHtml(c.fix.hint)}</p>`);
              if (c.fix.gcloud) parts.push(`<pre>$ ${escapeHtml(c.fix.gcloud)}</pre>`);
              if (c.fix.console)
                parts.push(
                  `<p><a href="${escapeHtml(c.fix.console)}" target="_blank">Open GCP Console →</a></p>`,
                );
              fixHtml = `<div style="margin-top:.5rem">${parts.join("")}</div>`;
            }
            return `<tr>
              <td>${statusIcon(c.status)}</td>
              <td><strong>${escapeHtml(c.name)}</strong><br><span class="muted">${escapeHtml(c.message)}</span>${fixHtml}</td>
            </tr>`;
          })
          .join("\n");
        return `<h2>${escapeHtml(title)}</h2>
          <table><thead><tr><th style="width:80px">Status</th><th>Check</th></tr></thead>
          <tbody>${rows}</tbody></table>`;
      };

      const allOk = checks.every((c) => c.status === "ok");
      const overallBadge = allOk
        ? '<span class="badge badge-ok">All checks passed</span>'
        : '<span class="badge badge-warn">Some issues found</span>';

      const html = page(
        "Config Check",
        lb,
        `<div class="card">
          <p>Project: <code>${escapeHtml(project)}</code> ${overallBadge}</p>
          ${renderSection("BigQuery", grouped.bigquery)}
          ${renderSection("Meilisearch", grouped.meilisearch)}
          ${renderSection("Pub/Sub", grouped.pubsub)}
          ${renderSection("Other Targets", grouped.storage)}
          ${renderSection("Firestore", grouped.firestore)}
        </div>`,
      );
      sendHtml(res, html);
    });
  }

  // -- Request handler ----------------------------------------------------
  return async (req: any, res: any): Promise<void> => {
    await router.handle(req, res);
  };
}

